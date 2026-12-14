// What we know about our own relationship with a person on LinkedIn:
//  - when we last messaged each other (inbox conversations + messages sent from playdesc), and
//  - whether they have reacted to (liked) any of our own LinkedIn posts.
// Reactions are synced in the background: each connected account's latest own posts and who reacted to them.

const { normalizeLinkedinUrl } = require('./csv');

const POSTS_PER_ACCOUNT = 10;
const REACTIONS_PER_POST = 100;
const POST_MAX_AGE_DAYS = 120;
const STALE_HOURS = 12;

const clip = (s, n) => { const x = String(s ?? '').replace(/\s+/g, ' ').trim(); return x.length > n ? `${x.slice(0, n - 1)}…` : x; };
const keyOf = (url) => normalizeLinkedinUrl(url) || (url ? String(url).trim() : null);
const toDate = (t) => (t == null || t === '' ? null : new Date(typeof t === 'number' || /^\d+$/.test(String(t)) ? Number(t) * (Number(t) < 1e12 ? 1000 : 1) : t));

function createMyLikesService({ db, linkup, listAccounts, log = console.log }) {
  /** Fetches each account's own recent posts and the people who reacted to them. */
  async function syncAll({ ifStale = true, timeBudgetMs = 15000 } = {}) {
    const t0 = Date.now();
    const out = [];
    let accounts = [];
    try { accounts = await listAccounts(); } catch (err) { return [{ error: err.message }]; }
    for (const a of accounts) {
      if (Date.now() - t0 > timeBudgetMs) break;
      const st = await db.get('SELECT * FROM my_posts_sync WHERE account_id = $1', [a.id]);
      if (ifStale && st?.last_sync_at && Date.now() - new Date(st.last_sync_at).getTime() < STALE_HOURS * 3600e3) continue;
      try { out.push({ account: a.name, ...(await syncAccount(a, st, { deadline: t0 + timeBudgetMs })) }); } catch (err) {
        log(`Could not sync reactions to ${a.name}'s posts: ${err.message}`);
        await db.run(`INSERT INTO my_posts_sync (account_id, last_sync_at, error) VALUES ($1, now(), $2)
          ON CONFLICT (account_id) DO UPDATE SET last_sync_at = now(), error = EXCLUDED.error`, [a.id, String(err.message).slice(0, 300)]);
        out.push({ account: a.name, error: err.message });
      }
    }
    return out;
  }

  async function syncAccount(a, st, { deadline }) {
    let profileUrl = st?.profile_url || null;
    if (!profileUrl) {
      const me = await linkup.getMe(a.id, { includeSubscription: false });
      const pid = me?.public_id || me?.publicIdentifier;
      profileUrl = me?.profile_url || (pid ? `https://www.linkedin.com/in/${pid}` : null);
      if (!profileUrl) throw new Error('Could not read the account\'s own profile.');
    }
    const ownKey = keyOf(profileUrl);
    const posts = (await linkup.getProfilePosts(a.id, profileUrl, { count: POSTS_PER_ACCOUNT, includeReshares: false }) || [])
      .filter((p) => !p.activity_header && !p.is_reshare && (!p.actor_profile_url || keyOf(p.actor_profile_url) === ownKey))
      .map((p) => ({ url: p.shareUrl || p.share_url || p.url, text: p.text || '', at: toDate(p.created_time) }))
      .filter((p) => p.url && (!p.at || Date.now() - p.at.getTime() < POST_MAX_AGE_DAYS * 86400e3));
    let reactions = 0;
    for (const p of posts) {
      if (Date.now() > deadline) break;
      const rs = await linkup.getPostReactions(a.id, p.url, { count: REACTIONS_PER_POST }).catch((err) => { log(`Reactions on ${p.url}: ${err.message}`); return []; });
      for (const r of rs || []) {
        const key = keyOf(r.profile_url);
        if (!key || !/linkedin\.com\/in\//i.test(key) || key === ownKey) continue;
        reactions += await db.run(`INSERT INTO my_post_reactions (account_id, account_name, post_url, post_text, post_at, person_key, name, headline, reaction_type)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
          ON CONFLICT (account_id, post_url, person_key) DO UPDATE SET reaction_type = EXCLUDED.reaction_type, name = EXCLUDED.name, headline = EXCLUDED.headline`,
        [a.id, a.name || '', p.url, clip(p.text, 300), p.at, key, clip(r.name, 200), clip(r.subtitle, 300), r.type || null]);
      }
    }
    await db.run(`INSERT INTO my_posts_sync (account_id, profile_url, last_sync_at, posts, error) VALUES ($1, $2, now(), $3, NULL)
      ON CONFLICT (account_id) DO UPDATE SET profile_url = EXCLUDED.profile_url, last_sync_at = now(), posts = EXCLUDED.posts, error = NULL`, [a.id, profileUrl, posts.length]);
    return { posts: posts.length, reactions };
  }

  /**
   * For each person ({ key, name }): the last LinkedIn message between us (either direction, any of our accounts)
   * and the reactions to our own posts.
   */
  async function facts(people) {
    const list = (people || []).filter((p) => p && p.key);
    if (!list.length) return {};
    const keys = [...new Set(list.map((p) => p.key))];
    const names = [...new Set(list.map((p) => String(p.name || '').toLowerCase()).filter(Boolean))];
    const threads = await db.all(`SELECT profile_url, lower(name) AS lname, account_name, last_at, last_from_me FROM inbox_threads
      WHERE last_at IS NOT NULL AND (profile_url = ANY($1::text[]) OR lower(name) = ANY($2::text[]))`, [keys, names]);
    const sent = await db.all(`SELECT person_key, MAX(sent_at) AS at FROM prospect_messages WHERE status = 'sent' AND mode = 'message'
      AND person_key = ANY($1::text[]) GROUP BY person_key`, [keys]);
    const likes = await db.all(`SELECT person_key, lower(name) AS lname, account_name, post_url, post_text, post_at, reaction_type FROM my_post_reactions
      WHERE person_key = ANY($1::text[]) OR lower(name) = ANY($2::text[]) ORDER BY post_at DESC NULLS LAST`, [keys, names]);
    const out = {};
    for (const p of list) {
      const lname = String(p.name || '').toLowerCase();
      let last = null;
      for (const t of threads) {
        if (t.profile_url !== p.key && !(lname && t.lname === lname)) continue;
        if (!last || new Date(t.last_at) > new Date(last.at)) last = { at: t.last_at, fromMe: !!t.last_from_me, account: t.account_name };
      }
      const s = sent.find((x) => x.person_key === p.key);
      if (s?.at && (!last || new Date(s.at) > new Date(last.at))) last = { at: s.at, fromMe: true, account: null };
      const mine = likes.filter((l) => l.person_key === p.key || (lname && l.lname === lname));
      const posts = [...new Map(mine.map((l) => [l.post_url, l])).values()];
      out[p.key] = {
        lastContact: last,
        likes: posts.length ? { count: posts.length, lastPostAt: posts[0].post_at, posts: posts.slice(0, 3).map((l) => ({ url: l.post_url, text: l.post_text, at: l.post_at, type: l.reaction_type, account: l.account_name })) } : null,
      };
    }
    return out;
  }

  return { syncAll, facts };
}

module.exports = { createMyLikesService };

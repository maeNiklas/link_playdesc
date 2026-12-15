// Version 3: "Who should I work on today?"
//
// Gathers every signal the app has about people – watched contacts' activity, profile viewers, people at
// and new connections – merges them per person, lets AI pick the 10–20 most
// worthwhile people right now (with a reason), and writes a LinkedIn message per person that uses the
// Context and everything known about the recipient (profile, signals, earlier messages, conversation).

const { httpError } = require('./outreach');
const { normalizeLinkedinUrl } = require('./csv');
const { rememberConnection } = require('./connections');

const CHECK_CACHE_DAYS = 5; // how long a "not connected" answer from LinkedIn is trusted
const { fitInviteNote, inviteRule, languageInstruction, TEXT_SCHEMA, MESSAGE_MAX, INVITE_NOTE_MAX } = require('./prospects');

const SOURCES = ['all', 'activity', 'viewers', 'discover', 'engaged'];

// Engaged now: people who in the last 30 days wrote, commented on or reacted to LinkedIn posts about the Context's topics.
const TOPICS_MAX = 6;
const SCAN_POSTS_PER_TOPIC = 20;
const SCAN_DEEP_POSTS = 6; // relevant posts whose comments and reactions are fetched
const SCAN_COMMENTS = 20;
const SCAN_REACTIONS = 30;
const SCAN_MIN_SCORE = 50;
const ENGAGED_TEXT_MAX = 400; // "what they did" and "why it's relevant"
const TOPICS_SCHEMA = { type: 'object', properties: { topics: { type: 'array', items: { type: 'string' } } }, required: ['topics'], additionalProperties: false };
const POST_SCORE_SCHEMA = {
  type: 'object',
  properties: {
    posts: {
      type: 'array',
      items: {
        type: 'object',
        properties: { id: { type: 'integer' }, score: { type: 'integer' }, reason: { type: 'string' } },
        required: ['id', 'score', 'reason'],
        additionalProperties: false,
      },
    },
  },
  required: ['posts'],
  additionalProperties: false,
};
const ENGAGED_PICK_SCHEMA = {
  type: 'object',
  properties: {
    picks: {
      type: 'array',
      items: {
        type: 'object',
        properties: { id: { type: 'integer' }, priority: { type: 'integer' }, did: { type: 'string' }, why: { type: 'string' }, approach: { type: 'string' } },
        required: ['id', 'priority', 'did', 'why', 'approach'],
        additionalProperties: false,
      },
    },
  },
  required: ['picks'],
  additionalProperties: false,
};
/** Cuts a text to at most n characters (incl. the ellipsis). */
const fit = (s, n) => { const x = String(s ?? '').replace(/\s+/g, ' ').trim(); return x.length > n ? `${x.slice(0, n - 1).trimEnd()}…` : x; };
const cleanTopics = (v) => listOf(Array.isArray(v) ? v : String(v || '').split(/[\n,]/), TOPICS_MAX, 60);
const isPersonUrl = (u) => /linkedin\.com\/in\//i.test(String(u || ''));
const REACTION_WORD = { LIKE: 'liked', PRAISE: 'celebrated', EMPATHY: 'loved', INTEREST: 'found insightful', APPRECIATION: 'supported', ENTERTAINMENT: 'found funny' };
const SEARCH_RESULTS = 25; // per search
const MAX_SEARCHES = 6;

const CRITERIA_SCHEMA = {
  type: 'object',
  properties: {
    titles: { type: 'array', items: { type: 'string' } },
    keywords: { type: 'array', items: { type: 'string' } },
    industries: { type: 'array', items: { type: 'string' } },
    locations: { type: 'array', items: { type: 'string' } },
    explanation: { type: 'string' },
  },
  required: ['titles', 'keywords', 'industries', 'locations', 'explanation'],
  additionalProperties: false,
};
const PROMPT_CRITERIA_SCHEMA = {
  type: 'object',
  properties: { ...CRITERIA_SCHEMA.properties, network: { type: 'string', enum: ['S', 'O', 'SO'] } },
  required: [...CRITERIA_SCHEMA.required, 'network'],
  additionalProperties: false,
};
const PROMPT_SCHEMA = { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'], additionalProperties: false };
const DISCOVER_PROMPT_MAX = 2000;
const COMPANY_CRITERIA_MAX = 4000; // what makes a company relevant to talk to (under Context)
const COMPANY_CRITERIA_SCHEMA = { type: 'object', properties: { criteria: { type: 'string' } }, required: ['criteria'], additionalProperties: false };
// Test mode: reads titles, places and network from the prompt with simple patterns.
const MOCK_TITLES = ['Head of Sales', 'Sales Director', 'CEO', 'CFO', 'CTO', 'COO', 'CMO', 'Marketing Director', 'VD', 'Founder'];
const MOCK_PLACES = ['Sweden', 'Norway', 'Denmark', 'Finland', 'Stockholm', 'Gothenburg', 'Malmö', 'Sverige'];
function mockCriteriaFromPrompt(text) {
  const t = String(text || '');
  const words = ` ${t.toLowerCase().replace(/[^a-z0-9åäö]+/g, ' ')} `;
  const has = (w) => words.includes(` ${w.toLowerCase()} `) || words.includes(` ${w.toLowerCase()}s `);
  const titles = MOCK_TITLES.filter(has);
  return {
    titles: titles.length ? titles : ['Head of Sales', 'CEO'], keywords: has('SaaS') ? ['SaaS'] : [], industries: has('software') ? ['Software Development'] : [],
    locations: MOCK_PLACES.filter(has).slice(0, 2), network: /3rd|third|everyone|alla/i.test(t) ? 'SO' : 'S', explanation: 'Read from the search prompt (test mode).',
  };
}
const listOf = (v, max, len = 80) => (Array.isArray(v) ? v : String(v || '').split(','))
  .map((x) => String(x || '').replace(/\s+/g, ' ').trim().slice(0, len)).filter(Boolean).filter((x, i, a) => a.indexOf(x) === i).slice(0, max);
/** Cleans search criteria from the user or the AI. */
function cleanCriteria(c = {}) {
  return {
    titles: listOf(c.titles, 8), keywords: listOf(c.keywords, 6), industries: listOf(c.industries, 4), locations: listOf(c.locations, 4),
    network: ['S', 'O', 'SO'].includes(c.network) ? c.network : 'S',
    explanation: String(c.explanation || '').slice(0, 600),
  };
}
const MAX_CANDIDATES = 50; // sent to the AI for ranking
const MIN_PICKS = 10;
const MAX_PICKS = 20;
const DISMISS_DAYS = 30;
const PROFILE_CACHE_DAYS = 7;

const clip = (s, n) => { const x = String(s ?? '').replace(/\s+/g, ' ').trim(); return x.length > n ? `${x.slice(0, n)}…` : x; };
const keyOf = (url) => normalizeLinkedinUrl(url) || (url ? String(url).trim() : null);
const iso = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);

const PICK_SCHEMA = {
  type: 'object',
  properties: {
    picks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          priority: { type: 'integer' },
          why: { type: 'string' },
          approach: { type: 'string' },
        },
        required: ['id', 'priority', 'why', 'approach'],
        additionalProperties: false,
      },
    },
  },
  required: ['picks'],
  additionalProperties: false,
};

function activityWhat(a) {
  const author = a.post_author_name ? `${a.post_author_name}'s` : 'a';
  switch (a.type) {
    case 'post': return 'Wrote a post';
    case 'reshare': return `Reshared ${author} post`;
    case 'comment': return `Commented on ${author} post`;
    case 'reaction': return `Reacted${a.reaction_type ? ` (${String(a.reaction_type).toLowerCase()})` : ''} to ${author} post`;
    default: return 'Was active on LinkedIn';
  }
}

const CLAY_QUERY_SCHEMA = { type: 'object', properties: { query: { type: 'string' }, explanation: { type: 'string' } }, required: ['query', 'explanation'], additionalProperties: false };

function createTodayService({ db, linkup, ai, contextText, listAccounts, activityMinScore = async () => 40, noteMax = async () => INVITE_NOTE_MAX, excludedKeys = null, clay = null, log = console.log }) {
  /** People in cool down (contacted, waiting for an answer) or in a conversation in the inbox. */
  async function cooledDown(people) {
    if (excludedKeys) return [...(await excludedKeys(people))].map((k) => ({ k }));
    return db.all(`SELECT DISTINCT person_key AS k FROM prospect_messages WHERE status IN ('sent', 'sending', 'scheduled') AND person_key = ANY($1::text[])`, [people.map((p) => p.key)]);
  }
  // ---------- Candidates ----------
  async function collect(source) {
    const people = new Map();
    const person = (url, base, aliases = []) => {
      const key = keyOf(url);
      if (!key) return null;
      if (!people.has(key)) people.set(key, { key, profile_url: key, name: '', headline: '', picture: '', company: '', signals: [], urls: [] });
      const p = people.get(key);
      for (const a of [url, ...aliases]) if (a && !p.urls.includes(a)) p.urls.push(a);
      for (const f of ['name', 'headline', 'picture', 'company']) if (!p[f] && base[f]) p[f] = base[f];
      return p;
    };
    const want = (s) => source === 'all' || source === s;

    if (want('activity')) {
      // The match level (1–10, set by the user) decides how closely an activity must match the Context.
      // At the lowest level every activity of a watched contact counts, judged or not.
      const minScore = await activityMinScore();
      const rows = await db.all(`SELECT a.*, w.name AS w_name, w.headline AS w_headline, w.picture AS w_picture, s.score, s.reason, s.angle
        FROM linkedin_activities a JOIN watched_contacts w ON w.profile_url = a.actor_profile_url
        LEFT JOIN activity_scores s ON s.activity_id = a.id
        WHERE s.dismissed IS NOT TRUE AND ($1::int IS NULL OR s.score >= $1::int)
          AND COALESCE(a.occurred_at, a.detected_at) > now() - interval '30 days'
        ORDER BY s.score DESC NULLS LAST, COALESCE(a.occurred_at, a.detected_at) DESC LIMIT 300`, [minScore]);
      for (const a of rows) {
        const p = person(a.actor_profile_url, { name: a.w_name || a.actor_name, headline: a.w_headline || a.actor_headline, picture: a.w_picture || a.actor_picture });
        if (!p || p.signals.filter((x) => x.type === 'activity').length >= 3) continue;
        p.signals.push({ type: 'activity', score: a.score, at: a.occurred_at || a.detected_at, title: activityWhat(a),
          text: clip(a.text || a.post_text, 400), quote: a.text && a.post_text ? clip(a.post_text, 200) : null, url: a.post_url, reason: a.reason, angle: a.angle });
      }
    }
    if (want('viewers')) {
      const rows = await db.all(`SELECT * FROM profile_viewers WHERE NOT dismissed AND score >= 40 AND last_seen_at > now() - interval '30 days'
        ORDER BY score DESC LIMIT 200`);
      for (const v of rows) {
        const p = person(v.public_url || v.viewer_url, { name: v.name, headline: v.headline, picture: v.picture, company: v.current_company }, [v.viewer_url]);
        if (!p) continue;
        p.signals.push({ type: 'viewer', score: v.score, at: v.first_seen_at, title: `Viewed ${v.account_name || 'your'}'s profile`, viewed_account_id: v.account_id,
          text: [v.current_title, v.current_company].filter(Boolean).join(' at '), reason: v.reason, angle: v.angle });
      }
    }
    if (source === 'engaged') {
      // 1) Posts, comments and reactions found by the topic scan, judged relevant to the Context.
      const found = await db.all(`SELECT * FROM topic_engagements WHERE score >= $1 AND COALESCE(occurred_at, detected_at) > now() - interval '30 days'
        ORDER BY score DESC, COALESCE(occurred_at, detected_at) DESC LIMIT 400`, [SCAN_MIN_SCORE]);
      for (const e of found) {
        const p = person(e.person_key, { name: e.name, headline: e.headline, picture: e.picture });
        if (!p || p.signals.length >= 3 || p.signals.some((x) => x.url === e.post_url)) continue;
        const author = e.post_author ? `${e.post_author}'s` : 'a';
        const title = e.kind === 'post' ? `Wrote a post about “${e.topic}”`
          : e.kind === 'comment' ? `Commented on ${author} post about “${e.topic}”`
            : `Reacted${e.reaction_type ? ` (${REACTION_WORD[e.reaction_type] || String(e.reaction_type).toLowerCase()})` : ''} to ${author} post about “${e.topic}”`;
        p.signals.push({ type: 'engagement', kind: e.kind, score: e.score, at: e.occurred_at || e.detected_at, title,
          text: clip(e.kind === 'reaction' ? e.post_text : e.text, 400), quote: e.kind === 'comment' ? clip(e.post_text, 200) : null, url: e.post_url, reason: e.reason });
      }
      // 2) Activity from the feed and watched contacts (anyone, not just watched contacts) that matches the Context.
      const minScore = (await activityMinScore()) ?? SCAN_MIN_SCORE;
      const rows = await db.all(`SELECT a.*, s.score, s.reason, s.angle FROM linkedin_activities a JOIN activity_scores s ON s.activity_id = a.id
        WHERE s.dismissed IS NOT TRUE AND s.score >= $1 AND a.actor_profile_url LIKE '%linkedin.com/in/%'
          AND COALESCE(a.occurred_at, a.detected_at) > now() - interval '30 days'
        ORDER BY s.score DESC, COALESCE(a.occurred_at, a.detected_at) DESC LIMIT 300`, [Math.max(minScore, 40)]);
      for (const a of rows) {
        const p = person(a.actor_profile_url, { name: a.actor_name, headline: a.actor_headline, picture: a.actor_picture });
        if (!p || p.signals.length >= 3 || (a.post_url && p.signals.some((x) => x.url === a.post_url))) continue;
        p.signals.push({ type: 'activity', score: a.score, at: a.occurred_at || a.detected_at, title: activityWhat(a),
          text: clip(a.text || a.post_text, 400), quote: a.text && a.post_text ? clip(a.post_text, 200) : null, url: a.post_url, reason: a.reason, angle: a.angle });
      }
      // Our own LinkedIn accounts are not prospects.
      const own = new Set(((await listAccounts().catch(() => [])) || []).map((a) => String(a.name || '').toLowerCase()).filter(Boolean));
      for (const [k, p] of people) if (own.has(String(p.name || '').toLowerCase())) people.delete(k);
    }
    if (source === 'all') {
      const rows = await db.all(`SELECT * FROM linkedin_connections WHERE NOT baseline AND detected_at > now() - interval '14 days' ORDER BY detected_at DESC LIMIT 100`);
      for (const c of rows) {
        const p = person(c.profile_url, { name: c.name, headline: c.job_title, picture: c.profile_picture });
        if (!p || p.signals.some((x) => x.type === 'new_contact')) continue;
        p.signals.push({ type: 'new_contact', score: null, at: c.detected_at, title: `New connection of ${c.account_name || 'your account'}`, text: '' });
      }
    }

    // Leave out people in cool down (written to, no answer yet), in a conversation in the inbox, or dismissed from this list.
    const keys = [...people.keys()];
    if (keys.length) {
      const recent = await cooledDown([...people.values()]);
      const dismissed = await db.all('SELECT person_key AS k FROM today_dismissed WHERE until > now() AND person_key = ANY($1::text[])', [keys]);
      for (const r of [...recent, ...dismissed]) people.delete(r.k);
    }

    const list = [...people.values()].filter((p) => p.name || p.headline);
    for (const p of list) {
      const scores = p.signals.map((s) => s.score).filter((s) => s != null);
      const best = scores.length ? Math.max(...scores) : 35;
      const latest = Math.max(...p.signals.map((s) => new Date(s.at || 0).getTime()));
      const days = (Date.now() - latest) / 86400e3;
      p.rank = best + Math.min(12, (p.signals.length - 1) * 4) + (days < 3 ? 5 : days < 7 ? 2 : 0);
      p.latest = new Date(latest).toISOString();
      p.signals.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
    }
    list.sort((a, b) => b.rank - a.rank);
    return list.slice(0, MAX_CANDIDATES);
  }

  async function connectedAccounts(keys) {
    if (!keys.length) return {};
    // Synced connections, plus people whose profile LinkedIn showed as "1st degree" to an account
    // (profile viewers and profiles fetched while writing) – the synced network can be incomplete.
    const rows = await db.all(`SELECT DISTINCT profile_url, account_id, account_name FROM linkedin_connections WHERE profile_url = ANY($1::text[])
      UNION SELECT public_url, account_id, account_name FROM profile_viewers WHERE public_url = ANY($1::text[]) AND relationship ILIKE '1st%'
      UNION SELECT profile_url, fetched_by, NULL FROM person_profiles WHERE profile_url = ANY($1::text[]) AND fetched_by IS NOT NULL AND data->>'relationship' ILIKE '1st%'`, [keys]);
    // A LinkedIn account that is reconnected in LinkupAPI gets a new id, while the connections synced
    // earlier keep the old one. Map them to the current account with the same name, so the person
    // still counts as connected to the account we send from.
    let current = null;
    try { current = await listAccounts(); } catch (err) { log(`Could not list LinkedIn accounts: ${err.message}`); }
    const byId = new Map((current || []).map((a) => [a.id, a]));
    const byName = new Map((current || []).filter((a) => a.name).map((a) => [String(a.name).toLowerCase(), a]));
    const out = {};
    for (const r of rows) {
      let acc = { id: r.account_id, name: byId.get(r.account_id)?.name || r.account_name || r.account_id };
      if (current && !byId.has(r.account_id)) {
        const same = r.account_name && byName.get(String(r.account_name).toLowerCase());
        if (!same) continue; // an account that is no longer connected can't send anything
        acc = { id: same.id, name: same.name };
      }
      const list = (out[r.profile_url] ||= []);
      // One entry per account (also when the account list couldn't be read: same name = same account).
      if (!list.some((x) => x.id === acc.id || (x.name && String(x.name).toLowerCase() === String(acc.name).toLowerCase()))) list.push(acc);
    }
    return out;
  }

  /**
   * Asks LinkedIn (check_invitation, 0 credits) whether people we don't know to be connected are in fact
   * 1st-degree connections of one of the accounts. Confirmed connections are stored, so later lists know it;
   * "not connected" answers are remembered for a few days so the same pair isn't asked again.
   */
  async function verifyConnections(people, connected, { maxChecks = 24, timeBudgetMs = 12000, concurrency = 6 } = {}) {
    const todo = people.filter((p) => p.key && /linkedin\.com\/in\//i.test(p.profile_url || p.key) && !(connected[p.key] || []).length);
    if (!todo.length || !linkup.checkConnectionFor) return 0;
    let accounts;
    try { accounts = await listAccounts(); } catch { return 0; }
    if (!accounts.length) return 0;
    const recent = await db.all(`SELECT account_id, profile_url FROM connection_checks WHERE profile_url = ANY($1::text[])
      AND checked_at > now() - interval '${CHECK_CACHE_DAYS} days'`, [todo.map((p) => p.key)]);
    const skip = new Set(recent.map((r) => `${r.account_id} ${r.profile_url}`));
    const pairs = [];
    for (const p of todo) {
      // The account whose profile they viewed first: that is where a connection is most likely.
      const viewed = (p.signals || []).filter((s) => s.viewed_account_id).map((s) => s.viewed_account_id);
      const ordered = [...accounts].sort((a, b) => (viewed.includes(b.id) ? 1 : 0) - (viewed.includes(a.id) ? 1 : 0));
      for (const a of ordered) if (!skip.has(`${a.id} ${p.key}`)) pairs.push({ p, a });
    }
    const started = Date.now();
    const found = new Set();
    let added = 0;
    const queue = pairs.slice(0, maxChecks);
    async function worker() {
      while (queue.length && Date.now() - started < timeBudgetMs) {
        const { p, a } = queue.shift();
        if (found.has(`${p.key} ${a.id}`)) continue;
        let status;
        try { ({ status } = await linkup.checkConnectionFor(a.id, p.profile_url || p.key)); } catch (err) { log(`Could not check ${p.name || p.key} for ${a.name}: ${err.message}`); continue; }
        if (status === 'connected') {
          await rememberConnection(db, { accountId: a.id, accountName: a.name, profileUrl: p.key, name: p.name, jobTitle: p.headline, picture: p.picture });
          (connected[p.key] ||= []).push({ id: a.id, name: a.name });
          found.add(`${p.key} ${a.id}`);
          added++;
        } else if (status && status !== 'unknown') {
          await db.run(`INSERT INTO connection_checks (account_id, profile_url, status) VALUES ($1, $2, $3)
            ON CONFLICT (account_id, profile_url) DO UPDATE SET status = EXCLUDED.status, checked_at = now()`, [a.id, p.key, status]);
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
    if (added) log(`Found ${added} more 1st-degree connection${added === 1 ? '' : 's'} by asking LinkedIn`);
    return added;
  }

  // ---------- Find new people (LinkedIn search from the Context) ----------
  async function getCriteria() {
    const row = await db.get("SELECT value FROM settings WHERE key = 'discover_criteria'");
    try { return row ? cleanCriteria(JSON.parse(row.value)) : null; } catch { return null; }
  }
  async function saveCriteria(c) {
    const clean = cleanCriteria(c);
    await db.run(`INSERT INTO settings (key, value) VALUES ('discover_criteria', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [JSON.stringify(clean)]);
    return clean;
  }
  /** The AI reads the Context and suggests who to search for on LinkedIn. */
  async function suggestCriteria() {
    const context = await contextText();
    if (!context) throw httpError(400, 'Add a Context first (your website or a document) – the search is based on who you sell to.');
    const r = await ai.generateJSON({
      system: [
        'You help a B2B company find new prospects on LinkedIn. From the company\'s context documents, decide who to search for.',
        'titles: 3–6 job titles of the people who buy, decide or strongly influence the purchase (as people write them on LinkedIn, in the language most used in the target market; short, e.g. "Head of Sales", "CFO").',
        'keywords: 0–3 short words that should appear in the right people\'s profiles (e.g. an industry term). Leave empty if titles are enough.',
        'industries: 0–3 industries of the ideal customers. locations: 0–2 countries or cities where the ideal customers are (from the context; empty if not stated).',
        'explanation: one or two sentences on why these people fit.',
        '',
        '<context>', context, '</context>',
      ].join('\n'),
      prompt: 'Return the search criteria.',
      schema: CRITERIA_SCHEMA, name: 'prospect_search',
      mockResult: () => ({ titles: ['Head of Sales', 'CEO'], keywords: [], industries: ['Software Development'], locations: ['Sweden'], explanation: 'The people who own revenue at B2B companies.' }),
    });
    return saveCriteria({ ...r.data, network: (await getCriteria())?.network });
  }
  // ---------- Company criteria: what makes a company relevant to talk to ----------
  async function getCompanyCriteria() {
    const row = await db.get("SELECT value FROM settings WHERE key = 'company_criteria'");
    return row?.value || '';
  }
  async function saveCompanyCriteria(text) {
    const t = String(text || '').replace(/\r/g, '').trim();
    if (t.length > COMPANY_CRITERIA_MAX) throw httpError(400, `The company criteria are too long (max ${COMPANY_CRITERIA_MAX.toLocaleString('en')} characters).`);
    await db.run(`INSERT INTO settings (key, value) VALUES ('company_criteria', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [t]);
    return t;
  }
  /** The AI reads the Context and writes a first version of the company criteria, for the user to edit. */
  async function suggestCompanyCriteria() {
    const context = await contextText();
    if (!context) throw httpError(400, 'Add a Context document first – the criteria are written from what you sell and to whom.');
    const cfg = await ai.config();
    const r = await ai.generateJSON({
      system: [
        'You help a B2B company decide which companies are worth talking to. From the company\'s context documents, write the criteria a company must meet to be relevant.',
        'Write a short list, one criterion per line starting with "- ": industry or type of business, size (employees or revenue, if the context says), geography, business model, signs that they have the problem the company solves, and companies to leave out (competitors, too small, wrong sector). Only what the context supports; be concrete.',
        'Plain text, no headings, at most 12 lines.',
        languageInstruction(cfg.language),
        '',
        '<context>', context, '</context>',
      ].join('\n'),
      prompt: 'Write the company criteria.',
      schema: COMPANY_CRITERIA_SCHEMA, name: 'company_criteria',
      mockResult: () => ({ criteria: '- B2B companies in the Nordics\n- 20–500 employees\n- Has a sales team that sells to other companies\n- Not consultancies selling the same thing' }),
    });
    return saveCompanyCriteria(String(r.data.criteria || '').slice(0, COMPANY_CRITERIA_MAX));
  }
  /** The block added to the AI instructions when a search uses the company criteria. */
  function companyCriteriaRule(text) {
    return [
      'The user has set criteria for which companies are relevant to talk to. Apply them strictly: only pick people who work at a company that meets the criteria, judged from their headline, company and signals.',
      'Leave out people whose company clearly does not meet them. If you cannot tell, pick them only if everything else fits well, give them a lower priority and say in "why" what is unknown. In "why", say which criteria the company meets.',
      '<company_criteria>', text, '</company_criteria>',
    ].join('\n');
  }

  // ---------- Find new people from a search prompt (written by the AI from the Context, edited by the user) ----------
  async function getPrompt() {
    const row = await db.get("SELECT value FROM settings WHERE key = 'discover_prompt'");
    return row?.value || '';
  }
  async function savePrompt(text) {
    const t = String(text || '').replace(/\r/g, '').trim().slice(0, DISCOVER_PROMPT_MAX);
    await db.run(`INSERT INTO settings (key, value) VALUES ('discover_prompt', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [t]);
    return t;
  }
  /** The AI reads the Context and writes a search request in plain words, for the user to edit. */
  async function suggestPrompt() {
    const context = await contextText();
    if (!context) throw httpError(400, 'Add a Context first (your website or a document) – the search is based on who you sell to.');
    const cfg = await ai.config();
    const r = await ai.generateJSON({
      system: [
        'You help a B2B company find new prospects on LinkedIn. From the company\'s context documents, write a search request in plain words that the user can read and edit before the search runs.',
        'Write 2–5 short sentences addressed as an instruction, e.g. "Find …". Say: which job titles or roles to look for (the people who buy, decide or strongly influence the purchase – as people write them on LinkedIn), which kinds of companies and industries, where (country or city, if the context says), any words that should be in their profiles, and whether to search 2nd-degree connections (people our contacts know – the default) or everyone not connected yet.',
        'Be concrete and specific to this company. No lists, no headings, no quotes.',
        languageInstruction(cfg.language),
        '',
        '<context>', context, '</context>',
      ].join('\n'),
      prompt: 'Write the search request.',
      schema: PROMPT_SCHEMA, name: 'prospect_search_prompt',
      mockResult: () => ({ prompt: 'Find Heads of Sales and CEOs at B2B software companies in Sweden. Search among 2nd-degree connections.' }),
    });
    return savePrompt(r.data.prompt);
  }
  /** Turns the user's search request into LinkedIn search criteria. */
  async function criteriaFromPrompt(text, { companyCriteria = '' } = {}) {
    const t = String(text || '').trim();
    if (!t) throw httpError(400, 'Write who you want to find first.');
    const r = await ai.generateJSON({
      system: [
        'You turn a request for who to find on LinkedIn into LinkedIn people-search criteria. Follow the request exactly; use the company context only to fill in what the request leaves open.',
        'titles: 1–6 job titles to search for, as people write them on LinkedIn (short, e.g. "Head of Sales", "CFO"; add the local-language variant if the request is about a non-English market).',
        'keywords: 0–3 short words that must appear in the profiles (only if the request asks for them or they are essential).',
        'industries: 0–3 LinkedIn industries. locations: 0–2 countries or cities.',
        'network: "S" for 2nd-degree connections (default), "O" for 3rd-degree and beyond, "SO" for everyone not connected yet.',
        'explanation: one sentence on how you read the request.',
        companyCriteria ? 'The user also wants only companies that meet the company criteria below: use them to choose industries, locations and keywords where the request leaves them open (never against the request).' : null,
        companyCriteria ? `<company_criteria>\n${companyCriteria}\n</company_criteria>` : null,
        '',
        '<context>', (await contextText()) || '(No context documents.)', '</context>',
      ].filter((l) => l !== null).join('\n'),
      prompt: `Request:\n${t}`,
      schema: PROMPT_CRITERIA_SCHEMA, name: 'prospect_search',
      mockResult: () => mockCriteriaFromPrompt(t),
    });
    return cleanCriteria(r.data);
  }

  /** Runs LinkedIn searches from the main account and returns new people as candidates. */
  async function searchCandidates(criteria) {
    const c = cleanCriteria(criteria);
    if (!c.titles.length && !c.keywords.length) throw httpError(400, 'Add at least one job title or keyword to search for.');
    const accounts = await listAccounts();
    if (!accounts.length) throw httpError(400, 'Connect a LinkedIn account first (LinkedIn Setup).');
    const from = accounts[0];
    const queries = (c.titles.length ? c.titles : ['']).slice(0, MAX_SEARCHES).map((title) => {
      const params = { count: SEARCH_RESULTS, limit: SEARCH_RESULTS };
      if (title) params.title = title;
      if (c.keywords.length) params.keyword = c.keywords.join(' ');
      if (c.locations[0]) params.location = c.locations[0];
      if (c.industries[0]) params.industry = c.industries[0];
      if (c.network !== 'SO') params.network = c.network;
      return { title, params };
    });
    const people = new Map();
    const errors = [];
    for (const q of queries) {
      let found;
      try { found = await linkup.searchPeopleFor(from.id, q.params); } catch (err) { errors.push(err.message); continue; }
      for (const p of found || []) {
        const key = keyOf(p.profile_url);
        if (!key || people.has(key) || /^1st|first/i.test(String(p.connection_level || ''))) continue;
        const headline = p.job_title || p.headline || '';
        const company = (/\b(?:at|på|@)\s+(.+)$/i.exec(headline) || [])[1] || '';
        people.set(key, { key, profile_url: key, name: p.name || '', headline, picture: p.profile_picture || '', company: clip(company, 120),
          rank: 40, latest: new Date().toISOString(),
          signals: [{ type: 'search', score: null, at: new Date().toISOString(), title: `Found by searching LinkedIn for “${q.title || c.keywords.join(' ')}”${c.locations[0] ? ` in ${c.locations[0]}` : ''}`,
            text: [headline, p.location].filter(Boolean).join(' · '), reason: p.connection_level ? `${p.connection_level} connection` : null }] });
      }
    }
    if (!people.size && errors.length) throw httpError(502, `The LinkedIn search failed: ${errors[0]}`);
    return leaveOutKnown(people);
  }
  /** Leaves out people already connected to one of our accounts, in cool down or dismissed. */
  async function leaveOutKnown(people) {
    const keys = [...people.keys()];
    if (keys.length) {
      const known = await db.all('SELECT DISTINCT profile_url AS k FROM linkedin_connections WHERE profile_url = ANY($1::text[])', [keys]);
      const recent = await cooledDown([...people.values()]);
      const dismissed = await db.all('SELECT person_key AS k FROM today_dismissed WHERE until > now() AND person_key = ANY($1::text[])', [keys]);
      for (const r of [...known, ...recent, ...dismissed]) people.delete(r.k);
    }
    return [...people.values()].filter((p) => p.name).slice(0, MAX_CANDIDATES);
  }

  // ---------- Find new people in Clay's people database ----------
  /** The AI writes a Clay search query from the request, using Clay's own query reference. */
  async function clayQuery(request, { companyCriteria = '', error = '', previous = '' } = {}) {
    const reference = await clay.reference();
    const r = await ai.generateJSON({
      system: [
        'You turn a request for who to find into a Clay advanced search query that returns PEOPLE (it must start with "select from people").',
        'Follow the request exactly; use the company context only to fill in what the request leaves open. Use only fields and operators from the reference below.',
        'Search people by their current job: experiences.any(is_current = true and …). Use is_similar_to for job titles and add the local-language title if the request is about a non-English market. Keep the query simple – a handful of conditions.',
        'explanation: one sentence on how you read the request.',
        companyCriteria ? 'The user also wants only companies that meet the company criteria below: use them for company conditions where the request leaves them open (never against the request).' : null,
        companyCriteria ? `<company_criteria>\n${companyCriteria}\n</company_criteria>` : null,
        '', '<clay_query_reference>', reference || '(not available)', '</clay_query_reference>',
        '', '<context>', (await contextText()) || '(No context documents.)', '</context>',
      ].filter((l) => l !== null).join('\n'),
      prompt: [`Request:\n${request}`, error ? `\nYour previous query was rejected by Clay.\nQuery: ${previous}\nError: ${error}\nWrite a corrected query.` : null].filter(Boolean).join('\n'),
      schema: CLAY_QUERY_SCHEMA, name: 'clay_people_query',
      mockResult: () => {
        const title = (/\b(CEO|CFO|CTO|Head of Sales|VD|founder)s?\b/i.exec(request) || [])[1] || 'CEO';
        const country = (/\bin ([A-Z][a-zå-ö]+)/.exec(request) || [])[1];
        return { query: `select from people where experiences.any(is_current = true and job_title is_similar_to ("${title}")${country ? ` and company.country = "${country}"` : ''})`, explanation: `${title}s${country ? ` in ${country}` : ''} (test mode).` };
      },
    });
    return { query: String(r.data.query || '').trim(), explanation: clip(r.data.explanation, 300) };
  }
  async function clayCandidates(request, { companyCriteria = '' } = {}) {
    if (!clay || !(await clay.connected())) throw httpError(400, 'Clay isn\'t connected. An admin can connect it under Settings → Clay.');
    let q = await clayQuery(request, { companyCriteria });
    let found;
    try {
      found = await clay.searchPeople(q.query);
    } catch (err) {
      // A query Clay can't parse: let the AI correct it once.
      if (!(err.upstream >= 400 && err.upstream < 500 && ![401, 403, 429].includes(err.upstream))) throw err;
      log(`Clay query rejected, retrying: ${err.message}`);
      q = await clayQuery(request, { companyCriteria, error: err.message, previous: q.query });
      found = await clay.searchPeople(q.query);
    }
    await putSetting('discover_clay_query', JSON.stringify({ ...q, at: new Date().toISOString(), quota: found.quota }));
    const people = new Map();
    for (const p of found.people) {
      const key = keyOf(p.profileUrl);
      if (!key || !p.profileUrl || people.has(key)) continue; // only people we can reach on LinkedIn
      const headline = [p.title, p.company].filter(Boolean).join(' at ');
      people.set(key, { key, profile_url: key, name: p.name, headline, picture: '', company: clip(p.company, 120), domain: p.domain, rank: 40, latest: new Date().toISOString(),
        signals: [{ type: 'search', score: null, at: new Date().toISOString(), title: 'Found in Clay\'s people database',
          text: [headline, p.location].filter(Boolean).join(' · '), reason: q.explanation || null }] });
    }
    if (!people.size) throw httpError(400, found.people.length ? 'Clay found people, but none with a LinkedIn profile. Try a broader request.' : `Clay found no one for that request. ${q.explanation ? `(Read as: ${q.explanation})` : ''}`.trim());
    return leaveOutKnown(people);
  }
  async function getClayQuery() {
    try { return JSON.parse(await setting('discover_clay_query')); } catch { return null; }
  }

  // ---------- Engaged now: topics and the LinkedIn scan ----------
  async function setting(key) { return (await db.get('SELECT value FROM settings WHERE key = $1', [key]))?.value || ''; }
  async function putSetting(key, value) {
    await db.run('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()', [key, value]);
  }
  async function getTopics() { return cleanTopics((await setting('engaged_topics')).split('\n')); }
  async function saveTopics(topics) { const t = cleanTopics(topics); await putSetting('engaged_topics', t.join('\n')); return t; }
  /** The AI reads the Context and suggests LinkedIn search words for what buyers post and talk about. */
  async function suggestTopics() {
    const context = await contextText();
    if (!context) throw httpError(400, 'Add a Context first (your website or a document) – the topics are based on what you sell.');
    const cfg = await ai.config();
    const r = await ai.generateJSON({
      system: [
        'You help a B2B company find people on LinkedIn who are engaged in topics related to what the company offers.',
        `From the company context, write 3–${TOPICS_MAX} search words or short phrases (1–3 words each) for LinkedIn post search. They should match what the company's potential buyers post, comment on and react to: the problems the company solves, the work its buyers do, the outcomes they want. Not the company's own name or product names, not generic words like "business" or "growth".`,
        cfg.language === 'sv' ? 'Use the language the buyers post in; Swedish and English words may be mixed.' : 'Use the language the buyers post in.',
        '', '<context>', context, '</context>',
      ].join('\n'),
      prompt: 'Return the search words.',
      schema: TOPICS_SCHEMA, name: 'engaged_topics',
      mockResult: () => ({ topics: ['sales prospecting', 'LinkedIn selling', 'pipeline growth'] }),
    });
    const t = cleanTopics(r.data.topics);
    if (!t.length) throw httpError(502, 'The AI did not suggest any topics. Write a few yourself.');
    return t;
  }
  async function engagedStatus() {
    const topics = await getTopics();
    const scannedAt = (await setting('engaged_scanned_at')) || null;
    const n = await db.get(`SELECT COUNT(DISTINCT person_key)::int AS people, COUNT(DISTINCT post_url)::int AS posts FROM topic_engagements
      WHERE score >= $1 AND COALESCE(occurred_at, detected_at) > now() - interval '30 days'`, [SCAN_MIN_SCORE]);
    return { topics, scannedAt, people: n?.people || 0, posts: n?.posts || 0 };
  }

  /**
   * Searches LinkedIn posts from the last month for each topic, lets the AI judge which posts relate to the
   * Context, and stores the authors plus the people who commented on or reacted to the most relevant posts.
   */
  async function scanTopics({ topics } = {}) {
    let list = topics !== undefined && topics !== null ? await saveTopics(topics) : await getTopics();
    if (!list.length) list = await saveTopics(await suggestTopics());
    if (!list.length) throw httpError(400, 'Add at least one topic to search for.');
    const accounts = await listAccounts();
    if (!accounts.length) throw httpError(400, 'Connect a LinkedIn account first (LinkedIn Setup).');
    const from = accounts.find((a) => a.id === linkup.accountId) || accounts[0];

    // 1) Post search per topic.
    const posts = new Map();
    const errors = [];
    const since = Date.now() - 30 * 86400e3;
    const found = await Promise.allSettled(list.map((topic) => linkup.searchPosts(from.id, { keyword: topic, count: SCAN_POSTS_PER_TOPIC, postDate: 'past-month', sortBy: 'relevance' })
      .then((r) => ({ topic, r }))));
    for (const f of found) {
      if (f.status === 'rejected') { errors.push(f.reason?.message || String(f.reason)); continue; }
      for (const x of f.value.r || []) {
        const url = x.shareUrl || x.share_url || x.url || (x.backend_urn ? `https://www.linkedin.com/feed/update/${x.backend_urn}` : '');
        const at = x.created_time ? new Date(Number(x.created_time) * (Number(x.created_time) < 1e12 ? 1000 : 1)) : null;
        if (!url || posts.has(url) || !String(x.text || '').trim() || (at && at.getTime() < since)) continue;
        posts.set(url, { url, topic: f.value.topic, text: String(x.text || ''), author: x.actor_name || '', authorUrl: x.actor_profile_url || '', headline: x.actor_description || '',
          picture: x.actor_image || '', at, likes: Number(x.numLikes) || 0, comments: Number(x.numComments) || 0 });
      }
    }
    if (!posts.size && errors.length) throw httpError(502, `The LinkedIn post search failed: ${errors[0]}`);

    // 2) The AI judges how closely each post relates to the Context.
    const all = [...posts.values()].slice(0, 80);
    let scored = [];
    if (all.length) {
      const context = await contextText();
      const r = await ai.generateJSON({
        system: [
          'You judge LinkedIn posts for a B2B company. Score each post 0–100 for how closely its subject relates to what the company offers: the problems it solves, the work its buyers do, the outcomes they want (see the context).',
          '80–100: squarely about it. 50–79: clearly related. Below 50: only loosely related, off topic, job ads, event spam or ads. "reason": one short sentence on the connection.',
          '', '<context>', context || '(No context documents.)', '</context>',
        ].join('\n'),
        prompt: ['Posts:', ...all.map((p, i) => `\n[${i + 1}] ${p.author}${p.headline ? ` – ${clip(p.headline, 120)}` : ''} (search word: ${p.topic})\n${clip(p.text, 500)}`), '', 'Return a score for every post, using the number in brackets as id.'].join('\n'),
        schema: POST_SCORE_SCHEMA, name: 'engaged_posts',
        mockResult: () => ({ posts: all.map((p, i) => ({ id: i + 1, score: isPersonUrl(p.authorUrl) && p.likes >= 50 ? 75 : 35, reason: `About ${p.topic}.` })) }),
      });
      scored = (r.data.posts || []).filter((x) => all[x.id - 1]).map((x) => ({ ...all[x.id - 1], score: Math.max(0, Math.min(100, Math.round(Number(x.score) || 0))), reason: clip(x.reason, 300) }));
    }
    const relevant = scored.filter((p) => p.score >= SCAN_MIN_SCORE).sort((a, b) => b.score - a.score || (b.comments + b.likes) - (a.comments + a.likes));

    // 3) The authors, and the people who commented on or reacted to the most relevant posts.
    const rows = [];
    const add = (r) => { const key = keyOf(r.url); if (key && isPersonUrl(key) && r.name) rows.push({ ...r, key }); };
    for (const p of relevant) add({ url: p.authorUrl, name: p.author, headline: p.headline, picture: p.picture, kind: 'post', text: p.text, post: p });
    const deep = relevant.filter((p) => p.comments || p.likes).slice(0, SCAN_DEEP_POSTS);
    const more = await Promise.allSettled(deep.flatMap((p) => [
      linkup.getPostComments(from.id, p.url, { count: SCAN_COMMENTS }).then((cs) => {
        for (const c of cs || []) {
          const who = c.commenter || {};
          add({ url: who.linkedin_url || who.profile_url, name: who.name, headline: who.occupation || '', picture: who.profile_picture || '', kind: 'comment', text: c.comment_text || c.text || '',
            at: c.created_time ? new Date(Number(c.created_time) * (Number(c.created_time) < 1e12 ? 1000 : 1)) : null, post: p });
        }
      }),
      linkup.getPostReactions(from.id, p.url, { count: SCAN_REACTIONS }).then((rs) => {
        for (const x of rs || []) add({ url: x.profile_url, name: x.name, headline: x.subtitle || '', picture: x.profile_picture || '', kind: 'reaction', reaction: x.type || null, post: p });
      }),
    ]));
    for (const m of more) if (m.status === 'rejected') errors.push(m.reason?.message || String(m.reason));
    for (const r of rows) {
      const p = r.post;
      await db.run(`INSERT INTO topic_engagements (person_key, name, headline, picture, kind, text, reaction_type, post_url, post_text, post_author, topic, score, reason, occurred_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
        ON CONFLICT (person_key, post_url, kind) DO UPDATE SET name = EXCLUDED.name, headline = EXCLUDED.headline, picture = EXCLUDED.picture, text = EXCLUDED.text,
          score = EXCLUDED.score, reason = EXCLUDED.reason, detected_at = now()`,
      [r.key, clip(r.name, 200), clip(r.headline, 300), r.picture || '', r.kind, clip(r.text, 1500), r.reaction || null, p.url, clip(p.text, 1500),
        r.kind === 'post' ? '' : clip(p.author, 200), p.topic, p.score, p.reason, r.at || p.at || null]);
    }
    await putSetting('engaged_scanned_at', new Date().toISOString());
    const status = await engagedStatus();
    return { ...status, found: posts.size, relevant: relevant.length, deep: deep.length, saved: rows.length, error: errors[0] || null };
  }

  /** The latest finished web check against the current company criteria, per person. */
  async function webChecks(keys) {
    const criteria = await getCompanyCriteria();
    if (!criteria || !keys.length) return {};
    const rows = await db.all(`SELECT DISTINCT ON (person_key) person_key, result, created_at FROM person_research
      WHERE person_key = ANY($1::text[]) AND status = 'completed' AND criteria = $2 AND created_at > now() - interval '${RESEARCH_FRESH_DAYS} days'
      ORDER BY person_key, id DESC`, [keys, criteria]);
    const out = {};
    for (const r of rows) {
      const c = asJson(r.result)?.criteria_check;
      if (c?.overall) out[r.person_key] = { overall: c.overall, summary: stripCitations(c.summary || ''), at: iso(r.created_at) };
    }
    return out;
  }

  // ---------- Build a list ----------
  async function build({ source = 'all', user, criteria, prompt: searchPrompt, companyCriteria: useCompanyCriteria = false, via = 'linkedin' }) {
    if (!SOURCES.includes(source)) throw httpError(400, 'Unknown list type.');
    const companyCriteria = useCompanyCriteria ? await getCompanyCriteria() : '';
    if (useCompanyCriteria && !companyCriteria) throw httpError(400, 'There are no company criteria yet. Add them under Context, or turn off “Use company criteria”.');
    let candidates;
    let request = null;
    let usedCriteria = null;
    if (source === 'discover' && via === 'clay') {
      request = await savePrompt(searchPrompt || await getPrompt());
      if (!request) throw httpError(400, 'Write who you want to find first.');
      candidates = await clayCandidates(request, { companyCriteria });
    } else if (source === 'discover') {
      if (searchPrompt !== undefined && searchPrompt !== null) {
        request = await savePrompt(searchPrompt);
        usedCriteria = await saveCriteria(await criteriaFromPrompt(request, { companyCriteria }));
      } else usedCriteria = criteria ? await saveCriteria(criteria) : (await getCriteria()) || await suggestCriteria();
      candidates = await searchCandidates(usedCriteria);
    } else candidates = await collect(source);
    const connected = await connectedAccounts(candidates.map((c) => c.key));
    const checks = await webChecks(candidates.map((c) => c.key));
    let picks;
    let provider = null;
    if (candidates.length) {
      const context = await contextText();
      const cfg = await ai.config();
      const want = Math.min(MAX_PICKS, Math.max(Math.min(MIN_PICKS, candidates.length), Math.round(candidates.length / 2)));
      const system = [
        'You are a sales assistant for a B2B company. Every day you pick the people the user should work on today on LinkedIn.',
        'You get the company\'s context documents (what it sells, to whom, how) and a list of candidates with every signal we have about them: their LinkedIn activity, visits to our profiles, new connections. Each signal may have an earlier AI relevance score (0–100).',
        source === 'engaged'
          ? `These people were active on LinkedIn in the last 30 days around topics that relate to what the company offers: they wrote posts, commented on or reacted to posts. Pick the ${want} most worth contacting (fewer if fewer are genuinely worth it). Prefer: people who fit the ideal customer and buyer roles in the context, active engagement (own posts and comments say more than a like), fresh activity and posts close to what the company does. Leave out competitors, consultants selling the same thing, students and people with no buying role.`
          : source === 'discover'
          ? `These candidates were found by a ${via === 'clay' ? 'search in Clay\'s people database' : 'LinkedIn search'} and have no other signals. Pick the ${want} who best fit ${request ? 'the user\'s search request (below) and ' : ''}the ideal customer and buyer roles in the context, judged on their role, seniority and company (fewer if fewer genuinely fit – leave out anyone who does not fit). "why" must say what in their role or company fits.${request ? `\n\nThe user's search request:\n${request}` : ''}`
          : `Pick the ${want} people most worth contacting today (fewer if fewer are genuinely worth it). Prefer: strong fit with the ideal customer and buyer roles in the context, fresh and specific signals, several signals on the same person, and people we are already connected to (easier to reach).`,
        source === 'engaged'
          ? `For each pick give: priority (0–100); "did" – what the person actually did, concretely: which post (its subject and author), what they wrote or how they reacted, and when; at most ${ENGAGED_TEXT_MAX} characters; "why" – why this is relevant for the user and their company, tying the person's role and what they engaged in to what the company offers; at most ${ENGAGED_TEXT_MAX} characters; and "approach": a short suggestion for how to open the conversation.`
          : 'For each pick give: priority (0–100), "why" – one or two concrete sentences on why to contact them now, naming the actual signal – and "approach": a short suggestion for how to open the conversation.',
        'Base everything only on the information given; do not invent facts.',
        companyCriteria ? companyCriteriaRule(companyCriteria) : null,
        languageInstruction(cfg.language),
        '',
        '<context>',
        context || '(No context documents have been added yet.)',
        '</context>',
      ].filter((l) => l !== null).join('\n');
      const prompt = [
        'Candidates:',
        ...candidates.map((c, i) => [
          `\n[${i + 1}] ${c.name || 'Unknown'}${c.headline ? ` – ${c.headline}` : ''}${c.company && !String(c.headline).includes(c.company) ? ` (${c.company})` : ''}`,
          `Connected to us: ${(connected[c.key] || []).length ? 'yes' : 'no'}`,
          checks[c.key] ? `Web check of the company against the company criteria (${checks[c.key].at}): ${checks[c.key].overall} – ${clip(checks[c.key].summary, 300)}` : null,
          ...c.signals.map((s) => `- ${iso(s.at) || '?'} · ${s.title}${s.score != null ? ` · score ${s.score}` : ''}${s.text ? `: ${clip(s.text, 300)}` : ''}${s.reason ? ` (why relevant: ${clip(s.reason, 200)})` : ''}`),
        ].filter((l) => l !== null).join('\n')),
        '',
        'Return the picks, using the number in brackets as id.',
      ].join('\n');
      try {
        const r = await ai.generateJSON({
          system, prompt, schema: source === 'engaged' ? ENGAGED_PICK_SCHEMA : PICK_SCHEMA, name: 'today_picks',
          mockResult: () => ({ picks: candidates.slice(0, want).map((c, i) => ({ id: i + 1, priority: Math.max(10, Math.min(100, Math.round(c.rank))),
            did: `${c.signals[0].title}${c.signals[0].at ? ` (${iso(c.signals[0].at)})` : ''}${c.signals[0].text ? `: “${clip(c.signals[0].text, 160)}”` : ''}.`,
            why: source === 'engaged' ? `${c.headline ? `As ${c.headline}, ${c.name.split(' ')[0]}` : 'They'} engage in a topic close to what you offer. ${c.signals[0].reason || ''}`.trim()
              : `${c.signals[0].title}${c.signals[0].text ? ` – “${clip(c.signals[0].text, 80)}”` : ''}. ${c.signals[0].reason || 'Fits what you offer.'}`,
            approach: c.signals[0].angle || 'Refer to the signal and ask a short question.' })) }),
        });
        provider = r.provider;
        const seen = new Set();
        picks = (r.data.picks || []).filter((p) => candidates[p.id - 1] && !seen.has(p.id) && seen.add(p.id)).slice(0, MAX_PICKS)
          .map((p) => ({ c: candidates[p.id - 1], priority: Math.max(0, Math.min(100, Math.round(Number(p.priority) || 0))),
            why: source === 'engaged' ? fit(p.why, ENGAGED_TEXT_MAX) : clip(p.why, 600), approach: clip(p.approach, 400), did: source === 'engaged' ? fit(p.did, ENGAGED_TEXT_MAX) : '' }));
      } catch (err) {
        if (err.status === 400) throw err; // no AI provider connected
        log(`Today list: AI ranking failed, using signal scores instead: ${err.message}`);
        picks = null;
        provider = 'fallback';
      }
      if (!picks) {
        picks = candidates.slice(0, want).map((c) => ({ c, priority: Math.min(100, Math.round(c.rank)), why: fit(c.signals[0].reason || 'Engaged in a topic close to what you offer.', ENGAGED_TEXT_MAX), approach: c.signals[0].angle || '',
          did: source === 'engaged' ? fit(`${c.signals[0].title}${c.signals[0].text ? `: “${c.signals[0].text}”` : ''}`, ENGAGED_TEXT_MAX) : '' }));
        if (source !== 'engaged') for (const p of picks) p.why = [p.c.signals[0].title, p.c.signals[0].reason].filter(Boolean).join(' – ');
      }
      picks.sort((a, b) => b.priority - a.priority);
    } else picks = [];

    const list = await db.get('INSERT INTO today_lists (source, created_by, candidate_count, provider, company_criteria) VALUES ($1, $2, $3, $4, $5) RETURNING *',
      [source, user || '', candidates.length, provider, !!companyCriteria]);
    for (const [i, p] of picks.entries()) {
      const { c } = p;
      await db.run(`INSERT INTO today_items (list_id, rank, person_key, name, headline, picture, company, profile_url, priority, why, approach, signals, did)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [list.id, i + 1, c.key, clip(c.name, 200), clip(c.headline, 300), c.picture || '', clip(c.company, 200), c.profile_url, p.priority, p.why, p.approach, JSON.stringify(c.signals), p.did || '']);
    }
    return get(list.id);
  }

  async function latest(source = 'all') {
    const l = await db.get(`SELECT id FROM today_lists WHERE source = $1 AND created_at > now() - interval '18 hours' ORDER BY id DESC LIMIT 1`, [source]);
    return l ? get(l.id) : null;
  }

  async function get(listId) {
    const list = await db.get('SELECT * FROM today_lists WHERE id = $1', [listId]);
    if (!list) throw httpError(404, 'The list does not exist.');
    const items = await db.all('SELECT * FROM today_items WHERE list_id = $1 AND NOT dismissed ORDER BY rank', [listId]);
    const connected = await connectedAccounts(items.map((i) => i.person_key));
    try {
      await verifyConnections(items.map((i) => ({ key: i.person_key, profile_url: i.profile_url, name: i.name, headline: i.headline, picture: i.picture,
        signals: typeof i.signals === 'string' ? JSON.parse(i.signals) : i.signals || [] })), connected);
    } catch (err) { log(`Could not verify connections: ${err.message}`); }
    const criteriaNow = await getCompanyCriteria();
    // People who went into cool down after the list was made (written to from another list or page) leave the list.
    const cooled = excludedKeys ? await excludedKeys(items.map((i) => ({ key: i.person_key, name: i.name, profile_url: i.profile_url }))) : new Set();
    const out = [];
    for (const it of items) {
      const msgs = await db.all('SELECT * FROM prospect_messages WHERE lookup_id IS NULL AND person_key = $1 ORDER BY id DESC', [it.person_key]);
      const sentHere = msgs.find((m) => m.status === 'scheduled' || m.status === 'sending' || (m.status === 'sent' && new Date(m.sent_at) >= new Date(list.created_at)));
      if (cooled.has(it.person_key) && !sentHere) continue;
      const research = await db.get('SELECT * FROM person_research WHERE person_key = $1 ORDER BY id DESC LIMIT 1', [it.person_key]);
      out.push({
        id: it.id, rank: it.rank, key: it.person_key, name: it.name, headline: it.headline, picture: it.picture, company: it.company,
        profile_url: it.profile_url, priority: it.priority, why: it.why, approach: it.approach, did: it.did || '',
        signals: typeof it.signals === 'string' ? JSON.parse(it.signals) : it.signals || [],
        accounts: connected[it.person_key] || [],
        draft: msgs.find((m) => m.status === 'draft') || null,
        sent: sentHere || null,
        research: research ? { ...publicResearch(research), criteriaCurrent: !!criteriaNow && research.criteria === criteriaNow } : null,
      });
    }
    return { list, items: out };
  }

  // ---------- Saved lists ----------
  /** Keeps a list until it is deleted, so it can be reopened later without searching again. */
  async function saveList(listId, name) {
    const clean = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const list = await db.get(`UPDATE today_lists SET saved_at = COALESCE(saved_at, now()), name = $2 WHERE id = $1 RETURNING *`, [listId, clean]);
    if (!list) throw httpError(404, 'The list does not exist.');
    return list;
  }

  /** Deletes a list. Unsent drafts written for it are discarded; sent messages stay in Cool down and the inbox. */
  async function deleteList(listId) {
    const list = await db.get('SELECT id FROM today_lists WHERE id = $1', [listId]);
    if (!list) throw httpError(404, 'The list does not exist.');
    await db.run(`UPDATE prospect_messages SET status = 'discarded' WHERE status = 'draft'
      AND today_item_id IN (SELECT id FROM today_items WHERE list_id = $1)`, [listId]);
    await db.run('DELETE FROM today_lists WHERE id = $1', [listId]);
  }

  /** The saved lists of one kind, newest first, with how far each has been worked through. */
  async function savedLists(source) {
    return db.all(`SELECT l.id, l.name, l.source, l.created_at, l.saved_at, l.candidate_count,
        (SELECT COUNT(*)::int FROM today_items i WHERE i.list_id = l.id) AS total,
        (SELECT COUNT(*)::int FROM today_items i WHERE i.list_id = l.id AND i.dismissed) AS dismissed,
        (SELECT COUNT(DISTINCT m.today_item_id)::int FROM prospect_messages m JOIN today_items i ON i.id = m.today_item_id
          WHERE i.list_id = l.id AND NOT i.dismissed AND m.status IN ('sent', 'scheduled', 'sending')) AS sent
      FROM today_lists l WHERE l.saved_at IS NOT NULL AND ($1::text IS NULL OR l.source = $1::text)
      ORDER BY l.saved_at DESC, l.id DESC LIMIT 100`, [source || null]);
  }

  async function dismiss(itemId) {
    const it = await db.get('UPDATE today_items SET dismissed = true WHERE id = $1 RETURNING person_key', [itemId]);
    if (!it) throw httpError(404, 'The person is not on the list.');
    await db.run(`INSERT INTO today_dismissed (person_key, until) VALUES ($1, now() + interval '${DISMISS_DAYS} days')
      ON CONFLICT (person_key) DO UPDATE SET until = EXCLUDED.until`, [it.person_key]);
  }

  // ---------- What we know about the recipient ----------
  async function profileFor(senderId, url) {
    const cached = await db.get(`SELECT * FROM person_profiles WHERE profile_url = $1 AND fetched_at > now() - interval '${PROFILE_CACHE_DAYS} days'`, [url]);
    if (cached) return { data: typeof cached.data === 'string' ? JSON.parse(cached.data) : cached.data, fetchedBy: cached.fetched_by };
    try {
      const data = await linkup.getProfile(senderId, url);
      const slim = {
        name: [data.first_name, data.last_name].filter(Boolean).join(' '), headline: data.headline || '', location: data.location || '',
        industry: data.industry || '', summary: clip(data.summary, 1200), relationship: data.relationship || '',
        experience: (data.experience || []).slice(0, 5).map((e) => ({ title: e.title, company: e.company, start: e.start_date, end: e.end_date || '', description: clip(e.description, 300) })),
      };
      await db.run(`INSERT INTO person_profiles (profile_url, data, fetched_by, fetched_at) VALUES ($1, $2, $3, now())
        ON CONFLICT (profile_url) DO UPDATE SET data = EXCLUDED.data, fetched_by = EXCLUDED.fetched_by, fetched_at = now()`, [url, JSON.stringify(slim), senderId]);
      return { data: slim, fetchedBy: senderId };
    } catch (err) {
      log(`Could not fetch the profile ${url}: ${err.message}`);
      return { data: null, fetchedBy: null };
    }
  }

  /** The LinkedIn conversation between the sending account and the person, oldest first. */
  async function conversationWith(senderId, url) {
    let messages = [];
    try {
      if (linkup.getConversationFor) ({ messages } = await linkup.getConversationFor(senderId, url, { count: CONVO_COUNT }));
      else if (linkup.getConversation && senderId === linkup.accountId) ({ messages } = await linkup.getConversation(url, { count: CONVO_COUNT }));
    } catch { return { ok: false, messages: [] }; }
    return {
      ok: true,
      messages: (messages || []).slice(0, CONVO_COUNT).reverse()
        .map((m) => ({ fromUs: !!m.sender_info?.is_me, at: m.timestamp ? new Date(m.timestamp) : null, text: String(m.text || '').trim() || (m.attachments?.length ? '[attachment]' : '') }))
        .filter((m) => m.text),
    };
  }

  /** Everything we know about earlier contact between the sender and the recipient. */
  async function historyBetween(sender, it) {
    const convo = await conversationWith(sender.id, it.profile_url);
    const sent = await db.all(`SELECT text, mode, sent_at, sender_account_id, sender_account_name FROM prospect_messages
      WHERE person_key = $1 AND status = 'sent' ORDER BY sent_at DESC LIMIT 6`, [it.key]);
    const fromSender = sent.filter((h) => h.sender_account_id === sender.id);
    const fromColleagues = sent.filter((h) => h.sender_account_id !== sender.id);
    const conn = await db.get('SELECT detected_at, baseline FROM linkedin_connections WHERE account_id = $1 AND profile_url = $2', [sender.id, it.key]);
    const first = String(it.name || '').split(' ')[0] || 'them';
    const msgs = convo.messages;
    const last = msgs[msgs.length - 1];
    const lastOurs = [...msgs].reverse().find((m) => m.fromUs);
    const lastTheirs = [...msgs].reverse().find((m) => !m.fromUs);
    // Our own sends since their last reply (LinkedIn conversation first; our records if it couldn't be read).
    const unanswered = msgs.length
      ? msgs.filter((m) => m.fromUs && (!lastTheirs || m.at > lastTheirs.at)).length
      : fromSender.filter((h) => h.mode === 'message').length;
    const daysAgo = (d) => (d ? Math.max(0, Math.round((Date.now() - new Date(d).getTime()) / 86400e3)) : null);

    let situation;
    if (msgs.length && last && !last.fromUs) {
      situation = `${first} wrote last (${daysAgo(last.at)} days ago) and is waiting for an answer from the sender. Reply to what they actually said first.`;
    } else if (msgs.length && unanswered) {
      situation = `The sender wrote last (${daysAgo(lastOurs?.at)} days ago) and ${first} has not answered ${unanswered === 1 ? 'that message' : `the last ${unanswered} messages`}. This is a follow-up: do not repeat the earlier message, add something new and make it easy to answer – no guilt-tripping about the missing reply.`;
    } else if (!msgs.length && fromSender.length) {
      situation = `The sender has contacted ${first} before (${fromSender.map((h) => `${h.mode === 'invite' ? 'connection request' : 'message'} ${daysAgo(h.sent_at)} days ago`).join(', ')}) without any conversation following. Treat this as a follow-up, not a first contact.`;
    } else if (!convo.ok) {
      situation = `The LinkedIn conversation with ${first} could not be read right now, so there may be earlier messages we cannot see. Write so it works both as a first message and as a continuation – do not claim it is the first contact.`;
    } else if (!msgs.length) {
      situation = `There is no earlier conversation between the sender and ${first}. This is the first message${conn && !conn.baseline ? ` – they connected ${daysAgo(conn.detected_at)} days ago` : ''}.`;
    }
    const lines = msgs.map((m) => `${m.fromUs ? `${sender.name} (sender)` : first} · ${m.at ? iso(m.at) : '?'}: ${clip(m.text, 500)}`);

    // A short note for the person who sends the message, shown on the draft.
    let note;
    if (msgs.length) {
      note = `Based on the conversation with ${first} (${msgs.length} ${msgs.length === 1 ? 'message' : 'messages'}`
        + `${last ? `, last from ${last.fromUs ? sender.name : first}${last.at ? ` on ${iso(last.at)}` : ''}` : ''})`;
    } else if (fromSender.length) note = `Follow-up on ${fromSender.length === 1 ? 'an earlier message' : `${fromSender.length} earlier messages`} from ${sender.name}`;
    else note = convo.ok ? `No earlier conversation between ${sender.name} and ${first}` : `Couldn't read the earlier conversation from LinkedIn`;
    if (fromColleagues.length) note += ` · ${fromColleagues[0].sender_account_name || 'a colleague'} has also contacted ${first}`;

    return { messages: msgs, lines, fromSender, fromColleagues, situation, note, waitingOnUs: !!(last && !last.fromUs), unanswered };
  }

  // ---------- Write the message ----------
  async function generate({ itemId, senderAccountId, user }) {
    const { items } = await get((await db.get('SELECT list_id FROM today_items WHERE id = $1', [itemId]) || {}).list_id || 0);
    const it = items.find((x) => x.id === itemId);
    if (!it) throw httpError(404, 'The person is not on the list.');
    const accounts = await listAccounts();
    const sender = accounts.find((a) => a.id === senderAccountId) || accounts.find((a) => it.accounts.some((c) => c.id === a.id))
      || accounts.find((a) => a.id === linkup.accountId) || accounts[0];
    if (!sender) throw httpError(400, 'No connected LinkedIn account to send from.');

    const profile = await profileFor(sender.id, it.profile_url);
    let mode;
    if (it.accounts.some((a) => a.id === sender.id)) mode = 'message';
    else if (profile.data && profile.fetchedBy === sender.id && /^1st/i.test(profile.data.relationship)) mode = 'message';
    else {
      const { status } = await linkup.checkConnectionFor(sender.id, it.profile_url);
      if (status === 'connected') mode = 'message';
      else if (status === 'pending_sent') throw httpError(409, `${sender.name} has already sent ${it.name} a connection request that is waiting for a reply.`);
      else mode = 'invite';
      if (status === 'connected') await rememberConnection(db, { accountId: sender.id, accountName: sender.name, profileUrl: it.key, name: it.name, jobTitle: it.headline, picture: it.picture });
    }
    const hist = await historyBetween(sender, it);
    const viewedSender = it.signals.some((s) => s.type === 'viewer' && s.viewed_account_id === sender.id);
    const research = await db.get(`SELECT * FROM person_research WHERE person_key = $1 AND status = 'completed'
      AND created_at > now() - interval '${RESEARCH_FRESH_DAYS} days' ORDER BY id DESC LIMIT 1`, [it.key]);
    const rs = research ? asJson(research.result) : null;

    const cfg = await ai.config();
    const context = await contextText();
    const nmax = await noteMax(sender.id);
    const system = [
      'You write LinkedIn outreach on behalf of a person at a B2B company. Use the context documents for what the company does, who it helps, and its tone of voice.',
      mode === 'message'
        ? 'Write a direct LinkedIn message to an existing first-degree connection. 2–5 short sentences, at most 600 characters. Open with the most relevant concrete thing we know about them right now (their activity, their role), connect it to how the sender\'s company can help, and end with one low-friction question. No subject line.'
        : `Write the note for a LinkedIn connection request. ${inviteRule(nmax)} Give a genuine, specific reason to connect based on what we know about them. No sales pitch, no links.`,
      'The history between the sender and the recipient decides what kind of message this is. Read it first and write the next natural message in that relationship:',
      '- If there is an earlier conversation, continue it: match its tone and level of familiarity, refer back to what was said when it helps, and never introduce the sender or the company again as if they had not met.',
      '- If the recipient wrote last, answer what they said before anything else. If they asked a question, answer it. If they said no, not now, or asked not to be contacted, respect it – write a short, gracious reply or, only if a long time has passed and there is a clear new reason, a light check-in.',
      '- If the sender wrote last without an answer, this is a follow-up: short, adds something new (often the current signal), no "just following up" or "bumping this", no reproach.',
      '- Never repeat a sentence, question or offer that was already sent. Do not contradict anything the sender said earlier.',
      '- If a colleague has already been in touch, do not act as if the company has never contacted them.',
      '- If there is no history, write a first message.',
      viewedSender
        ? 'The recipient recently viewed the sender\'s LinkedIn profile; you may mention it lightly and naturally, never in a pushy way.'
        : 'Never say that we track, watch or monitor them, and do not mention profile views.',
      'Sound like a real person: plain words, no hype, no buzzwords, no flattery, no emojis, no placeholders like [Name]. Use the recipient\'s first name. Do not invent facts that are not in the inputs. Do not sign with a name.',
      rs ? 'You also get web research on the recipient and their company. If a finding gives a natural, specific reason to talk that relates to what the sender\'s company does, you may build the opening on it instead of the LinkedIn signal. Use at most one or two facts, refer to them the way a well-informed person would (e.g. "saw that you …"), and never say or imply that you researched them. Ignore findings the research marks as uncertain.' : null,
      languageInstruction(cfg.language),
      '',
      '<context>',
      context || '(No context documents added yet.)',
      '</context>',
    ].filter((x) => x != null).join('\n');
    const p = profile.data;
    const prompt = [
      `Sender: ${sender.name}`,
      `Recipient: ${it.name}${it.headline ? ` – ${it.headline}` : ''}`,
      p?.location ? `Location: ${p.location}` : null,
      p?.industry ? `Industry: ${p.industry}` : null,
      p?.experience?.length ? `Experience:\n${p.experience.map((e) => `- ${e.title || '?'} at ${e.company || '?'} (${e.start || '?'}–${e.end || 'now'})${e.description ? `: ${e.description}` : ''}`).join('\n')}` : null,
      p?.summary ? `About: ${p.summary}` : null,
      '',
      'What is happening now (signals):',
      ...it.signals.map((s) => `- ${iso(s.at) || '?'} · ${s.title}${s.text ? `: "${s.text}"` : ''}${s.quote ? ` (on: "${s.quote}")` : ''}`),
      '',
      it.did ? `What they did on LinkedIn recently: ${it.did}` : null,
      `Why contact them today: ${it.why}`,
      it.approach ? `Suggested approach: ${it.approach}` : null,
      '',
      `History between ${sender.name} and ${it.name}:`,
      hist.situation || null,
      hist.lines.length ? `LinkedIn conversation (oldest first):\n${hist.lines.join('\n')}` : null,
      !hist.lines.length && hist.fromSender.length ? `Sent earlier from ${sender.name}:\n${hist.fromSender.map((h) => `- ${iso(h.sent_at)} (${h.mode === 'invite' ? 'connection request note' : 'message'}): ${clip(h.text, 400)}`).join('\n')}` : null,
      hist.fromColleagues.length ? `Sent earlier by colleagues:\n${hist.fromColleagues.map((h) => `- ${iso(h.sent_at)} from ${h.sender_account_name || '?'} (${h.mode === 'invite' ? 'connection request note' : 'message'}): ${clip(h.text, 300)}`).join('\n')}` : null,
      rs ? `\nWeb research (${iso(research.created_at)}, identity match: ${rs.identity?.confidence || '?'}):\n${researchText(rs)}` : null,
    ].filter((x) => x != null).join('\n');
    const first = String(it.name || '').split(' ')[0];
    const r = await ai.generateJSON({
      system, prompt, schema: TEXT_SCHEMA, name: 'linkedin_text',
      mockResult: () => ({ text: mode === 'message' && hist.waitingOnUs
        ? `Hi ${first}, thanks for your message – ${it.signals[0]?.title ? `and I saw: ${it.signals[0].title.toLowerCase()}.` : 'good to hear from you.'} Happy to continue the conversation – what would be most useful for you?`
        : mode === 'message'
        ? `Hi ${first}, ${it.signals[0]?.title ? `I noticed: ${it.signals[0].title.toLowerCase()}.` : ''} That's close to what we help teams with every day. How are you handling it today?`
        : `Hi ${first}, ${it.signals[0]?.title ? `${it.signals[0].title.toLowerCase()} caught my eye` : 'your work caught my eye'} – would be great to connect.` }),
    });
    let text = String(r.data.text || '').trim();
    text = mode === 'invite' ? fitInviteNote(text, nmax) : text.slice(0, MESSAGE_MAX);
    await db.run("UPDATE prospect_messages SET status = 'discarded' WHERE lookup_id IS NULL AND person_key = $1 AND status = 'draft'", [it.key]);
    const row = await db.get(`INSERT INTO prospect_messages (lookup_id, today_item_id, person_key, person_name, profile_url, sender_account_id, sender_account_name, mode, text, status, provider, model, created_by, history_note)
      VALUES (NULL, $1, $2, $3, $4, $5, $6, $7, $8, 'draft', $9, $10, $11, $12) RETURNING *`,
    [it.id, it.key, it.name, it.profile_url, sender.id, sender.name, mode, text, r.provider, r.model, user || '', hist.note]);
    return row;
  }

  // ---------- Web research on a person and their company ----------
  async function research({ itemId, user }) {
    const it = await db.get('SELECT * FROM today_items WHERE id = $1', [itemId]);
    if (!it) throw httpError(404, 'The person is not on the list.');
    const running = await db.get(`SELECT * FROM person_research WHERE person_key = $1 AND status = 'running' AND created_at > now() - interval '15 minutes'
      ORDER BY id DESC LIMIT 1`, [it.person_key]);
    if (running) return publicResearch(running);
    const accounts = await listAccounts().catch(() => []);
    const fetcher = accounts.find((a) => a.id === linkup.accountId) || accounts[0];
    const profile = fetcher ? await profileFor(fetcher.id, it.profile_url) : { data: null };
    const p = profile.data;
    const company = it.company || p?.experience?.find((e) => !e.end)?.company || p?.experience?.[0]?.company || '';
    const signals = typeof it.signals === 'string' ? JSON.parse(it.signals) : it.signals || [];
    const context = await contextText();
    const criteria = await getCompanyCriteria();
    const cfg = await ai.config();
    const instructions = [
      'You research a B2B prospect on the web before a salesperson contacts them on LinkedIn.',
      'Goal: find recent, verifiable facts about the person and their current company that relate to what the seller offers (see the context documents) and that make a natural, specific opening for a conversation. Examples: the company\'s news, growth, hiring, funding, new markets, launches, partnerships, problems or priorities they talk about, the person\'s talks, articles, interviews, podcasts or posts.',
      'Search the web. Prefer the last 12 months and say when something happened. Every finding must have a source URL you actually found. Do not invent anything; if you find little, return fewer findings.',
      'Make sure you have the right person: match name, title and company with the LinkedIn data given. If you cannot confirm the identity, say so in identity.note, set confidence low and keep to company facts.',
      'Only professional, public information. Never include private life, family, health, address, political or religious views, or anything sensitive.',
      'For each finding explain in "relevance" how it connects to the seller\'s offer. Then write 2–3 short conversation openers the salesperson could use on LinkedIn – specific, natural, no flattery, no pitch, each built on a finding.',
      criteria ? criteriaCheckRule(criteria) : null,
      languageInstruction(cfg.language),
      '',
      '<context>',
      context || '(No context documents have been added yet – focus on what the company is working on right now.)',
      '</context>',
    ].filter((l) => l !== null).join('\n');
    const input = [
      `Person: ${it.name || p?.name || 'Unknown'}`,
      it.headline || p?.headline ? `LinkedIn headline: ${it.headline || p.headline}` : null,
      company ? `Current company: ${company}` : null,
      p?.location ? `Location: ${p.location}` : null,
      p?.industry ? `Industry: ${p.industry}` : null,
      p?.experience?.length ? `Experience:\n${p.experience.map((e) => `- ${e.title || '?'} at ${e.company || '?'} (${e.start || '?'}–${e.end || 'now'})`).join('\n')}` : null,
      p?.summary ? `About: ${clip(p.summary, 600)}` : null,
      `LinkedIn: ${it.profile_url}`,
      signals.length ? `\nWhat we already know from LinkedIn:\n${signals.map((s) => `- ${s.title}${s.text ? `: ${clip(s.text, 200)}` : ''}`).join('\n')}` : null,
    ].filter((x) => x != null).join('\n');
    const r = await ai.researchStart({
      instructions, input, schema: criteria ? RESEARCH_CRITERIA_SCHEMA : RESEARCH_SCHEMA, name: 'prospect_research',
      mockResult: () => ({
        ...(criteria ? { criteria_check: mockCriteriaCheck(criteria, company) } : {}),
        identity: { confidence: 'high', note: 'Name, title and company match the LinkedIn profile.' },
        summary: `${it.name} is ${it.headline || 'working'}${company ? ` at ${company}` : ''}. Test mode – no real web search was made.`,
        company: { name: company || 'Example AB', website: 'https://example.com', what_they_do: 'Makes software for B2B sales teams.' },
        findings: [
          { about: 'company', title: `${company || 'The company'} is hiring three salespeople`, detail: 'Three open sales roles posted in the last month.', relevance: 'A growing sales team needs more meetings booked – close to what you offer.', date: '2026-11', source_url: 'https://example.com/jobs' },
          { about: 'person', title: `${it.name} spoke about outbound at a conference`, detail: 'Talked about how hard it is to get replies on cold outreach.', relevance: 'A problem your offer solves.', date: '2026-10', source_url: 'https://example.com/talk' },
        ],
        openers: [`Saw that ${company || 'you'} are growing the sales team – how are you thinking about filling the new reps' calendars?`, 'Your talk on cold outreach hit home – what has worked best for you lately?'],
      }),
    });
    const row = await db.get(`INSERT INTO person_research (person_key, person_name, company, status, response_id, result, sources, error, provider, model, created_by, finished_at, criteria)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *`,
    [it.person_key, it.name || '', company, r.status, r.responseId || null, r.data ? JSON.stringify(r.data) : null, r.sources ? JSON.stringify(r.sources) : null,
      r.error || null, r.provider || 'chatgpt', r.model || null, user || '', r.status === 'running' ? null : new Date().toISOString(), criteria]);
    return publicResearch(row);
  }

  /**
   * Checks the people on a list against the company criteria on the web: starts a research for everyone who has no
   * research yet against the current criteria (fresh, running or done). Starts are spread out so one call stays short.
   */
  async function checkList({ listId, user, timeBudgetMs = 40000 }) {
    const criteria = await getCompanyCriteria();
    if (!criteria) throw httpError(400, 'Add company criteria under Context first – the check looks for signals that the company meets them.');
    const { items } = await get(listId);
    const t0 = Date.now();
    const todo = [];
    let skipped = 0;
    for (const it of items) {
      const last = await db.get(`SELECT status, criteria, created_at FROM person_research WHERE person_key = $1 AND status <> 'failed' ORDER BY id DESC LIMIT 1`, [it.key]);
      const fresh = last && last.criteria === criteria && (last.status === 'running' || Date.now() - new Date(last.created_at).getTime() < RESEARCH_FRESH_DAYS * 86400e3);
      if (fresh) skipped++; else todo.push(it);
    }
    const started = {};
    const errors = [];
    let left = 0;
    for (let k = 0; k < todo.length; k += 4) {
      if (Date.now() - t0 > timeBudgetMs) { left = todo.length - k; break; }
      await Promise.all(todo.slice(k, k + 4).map(async (it) => {
        try { started[it.id] = await research({ itemId: it.id, user }); } catch (err) { errors.push(`${it.name}: ${err.message}`); if (err.status === 400) throw err; }
      }));
    }
    return { started: Object.keys(started).length, skipped, left, research: started, errors };
  }

  /** The state of a research; asks OpenAI while it's still running. */
  async function researchStatus(id) {
    let row = await db.get('SELECT * FROM person_research WHERE id = $1', [id]);
    if (!row) throw httpError(404, 'Research not found.');
    if (row.status === 'running' && row.response_id) {
      let r;
      try { r = await ai.researchPoll(row.response_id); } catch (err) {
        if (Date.now() - new Date(row.created_at).getTime() < 15 * 60e3 && err.status !== 400) return publicResearch(row); // try again on the next poll
        r = { status: 'failed', error: err.message };
      }
      if (r.status === 'running' && Date.now() - new Date(row.created_at).getTime() > 15 * 60e3) r = { status: 'failed', error: 'The research took too long. Try again.' };
      if (r.status !== 'running') {
        row = await db.get(`UPDATE person_research SET status = $2, result = $3, sources = $4, error = $5, model = COALESCE($6, model), finished_at = now()
          WHERE id = $1 RETURNING *`, [id, r.status, r.data ? JSON.stringify(r.data) : null, r.sources ? JSON.stringify(r.sources) : null, r.error || null, r.model || null]);
      }
    }
    return publicResearch(row);
  }

  // ---------- Suggest a reply in the inbox ----------
  /** Everything we know about the person in an inbox conversation, as named sections (shown to the user and sent to the AI). */
  async function replyInputs(d) {
    const t = d.thread;
    const key = d.personKey || keyOf(t.profile_url);
    const first = String(t.name || '').split(' ')[0] || 'them';
    const sender = { id: t.account_id, name: t.account_name || 'the sender' };
    const msgs = (d.messages || []).filter((m) => m.text);

    const profile = t.profile_url ? await profileFor(sender.id, t.profile_url) : { data: null };
    const p = profile.data;
    const research = key ? await db.get(`SELECT * FROM person_research WHERE person_key = $1 AND status = 'completed'
      AND created_at > now() - interval '${RESEARCH_FRESH_DAYS} days' ORDER BY id DESC LIMIT 1`, [key]) : null;
    const rs = research ? asJson(research.result) : null;
    const item = key ? await db.get('SELECT why, approach, signals, company FROM today_items WHERE person_key = $1 ORDER BY id DESC LIMIT 1', [key]) : null;
    const signals = item ? (asJson(item.signals) || []) : [];
    const acts = key ? await db.all(`SELECT type, text, post_author_name, post_text, reaction_type, COALESCE(occurred_at, detected_at) AS at FROM linkedin_activities
      WHERE actor_profile_url = $1 ORDER BY COALESCE(occurred_at, detected_at) DESC LIMIT 5`, [key]).catch(() => []) : [];
    const sent = key ? await db.all(`SELECT text, mode, COALESCE(sent_at, created_at) AS at, sender_account_id, sender_account_name FROM prospect_messages
      WHERE person_key = $1 AND status = 'sent' ORDER BY COALESCE(sent_at, created_at) DESC LIMIT 8`, [key]) : [];
    const fromColleagues = sent.filter((h) => h.sender_account_id !== sender.id);
    const firstContact = sent.filter((h) => h.sender_account_id === sender.id).pop();
    const conn = key ? await db.get('SELECT detected_at, baseline FROM linkedin_connections WHERE account_id = $1 AND profile_url = $2', [sender.id, key]) : null;
    const contact = key ? await db.get('SELECT company, title, email, connection_status FROM contacts WHERE linkedin_url = $1', [key]).catch(() => null) : null;
    const viewed = key ? await db.get('SELECT last_seen_at FROM profile_viewers WHERE account_id = $1 AND viewer_url = $2', [sender.id, key]).catch(() => null) : null;
    const docs = await db.all('SELECT name, content FROM context_docs WHERE enabled ORDER BY id').catch(() => []);
    const company = item?.company || contact?.company || p?.experience?.find((e) => !e.end)?.company || p?.experience?.[0]?.company || '';

    const daysAgo = (x) => (x ? Math.max(0, Math.round((Date.now() - new Date(x).getTime()) / 86400e3)) : null);
    const last = msgs[msgs.length - 1];
    const lastTheirs = [...msgs].reverse().find((m) => !m.fromMe);
    const unanswered = msgs.filter((m) => m.fromMe && (!lastTheirs || new Date(m.at) > new Date(lastTheirs.at))).length;
    const lines = (arr) => arr.filter((x) => x != null && x !== '').join('\n');

    const sections = [
      { key: 'status', title: 'Status', text: last ? lines([
        last.fromMe
          ? `${sender.name} wrote last (${daysAgo(last.at) ?? '?'} days ago); ${first} has not answered ${unanswered > 1 ? `the last ${unanswered} messages` : 'it'} yet. Write a follow-up that adds something new – do not repeat what was said.`
          : `${first} wrote last (${daysAgo(last.at) ?? '?'} days ago) and is waiting for an answer from ${sender.name}. Answer what they actually said.`,
        `The conversation has ${msgs.length} ${msgs.length === 1 ? 'message' : 'messages'}${msgs[0]?.at ? `, starting ${iso(msgs[0].at)}` : ''}.`,
        firstContact ? `${sender.name} first contacted ${first} from playdesc on ${iso(firstContact.at)} (${firstContact.mode === 'invite' ? 'connection request' : 'message'}).` : null,
        conn && !conn.baseline ? `${first} connected with ${sender.name} on ${iso(conn.detected_at)}.` : conn ? `${first} is a first-degree connection of ${sender.name}.` : null,
        contact?.connection_status && contact.connection_status !== 'unknown' ? `Connection status in the contact list: ${contact.connection_status.replace(/_/g, ' ')}.` : null,
        d.queued?.length ? `Already scheduled from ${sender.name} and not yet sent: ${d.queued.map((q) => `"${clip(q.text, 200)}"`).join('; ')}. Do not repeat it.` : null,
        t.archived ? 'The conversation was marked as done earlier.' : null,
      ]) : '' },
      { key: 'conversation', title: `The conversation (${msgs.length} ${msgs.length === 1 ? 'message' : 'messages'})`,
        text: lines(msgs.slice(-30).map((m) => `${m.fromMe ? `${sender.name} (sender)` : first} · ${m.at ? iso(m.at) : '?'}: ${clip(m.text, 1200)}`)) },
      { key: 'person', title: `About ${first}`, text: lines([
        `${t.name || 'Unknown'}${t.headline ? ` – ${t.headline}` : ''}`,
        company ? `Company: ${company}` : null,
        p?.location ? `Location: ${p.location}` : null,
        p?.industry ? `Industry: ${p.industry}` : null,
        contact?.title || contact?.company ? `In the contact list: ${[contact.title, contact.company].filter(Boolean).join(' at ')}` : null,
        p?.experience?.length ? `Experience:\n${p.experience.map((e) => `- ${e.title || '?'} at ${e.company || '?'} (${e.start || '?'}–${e.end || 'now'})${e.description ? `: ${e.description}` : ''}`).join('\n')}` : null,
        p?.summary ? `About: ${p.summary}` : null,
        !p ? '(The LinkedIn profile could not be read.)' : null,
      ]) },
      { key: 'signals', title: 'Why playdesc suggested them, and signals', text: lines([
        item?.why ? `Why: ${item.why}` : null,
        item?.approach ? `Suggested approach: ${item.approach}` : null,
        signals.length ? `Signals:\n${signals.slice(0, 6).map((x) => `- ${iso(x.at) || '?'} · ${x.title}${x.text ? `: "${clip(x.text, 300)}"` : ''}`).join('\n')}` : null,
        viewed ? `${first} viewed ${sender.name}'s LinkedIn profile (last ${iso(viewed.last_seen_at)}).` : null,
      ]) },
      { key: 'activity', title: `Recent LinkedIn activity by ${first}`,
        text: lines(acts.map((x) => `- ${iso(x.at) || '?'} · ${activityWhat(x)}${x.text ? `: "${clip(x.text, 300)}"` : ''}${x.post_text && x.type !== 'post' ? ` (on: "${clip(x.post_text, 200)}")` : ''}`)) },
      { key: 'colleagues', title: 'Contact from colleagues',
        text: lines(fromColleagues.map((h) => `- ${iso(h.at)} from ${h.sender_account_name || '?'} (${h.mode === 'invite' ? 'connection request note' : 'message'}): ${clip(h.text, 300)}`)) },
      { key: 'research', title: 'Web research (ChatGPT)', researchId: research?.id || null,
        text: rs ? `From ${iso(research.created_at)}, identity match: ${rs.identity?.confidence || '?'}\n${researchText(rs)}` : '' },
      { key: 'context', title: `Your Context (${docs.length} ${docs.length === 1 ? 'document' : 'documents'})`,
        docs: docs.map((x) => ({ name: x.name, content: x.content })), text: docs.map((x) => x.name).join(', ') },
    ];
    return { t, key, first, sender, msgs, last, company, profile: p, rs, viewed, sections };
  }

  /**
   * Writes a suggested answer to an inbox conversation from everything we know (see replyInputs).
   * `d` is what inbox.thread() returns. The suggestion and exactly what it was based on are saved, so they can be
   * shown afterwards; nothing is sent.
   */
  async function suggestReply(d, { user } = {}) {
    const x = await replyInputs(d);
    const { t, first, sender, last } = x;
    if (!x.msgs.length) throw httpError(400, 'There is no conversation to answer yet.');
    const sec = Object.fromEntries(x.sections.map((s2) => [s2.key, s2.text]));

    const cfg = await ai.config();
    const context = await contextText();
    const system = [
      `You help ${sender.name}, who works at a B2B company, answer a LinkedIn conversation. Use the context documents for what the company does, who it helps, its offer and its tone of voice.`,
      'Read the whole conversation first. Then write the next message from the sender – the reply a thoughtful, experienced salesperson would send right now:',
      '- If the recipient asked something, answer it directly and concretely, using only facts from the context documents. If the answer is not in the inputs, do not make it up – say you will check, or ask a short clarifying question.',
      '- Move the conversation one natural step forward (often a short call or meeting, a relevant example, or one good question), at the pace the recipient sets. If they show interest, propose a concrete next step. If they are unsure, lower the bar.',
      '- If they said no, not now, or asked not to be contacted, accept it gracefully in one or two sentences and do not push.',
      '- Match their tone, length and level of formality. Keep it short: usually 1–4 sentences, at most 600 characters, unless their message needs a longer answer.',
      '- Never repeat a sentence, offer or question that was already sent, and do not contradict anything the sender said. Never introduce the sender or the company again as if they had not met.',
      '- Use what we know about the person (profile, recent LinkedIn activity, web research) only where it fits naturally – at most one detail. Never say or imply that we track, monitor or researched them' + (x.viewed ? ', but you may mention lightly that they looked at the sender\'s profile if it helps.' : '.'),
      '- Sound like a real person: plain words, no hype, no buzzwords, no flattery, no emojis, no placeholders like [Name] or [link]. Do not sign with a name.',
      `Write the reply in the language ${first} writes in. If that is unclear: ${languageInstruction(cfg.language)}`,
      'Also write "note": one or two short sentences in English for the sender – what the situation is and what the reply tries to achieve. It is not sent.',
      '',
      '<context>',
      context || '(No context documents added yet.)',
      '</context>',
    ].join('\n');
    const prompt = [
      `Sender: ${sender.name}`,
      `Recipient:\n${sec.person}`,
      '', 'Status:', sec.status,
      '', `The LinkedIn conversation between ${sender.name} and ${first} (oldest first):`, sec.conversation,
      sec.colleagues ? `\nColleagues have also contacted ${first}:\n${sec.colleagues}` : null,
      sec.signals ? `\nWhat playdesc knows from LinkedIn:\n${sec.signals}` : null,
      sec.activity ? `\nRecent LinkedIn activity by ${first}:\n${sec.activity}` : null,
      sec.research ? `\nWeb research:\n${sec.research}` : null,
    ].filter((v) => v != null).join('\n');

    const r = await ai.generateJSON({
      system, prompt, schema: REPLY_SCHEMA, name: 'inbox_reply',
      mockResult: () => ({
        text: last.fromMe ? `Hi ${first}, a quick thought to add – would a short call next week be useful?`
          : `Hi ${first}, thanks for getting back to me! ${x.rs?.findings?.[0] ? `I saw that ${x.rs.findings[0].title.charAt(0).toLowerCase()}${x.rs.findings[0].title.slice(1)} – ` : ''}Happy to tell you more – would a 20-minute call next week work for you?`,
        note: last.fromMe ? `${first} has not answered yet – a short follow-up with a new angle.` : `${first} replied and is waiting – the reply answers and proposes a short call.`,
      }),
    });
    const text = String(r.data.text || '').trim().slice(0, MESSAGE_MAX);
    const note = String(r.data.note || '').trim();
    const row = await db.get(`INSERT INTO reply_suggestions (thread_id, person_key, person_name, headline, company, account_name, text, note, sections, provider, model, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
    [t.id, x.key || '', t.name || '', t.headline || '', x.company || '', sender.name, text, note, JSON.stringify(x.sections), r.provider, r.model || null, user || '']);
    log(`Suggested an inbox reply to ${t.name} for ${user || '?'} (${r.provider})`);
    return { id: row.id, text, note, provider: r.provider, model: r.model, researched: !!x.rs };
  }

  /** A saved suggestion with what it was based on, and the newest web research on the person. */
  async function suggestion(id) {
    const s2 = await db.get('SELECT * FROM reply_suggestions WHERE id = $1', [id]);
    if (!s2) throw httpError(404, 'The suggestion does not exist any more.');
    const research = s2.person_key ? await db.get('SELECT * FROM person_research WHERE person_key = $1 ORDER BY id DESC LIMIT 1', [s2.person_key]) : null;
    return {
      id: s2.id, threadId: s2.thread_id, name: s2.person_name, headline: s2.headline, company: s2.company, accountName: s2.account_name,
      text: s2.text, note: s2.note, sections: asJson(s2.sections) || [], provider: s2.provider, model: s2.model, createdAt: s2.created_at,
      research: research ? publicResearch(research) : null,
    };
  }

  /**
   * A new web search (ChatGPT) about the person's company: what it is working on right now that relates to the
   * sender's Context and to what the two are talking about. `d` is what inbox.thread() returns.
   */
  async function researchForReply(d, { user } = {}) {
    const x = await replyInputs(d);
    if (!x.key) throw httpError(400, 'LinkedIn gave no profile address for this person, so there is nothing to search on.');
    const running = await db.get(`SELECT * FROM person_research WHERE person_key = $1 AND status = 'running' AND created_at > now() - interval '15 minutes'
      ORDER BY id DESC LIMIT 1`, [x.key]);
    if (running) return publicResearch(running);
    const sec = Object.fromEntries(x.sections.map((s2) => [s2.key, s2.text]));
    const context = await contextText();
    const cfg = await ai.config();
    const instructions = [
      'You research a B2B prospect and their company on the web for a salesperson who is in the middle of a LinkedIn conversation with them.',
      'Goal: find recent, verifiable facts about the company (and the person, if relevant) that relate to (1) what the seller offers – see the context documents – and (2) what the two are talking about in the conversation. Examples: the company\'s news, growth, hiring, funding, new markets, launches, partnerships, tools they use, problems or priorities they talk about, and anything that touches the topics, questions or needs raised in the conversation.',
      'Search the web. Prefer the last 12 months and say when something happened. Every finding must have a source URL you actually found. Do not invent anything; if you find little, return fewer findings.',
      'Make sure you have the right company and person: match name, title and company with the LinkedIn data given. If you cannot confirm the identity, say so in identity.note, set confidence low and keep to company facts.',
      'Only professional, public information. Never include private life, family, health, address, political or religious views, or anything sensitive.',
      'For each finding explain in "relevance" how it connects to the seller\'s offer and to the conversation. Then write 2–3 short things the salesperson could say next in the conversation – specific, natural, no flattery, each built on a finding.',
      languageInstruction(cfg.language),
      '',
      '<context>',
      context || '(No context documents have been added yet – focus on what the company is working on right now.)',
      '</context>',
    ].join('\n');
    const input = [
      `Person:\n${sec.person}`,
      `LinkedIn: ${x.t.profile_url || x.key}`,
      '',
      `The LinkedIn conversation with ${x.sender.name} (the seller), oldest first:`,
      sec.conversation || '(no messages)',
      sec.signals ? `\nWhat we already know from LinkedIn:\n${sec.signals}` : null,
    ].filter((v) => v != null).join('\n');
    const name = x.t.name || 'The person';
    const r = await ai.researchStart({
      instructions, input, schema: RESEARCH_SCHEMA, name: 'prospect_research',
      mockResult: () => ({
        identity: { confidence: 'high', note: 'Name, title and company match the LinkedIn profile.' },
        summary: `${name} works${x.company ? ` at ${x.company}` : ''}. Test mode – no real web search was made.`,
        company: { name: x.company || 'Example AB', website: 'https://example.com', what_they_do: 'Makes software for B2B sales teams.' },
        findings: [
          { about: 'company', title: `${x.company || 'The company'} is opening an office in Oslo`, detail: 'Announced last month, with a new sales team.', relevance: 'A new market needs new meetings – and it fits what you talked about.', date: '2026-11', source_url: 'https://example.com/news' },
        ],
        openers: [`Congratulations on Oslo – how are you planning to build the pipeline there?`],
      }),
    });
    const row = await db.get(`INSERT INTO person_research (person_key, person_name, company, status, response_id, result, sources, error, provider, model, created_by, finished_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
    [x.key, x.t.name || '', x.company || '', r.status, r.responseId || null, r.data ? JSON.stringify(r.data) : null, r.sources ? JSON.stringify(r.sources) : null,
      r.error || null, r.provider || 'chatgpt', r.model || null, user || '', r.status === 'running' ? null : new Date().toISOString()]);
    return publicResearch(row);
  }

  return { build, latest, get, saveList, deleteList, savedLists, dismiss, generate, collect, profileFor, historyBetween, conversationWith, getTopics, saveTopics, suggestTopics, engagedStatus, scanTopics, research, checkList, researchStatus, suggestReply, suggestion, researchForReply, getCriteria, saveCriteria, suggestCriteria, getCompanyCriteria, saveCompanyCriteria, suggestCompanyCriteria, getPrompt, getClayQuery, savePrompt, suggestPrompt, criteriaFromPrompt, searchCandidates, SOURCES };
}

const RESEARCH_FRESH_DAYS = 30;
const REPLY_SCHEMA = {
  type: 'object',
  properties: { text: { type: 'string' }, note: { type: 'string' } },
  required: ['text', 'note'],
  additionalProperties: false,
};
// How many of the latest LinkedIn messages between sender and recipient the AI reads before writing.
const CONVO_COUNT = 20;
const asJson = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
/**
 * ChatGPT's web search puts citations inside the text – "([site.com](https://…long url…))" – which make the text hard
 * to read and break the layout. The sources are shown separately, so the inline ones are taken out (links keep their label).
 */
function stripCitations(text) {
  return String(text ?? '')
    .replace(/\s*\(\s*\[[^\]]*\]\(\s*https?:\/\/[^)\s]*\)\s*\)/g, '')
    .replace(/\[([^\]]*)\]\(\s*https?:\/\/[^)\s]*\)/g, '$1')
    .replace(/\s*\(\s*https?:\/\/[^)\s]*\)/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([.,;:])/g, '$1')
    .trim();
}
/** Cleans every text in a research result (URL fields are kept as they are). */
function cleanResearch(v, key = '') {
  if (typeof v === 'string') return /url|website/i.test(key) ? v : stripCitations(v);
  if (Array.isArray(v)) return v.map((x) => cleanResearch(x, key));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cleanResearch(x, k)]));
  return v;
}
function publicResearch(r) {
  return { id: r.id, status: r.status, result: r.result ? cleanResearch(asJson(r.result)) : null, sources: r.sources ? asJson(r.sources) : [], error: r.error,
    provider: r.provider, model: r.model, createdAt: r.created_at, finishedAt: r.finished_at, createdBy: r.created_by, criteria: r.criteria || '' };
}
/** Instructions for checking the company against the user's company criteria during the web research. */
function criteriaCheckRule(criteria) {
  return [
    '',
    'The seller has also set criteria for which companies are relevant to talk to (below). Check the person\'s current company against each criterion: search the web for signals that show whether it meets it – the company website, news, press releases, job ads, the LinkedIn company page, company registers, reports, interviews.',
    'Fill in criteria_check: one item per criterion (criterion: the criterion in short; status: "met", "not_met" or "unclear"; evidence: the signal you found, with when; source_url: where you found it, or "" if unclear). Only use "met" or "not_met" when you found evidence; otherwise "unclear" and say what you could not find.',
    'overall: "strong" if the important criteria are met, "partial" if some are met and none clearly fails, "weak" if an important criterion clearly is not met, "unknown" if you found too little. summary: one or two sentences on what the signals say about the fit.',
    'Signals the company sends (growth, hiring for certain roles, new markets, problems they talk about) count as evidence when they point to a criterion.',
    '<company_criteria>', criteria, '</company_criteria>',
  ].join('\n');
}
function mockCriteriaCheck(criteria, company) {
  const lines = criteria.split('\n').map((l) => l.replace(/^[-*•]\s*/, '').trim()).filter(Boolean).slice(0, 8);
  return {
    overall: 'partial',
    summary: `Test mode – no real web search. ${company || 'The company'} looks like it meets some of the criteria.`,
    items: lines.map((l, i) => ({ criterion: l, status: i === 0 ? 'met' : i === lines.length - 1 && lines.length > 2 ? 'not_met' : 'unclear',
      evidence: i === 0 ? 'The company website describes this.' : i === lines.length - 1 && lines.length > 2 ? 'A news article says otherwise.' : 'Nothing found on the web.',
      source_url: i === 0 || (i === lines.length - 1 && lines.length > 2) ? 'https://example.com/about' : '' })),
  };
}
/** Research findings as text for the message prompt (uncertain identity: company facts only). */
function researchText(raw) {
  const rs = cleanResearch(raw);
  const lowId = rs.identity?.confidence === 'low';
  const findings = (rs.findings || []).filter((f) => !lowId || f.about === 'company');
  return [
    rs.summary ? `Summary: ${clip(rs.summary, 500)}` : null,
    rs.company?.what_they_do ? `Company: ${rs.company.name || ''} – ${clip(rs.company.what_they_do, 300)}` : null,
    ...findings.slice(0, 6).map((f) => `- ${f.date ? `${f.date} · ` : ''}${f.title}: ${clip(f.detail, 300)} (relevance: ${clip(f.relevance, 200)})`),
    rs.criteria_check?.overall ? `Fit with the company criteria (web check): ${rs.criteria_check.overall} – ${clip(rs.criteria_check.summary, 300)}` : null,
    rs.openers?.length ? `Possible openers:\n${rs.openers.slice(0, 3).map((o) => `- ${clip(o, 300)}`).join('\n')}` : null,
  ].filter(Boolean).join('\n');
}
const RESEARCH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['identity', 'summary', 'company', 'findings', 'openers'],
  properties: {
    identity: {
      type: 'object', additionalProperties: false, required: ['confidence', 'note'],
      properties: { confidence: { type: 'string', enum: ['high', 'medium', 'low'] }, note: { type: 'string' } },
    },
    summary: { type: 'string' },
    company: {
      type: 'object', additionalProperties: false, required: ['name', 'website', 'what_they_do'],
      properties: { name: { type: 'string' }, website: { type: 'string' }, what_they_do: { type: 'string' } },
    },
    findings: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['about', 'title', 'detail', 'relevance', 'date', 'source_url'],
        properties: {
          about: { type: 'string', enum: ['person', 'company'] },
          title: { type: 'string' }, detail: { type: 'string' }, relevance: { type: 'string' }, date: { type: 'string' }, source_url: { type: 'string' },
        },
      },
    },
    openers: { type: 'array', items: { type: 'string' } },
  },
};

const RESEARCH_CRITERIA_SCHEMA = {
  ...RESEARCH_SCHEMA,
  required: [...RESEARCH_SCHEMA.required, 'criteria_check'],
  properties: {
    ...RESEARCH_SCHEMA.properties,
    criteria_check: {
      type: 'object', additionalProperties: false, required: ['overall', 'summary', 'items'],
      properties: {
        overall: { type: 'string', enum: ['strong', 'partial', 'weak', 'unknown'] },
        summary: { type: 'string' },
        items: {
          type: 'array',
          items: {
            type: 'object', additionalProperties: false, required: ['criterion', 'status', 'evidence', 'source_url'],
            properties: { criterion: { type: 'string' }, status: { type: 'string', enum: ['met', 'not_met', 'unclear'] }, evidence: { type: 'string' }, source_url: { type: 'string' } },
          },
        },
      },
    },
  },
};

module.exports = { stripCitations, createTodayService, SOURCES };

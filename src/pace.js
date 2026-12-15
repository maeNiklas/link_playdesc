// Keeps the LinkedIn accounts safe: every LinkupAPI call that acts as a LinkedIn account is logged, slowed down
// when an account makes too many calls in a minute, and blocked while the account is in quarantine.
// From the log we work out how "hot" each account is, following LinkupAPI's platform best practices
// (docs.linkupapi.com → Platform Best Practices; the numbers are their conservative recommendations).

/** What kind of LinkedIn action each client method is. Methods not listed don't act as a LinkedIn account and aren't counted. */
const KIND = {
  inviteFor: 'invite', invite: 'invite',
  sendMessageFor: 'message', sendMessage: 'message',
  getProfile: 'profile',
  searchPeopleFor: 'search', searchPeople: 'search', searchPosts: 'search', searchCompanies: 'search',
  listInbox: 'inbox', getConversationFor: 'inbox', getConversation: 'inbox', listConnections: 'inbox', checkConnectionFor: 'inbox', checkConnection: 'inbox', getMe: 'inbox',
  getViewers: 'other', getFeed: 'other', getProfilePosts: 'other', getProfileComments: 'other', getProfileReactions: 'other',
  getPostReactions: 'other', getPostComments: 'other', getCompany: 'other',
  // Writing on LinkedIn beyond messages and invitations – playdesc doesn't do this today, but if it ever does, the daily caps apply.
  commentPost: 'engage', reactPost: 'engage', likePost: 'engage', createPost: 'post',
};
/** Methods whose first argument is the LinkedIn account; the others act as the main account. */
const FIRST_ARG_ACCOUNT = new Set(['commentPost', 'reactPost', 'likePost', 'createPost', 'inviteFor', 'sendMessageFor', 'getProfile', 'searchPeopleFor', 'searchPosts', 'searchCompanies', 'listInbox', 'getConversationFor',
  'listConnections', 'checkConnectionFor', 'getMe', 'getViewers', 'getFeed', 'getProfilePosts', 'getProfileComments', 'getProfileReactions', 'getPostReactions', 'getPostComments', 'getCompany']);

/** A rolling 24 hours, per account. Invitations and messages are measured against the account's plan (limits.js). */
const DAY_BUDGET = {
  profile: { limit: 100, label: 'profile views', unit: 'calls' }, // ~100 profile views a day
  search: { limit: 1000, label: 'search results', unit: 'results' }, // ~1,000 profiles fetched from searches a day
  other: { limit: 100, label: 'other actions (posts, reactions, viewers, companies)', unit: 'calls' }, // ~100 actions a day for other routes
  inbox: { limit: 600, label: 'inbox and connection checks', unit: 'calls' }, // reading your own inbox – less risky; our own budget
};
const PER_MINUTE = 20; // LinkedIn calls per account per minute, all kinds
const WRITES_PER_MINUTE = 4; // messages and connection requests per account per minute
const MAX_WAIT_MS = 12000; // how long a call may wait for a free slot before it is refused
const HOUR_SAFE = 200; // calls in an hour that count as a full hour
const BURST_SAFE = 100; // calls in 10 minutes that count as a full burst
const SETTING_KEY = 'linkedin_quarantine';
/**
 * playdesc's hard limits per connected LinkedIn account. "day" is the calendar day in the sending schedule's time zone,
 * "week" the last 7 days. When a limit is reached nothing more of that kind is done from the account – also in test mode.
 */
const DAILY_CAPS = {
  message: { day: 50, label: 'messages and InMails', unit: 'sent' }, // 30–50 a day
  invite: { day: 100, week: 150, label: 'connection requests', unit: 'sent' }, // 80–100 a day on a paid account, max ~150 a week
  search: { day: 1000, label: 'profiles from searches', unit: 'profiles' }, // ~1,000 profiles a day
  engage: { day: 100, label: 'comments and reactions', unit: 'done' }, // ~100 a day
  post: { day: 2, label: 'posts', unit: 'published' }, // 1–2 a day
};
const SEARCH_PER_QUERY = 1000; // max profiles per search
const WRITE_KINDS = new Set(['invite', 'message', 'engage', 'post']);
const { startOfDay } = require('./limits');

const LEVELS = [
  { max: 49, level: 'cool', label: 'Cool', advice: 'All good – go ahead.' },
  { max: 74, level: 'warm', label: 'Warm', advice: 'Take it easier for the rest of the day: fewer searches and profile visits, spread the sending out.' },
  { max: 89, level: 'hot', label: 'Hot', advice: 'Pause the account for a few hours – no new searches or sending until it has cooled down.' },
  { max: 100, level: 'overheated', label: 'Overheated', advice: 'Put the account in quarantine for 24 hours so LinkedIn doesn\'t restrict it.' },
];
const levelOf = (score) => LEVELS.find((l) => score <= l.max) || LEVELS[LEVELS.length - 1];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function paceError(status, message) {
  const e = new Error(message);
  e.status = status;
  e.paced = true;
  return e;
}
/** LinkedIn throttling or a restriction, as LinkupAPI reports it. */
const isThrottle = (err) => err && !err.paced && (err.status === 429 || /RATE_LIMIT|too many requests/i.test(`${err.code} ${err.subCode} ${err.message}`));
const isRestriction = (err) => err && !err.paced && /restrict|checkpoint|captcha|verify your (identity|account)|suspend|temporarily (blocked|limited)/i.test(`${err.code} ${err.subCode} ${err.message}`);

function createPaceService({ db, enforce = true, perMinute = PER_MINUTE, writesPerMinute = WRITES_PER_MINUTE, maxWaitMs = MAX_WAIT_MS, jitter = true,
  caps = DAILY_CAPS, timezone = async () => 'Europe/Stockholm', log = console.log }) {
  /** Midnight today in the account owner's time zone. */
  async function todayStart(now = new Date()) {
    let tz = 'Europe/Stockholm';
    try { tz = (await timezone()) || tz; } catch { /* default */ }
    return startOfDay(now, tz);
  }
  /** What each account has used of the hard limits: { [id]: { [kind]: { day, week } } }. Failed calls don't count; searches count profiles. */
  async function capUsage(ids) {
    if (!ids.length) return {};
    const rows = await db.all(`SELECT account_id AS id, kind,
        COALESCE(SUM(CASE WHEN kind = 'search' THEN units ELSE 1 END) FILTER (WHERE at >= $2), 0)::int AS day,
        COALESCE(SUM(CASE WHEN kind = 'search' THEN units ELSE 1 END), 0)::int AS week
      FROM linkedin_calls WHERE account_id = ANY($1::text[]) AND kind = ANY($3::text[]) AND ok IS NOT FALSE AND at > now() - interval '7 days'
      GROUP BY account_id, kind`, [ids, await todayStart(), Object.keys(caps)]);
    const out = {};
    for (const r of rows) (out[r.id] = out[r.id] || {})[r.kind] = { day: r.day, week: r.week };
    return out;
  }
  /** Each limit for one account: used, left and (if any) the week. */
  function capsFor(used = {}) {
    return Object.fromEntries(Object.entries(caps).map(([kind, c]) => {
      const u = used[kind] || { day: 0, week: 0 };
      const left = Math.max(0, Math.min(c.day - u.day, c.week ? c.week - u.week : Infinity));
      return [kind, { label: c.label, unit: c.unit, sent: u.day, limit: c.day, left, ...(c.week ? { week: u.week, weekLimit: c.week } : {}) }];
    }));
  }
  async function quarantines() {
    const row = await db.get('SELECT value FROM settings WHERE key = $1', [SETTING_KEY]).catch(() => null);
    let q = {};
    try { q = row ? JSON.parse(row.value) : {}; } catch { q = {}; }
    const now = Date.now();
    for (const [k, v] of Object.entries(q)) if (!v || new Date(v.until).getTime() <= now) delete q[k];
    return q;
  }
  async function saveQuarantines(q) {
    await db.run(`INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [SETTING_KEY, JSON.stringify(q)]);
  }
  async function quarantine(accountId, { hours = 24, reason = '', by = '' } = {}) {
    const h = Math.max(1, Math.min(168, Math.round(Number(hours) || 24)));
    const q = await quarantines();
    q[accountId] = { until: new Date(Date.now() + h * 3600e3).toISOString(), reason: String(reason || '').slice(0, 300), by: String(by || '').slice(0, 120), at: new Date().toISOString() };
    await saveQuarantines(q);
    return q[accountId];
  }
  async function release(accountId) {
    const q = await quarantines();
    delete q[accountId];
    await saveQuarantines(q);
  }

  /** Waits for a free slot this minute (or refuses), and refuses outright while the account is in quarantine. */
  async function gate(accountId, kind) {
    const q = (await quarantines())[accountId];
    if (q) {
      throw paceError(423, `This LinkedIn account is in quarantine until ${new Date(q.until).toISOString().slice(0, 16).replace('T', ' ')} UTC${q.reason ? ` (${q.reason})` : ''} – nothing is done on LinkedIn from it until then. End the quarantine on the home page if you want to start again.`);
    }
    const write = WRITE_KINDS.has(kind);
    const cap = caps[kind];
    if (cap) {
      // The hard limits per account – always, also in test mode.
      const u = ((await capUsage([accountId]))[accountId] || {})[kind] || { day: 0, week: 0 };
      if (u.day >= cap.day) {
        const e = paceError(429, `The daily limit of ${cap.day} ${cap.label} for this LinkedIn account is reached (${u.day} today). Nothing more until tomorrow.`);
        e.daily = true;
        throw e;
      }
      if (cap.week && u.week >= cap.week) {
        const e = paceError(429, `The weekly limit of ${cap.week} ${cap.label} for this LinkedIn account is reached (${u.week} in the last 7 days). Nothing more until the oldest ones are a week old.`);
        e.weekly = true;
        throw e;
      }
    }
    if (!enforce) return;
    for (let i = 0; ; i++) {
      const r = await db.get(`SELECT COUNT(*)::int AS n, COUNT(*) FILTER (WHERE kind IN ('invite', 'message'))::int AS w,
          MIN(at) AS first, MIN(at) FILTER (WHERE kind IN ('invite', 'message')) AS wfirst
        FROM linkedin_calls WHERE account_id = $1 AND at > now() - interval '60 seconds'`, [accountId]);
      const fullAll = r.n >= perMinute;
      const fullWrite = write && r.w >= writesPerMinute;
      if (!fullAll && !fullWrite) break;
      const from = new Date(fullWrite ? r.wfirst : r.first).getTime();
      const wait = Math.max(250, from + 60000 - Date.now() + 250);
      if (wait > maxWaitMs || i >= 3) {
        throw paceError(429, `Slowing down to protect the LinkedIn account: it already made ${fullWrite ? `${r.w} sends` : `${r.n} LinkedIn calls`} in the last minute. Try again in about ${Math.ceil(wait / 1000)} seconds.`);
      }
      await sleep(wait);
    }
    if (write && jitter) await sleep(400 + Math.floor(Math.random() * 1200)); // a random pause before sending, like a person
  }

  async function record(accountId, method, kind) {
    const row = await db.get('INSERT INTO linkedin_calls (account_id, method, kind) VALUES ($1, $2, $3) RETURNING id', [accountId, method, kind]);
    if (Math.random() < 0.01) db.run("DELETE FROM linkedin_calls WHERE at < now() - interval '8 days'").catch(() => {});
    return row.id;
  }
  async function finish(id, { ok, units = 1, error = null }) {
    await db.run('UPDATE linkedin_calls SET ok = $2, units = $3, error = $4 WHERE id = $1', [id, ok, Math.max(0, units | 0), error ? String(error).slice(0, 500) : null]).catch(() => {});
  }

  /** Never more profiles per search than 1,000 or than what is left of today's 1,000. */
  async function limitSearch(method, args, accountId) {
    const left = capsFor((await capUsage([accountId]))[accountId]).search.left;
    const max = Math.max(1, Math.min(SEARCH_PER_QUERY, left));
    const a = [...args];
    // Without a number of its own, a search only gets one if what is left is less than a full search.
    const clamp = (o, key) => (o && typeof o === 'object' ? { ...o, [key]: o[key] == null ? (max < SEARCH_PER_QUERY ? max : undefined) : Math.min(Number(o[key]) || max, max) } : o);
    if (method === 'searchPeopleFor' || method === 'searchPosts') a[1] = clamp(a[1], 'count');
    if (method === 'searchPeople') a[0] = clamp(a[0], 'limit');
    return a;
  }

  /** Wraps a LinkupAPI client: every LinkedIn call is gated, logged and – on throttling or a restriction – quarantines the account. */
  function wrap(client) {
    const out = { ...client };
    for (const [method, kind] of Object.entries(KIND)) {
      if (typeof client[method] !== 'function') continue;
      out[method] = async (...args) => {
        const accountId = FIRST_ARG_ACCOUNT.has(method) ? args[0] : client.accountId;
        if (!accountId) return client[method](...args);
        await gate(accountId, kind);
        if (kind === 'search') args = await limitSearch(method, args, accountId);
        const id = await record(accountId, method, kind);
        try {
          const r = await client[method](...args);
          await finish(id, { ok: true, units: kind === 'search' && Array.isArray(r) ? r.length : 1 });
          return r;
        } catch (err) {
          await finish(id, { ok: false, error: `${err.status || ''} ${err.code || ''} ${err.message || err}`.trim() });
          // LinkedIn's own daily limit for invitations and messages is handled where they are sent; anything else is a warning sign.
          if (isRestriction(err)) await quarantine(accountId, { hours: 48, reason: `LinkedIn reported a restriction: ${String(err.message).slice(0, 120)}`, by: 'playdesc (automatic)' }).catch(() => {});
          else if (isThrottle(err) && !WRITE_KINDS.has(kind)) await quarantine(accountId, { hours: 12, reason: 'LinkedIn said there were too many requests', by: 'playdesc (automatic)' }).catch(() => {});
          throw err;
        }
      };
    }
    return out;
  }

  /**
   * How hot each account is (0–100) and what to do about it. `usage` is limits.usage() – the invitations and
   * messages sent today against the account's plan.
   */
  async function heat({ accounts, usage = null }) {
    const ids = accounts.map((a) => a.id);
    if (!ids.length) return { accounts: [], budgets: DAY_BUDGET, perMinute, writesPerMinute };
    const rows = await db.all(`SELECT account_id AS id, kind,
        COALESCE(SUM(units) FILTER (WHERE at > now() - interval '24 hours'), 0)::int AS day_units,
        COUNT(*) FILTER (WHERE at > now() - interval '24 hours')::int AS day,
        COUNT(*) FILTER (WHERE at > now() - interval '1 hour')::int AS hour,
        COUNT(*) FILTER (WHERE at > now() - interval '10 minutes')::int AS burst,
        COUNT(*) FILTER (WHERE at > now() - interval '60 seconds')::int AS minute
      FROM linkedin_calls WHERE account_id = ANY($1::text[]) AND at > now() - interval '24 hours' GROUP BY account_id, kind`, [ids]);
    const errs = await db.all(`SELECT account_id AS id, error, at FROM linkedin_calls
      WHERE account_id = ANY($1::text[]) AND ok = false AND at > now() - interval '24 hours' ORDER BY at DESC`, [ids]);
    const q = await quarantines();
    const now = Date.now();
    const used = await capUsage(ids);
    const queuedRows = await db.all(`SELECT sender_account_id AS id, COUNT(*)::int AS n FROM prospect_messages
      WHERE status = 'scheduled' AND sender_account_id = ANY($1::text[]) GROUP BY sender_account_id`, [ids]).catch(() => []);
    const resetsAt = new Date((await todayStart()).getTime() + 86400e3).toISOString();
    return {
      budgets: DAY_BUDGET, perMinute, writesPerMinute, caps,
      accounts: accounts.map((a) => {
        const mine = rows.filter((r) => r.id === a.id);
        const sum = (f) => mine.reduce((s, r) => s + r[f], 0);
        const by = (kind, f) => (mine.find((r) => r.kind === kind) || {})[f] || 0;
        const parts = Object.entries(DAY_BUDGET).map(([kind, b]) => ({ kind, label: b.label, used: by(kind, kind === 'search' ? 'day_units' : 'day'), limit: b.limit, unit: b.unit }));
        const u = usage && usage.accounts ? usage.accounts.find((x) => x.id === a.id) : null;
        if (u) {
          const inv = u.invites.meters.find((m) => m.period === 'day') || u.invites.meters[0];
          const msg = u.messages.meters.find((m) => m.period === 'day') || u.messages.meters[0];
          if (inv) parts.unshift({ kind: 'invite', label: `connection requests – ${inv.label}`, used: inv.used, limit: inv.limit, unit: 'sent' });
          if (msg) parts.unshift({ kind: 'message', label: `messages – ${msg.label}`, used: msg.used, limit: msg.limit, unit: 'sent' });
        }
        const today = { caps: capsFor(used[a.id]), queued: (queuedRows.find((r) => r.id === a.id) || {}).n || 0, resetsAt };
        const day = Math.max(0, ...parts.filter((p) => p.kind !== 'daily').map((p) => (p.limit ? p.used / p.limit : 0)));
        const hour = sum('hour') / HOUR_SAFE;
        const burst = sum('burst') / BURST_SAFE;
        const warnings = errs.filter((e) => e.id === a.id && /429|RATE_LIMIT|too many|restrict|checkpoint|captcha|suspend/i.test(e.error || ''));
        const recent = warnings.some((e) => now - new Date(e.at).getTime() < 6 * 3600e3);
        let score = Math.round(100 * (Math.max(day, hour, burst) + warnings.length * 0.25));
        if (recent) score = Math.max(score, 90);
        score = Math.max(0, Math.min(100, score));
        const lv = levelOf(score);
        const top = [...parts].sort((x, y) => (y.used / (y.limit || 1)) - (x.used / (x.limit || 1)))[0];
        const why = recent ? `LinkedIn pushed back in the last hours: “${String(warnings[0].error).slice(0, 140)}”.`
          : burst >= day && burst >= hour && burst > 0.3 ? `${sum('burst')} LinkedIn calls in the last 10 minutes.`
          : hour >= day && hour > 0.3 ? `${sum('hour')} LinkedIn calls in the last hour.`
          : top && top.used ? `Highest today: ${top.used} of ~${top.limit} ${top.label}.` : 'Hardly any LinkedIn activity in the last 24 hours.';
        return {
          id: a.id, name: a.name, score, level: lv.level, label: lv.label, advice: lv.advice, why,
          parts, today, calls: { minute: sum('minute'), burst: sum('burst'), hour: sum('hour'), day: sum('day') },
          warnings: warnings.length,
          quarantine: q[a.id] || null,
        };
      }),
    };
  }

  return { wrap, gate, heat, quarantine, release, quarantines, LEVELS };
}

module.exports = { createPaceService, KIND, DAY_BUDGET, PER_MINUTE, WRITES_PER_MINUTE, DAILY_CAPS, SEARCH_PER_QUERY };

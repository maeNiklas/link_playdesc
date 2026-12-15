const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createApp } = require('../src/app');
const { makeContextFactory } = require('../src/config');
const { createMailer } = require('../src/email');

async function startServer(opts = {}) {
  const getCtx = makeContextFactory({ mock: true, pgliteDir: '', sessionSecret: 's', missingLinkup: [], inviteExpiryDays: 30 });
  const app = createApp({ getCtx, users: [{ name: 'Niklas', password: 'adminpass' }], sessionSecret: 's', serveStatic: false, mailer: createMailer({ mock: true, log: () => {} }), ...opts });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  const call = async (path, { method, body, cookie } = {}) => {
    const r = await fetch(base + path, { method: method || (body ? 'POST' : 'GET'), headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, cookie: (r.headers.get('set-cookie') || '').split(';')[0], body: await r.json() };
  };
  const login = async () => (await call('/api/login', { body: { name: 'Niklas', password: 'adminpass' } })).cookie;
  return { server, call, login, getCtx };
}

const { createPaceService } = require('../src/pace');

test('pace: at most N LinkedIn calls a minute per account, automatic quarantine, and how hot the account is', async () => {
  const { server, getCtx } = await startServer();
  try {
    const { db } = await getCtx(1);
    const pace = createPaceService({ db, perMinute: 3, writesPerMinute: 1, maxWaitMs: 50, jitter: false, log: () => {} });
    const calls = [];
    const client = pace.wrap({
      accountId: 'main',
      getProfile: async (acc) => { calls.push(['getProfile', acc]); return {}; },
      searchPeopleFor: async () => [{}, {}, {}, {}, {}],
      sendMessageFor: async (acc) => { calls.push(['send', acc]); return {}; },
      sendMessage: async () => { calls.push(['send', 'main']); return {}; },
      getFeed: async () => { throw Object.assign(new Error('Too many requests'), { status: 429 }); },
      getPostComments: async () => { throw Object.assign(new Error('Your account is temporarily restricted'), { status: 403 }); },
      listAccounts: async () => ({ items: [] }),
    });
    // Three calls in a minute are fine, the fourth is refused (it would have to wait longer than allowed).
    for (let i = 0; i < 3; i++) await client.getProfile('acc-a', 'u');
    await assert.rejects(client.getProfile('acc-a', 'u'), (e) => e.status === 429 && e.paced && /in the last minute/.test(e.message));
    assert.equal(calls.length, 3);
    // Another account has its own budget; calls without an account argument count for the main account.
    await client.getProfile('acc-b', 'u');
    await client.sendMessage('u', 'hi');
    await assert.rejects(client.sendMessage('u', 'hi again'), (e) => e.status === 429 && /sends/.test(e.message)); // one send a minute here
    await client.listAccounts(); // account management isn't counted
    assert.equal((await db.get("SELECT COUNT(*)::int AS n FROM linkedin_calls WHERE account_id = 'main'")).n, 1);

    // LinkedIn says "too many requests": the account goes into quarantine and nothing more is done from it.
    await assert.rejects(client.getFeed('acc-c'), (e) => e.status === 429 && !e.paced);
    const q = (await pace.quarantines())['acc-c'];
    assert.ok(q && new Date(q.until) - Date.now() > 11 * 3600e3);
    await assert.rejects(client.getProfile('acc-c', 'u'), (e) => e.status === 423 && /quarantine/.test(e.message));
    // A restriction: 48 hours.
    await assert.rejects(client.getPostComments('acc-d', 'p'));
    assert.ok(new Date((await pace.quarantines())['acc-d'].until) - Date.now() > 47 * 3600e3);

    const h = await pace.heat({ accounts: [{ id: 'acc-a', name: 'A' }, { id: 'acc-c', name: 'C' }, { id: 'acc-e', name: 'E' }] });
    const [a, c, e] = h.accounts;
    assert.equal(a.parts.find((p) => p.kind === 'profile').used, 3);
    assert.equal(a.level, 'cool');
    assert.equal(c.level, 'overheated');
    assert.ok(c.score >= 90);
    assert.ok(c.quarantine);
    assert.equal(e.score, 0);
    assert.match(e.why, /Hardly any/);
    await client.searchPeopleFor('acc-e', {});
    assert.equal((await pace.heat({ accounts: [{ id: 'acc-e', name: 'E' }] })).accounts[0].parts.find((p) => p.kind === 'search').used, 5); // results, not calls

    // Ending the quarantine lets the account work again.
    await pace.release('acc-c');
    await client.getProfile('acc-c', 'u');
  } finally { server.close(); }
});

test('pace in the app: the heat meter, quarantine by hand, and a message from a quarantined account waits in the queue', async () => {
  const { server, call, login, getCtx } = await startServer();
  try {
    const cookie = await login();
    const h = await call('/api/v3/heat', { cookie });
    assert.equal(h.status, 200, JSON.stringify(h.body));
    assert.equal(h.body.accounts.length, 1);
    const acc = h.body.accounts[0];
    assert.equal(acc.id, 'mock-account');
    assert.ok(acc.parts.some((p) => p.kind === 'message') && acc.parts.some((p) => p.kind === 'invite'));
    assert.equal((await call('/api/v3/heat/someone-else/quarantine', { cookie, body: { hours: 2 } })).status, 404);
    const q = await call('/api/v3/heat/mock-account/quarantine', { cookie, body: { hours: 2 } });
    assert.equal(q.status, 200);
    assert.ok((await call('/api/v3/heat', { cookie })).body.accounts[0].quarantine);

    const { db, prospects } = await getCtx(1);
    const m = await db.get(`INSERT INTO prospect_messages (lookup_id, person_key, person_name, profile_url, sender_account_id, sender_account_name, mode, text, status)
      VALUES (NULL, 'https://www.linkedin.com/in/connected-eva', 'Eva', 'https://www.linkedin.com/in/connected-eva', 'mock-account', 'Niklas', 'message', 'Hej Eva', 'draft') RETURNING id`);
    await assert.rejects(prospects.send(m.id, { user: 'Niklas' }), (e) => e.paced && /queued/.test(e.message));
    const row = await db.get('SELECT status, error FROM prospect_messages WHERE id = $1', [m.id]);
    assert.equal(row.status, 'scheduled');
    assert.match(row.error, /quarantine/);
    // The send cron leaves it in the queue while the quarantine lasts …
    await prospects.sendScheduled();
    assert.equal((await db.get('SELECT status FROM prospect_messages WHERE id = $1', [m.id])).status, 'scheduled');
    // … and sends it once the quarantine has ended.
    assert.equal((await call('/api/v3/heat/mock-account/quarantine', { method: 'DELETE', cookie })).status, 200);
    await prospects.sendScheduled();
    assert.equal((await db.get('SELECT status FROM prospect_messages WHERE id = $1', [m.id])).status, 'sent');
    assert.ok((await call('/api/v3/heat', { cookie })).body.accounts[0].calls.day >= 1);
  } finally { server.close(); }
});

test('hard limits per account: messages, connection requests (day and week), search profiles, comments and posts', async () => {
  const { server, getCtx } = await startServer();
  try {
    const { db, prospects } = await getCtx(1);
    const caps = {
      message: { day: 2, label: 'messages and InMails', unit: 'sent' },
      invite: { day: 3, week: 4, label: 'connection requests', unit: 'sent' },
      search: { day: 25, label: 'profiles from searches', unit: 'profiles' },
      engage: { day: 1, label: 'comments and reactions', unit: 'done' },
      post: { day: 1, label: 'posts', unit: 'published' },
    };
    const pace = createPaceService({ db, enforce: false, caps, jitter: false, timezone: async () => 'Europe/Stockholm', log: () => {} });
    let fail = false;
    const sent = [];
    const counts = [];
    const client = pace.wrap({
      sendMessageFor: async (acc, url) => { if (fail) throw Object.assign(new Error('LinkedIn error'), { status: 500 }); sent.push(url); return {}; },
      inviteFor: async (acc, url) => { sent.push(url); return {}; },
      searchPeopleFor: async (acc, params) => { counts.push(params.count); return Array.from({ length: Math.min(params.count || 20, 20) }, (_, k) => ({ k })); },
      reactPost: async () => ({}),
      createPost: async () => ({}),
      getProfile: async () => ({}),
    });
    await client.sendMessageFor('acc', 'a');
    fail = true; await assert.rejects(client.sendMessageFor('acc', 'x')); fail = false; // a failed send doesn't count
    await client.sendMessageFor('acc', 'b');
    await assert.rejects(client.sendMessageFor('acc', 'c'), (e) => e.daily && e.paced && e.status === 429 && /daily limit of 2 messages/.test(e.message));
    // Messages and connection requests have limits of their own.
    await client.inviteFor('acc', 'i1'); await client.inviteFor('acc', 'i2'); await client.inviteFor('acc', 'i3');
    await assert.rejects(client.inviteFor('acc', 'i4'), (e) => e.daily && /daily limit of 3 connection requests/.test(e.message));
    // The week: one from earlier this week + 3 today = 4 → no more for another account that only sent last week.
    for (let k = 0; k < 4; k++) await db.run("INSERT INTO linkedin_calls (account_id, method, kind, ok, at) VALUES ('wk', 'inviteFor', 'invite', true, now() - interval '3 days')");
    await assert.rejects(client.inviteFor('wk', 'w1'), (e) => e.weekly && /weekly limit of 4/.test(e.message));
    // Searches: profiles are counted, and a search never asks for more than what is left today.
    await client.searchPeopleFor('acc', { keywords: 'x', count: 20 });
    await client.searchPeopleFor('acc', { keywords: 'y', count: 20 });
    assert.deepEqual(counts, [20, 5]);
    await assert.rejects(client.searchPeopleFor('acc', { keywords: 'z' }), (e) => e.daily && /profiles from searches/.test(e.message));
    await client.reactPost('acc', 'p'); await assert.rejects(client.reactPost('acc', 'p2'), (e) => e.daily);
    await client.createPost('acc', 'hi'); await assert.rejects(client.createPost('acc', 'hi again'), (e) => e.daily);
    await client.getProfile('acc', 'p'); // reading still works
    await client.sendMessageFor('other', 'f'); // each account has its own limits
    assert.deepEqual(sent, ['a', 'b', 'i1', 'i2', 'i3', 'f']);
    const h = await pace.heat({ accounts: [{ id: 'acc', name: 'A' }, { id: 'other', name: 'O' }] });
    const c = h.accounts[0].today.caps;
    assert.deepEqual([c.message.sent, c.message.left, c.message.limit], [2, 0, 2]);
    assert.deepEqual([c.invite.sent, c.invite.left, c.invite.week, c.invite.weekLimit], [3, 0, 3, 4]);
    assert.deepEqual([c.search.sent, c.search.left], [25, 0]);
    assert.deepEqual([h.accounts[1].today.caps.message.sent, h.accounts[1].today.caps.message.left], [1, 1]);
    assert.ok(new Date(h.accounts[0].today.resetsAt) > new Date());

    // In the app (50 messages a day): the 51st message of the day is queued for tomorrow instead of going out.
    for (let i = 0; i < 50; i++) await db.run("INSERT INTO linkedin_calls (account_id, method, kind, ok) VALUES ('mock-account', 'sendMessageFor', 'message', true)");
    const m = await db.get(`INSERT INTO prospect_messages (lookup_id, person_key, person_name, profile_url, sender_account_id, sender_account_name, mode, text, status)
      VALUES (NULL, 'https://www.linkedin.com/in/connected-ola', 'Ola', 'https://www.linkedin.com/in/connected-ola', 'mock-account', 'Niklas', 'message', 'Hej Ola', 'draft') RETURNING id`);
    await assert.rejects(prospects.send(m.id, { user: 'Niklas' }), (e) => e.daily && /goes out automatically tomorrow/.test(e.message));
    assert.equal((await db.get('SELECT status FROM prospect_messages WHERE id = $1', [m.id])).status, 'scheduled');
    const { pace: appPace } = await getCtx(1);
    const t = (await appPace.heat({ accounts: [{ id: 'mock-account', name: 'N' }] })).accounts[0].today;
    assert.deepEqual([t.caps.message.sent, t.caps.message.left, t.caps.invite.left, t.caps.invite.limit, t.queued], [50, 0, 100, 100, 1]);
  } finally { server.close(); }
});

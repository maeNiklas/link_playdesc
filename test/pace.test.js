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

test('daily limit: at most N connection requests and messages a day per account, then nothing more goes out', async () => {
  const { server, getCtx } = await startServer();
  try {
    const { db, prospects } = await getCtx(1);
    const pace = createPaceService({ db, enforce: false, dailyWrites: 3, jitter: false, timezone: async () => 'Europe/Stockholm', log: () => {} });
    let fail = false;
    const sent = [];
    const client = pace.wrap({
      sendMessageFor: async (acc, url) => { if (fail) throw Object.assign(new Error('LinkedIn error'), { status: 500 }); sent.push(url); return {}; },
      inviteFor: async (acc, url) => { sent.push(url); return {}; },
      getProfile: async () => ({}),
    });
    await client.sendMessageFor('acc', 'a');
    await client.inviteFor('acc', 'b');
    fail = true; await assert.rejects(client.sendMessageFor('acc', 'x')); fail = false; // a failed send doesn't count
    await client.sendMessageFor('acc', 'c');
    await assert.rejects(client.inviteFor('acc', 'd'), (e) => e.daily && e.paced && e.status === 429 && /daily limit of 3/.test(e.message));
    await assert.rejects(client.sendMessageFor('acc', 'e'), (e) => e.daily);
    await client.getProfile('acc', 'p'); // reading still works
    await client.sendMessageFor('other', 'f'); // each account has its own limit
    assert.deepEqual(sent, ['a', 'b', 'c', 'f']);
    const h = await pace.heat({ accounts: [{ id: 'acc', name: 'A' }, { id: 'other', name: 'O' }] });
    assert.deepEqual([h.accounts[0].today.sent, h.accounts[0].today.left, h.accounts[0].today.limit], [3, 0, 3]);
    assert.deepEqual([h.accounts[1].today.sent, h.accounts[1].today.left], [1, 2]);
    assert.ok(new Date(h.accounts[0].today.resetsAt) > new Date());
    assert.notEqual(h.accounts[0].level, 'overheated'); // reaching the limit is allowed, it isn't heat

    // In the app (limit 50): the 51st send of the day is queued for tomorrow instead of going out.
    for (let i = 0; i < 50; i++) await db.run("INSERT INTO linkedin_calls (account_id, method, kind, ok) VALUES ('mock-account', 'sendMessageFor', 'message', true)");
    const m = await db.get(`INSERT INTO prospect_messages (lookup_id, person_key, person_name, profile_url, sender_account_id, sender_account_name, mode, text, status)
      VALUES (NULL, 'https://www.linkedin.com/in/connected-ola', 'Ola', 'https://www.linkedin.com/in/connected-ola', 'mock-account', 'Niklas', 'message', 'Hej Ola', 'draft') RETURNING id`);
    await assert.rejects(prospects.send(m.id, { user: 'Niklas' }), (e) => e.daily && /goes out automatically tomorrow/.test(e.message));
    assert.equal((await db.get('SELECT status FROM prospect_messages WHERE id = $1', [m.id])).status, 'scheduled');
    const { pace: appPace } = await getCtx(1);
    const t = (await appPace.heat({ accounts: [{ id: 'mock-account', name: 'N' }] })).accounts[0].today;
    assert.deepEqual([t.sent, t.left, t.queued], [50, 0, 1]);
  } finally { server.close(); }
});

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

test('last LinkedIn contact and likes on our own posts are shown on the people in a list', async () => {
  const { server, call, login, getCtx } = await startServer();
  try {
    const cookie = await login();
    const ctx = await getCtx(1);
    const MIKAEL = 'https://www.linkedin.com/in/mikael-sund';
    const SARA = 'https://www.linkedin.com/in/sara-talked';
    const NEW = 'https://www.linkedin.com/in/nobody-yet';

    // Sync: own posts per account, who reacted (test mode: Mikael Sund; company pages are left out).
    const r = await ctx.mylikes.syncAll({ ifStale: false });
    assert.ok(r.length >= 1 && r.every((x) => !x.error), JSON.stringify(r));
    assert.ok(r[0].posts >= 1);
    assert.equal((await ctx.db.get('SELECT COUNT(*)::int AS n FROM my_post_reactions WHERE person_key = $1', [MIKAEL])).n >= 1, true);
    assert.equal((await ctx.db.get("SELECT COUNT(*)::int AS n FROM my_post_reactions WHERE person_key LIKE '%/company/%'")).n, 0);
    assert.deepEqual(await ctx.mylikes.syncAll({ ifStale: true }), []); // not again within 12 hours

    // Sara: a conversation in the inbox (she wrote last), then a later message from us.
    await ctx.db.run(`INSERT INTO inbox_threads (account_id, account_name, conversation_id, name, profile_url, last_text, last_at, last_from_me, last_inbound_at)
      VALUES ('mock-account', 'Niklas', 'c-sara', 'Sara Talked', $1, 'Thanks!', now() - interval '10 days', false, now() - interval '10 days')`, [SARA]);
    let f = await ctx.mylikes.facts([{ key: SARA, name: 'Sara Talked' }, { key: MIKAEL, name: 'Mikael Sund' }, { key: NEW, name: 'Nobody Yet' }]);
    assert.equal(f[SARA].lastContact.fromMe, false);
    assert.equal(f[SARA].likes, null);
    assert.ok(f[MIKAEL].likes.count >= 1);
    assert.match(f[MIKAEL].likes.posts[0].text, /Nordic Sales Summit/);
    assert.equal(f[NEW].lastContact, null);
    await ctx.db.run(`INSERT INTO prospect_messages (person_key, person_name, profile_url, sender_account_id, sender_account_name, mode, text, status, sent_at)
      VALUES ($1, 'Sara Talked', $1, 'mock-account', 'Niklas', 'message', 'Hi', 'sent', now() - interval '2 days')`, [SARA]);
    f = await ctx.mylikes.facts([{ key: SARA, name: 'Sara Talked' }]);
    assert.equal(f[SARA].lastContact.fromMe, true);

    // On the list cards.
    const list = await ctx.db.get("INSERT INTO today_lists (source, created_by, candidate_count) VALUES ('all', 'Niklas', 2) RETURNING id");
    for (const [i, [u, n]] of [[NEW, 'Nobody Yet'], [MIKAEL, 'Mikael Sund']].entries()) {
      await ctx.db.run(`INSERT INTO today_items (list_id, rank, person_key, name, profile_url, priority, why, signals) VALUES ($1, $2, $3, $4, $3, 50, 'x', '[]')`, [list.id, i + 1, u, n]);
    }
    const d = (await call(`/api/v3/today?source=all&list=${list.id}`, { cookie })).body;
    const byNew = d.items.find((i) => i.name === 'Nobody Yet');
    const byMikael = d.items.find((i) => i.name === 'Mikael Sund');
    assert.equal(byNew.contact.lastContact, null);
    assert.equal(byNew.contact.likes, null);
    assert.ok(byMikael.contact.likes.count >= 1);
  } finally { server.close(); }
});

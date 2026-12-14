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

test('engaged now: topics from the Context, LinkedIn post scan, people with what they did and why', async () => {
  const { server, call, login } = await startServer();
  try {
    const cookie = await login();
    assert.equal((await call('/api/v3/engaged/topics/suggest', { cookie, body: {} })).status, 400); // no Context yet
    await call('/api/v2/context', { cookie, body: { name: 'Offer', content: 'We help B2B sales teams book more meetings through LinkedIn prospecting.' } });
    const s = await call('/api/v3/engaged/topics/suggest', { cookie, body: {} });
    assert.equal(s.status, 200, JSON.stringify(s.body));
    assert.ok(s.body.topics.length >= 1);
    assert.equal((await call('/api/v3/engaged', { cookie })).body.scannedAt, null);

    // The scan saves the topics the user wrote and stores who engaged in the relevant posts.
    const scan = await call('/api/v3/engaged/scan', { cookie, body: { topics: ['sales prospecting', ' LinkedIn selling ', 'sales prospecting'] } });
    assert.equal(scan.status, 200, JSON.stringify(scan.body));
    assert.deepEqual(scan.body.topics, ['sales prospecting', 'LinkedIn selling']);
    assert.ok(scan.body.scannedAt);
    assert.equal(scan.body.found, 6);
    assert.equal(scan.body.relevant, 2);
    assert.equal(scan.body.people, 3);

    const b = await call('/api/v3/today/build', { cookie, body: { source: 'engaged' } });
    assert.equal(b.status, 200, JSON.stringify(b.body));
    const urls = b.body.items.map((i) => i.profile_url).sort();
    // Post author, commenter and reactor – not company pages or the off-topic post's author.
    assert.deepEqual(urls, ['https://www.linkedin.com/in/hanna-ek', 'https://www.linkedin.com/in/lena-berg', 'https://www.linkedin.com/in/mikael-sund']);
    for (const it of b.body.items) {
      assert.ok(it.did && it.did.length <= 400, it.did);
      assert.ok(it.why && it.why.length <= 400, it.why);
    }
    const hanna = b.body.items.find((i) => i.name === 'Hanna Ek');
    assert.match(hanna.did, /Commented on Lena Berg's post/);
    assert.equal(hanna.signals[0].type, 'engagement');
    assert.match(hanna.signals[0].text, /struggle with exactly this/);
    assert.equal((await call('/api/v3/today?source=engaged', { cookie })).body.list.id, b.body.list.id);

    // The button writes a message to the person.
    const g = await call(`/api/v3/today/items/${hanna.id}/generate`, { cookie, body: {} });
    assert.equal(g.status, 200, JSON.stringify(g.body));
    assert.ok((g.body.draft || g.body).text);
  } finally { server.close(); }
});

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


test('company criteria: saved under Context and used by a search only when asked', async () => {
  const { server, call, login, getCtx } = await startServer();
  try {
    const cookie = await login();
    // Record the instructions the AI gets for each list (the context can be rebuilt, so hook in right before each search).
    const systems = [];
    const spy = async () => {
      const { ai } = await getCtx(1);
      if (ai.spied) return;
      const orig = ai.generateJSON;
      ai.generateJSON = (o) => { systems.push({ name: o.name, system: o.system }); return orig(o); };
      ai.spied = true;
    };

    assert.equal((await call('/api/v3/company-criteria', { cookie })).body.text, '');
    assert.equal((await call('/api/v3/company-criteria/suggest', { cookie, body: {} })).status, 400); // no Context yet
    await call('/api/v2/context', { cookie, body: { name: 'Offer', content: 'We help B2B sales teams book more meetings through LinkedIn prospecting.' } });
    const s = await call('/api/v3/company-criteria/suggest', { cookie, body: {} });
    assert.equal(s.status, 200, JSON.stringify(s.body));
    assert.match(s.body.text, /B2B/);

    // Asking for the criteria when none are saved is refused.
    await call('/api/v3/company-criteria', { method: 'PUT', cookie, body: { text: '' } });
    assert.equal((await call('/api/v3/today/build', { cookie, body: { source: 'discover', prompt: 'Find CEOs in Sweden', companyCriteria: true } })).status, 400);

    const text = '- SaaS companies in Sweden\n- 50–500 employees\n- Not agencies';
    assert.equal((await call('/api/v3/company-criteria', { method: 'PUT', cookie, body: { text: `  ${text}\r\n` } })).body.text, text);
    assert.equal((await call('/api/v3/company-criteria', { method: 'PUT', cookie, body: { text: 'x'.repeat(4001) } })).status, 400);

    // Without the toggle the AI never sees the criteria.
    await spy();
    systems.length = 0;
    const off = await call('/api/v3/today/build', { cookie, body: { source: 'discover', prompt: 'Find CEOs in Sweden' } });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    assert.equal(off.body.list.company_criteria, false);
    assert.ok(systems.length >= 1);
    assert.ok(systems.every((x) => !x.system.includes('SaaS companies in Sweden')));

    // With it, both the search criteria and the picks are told to follow them.
    await spy();
    systems.length = 0;
    const on = await call('/api/v3/today/build', { cookie, body: { source: 'discover', prompt: 'Find CEOs in Sweden', companyCriteria: true } });
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.equal(on.body.list.company_criteria, true);
    assert.ok(systems.find((x) => x.name === 'prospect_search').system.includes('SaaS companies in Sweden'));
    const picks = systems.find((x) => x.name === 'today_picks');
    assert.ok(picks, 'the AI ranked the candidates');
    assert.match(picks.system, /company_criteria>\n- SaaS companies in Sweden/);
    assert.match(picks.system, /Apply them strictly/);
    assert.equal((await call('/api/v3/today?source=discover', { cookie })).body.list.company_criteria, true);
  } finally { server.close(); }
});

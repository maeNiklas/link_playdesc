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
      ai.generateJSON = (o) => { systems.push({ name: o.name, system: o.system, prompt: o.prompt }); return orig(o); };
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

    // Web check: ChatGPT looks for signals that each company meets the criteria.
    const listId = on.body.list.id;
    const n = on.body.items.length;
    assert.ok(n >= 1);
    const c1 = await call(`/api/v3/today/lists/${listId}/check`, { cookie, body: {} });
    assert.equal(c1.status, 200, JSON.stringify(c1.body));
    assert.equal(c1.body.started, n);
    const first = Object.values(c1.body.research)[0];
    assert.equal(first.status, 'completed');
    assert.equal(first.result.criteria_check.overall, 'partial');
    assert.equal(first.result.criteria_check.items.length, 3);
    assert.equal(first.result.criteria_check.items[0].status, 'met');
    assert.equal(first.criteria, text);
    // Already checked against these criteria: nothing new is started.
    const c2 = await call(`/api/v3/today/lists/${listId}/check`, { cookie, body: {} });
    assert.equal(c2.body.started, 0);
    assert.equal(c2.body.skipped, n);
    let list = (await call(`/api/v3/today?list=${listId}`, { cookie })).body;
    assert.ok(list.items.every((i) => i.research && i.research.criteriaCurrent));

    // The next list knows the result of the web check.
    await spy();
    systems.length = 0;
    await call('/api/v3/today/build', { cookie, body: { source: 'discover', prompt: 'Find CEOs in Sweden', companyCriteria: true } });
    const rank = systems.find((x) => x.name === 'today_picks');
    assert.ok(rank, 'ranked again');
    assert.match(rank.prompt, /Web check of the company against the company criteria \(\d{4}-\d\d-\d\d\): partial/);

    // New criteria: the old checks are out of date and the check runs again.
    await call('/api/v3/company-criteria', { method: 'PUT', cookie, body: { text: '- Fintech companies\n- Over 1000 employees' } });
    list = (await call(`/api/v3/today?list=${listId}`, { cookie })).body;
    assert.ok(list.items.every((i) => i.research && !i.research.criteriaCurrent));
    const c3 = await call(`/api/v3/today/lists/${listId}/check`, { cookie, body: {} });
    assert.equal(c3.body.started, n);
    assert.equal(Object.values(c3.body.research)[0].result.criteria_check.items.length, 2);

    // Without criteria the check is refused and an ordinary research has no criteria check.
    await call('/api/v3/company-criteria', { method: 'PUT', cookie, body: { text: '' } });
    assert.equal((await call(`/api/v3/today/lists/${listId}/check`, { cookie, body: {} })).status, 400);
    const plain = await call(`/api/v3/today/items/${on.body.items[0].id}/research`, { cookie, body: {} });
    assert.equal(plain.status, 200);
    assert.equal(plain.body.result.criteria_check, undefined);
  } finally { server.close(); }
});

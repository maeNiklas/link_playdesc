const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { PGlite } = require('@electric-sql/pglite');
const { createClayService, mockFetch, mapInputs, buildInputs, readableResult, keyFacts } = require('../src/clay');
const { createApp } = require('../src/app');
const { makeContextFactory } = require('../src/config');

async function memDb() {
  const pg = new PGlite();
  await pg.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())');
  return {
    get: async (sql, params = []) => (await pg.query(sql, params)).rows[0],
    all: async (sql, params = []) => (await pg.query(sql, params)).rows,
    run: async (sql, params = []) => { await pg.query(sql, params); },
  };
}
function recorder() {
  const calls = [];
  const inner = mockFetch();
  const fetchImpl = async (url, opts = {}) => { calls.push({ url, method: opts.method, body: opts.body ? JSON.parse(opts.body) : null, key: opts.headers['clay-api-key'] }); return inner(url, opts); };
  return { calls, fetchImpl };
}
const erik = { name: 'Erik van Lund', profileUrl: 'https://www.linkedin.com/in/erik-lund/', company: 'Greenline', headline: 'CEO at Greenline', domain: 'greenline.example' };

test('Clay inputs: contact fields are matched to a function\'s inputs by name', () => {
  const map = mapInputs({ type: 'object', properties: { full_name: {}, company_domain: {}, 'LinkedIn Profile': {}, first_name: {}, last_name: {}, job_title: {}, company_name: {}, email: {}, favourite_colour: {} }, required: ['full_name', 'favourite_colour'] });
  assert.deepEqual(Object.fromEntries(map.map((m) => [m.name, m.field])), {
    full_name: 'name', company_domain: 'domain', 'LinkedIn Profile': 'profileUrl', first_name: 'first', last_name: 'last', job_title: 'title', company_name: 'company', email: 'email', favourite_colour: null,
  });
  const { inputs, missing } = buildInputs(map, { ...erik, title: 'CEO' });
  assert.deepEqual(inputs, { full_name: 'Erik van Lund', company_domain: 'greenline.example', 'LinkedIn Profile': erik.profileUrl, first_name: 'Erik', last_name: 'van Lund', job_title: 'CEO', company_name: 'Greenline' });
  assert.deepEqual(missing, ['favourite_colour']);
  // Clay's own "Work Email" routine: the company's LinkedIn page is left empty, never the person's
  const work = mapInputs({ 'Full Name': {}, 'Company Domain': {}, 'Company Social Profile URL': {}, 'Social Profile URL': {}, 'Company Name': {}, 'Personal Email': {} });
  assert.deepEqual(work.map((m) => m.field), ['name', 'domain', null, 'profileUrl', 'company', 'email']);
  // A plain name → schema map works too
  assert.equal(mapInputs({ linkedin_url: { type: 'string' } })[0].field, 'profileUrl');
});

test('Clay results: readable rows and the email/phone/domain in them', () => {
  const r = { work_email: 'erik@greenline.example', mobile_phone: '+46 70 123 45 67', company: { name: 'Greenline', domain: 'https://www.greenline.example/', employee_count: 42 }, tags: ['a', 'b'], empty: null };
  assert.deepEqual(keyFacts(r), { email: 'erik@greenline.example', phone: '+46 70 123 45 67', domain: 'greenline.example' });
  const rows = readableResult(r);
  assert.deepEqual(rows.map((x) => x.label), ['Work Email', 'Mobile Phone', 'Company · Name', 'Company · Domain', 'Company · Employee Count', 'Tags']);
  assert.equal(rows.find((x) => x.label === 'Tags').value, 'a, b');
});

test('Clay: connect (verified, encrypted), pick functions, enrich, send, search', async () => {
  const db = await memDb();
  const { calls, fetchImpl } = recorder();
  const logs = [];
  const clay = createClayService({ db, secret: 's', fetchImpl, log: (m) => logs.push(m) });
  await assert.rejects(clay.connect('bad-key-123456'), (e) => e.status === 400 && /rejected the API key/.test(e.message)); // never 401
  await assert.rejects(clay.enrich(erik), /isn't connected/);
  const cfg = await clay.connect('clay-key-1234567890', { by: 'Niklas' });
  assert.equal(cfg.connected, true);
  assert.equal(cfg.keyHint, 'clay…7890');
  assert.deepEqual(cfg.account, { workspace: 'Test Clay workspace', workspaceId: 'w1', user: 'Test User', credits: 1234.5 });
  const row = await db.get("SELECT value FROM settings WHERE key = 'clay_connection'");
  assert.ok(!row.value.includes('clay-key-1234567890'), 'the key is stored encrypted');
  assert.ok(calls.every((c) => c.url.startsWith('https://api.clay.com/public/v0/')));

  const list = await clay.routines();
  assert.deepEqual(list.map((r) => r.id), ['function:t_push', 'function:t_email']); // sorted by name, not-runnable left out
  await assert.rejects(clay.enrich(erik), /Pick which Clay function/);
  await assert.rejects(clay.setRoutine('enrich', 'function:nope'), /Couldn't read the inputs of “function:nope”/);
  await assert.rejects(clay.setRoutine('enrich', 'not an id!'), /doesn't look like a Clay routine id/);
  await assert.rejects(clay.setRoutine('enrich', 'function:t_x', { inputs: 'full_name, {bad}' }), /Input names may only/);
  const c2 = await clay.setRoutine('enrich', 't_email'); // a bare id gets its "function:" prefix
  assert.equal(c2.enrich.name, 'Find work email');
  assert.deepEqual(c2.enrich.missing, []);

  const r = await clay.enrich(erik, { pollMs: 1 });
  assert.equal(r.status, 'done');
  assert.equal(r.ok, true);
  assert.equal(r.email, 'erik@greenline.example');
  assert.equal(r.phone, '+46 70 123 45 67');
  const run = calls.find((c) => /\/routines\/function:t_email\/run$/.test(c.url));
  assert.deepEqual(run.body.items[0].inputs, { full_name: 'Erik van Lund', company_domain: 'greenline.example', linkedin_url: erik.profileUrl });
  // Saved for the contact – CRM Sync uses the email
  assert.equal((await clay.savedEnrichment('https://linkedin.com/in/erik-lund')).email, 'erik@greenline.example');
  // Nothing found
  const none = await clay.enrich({ name: 'Nobody Here', profileUrl: 'https://www.linkedin.com/in/nobody' }, { pollMs: 1 });
  assert.equal(none.ok, false);
  assert.match(none.error, /No email found/);
  assert.equal(await clay.savedEnrichment('https://www.linkedin.com/in/nobody'), null);
  // A run that takes longer than one request: the browser polls
  const slow = await clay.enrich(erik, { pollMs: 1, waitMs: 0 });
  assert.equal(slow.status, 'in_progress');
  const later = await clay.enrichResult(slow.runId, erik);
  assert.equal(later.status, 'done');

  // Send to Clay: a function whose required input the contact lacks
  await clay.setRoutine('send', 'function:t_push');
  await assert.rejects(clay.send({ name: 'No Profile' }), /needs LinkedIn URL/);
  const sent = await clay.send(erik, { by: 'Lisa' });
  assert.equal(sent.routine, 'Add to outbound table');
  assert.deepEqual(calls.filter((c) => /t_push\/run$/.test(c.url)).pop().body.items[0].inputs, { linkedin_profile: erik.profileUrl, name: 'Erik van Lund', company_name: 'Greenline' });
  assert.ok(logs.some((l) => /Sent to Clay \(Add to outbound table\): Erik van Lund by Lisa/.test(l)));

  // People search
  const s = await clay.searchPeople('select from people where experiences.any(is_current = true and job_title is_similar_to ("CEO"))');
  assert.equal(s.people.length, 3);
  assert.deepEqual(s.people[1], { name: 'Johan Berg', profileUrl: 'https://linkedin.com/in/johan-berg-1', title: 'Chief Executive Officer', company: 'Bryggan', domain: 'bryggan.example', location: 'Gothenburg, Sweden' });
  assert.equal(s.people[2].profileUrl, '');
  assert.deepEqual(s.quota, { remaining: 997, limit: 1000 });
  await assert.rejects(clay.searchPeople('select from companies'), (e) => e.upstream === 422);

  // A routine Clay doesn't list: the admin writes its inputs
  const m = await clay.setRoutine('send', 'wf_custom1', { inputs: 'linkedin_url, first_name, favourite_colour' });
  assert.deepEqual(m.send, { id: 'workflow:wf_custom1', name: 'workflow:wf_custom1', manual: true, notListed: true,
    inputs: [{ name: 'linkedin_url', required: false, label: '', field: 'profileUrl' }, { name: 'first_name', required: false, label: '', field: 'first' }, { name: 'favourite_colour', required: false, label: '', field: null }],
    missing: [], unfilled: ['favourite_colour'] });
  await clay.send(erik);
  const wf = calls.filter((c) => /wf_custom1\/run$/.test(c.url)).pop();
  assert.ok(wf.url.endsWith('/routines/workflow:wf_custom1/run'), wf.url);
  assert.deepEqual(wf.body.items[0].inputs, { linkedin_url: erik.profileUrl, first_name: 'Erik' });
  assert.equal(m.send.notListed, true);
  // An id Clay doesn't know: a clear message naming the key's workspace
  await clay.setRoutine('send', 'workflow:wf_missing', { inputs: 'linkedin_url' });
  await assert.rejects(clay.send(erik), (e) => e.status === 400 && /can't find the routine “workflow:wf_missing” in the workspace Test Clay workspace/.test(e.message));
  // Written inputs for a listed routine replace its listed ones
  assert.deepEqual((await clay.setRoutine('send', 'function:t_push', { inputs: 'name' })).send.inputs.map((i) => i.name), ['name']);

  // Clearing a function, and a new key for the same workspace keeps the choices
  await clay.setRoutine('send', '');
  assert.equal((await clay.publicConfig()).send, null);
  assert.equal((await clay.connect('clay-key-new-0987654321')).enrich.id, 'function:t_email');
  await clay.disconnect();
  assert.equal((await clay.publicConfig()).connected, false);
});

test('the app: Clay settings for admins, Enrich/Send for everyone, Find new people in Clay', async () => {
  const getCtx = makeContextFactory({ mock: true, pgliteDir: '', sessionSecret: 's', missingLinkup: [], inviteExpiryDays: 30 });
  const app = createApp({ getCtx, users: [{ name: 'Niklas', password: 'adminpass' }], sessionSecret: 's', serveStatic: false });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  const call = async (path, { method, body, cookie } = {}) => {
    const r = await fetch(base + path, { method: method || (body ? 'POST' : 'GET'), headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, cookie: (r.headers.get('set-cookie') || '').split(';')[0], body: await r.json() };
  };
  try {
    const cookie = (await call('/api/login', { body: { name: 'Niklas', password: 'adminpass' } })).cookie;
    assert.equal((await call('/api/v2/clay', { cookie })).body.connected, false);
    const noClay = await call('/api/v3/today/build', { cookie, body: { source: 'discover', prompt: 'Find CEOs in Sweden', via: 'clay' } });
    assert.equal(noClay.status, 400);
    assert.match(noClay.body.error, /Clay isn't connected/);
    assert.equal((await call('/api/v2/clay', { cookie, method: 'PUT', body: { key: 'wrong-key-1234567890' } })).status, 400);
    assert.equal((await call('/api/v2/clay', { cookie, method: 'PUT', body: { key: 'clay-key-1234567890' } })).status, 200);
    assert.equal((await call('/api/v2/clay/routines', { cookie })).body.routines.length, 2);
    assert.equal((await call('/api/v2/clay/routine/enrich', { cookie, method: 'PUT', body: { id: 'function:t_email' } })).body.enrich.name, 'Find work email');
    assert.equal((await call('/api/v2/clay/routine/send', { cookie, method: 'PUT', body: { id: 'workflow:wf_x', inputs: 'linkedin_url' } })).body.send.id, 'workflow:wf_x');
    assert.equal((await call('/api/v2/clay/routine/other', { cookie, method: 'PUT', body: { id: 'function:t_email' } })).status, 400);

    // Find new people in Clay: AI query → Clay search → the usual AI-picked list; people without LinkedIn are left out
    const list = await call('/api/v3/today/build', { cookie, body: { source: 'discover', prompt: 'Find CEOs in Sweden', via: 'clay' } });
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.equal(list.body.via, 'clay');
    assert.match(list.body.clayQuery.query, /^select from people .*"CEO".*"Sweden"/);
    assert.deepEqual(list.body.items.map((i) => i.name).sort(), ['Johan Berg', 'Karin Ek']);
    assert.equal(list.body.items.find((i) => i.name === 'Karin Ek').headline, 'CEO at Solvik');
    assert.match(list.body.items[0].signals[0].title, /Clay's people database/);

    // Enrich, then CRM Sync gets the found email
    const karin = { name: 'Karin Ek', profileUrl: 'https://www.linkedin.com/in/karin-ek', company: 'Solvik' };
    let e = await call('/api/v2/clay/enrich', { cookie, body: karin });
    assert.equal(e.status, 200, JSON.stringify(e.body));
    if (e.body.status === 'in_progress') e = await call(`/api/v2/clay/enrich/${e.body.runId}`, { cookie, body: karin });
    assert.equal(e.body.email, 'karin@greenline.example');
    await call('/api/v2/crm/attio', { cookie, method: 'PUT', body: { key: 'attio-key-1234567890' } });
    const { crm } = await getCtx(1);
    const seen = [];
    const orig = crm.lookup;
    crm.lookup = async (p) => { seen.push(p); return orig(p); };
    await call('/api/v2/crm/sync', { cookie, body: karin });
    crm.lookup = orig;
    assert.equal(seen[0].email, 'karin@greenline.example');

    // A colleague who isn't an admin can enrich and send but not change the settings
    const { db } = await getCtx(1);
    const { hashPassword } = require('../src/users');
    const u = await db.get("INSERT INTO users (name, password_hash, role) VALUES ('Lisa', $1, 'user') RETURNING id", [hashPassword('lisapass12')]);
    await (await getCtx.root()).tenants.setLogin(1, u.id, 'Lisa');
    const lisa = (await call('/api/login', { body: { name: 'Lisa', password: 'lisapass12' } })).cookie;
    assert.equal((await call('/api/v2/clay', { cookie: lisa })).body.keyHint, '');
    assert.equal((await call('/api/v2/clay/routines', { cookie: lisa })).status, 403);
    assert.equal((await call('/api/v2/clay/routine/send', { cookie: lisa, method: 'PUT', body: { id: 'function:t_push' } })).status, 403);
    assert.equal((await call('/api/v2/clay/routine/send', { cookie, method: 'PUT', body: { id: 'function:t_push' } })).status, 200);
    assert.equal((await call('/api/v2/clay/send', { cookie: lisa, body: karin })).body.ok, true);
  } finally { server.close(); }
});

test('one Clay workspace per customer: each customer has its own connection, a workspace can only be connected once', async () => {
  const getCtx = makeContextFactory({ mock: true, pgliteDir: '', sessionSecret: 's', missingLinkup: [], inviteExpiryDays: 30 });
  const root = await getCtx.root();
  const t2 = await root.tenants.create({ name: 'Avisita' });
  const a = (await getCtx(1)).clay;
  const b = (await getCtx(t2.id)).clay;
  await a.connect('clay-key-1234567890', { by: 'Niklas' });
  await a.setRoutine('enrich', 't_email');
  // The other customer sees nothing of it
  assert.equal((await b.publicConfig()).connected, false);
  await assert.rejects(b.enrich(erik), /isn't connected/);
  // …and can't connect the same Clay workspace
  await assert.rejects(b.connect('clay-key-again-1234567890'), (e) => e.status === 409 && /already connected to another customer/.test(e.message));
  // Its own workspace works, with its own settings
  const cb = await b.connect('clay-key-other-1234567890');
  assert.equal(cb.account.workspace, 'Other Clay workspace');
  assert.equal(cb.enrich, null);
  assert.equal((await a.publicConfig()).enrich.id, 'function:t_email');
  // The same customer can replace its own key; after a disconnect the workspace is free again
  assert.equal((await a.connect('clay-key-replaced-1234567890')).enrich.id, 'function:t_email');
  await a.disconnect();
  await b.disconnect();
  assert.equal((await b.connect('clay-key-1234567890')).account.workspace, 'Test Clay workspace');
  // Moving to another workspace frees the old one
  await b.connect('clay-key-other-1234567890');
  assert.equal((await a.connect('clay-key-1234567890')).connected, true);
});

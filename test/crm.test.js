const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { PGlite } = require('@electric-sql/pglite');
const { createCrmService, mockFetch, linkedinHandle } = require('../src/crm');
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
/** The fake CRMs, recording every request. */
function recorder() {
  const calls = [];
  const inner = mockFetch();
  const fetchImpl = async (url, opts = {}) => { calls.push({ url, method: opts.method, body: opts.body ? JSON.parse(opts.body) : null, auth: opts.headers.Authorization }); return inner(url, opts); };
  return { calls, fetchImpl };
}
const anna = { name: 'Anna Svensson', profileUrl: 'https://www.linkedin.com/in/anna-svensson-123/', company: 'Nordbyte AB' };

test('linkedinHandle reads the handle from a profile URL', () => {
  assert.equal(linkedinHandle('https://www.linkedin.com/in/Anna-Svensson-123/?x=1'), 'anna-svensson-123');
  assert.equal(linkedinHandle('https://example.com'), '');
});

test('Attio: connect with a verified key (stored encrypted), then CRM Sync finds person, company and history', async () => {
  const db = await memDb();
  const { calls, fetchImpl } = recorder();
  const crm = createCrmService({ db, secret: 's', fetchImpl, log: () => {} });
  await assert.rejects(crm.connect('attio', 'bad-key-123456'), (e) => e.status === 400 && /rejected the API key/.test(e.message)); // never 401: that would log the user out
  await assert.rejects(crm.lookup(anna), /No CRM is connected/);
  const cfg = await crm.connect('attio', 'attio-key-1234567890', { by: 'Niklas' });
  assert.equal(cfg.attio.connected, true);
  assert.equal(cfg.attio.account.name, 'Test workspace');
  assert.equal(cfg.attio.keyHint, 'atti…7890');
  assert.equal(cfg.hubspot.connected, false);
  const stored = (await db.get("SELECT value FROM settings WHERE key = 'crm_connections'")).value;
  assert.ok(!stored.includes('attio-key-1234567890'), 'the key is stored encrypted');
  assert.equal(calls[1].url, 'https://api.attio.com/v2/self');
  assert.equal(calls[1].auth, 'Bearer attio-key-1234567890');

  calls.length = 0;
  const r = await crm.lookup(anna);
  const a = r.results[0];
  assert.equal(a.provider, 'attio');
  assert.equal(a.error, undefined);
  assert.equal(a.person.name, 'Anna Svensson');
  assert.equal(a.person.title, 'Head of Sales');
  assert.equal(a.person.matchedBy, 'linkedin');
  assert.equal(a.person.url, 'https://app.attio.com/test-workspace/person/p1/overview');
  assert.equal(a.company.name, 'Nordbyte AB');
  assert.equal(a.company.matchedBy, 'person');
  assert.ok(a.person.facts.some((f) => f.label === 'Last interaction' && f.type === 'Email'));
  assert.deepEqual(a.history.map((h) => h.kind).sort(), ['list', 'note', 'task']);
  assert.equal(a.deals[0].name, 'Nordbyte – pilot');
  assert.equal(a.deals[0].stage, 'Proposal sent');
  assert.equal(a.deals[0].amount, '45000 SEK');
  // The request shapes from Attio's API: query by the LinkedIn attribute, notes/tasks by parent record.
  const q = calls.find((c) => c.url.endsWith('/v2/objects/people/records/query'));
  assert.deepEqual(q.body, { filter: { linkedin: { $contains: 'anna-svensson-123' } }, limit: 5 });
  assert.ok(calls.some((c) => c.url === 'https://api.attio.com/v2/notes?parent_object=people&parent_record_id=p1&limit=50'));
  assert.ok(calls.some((c) => c.url.startsWith('https://api.attio.com/v2/tasks?linked_object=people&linked_record_id=p1')));

  // Someone not in the CRM
  const none = (await crm.lookup({ name: 'Erik Okänd', profileUrl: 'https://www.linkedin.com/in/erik-x', company: 'Okänt AB' })).results[0];
  assert.equal(none.person, null);
  assert.equal(none.company, null);
  // Name search: first and last name as Attio personal-name filters.
  const byName = calls.filter((c) => c.url.endsWith('/people/records/query')).map((c) => c.body.filter).find((f) => f.$and);
  assert.deepEqual(byName, { $and: [{ name: { first_name: { $eq: 'Erik' } } }, { name: { last_name: { $eq: 'Okänd' } } }] });

  await crm.disconnect('attio');
  assert.equal((await crm.publicConfig()).attio.connected, false);
});

test('HubSpot: verified token, CRM Sync with emails, meetings, notes and deals on person and company', async () => {
  const db = await memDb();
  const { calls, fetchImpl } = recorder();
  const crm = createCrmService({ db, secret: 's', fetchImpl, log: () => {} });
  const cfg = await crm.connect('hubspot', 'pat-eu1-1234567890abcdef');
  assert.equal(cfg.hubspot.account.portalId, 1234567);
  assert.ok(calls.some((c) => c.url === 'https://api.hubapi.com/crm/v3/objects/contacts?limit=1'), 'checks that contacts can be read');
  calls.length = 0;
  const h = (await crm.lookup({ ...anna, email: 'Anna@Nordbyte.example' })).results[0];
  assert.equal(h.error, undefined);
  assert.equal(h.person.matchedBy, 'email');
  assert.equal(h.person.url, 'https://app-eu1.hubspot.com/contacts/1234567/record/0-1/101');
  assert.ok(h.person.facts.some((f) => f.label === 'Lifecycle stage' && f.value === 'Opportunity'));
  assert.equal(h.company.name, 'Nordbyte AB');
  assert.equal(h.company.url, 'https://app-eu1.hubspot.com/contacts/1234567/record/0-2/201');
  assert.deepEqual(h.history.map((x) => x.kind), ['meeting', 'email', 'email', 'note']); // newest first
  assert.equal(h.history[1].direction, 'in');
  assert.equal(h.history[3].text, 'Budget decision in Q1.'); // HTML removed
  assert.equal(h.deals.length, 1); // the same deal on person and company only once
  assert.equal(h.deals[0].stage, 'Presentation scheduled');
  const search = calls.find((c) => c.url.endsWith('/crm/v3/objects/contacts/search'));
  assert.deepEqual(search.body.filterGroups, [{ filters: [{ propertyName: 'email', operator: 'EQ', value: 'anna@nordbyte.example' }] }]);
  assert.ok(calls.some((c) => c.url === 'https://api.hubapi.com/crm/v4/objects/contacts/101/associations/emails?limit=30'));
  const read = calls.find((c) => c.url.endsWith('/crm/v3/objects/emails/batch/read'));
  assert.deepEqual(read.body.inputs, [{ id: 'e1' }, { id: 'e2' }]);
  assert.ok(read.body.properties.includes('hs_email_subject'));
});

test('both CRMs at once, and one failing does not stop the other', async () => {
  const db = await memDb();
  const inner = mockFetch();
  let attioDown = false;
  const fetchImpl = async (url, opts) => (attioDown && url.includes('api.attio.com') ? { ok: false, status: 500, statusText: 'err', text: async () => '{"message":"Internal error"}' } : inner(url, opts));
  const crm = createCrmService({ db, secret: 's', fetchImpl, log: () => {} });
  await crm.connect('attio', 'attio-key-1234567890');
  await crm.connect('hubspot', 'pat-eu1-1234567890abcdef');
  attioDown = true;
  const r = await crm.lookup(anna);
  assert.deepEqual(r.results.map((x) => x.provider), ['attio', 'hubspot']);
  assert.match(r.results[0].error, /Attio: Internal error/);
  assert.equal(r.results[1].person.name, 'Anna Svensson');
});

test('the app: admins connect a CRM, every user can run CRM Sync', async () => {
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
    assert.equal((await call('/api/v2/crm', { cookie })).body.attio.connected, false);
    assert.equal((await call('/api/v2/crm/sync', { cookie, body: anna })).status, 400);
    assert.equal((await call('/api/v2/crm/salesforce', { cookie, method: 'PUT', body: { key: 'x'.repeat(20) } })).status, 404);
    assert.equal((await call('/api/v2/crm/hubspot', { cookie, method: 'PUT', body: { key: 'pat-test-1234567890' } })).status, 200);
    assert.equal((await call('/api/v2/crm/hubspot/test', { cookie, body: {} })).body.ok, true);
    const r = await call('/api/v2/crm/sync', { cookie, body: anna });
    assert.equal(r.status, 200);
    assert.equal(r.body.results[0].person.name, 'Anna Svensson');
    // A colleague who isn't an admin can sync but not connect.
    const { db } = await getCtx(1);
    const { hashPassword } = require('../src/users');
    const u = await db.get("INSERT INTO users (name, password_hash, role) VALUES ('Lisa', $1, 'user') RETURNING id", [hashPassword('lisapass12')]);
    await (await getCtx.root()).tenants.setLogin(1, u.id, 'Lisa');
    const lisa = (await call('/api/login', { body: { name: 'Lisa', password: 'lisapass12' } })).cookie;
    assert.equal((await call('/api/v2/crm/sync', { cookie: lisa, body: anna })).status, 200);
    assert.equal((await call('/api/v2/crm/attio', { cookie: lisa, method: 'PUT', body: { key: 'attio-key-1234567890' } })).status, 403);
    assert.equal((await call('/api/v2/crm', { cookie: lisa })).body.hubspot.keyHint, '');
  } finally { server.close(); }
});

test('Attio Create: makes the person and their company, links them, and never makes a duplicate', async () => {
  const db = await memDb();
  const { calls, fetchImpl } = recorder();
  const crm = createCrmService({ db, secret: 's', fetchImpl, log: () => {} });
  await crm.connect('attio', 'attio-key-1234567890');
  const erik = { name: 'Erik Lund', profileUrl: 'https://www.linkedin.com/in/erik-lund/', headline: 'CEO at Greenline | Climate tech' };
  const before = await crm.lookup(erik);
  assert.equal(before.results[0].person, null);
  assert.equal(before.results[0].canCreate, true);
  assert.equal(before.person.title, 'CEO');
  assert.equal(before.person.company, 'Greenline');

  const made = await crm.create('attio', erik, { by: 'Lisa' });
  assert.equal(made.existed, false);
  assert.equal(made.company.created, true);
  assert.match(made.person.url, /app\.attio\.com\/test-workspace\/person\/pnew/);
  const posts = calls.filter((c) => c.method === 'POST' && /\/records$/.test(c.url));
  assert.deepEqual(posts.map((c) => c.url.split('/')[5]), ['companies', 'people']);
  assert.deepEqual(posts[0].body, { data: { values: { name: 'Greenline' } } });
  assert.deepEqual(posts[1].body.data.values, {
    name: [{ first_name: 'Erik', last_name: 'Lund', full_name: 'Erik Lund' }],
    company: [{ target_object: 'companies', target_record_id: made.company.id }],
    job_title: 'CEO', linkedin: 'https://www.linkedin.com/in/erik-lund/',
  });

  // Now found, and a second click doesn't create another
  const after = await crm.lookup(erik);
  assert.equal(after.results[0].person.name, 'Erik Lund');
  const again = await crm.create('attio', erik);
  assert.equal(again.existed, true);
  assert.equal(calls.filter((c) => c.method === 'POST' && /\/records$/.test(c.url)).length, 2);

  // An existing company is linked, not made again
  const anna2 = await crm.create('attio', { name: 'Sara Nord', company: 'Nordbyte AB' });
  assert.equal(anna2.company.created, false);
  assert.equal(anna2.company.id, 'c1');

  await assert.rejects(crm.create('hubspot', erik), /HubSpot isn't connected/);
  await assert.rejects(crm.create('attio', { profileUrl: erik.profileUrl }), /needs a name/);
});

test('Attio Create: a read-only key gets a clear message, a missing attribute is skipped', async () => {
  const db = await memDb();
  const inner = mockFetch();
  let readOnly = false;
  const fetchImpl = async (url, opts) => (readOnly && opts.method === 'POST' && /\/records$/.test(url) ? { ok: false, status: 403, statusText: '', text: async () => '{"message":"Forbidden"}' } : inner(url, opts));
  const crm = createCrmService({ db, secret: 's', fetchImpl, log: () => {} });
  await crm.connect('attio', 'attio-key-1234567890');
  readOnly = true;
  await assert.rejects(crm.create('attio', { name: 'Per Holm', headline: 'CTO' }), (e) => e.status === 400 && /Read-write/.test(e.message));
  readOnly = false;
  const r = await crm.create('attio', { name: 'Bad-attr Person', headline: 'Founder' });
  assert.equal(r.existed, false);
  assert.equal(r.company, null);
});

test('HubSpot Create: makes the contact and company, associates them, and never makes a duplicate', async () => {
  const db = await memDb();
  const { calls, fetchImpl } = recorder();
  const crm = createCrmService({ db, secret: 's', fetchImpl, log: () => {} });
  await crm.connect('hubspot', 'pat-eu1-1234567890abcdef');
  const erik = { name: 'Erik van Lund', profileUrl: 'https://www.linkedin.com/in/erik-lund/', headline: 'CEO at Greenline' };
  const before = await crm.lookup(erik);
  assert.equal(before.results[0].person, null);
  assert.equal(before.results[0].canCreate, true);

  const made = await crm.create('hubspot', erik, { by: 'Lisa' });
  assert.equal(made.existed, false);
  assert.equal(made.company.created, true);
  assert.equal(made.company.linked, true);
  assert.match(made.person.url, /app-eu1\.hubspot\.com\/contacts\/1234567\/record\/0-1\/9\d\d/);
  const writes = calls.filter((c) => c.method === 'POST' && /\/objects\/(contacts|companies)$/.test(c.url));
  assert.deepEqual(writes.map((c) => c.url.split('/').pop()), ['companies', 'contacts']);
  assert.deepEqual(writes[0].body, { properties: { name: 'Greenline' } });
  assert.deepEqual(writes[1].body.properties, { firstname: 'Erik', lastname: 'van Lund', jobtitle: 'CEO', company: 'Greenline', hs_linkedin_url: 'https://www.linkedin.com/in/erik-lund/' });
  assert.ok(calls.some((c) => c.method === 'PUT' && c.url.endsWith(`/crm/v4/objects/contacts/${made.person.id}/associations/default/companies/${made.company.id}`)));

  const after = await crm.lookup(erik);
  assert.equal(after.results[0].person.name, 'Erik van Lund');
  assert.equal(after.results[0].company.name, 'Greenline');
  const again = await crm.create('hubspot', erik);
  assert.equal(again.existed, true);

  // Existing company: linked, not made again. A portal without hs_linkedin_url still gets the contact.
  const sara = await crm.create('hubspot', { name: 'Bad-prop Nord', company: 'Nordbyte AB', profileUrl: 'https://www.linkedin.com/in/sara-nord' });
  assert.equal(sara.existed, false);
  assert.equal(sara.company.created, false);
  assert.equal(sara.company.id, '201');
});

test('HubSpot Create: a read-only token gets a clear message', async () => {
  const db = await memDb();
  const inner = mockFetch();
  const fetchImpl = async (url, opts) => (opts.method === 'POST' && /\/objects\/(contacts|companies)$/.test(url) ? { ok: false, status: 403, statusText: '', text: async () => '{"message":"This app hasn\'t been granted all required scopes"}' } : inner(url, opts));
  const crm = createCrmService({ db, secret: 's', fetchImpl, log: () => {} });
  await crm.connect('hubspot', 'pat-eu1-1234567890abcdef');
  await assert.rejects(crm.create('hubspot', { name: 'Per Holm', headline: 'CTO at Holm AB' }), (e) => e.status === 400 && /crm\.objects\.contacts\.write/.test(e.message));
});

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

test('outreach flows: pick connections, two messages from the earlier conversation, approve, send, follow-up only without a reply', async () => {
  const { server, call, login, getCtx } = await startServer();
  try {
    const cookie = await login();
    const ctx = await getCtx(1);
    await call('/api/v2/context', { cookie, body: { name: 'Offer', content: 'We help B2B sales teams book more meetings through LinkedIn.' } });
    const accounts = (await call('/api/v3/flows', { cookie })).body.accounts;
    const sender = accounts.find((a) => a.id === 'mock-account') || accounts[0];
    const URLS = ['https://www.linkedin.com/in/anna-connected', 'https://www.linkedin.com/in/bo-reply', 'https://www.linkedin.com/in/cia-plain', 'https://www.linkedin.com/in/dan-other', 'https://www.linkedin.com/in/eva-late'];
    for (const [i, u] of URLS.entries()) {
      await ctx.db.run('INSERT INTO linkedin_connections (account_id, account_name, profile_url, name, job_title) VALUES ($1, $2, $3, $4, $5)',
        [i === 3 ? 'someone-else' : sender.id, i === 3 ? 'Other' : sender.name, u, ['Anna Connected', 'Bo Reply', 'Cia Plain', 'Dan Other', 'Eva Late'][i], 'Head of Sales']);
    }

    const c = await call('/api/v3/flows', { cookie, body: { name: 'Q1 warm', senderAccountId: sender.id, followupDays: 4, goal: 'Offer a 20 minute demo.' } });
    assert.equal(c.status, 200, JSON.stringify(c.body));
    const id = c.body.flow.id;
    assert.equal(c.body.flow.followup_days, 4);

    // Only the sender's own connections can be picked; search works.
    const cand = (await call(`/api/v3/flows/${id}/candidates`, { cookie })).body;
    assert.equal(cand.total, 4);
    assert.equal((await call(`/api/v3/flows/${id}/candidates?q=bo`, { cookie })).body.people[0].name, 'Bo Reply');
    const add = await call(`/api/v3/flows/${id}/people`, { cookie, body: { keys: URLS } });
    assert.deepEqual(add.body, { added: 4, skipped: 1 });
    let f = (await call(`/api/v3/flows/${id}`, { cookie })).body;
    assert.equal(f.people.length, 4);
    assert.ok(f.people.every((p) => p.status === 'new'));
    assert.equal((await call(`/api/v3/flows/${id}/people/${f.people[0].id}/approve`, { cookie, body: {} })).status, 409); // nothing written yet

    // Suggestions per person – message 1 builds on the earlier conversation when there is one.
    for (const p of f.people) {
      const g = await call(`/api/v3/flows/${id}/people/${p.id}/generate`, { cookie, body: {} });
      assert.equal(g.status, 200, JSON.stringify(g.body));
      assert.equal(g.body.person.status, 'drafted');
      assert.ok(g.body.person.message1 && g.body.person.message2);
    }
    f = (await call(`/api/v3/flows/${id}`, { cookie })).body;
    const anna = f.people.find((p) => p.name === 'Anna Connected');
    const bo = f.people.find((p) => p.name === 'Bo Reply');
    const cia = f.people.find((p) => p.name === 'Cia Plain');
    const eva = f.people.find((p) => p.name === 'Eva Late');
    assert.match(anna.message1, /where we left off/);
    assert.match(anna.history_note, /Based on the conversation/);
    assert.match(cia.message1, /haven't talked yet/);

    // Edit one, approve all (edited text is what gets sent).
    const edited = await call(`/api/v3/flows/${id}/people/${cia.id}`, { method: 'PUT', cookie, body: { message1: 'Hi Cia, my own words.', message2: 'Hi Cia, follow-up.' } });
    assert.equal(edited.body.person.message1, 'Hi Cia, my own words.');
    for (const p of [anna, bo, cia, eva]) {
      const a = await call(`/api/v3/flows/${id}/people/${p.id}/approve`, { cookie, body: p === anna ? { message1: anna.message1, message2: '' } : {} });
      assert.equal(a.status, 200, JSON.stringify(a.body));
      assert.equal(a.body.person.status, 'approved');
    }
    const s = await call(`/api/v3/flows/${id}/send`, { cookie, body: {} });
    assert.equal(s.status, 200, JSON.stringify(s.body));
    assert.equal(s.body.sent.sent, 4);
    assert.ok(s.body.people.every((p) => p.status === 'waiting' && p.msg1.status === 'sent' && p.step2_due_at));
    const sentCia = await ctx.db.get("SELECT text FROM prospect_messages WHERE person_key = $1 AND status = 'sent'", [cia.key]);
    assert.equal(sentCia.text, 'Hi Cia, my own words.');

    // Before the follow-up date nothing happens; after it: Bo replied → stopped, Cia → message 2, Anna (no message 2) → done.
    assert.equal((await ctx.flows.tick()).followups, 0);
    const later = new Date(Date.now() + 5 * 86400e3);
    const t = await ctx.flows.tick({ now: later });
    assert.equal(t.replied, 1);
    assert.equal(t.followups, 2); // Cia and Eva
    // Eva replies after message 2 was queued but before it went out (the inbox picked it up) → message 2 is stopped.
    await ctx.db.run(`INSERT INTO inbox_threads (account_id, account_name, conversation_id, name, profile_url, last_text, last_at, last_inbound_at)
      VALUES ($1, $2, 'conv-eva', 'Eva Late', $3, 'Sounds interesting!', now() + interval '1 minute', now() + interval '1 minute')`, [sender.id, sender.name, eva.key]);
    const sentLater = await ctx.prospects.sendScheduled({ now: later });
    assert.equal(sentLater.stopped, 1);
    assert.equal(sentLater.sent, 1);
    await ctx.flows.tick({ now: later });
    f = (await call(`/api/v3/flows/${id}`, { cookie })).body;
    const st = Object.fromEntries(f.people.map((p) => [p.name, p.status]));
    assert.deepEqual(st, { 'Anna Connected': 'done', 'Bo Reply': 'replied', 'Cia Plain': 'done', 'Eva Late': 'replied' });
    const evaMsg2 = await ctx.db.get('SELECT m.status, m.error FROM flow_people p JOIN prospect_messages m ON m.id = p.msg2_id WHERE p.id = $1', [eva.id]);
    assert.equal(evaMsg2.status, 'stopped');
    assert.match(evaMsg2.error, /replied/);
    assert.equal(f.people.find((p) => p.name === 'Cia Plain').msg2.status, 'sent');
    const list = (await call('/api/v3/flows', { cookie })).body.flows;
    assert.equal(list[0].people, 4);
    assert.equal(list[0].replied, 2);

    // Any other message queued to someone who replies after it was queued is not sent either.
    const BO = 'https://www.linkedin.com/in/bo-reply';
    await ctx.db.run(`INSERT INTO prospect_messages (person_key, person_name, profile_url, sender_account_id, sender_account_name, mode, text, status, scheduled_for, created_at)
      VALUES ($1, 'Bo Reply', $1, $2, $3, 'message', 'Pre-written', 'scheduled', now(), now() - interval '1 hour')`, [BO, sender.id, sender.name]);
    const other = await ctx.prospects.sendScheduled({});
    assert.equal(other.stopped, 1); // Bo's reply (mock: right after message 1) came after this was queued
    assert.equal(other.sent, 0);

    // Deleting a flow takes back queued messages.
    assert.equal((await call(`/api/v3/flows/${id}`, { method: 'DELETE', cookie })).status, 200);
    assert.equal((await call(`/api/v3/flows/${id}`, { cookie })).status, 404);
  } finally { server.close(); }
});

test('outreach flows from a list: only for people connected to the flow sender, suggestion shown on the card, approve sends', async () => {
  const { server, call, login, getCtx } = await startServer();
  try {
    const cookie = await login();
    const ctx = await getCtx(1);
    const accounts = (await call('/api/v3/flows', { cookie })).body.accounts;
    const sender = accounts.find((a) => a.id === 'mock-account') || accounts[0];
    const KARL = 'https://www.linkedin.com/in/karl-connected';
    const NORA = 'https://www.linkedin.com/in/nora-stranger';
    await ctx.db.run('INSERT INTO linkedin_connections (account_id, account_name, profile_url, name, job_title) VALUES ($1, $2, $3, $4, $5)', [sender.id, sender.name, KARL, 'Karl Connected', 'CEO']);
    const list = await ctx.db.get("INSERT INTO today_lists (source, created_by, candidate_count) VALUES ('engaged', 'Niklas', 2) RETURNING id");
    for (const [i, [u, n]] of [[KARL, 'Karl Connected'], [NORA, 'Nora Stranger']].entries()) {
      await ctx.db.run(`INSERT INTO today_items (list_id, rank, person_key, name, headline, profile_url, priority, why, signals) VALUES ($1, $2, $3, $4, 'CEO', $3, 80, 'Fits', '[]')`, [list.id, i + 1, u, n]);
    }
    const flow = (await call('/api/v3/flows', { cookie, body: { name: 'Warm', senderAccountId: sender.id, followupDays: 3 } })).body.flow;

    let d = (await call(`/api/v3/today?source=engaged&list=${list.id}`, { cookie })).body;
    assert.deepEqual(d.flows.map((f) => f.name), ['Warm']);
    const karl = d.items.find((i) => i.name === 'Karl Connected');
    const nora = d.items.find((i) => i.name === 'Nora Stranger');
    assert.equal(karl.flow, null);
    assert.equal(karl.accounts.length, 1);
    assert.equal(nora.accounts.length, 0);

    // Not connected → refused.
    const no = await call(`/api/v3/flows/${flow.id}/from-item`, { cookie, body: { itemId: nora.id } });
    assert.equal(no.status, 400);
    assert.match(no.body.error, /not connected/);

    // Connected → added to the flow with a suggestion.
    const yes = await call(`/api/v3/flows/${flow.id}/from-item`, { cookie, body: { itemId: karl.id } });
    assert.equal(yes.status, 200, JSON.stringify(yes.body));
    assert.equal(yes.body.person.status, 'drafted');
    assert.ok(yes.body.person.message1 && yes.body.person.message2);

    // The card now carries the flow; approving with edited text queues and sends message 1.
    d = (await call(`/api/v3/today?source=engaged&list=${list.id}`, { cookie })).body;
    const card = d.items.find((i) => i.name === 'Karl Connected').flow;
    assert.equal(card.flow_name, 'Warm');
    assert.equal(card.status, 'drafted');
    const a = await call(`/api/v3/flows/${flow.id}/people/${card.id}/approve`, { cookie, body: { message1: 'Hi Karl, edited.', message2: 'Follow-up.' } });
    assert.equal(a.status, 200, JSON.stringify(a.body));
    const s = await call(`/api/v3/flows/${flow.id}/send`, { cookie, body: {} });
    assert.equal(s.body.people[0].status, 'waiting');
    assert.equal((await ctx.db.get("SELECT text FROM prospect_messages WHERE person_key = $1 AND status = 'sent'", [KARL])).text, 'Hi Karl, edited.');

    // The same person can't be put in a second active flow.
    const flow2 = (await call('/api/v3/flows', { cookie, body: { name: 'Other', senderAccountId: sender.id } })).body.flow;
    assert.equal((await call(`/api/v3/flows/${flow2.id}/from-item`, { cookie, body: { itemId: karl.id } })).status, 409);
  } finally { server.close(); }
});

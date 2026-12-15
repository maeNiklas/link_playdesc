const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../src/db');
const { createTodayService } = require('../src/today');

const accounts = [{ id: 'a1', name: 'Niklas' }, { id: 'a2', name: 'Lisa' }];
const URL = (s) => `https://www.linkedin.com/in/${s}`;

async function setup({ aiFails = false } = {}) {
  const db = await openDb();
  const calls = [];
  const linkup = {
    accountId: 'a1',
    async getProfile(acc, url) {
      calls.push(['profile', acc, url]);
      return { first_name: 'Karin', last_name: 'Ström', headline: 'CEO, Acme', location: 'Stockholm', relationship: acc === 'a1' ? '1st degree' : '2nd degree',
        experience: [{ title: 'CEO', company: 'Acme', start_date: '2021', end_date: '' }], summary: 'Scaling sales.' };
    },
    async getConversation(url) { calls.push(['conversation', url]); return { messages: [{ text: 'Great talking last week!', timestamp: Date.now() - 86400e3, sender_info: { is_me: false } }] }; },
    async checkConnectionFor(acc, url) { calls.push(['check', acc, url]); return { status: 'not_connected' }; },
  };
  const prompts = [];
  const ai = {
    async config() { return { language: 'auto' }; },
    async generateJSON({ system, prompt, name }) {
      prompts.push({ system, prompt, name });
      if (name === 'today_picks') {
        if (aiFails) { const e = new Error('AI generation failed.'); e.status = 502; throw e; }
        const n = (prompt.match(/^\[\d+\]/gm) || []).length;
        return { data: { picks: Array.from({ length: n }, (_, i) => ({ id: n - i, priority: 50 + i, why: `why ${n - i}`, approach: 'ask' })) }, provider: 'claude', model: 'm' };
      }
      return { data: { text: 'Hi Karin, saw your post about scaling outbound – how is it going?' }, provider: 'claude', model: 'm' };
    },
  };
  const svc = createTodayService({ db, linkup, ai, contextText: async () => 'We sell outbound software', listAccounts: async () => accounts, log: () => {} });

  // Karin: watched contact with a relevant post + viewed our profile; connected to a1.
  await db.run("INSERT INTO watched_contacts (profile_url, name, headline) VALUES ($1, 'Karin Ström', 'CEO, Acme')", [URL('karin')]);
  const act = await db.get(`INSERT INTO linkedin_activities (activity_key, type, source, actor_name, actor_profile_url, text, occurred_at)
    VALUES ('k1', 'post', 'watch', 'Karin Ström', $1, 'We need to scale outbound', now()) RETURNING id`, [URL('karin')]);
  await db.run("INSERT INTO activity_scores (activity_id, score, reason, angle) VALUES ($1, 85, 'Talks about outbound', 'Ask about it')", [act.id]);
  await db.run(`INSERT INTO profile_viewers (account_id, account_name, viewer_url, public_url, name, headline, enriched_at, score, reason, scored_at)
    VALUES ('a1', 'Niklas', 'https://www.linkedin.com/in/ACoAAK', $1, 'Karin Ström', 'CEO, Acme', now(), 80, 'CEO', now())`, [URL('karin')]);
  await db.run("INSERT INTO linkedin_connections (account_id, account_name, profile_url, name, baseline) VALUES ('a1', 'Niklas', $1, 'Karin Ström', true)", [URL('karin')]);
  // Bo: low-scored viewer (left out), Eva: new connection, Olle: recently messaged (left out).
  await db.run(`INSERT INTO profile_viewers (account_id, viewer_url, name, headline, enriched_at, score, scored_at)
    VALUES ('a1', $1, 'Bo Ek', 'Student', now(), 10, now())`, [URL('bo')]);
  await db.run("INSERT INTO linkedin_connections (account_id, account_name, profile_url, name, job_title, baseline) VALUES ('a2', 'Lisa', $1, 'Eva Berg', 'Head of Sales', false)", [URL('eva')]);
  await db.run("INSERT INTO linkedin_connections (account_id, account_name, profile_url, name, job_title, baseline) VALUES ('a2', 'Lisa', $1, 'Olle Ny', 'CTO', false)", [URL('olle')]);
  await db.run(`INSERT INTO prospect_messages (person_key, person_name, profile_url, sender_account_id, mode, text, status, sent_at)
    VALUES ($1, 'Olle Ny', $1, 'a2', 'message', 'Hi', 'sent', now())`, [URL('olle')]);
  return { db, svc, calls, prompts, linkup };
}

test('signals are merged per person; low scores and recently contacted people are left out', async () => {
  const { svc } = await setup();
  const c = await svc.collect('all');
  assert.deepEqual(c.map((x) => x.name), ['Karin Ström', 'Eva Berg']);
  assert.deepEqual(c[0].signals.map((s) => s.type).sort(), ['activity', 'viewer']);
  assert.deepEqual((await svc.collect('viewers')).map((x) => x.name), ['Karin Ström']);
});

test('AI picks and explains who to work on; the list is kept for the day', async () => {
  const { svc, prompts } = await setup();
  const { list, items } = await svc.build({ source: 'all', user: 'Niklas' });
  assert.equal(list.candidate_count, 2);
  assert.match(prompts[0].system, /We sell outbound software/);
  assert.match(prompts[0].prompt, /We need to scale outbound/);
  assert.match(prompts[0].prompt, /Connected to us: yes/);
  assert.deepEqual(items.map((i) => i.name), ['Karin Ström', 'Eva Berg'], 'sorted by AI priority');
  assert.equal(items[0].why, 'why 1');
  assert.deepEqual(items[0].accounts, [{ id: 'a1', name: 'Niklas' }]);
  assert.equal((await svc.latest('all')).list.id, list.id);
  assert.equal(await svc.latest('viewers'), null);

  await svc.dismiss(items[1].id);
  assert.equal((await svc.get(list.id)).items.length, 1);
  assert.deepEqual((await svc.collect('all')).map((x) => x.name), ['Karin Ström'], 'dismissed people stay away');
});

test('falls back to signal scores when the AI ranking fails', async () => {
  const { svc } = await setup({ aiFails: true });
  const { list, items } = await svc.build({ source: 'all' });
  assert.equal(list.provider, 'fallback');
  assert.equal(items[0].name, 'Karin Ström');
  assert.match(items[0].why, /Wrote a post|Viewed/);
});

test('the message uses the context, the profile, the signals and the conversation; written per sender', async () => {
  const { svc, calls, prompts, db } = await setup();
  const { items } = await svc.build({ source: 'all' });
  const karin = items.find((i) => i.name === 'Karin Ström');
  const draft = await svc.generate({ itemId: karin.id, user: 'Niklas' });
  assert.equal(draft.mode, 'message');
  assert.equal(draft.sender_account_id, 'a1');
  const last = prompts.at(-1);
  assert.match(last.system, /We sell outbound software/);
  assert.match(last.system, /viewed the sender's LinkedIn profile/);
  assert.match(last.prompt, /CEO at Acme \(2021–now\)/);
  assert.match(last.prompt, /We need to scale outbound/);
  assert.match(last.prompt, /Great talking last week/);
  assert.ok(calls.some((c) => c[0] === 'conversation'));
  assert.equal((await svc.get(karin && (await db.get('SELECT list_id FROM today_items WHERE id = $1', [karin.id])).list_id)).items[0].draft.id, draft.id);

  // From Lisa (not connected): a connection request; the profile is cached, so no second fetch.
  const inv = await svc.generate({ itemId: karin.id, senderAccountId: 'a2' });
  assert.equal(inv.mode, 'invite');
  assert.ok(inv.text.length <= 200);
  assert.equal(calls.filter((c) => c[0] === 'profile').length, 1);
  assert.match(prompts.at(-1).system, /do not mention profile views/);
});

test('the message takes the history between sender and recipient into account', async () => {
  const { svc, prompts, db, linkup } = await setup();
  const day = 86400e3;
  let convo = [];
  linkup.getConversationFor = async (acc) => ({ messages: acc === 'a1' ? convo : [] });
  const { items } = await svc.build({ source: 'all' });
  const karin = items.find((i) => i.name === 'Karin Ström');

  // Karin answered last: the reply comes first.
  convo = [
    { text: 'Sounds interesting – what would it cost for 10 reps?', timestamp: Date.now() - 2 * day, sender_info: { is_me: false } },
    { text: 'Hi Karin, saw your post on outbound. Worth a chat?', timestamp: Date.now() - 5 * day, sender_info: { is_me: true } },
  ];
  let d = await svc.generate({ itemId: karin.id, senderAccountId: 'a1' });
  let p = prompts.at(-1);
  assert.match(p.prompt, /History between Niklas and Karin Ström/);
  assert.match(p.prompt, /Karin wrote last \(2 days ago\) and is waiting for an answer/);
  assert.match(p.prompt, /Niklas \(sender\) · .*: Hi Karin, saw your post[\s\S]*Karin · .*what would it cost for 10 reps/);
  assert.match(p.system, /answer what they said before anything else/);
  assert.match(d.history_note, /Based on the conversation with Karin \(2 messages, last from Karin/);

  // Two unanswered messages from us: a follow-up, not a repeat.
  convo = [
    { text: 'Any thoughts?', timestamp: Date.now() - 3 * day, sender_info: { is_me: true } },
    { text: 'Hi Karin, worth a chat?', timestamp: Date.now() - 10 * day, sender_info: { is_me: true } },
  ];
  d = await svc.generate({ itemId: karin.id, senderAccountId: 'a1' });
  p = prompts.at(-1);
  assert.match(p.prompt, /The sender wrote last \(3 days ago\) and Karin has not answered the last 2 messages/);
  assert.match(p.prompt, /follow-up/);

  // No conversation, but a colleague contacted her before.
  convo = [];
  await db.run(`INSERT INTO prospect_messages (person_key, person_name, profile_url, sender_account_id, sender_account_name, mode, text, status, sent_at)
    VALUES ($1, 'Karin Ström', $1, 'a2', 'Lisa', 'invite', 'Hi Karin, would love to connect', 'sent', now() - interval '20 days')`, [URL('karin')]);
  d = await svc.generate({ itemId: karin.id, senderAccountId: 'a1' });
  p = prompts.at(-1);
  assert.match(p.prompt, /no earlier conversation between the sender and Karin/);
  assert.match(p.prompt, /Sent earlier by colleagues:\n- .* from Lisa \(connection request note\): Hi Karin, would love to connect/);
  assert.match(d.history_note, /No earlier conversation between Niklas and Karin · Lisa has also contacted Karin/);

  // Reading the conversation failed: says so instead of pretending there is none.
  linkup.getConversationFor = async () => { throw new Error('down'); };
  d = await svc.generate({ itemId: karin.id, senderAccountId: 'a1' });
  assert.match(d.history_note, /Couldn't read the earlier conversation/);
});

test('connections stored under an old account id still count after the account was reconnected', async () => {
  const { svc, db, prompts } = await setup();
  // Karin's connection was synced under Niklas' old LinkupAPI account id; a1 is the same account reconnected.
  await db.run("UPDATE linkedin_connections SET account_id = 'old-a1' WHERE account_id = 'a1'");
  // And a connection on an account that is gone altogether.
  await db.run("INSERT INTO linkedin_connections (account_id, account_name, profile_url, name, baseline) VALUES ('gone', 'Someone else', $1, 'Karin Ström', true)", [URL('karin')]);
  const { items } = await svc.build({ source: 'all' });
  const karin = items.find((i) => i.name === 'Karin Ström');
  assert.deepEqual(karin.accounts, [{ id: 'a1', name: 'Niklas' }]);
  // Synced under both the old and the new id: still shown once.
  await db.run("INSERT INTO linkedin_connections (account_id, account_name, profile_url, name, baseline) VALUES ('a1', 'Niklas', $1, 'Karin Ström', true)", [URL('karin')]);
  const again = (await svc.get((await db.get('SELECT list_id FROM today_items WHERE id = $1', [karin.id])).list_id)).items.find((i) => i.name === 'Karin Ström');
  assert.deepEqual(again.accounts, [{ id: 'a1', name: 'Niklas' }]);
  const draft = await svc.generate({ itemId: karin.id, senderAccountId: 'a1' });
  assert.equal(draft.mode, 'message');
  assert.ok(prompts.at(-1).system.includes('existing first-degree connection'));
});

test('the match level decides which activity counts', async () => {
  const { db } = await setup();
  let min = 40;
  const svc = createTodayService({ db, linkup: {}, ai: {}, contextText: async () => '', listAccounts: async () => accounts, activityMinScore: async () => min, log: () => {} });
  await db.run("INSERT INTO watched_contacts (profile_url, name, headline) VALUES ($1, 'Pia Lind', 'Designer')", [URL('pia')]);
  const weak = await db.get(`INSERT INTO linkedin_activities (activity_key, type, source, actor_name, actor_profile_url, text, occurred_at)
    VALUES ('p1', 'post', 'watch', 'Pia Lind', $1, 'Lovely weather', now()) RETURNING id`, [URL('pia')]);
  await db.run("INSERT INTO activity_scores (activity_id, score, reason, angle) VALUES ($1, 20, 'Small talk', '')", [weak.id]);
  await db.run("INSERT INTO watched_contacts (profile_url, name, headline) VALUES ($1, 'Sam Ny', 'CFO')", [URL('sam')]);
  await db.run(`INSERT INTO linkedin_activities (activity_key, type, source, actor_name, actor_profile_url, text, occurred_at)
    VALUES ('s1', 'post', 'watch', 'Sam Ny', $1, 'Not judged yet', now())`, [URL('sam')]);
  const names = async () => (await svc.collect('activity')).map((x) => x.name).sort();
  assert.deepEqual(await names(), ['Karin Ström']);
  min = 90; // level 10
  assert.deepEqual(await names(), []);
  min = null; // level 1: all activity counts, also unjudged
  assert.deepEqual(await names(), ['Karin Ström', 'Pia Lind', 'Sam Ny']);
});

test('research: ChatGPT with web search runs in the background; the message can build on it', async () => {
  const { db, prompts } = await setup();
  let polls = 0;
  const started = [];
  const ai = {
    async config() { return { language: 'auto' }; },
    async generateJSON(args) {
      prompts.push(args);
      if (args.name === 'today_picks') return { data: { picks: [{ id: 1, priority: 90, why: 'why', approach: 'ask' }, { id: 2, priority: 50, why: 'w2', approach: '' }] }, provider: 'claude', model: 'm' };
      return { data: { text: 'Hi Karin, saw Acme is hiring sellers – how are you filling their calendars?' }, provider: 'claude', model: 'm' };
    },
    async researchStart(args) { started.push(args); return { status: 'running', responseId: 'resp_1' }; },
    async researchPoll(id) {
      assert.equal(id, 'resp_1');
      if (++polls < 2) return { status: 'running', responseId: id };
      return { status: 'completed', provider: 'chatgpt', model: 'gpt-5', sources: [{ url: 'https://acme.se/jobs', title: 'Jobs' }],
        data: { identity: { confidence: 'high', note: 'ok' }, summary: 'Karin runs Acme.', company: { name: 'Acme', website: 'https://acme.se', what_they_do: 'Software' },
          findings: [{ about: 'company', title: 'Acme hires 5 sellers', detail: 'Five open roles', relevance: 'Needs meetings', date: '2026-11', source_url: 'https://acme.se/jobs' }],
          openers: ['Saw you are hiring sellers'] } };
    },
  };
  const linkup = { accountId: 'a1', async getProfile() { return { first_name: 'Karin', last_name: 'Ström', headline: 'CEO, Acme', experience: [{ title: 'CEO', company: 'Acme' }] }; },
    async getConversation() { return { messages: [] }; }, async checkConnectionFor() { return { status: 'connected' }; } };
  const svc = createTodayService({ db, linkup, ai, contextText: async () => 'We book sales meetings', listAccounts: async () => accounts, log: () => {} });
  const { items } = await svc.build({ source: 'all', user: 'Niklas' });
  const karin = items.find((i) => i.name === 'Karin Ström');

  const r = await svc.research({ itemId: karin.id, user: 'Niklas' });
  assert.equal(r.status, 'running');
  assert.match(started[0].instructions, /We book sales meetings/);
  assert.match(started[0].instructions, /Only professional, public information/);
  assert.match(started[0].input, /Current company: Acme/);
  assert.equal((await svc.research({ itemId: karin.id })).id, r.id, 'no second research while one runs');
  assert.equal((await svc.researchStatus(r.id)).status, 'running');
  const done = await svc.researchStatus(r.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.result.findings[0].title, 'Acme hires 5 sellers');
  assert.deepEqual(done.sources, [{ url: 'https://acme.se/jobs', title: 'Jobs' }]);
  const list = await svc.latest('all');
  assert.equal(list.items.find((i) => i.name === 'Karin Ström').research.status, 'completed');

  await svc.generate({ itemId: karin.id, senderAccountId: 'a1', user: 'Niklas' });
  const msgPrompt = prompts[prompts.length - 1];
  assert.match(msgPrompt.prompt, /Web research .*identity match: high/);
  assert.match(msgPrompt.prompt, /Acme hires 5 sellers/);
  assert.match(msgPrompt.system, /never say or imply that you researched them/);
});

test('people the synced network lacks are checked with LinkedIn and shown as connected', async () => {
  const { db, svc, linkup, calls } = await setup();
  // Mia viewed Lisa's profile; she is a 1st-degree connection of Lisa (a2) but not in the synced network.
  await db.run(`INSERT INTO profile_viewers (account_id, account_name, viewer_url, public_url, name, headline, enriched_at, score, reason, scored_at)
    VALUES ('a2', 'Lisa', 'https://www.linkedin.com/in/ACoAAMia', $1, 'Mia Lund', 'CFO, Beta', now(), 70, 'CFO', now())`, [URL('mia')]);
  // Per: LinkedIn showed his profile as 1st degree to Niklas when it was fetched.
  await db.run(`INSERT INTO profile_viewers (account_id, account_name, viewer_url, public_url, name, headline, enriched_at, score, reason, scored_at, relationship)
    VALUES ('a1', 'Niklas', 'https://www.linkedin.com/in/ACoAAPer', $1, 'Per Ås', 'CEO, Gamma', now(), 70, 'CEO', now(), '1st degree')`, [URL('per')]);
  linkup.checkConnectionFor = async (acc, url) => { calls.push(['check', acc, url]); return { status: acc === 'a2' && url === URL('mia') ? 'connected' : 'not_connected' }; };
  const { items } = await svc.build({ source: 'viewers' });
  const by = Object.fromEntries(items.map((i) => [i.name, i.accounts.map((a) => a.name)]));
  assert.deepEqual(by['Mia Lund'], ['Lisa']);
  assert.deepEqual(by['Per Ås'], ['Niklas'], 'the relationship LinkedIn showed counts');
  const miaChecks = calls.filter((c) => c[0] === 'check' && c[2] === URL('mia'));
  assert.equal(miaChecks[0][1], 'a2', 'the viewed account is asked first');
  assert.ok(await db.get("SELECT 1 FROM linkedin_connections WHERE account_id = 'a2' AND profile_url = $1 AND source = 'check'", [URL('mia')]), 'remembered');

  // Asking again does not call LinkedIn again: positives are stored, negatives cached.
  const before = calls.filter((c) => c[0] === 'check').length;
  await svc.latest('viewers');
  assert.equal(calls.filter((c) => c[0] === 'check').length, before);
});

test('a list can be saved, reopened without a new search, and deleted', async () => {
  const { db, svc } = await setup();
  const built = await svc.build({ source: 'all' });
  const id = built.list.id;
  assert.deepEqual(await svc.savedLists('all'), []);
  const saved = await svc.saveList(id, '  CEOs   in Stockholm ');
  assert.equal(saved.name, 'CEOs in Stockholm');
  assert.ok(saved.saved_at);
  // An old saved list is no longer the "latest" list, but it can still be opened as it was.
  await db.run("UPDATE today_lists SET created_at = now() - interval '5 days' WHERE id = $1", [id]);
  assert.equal(await svc.latest('all'), null);
  const reopened = await svc.get(id);
  assert.deepEqual(reopened.items.map((i) => i.name), built.items.map((i) => i.name));
  const [row] = await svc.savedLists('all');
  assert.equal(row.id, id);
  assert.equal(row.total, built.items.length);
  assert.equal(row.sent, 0);
  assert.deepEqual(await svc.savedLists('viewers'), []);

  // Deleting discards unsent drafts and removes the list and its people.
  const item = reopened.items[0];
  await db.run(`INSERT INTO prospect_messages (today_item_id, person_key, person_name, profile_url, sender_account_id, mode, text, status)
    VALUES ($1, $2, $3, $2, 'a1', 'message', 'Hi', 'draft')`, [item.id, item.key, item.name]);
  await svc.deleteList(id);
  assert.deepEqual(await svc.savedLists('all'), []);
  assert.equal((await db.get('SELECT COUNT(*)::int AS n FROM today_items WHERE list_id = $1', [id])).n, 0);
  assert.equal((await db.get("SELECT status FROM prospect_messages WHERE person_key = $1", [item.key])).status, 'discarded');
  await assert.rejects(svc.get(id), /does not exist/);
});

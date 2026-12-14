// Outreach flows: the user picks several LinkedIn connections, the AI writes a sequence of two messages
// per person (based on the earlier conversation between the sender and the person, and on what the
// company can help them with according to the Context), the user edits or approves, and the app sends
// message 1 and – after a number of days, only if the person has not replied – message 2.

const { httpError } = require('./outreach');
const { languageInstruction, MESSAGE_MAX } = require('./prospects');

const MSG1_MAX = 900;
const MSG2_MAX = 500;
const FLOW_SCHEMA = {
  type: 'object',
  properties: { message1: { type: 'string' }, message2: { type: 'string' } },
  required: ['message1', 'message2'],
  additionalProperties: false,
};
const PAGE = 50;
const MAX_PEOPLE = 200;
const clip = (s, n) => { const x = String(s ?? '').replace(/\s+/g, ' ').trim(); return x.length > n ? `${x.slice(0, n - 1)}…` : x; };
const iso = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);
const days = (v) => Math.max(1, Math.min(30, Math.round(Number(v) || 5)));

function createFlowsService({ db, ai, today, prospects, schedule, contextText, listAccounts, facts = async () => ({}), log = console.log }) {
  async function senderOf(flow) {
    const accounts = await listAccounts();
    const s = accounts.find((a) => a.id === flow.sender_account_id)
      || accounts.find((a) => a.name && String(a.name).toLowerCase() === String(flow.sender_account_name || '').toLowerCase());
    if (!s) throw httpError(400, `The LinkedIn account ${flow.sender_account_name || ''} is no longer connected. Reconnect it under LinkedIn Setup.`);
    return s;
  }
  async function flowRow(id) {
    const f = await db.get('SELECT * FROM flows WHERE id = $1', [id]);
    if (!f) throw httpError(404, 'The flow does not exist.');
    return f;
  }
  async function personRow(flowId, pid) {
    const p = await db.get('SELECT * FROM flow_people WHERE id = $1 AND flow_id = $2', [pid, flowId]);
    if (!p) throw httpError(404, 'The person is not in this flow.');
    return p;
  }

  // ---------- Flows ----------
  async function list() {
    return db.all(`SELECT f.*, COUNT(p.id)::int AS people,
        COUNT(p.id) FILTER (WHERE p.status = 'new')::int AS new,
        COUNT(p.id) FILTER (WHERE p.status = 'drafted')::int AS drafted,
        COUNT(p.id) FILTER (WHERE p.status IN ('approved', 'waiting', 'followup', 'done', 'replied'))::int AS approved,
        COUNT(p.id) FILTER (WHERE p.status = 'replied')::int AS replied
      FROM flows f LEFT JOIN flow_people p ON p.flow_id = f.id GROUP BY f.id ORDER BY f.id DESC`);
  }
  async function create({ name, senderAccountId, followupDays, goal, user }) {
    const accounts = await listAccounts();
    const s = accounts.find((a) => a.id === senderAccountId) || (!senderAccountId && accounts[0]);
    if (!s) throw httpError(400, accounts.length ? 'Choose a LinkedIn account to send from.' : 'Connect a LinkedIn account first (LinkedIn Setup).');
    const n = String(name || '').trim().slice(0, 120) || `Flow ${new Date().toISOString().slice(0, 10)}`;
    return db.get(`INSERT INTO flows (name, sender_account_id, sender_account_name, followup_days, goal, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [n, s.id, s.name || s.id, days(followupDays), String(goal || '').trim().slice(0, 1500), user || '']);
  }
  async function update(id, { name, followupDays, goal }) {
    const f = await flowRow(id);
    await db.run('UPDATE flows SET name = $2, followup_days = $3, goal = $4 WHERE id = $1', [id,
      name !== undefined ? (String(name).trim().slice(0, 120) || f.name) : f.name,
      followupDays !== undefined ? days(followupDays) : f.followup_days,
      goal !== undefined ? String(goal || '').trim().slice(0, 1500) : f.goal]);
    return get(id);
  }
  async function remove(id) {
    await flowRow(id);
    // Messages waiting in the queue are taken back; what is already sent stays sent.
    await db.run(`UPDATE prospect_messages SET status = 'discarded' WHERE status = 'scheduled' AND id IN
      (SELECT msg1_id FROM flow_people WHERE flow_id = $1 UNION SELECT msg2_id FROM flow_people WHERE flow_id = $1)`, [id]);
    await db.run('DELETE FROM flows WHERE id = $1', [id]);
  }

  const PERSON_SQL = `SELECT p.*, m1.status AS m1_status, m1.sent_at AS m1_sent_at, m1.scheduled_for AS m1_scheduled_for, m1.error AS m1_error,
        m2.status AS m2_status, m2.sent_at AS m2_sent_at, m2.error AS m2_error
      FROM flow_people p LEFT JOIN prospect_messages m1 ON m1.id = p.msg1_id LEFT JOIN prospect_messages m2 ON m2.id = p.msg2_id`;
  async function get(id) {
    const flow = await flowRow(id);
    const rows = await db.all(`${PERSON_SQL} WHERE p.flow_id = $1 ORDER BY p.id`, [id]);
    const people = rows.map(publicPerson);
    const f = await facts(people);
    for (const p of people) p.contact = f[p.key] || null;
    return { flow, people };
  }
  /** For the lists (Work on today etc.): each person's latest flow, so the card can show it. */
  async function forKeys(keys) {
    const list = [...new Set((keys || []).filter(Boolean))];
    if (!list.length) return {};
    const rows = await db.all(`SELECT DISTINCT ON (p.person_key) x.*, f.name AS flow_name, f.followup_days FROM (${PERSON_SQL} WHERE p.person_key = ANY($1::text[])) x
      JOIN flow_people p ON p.id = x.id JOIN flows f ON f.id = x.flow_id ORDER BY p.person_key, x.id DESC`, [list]);
    return Object.fromEntries(rows.map((r) => [r.person_key, { ...publicPerson(r), flow_id: r.flow_id, flow_name: r.flow_name, followup_days: r.followup_days }]));
  }
  /** Who a person is connected to among the given flows' senders (only connected people can get flow messages). */
  async function isConnected(flow, key) {
    return !!(await db.get(`SELECT 1 FROM linkedin_connections WHERE profile_url = $1 AND (account_id = $2 OR lower(account_name) = lower($3)) LIMIT 1`,
      [key, flow.sender_account_id, flow.sender_account_name || '']));
  }
  /** Adds one person from a list (Work on today, Engaged now …) to a flow and writes the suggestion. */
  async function addFromList(id, { key, name, headline, picture, profileUrl }) {
    const flow = await flowRow(id);
    if (!key) throw httpError(400, 'The person has no LinkedIn profile.');
    if (!(await isConnected(flow, key))) throw httpError(400, `${name || 'This person'} is not connected to ${flow.sender_account_name}. Outreach flows can only be started for people the sender is already connected to.`);
    const active = await db.get(`SELECT p.id, f.name FROM flow_people p JOIN flows f ON f.id = p.flow_id
      WHERE p.person_key = $1 AND p.flow_id <> $2 AND p.status NOT IN ('done', 'replied')`, [key, id]);
    if (active) throw httpError(409, `${name || 'This person'} is already in the flow “${active.name}”.`);
    await db.run(`INSERT INTO flow_people (flow_id, person_key, name, headline, picture, profile_url) VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT (flow_id, person_key) DO NOTHING`, [id, key, clip(name, 200), clip(headline, 300), picture || '', profileUrl || key]);
    const p = await db.get('SELECT * FROM flow_people WHERE flow_id = $1 AND person_key = $2', [id, key]);
    if (['new', 'failed'].includes(p.status) || (p.status === 'drafted' && !p.message1)) return generate(id, p.id);
    return (await get(id)).people.find((x) => x.id === p.id);
  }
  function publicPerson(r) {
    return ({
      id: r.id, key: r.person_key, name: r.name, headline: r.headline, picture: r.picture, profile_url: r.profile_url,
      status: r.status, message1: r.message1, message2: r.message2, history_note: r.history_note, provider: r.provider, error: r.error || r.m1_error || r.m2_error || null,
      msg1: r.msg1_id ? { status: r.m1_status, sent_at: r.m1_sent_at, scheduled_for: r.m1_scheduled_for } : null,
      msg2: r.msg2_id ? { status: r.m2_status, sent_at: r.m2_sent_at } : null,
      step2_due_at: r.step2_due_at, approved_at: r.approved_at,
    });
  }

  // ---------- Picking people ----------
  /** The sender's LinkedIn connections, searchable, with whether there is a conversation in the inbox. */
  async function candidates(id, { q = '', offset = 0, talked = false } = {}) {
    const flow = await flowRow(id);
    const term = `%${String(q || '').trim().toLowerCase()}%`;
    const where = `(c.account_id = $1 OR lower(c.account_name) = lower($2)) AND (lower(c.name) LIKE $3 OR lower(c.job_title) LIKE $3)
      ${talked ? 'AND t.last_at IS NOT NULL' : ''}`;
    const base = `FROM (SELECT DISTINCT ON (profile_url) * FROM linkedin_connections c0 WHERE c0.account_id = $1 OR lower(c0.account_name) = lower($2) ORDER BY profile_url, detected_at DESC) c
      LEFT JOIN LATERAL (SELECT MAX(last_at) AS last_at FROM inbox_threads it WHERE (it.account_id = $1 OR lower(it.account_name) = lower($2))
        AND (it.profile_url = c.profile_url OR (c.name <> '' AND lower(it.name) = lower(c.name)))) t ON true
      WHERE ${where}`;
    const total = (await db.get(`SELECT COUNT(*)::int AS n ${base}`, [flow.sender_account_id, flow.sender_account_name || '', term])).n;
    const rows = await db.all(`SELECT c.profile_url, c.name, c.job_title, c.profile_picture, t.last_at,
        (SELECT f.name FROM flow_people fp JOIN flows f ON f.id = fp.flow_id WHERE fp.person_key = c.profile_url AND fp.status NOT IN ('done', 'replied') LIMIT 1) AS in_flow,
        (SELECT MAX(sent_at) FROM prospect_messages pm WHERE pm.person_key = c.profile_url AND pm.status = 'sent') AS last_sent
      ${base} ORDER BY t.last_at DESC NULLS LAST, c.name LIMIT ${PAGE} OFFSET $4`, [flow.sender_account_id, flow.sender_account_name || '', term, Math.max(0, Number(offset) || 0)]);
    const inThis = new Set((await db.all('SELECT person_key FROM flow_people WHERE flow_id = $1', [id])).map((r) => r.person_key));
    const people = rows.map((r) => ({ key: r.profile_url, name: r.name, headline: r.job_title, picture: r.profile_picture, conversation_at: r.last_at,
      last_sent: r.last_sent, in_flow: r.in_flow, in_this: inThis.has(r.profile_url) }));
    const f = await facts(people);
    for (const p of people) p.contact = f[p.key] || null;
    return { total, offset: Number(offset) || 0, page: PAGE, people };
  }
  async function addPeople(id, keys) {
    const flow = await flowRow(id);
    const list = [...new Set((Array.isArray(keys) ? keys : []).map(String).filter(Boolean))];
    if (!list.length) throw httpError(400, 'Choose at least one person.');
    const have = (await db.get('SELECT COUNT(*)::int AS n FROM flow_people WHERE flow_id = $1', [id])).n;
    if (have + list.length > MAX_PEOPLE) throw httpError(400, `A flow can have at most ${MAX_PEOPLE} people.`);
    const rows = await db.all(`SELECT DISTINCT ON (profile_url) profile_url, name, job_title, profile_picture FROM linkedin_connections
      WHERE profile_url = ANY($1::text[]) AND (account_id = $2 OR lower(account_name) = lower($3)) ORDER BY profile_url, detected_at DESC`,
    [list, flow.sender_account_id, flow.sender_account_name || '']);
    let added = 0;
    for (const r of rows) {
      added += await db.run(`INSERT INTO flow_people (flow_id, person_key, name, headline, picture, profile_url) VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (flow_id, person_key) DO NOTHING`, [id, r.profile_url, r.name || '', r.job_title || '', r.profile_picture || '', r.profile_url]);
    }
    return { added, skipped: list.length - added };
  }
  async function removePerson(id, pid) {
    const p = await personRow(id, pid);
    if (p.msg1_id) {
      const m = await db.get('SELECT status FROM prospect_messages WHERE id = $1', [p.msg1_id]);
      if (m && ['sent', 'sending'].includes(m.status)) {
        // Message 1 is out: only stop the follow-up.
        if (p.msg2_id) await db.run("UPDATE prospect_messages SET status = 'discarded' WHERE id = $1 AND status = 'scheduled'", [p.msg2_id]);
        await db.run("UPDATE flow_people SET status = 'done', error = NULL WHERE id = $1", [pid]);
        return { stopped: true };
      }
      await db.run("UPDATE prospect_messages SET status = 'discarded' WHERE id = $1 AND status IN ('scheduled', 'draft')", [p.msg1_id]);
    }
    await db.run('DELETE FROM flow_people WHERE id = $1', [pid]);
    return { removed: true };
  }

  // ---------- Writing the two messages ----------
  async function generate(id, pid) {
    const flow = await flowRow(id);
    const p = await personRow(id, pid);
    if (!['new', 'drafted', 'failed'].includes(p.status)) throw httpError(409, 'The messages to this person are already approved.');
    const sender = await senderOf(flow);
    const it = { key: p.person_key, name: p.name, profile_url: p.profile_url, headline: p.headline };
    const profile = await today.profileFor(sender.id, p.profile_url);
    const hist = await today.historyBetween(sender, it);
    const cfg = await ai.config();
    const context = await contextText();
    const first = String(p.name || '').split(' ')[0] || 'them';
    const system = [
      `You write a short sequence of two LinkedIn messages from ${sender.name} to ${p.name}, an existing first-degree connection. Use the context documents for what the sender's company does, who it helps and its tone of voice.`,
      'Message 1:',
      '- Start from the earlier conversation between the sender and the recipient (given below). Refer back naturally to what you last talked about or where you left off, match its tone and level of familiarity, and never introduce the sender or the company again as if they had not met. If the recipient wrote last, answer what they said first. If they said no or asked not to be contacted, respect it and write only a short, gracious note.',
      '- If there is no earlier conversation, write a natural first message to a connection – do not pretend you have talked before.',
      '- Then say concretely what the sender\'s company can help the recipient with, based on the context and the recipient\'s role and company. One specific benefit, not a list of features.',
      `- End with one low-friction question. 3–6 short sentences, at most ${MSG1_MAX} characters.`,
      `Message 2 is sent ${flow.followup_days} days later, only if the recipient has not replied:`,
      `- 2–3 short sentences, at most ${MSG2_MAX} characters. Do not repeat message 1. Add one new reason to talk (an example, a result, a concrete idea for their situation) and make it very easy to answer. No "just following up", no "bumping this", no guilt about the missing reply.`,
      'Both: sound like a real person, plain words, no hype, no buzzwords, no flattery, no emojis, no placeholders like [Name], no links unless the instructions ask for one. Use the recipient\'s first name. Do not invent facts that are not in the inputs. Do not sign with a name. Never say that you track or monitor them.',
      flow.goal ? `\nThe sender's instructions for this flow (follow them):\n${flow.goal}` : null,
      languageInstruction(cfg.language),
      '', '<context>', context || '(No context documents added yet.)', '</context>',
    ].filter((x) => x != null).join('\n');
    const pr = profile.data;
    const prompt = [
      `Sender: ${sender.name}`,
      `Recipient: ${p.name}${p.headline ? ` – ${p.headline}` : ''}`,
      pr?.location ? `Location: ${pr.location}` : null,
      pr?.industry ? `Industry: ${pr.industry}` : null,
      pr?.experience?.length ? `Experience:\n${pr.experience.map((e) => `- ${e.title || '?'} at ${e.company || '?'} (${e.start || '?'}–${e.end || 'now'})${e.description ? `: ${e.description}` : ''}`).join('\n')}` : null,
      pr?.summary ? `About: ${pr.summary}` : null,
      '',
      `History between ${sender.name} and ${p.name}:`,
      hist.situation || null,
      hist.lines.length ? `LinkedIn conversation (oldest first):\n${hist.lines.join('\n')}` : 'No LinkedIn messages between them were found.',
      !hist.lines.length && hist.fromSender.length ? `Sent earlier from ${sender.name}:\n${hist.fromSender.map((h) => `- ${iso(h.sent_at)}: ${clip(h.text, 400)}`).join('\n')}` : null,
      hist.fromColleagues.length ? `Sent earlier by colleagues:\n${hist.fromColleagues.map((h) => `- ${iso(h.sent_at)} from ${h.sender_account_name || '?'}: ${clip(h.text, 300)}`).join('\n')}` : null,
    ].filter((x) => x != null).join('\n');
    const lastTheirs = [...hist.messages].reverse().find((m) => !m.fromUs);
    let r;
    try {
      r = await ai.generateJSON({
        system, prompt, schema: FLOW_SCHEMA, name: 'linkedin_flow',
        mockResult: () => ({
          message1: hist.messages.length
            ? `Hi ${first}, good to pick up where we left off${lastTheirs ? ` – you mentioned “${clip(lastTheirs.text, 60)}”` : ''}. We help teams like yours book more meetings from LinkedIn without more manual work. Would it be worth a short chat about how that could look for you?`
            : `Hi ${first}, we're connected here but haven't talked yet. We help teams like yours book more meetings from LinkedIn without more manual work. Is that something you're looking at right now?`,
          message2: `Hi ${first}, one concrete idea: most teams we work with start with their warmest connections and get the first meetings within two weeks. Happy to show you how – would next week work?`,
        }),
      });
    } catch (err) {
      await db.run("UPDATE flow_people SET status = 'failed', error = $2 WHERE id = $1", [pid, String(err.message || err).slice(0, 500)]);
      throw err;
    }
    const m1 = String(r.data.message1 || '').trim().slice(0, MESSAGE_MAX);
    const m2 = String(r.data.message2 || '').trim().slice(0, MESSAGE_MAX);
    await db.run(`UPDATE flow_people SET message1 = $2, message2 = $3, history_note = $4, provider = $5, status = 'drafted', error = NULL, drafted_at = now() WHERE id = $1`,
      [pid, m1, m2, hist.note || null, r.provider || null]);
    return (await get(id)).people.find((x) => x.id === pid);
  }

  function checkTexts(message1, message2) {
    const m1 = String(message1 ?? '').trim();
    const m2 = String(message2 ?? '').trim();
    if (!m1) throw httpError(400, 'Message 1 is empty.');
    if (m1.length > MESSAGE_MAX || m2.length > MESSAGE_MAX) throw httpError(400, `A message can be at most ${MESSAGE_MAX} characters.`);
    return { m1, m2 };
  }
  async function savePerson(id, pid, { message1, message2 }) {
    const p = await personRow(id, pid);
    if (!['new', 'drafted', 'failed'].includes(p.status)) throw httpError(409, 'The messages to this person are already approved.');
    const { m1, m2 } = checkTexts(message1, message2);
    await db.run("UPDATE flow_people SET message1 = $2, message2 = $3, status = 'drafted' WHERE id = $1", [pid, m1, m2]);
    return (await get(id)).people.find((x) => x.id === pid);
  }

  /** Approves the two messages: message 1 goes into the sending queue (sent while the sending schedule is open). */
  async function approve(id, pid, { message1, message2, user, now = new Date() } = {}) {
    const flow = await flowRow(id);
    const p = await personRow(id, pid);
    if (!['drafted', 'failed'].includes(p.status)) throw httpError(409, p.status === 'new' ? 'Write the messages first.' : 'Already approved.');
    const { m1, m2 } = checkTexts(message1 ?? p.message1, message2 ?? p.message2);
    const sender = await senderOf(flow);
    let when = now;
    if (schedule) {
      const st = await schedule.status(now);
      if (!st.open && st.next) when = new Date(st.next);
    }
    if (p.msg1_id) await db.run("UPDATE prospect_messages SET status = 'discarded' WHERE id = $1 AND status IN ('draft', 'scheduled')", [p.msg1_id]);
    const m = await db.get(`INSERT INTO prospect_messages (lookup_id, person_key, person_name, profile_url, sender_account_id, sender_account_name, mode, text, status, scheduled_for, provider, created_by, sent_by, history_note)
      VALUES (NULL, $1, $2, $3, $4, $5, 'message', $6, 'scheduled', $7, $8, $9, $9, $10) RETURNING id`,
    [p.person_key, p.name, p.profile_url, sender.id, sender.name, m1, when, p.provider, user || '', `Outreach flow “${flow.name}” · message 1 of 2`]);
    await db.run(`UPDATE flow_people SET message1 = $2, message2 = $3, msg1_id = $4, status = 'approved', approved_at = now(), approved_by = $5, error = NULL WHERE id = $1`,
      [pid, m1, m2, m.id, user || '']);
    return (await get(id)).people.find((x) => x.id === pid);
  }

  // ---------- Replies stop everything that is still waiting ----------
  /** A reply the inbox has already picked up (no LinkedIn call): the person wrote to the account after `since`. */
  async function inboxReply({ accountId, accountName, profileUrl, name, since }) {
    const r = await db.get(`SELECT MAX(last_inbound_at) AS at FROM inbox_threads
      WHERE (account_id = $1 OR lower(account_name) = lower($2)) AND last_inbound_at > $5
        AND (profile_url = $3 OR ($4 <> '' AND lower(name) = lower($4)))`, [accountId, accountName || '', profileUrl || '', String(name || ''), since]);
    return r?.at || null;
  }
  /**
   * Called right before a queued message is sent: has the recipient replied since it was queued (for message 2:
   * since message 1 was sent)? Checks the inbox first, then reads the LinkedIn conversation.
   */
  async function replyCheck(m) {
    const fp = await db.get(`SELECT p.*, m1.sent_at AS m1_sent_at FROM flow_people p LEFT JOIN prospect_messages m1 ON m1.id = p.msg1_id
      WHERE p.msg1_id = $1 OR p.msg2_id = $1 LIMIT 1`, [m.id]);
    const since = new Date(fp && fp.msg2_id === m.id && fp.m1_sent_at ? fp.m1_sent_at : m.created_at);
    const markReplied = async () => { if (fp) await db.run("UPDATE flow_people SET status = 'replied' WHERE id = $1", [fp.id]); };
    const fromInbox = await inboxReply({ accountId: m.sender_account_id, accountName: m.sender_account_name, profileUrl: m.profile_url, name: m.person_name, since });
    if (fromInbox) { await markReplied(); return { ok: true, replied: true, at: fromInbox }; }
    const convo = await today.conversationWith(m.sender_account_id, m.profile_url);
    if (!convo.ok) return { ok: false, replied: false };
    const reply = convo.messages.find((x) => !x.fromUs && x.at && x.at > since);
    if (reply) { await markReplied(); return { ok: true, replied: true, at: reply.at }; }
    return { ok: true, replied: false };
  }

  // ---------- Moving people through the flow (runs with the send cron) ----------
  async function tick({ now = new Date(), limit = 20 } = {}) {
    const out = { waiting: 0, replied: 0, followups: 0, done: 0, failed: 0 };
    // A queued message that was stopped because the person replied → the person has replied.
    out.replied += await db.run(`UPDATE flow_people SET status = 'replied' WHERE status IN ('approved', 'followup')
      AND (msg1_id IN (SELECT id FROM prospect_messages WHERE status = 'stopped') OR msg2_id IN (SELECT id FROM prospect_messages WHERE status = 'stopped'))`);
    // Message 1 sent → wait for the follow-up date. Message 1 failed → show the error, the user can approve again.
    const sent1 = await db.all(`SELECT p.id, p.flow_id, m.status, m.sent_at, m.error, f.followup_days FROM flow_people p
      JOIN prospect_messages m ON m.id = p.msg1_id JOIN flows f ON f.id = p.flow_id
      WHERE p.status = 'approved' AND (m.status = 'sent' OR m.status IN ('draft', 'discarded'))`);
    for (const r of sent1) {
      if (r.status === 'sent') {
        await db.run(`UPDATE flow_people SET status = 'waiting', step2_due_at = $2 WHERE id = $1`, [r.id, new Date(new Date(r.sent_at).getTime() + r.followup_days * 86400e3)]);
        out.waiting++;
      } else {
        await db.run("UPDATE flow_people SET status = 'failed', error = $2 WHERE id = $1", [r.id, r.error || 'Message 1 was not sent.']);
        out.failed++;
      }
    }
    // A reply the inbox has picked up stops the flow at once (also before the follow-up date).
    const waiting = await db.all(`SELECT p.id, p.name, p.profile_url, m.sent_at, m.sender_account_id, m.sender_account_name FROM flow_people p
      JOIN prospect_messages m ON m.id = p.msg1_id WHERE p.status = 'waiting'`);
    for (const w of waiting) {
      if (await inboxReply({ accountId: w.sender_account_id, accountName: w.sender_account_name, profileUrl: w.profile_url, name: w.name, since: w.sent_at })) {
        await db.run("UPDATE flow_people SET status = 'replied' WHERE id = $1 AND status = 'waiting'", [w.id]);
        out.replied++;
      }
    }
    // Follow-up date reached: stop if they replied, otherwise queue message 2.
    const due = await db.all(`SELECT p.*, m.sent_at AS m1_sent_at, f.sender_account_id, f.sender_account_name, f.name AS flow_name FROM flow_people p
      JOIN prospect_messages m ON m.id = p.msg1_id JOIN flows f ON f.id = p.flow_id
      WHERE p.status = 'waiting' AND p.step2_due_at <= $1 ORDER BY p.step2_due_at LIMIT $2`, [now, limit]);
    for (const p of due) {
      let sender;
      try { sender = await senderOf({ sender_account_id: p.sender_account_id, sender_account_name: p.sender_account_name }); } catch (err) {
        await db.run("UPDATE flow_people SET error = $2 WHERE id = $1", [p.id, err.message]);
        continue;
      }
      const convo = await today.conversationWith(sender.id, p.profile_url);
      if (!convo.ok) continue; // try again on the next run rather than risk a follow-up after a reply
      const replied = convo.messages.some((m) => !m.fromUs && m.at && m.at > new Date(p.m1_sent_at));
      if (replied) {
        await db.run("UPDATE flow_people SET status = 'replied' WHERE id = $1", [p.id]);
        out.replied++;
        continue;
      }
      if (!String(p.message2 || '').trim()) {
        await db.run("UPDATE flow_people SET status = 'done' WHERE id = $1", [p.id]);
        out.done++;
        continue;
      }
      const m = await db.get(`INSERT INTO prospect_messages (lookup_id, person_key, person_name, profile_url, sender_account_id, sender_account_name, mode, text, status, scheduled_for, created_by, sent_by, history_note)
        VALUES (NULL, $1, $2, $3, $4, $5, 'message', $6, 'scheduled', $7, $8, $8, $9) RETURNING id`,
      [p.person_key, p.name, p.profile_url, sender.id, sender.name, p.message2, now, p.approved_by || '', `Outreach flow “${p.flow_name}” · message 2 of 2`]);
      await db.run("UPDATE flow_people SET status = 'followup', msg2_id = $2 WHERE id = $1", [p.id, m.id]);
      out.followups++;
    }
    // Message 2 sent → done.
    out.done += await db.run(`UPDATE flow_people SET status = 'done' WHERE status = 'followup' AND msg2_id IN (SELECT id FROM prospect_messages WHERE status = 'sent')`);
    return out;
  }

  /** Sends what is queued right away (while the sending schedule is open) and moves people along. */
  async function sendNow() {
    const sent = await prospects.sendScheduled({ limit: 15, timeBudgetMs: 35000 });
    const moved = await tick();
    return { sent, moved };
  }

  return { list, create, update, remove, get, candidates, addPeople, removePerson, generate, savePerson, approve, tick, sendNow, replyCheck, forKeys, addFromList };
}

module.exports = { createFlowsService };

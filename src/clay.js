// Clay (clay.com) per customer: an API key stored encrypted in the settings table, used to
//  1) enrich a contact by running a Clay function the customer picks (work email, phone, company data …),
//  2) send a contact to another Clay function or workflow the customer picks,
//  3) search Clay's people database for "Find new people" (the AI writes the Clay query).
// Clay Public API: https://api.clay.com/public/v0, key in the "clay-api-key" header.
// Reference: https://developers.clay.com/llms.txt (OpenAPI at developers.clay.com/openapi.json).
const crypto = require('node:crypto');
const { createSecretBox } = require('./ai');

const SETTING_KEY = 'clay_connection';
const ENRICH_PREFIX = 'clay_enrich:'; // settings key per person: the latest enrichment result
const BASE = 'https://api.clay.com/public/v0';
const TIMEOUT_MS = 15000;
const ENRICH_WAIT_MS = 35000; // how long one request waits for an enrichment before the browser takes over polling
const SEARCH_LIMIT = 50;

const httpError = (status, message) => Object.assign(new Error(message), { status });
const clean = (s, max = 600) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, max);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeHttp(key, fetchImpl) {
  return async function http(method, path, body) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    let res;
    try {
      res = await fetchImpl(`${BASE}${path}`, {
        method, signal: ctl.signal,
        headers: { 'clay-api-key': key, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (err) {
      throw Object.assign(httpError(502, err.name === 'AbortError' ? 'Clay took too long to answer – try again.' : `Could not reach Clay: ${err.message}`), { upstream: 0 });
    } finally { clearTimeout(timer); }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!res.ok) {
      const msg = clean((data && (data.message || data.error)) || text.slice(0, 200) || res.statusText, 300);
      // Never pass Clay's 401 on: to the app a 401 means "you are logged out of playdesc".
      const fail = (status, message) => Object.assign(httpError(status, message), { upstream: res.status });
      if (res.status === 401) throw fail(400, 'Clay rejected the API key – check it in Settings → Clay.');
      if (res.status === 403) throw fail(400, `Clay said the key lacks access: ${msg}`);
      if (res.status === 429) throw fail(429, 'Clay says there are too many requests right now – try again in a minute.');
      throw fail(res.status >= 500 ? 502 : 400, `Clay: ${msg}`);
    }
    return { status: res.status, data };
  };
}

// ---------------------------------------------------------------- Inputs: contact fields → a Clay function's inputs

/** The input names (and which are required) of a routine's input_schema – a JSON schema or a plain name → schema map. */
function inputList(schema) {
  if (!schema || typeof schema !== 'object') return [];
  const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : schema;
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  return Object.entries(props).filter(([, v]) => v && typeof v === 'object').map(([name, v]) => ({
    name, required: required.has(name) || v.required === true || v.optional === false,
    label: clean(v.title || v.label || v.description || '', 120),
  })).slice(0, 40);
}
const FIELD_LABEL = { profileUrl: 'LinkedIn URL', name: 'Full name', first: 'First name', last: 'Last name', company: 'Company name', domain: 'Company domain', title: 'Job title', email: 'Email', headline: 'LinkedIn headline' };
/** Which contact field goes into an input, by the input's name (and label). */
function fieldFor(input) {
  const n = `${input.name} ${input.label}`.toLowerCase().replace(/[\s-]+/g, '_');
  const name = input.name.toLowerCase().replace(/[\s-]+/g, '_');
  if (/compan|organi[sz]ation|account/.test(name) && /linkedin|social|profile|_url$/.test(name)) return null; // the company's LinkedIn page – we only have the person's
  if (/linkedin|li_url|profile_url/.test(n)) return 'profileUrl';
  if (/e_?mail/.test(name)) return 'email';
  if (/first_?name|given_?name/.test(name)) return 'first';
  if (/last_?name|surname|family_?name/.test(name)) return 'last';
  if (/domain|website|company_url|url/.test(name)) return 'domain';
  if (/company|organi[sz]ation|employer|account/.test(name)) return 'company';
  if (/headline/.test(name)) return 'headline';
  if (/title|role|position/.test(name)) return 'title';
  if (/(^|_)(full_?)?name$|person|contact|^name/.test(name)) return 'name';
  return null;
}
function mapInputs(schema) {
  return inputList(schema).map((i) => ({ ...i, field: fieldFor(i) }));
}
function buildInputs(map, p) {
  const parts = clean(p.name, 200).split(' ').filter(Boolean);
  const v = { ...p, first: parts[0] || '', last: parts.length > 1 ? parts.slice(1).join(' ') : '' };
  const inputs = {};
  const missing = [];
  for (const m of map) {
    const val = m.field ? clean(v[m.field], 400) : '';
    if (val) inputs[m.name] = val;
    else if (m.required) missing.push(FIELD_LABEL[m.field] || m.label || m.name);
  }
  return { inputs, missing };
}

// ---------------------------------------------------------------- Results: whatever a function returns, made readable

const looksEmail = (s) => /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(String(s || '').trim());
const looksPhone = (s) => /^\+?[\d\s().-]{7,20}$/.test(String(s || '').trim()) && /\d{6}/.test(String(s).replace(/\D/g, ''));
const pretty = (k) => String(k).replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()).replace(/\bUrl\b/g, 'URL').replace(/\bId\b/g, 'ID');
/** Flattens a result object into label/value rows (nested objects one level, lists joined). */
function readableResult(result) {
  const rows = [];
  const add = (label, value) => {
    if (value == null || value === '' || rows.length >= 40) return;
    if (Array.isArray(value)) {
      const flat = value.map((x) => (x && typeof x === 'object' ? Object.values(x).filter((y) => y != null && typeof y !== 'object').join(' · ') : x)).filter((x) => x !== '' && x != null);
      if (flat.length) rows.push({ label, value: clean(flat.slice(0, 8).join(', '), 600) });
      return;
    }
    if (typeof value === 'object') { for (const [k, v] of Object.entries(value)) if (v == null || typeof v !== 'object' || Array.isArray(v)) add(`${label} · ${pretty(k)}`, v); return; }
    rows.push({ label, value: clean(value, 600) });
  };
  for (const [k, v] of Object.entries(result || {})) add(pretty(k), v);
  return rows;
}
/** Email, phone and domain found anywhere in a result (keys that say so come first). */
function keyFacts(result) {
  const found = { email: '', phone: '', domain: '' };
  const walk = (obj, depth = 0) => {
    if (!obj || typeof obj !== 'object' || depth > 3) return;
    for (const [k, v] of Object.entries(obj)) {
      if (v && typeof v === 'object') { walk(v, depth + 1); continue; }
      const key = k.toLowerCase();
      if (!found.email && /mail/.test(key) && looksEmail(v)) found.email = String(v).trim().toLowerCase();
      if (!found.phone && /phone|mobile|tel/.test(key) && looksPhone(v)) found.phone = String(v).trim();
      if (!found.domain && /domain|website/.test(key) && /^[a-z0-9.-]+\.[a-z]{2,}(\/.*)?$/i.test(String(v).replace(/^https?:\/\/(www\.)?/i, ''))) {
        found.domain = String(v).toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');
      }
    }
  };
  walk(result);
  if (!found.email) for (const v of Object.values(result || {})) if (looksEmail(v)) { found.email = String(v).trim().toLowerCase(); break; }
  return found;
}

// ---------------------------------------------------------------- Test mode

/** A fake Clay: a workspace with an email finder, a "send to Clay" function and a people search. */
function mockFetch() {
  const runs = new Map();
  const searches = new Map();
  let n = 0;
  const json = (data, status = 200) => ({ ok: status < 400, status, statusText: '', text: async () => JSON.stringify(data) });
  return async (url, opts = {}) => {
    const u = new URL(url);
    const p = u.pathname.replace('/public/v0', '');
    const key = (opts.headers || {})['clay-api-key'] || '';
    if (/bad|wrong/i.test(key)) return json({ message: 'Authentication failed' }, 401);
    const body = opts.body ? JSON.parse(opts.body) : null;
    if (p === '/me') return json({ user: { id: 'u1', name: 'Test User', email: null, role: 'workspace-admin' }, workspace: /other/i.test(key) ? { id: 'w2', name: 'Other Clay workspace' } : { id: 'w1', name: 'Test Clay workspace' } });
    if (p === '/credits/balance') return json({ balance: 1234.5 });
    if (p === '/routines') return json({ data: [
      { id: 'function:t_email', type: 'function', name: 'Find work email', description: 'Work email from name and company domain', source: 'managed', is_runnable: true,
        input_schema: { type: 'object', properties: { full_name: { type: 'string' }, company_domain: { type: 'string' }, linkedin_url: { type: 'string' } }, required: ['full_name'] } },
      { id: 'function:t_push', type: 'function', name: 'Add to outbound table', description: 'Adds the lead to our outbound table', source: 'custom', is_runnable: true,
        input_schema: { type: 'object', properties: { linkedin_profile: { type: 'string' }, name: { type: 'string' }, company_name: { type: 'string' } }, required: ['linkedin_profile'] } },
      { id: 'workflow:wf_old', type: 'workflow', name: 'Old workflow', description: null, source: 'custom', is_runnable: false, input_schema: {} },
    ] });
    const run = p.match(/^\/routines\/([^/]+)\/run$/);
    if (run && opts.method === 'POST') {
      if (/missing/.test(run[1])) return json({ message: 'Routine not found' }, 404);
      const id = `run_${++n}`;
      const item = body.items[0];
      const name = String(item.inputs.full_name || item.inputs.name || '');
      const result = decodeURIComponent(run[1]) === 'function:t_email'
        ? (/nobody/i.test(name) ? null : { work_email: `${name.split(' ')[0].toLowerCase()}@${item.inputs.company_domain || 'greenline.example'}`, email_status: 'valid', mobile_phone: '+46 70 123 45 67', company: { name: 'Greenline', domain: 'greenline.example', employee_count: 42 } })
        : { added: true };
      runs.set(id, { item, result, polls: 0 });
      return json({ routine_run_id: id, status: 'in_progress' }, 202);
    }
    const res = p.match(/^\/routines\/run\/([^/]+)\/results$/);
    if (res) {
      const r = runs.get(res[1]);
      if (!r) return json({ message: 'Not found' }, 404);
      if (r.polls++ < 1) return json({ routine_run_id: res[1], status: 'in_progress', total: 1, finished: 0 }, 202);
      return json({ routine_run_id: res[1], status: 'complete', total: 1, finished: 1,
        data: [r.result ? { id: r.item.id, status: 'complete', result: r.result } : { id: r.item.id, status: 'failed', error: { message: 'No email found' } }] });
    }
    if (p === '/search/query-mode/reference') return json({ reference: '# Clay search queries\nselect from people where experiences.any(is_current = true and job_title is_similar_to ("CEO") and company.country = "Sweden")' });
    if (p === '/search/query-mode' && opts.method === 'POST') {
      if (!/^select from people/i.test(body.query)) return json({ message: 'Invalid query: expected "select from people"' }, 422);
      const id = `s_${++n}`;
      searches.set(id, body.query);
      return json({ search_id: id, source_type: 'people' });
    }
    const srun = p.match(/^\/search\/query-mode\/([^/]+)\/run$/);
    if (srun) {
      const exp = (company, title) => [{ company, company_domain: `${company.toLowerCase()}.example`, title, location: 'Stockholm, Sweden', is_current: true, start_date: '2022-01-01', end_date: null }];
      return json({ source_type: 'people', has_more: false, exhaustion_reason: 'no_more_results', period_quota: { limit: 1000, used: 3, remaining: 997, resets_at: '2027-01-01T00:00:00Z' }, data: [
        { clay_profile_id: 1, name: 'Karin Ek', first_name: 'Karin', last_name: 'Ek', linkedin_url: 'https://www.linkedin.com/in/karin-ek', location: { name: 'Stockholm, Sweden', city: 'Stockholm', state_or_province: null }, matched_experiences: exp('Solvik', 'CEO') },
        { clay_profile_id: 2, name: 'Johan Berg', first_name: 'Johan', last_name: 'Berg', linkedin_url: 'linkedin.com/in/johan-berg-1', location: { name: 'Gothenburg, Sweden', city: 'Gothenburg', state_or_province: null }, matched_experiences: exp('Bryggan', 'Chief Executive Officer') },
        { clay_profile_id: 3, name: 'No Linkedin', first_name: 'No', last_name: 'Linkedin', linkedin_url: null, location: { name: 'Malmö, Sweden', city: 'Malmö', state_or_province: null }, matched_experiences: exp('Hav', 'CEO') },
      ] });
    }
    return json({ message: 'Not found' }, 404);
  };
}

// ---------------------------------------------------------------- Service

/** The routine id in a URL path: everything encoded except the colon, as in Clay's docs (/routines/function:t_abc/run). */
const routinePath = (id) => encodeURIComponent(id).replace(/%3A/gi, ':');

/** A routine id as Clay wants it: "function:t_…" or "workflow:wf_…" (a bare t_… or wf_… gets its prefix). */
function routineId(raw) {
  let id = String(raw || '').trim();
  if (!id) return '';
  if (/^t_[\w-]+$/.test(id)) id = `function:${id}`;
  else if (/^wf_[\w-]+$/.test(id)) id = `workflow:${id}`;
  if (!/^[\w-]+:[\w.-]{2,120}$/.test(id)) throw httpError(400, 'That doesn\'t look like a Clay routine id – it looks like function:t_abc123 or workflow:wf_abc123.');
  return id;
}

/**
 * rootDb + tenantId (optional): one Clay workspace can only be connected to one customer in playdesc.
 * The claim is kept in platform.kv as "clay_workspace:<workspace id>" → customer id.
 */
function createClayService({ db, rootDb = null, tenantId = null, tenantName = '', secret, fetchImpl = fetch, mock = false, log = console.log }) {
  const box = createSecretBox(`${secret}:clay`);
  const doFetch = mock ? mockFetch() : fetchImpl;
  let refCache = null;

  async function load() {
    const row = await db.get('SELECT value FROM settings WHERE key = $1', [SETTING_KEY]);
    try { return row ? JSON.parse(row.value) : null; } catch { return null; }
  }
  async function putSetting(key, value) {
    await db.run(`INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [key, JSON.stringify(value)]);
  }
  async function connection() {
    const c = await load();
    const key = c && box.open(c.key);
    if (!key) throw httpError(400, 'Clay isn\'t connected. An admin can connect it under Settings → Clay.');
    const http = makeHttp(key, doFetch);
    if (rootDb && tenantId != null && c.account && !c.account.workspaceId) {
      // Connected before workspaces were registered: register it now (once).
      try {
        const a = await verify(http);
        c.account = { ...c.account, workspaceId: a.workspaceId };
        await claimWorkspace(c.account);
        await putSetting(SETTING_KEY, c);
      } catch (err) {
        if (err.status === 409) { log(`Clay for ${tenantName || tenantId}: ${err.message}`); throw err; }
      }
    }
    return { c, http };
  }
  const mask = (k) => (k ? `${k.slice(0, 4)}…${k.slice(-4)}` : '');
  const routineInfo = (r) => (r ? { id: r.id, name: r.name, manual: !!r.manual, notListed: !!r.notListed, inputs: r.inputs, missing: r.inputs.filter((i) => i.required && !i.field).map((i) => i.label || i.name),
    unfilled: r.inputs.filter((i) => !i.required && !i.field).map((i) => i.name) } : null);

  async function publicConfig() {
    const c = await load();
    const key = c ? box.open(c.key) : null;
    return {
      connected: !!(c && key), broken: !!(c && !key), keyHint: key ? mask(key) : '', account: c ? c.account : null,
      connectedAt: c ? c.connectedAt : null, connectedBy: c ? c.connectedBy : null,
      enrich: c ? routineInfo(c.enrich) : null, send: c ? routineInfo(c.send) : null,
    };
  }
  // ---------- One Clay workspace per customer ----------
  const claimKey = (a) => (a && a.workspaceId ? `clay_workspace:${a.workspaceId}` : null);
  async function claimWorkspace(account, oldAccount) {
    if (!rootDb || tenantId == null) return;
    const k = claimKey(account);
    if (!k) throw httpError(400, 'Clay didn\'t say which workspace the key belongs to – try again.');
    const owner = await rootDb.get('SELECT value FROM platform.kv WHERE key = $1', [k]);
    if (owner && String(owner.value) !== String(tenantId)) {
      throw httpError(409, `The Clay workspace ${account.workspace || ''} is already connected to another customer in playdesc. Each customer needs its own Clay workspace – use an API key from this customer's workspace.`.replace(/\s+/g, ' '));
    }
    await rootDb.run(`INSERT INTO platform.kv (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [k, String(tenantId)]);
    if (oldAccount && claimKey(oldAccount) && claimKey(oldAccount) !== k) await releaseWorkspace(oldAccount);
  }
  async function releaseWorkspace(account) {
    const k = claimKey(account);
    if (!rootDb || tenantId == null || !k) return;
    await rootDb.run('DELETE FROM platform.kv WHERE key = $1 AND value = $2', [k, String(tenantId)]);
  }

  async function verify(http) {
    const me = (await http('GET', '/me')).data || {};
    const credits = await http('GET', '/credits/balance').then((r) => r.data, () => null);
    return { workspace: clean(me.workspace && me.workspace.name, 120), workspaceId: clean(me.workspace && me.workspace.id, 80), user: clean(me.user && me.user.name, 120), credits: credits && typeof credits.balance === 'number' ? credits.balance : null };
  }
  async function connect(key, { by = '' } = {}) {
    key = String(key || '').trim();
    if (key.length < 10 || key.length > 500 || /\s/.test(key)) throw httpError(400, 'Paste the Clay API key.');
    const account = await verify(makeHttp(key, doFetch));
    const old = await load();
    await claimWorkspace(account, old && old.account);
    // A new key for the same workspace keeps the chosen functions.
    const keep = old && old.account && old.account.workspace === account.workspace;
    await putSetting(SETTING_KEY, { key: box.seal(key), account, connectedAt: new Date().toISOString(), connectedBy: clean(by, 120), enrich: keep ? old.enrich : null, send: keep ? old.send : null });
    log(`Clay connected for ${tenantName || `customer ${tenantId ?? '?'}`}: ${account.workspace || '?'} by ${by || '?'}`);
    return publicConfig();
  }
  async function disconnect() {
    const old = await load();
    await releaseWorkspace(old && old.account);
    await db.run('DELETE FROM settings WHERE key = $1', [SETTING_KEY]);
    return publicConfig();
  }
  async function test() {
    const { http } = await connection();
    return { ok: true, account: await verify(http) };
  }

  /** The functions and workflows the key can run, with their inputs and how we would fill them. */
  async function routines() {
    const { http } = await connection();
    const out = [];
    let cursor = '';
    for (let page = 0; page < 5; page++) {
      const r = (await http('GET', `/routines?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)).data || {};
      for (const x of r.data || []) {
        if (!x.is_runnable) continue;
        const inputs = mapInputs(x.input_schema);
        out.push({ id: x.id, name: clean(x.name, 160), description: clean(x.description, 300), type: x.type, source: x.source, inputs, missing: inputs.filter((i) => i.required && !i.field).map((i) => i.label || i.name) });
      }
      if (!r.cursor) break;
      cursor = r.cursor;
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }
  /** Picks the function used for "Clay Enrich" (kind "enrich") or "Send to Clay" (kind "send"); an empty id clears it. */
  /**
   * Sets the routine used for "Clay Enrich" (kind "enrich") or "Send to Clay" (kind "send") by its id; an empty id clears it.
   * The inputs come from Clay's routine list when the key can list it, otherwise from the input names the admin writes.
   */
  async function setRoutine(kind, rawId, { inputs: inputNames = '', name = '' } = {}) {
    if (!['enrich', 'send'].includes(kind)) throw httpError(400, 'Unknown Clay function type.');
    const { c } = await connection();
    const id = routineId(rawId);
    if (!id) c[kind] = null;
    else {
      const names = [...new Set(String(inputNames || '').split(/[,\n;]+/).map((s) => clean(s, 80)).filter(Boolean))].slice(0, 30);
      if (names.some((n) => !/^[\w .:-]+$/.test(n))) throw httpError(400, 'Input names may only contain letters, digits, spaces, _ - . and :');
      let listed = null;
      let listError = null;
      try { listed = (await routines()).find((x) => x.id === id) || null; } catch (err) { listError = err; }
      if (listed && !names.length) c[kind] = { id, name: listed.name, inputs: listed.inputs };
      else if (names.length) {
        // The admin's input names win; anything Clay's list says about them (required, label) is kept.
        const known = new Map(((listed && listed.inputs) || []).map((i) => [i.name, i]));
        const inputs = names.map((n) => { const k = known.get(n); return k || { name: n, required: false, label: '', field: mapInputs({ [n]: {} })[0].field }; });
        c[kind] = { id, name: clean(name, 160) || (listed && listed.name) || id, inputs, manual: true, notListed: !listError && !listed };
      } else {
        if (listError && ![400, 404].includes(listError.status)) throw listError;
        throw httpError(400, `Couldn't read the inputs of “${id}” from Clay. Write its input names too, e.g. full_name, company_domain.`);
      }
    }
    await putSetting(SETTING_KEY, c);
    return publicConfig();
  }

  const normalize = (person = {}) => {
    const profileUrl = clean(person.profileUrl, 400);
    return {
      name: clean(person.name, 200), profileUrl: /linkedin\.com\//i.test(profileUrl) ? profileUrl : '', company: clean(person.company, 200), title: clean(person.title, 160),
      headline: clean(person.headline, 300), email: looksEmail(person.email) ? String(person.email).trim().toLowerCase() : '',
      domain: clean(person.domain, 200).toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, ''),
    };
  };
  const personKey = (p) => (p.profileUrl ? p.profileUrl.toLowerCase().replace(/^https?:\/\/(www\.)?/, '').replace(/[?#].*$/, '').replace(/\/+$/, '') : '');

  async function startRun(kind, person) {
    const { c, http } = await connection();
    const routine = c[kind];
    if (!routine) throw httpError(400, kind === 'enrich' ? 'Pick which Clay function to use for Clay Enrich under Settings → Clay.' : 'Pick which Clay function to send contacts to under Settings → Clay.');
    const p = normalize(person);
    const { inputs, missing } = buildInputs(routine.inputs || [], p);
    if (missing.length) throw httpError(400, `“${routine.name}” in Clay needs ${missing.join(', ')}, and the contact doesn't have it.`);
    if (!Object.keys(inputs).length) throw httpError(400, `Nothing to send to “${routine.name}” – none of its inputs match the contact.`);
    let r;
    try {
      // The id goes into the path as Clay documents it ("function:t_…"), the colon not encoded.
      r = (await http('POST', `/routines/${routinePath(routine.id)}/run`, { items: [{ id: crypto.randomUUID().slice(0, 32), inputs }] })).data || {};
    } catch (err) {
      if (err.upstream === 404) {
        const ws = c.account && c.account.workspace;
        throw httpError(400, `Clay can't find the routine “${routine.id}”${ws ? ` in the workspace ${ws}, which the API key belongs to` : ''}. Check the id under Settings → Clay – it must come from ${ws ? `the ${ws} workspace` : 'the same workspace as the key'} and start with function: or workflow:.`);
      }
      throw err;
    }
    r = r || {};
    if (!r.routine_run_id) throw httpError(502, 'Clay did not start the run.');
    return { runId: r.routine_run_id, routine, p, http };
  }
  async function readRun(http, runId) {
    const r = await http('GET', `/routines/run/${encodeURIComponent(runId)}/results?limit=5`);
    const d = r.data || {};
    if (r.status === 202 || d.status === 'in_progress') return { done: false };
    const item = (d.data || [])[0];
    if (!item) return { done: true, ok: false, error: 'Clay returned no result.' };
    if (item.status !== 'complete') return { done: true, ok: false, error: clean(item.error && item.error.message, 300) || 'Clay found nothing.' };
    return { done: true, ok: true, result: item.result || {} };
  }
  async function finishEnrich(p, routine, runId, out) {
    const facts = out.ok ? keyFacts(out.result) : { email: '', phone: '', domain: '' };
    const saved = { at: new Date().toISOString(), routine: routine ? routine.name : '', runId, ok: out.ok, error: out.error || null, rows: out.ok ? readableResult(out.result) : [], ...facts };
    const k = personKey(p);
    if (k && out.ok) await putSetting(`${ENRICH_PREFIX}${k}`, saved);
    return { status: 'done', ...saved };
  }

  /** Runs the enrich function on a contact and waits (up to ~35 s) for the result. */
  async function enrich(person, { waitMs = ENRICH_WAIT_MS, pollMs = 1500 } = {}) {
    const { runId, routine, p, http } = await startRun('enrich', person);
    const until = Date.now() + waitMs;
    for (;;) {
      await sleep(pollMs);
      const out = await readRun(http, runId);
      if (out.done) return finishEnrich(p, routine, runId, out);
      if (Date.now() > until) return { status: 'in_progress', runId, routine: routine.name };
    }
  }
  /** The browser asks again for a run that took longer than one request. */
  async function enrichResult(runId, person) {
    const { c, http } = await connection();
    const out = await readRun(http, clean(runId, 100));
    if (!out.done) return { status: 'in_progress', runId, routine: c.enrich ? c.enrich.name : '' };
    return finishEnrich(normalize(person), c.enrich, runId, out);
  }
  /** The last enrichment of a contact, if any. */
  async function savedEnrichment(profileUrl) {
    const k = personKey(normalize({ profileUrl }));
    if (!k) return null;
    const row = await db.get('SELECT value FROM settings WHERE key = $1', [`${ENRICH_PREFIX}${k}`]);
    try { return row ? JSON.parse(row.value) : null; } catch { return null; }
  }
  /** Sends a contact to the chosen Clay function; doesn't wait for it to finish. */
  async function send(person, { by = '' } = {}) {
    const { runId, routine, p } = await startRun('send', person);
    log(`Sent to Clay (${routine.name}): ${p.name || p.profileUrl} by ${by || '?'}`);
    return { ok: true, runId, routine: routine.name };
  }

  // ---------- People search ----------
  async function reference() {
    if (refCache && refCache.until > Date.now()) return refCache.text;
    const { http } = await connection();
    const r = (await http('GET', '/search/query-mode/reference')).data || {};
    const text = String(r.reference || '').slice(0, 60000);
    refCache = { text, until: Date.now() + 3600e3 };
    return text;
  }
  async function connected() { return (await publicConfig()).connected; }
  /** Starts a people search from a Clay query and returns the first page, made into contacts. */
  async function searchPeople(query, { limit = SEARCH_LIMIT } = {}) {
    const { http } = await connection();
    const s = (await http('POST', '/search/query-mode', { query: String(query || '').slice(0, 8000) })).data || {};
    if (s.source_type && s.source_type !== 'people') throw httpError(400, 'The Clay query searched companies, not people.');
    const r = (await http('POST', `/search/query-mode/${encodeURIComponent(s.search_id)}/run`, { limit, clamp_to_search_limit: true })).data || {};
    const people = (r.data || []).map((x) => {
      const exp = (x.matched_experiences || []).find((e) => e.is_current !== false) || (x.matched_experiences || [])[0] || {};
      let url = clean(x.linkedin_url, 400);
      if (url && !/^https?:\/\//i.test(url)) url = `https://${url.replace(/^\/+/, '')}`;
      return {
        name: clean(x.name || [x.first_name, x.last_name].filter(Boolean).join(' '), 200), profileUrl: /linkedin\.com\/in\//i.test(url) ? url : '',
        title: clean(exp.title, 160), company: clean(exp.company, 160), domain: clean(exp.company_domain, 160),
        location: clean((x.location && x.location.name) || exp.location, 160),
      };
    });
    const quota = r.period_quota || r.search_quota || null;
    return { people, quota: quota ? { remaining: quota.remaining, limit: quota.limit } : null, hasMore: !!r.has_more };
  }

  return { publicConfig, connect, disconnect, test, routines, setRoutine, enrich, enrichResult, savedEnrichment, send, reference, searchPeople, connected };
}

module.exports = { createClayService, mockFetch, mapInputs, buildInputs, readableResult, keyFacts, routineId };

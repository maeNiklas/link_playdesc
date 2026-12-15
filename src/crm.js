// CRM integrations: Attio and HubSpot. A customer connects its CRM with an API key (stored encrypted, like the AI keys),
// and "CRM Sync" on a contact looks the person and their company up in the CRM: are they there, and what history
// (notes, emails, calls, meetings, tasks, deals, lists) is there on them.
//
// Attio: REST API v2 (api.attio.com), workspace API key as a Bearer token. Endpoints and value shapes follow Attio's
// official OpenAPI spec: POST /v2/objects/{object}/records/query, GET /v2/objects/{object}/records/{id},
// GET /v2/objects/{object}/records/{id}/entries, GET /v2/notes, GET /v2/tasks, GET /v2/self.
// HubSpot: CRM API (api.hubapi.com), private app access token as a Bearer token: POST /crm/v3/objects/{type}/search,
// GET /crm/v4/objects/{type}/{id}/associations/{toType}, POST /crm/v3/objects/{type}/batch/read,
// GET /crm/v3/pipelines/deals and GET /account-info/v3/details.

const { createSecretBox } = require('./ai');

const SETTING_KEY = 'crm_connections';
const PROVIDERS = {
  attio: { label: 'Attio', base: 'https://api.attio.com' },
  hubspot: { label: 'HubSpot', base: 'https://api.hubapi.com' },
};
const HISTORY_MAX = 25; // items of history shown per CRM
const TIMEOUT_MS = 12000;

const httpError = (status, message) => Object.assign(new Error(message), { status });
/** A wrong key, missing access, rate limiting or the CRM being down – not just "no match" for one search. */
const fatal = (err) => !err.upstream || [401, 403, 429].includes(err.upstream) || err.upstream >= 500;
const clean = (s, max = 600) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, max);
/** The handle in a LinkedIn profile URL ("anna-svensson" in linkedin.com/in/anna-svensson/). */
function linkedinHandle(url) {
  const m = String(url || '').match(/linkedin\.com\/in\/([^/?#]+)/i);
  return m ? decodeURIComponent(m[1]).toLowerCase() : '';
}
function splitName(name) {
  const parts = clean(name, 200).split(' ').filter(Boolean);
  return { first: parts[0] || '', last: parts.length > 1 ? parts[parts.length - 1] : '', full: parts.join(' ') };
}
const sameText = (a, b) => clean(a).toLowerCase() === clean(b).toLowerCase();
const looseCompany = (s) => clean(s).toLowerCase().replace(/\b(ab|inc|ltd|llc|gmbh|as|oy|aps|group|sweden|sverige)\b\.?/g, '').replace(/[^a-z0-9åäöæøü]+/g, '');
const companyMatches = (a, b) => !!a && !!b && (looseCompany(a) === looseCompany(b) || looseCompany(a).includes(looseCompany(b)) || looseCompany(b).includes(looseCompany(a)));
/** "Head of Sales at Nordbyte AB | Speaker" → "Nordbyte AB". */
/** "Head of Sales at Nordbyte | Outbound nerd" → "Head of Sales". */
function titleFromHeadline(headline) {
  const h = clean(headline, 300);
  if (!h) return '';
  const m = h.match(/^(.+?)\s(?:at|@|på|hos|bei|chez)\s/i);
  return clean((m ? m[1] : h).split(/\s[|·•]\s/)[0], 120);
}
function companyFromHeadline(headline) {
  const m = String(headline || '').match(/\s(?:at|@|på|hos|bei|chez)\s+([^|·•,;–—()]+)/i);
  return m ? clean(m[1], 120) : '';
}
const byNewest = (a, b) => new Date(b.at || 0) - new Date(a.at || 0);

// ---------------------------------------------------------------- HTTP

function makeHttp(provider, key, fetchImpl) {
  const { base, label } = PROVIDERS[provider];
  return async function http(method, path, body) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    let res;
    try {
      res = await fetchImpl(base + path, {
        method,
        headers: { Authorization: `Bearer ${key}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
      });
    } catch (err) {
      throw httpError(502, `${label} did not answer${err.name === 'AbortError' ? ' in time' : ''}: ${err.message}`);
    } finally { clearTimeout(timer); }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!res.ok) {
      const msg = (data && (data.message || data.error || (data.errors && data.errors[0] && data.errors[0].message))) || text.slice(0, 200) || res.statusText;
      // Never pass the CRM's own 401 on: to the app a 401 means "you are logged out of playdesc".
      const fail = (status, message) => Object.assign(httpError(status, message), { upstream: res.status });
      if (res.status === 401) throw fail(400, `${label} rejected the API key – check it in Settings → CRM.`);
      if (res.status === 403) throw fail(400, `${label} said the key lacks access: ${clean(msg, 200)}`);
      if (res.status === 429) throw fail(429, `${label} says there are too many requests right now – try again in a minute.`);
      throw fail(res.status >= 500 ? 502 : 400, `${label}: ${clean(msg, 300)}`);
    }
    return data;
  };
}

// ---------------------------------------------------------------- Attio

const attioFirst = (values, slug) => (values && Array.isArray(values[slug]) && values[slug].length ? values[slug][0] : null);
const attioText = (values, slug) => {
  const v = attioFirst(values, slug);
  if (!v) return '';
  return v.value ?? v.full_name ?? v.email_address ?? v.domain ?? v.option?.title ?? v.option ?? v.status?.title ?? v.status ?? '';
};
const ATTIO_INTERACTION = { email: 'Email', 'calendar-event': 'Calendar event', call: 'Call', 'chat-thread': 'Chat', 'in-person-meeting': 'In-person meeting', meeting: 'Meeting' };
const attioLabel = (slug) => ({
  first_interaction: 'First interaction', last_interaction: 'Last interaction', first_email_interaction: 'First email', last_email_interaction: 'Last email',
  first_calendar_interaction: 'First meeting', last_calendar_interaction: 'Last meeting', next_calendar_interaction: 'Next meeting',
}[slug] || slug.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase()));

function createAttio(http) {
  let self = null;
  const workspace = async () => (self = self || await http('GET', '/v2/self'));
  async function query(object, filter, limit = 5) {
    const r = await http('POST', `/v2/objects/${object}/records/query`, { filter, limit });
    return (r && r.data) || [];
  }
  /** A query that may use an attribute the workspace doesn't have (e.g. "linkedin"): an error just means no match. */
  const tryQuery = async (object, filter, limit) => { try { return await query(object, filter, limit); } catch (err) { if (fatal(err)) throw err; return []; } };
  const getRecord = async (object, id) => ((await http('GET', `/v2/objects/${object}/records/${id}`)) || {}).data || null;
  const recordUrl = async (object, id) => {
    const w = await workspace().catch(() => null);
    return w && w.workspace_slug ? `https://app.attio.com/${w.workspace_slug}/${object === 'people' ? 'person' : object === 'companies' ? 'company' : object}/${id}/overview` : null;
  };
  function interactions(values) {
    const out = [];
    for (const [slug, list] of Object.entries(values || {})) {
      const v = Array.isArray(list) && list[0];
      if (v && v.attribute_type === 'interaction' && v.interacted_at) out.push({ slug, type: v.interaction_type, at: v.interacted_at });
    }
    return out;
  }

  async function findPerson({ name, profileUrl, email, company }) {
    if (email) {
      const r = await tryQuery('people', { email_addresses: { $eq: email } }, 3);
      if (r.length) return { record: r[0], matchedBy: 'email', others: r.length - 1 };
    }
    const handle = linkedinHandle(profileUrl);
    if (handle) {
      const r = (await tryQuery('people', { linkedin: { $contains: handle } }, 5)).filter((p) => linkedinHandle(attioText(p.values, 'linkedin')) === handle || String(attioText(p.values, 'linkedin')).toLowerCase() === handle);
      if (r.length) return { record: r[0], matchedBy: 'linkedin', others: r.length - 1 };
    }
    const n = splitName(name);
    if (n.first && n.last) {
      const r = await tryQuery('people', { $and: [{ name: { first_name: { $eq: n.first } } }, { name: { last_name: { $eq: n.last } } }] }, 10);
      if (r.length) {
        // Several with the same name: prefer the one at the same company.
        let pick = r[0];
        if (r.length > 1 && company) {
          for (const p of r) {
            const cid = attioFirst(p.values, 'company')?.target_record_id;
            if (!cid) continue;
            const c = await getRecord('companies', cid).catch(() => null);
            if (c && companyMatches(attioText(c.values, 'name'), company)) { pick = p; break; }
          }
        }
        return { record: pick, matchedBy: 'name', others: r.length - 1 };
      }
    }
    return null;
  }
  async function findCompany({ company, domain }) {
    if (domain) {
      const r = await tryQuery('companies', { domains: { $eq: domain } }, 3);
      if (r.length) return { record: r[0], matchedBy: 'domain' };
    }
    if (company) {
      const r = await tryQuery('companies', { name: { $eq: clean(company, 200) } }, 3);
      if (r.length) return { record: r[0], matchedBy: 'name' };
    }
    return null;
  }

  async function history(object, id, about) {
    const items = [];
    const [notes, tasks, entries] = await Promise.all([
      http('GET', `/v2/notes?parent_object=${object}&parent_record_id=${id}&limit=50`).catch(() => null),
      http('GET', `/v2/tasks?linked_object=${object}&linked_record_id=${id}&sort=created_at:desc&limit=25`).catch(() => null),
      http('GET', `/v2/objects/${object}/records/${id}/entries?limit=50`).catch(() => null),
    ]);
    for (const n of (notes && notes.data) || []) items.push({ kind: 'note', about, title: clean(n.title, 200) || 'Note', text: clean(n.content_plaintext, 600), at: n.created_at });
    for (const t of (tasks && tasks.data) || []) items.push({ kind: 'task', about, title: clean(t.content_plaintext, 200) || 'Task', text: t.is_completed ? 'Completed' : t.deadline_at ? `Due ${String(t.deadline_at).slice(0, 10)}` : 'Open', at: t.created_at });
    for (const e of (entries && entries.data) || []) items.push({ kind: 'list', about, title: `In the list “${e.list_api_slug || e.list_id}”`, text: '', at: e.created_at });
    return items;
  }
  async function deals(values) {
    const refs = ((values && values.associated_deals) || []).slice(0, 8);
    const out = [];
    for (const ref of refs) {
      const d = await getRecord(ref.target_object || 'deals', ref.target_record_id).catch(() => null);
      if (!d) continue;
      const v = attioFirst(d.values, 'value');
      out.push({ name: attioText(d.values, 'name') || 'Deal', stage: String(attioText(d.values, 'stage') || ''), amount: v && v.currency_value != null ? `${v.currency_value} ${v.currency_code || ''}`.trim() : '', at: d.created_at });
    }
    return out;
  }

  async function lookup(person) {
    const w = await workspace();
    const found = await findPerson(person);
    let companyRec = null;
    let companyMatch = null;
    const companyRef = found && attioFirst(found.record.values, 'company');
    if (companyRef && companyRef.target_record_id) {
      companyRec = await getRecord('companies', companyRef.target_record_id).catch(() => null);
      companyMatch = 'person';
    }
    if (!companyRec) {
      const c = await findCompany({ company: person.company, domain: person.domain });
      if (c) { companyRec = c.record; companyMatch = c.matchedBy; }
    }
    const out = { account: w.workspace_name || '', person: null, company: null, history: [], deals: [] };
    if (found) {
      const p = found.record;
      const id = p.id.record_id;
      out.person = {
        id, name: attioText(p.values, 'name') || person.name, title: attioText(p.values, 'job_title'), email: attioText(p.values, 'email_addresses'),
        url: p.web_url || await recordUrl('people', id), matchedBy: found.matchedBy, others: found.others, createdAt: p.created_at,
        facts: interactions(p.values).map((i) => ({ label: attioLabel(i.slug), value: i.at, type: ATTIO_INTERACTION[i.type] || i.type, date: true })),
      };
      out.history.push(...await history('people', id, 'person'));
      out.deals.push(...await deals(p.values));
    }
    if (companyRec) {
      const id = companyRec.id.record_id;
      out.company = {
        id, name: attioText(companyRec.values, 'name') || person.company, domain: attioText(companyRec.values, 'domains'),
        url: companyRec.web_url || await recordUrl('companies', id), matchedBy: companyMatch, createdAt: companyRec.created_at,
        facts: interactions(companyRec.values).map((i) => ({ label: attioLabel(i.slug), value: i.at, type: ATTIO_INTERACTION[i.type] || i.type, date: true })),
      };
      out.history.push(...await history('companies', id, 'company'));
      const seen = new Set(out.deals.map((d) => d.name + d.at));
      for (const d of await deals(companyRec.values)) if (!seen.has(d.name + d.at)) out.deals.push(d);
    }
    return out;
  }
  /** Creates the person (and their company if it isn't there yet). Returns what already existed instead of making a duplicate. */
  async function create(person) {
    const w = await workspace();
    const existing = await findPerson(person);
    if (existing) {
      const id = existing.record.id.record_id;
      return { account: w.workspace_name || '', existed: true, person: { id, name: attioText(existing.record.values, 'name') || person.name, url: await recordUrl('people', id) } };
    }
    let company = null;
    if (person.company || person.domain) {
      const c = await findCompany({ company: person.company, domain: person.domain });
      if (c) company = { id: c.record.id.record_id, name: attioText(c.record.values, 'name') || person.company, created: false };
      else if (person.company) {
        const values = { name: person.company };
        if (person.domain) values.domains = [{ domain: person.domain }];
        const r = await http('POST', '/v2/objects/companies/records', { data: { values } });
        company = { id: r.data.id.record_id, name: person.company, created: true };
      }
      if (company) company.url = await recordUrl('companies', company.id);
    }
    const n = splitName(person.name);
    const values = { name: [{ first_name: n.first, last_name: n.last, full_name: n.full }] };
    const optional = {};
    if (person.email) values.email_addresses = [{ email_address: person.email }];
    if (company) values.company = [{ target_object: 'companies', target_record_id: company.id }];
    if (person.title) optional.job_title = person.title;
    if (person.profileUrl) optional.linkedin = person.profileUrl;
    let r;
    try {
      r = await http('POST', '/v2/objects/people/records', { data: { values: { ...values, ...optional } } });
    } catch (err) {
      // A workspace that has removed or renamed job title / LinkedIn: create the person without them.
      if (fatal(err) || !Object.keys(optional).length) throw err;
      r = await http('POST', '/v2/objects/people/records', { data: { values } });
    }
    const id = r.data.id.record_id;
    return { account: w.workspace_name || '', existed: false, person: { id, name: n.full, url: await recordUrl('people', id) }, company };
  }
  async function verify() {
    const w = await http('GET', '/v2/self');
    if (!w || w.active === false) throw httpError(401, 'Attio says this API key is not active.');
    return { name: w.workspace_name || '', slug: w.workspace_slug || '' };
  }
  return { lookup, verify, create };
}

// ---------------------------------------------------------------- HubSpot

const HS_CONTACT_PROPS = ['firstname', 'lastname', 'email', 'jobtitle', 'company', 'hs_linkedin_url', 'lifecyclestage', 'hs_lead_status', 'createdate',
  'notes_last_contacted', 'notes_last_updated', 'num_contacted_notes', 'hs_last_sales_activity_timestamp'];
const HS_COMPANY_PROPS = ['name', 'domain', 'lifecyclestage', 'createdate', 'notes_last_contacted', 'notes_last_updated', 'num_associated_deals', 'hs_last_sales_activity_timestamp'];
const HS_ENGAGEMENTS = {
  notes: { kind: 'note', props: ['hs_note_body', 'hs_timestamp'], title: () => 'Note', text: (p) => p.hs_note_body },
  emails: { kind: 'email', props: ['hs_email_subject', 'hs_email_text', 'hs_email_direction', 'hs_timestamp'], title: (p) => p.hs_email_subject || 'Email', text: (p) => p.hs_email_text, direction: (p) => (p.hs_email_direction === 'INCOMING_EMAIL' ? 'in' : 'out') },
  calls: { kind: 'call', props: ['hs_call_title', 'hs_call_body', 'hs_call_direction', 'hs_timestamp'], title: (p) => p.hs_call_title || 'Call', text: (p) => p.hs_call_body, direction: (p) => (p.hs_call_direction === 'INBOUND' ? 'in' : 'out') },
  meetings: { kind: 'meeting', props: ['hs_meeting_title', 'hs_meeting_body', 'hs_meeting_start_time', 'hs_meeting_outcome', 'hs_timestamp'], title: (p) => p.hs_meeting_title || 'Meeting', text: (p) => [p.hs_meeting_outcome, p.hs_meeting_body].filter(Boolean).join(' – '), at: (p) => p.hs_meeting_start_time },
  tasks: { kind: 'task', props: ['hs_task_subject', 'hs_task_body', 'hs_task_status', 'hs_timestamp'], title: (p) => p.hs_task_subject || 'Task', text: (p) => [p.hs_task_status === 'COMPLETED' ? 'Completed' : 'Open', p.hs_task_body].filter(Boolean).join(' – ') },
};
const HS_LIFECYCLE = { subscriber: 'Subscriber', lead: 'Lead', marketingqualifiedlead: 'Marketing qualified lead', salesqualifiedlead: 'Sales qualified lead', opportunity: 'Opportunity', customer: 'Customer', evangelist: 'Evangelist', other: 'Other' };
const stripHtml = (s) => String(s || '').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&quot;/g, '"');

function createHubspot(http) {
  let info = null;
  const account = async () => (info = info || await http('GET', '/account-info/v3/details'));
  async function search(type, filterGroups, properties, limit = 5) {
    const r = await http('POST', `/crm/v3/objects/${type}/search`, { filterGroups, properties, limit });
    return (r && r.results) || [];
  }
  const trySearch = async (...a) => { try { return await search(...a); } catch (err) { if (fatal(err)) throw err; return []; } };
  async function associated(type, id, toType, max = 50) {
    const r = await http('GET', `/crm/v4/objects/${type}/${id}/associations/${toType}?limit=${max}`).catch(() => null);
    return ((r && r.results) || []).map((x) => String(x.toObjectId)).slice(0, max);
  }
  async function batchRead(type, ids, properties) {
    if (!ids.length) return [];
    const r = await http('POST', `/crm/v3/objects/${type}/batch/read`, { inputs: ids.map((id) => ({ id })), properties }).catch(() => null);
    return (r && r.results) || [];
  }
  const recordUrl = async (typeId, id) => {
    const a = await account().catch(() => null);
    return a && a.portalId ? `https://${a.uiDomain || 'app.hubspot.com'}/contacts/${a.portalId}/record/${typeId}/${id}` : null;
  };

  async function findContact({ name, profileUrl, email, company }) {
    if (email) {
      const r = await trySearch('contacts', [{ filters: [{ propertyName: 'email', operator: 'EQ', value: email }] }], HS_CONTACT_PROPS, 2);
      if (r.length) return { record: r[0], matchedBy: 'email', others: r.length - 1 };
    }
    const handle = linkedinHandle(profileUrl);
    if (handle) {
      const urls = [`https://www.linkedin.com/in/${handle}`, `https://www.linkedin.com/in/${handle}/`, `https://linkedin.com/in/${handle}`, `linkedin.com/in/${handle}`, `www.linkedin.com/in/${handle}`];
      const r = await trySearch('contacts', urls.map((value) => ({ filters: [{ propertyName: 'hs_linkedin_url', operator: 'EQ', value }] })), HS_CONTACT_PROPS, 3);
      if (r.length) return { record: r[0], matchedBy: 'linkedin', others: r.length - 1 };
    }
    const n = splitName(name);
    if (n.first && n.last) {
      // "Erik van Lund": the last name may be stored as "van Lund" or "Lund".
      const lasts = [...new Set([n.full.split(' ').slice(1).join(' '), n.last])];
      const r = await trySearch('contacts', lasts.map((value) => ({ filters: [{ propertyName: 'firstname', operator: 'EQ', value: n.first }, { propertyName: 'lastname', operator: 'EQ', value }] })), HS_CONTACT_PROPS, 10);
      if (r.length) {
        const pick = (company && r.find((c) => companyMatches(c.properties.company, company))) || r[0];
        return { record: pick, matchedBy: 'name', others: r.length - 1 };
      }
    }
    return null;
  }
  async function findCompany({ company, domain }) {
    if (domain) {
      const r = await trySearch('companies', [{ filters: [{ propertyName: 'domain', operator: 'EQ', value: domain }] }], HS_COMPANY_PROPS, 3);
      if (r.length) return { record: r[0], matchedBy: 'domain' };
    }
    if (company) {
      const r = await trySearch('companies', [{ filters: [{ propertyName: 'name', operator: 'EQ', value: clean(company, 200) }] }], HS_COMPANY_PROPS, 3);
      if (r.length) return { record: r[0], matchedBy: 'name' };
    }
    return null;
  }
  async function history(type, id, about) {
    const items = [];
    await Promise.all(Object.entries(HS_ENGAGEMENTS).map(async ([eType, e]) => {
      const ids = await associated(type, id, eType, 30);
      for (const r of await batchRead(eType, ids, e.props)) {
        const p = r.properties || {};
        items.push({ kind: e.kind, about, title: clean(stripHtml(e.title(p)), 200), text: clean(stripHtml(e.text(p)), 600), at: (e.at && e.at(p)) || p.hs_timestamp || r.createdAt, direction: e.direction ? e.direction(p) : undefined, id: r.id });
      }
    }));
    return items;
  }
  let stages = null;
  async function stageLabel(pipeline, stage) {
    if (!stages) {
      stages = {};
      const r = await http('GET', '/crm/v3/pipelines/deals').catch(() => null);
      for (const p of (r && r.results) || []) for (const s of p.stages || []) stages[`${p.id}|${s.id}`] = `${s.label}${(r.results.length > 1) ? ` (${p.label})` : ''}`;
    }
    return stages[`${pipeline}|${stage}`] || stage || '';
  }
  async function deals(type, id) {
    const ids = await associated(type, id, 'deals', 20);
    const out = [];
    for (const d of await batchRead('deals', ids, ['dealname', 'dealstage', 'pipeline', 'amount', 'closedate', 'createdate'])) {
      const p = d.properties || {};
      out.push({ id: d.id, name: p.dealname || 'Deal', stage: await stageLabel(p.pipeline, p.dealstage), amount: p.amount || '', closeDate: p.closedate || '', at: p.createdate || d.createdAt, url: await recordUrl('0-3', d.id) });
    }
    return out;
  }
  const dateFact = (label, v) => (v ? [{ label, value: v, date: true }] : []);
  const textFact = (label, v) => (v ? [{ label, value: String(v) }] : []);

  async function lookup(person) {
    const a = await account();
    const out = { account: a.companyName || (a.portalId ? `Portal ${a.portalId}` : ''), person: null, company: null, history: [], deals: [] };
    const found = await findContact(person);
    let companyRec = null;
    let companyMatch = null;
    if (found) {
      const c = found.record;
      const p = c.properties || {};
      out.person = {
        id: c.id, name: [p.firstname, p.lastname].filter(Boolean).join(' ') || person.name, title: p.jobtitle || '', email: p.email || '',
        url: await recordUrl('0-1', c.id), matchedBy: found.matchedBy, others: found.others, createdAt: p.createdate || c.createdAt,
        facts: [...textFact('Lifecycle stage', HS_LIFECYCLE[p.lifecyclestage] || p.lifecyclestage), ...textFact('Lead status', p.hs_lead_status),
          ...dateFact('Last contacted', p.notes_last_contacted), ...dateFact('Last activity', p.notes_last_updated || p.hs_last_sales_activity_timestamp),
          ...textFact('Times contacted', p.num_contacted_notes)],
      };
      out.history.push(...await history('contacts', c.id, 'person'));
      out.deals.push(...await deals('contacts', c.id));
      const cid = (await associated('contacts', c.id, 'companies', 1))[0];
      if (cid) { companyRec = (await batchRead('companies', [cid], HS_COMPANY_PROPS))[0] || null; companyMatch = 'person'; }
    }
    if (!companyRec) {
      const c = await findCompany({ company: person.company, domain: person.domain });
      if (c) { companyRec = c.record; companyMatch = c.matchedBy; }
    }
    if (companyRec) {
      const p = companyRec.properties || {};
      out.company = {
        id: companyRec.id, name: p.name || person.company, domain: p.domain || '', url: await recordUrl('0-2', companyRec.id), matchedBy: companyMatch, createdAt: p.createdate || companyRec.createdAt,
        facts: [...textFact('Lifecycle stage', HS_LIFECYCLE[p.lifecyclestage] || p.lifecyclestage), ...dateFact('Last contacted', p.notes_last_contacted),
          ...dateFact('Last activity', p.notes_last_updated || p.hs_last_sales_activity_timestamp), ...textFact('Deals', p.num_associated_deals)],
      };
      const seen = new Set(out.history.map((h) => `${h.kind}|${h.id}`));
      for (const h of await history('companies', companyRec.id, 'company')) if (!seen.has(`${h.kind}|${h.id}`)) out.history.push(h);
      const seenDeals = new Set(out.deals.map((d) => d.id));
      for (const d of await deals('companies', companyRec.id)) if (!seenDeals.has(d.id)) out.deals.push(d);
    }
    return out;
  }
  /** Creates the contact (and their company if it isn't there yet) and associates them. Returns what already existed instead of making a duplicate. */
  async function create(person) {
    const a = await account();
    const accountName = a.companyName || (a.portalId ? `Portal ${a.portalId}` : '');
    const existing = await findContact(person);
    if (existing) {
      const p = existing.record.properties || {};
      return { account: accountName, existed: true, person: { id: existing.record.id, name: [p.firstname, p.lastname].filter(Boolean).join(' ') || person.name, url: await recordUrl('0-1', existing.record.id) } };
    }
    let company = null;
    if (person.company || person.domain) {
      const c = await findCompany({ company: person.company, domain: person.domain });
      if (c) company = { id: String(c.record.id), name: (c.record.properties || {}).name || person.company, created: false };
      else if (person.company) {
        const properties = { name: person.company };
        if (person.domain) properties.domain = person.domain;
        const r = await http('POST', '/crm/v3/objects/companies', { properties });
        company = { id: String(r.id), name: person.company, created: true };
      }
      if (company) company.url = await recordUrl('0-2', company.id);
    }
    const n = splitName(person.name);
    const properties = { firstname: n.first, lastname: n.full.split(' ').slice(1).join(' ') };
    const optional = {};
    if (person.email) properties.email = person.email;
    if (person.title) properties.jobtitle = person.title;
    if (company) properties.company = company.name;
    if (person.profileUrl) optional.hs_linkedin_url = person.profileUrl;
    let r;
    try {
      r = await http('POST', '/crm/v3/objects/contacts', { properties: { ...properties, ...optional } });
    } catch (err) {
      // A portal without the LinkedIn URL property: create the contact without it.
      if (fatal(err) || !Object.keys(optional).length) throw err;
      r = await http('POST', '/crm/v3/objects/contacts', { properties });
    }
    const id = String(r.id);
    let linked = false;
    if (company) {
      linked = await http('PUT', `/crm/v4/objects/contacts/${id}/associations/default/companies/${company.id}`).then(() => true, () => false);
      company.linked = linked;
    }
    return { account: accountName, existed: false, person: { id, name: n.full, url: await recordUrl('0-1', id) }, company };
  }
  async function verify() {
    const a = await http('GET', '/account-info/v3/details');
    // Reading contacts is what CRM Sync needs – check it now so a key without that access fails here, not later.
    await http('GET', '/crm/v3/objects/contacts?limit=1');
    return { name: a.companyName || (a.portalId ? `Portal ${a.portalId}` : ''), portalId: a.portalId || null, uiDomain: a.uiDomain || null };
  }
  return { lookup, verify, create };
}

// ---------------------------------------------------------------- Test mode

/** A fake Attio and HubSpot for test mode: a known person (Anna Svensson at Nordbyte AB) with some history. */
function mockFetch() {
  const now = Date.now();
  const created = []; // records "created" in the fake Attio, so a later lookup finds them
  const hsCreated = []; // …and in the fake HubSpot
  const hsLinks = [];
  const ago = (d) => new Date(now - d * 86400000).toISOString();
  const json = (data, status = 200) => ({ ok: status < 400, status, statusText: '', text: async () => JSON.stringify(data) });
  return async (url, opts = {}) => {
    const u = new URL(url);
    const body = opts.body ? JSON.parse(opts.body) : null;
    const key = String((opts.headers || {}).Authorization || '').replace('Bearer ', '');
    if (/bad|wrong/i.test(key)) return json({ message: 'Unauthorized' }, 401);
    const text = JSON.stringify(body || '').toLowerCase();
    const isAnna = /anna|svensson|nordbyte/.test(text);
    if (u.hostname === 'api.attio.com') {
      const p = u.pathname;
      if (opts.method === 'POST' && /^\/v2\/objects\/(people|companies)\/records$/.test(p)) {
        const object = p.split('/')[3];
        if (/bad-attr/.test(text) && body.data.values.job_title) return json({ message: 'Cannot find attribute with slug/ID "job_title".' }, 400);
        const rec = { object, id: { record_id: `${object[0]}new${created.length + 1}` }, created_at: new Date(now).toISOString(), values: body.data.values };
        created.push(rec);
        return json({ data: { id: rec.id, created_at: rec.created_at, values: {} } });
      }
      if (/\/records\/query$/.test(p) && !isAnna) {
        const object = p.split('/')[3];
        const hits = created.filter((r) => r.object === object && (object === 'people'
          ? text.includes(String(r.values.name[0].first_name).toLowerCase()) && text.includes(String(r.values.name[0].last_name).toLowerCase())
          : text.includes(String(r.values.name).toLowerCase())));
        if (hits.length) return json({ data: hits.map((r) => ({ id: r.id, created_at: r.created_at, values: object === 'people' ? { name: [{ full_name: r.values.name[0].full_name }], company: r.values.company || [] } : { name: [{ value: r.values.name }] } })) });
      }
      const own = p.match(/^\/v2\/objects\/(people|companies)\/records\/(\w+)$/);
      const ownRec = own && created.find((r) => r.id.record_id === own[2]);
      if (ownRec) return json({ data: { id: ownRec.id, created_at: ownRec.created_at, values: { name: [{ value: ownRec.values.name }] } } });
      if (p === '/v2/self') return json({ active: true, workspace_name: 'Test workspace', workspace_slug: 'test-workspace', workspace_id: 'w1' });
      if (p === '/v2/objects/people/records/query') return json({ data: isAnna && !/companies/.test(p) ? [{ id: { record_id: 'p1' }, created_at: ago(200), values: {
        name: [{ full_name: 'Anna Svensson', first_name: 'Anna', last_name: 'Svensson', attribute_type: 'personal-name' }], job_title: [{ value: 'Head of Sales', attribute_type: 'text' }], linkedin: [{ value: 'https://www.linkedin.com/in/anna-svensson-123', attribute_type: 'text' }],
        email_addresses: [{ email_address: 'anna@nordbyte.example', attribute_type: 'email-address' }], company: [{ target_object: 'companies', target_record_id: 'c1', attribute_type: 'record-reference' }],
        last_interaction: [{ interaction_type: 'email', interacted_at: ago(12), attribute_type: 'interaction' }], next_calendar_interaction: [{ interaction_type: 'calendar-event', interacted_at: ago(-3), attribute_type: 'interaction' }],
      } }] : [] });
      if (p === '/v2/objects/companies/records/query') return json({ data: isAnna ? [{ id: { record_id: 'c1' }, created_at: ago(400), values: { name: [{ value: 'Nordbyte AB' }] } }] : [] });
      if (p === '/v2/objects/companies/records/c1') return json({ data: { id: { record_id: 'c1' }, created_at: ago(400), values: { name: [{ value: 'Nordbyte AB' }], domains: [{ domain: 'nordbyte.example' }], associated_deals: [{ target_object: 'deals', target_record_id: 'd1' }], last_interaction: [{ interaction_type: 'meeting', interacted_at: ago(20), attribute_type: 'interaction' }] } } });
      if (p === '/v2/objects/deals/records/d1') return json({ data: { id: { record_id: 'd1' }, created_at: ago(60), values: { name: [{ value: 'Nordbyte – pilot' }], stage: [{ status: { title: 'Proposal sent' } }], value: [{ currency_value: 45000, currency_code: 'SEK' }] } } });
      if (p === '/v2/notes') return json({ data: u.searchParams.get('parent_object') === 'people' ? [{ title: 'Intro call', content_plaintext: 'Talked about their outbound process. Wants a demo after the summer.', created_at: ago(40) }] : [] });
      if (p === '/v2/tasks') return json({ data: u.searchParams.get('linked_object') === 'people' ? [{ content_plaintext: 'Send the case study', is_completed: false, deadline_at: ago(-5), created_at: ago(12) }] : [] });
      if (/\/entries$/.test(p)) return json({ data: u.pathname.includes('/people/') ? [{ list_api_slug: 'sales_pipeline', created_at: ago(39) }] : [] });
      return json({ message: 'Not found' }, 404);
    }
    if (u.hostname === 'api.hubapi.com') {
      const p = u.pathname;
      const made = (type) => hsCreated.filter((r) => r.type === type);
      if (opts.method === 'POST' && /^\/crm\/v3\/objects\/(contacts|companies)$/.test(p)) {
        const type = p.split('/')[4];
        if (/bad-prop/.test(text) && body.properties.hs_linkedin_url) return json({ message: 'Property "hs_linkedin_url" does not exist' }, 400);
        const rec = { type, id: String(900 + hsCreated.length), createdAt: new Date(now).toISOString(), properties: body.properties };
        hsCreated.push(rec);
        return json({ id: rec.id, createdAt: rec.createdAt, properties: rec.properties }, 201);
      }
      const put = opts.method === 'PUT' && p.match(/^\/crm\/v4\/objects\/contacts\/(\w+)\/associations\/default\/companies\/(\w+)$/);
      if (put) { hsLinks.push([put[1], put[2]]); return json({ status: 'COMPLETE' }); }
      if (/^\/crm\/v3\/objects\/(contacts|companies)\/search$/.test(p) && !isAnna) {
        const type = p.split('/')[4];
        const hits = made(type).filter((r) => (type === 'contacts'
          ? text.includes(`"${String(r.properties.firstname).toLowerCase()}"`) && text.includes(`"${String(r.properties.lastname).toLowerCase()}"`)
          : text.includes(`"${String(r.properties.name).toLowerCase()}"`)));
        if (hits.length) return json({ results: hits.map((r) => ({ id: r.id, createdAt: r.createdAt, properties: { ...r.properties, createdate: r.createdAt } })) });
      }
      const ownAssoc = p.match(/^\/crm\/v4\/objects\/contacts\/(\w+)\/associations\/companies$/);
      if (ownAssoc && made('contacts').some((r) => r.id === ownAssoc[1])) return json({ results: hsLinks.filter((l) => l[0] === ownAssoc[1]).map((l) => ({ toObjectId: l[1] })) });
      if (p === '/crm/v3/objects/companies/batch/read' && body.inputs.some((i) => made('companies').some((r) => r.id === i.id))) {
        return json({ results: made('companies').filter((r) => body.inputs.some((i) => i.id === r.id)).map((r) => ({ id: r.id, createdAt: r.createdAt, properties: { ...r.properties, createdate: r.createdAt } })) });
      }
      if (p === '/account-info/v3/details') return json({ portalId: 1234567, uiDomain: 'app-eu1.hubspot.com', companyName: 'Test portal' });
      if (p === '/crm/v3/objects/contacts' && opts.method === 'GET') return json({ results: [] });
      if (p === '/crm/v3/objects/contacts/search') return json({ results: isAnna ? [{ id: '101', createdAt: ago(300), properties: { firstname: 'Anna', lastname: 'Svensson', email: 'anna@nordbyte.example', jobtitle: 'Head of Sales', lifecyclestage: 'opportunity', notes_last_contacted: ago(9), num_contacted_notes: '4', createdate: ago(300) } }] : [] });
      if (p === '/crm/v3/objects/companies/search') return json({ results: isAnna ? [{ id: '201', properties: { name: 'Nordbyte AB', domain: 'nordbyte.example' } }] : [] });
      const assoc = p.match(/^\/crm\/v4\/objects\/(\w+)\/(\w+)\/associations\/(\w+)$/);
      if (assoc) {
        const map = { 'contacts|companies': ['201'], 'contacts|emails': ['e1', 'e2'], 'contacts|meetings': ['m1'], 'contacts|deals': ['d1'], 'companies|notes': ['n1'], 'companies|deals': ['d1'] };
        return json({ results: (map[`${assoc[1]}|${assoc[3]}`] || []).map((id) => ({ toObjectId: id })) });
      }
      const batch = p.match(/^\/crm\/v3\/objects\/(\w+)\/batch\/read$/);
      if (batch) {
        const rows = {
          companies: { 201: { name: 'Nordbyte AB', domain: 'nordbyte.example', lifecyclestage: 'opportunity', num_associated_deals: '1', notes_last_contacted: ago(9) } },
          emails: { e1: { hs_email_subject: 'Re: Demo next week?', hs_email_text: 'Sounds good – Tuesday works for us.', hs_email_direction: 'INCOMING_EMAIL', hs_timestamp: ago(9) }, e2: { hs_email_subject: 'Demo next week?', hs_email_text: 'Hi Anna, would a short demo be useful?', hs_email_direction: 'EMAIL', hs_timestamp: ago(11) } },
          meetings: { m1: { hs_meeting_title: 'Demo with Nordbyte', hs_meeting_outcome: 'COMPLETED', hs_meeting_start_time: ago(5) } },
          notes: { n1: { hs_note_body: '<p>Budget decision in Q1.</p>', hs_timestamp: ago(30) } },
          deals: { d1: { dealname: 'Nordbyte – pilot', dealstage: 'presentationscheduled', pipeline: 'default', amount: '45000', closedate: ago(-20), createdate: ago(25) } },
        }[batch[1]] || {};
        return json({ results: body.inputs.filter((i) => rows[i.id]).map((i) => ({ id: i.id, properties: rows[i.id], createdAt: ago(30) })) });
      }
      if (p === '/crm/v3/pipelines/deals') return json({ results: [{ id: 'default', label: 'Sales pipeline', stages: [{ id: 'presentationscheduled', label: 'Presentation scheduled' }] }] });
      return json({ message: 'Not found' }, 404);
    }
    return json({ message: 'Unknown host' }, 404);
  };
}

// ---------------------------------------------------------------- Service

function normalize(person = {}) {
  const profileUrl = clean(person.profileUrl, 400);
  return {
    name: clean(person.name, 200), profileUrl: /^https?:\/\/([\w-]+\.)?linkedin\.com\//i.test(profileUrl) ? profileUrl : '',
    company: clean(person.company, 200) || companyFromHeadline(person.headline),
    title: clean(person.title, 120) || titleFromHeadline(person.headline),
    email: /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(person.email || '').trim()) ? String(person.email).trim().toLowerCase() : '',
    domain: clean(person.domain, 200).toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, ''),
  };
}

function createCrmService({ db, secret, fetchImpl = fetch, mock = false, log = console.log }) {
  const box = createSecretBox(`${secret}:crm`);
  const doFetch = mock ? mockFetch() : fetchImpl;
  async function load() {
    const row = await db.get('SELECT value FROM settings WHERE key = $1', [SETTING_KEY]);
    try { return row ? JSON.parse(row.value) : {}; } catch { return {}; }
  }
  async function save(v) {
    await db.run(`INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [SETTING_KEY, JSON.stringify(v)]);
  }
  const client = (provider, key) => {
    const http = makeHttp(provider, key, doFetch);
    return provider === 'attio' ? createAttio(http) : createHubspot(http);
  };
  const mask = (k) => (k ? `${k.slice(0, 4)}…${k.slice(-4)}` : '');

  async function publicConfig() {
    const c = await load();
    return Object.fromEntries(Object.entries(PROVIDERS).map(([p, info]) => {
      const e = c[p];
      const key = e ? box.open(e.key) : null;
      return [p, { label: info.label, connected: !!(e && key), broken: !!(e && !key), keyHint: key ? mask(key) : '', account: e ? e.account : null, connectedAt: e ? e.connectedAt : null, connectedBy: e ? e.connectedBy : null }];
    }));
  }
  async function connect(provider, key, { by = '' } = {}) {
    if (!PROVIDERS[provider]) throw httpError(400, 'Pick Attio or HubSpot.');
    key = String(key || '').trim();
    if (key.length < 10 || key.length > 500 || /\s/.test(key)) throw httpError(400, `Paste the ${PROVIDERS[provider].label} API key.`);
    const account = await client(provider, key).verify();
    const c = await load();
    c[provider] = { key: box.seal(key), account, connectedAt: new Date().toISOString(), connectedBy: clean(by, 120) };
    await save(c);
    log(`CRM connected: ${PROVIDERS[provider].label} (${account.name || '?'}) by ${by || '?'}`);
    return publicConfig();
  }
  async function disconnect(provider) {
    const c = await load();
    delete c[provider];
    await save(c);
    return publicConfig();
  }
  async function test(provider) {
    const c = await load();
    const key = c[provider] && box.open(c[provider].key);
    if (!key) throw httpError(400, `${PROVIDERS[provider] ? PROVIDERS[provider].label : 'That CRM'} isn't connected.`);
    return { ok: true, account: await client(provider, key).verify() };
  }

  /** Creates the contact in a CRM. */
  async function create(provider, person, { by = '' } = {}) {
    if (!PROVIDERS[provider]) throw httpError(400, 'Pick Attio or HubSpot.');
    const label = PROVIDERS[provider].label;
    const p = normalize(person);
    if (!splitName(p.name).first) throw httpError(400, `The contact needs a name to be created in ${label}.`);
    const c = await load();
    const key = c[provider] && box.open(c[provider].key);
    if (!key) throw httpError(400, `${label} isn't connected.`);
    try {
      const r = await client(provider, key).create(p);
      log(`CRM create in ${label}: ${p.name}${r.existed ? ' (already there)' : ''}${r.company && r.company.created ? ` + company ${r.company.name}` : ''} by ${by || '?'}`);
      return { provider, label, ...r };
    } catch (err) {
      if (err.upstream === 403) {
        throw httpError(400, provider === 'attio'
          ? 'Attio said the key may only read. Give the access token Read-write access to records in Attio (Workspace settings → Developers), then try again.'
          : 'HubSpot said the token may only read. Add the scopes crm.objects.contacts.write and crm.objects.companies.write to the private app in HubSpot, then try again.');
      }
      throw err;
    }
  }

  /** Looks the person (and their company) up in every connected CRM. */
  async function lookup(person) {
    const p = normalize(person);
    if (!p.name && !p.profileUrl && !p.email) throw httpError(400, 'Nothing to look up – the contact has no name or LinkedIn profile.');
    const c = await load();
    const connected = Object.keys(PROVIDERS).filter((k) => c[k] && box.open(c[k].key));
    if (!connected.length) throw httpError(400, 'No CRM is connected. An admin can connect Attio or HubSpot under Settings → CRM.');
    const results = await Promise.all(connected.map(async (provider) => {
      const base = { provider, label: PROVIDERS[provider].label };
      try {
        const r = await client(provider, box.open(c[provider].key)).lookup(p);
        r.history = r.history.filter((h) => h.at).sort(byNewest).slice(0, HISTORY_MAX);
        r.deals.sort(byNewest);
        return { ...base, canCreate: true, ...r };
      } catch (err) {
        log(`CRM Sync with ${PROVIDERS[provider].label} failed: ${err.message}`);
        return { ...base, error: err.message };
      }
    }));
    return { person: p, results, checkedAt: new Date().toISOString() };
  }

  return { publicConfig, connect, disconnect, test, lookup, create };
}

module.exports = { createCrmService, linkedinHandle, companyFromHeadline, titleFromHeadline, PROVIDERS, mockFetch };

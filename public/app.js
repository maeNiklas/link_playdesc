'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const state = { me: null };

const AVATAR_COLORS = ['c-red', 'c-green', 'c-blue', 'c-orange', 'c-pink', 'c-teal', 'c-purple', 'c-cyan', 'c-indigo'];
function avatar(first, last, size = '') {
  const name = `${first || ''} ${last || ''}`.trim();
  const initials = (((first || '').trim()[0] || '') + ((last || '').trim()[0] || '')).toUpperCase() || '?';
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return `<span class="avatar ${size} ${AVATAR_COLORS[h % AVATAR_COLORS.length]}" aria-hidden="true">${esc(initials)}</span>`;
}

async function api(path, opts = {}) {
  const res = await fetch('/api' + path, {
    method: opts.method || (opts.body ? 'POST' : 'GET'),
    headers: opts.body ? { 'content-type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/login') { showLogin(); throw new Error('Please log in again.'); }
  if (res.status === 402 && data.paymentRequired) {
    if (state.me) { state.me.access = { ...(state.me.access || {}), locked: true }; showBilling(); }
    throw new Error(data.error);
  }
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}

let toastTimer;
function toast(msg, isError = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast' + (isError ? ' error' : '');
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), isError ? 7000 : 4000);
}

function toDate(s) {
  // Postgres ger ISO-tid med tidszon; äldre SQLite-format ("YYYY-MM-DD HH:MM:SS") tolkas som UTC.
  return new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : String(s).replace(' ', 'T') + 'Z');
}
function fmtDateTime(s) {
  if (!s) return '';
  const d = toDate(s);
  return d.toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' });
}

// ---------------- Login ----------------
const VIEWS = ['#login-view', '#invite-view', '#connect-view', '#billing-view', '#v3-view'];
function showOnly(sel) { VIEWS.forEach((v) => ($(v).hidden = v !== sel)); }
function showLogin() { showOnly('#login-view'); }

// ---------------- LinkedIn Setup ----------------
const LI_STATUS = {
  connected: ['Connected', 'ok'],
  checkpoint_required: ['Awaiting verification', 'warn'],
  disconnected: ['Disconnected', 'bad'],
};
const PLATFORM = { linkedin: 'LinkedIn', email: 'Email', whatsapp: 'WhatsApp', imessage: 'iMessage' };
async function loadLinkedinAccounts() {
  const body = $('#li-table tbody');
  body.innerHTML = '<tr><td colspan="7" class="empty-row">Fetching accounts from LinkupAPI…</td></tr>';
  try {
    const { accounts, total, activeAccountId } = await api('/v2/linkedin/accounts');
    const connected = accounts.filter((a) => a.status === 'connected').length;
    $('#li-count').textContent = `${total} ${total === 1 ? 'account' : 'accounts'} linked to LinkupAPI · ${connected} connected`;
    const b = state.me?.billing;
    const liCount = accounts.filter((a) => a.platform === 'linkedin').length;
    if (b) {
      b.accounts = liCount;
      const a = state.me.access || {};
      $('#li-billing').innerHTML = billingText(b, liCount) + (a.stripe ? (a.subscribed ? ' <button class="small" id="li-portal">Manage payment</button>' : ' <button class="small primary" id="li-pay" data-label="Pay with card">Pay with card</button>') : '');
      const lp = $('#li-portal'); if (lp) lp.addEventListener('click', () => openPortal(lp));
      const pp = $('#li-pay'); if (pp) pp.addEventListener('click', () => startCheckout(pp));
    }
    $('#li-billing').hidden = !b;
    const mine = new Set((state.me.linkedin?.accounts || []).map((a) => a.id));
    $('#li-mine').innerHTML = mine.size ? '' : 'You haven\'t connected your own LinkedIn yet. <button class="small primary" data-li-connect>Connect my LinkedIn</button>';
    body.innerHTML = accounts.map((a) => {
      const [lbl, cls] = LI_STATUS[a.status] || [a.status, 'neutral'];
      const used = a.id === activeAccountId;
      const seats = [a.salesNav && 'Sales Navigator', a.recruiter && 'Recruiter'].filter(Boolean);
      const canReconnect = a.platform === 'linkedin' && a.status !== 'connected';
      return `<tr>
        <td><div class="name">${avatar(a.name, '')}<div>${esc(a.name || '(unnamed)')}${used ? ' <span class="chip info">Main account</span>' : ''}<div class="muted small">${esc(PLATFORM[a.platform] || a.platform)} · ${esc(a.id)}</div></div></div></td>
        <td>${a.owner ? `${esc(a.owner)}${mine.has(a.id) ? ' <span class="muted small">(you)</span>' : ''} <button class="link small" data-li-release="${esc(a.id)}" title="Unlink the person (the account stays connected)">×</button>` : '<span class="muted">–</span>'}</td>
        <td><span class="chip ${cls}">${lbl}</span>${a.status === 'checkpoint_required' && a.checkpointType ? `<div class="muted small">via ${esc(a.checkpointType)}</div>` : ''}</td>
        <td>${esc(a.country)}</td>
        <td>${seats.length ? seats.map((s) => `<span class="chip neutral">${s}</span>`).join(' ') : '<span class="muted">–</span>'}</td>
        <td class="muted">${a.createdAt ? fmtDateTime(a.createdAt) : '–'}</td>
        <td><div class="actions">${canReconnect ? `<button class="small primary" data-li-reconnect="${esc(a.id)}">Reconnect</button>` : ''}${a.platform === 'linkedin' ? `<button class="small danger" data-li-disconnect="${esc(a.id)}" data-name="${esc(a.name || a.id)}">Disconnect</button>` : ''}</div></td>
      </tr>`;
    }).join('') || '<tr><td colspan="7" class="empty-row">No LinkedIn accounts yet – connect one above.</td></tr>';
    $$('[data-li-connect]').forEach((b) => b.addEventListener('click', () => startLinkedinConnect()));
    $$('[data-li-reconnect]').forEach((b) => b.addEventListener('click', () => startLinkedinConnect(b.dataset.liReconnect)));
    $$('[data-li-disconnect]').forEach((b) => b.addEventListener('click', async () => {
      const main = b.dataset.liDisconnect === activeAccountId;
      if (!confirm(`Disconnect ${b.dataset.name}?\n\nIt is logged out of LinkupAPI and removed from this account, so nothing can be sent from it or read from it any more. Contacts and history are kept, and it can be connected again later.${main ? '\n\nThis is the main account – searches and lists use it.' : ''}`)) return;
      b.disabled = true;
      try {
        await api(`/linkedin/accounts/${encodeURIComponent(b.dataset.liDisconnect)}/disconnect`, { body: {} });
        toast(`${b.dataset.name} disconnected`);
        state.me = await api('/me');
      } catch (err) { toast(err.message, true); }
      loadLinkedinAccounts();
    }));
    $$('[data-li-release]').forEach((b) => b.addEventListener('click', async () => {
      if (!confirm('Unlink this person from the LinkedIn account? The account stays connected; they\'ll be asked to connect or pick an account next time they log in.')) return;
      try { await api('/linkedin/owners/' + encodeURIComponent(b.dataset.liRelease), { method: 'DELETE' }); state.me = await api('/me'); } catch (err) { toast(err.message, true); }
      loadLinkedinAccounts();
    }));
  } catch (err) {
    $('#li-count').textContent = 'Accounts connected to LinkupAPI.';
    body.innerHTML = `<tr><td colspan="7" class="empty-row error">Couldn't fetch the accounts: ${esc(err.message)}</td></tr>`;
  }
}
$('#li-refresh').addEventListener('click', loadLinkedinAccounts);
$('#li-connect').addEventListener('click', () => startLinkedinConnect());

// ---------------- Connect your own LinkedIn (LinkupAPI's hosted page) ----------------
const kr = (n) => `${Number(n).toLocaleString('sv-SE')} kr`;
/** The subscription and what connecting one more LinkedIn account would cost (paying customers only). */
function billingText(b, accounts = b.accounts) {
  const extra = Math.max(0, accounts - b.included);
  const monthly = b.base + extra * b.extra;
  return `Your subscription: <strong>${kr(b.base)}/month</strong> including up to ${b.included} LinkedIn accounts, then ${kr(b.extra)}/month per extra account. `
    + `You have ${accounts} ${accounts === 1 ? 'account' : 'accounts'}${extra ? ` (${extra} extra)` : ''} – <strong>${kr(monthly)}/month</strong>.`;
}
async function startLinkedinConnect(reconnectAccountId) {
  const b = state.me?.billing;
  if (b && !reconnectAccountId && b.accounts >= b.included) {
    const now = b.base + Math.max(0, b.accounts - b.included) * b.extra;
    if (!confirm(`Your subscription includes ${b.included} LinkedIn accounts and you already have ${b.accounts}.\n\nConnecting one more adds ${kr(b.extra)} per month (from ${kr(now)} to ${kr(now + b.extra)} per month).\n\nContinue?`)) return;
  }
  try {
    const { url } = await api('/linkedin/connect', { body: reconnectAccountId ? { reconnectAccountId } : {} });
    location.href = url; // LinkupAPI's page – it sends the user back to /?linkedin=done
  } catch (err) { toast(err.message, true); $('#connect-error').textContent = err.message; }
}

/** The first step for everyone: connect LinkedIn (or pick an account playdesc already connected). */
async function showConnect() {
  showOnly('#connect-view');
  $('#connect-title').textContent = 'Connect your LinkedIn';
  $('#connect-body').hidden = false;
  $('#connect-error').textContent = '';
  try {
    const { unclaimed } = await api('/linkedin/me');
    $('#connect-claim').hidden = !unclaimed.length;
    $('#connect-claim-list').innerHTML = unclaimed.map((a) => `<button data-claim="${esc(a.id)}">${avatar(a.name, '', 'sm')} ${esc(a.name)}</button>`).join('');
    $$('[data-claim]').forEach((b) => b.addEventListener('click', async () => {
      if (!confirm(`Is ${b.textContent.trim()} your LinkedIn account? Messages you send will go from it.`)) return;
      try {
        await api('/linkedin/claim', { body: { accountId: b.dataset.claim } });
        state.me = await api('/me');
        toast('LinkedIn connected');
        showV3();
      } catch (err) { $('#connect-error').textContent = err.message; }
    }));
  } catch { $('#connect-claim').hidden = true; }
}
$('#connect-go').addEventListener('click', () => startLinkedinConnect());
$('#connect-later').addEventListener('click', () => {
  try { sessionStorage.setItem('pd_li_later', '1'); } catch { /* ignoreras */ }
  showV3();
});
$('#connect-logout').addEventListener('click', async () => { await api('/logout', { body: {} }).catch(() => {}); showLogin(); });

/** Back from LinkupAPI's page: check that the account came through (LinkupAPI may need a few seconds). */
async function finishLinkedinConnect(failed) {
  history.replaceState(null, '', '/');
  showOnly('#connect-view');
  $('#connect-body').hidden = true;
  $('#connect-error').textContent = '';
  if (failed) {
    $('#connect-title').textContent = 'The link expired';
    $('#connect-error').textContent = 'That connection link expired or was already used. Try again.';
    $('#connect-body').hidden = false;
    return;
  }
  $('#connect-title').textContent = 'Checking your LinkedIn…';
  $('#connect-error').innerHTML = '<div class="connect-wait"><span class="spinner"></span><span class="muted">Almost there.</span></div>';
  for (let i = 0; i < 8; i++) {
    try {
      const r = await api('/linkedin/connect/complete', { body: {} });
      if (r.status === 'connected') {
        state.me = await api('/me');
        toast(`LinkedIn connected${r.account?.name ? ': ' + r.account.name : ''}`);
        showV3();
        return;
      }
    } catch (err) { $('#connect-error').textContent = err.message; break; }
    await new Promise((res) => setTimeout(res, 2500));
  }
  $('#connect-title').textContent = 'Connect your LinkedIn';
  $('#connect-body').hidden = false;
  if (!$('#connect-error').textContent.trim() || $('.connect-wait')) $('#connect-error').textContent = "We couldn't confirm the connection yet. If you finished signing in, wait a moment and reload – otherwise try again.";
}

// ---------------- New Contacts (timeline of new connections and activity) ----------------
const nc = { syncing: false };
const KIND_LABEL = { new_contact: 'New connection', post: 'Post', reshare: 'Reshare', comment: 'Comment', reaction: 'Reaction', activity: 'Activity' };
const KIND_CLASS = { new_contact: 'ok', post: 'info', reshare: 'neutral', comment: 'warn', reaction: 'neutral', activity: 'neutral' };
// '%' marks where the object ("Anna's post") goes; without it the object follows the verb.
const REACTION_LABEL = { LIKE: 'likes', CELEBRATE: 'celebrates', PRAISE: 'celebrates', SUPPORT: 'supports', APPRECIATION: 'supports', LOVE: 'loves', EMPATHY: 'loves', INSIGHTFUL: 'finds % insightful', INTEREST: 'finds % insightful', FUNNY: 'finds % funny', ENTERTAINMENT: 'finds % funny' };

async function openNewContacts() {
  await loadNewContacts();
  // Hämta nytt automatiskt om det var mer än 10 minuter sedan (servern avgör per konto).
  syncNewContacts({ auto: true });
}
async function loadNewContacts() {
  const account = $('#nc-account').value;
  const kind = $('#nc-kind').value;
  const qs = new URLSearchParams();
  if (account) qs.set('account', account);
  if (kind) qs.set('kind', kind);
  try {
    const { items, accounts, watchedCount } = await api('/v2/new-contacts' + (qs.toString() ? '?' + qs : ''));
    nc.accounts = accounts;
    nc.watchedCount = watchedCount;
    renderNcAccounts(accounts, items);
    renderTimeline(items, accounts);
  } catch (err) {
    $('#nc-timeline').innerHTML = `<div class="tl-empty error">Couldn't fetch the timeline: ${esc(err.message)}</div>`;
  }
}
function renderNcAccounts(accounts) {
  const sel = $('#nc-account');
  const cur = sel.value;
  sel.innerHTML = '<option value="">All accounts</option>' + accounts.map((a) => `<option value="${esc(a.account_id)}">${esc(a.account_name || a.account_id)}</option>`).join('');
  sel.value = accounts.some((a) => a.account_id === cur) ? cur : '';
  const last = accounts.map((a) => a.last_sync_at).filter(Boolean).sort().pop();
  const total = accounts.reduce((n, a) => n + a.new_count, 0);
  $('#nc-sub').textContent = accounts.length
    ? `${total} ${total === 1 ? 'new connection' : 'new connections'} on ${accounts.length} ${accounts.length === 1 ? 'account' : 'accounts'} · ${nc.watchedCount || 0} watched${last ? ` · last checked ${fmtDateTime(last)}` : ''}`
    : 'New connections and their activity on the connected LinkedIn accounts.';
  const errors = accounts.filter((a) => a.last_error || a.feed_error);
  const fresh = accounts.filter((a) => a.baseline_at && !a.new_count && Date.now() - toDate(a.baseline_at) < 86400e3);
  const notes = [
    ...errors.map((a) => `<div><span class="chip bad">Error</span> ${esc(a.account_name || a.account_id)}: ${esc(a.last_error || a.feed_error)}</div>`),
    fresh.length ? `<div>Baseline saved for ${fresh.map((a) => esc(a.account_name || a.account_id)).join(', ')} (${fresh.reduce((n, a) => n + a.baseline_count, 0)} existing connections). Connections added from now on will appear in the timeline.</div>` : '',
    !nc.watchedCount ? '<div>Tip: <strong>watch</strong> contacts to also see their comments and reactions – click <em>Watch</em> in the timeline or go to <em>Watched</em>.</div>' : '',
  ];
  if (nc.progress) notes.unshift(`<div>${esc(nc.progress)}</div>`);
  $('#nc-notice').innerHTML = notes.join('');
}

function tlPicture(it) {
  const [fn, ...rest] = (it.actor_name || '?').split(' ');
  return it.actor_picture
    ? `<img class="tl-pic" src="${esc(it.actor_picture)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'tl-pic'}))">`
    : avatar(fn, rest.join(' '), 'lg');
}
function tlLink(url, text) {
  return url && /^https:\/\/([a-z]+\.)?linkedin\.com\//.test(url) ? `<a href="${esc(url)}" target="_blank" rel="noopener">${text}</a>` : text;
}
function tlHeadline(it) {
  const who = tlLink(it.actor_profile_url, `<strong>${esc(it.actor_name || 'Unknown')}</strong>`);
  const author = it.post_author_name ? `${esc(it.post_author_name)}'s post` : 'a post';
  switch (it.kind) {
    case 'new_contact': return `${who} is a new connection of ${esc(it.account_name || it.account_id)}`;
    case 'post': return `${who} posted`;
    case 'reshare': return `${who} reshared ${author}`;
    case 'comment': return `${who} commented on ${author}`;
    case 'reaction': {
      const verb = REACTION_LABEL[it.reaction_type] || 'reacted to';
      const obj = it.header === 'comment' ? 'a comment on ' + author : author;
      return `${who} ${verb.includes('%') ? verb.replace('%', obj) : verb + ' ' + obj}`;
    }
    default: return `${who} ${esc(it.header || 'was active')}`;
  }
}
function tlBody(it) {
  const parts = [];
  if (it.kind === 'new_contact') {
    if (it.actor_headline) parts.push(`<div class="tl-title">${esc(it.actor_headline)}</div>`);
    return parts.join('');
  }
  if (it.text) parts.push(`<div class="tl-text">${esc(it.text)}</div>`);
  if (it.post_text && it.kind !== 'post') parts.push(`<blockquote class="tl-quote">${it.post_author_name ? `<strong>${esc(it.post_author_name)}:</strong> ` : ''}${esc(it.post_text)}</blockquote>`);
  return parts.join('');
}
function renderTimeline(items, accounts) {
  const box = $('#nc-timeline');
  if (!items.length) {
    box.innerHTML = `<div class="tl-empty">${accounts.length ? 'Nothing here yet. New connections and activity show up as they are detected.' : 'Click <strong>Fetch new</strong> to start watching the connected LinkedIn accounts.'}</div>`;
    return;
  }
  const today = new Date().toDateString();
  const yesterday = new Date(Date.now() - 86400e3).toDateString();
  const groups = [];
  for (const it of items) {
    const d = toDate(it.at);
    const key = d.toDateString();
    const label = key === today ? 'Today' : key === yesterday ? 'Yesterday' : d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
    if (!groups.length || groups.at(-1).key !== key) groups.push({ key, label, items: [] });
    groups.at(-1).items.push(it);
  }
  box.innerHTML = groups.map((g) => `<div class="tl-day">${esc(g.label)}</div><div class="tl-list">${g.items.map((it) => {
    const d = toDate(it.at);
    const time = it.approx ? 'approx.' : d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    const src = it.kind === 'new_contact'
      ? (it.source === 'webhook' ? '<span class="chip ok">Accepted request</span>' : '')
      : it.source === 'feed' ? `<span class="chip neutral">In feed · ${esc(it.account_name || '')}</span>` : '<span class="chip neutral">Watched contact</span>';
    const watchBtn = it.actor_profile_url && /\/in\//.test(it.actor_profile_url)
      ? (it.watched ? '<span class="chip info">Watching</span>' : `<button class="link small" data-watch="${esc(it.actor_profile_url)}" data-wname="${esc(it.actor_name || '')}" data-whead="${esc(it.actor_headline || '')}" data-wpic="${esc(it.actor_picture || '')}">Watch</button>`)
      : '';
    const open = it.post_url ? tlLink(it.post_url, 'View on LinkedIn') : '';
    return `<div class="tl-item k-${esc(it.kind)} ${it.source === 'webhook' ? 'webhook' : ''}">
      ${tlPicture(it)}
      <div class="tl-body">
        <div class="tl-head">${tlHeadline(it)}</div>
        ${tlBody(it)}
        <div class="tl-meta"><span class="chip ${KIND_CLASS[it.kind] || 'neutral'}">${KIND_LABEL[it.kind] || it.kind}</span>${src}${open ? `<span class="small">${open}</span>` : ''}${watchBtn}${it.actor_profile_url && /\/in\//.test(it.actor_profile_url) ? crmBtn({ name: it.actor_name, profileUrl: it.actor_profile_url, headline: it.actor_headline }, 'link small') : ''}</div>
      </div>
      <div class="tl-time" title="${it.approx ? 'Approximate time – LinkedIn only gives the number of days ago' : it.kind === 'new_contact' ? 'When the connection was detected' : ''}">${time}</div>
    </div>`;
  }).join('')}</div>`).join('');
  $$('[data-watch]', box).forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      await api('/v2/watched', { body: { profile_url: b.dataset.watch, name: b.dataset.wname, headline: b.dataset.whead, picture: b.dataset.wpic } });
      toast(`Now watching ${b.dataset.wname || 'the contact'} – activity will be fetched shortly`);
      scanWatchedLoop();
    } catch (err) { toast(err.message, true); b.disabled = false; }
  }));
}

/** Går igenom bevakade kontakter i omgångar så länge sidan är öppen. */
async function scanWatchedLoop(first) {
  if (nc.scanning) return;
  nc.scanning = true;
  let r = first || null;
  let rounds = 0;
  try {
    while (rounds < 40) {
      if (!r) r = await api('/v2/watched/scan', { body: {} });
      rounds++;
      if (!r.remaining || !r.scanned) break;
      nc.progress = `Fetching activity for watched contacts … ${r.remaining} left`;
      await loadNewContacts();
      r = null;
    }
  } catch (err) { toast(err.message, true); }
  nc.progress = null;
  nc.scanning = false;
  await loadNewContacts();
}

async function syncNewContacts({ auto = false } = {}) {
  if (nc.syncing) return;
  nc.syncing = true;
  const btn = $('#nc-sync');
  btn.disabled = true; btn.textContent = 'Fetching…';
  try {
    const { results, feeds, watched } = await api('/v2/new-contacts/sync', { body: { ifStale: auto } });
    const added = results.reduce((n, r) => n + (r.added || 0), 0);
    const acts = (feeds || []).reduce((n, r) => n + (r.added || 0), 0) + (watched?.added || 0);
    const failed = results.filter((r) => r.error);
    if (!auto || added || acts) {
      const msg = failed.length ? `Error for ${failed.length} ${failed.length === 1 ? 'account' : 'accounts'}: ${failed[0].error}`
        : [added ? `${added} ${added === 1 ? 'new connection' : 'new connections'}` : '', acts ? `${acts} ${acts === 1 ? 'new activity' : 'new activities'}` : ''].filter(Boolean).join(' and ') || 'Nothing new';
      toast(msg, !!failed.length);
    }
    await loadNewContacts();
    if (watched && watched.remaining && watched.scanned) scanWatchedLoop();
  } catch (err) {
    if (!auto) toast(err.message, true);
  }
  btn.disabled = false; btn.textContent = 'Fetch new';
  nc.syncing = false;
}
$('#nc-sync').addEventListener('click', () => syncNewContacts());
$('#nc-account').addEventListener('change', loadNewContacts);
$('#nc-kind').addEventListener('change', loadNewContacts);


// ---------------- Sending schedule ----------------
const SCHED_DAYS = [['mon', 'Monday'], ['tue', 'Tuesday'], ['wed', 'Wednesday'], ['thu', 'Thursday'], ['fri', 'Friday'], ['sat', 'Saturday'], ['sun', 'Sunday']];
function timeZones() {
  let list = [];
  try { list = Intl.supportedValuesOf('timeZone'); } catch { list = ['Europe/Stockholm', 'Europe/London', 'Europe/Berlin', 'Europe/Helsinki', 'America/New_York', 'America/Chicago', 'America/Los_Angeles', 'Asia/Singapore', 'Australia/Sydney']; }
  if (!list.includes('UTC')) list = ['UTC', ...list];
  return list;
}
function tzLabel(tz) {
  try {
    const off = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'shortOffset' }).formatToParts(new Date()).find((p) => p.type === 'timeZoneName')?.value || '';
    return `${tz.replace(/_/g, ' ')} (${off.replace('GMT', 'UTC') || 'UTC'})`;
  } catch { return tz; }
}
function schedNowText(d) {
  if (!d.schedule.enabled) return '<span class="chip neutral">Off – messages are sent straight away</span>';
  return d.open ? '<span class="chip ok">Sending window open</span>' : `<span class="chip warn">Closed – next window ${esc(d.nextText || 'never')}</span>`;
}
function renderSchedule(d) {
  const s = d.schedule;
  $('#sched-enabled').checked = s.enabled;
  const sel = $('#sched-tz');
  if (!sel.options.length) {
    const zones = timeZones();
    if (!zones.includes(s.timezone)) zones.unshift(s.timezone);
    sel.innerHTML = zones.map((z) => `<option value="${esc(z)}">${esc(tzLabel(z))}</option>`).join('');
  }
  sel.value = s.timezone;
  $('#sched-days').innerHTML = SCHED_DAYS.map(([k, name]) => {
    const v = s.days[k];
    return `<div class="sched-day${v.on ? '' : ' off'}" data-sched-day="${k}">
      <label class="sched-dayname"><input type="checkbox" data-sched-on ${v.on ? 'checked' : ''}> ${name}</label>
      <input type="time" data-sched-from value="${esc(v.from)}" step="300" aria-label="${name} from" ${v.on ? '' : 'disabled'}>
      <span class="muted">–</span>
      <input type="time" data-sched-to value="${esc(v.to)}" step="300" aria-label="${name} to" ${v.on ? '' : 'disabled'}>
    </div>`;
  }).join('');
  $$('[data-sched-on]').forEach((c) => c.addEventListener('change', () => {
    const row = c.closest('.sched-day');
    row.classList.toggle('off', !c.checked);
    row.querySelectorAll('input[type=time]').forEach((i) => (i.disabled = !c.checked));
  }));
  $('#sched-now').innerHTML = schedNowText(d);
  $('#sched-panel').classList.toggle('is-off', !s.enabled);
  const admin = state.me?.role === 'admin';
  $$('#sched-panel input, #sched-panel select, #sched-save').forEach((el) => { if (!admin) el.disabled = true; });
  $('#sched-status').textContent = admin ? '' : 'Only admins can change the schedule.';
  loadScheduledQueue(d.waiting);
}
async function loadScheduledQueue(waiting) {
  const box = $('#sched-queue');
  if (!waiting) { box.innerHTML = ''; return; }
  try {
    const { messages } = await api('/v3/scheduled');
    box.innerHTML = `<h3>Scheduled – waiting for the sending window (${messages.length})</h3>
      <ul class="sched-list">${messages.map((m) => `<li>
        <div><strong>${esc(m.person_name || 'Unknown')}</strong> <span class="muted small">${m.mode === 'message' ? 'message' : 'connection request'} from ${esc(m.sender_account_name || '')}</span>
          <div class="small muted">Goes out ${esc(fmtDateTime(m.scheduled_for))} or as soon as the window is open</div></div>
        <button type="button" class="small" data-sched-cancel="${m.id}">Cancel</button></li>`).join('')}</ul>`;
    $$('[data-sched-cancel]').forEach((b) => b.addEventListener('click', async () => {
      if (!confirm('Cancel the scheduling? The message goes back to being a draft.')) return;
      try { await api(`/v3/messages/${b.dataset.schedCancel}/unschedule`, { body: {} }); toast('Back to draft'); } catch (err) { toast(err.message, true); }
      loadSchedule();
    }));
  } catch (err) { box.innerHTML = `<p class="small error">${esc(err.message)}</p>`; }
}
async function loadSchedule() {
  try { renderSchedule(await api('/v3/schedule')); }
  catch (err) { $('#sched-status').textContent = err.message; }
}
function readSchedule() {
  const days = {};
  $$('[data-sched-day]').forEach((row) => {
    days[row.dataset.schedDay] = { on: row.querySelector('[data-sched-on]').checked, from: row.querySelector('[data-sched-from]').value, to: row.querySelector('[data-sched-to]').value };
  });
  return { enabled: $('#sched-enabled').checked, timezone: $('#sched-tz').value, days };
}
$('#sched-enabled').addEventListener('change', () => $('#sched-panel').classList.toggle('is-off', !$('#sched-enabled').checked));
$('#sched-panel').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('#sched-save');
  btn.disabled = true;
  try {
    const d = await api('/v3/schedule', { method: 'PUT', body: readSchedule() });
    renderSchedule(d);
    const sent = d.sent?.messages?.sent || 0;
    toast(sent ? `Schedule saved – ${sent} scheduled ${sent === 1 ? 'message' : 'messages'} sent now` : 'Schedule saved');
  } catch (err) { toast(err.message, true); }
  btn.disabled = false;
});

// ---------------- MCP connector ----------------
function mcpRows(list, attr) {
  if (!list.length) return '<p class="small muted">No connector links yet.</p>';
  const when = (d) => (d ? new Date(d).toLocaleString() : 'never');
  return `<table class="grid"><thead><tr><th>Name</th><th>Created</th><th>Last used</th><th></th></tr></thead><tbody>${list.map((c) => `
    <tr><td>${esc(c.name)}</td><td class="small">${esc(when(c.createdAt))}${c.createdBy ? ` · ${esc(c.createdBy)}` : ''}</td><td class="small">${esc(when(c.lastUsedAt))}</td>
    <td><button type="button" class="small danger" ${attr}="${c.id}">Revoke</button></td></tr>`).join('')}</tbody></table>`;
}

async function loadMcp() {
  const panel = $('#mcp-panel');
  panel.hidden = state.me?.role !== 'admin';
  if (panel.hidden) return;
  try {
    const { connectors } = await api('/mcp/connectors');
    $('#mcp-list').innerHTML = mcpRows(connectors, 'data-mcp-revoke');
    document.querySelectorAll('[data-mcp-revoke]').forEach((b) => b.addEventListener('click', async () => {
      if (!confirm('Revoke this connector link? Claude loses access straight away.')) return;
      try { await api(`/mcp/connectors/${b.dataset.mcpRevoke}`, { method: 'DELETE' }); toast('Connector revoked'); $('#mcp-result').hidden = true; } catch (err) { toast(err.message, true); }
      loadMcp();
    }));
  } catch (err) { $('#mcp-list').innerHTML = `<p class="small error">${esc(err.message)}</p>`; }
}
$('#mcp-new').addEventListener('click', async () => {
  const name = prompt('Name for the connector (e.g. who uses it):', 'Claude');
  if (name === null) return;
  try {
    const r = await api('/mcp/connectors', { body: { name } });
    $('#mcp-link').value = r.url;
    $('#mcp-result').hidden = false;
    loadMcp();
  } catch (err) { toast(err.message, true); }
});
$('#mcp-addr').textContent = `${location.origin}/mcp`;
$('#mcp-addr-copy').addEventListener('click', () => { navigator.clipboard?.writeText(`${location.origin}/mcp`); toast('Address copied'); });
$('#mcp-copy').addEventListener('click', () => { $('#mcp-link').select(); navigator.clipboard?.writeText($('#mcp-link').value); toast('Link copied'); });

// ---------------- AI settings ----------------
async function loadAiSettings() {
  try {
    const c = await api('/v2/ai');
    const status = (p) => p.configured ? `<span class="chip ok">Connected · ${esc(p.masked)}</span>` : p.unreadable ? '<span class="chip warn">Re-enter the key</span>' : '<span class="chip neutral">Not connected</span>';
    $('#ai-claude-status').innerHTML = status(c.claude);
    $('#ai-openai-status').innerHTML = status(c.openai);
    $('#ai-claude-model').textContent = `Model: ${c.claude.model}`;
    $('#ai-claude-workspace').value = c.claude.workspaceId || '';
    $('#ai-openai-model').value = c.openai.model || '';
    $('#ai-language').value = c.language;
    $('#ai-shared').hidden = !c.shared;
  } catch (err) { toast(err.message, true); }
}
$$('[data-ai-save]').forEach((b) => b.addEventListener('click', async () => {
  const p = b.dataset.aiSave;
  const body = p === 'claude' ? { anthropicWorkspace: $('#ai-claude-workspace').value } : { openaiModel: $('#ai-openai-model').value };
  if (p === 'chatgpt' && $('#ai-openai-key').value.trim()) body.openaiKey = $('#ai-openai-key').value;
  if (p === 'claude' && $('#ai-claude-key').value.trim()) body.anthropicKey = $('#ai-claude-key').value;
  try { await api('/v2/ai', { method: 'PUT', body }); $('#ai-claude-key').value = ''; $('#ai-openai-key').value = ''; toast('Saved'); } catch (err) { toast(err.message, true); }
  loadAiSettings();
}));
$$('[data-ai-remove]').forEach((b) => b.addEventListener('click', async () => {
  const p = b.dataset.aiRemove;
  if (!confirm(`Remove the ${p === 'claude' ? 'Claude' : 'ChatGPT'} API key?`)) return;
  try { await api('/v2/ai', { method: 'PUT', body: p === 'claude' ? { anthropicKey: '' } : { openaiKey: '' } }); toast('Removed'); } catch (err) { toast(err.message, true); }
  loadAiSettings();
}));
$$('[data-ai-test]').forEach((b) => b.addEventListener('click', async () => {
  b.disabled = true; b.textContent = 'Testing…';
  try { const r = await api('/v2/ai/test', { body: { provider: b.dataset.aiTest } }); toast(r.ok ? `Works – answered by ${r.model}` : `Failed: ${r.error}`, !r.ok); } catch (err) { toast(err.message, true); }
  b.disabled = false; b.textContent = 'Test';
}));
$('#ai-language').addEventListener('change', async (e) => {
  try { await api('/v2/ai', { method: 'PUT', body: { language: e.target.value } }); toast('Saved'); } catch (err) { toast(err.message, true); }
});

// ---------------- Context ----------------
const cx = { editing: null, expanded: new Set() };
/** Small, safe markdown renderer: the text is escaped first, then a few markdown patterns are turned into HTML. */
function mdToHtml(md) {
  const inline = (s) => esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  const out = [];
  let list = null, inCode = false, code = [];
  const closeList = () => { if (list) { out.push(`</${list}>`); list = null; } };
  for (const line of String(md || '').split('\n')) {
    if (/^```/.test(line)) { if (inCode) { out.push(`<pre>${esc(code.join('\n'))}</pre>`); code = []; inCode = false; } else { closeList(); inCode = true; } continue; }
    if (inCode) { code.push(line); continue; }
    let m;
    if ((m = line.match(/^(#{1,6})\s+(.*)$/))) { closeList(); const n = Math.min(m[1].length, 3); out.push(`<h${n}>${inline(m[2])}</h${n}>`); }
    else if ((m = line.match(/^\s*[-*+]\s+(.*)$/))) { if (list !== 'ul') { closeList(); out.push('<ul>'); list = 'ul'; } out.push(`<li>${inline(m[1])}</li>`); }
    else if ((m = line.match(/^\s*\d+[.)]\s+(.*)$/))) { if (list !== 'ol') { closeList(); out.push('<ol>'); list = 'ol'; } out.push(`<li>${inline(m[1])}</li>`); }
    else if ((m = line.match(/^>\s?(.*)$/))) { closeList(); out.push(`<blockquote>${inline(m[1])}</blockquote>`); }
    else if (/^\s*(---|\*\*\*)\s*$/.test(line)) { closeList(); out.push('<hr>'); }
    else if (!line.trim()) { closeList(); }
    else { closeList(); out.push(`<p>${inline(line)}</p>`); }
  }
  if (inCode) out.push(`<pre>${esc(code.join('\n'))}</pre>`);
  closeList();
  return out.join('');
}
const crit = { text: null };
async function loadCompanyCriteria() {
  try { crit.text = (await api('/v3/company-criteria')).text || ''; } catch { crit.text = crit.text || ''; }
  return crit.text;
}
async function loadContext() {
  loadCompanyCriteria().then((t) => { if (!$('#cx-crit-text').matches(':focus')) $('#cx-crit-text').value = t; });
  try {
    const { docs } = await api('/v2/context');
    renderContext(docs);
  } catch (err) { $('#cx-list').innerHTML = `<div class="tl-empty error">${esc(err.message)}</div>`; }
}
function renderContext(docs) {
  const editing = cx.editing;
  const editor = (d) => `<div class="cx-edit">
      <label>Name <input id="cx-name" value="${esc(d.name || '')}" placeholder="e.g. offer.md"></label>
      <label>Markdown <textarea id="cx-content" rows="16" placeholder="# What we do&#10;&#10;We help …">${esc(d.content || '')}</textarea></label>
      <div class="row"><button class="primary" id="cx-save">Save</button><button id="cx-cancel">Cancel</button><span class="muted small" id="cx-size"></span></div>
    </div>`;
  const items = docs.map((d) => editing === d.id ? `<div class="cx-doc">${editor(d)}</div>` : `
    <div class="cx-doc ${d.enabled ? '' : 'off'} ${cx.expanded.has(d.id) ? 'expanded' : ''}">
      <div class="cx-doc-head">
        <span class="sq c-indigo">MD</span>
        <span class="name">${esc(d.name)}</span>
        <span class="meta">${Number(d.size).toLocaleString('en')} characters · updated ${fmtDateTime(d.updated_at)}${d.updated_by ? ' by ' + esc(d.updated_by) : ''}</span>
        <label class="cx-toggle" title="Only active documents are used by the AI"><input type="checkbox" data-cx-toggle="${d.id}" ${d.enabled ? 'checked' : ''}> Active</label>
        <button class="small" data-cx-expand="${d.id}">${cx.expanded.has(d.id) ? 'Collapse' : 'Expand'}</button>
        <button class="small" data-cx-edit="${d.id}">Edit</button>
        <button class="small danger" data-cx-del="${d.id}">Delete</button>
      </div>
      <div class="cx-body md">${mdToHtml(d.content)}</div>
    </div>`).join('');
  const newEditor = editing === 'new' ? `<div class="cx-doc">${editor({})}</div>` : '';
  $('#cx-list').innerHTML = newEditor + items || '<div class="tl-empty">No context yet. Upload one or more <strong>.md</strong> files – for example your offer, ideal customer profile, case studies and tone of voice – or click <strong>+ New document</strong>.</div>';
  if (!docs.length && editing !== 'new') $('#cx-list').innerHTML = '<div class="tl-empty">No context yet. Upload one or more <strong>.md</strong> files – for example your offer, ideal customer profile, case studies and tone of voice – or click <strong>+ New document</strong>.</div>';
  $$('[data-cx-toggle]').forEach((c) => c.addEventListener('change', async () => {
    try { renderContext((await api('/v2/context/' + c.dataset.cxToggle, { method: 'PUT', body: { enabled: c.checked } })).docs); } catch (err) { toast(err.message, true); }
  }));
  $$('[data-cx-expand]').forEach((b) => b.addEventListener('click', () => { const id = Number(b.dataset.cxExpand); cx.expanded.has(id) ? cx.expanded.delete(id) : cx.expanded.add(id); renderContext(docs); }));
  $$('[data-cx-edit]').forEach((b) => b.addEventListener('click', () => { cx.editing = Number(b.dataset.cxEdit); renderContext(docs); }));
  $$('[data-cx-del]').forEach((b) => b.addEventListener('click', async () => {
    const d = docs.find((x) => x.id == b.dataset.cxDel);
    if (!confirm(`Delete "${d.name}"?`)) return;
    try { renderContext((await api('/v2/context/' + d.id, { method: 'DELETE' })).docs); } catch (err) { toast(err.message, true); }
  }));
  const ta = $('#cx-content');
  if (ta) {
    const size = () => { $('#cx-size').textContent = `${ta.value.length.toLocaleString('en')} characters`; };
    ta.addEventListener('input', size); size();
    $('#cx-cancel').addEventListener('click', () => { cx.editing = null; renderContext(docs); });
    $('#cx-save').addEventListener('click', async () => {
      const body = { name: $('#cx-name').value, content: ta.value };
      try {
        const r = editing === 'new' ? await api('/v2/context', { body }) : await api('/v2/context/' + editing, { method: 'PUT', body });
        cx.editing = null; toast('Saved'); renderContext(r.docs);
      } catch (err) { toast(err.message, true); }
    });
  }
}
$('#cx-new').addEventListener('click', async () => { cx.editing = 'new'; renderContext((await api('/v2/context')).docs); $('#cx-name')?.focus(); });
$('#cx-crit').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('#cx-crit-save');
  btn.disabled = true;
  try {
    crit.text = (await api('/v3/company-criteria', { method: 'PUT', body: { text: $('#cx-crit-text').value } })).text;
    $('#cx-crit-text').value = crit.text;
    $('#cx-crit-status').textContent = crit.text ? `Saved · ${crit.text.length.toLocaleString('en')} characters` : 'Saved – no criteria (searches cannot use them).';
  } catch (err) { toast(err.message, true); }
  btn.disabled = false;
});
$('#cx-crit-suggest').addEventListener('click', async () => {
  const btn = $('#cx-crit-suggest');
  if ($('#cx-crit-text').value.trim() && !confirm('Replace the current criteria with a new suggestion from your Context?')) return;
  btn.disabled = true;
  $('#cx-crit-status').textContent = 'The AI is reading your Context…';
  try {
    crit.text = (await api('/v3/company-criteria/suggest', { body: {} })).text;
    $('#cx-crit-text').value = crit.text;
    $('#cx-crit-status').textContent = 'Suggested and saved – edit it if anything is off.';
  } catch (err) { $('#cx-crit-status').textContent = ''; toast(err.message, true); }
  btn.disabled = false;
});
$('#cx-site').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('#cx-site-go');
  const status = $('#cx-site-status');
  btn.disabled = true; btn.textContent = 'Reading your website…';
  status.hidden = false; status.className = 'small muted';
  status.textContent = 'Reading the home page and the pages about your offer, then writing the document. This takes up to a minute.';
  try {
    const r = await api('/v2/context/website', { body: { url: $('#cx-site-url').value } });
    renderContext(r.docs);
    status.className = 'small';
    status.textContent = `Done – read ${r.pages} ${r.pages === 1 ? 'page' : 'pages'} and added the document below. Check it and edit anything that's off.`;
  } catch (err) { status.className = 'small error'; status.textContent = err.message; }
  btn.disabled = false; btn.textContent = 'Understand our offering';
});
$('#cx-upload').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  let ok = 0;
  for (const f of files) {
    if (f.size > 2 * 1024 * 1024) { toast(`${f.name} is too large (max 2 MB).`, true); continue; }
    const buf = await f.arrayBuffer();
    let text = new TextDecoder('utf-8').decode(buf);
    if (text.includes('�')) text = new TextDecoder('windows-1252').decode(buf);
    try { await api('/v2/context', { body: { name: f.name, content: text } }); ok++; } catch (err) { toast(`${f.name}: ${err.message}`, true); }
  }
  if (ok) toast(`${ok} ${ok === 1 ? 'document' : 'documents'} uploaded`);
  loadContext();
});

const scoreClass = (s) => (s == null ? 's-none' : s >= 75 ? 's-high' : s >= 50 ? 's-mid' : 's-low');

// ---------------- Tasks ----------------
const V3_TASKS = {
  all: { title: 'Who should I work on today?', empty: 'Nobody stands out right now. Add Context or watch more contacts – then try again.' },
  viewers: { title: 'Who viewed my profile?', empty: 'No relevant profile viewers in the last 30 days (only viewers the AI scored 40+ are included).' },
  discover: { title: 'Who should I reach out to next?', empty: 'The search found nobody new who fits your Context. Try other job titles, a wider location or "Everyone not connected yet".' },
  engaged: { title: 'Who is engaged in my topics right now?', empty: 'Nobody engaged in your topics in the last 30 days stood out. Try other or broader topics above and search again.' },
  activity: { title: 'Who is talking about what we do?', empty: 'No watched contact has done anything that matches your Context closely enough in the last 30 days. Lower the match level above, or watch more contacts.' },
};
const v3 = { task: null, data: null, open: {}, building: false, writing: false, researchOpen: {}, researchPolling: new Set() };
function showV3() {
  if (state.me.access?.locked) return showBilling();
  let later = false;
  try { later = sessionStorage.getItem('pd_li_later') === '1'; } catch { /* ignoreras */ }
  if (state.me.linkedin?.needsConnect && !later) return showConnect();
  const admin = state.me.role === 'admin';
  loadCrmFlag();
  $('.v3-name').textContent = state.me.name;
  $('.v3-first').textContent = state.me.name.split(' ')[0];
  const [fn, ...rest] = state.me.name.split(' ');
  $('.v3-avatar').outerHTML = avatar(fn, rest.join(' '), 'sm').replace('class="avatar ', 'class="v3-avatar avatar ');
  $('.v3-mock').hidden = !state.me.mock;
  $('#change-password').hidden = !state.me.canChangePassword;
  $$('#v3-view .admin-only').forEach((el) => (el.hidden = !admin));
  // Which customer's copy of the app this is; playdesc's admin can switch between them.
  const cust = state.me.customer || { id: 1, name: '' };
  const viewingOther = state.me.platformAdmin && cust.id !== 1;
  $('#cust-name').textContent = cust.name;
  $('#cust-name').hidden = !cust.name || (cust.id === 1 && !state.me.platformAdmin);
  $$('#v3-view .platform-only').forEach((el) => (el.hidden = !state.me.platformAdmin));
  $('#cust-banner').hidden = !viewingOther;
  $('#cust-banner-name').textContent = cust.name;
  $('#cust-home-name').textContent = state.me.home?.name || 'my company';
  if (state.shownCustomer !== undefined && state.shownCustomer !== cust.id) {
    try { sessionStorage.clear(); } catch { /* ignoreras */ }
  }
  state.shownCustomer = cust.id;
  showOnly('#v3-view');
  renderTrialBanner();
  let page = null; let task = null;
  try { page = sessionStorage.getItem('pd_v3page'); task = sessionStorage.getItem('pd_v3task'); } catch { /* ignoreras */ }
  refreshNavCounts();
  if (page && V3_PAGES[page] && (admin || V3_PAGES[page].all)) return showV3Page(page);
  if (task && V3_TASKS[task]) { openV3Task(task); loadLimits(); } else v3Home();
}
function v3Home() {
  v3.task = null;
  try { sessionStorage.removeItem('pd_v3task'); } catch { /* ignoreras */ }
  setV3Nav('home');
  $('#v3-home').hidden = false; $('#v3-task').hidden = true;
  loadLimits();
  loadHeat();
}

// ---------------- LinkedIn's sending limits (home page) ----------------
function limitMeter(m, what) {
  const pct = Math.min(100, Math.round((m.used / m.limit) * 100));
  const cls = m.used >= m.limit ? 'over' : pct >= 80 ? 'near' : '';
  return `<div class="lim-meter ${cls}">
    <div class="lim-row"><span>${what} <span class="muted">${esc(m.label)}</span></span><strong>${m.used} / ${m.limit}</strong></div>
    <div class="lim-bar" role="progressbar" aria-valuenow="${m.used}" aria-valuemax="${m.limit}" aria-label="${esc(what)} ${esc(m.label)}"><span style="width:${pct}%"></span></div>
  </div>`;
}
function limitCard(a, plans, admin) {
  const scheduled = a.invites.scheduled + a.messages.scheduled;
  const fromLinkedin = a.planSource === 'linkedin';
  // Short status on the chip; LinkedIn's full plan name is in the tooltip.
  const sub = a.subscription || '';
  const label = a.plan !== 'premium' ? 'Free' : /sales nav/i.test(sub) ? 'Sales Navigator' : /recruiter/i.test(sub) ? 'Recruiter' : 'Premium';
  const when = a.checkedAt ? fmtDateTime(a.checkedAt) : '';
  const source = fromLinkedin
    ? `<span class="small muted">Read from LinkedIn ${esc(when)}</span>`
    : a.planSource === 'manual' ? '<span class="small muted">Set by hand</span>' : '<span class="small muted">Not checked yet</span>';
  const pick = admin && !fromLinkedin
    ? `<select data-lim-plan="${esc(a.id)}" aria-label="LinkedIn plan for ${esc(a.name)}">${Object.entries(plans).map(([k, v]) => `<option value="${k}" ${k === a.plan ? 'selected' : ''}>${esc(v.label)}</option>`).join('')}</select>`
    : `<span class="chip ${a.plan === 'premium' ? 'ok' : 'neutral'}"${sub ? ` title="${esc(sub)}"` : ''}>${esc(label)}</span>`;
  return `<div class="lim-card">
    <div class="lim-card-head"><strong>${esc(a.name)}</strong>${pick}</div>
    <div class="lim-source">${source}${admin ? ` <button type="button" class="link small" data-lim-check="${esc(a.id)}">Check again</button>` : ''}</div>
    ${a.checkError && !fromLinkedin ? `<p class="small error">Could not read the plan from LinkedIn (${esc(a.checkError)}). ${admin ? 'Choose it by hand above.' : ''}</p>` : ''}
    ${a.invites.meters.map((m) => limitMeter(m, 'Connection requests')).join('')}
    ${a.messages.meters.map((m) => limitMeter(m, 'Messages')).join('')}
    <p class="small muted lim-note">${esc(plans[a.plan].note)}${scheduled ? ` ${scheduled} scheduled, waiting for the sending window.` : ''}</p>
  </div>`;
}
/** Max characters in a connection-request note from this account (300 with paid LinkedIn, 200 free). */
function noteMaxFor(accountId) { return (state.noteMax && state.noteMax[accountId]) || state.me?.inviteNoteMax || 200; }
function applyNoteMax() {
  $$('[data-v3-text][data-mode="invite"]').forEach((ta) => {
    const lim = noteMaxFor(ta.dataset.sender);
    if (Number(ta.dataset.limit) !== lim) { ta.dataset.limit = lim; ta.dispatchEvent(new Event('input')); }
  });
}
// ---------------- How hot each LinkedIn account is, and quarantine ----------------
let heatTimer = null;
/** Sent today against the hard limit of 50 connection requests and messages. */
// The hard limits per account today: connection requests (also per week), messages, search profiles – and comments,
// reactions and posts once there are any.
const CAP_SHORT = { invite: 'Connection requests', message: 'Messages', search: 'Search profiles', engage: 'Comments & reactions', post: 'Posts' };
function dayMeter(t) {
  if (!t || !t.caps) return '';
  const rows = Object.entries(t.caps).filter(([k, c]) => ['invite', 'message', 'search'].includes(k) || c.sent > 0).map(([k, c]) => {
    const weekFull = c.weekLimit && c.week >= c.weekLimit;
    const full = c.left <= 0;
    const pct = Math.min(100, Math.round((c.sent / (c.limit || 1)) * 100));
    const tone = full || pct >= 100 ? 'bad' : pct >= 80 ? 'warn' : 'ok';
    return `<div class="cap-row${full ? ' full' : ''}" title="${esc(full ? (weekFull ? `Weekly limit of ${c.weekLimit} reached` : 'Daily limit reached – more after midnight') : `${c.left} ${c.label} left today`)}">
      <span class="cap-name">${esc(CAP_SHORT[k] || c.label)}</span>
      <span class="cap-num"><strong>${c.sent}</strong><span class="muted">/${c.limit}</span></span>
      <span class="day-meter-bar" role="meter" aria-valuemin="0" aria-valuemax="${c.limit}" aria-valuenow="${c.sent}" aria-label="${esc(c.label)} today"><i style="width:${pct}%" class="${tone}"></i></span>
      ${c.weekLimit ? `<span class="cap-week${weekFull ? ' error' : ''}">${weekFull ? 'Weekly limit reached' : 'Last 7 days'}: ${c.week}/${c.weekLimit}</span>` : ''}
    </div>`;
  }).join('');
  const anyFull = Object.values(t.caps).some((c) => c.left <= 0);
  return `<div class="day-meter${anyFull ? ' full' : ''}">
    <div class="day-meter-head"><span class="day-meter-label">Today's limits</span><span class="small muted">resets at midnight${t.queued ? ` · ${t.queued} queued` : ''}</span></div>
    ${rows}
  </div>`;
}
const HEAT_RING = { cool: '#16a34a', warm: '#eab308', hot: '#f97316', overheated: '#dc2626' };
function heatCard(a) {
  const q = a.quarantine;
  const parts = a.parts.map((p) => {
    const pct = Math.min(100, Math.round((p.used / (p.limit || 1)) * 100));
    return `<div class="heat-part"><span>${esc(p.label)}</span><span class="heat-part-bar"><i style="width:${pct}%" class="${pct >= 90 ? 'bad' : pct >= 60 ? 'warn' : 'ok'}"></i></span><span class="muted">${p.used} / ~${p.limit}</span></div>`;
  }).join('');
  const hot = a.level === 'hot' || a.level === 'overheated';
  const ring = q ? 'var(--sky-strong)' : HEAT_RING[a.level];
  return `<div class="heat-card heat-${a.level}${q ? ' heat-q' : ''}" data-id="${esc(a.id)}">
    <div class="heat-main">
      <div class="heat-dial" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${a.score}" aria-label="How hot ${esc(a.name)} is" style="--p:${q ? 100 : Math.max(2, a.score)};--c:${ring}">
        <div class="heat-dial-in">${q ? '<span class="heat-dial-num">🧊</span><span class="heat-dial-lbl">Quarantine</span>' : `<span class="heat-dial-num">${a.score}</span><span class="heat-dial-lbl" style="color:${ring}">${esc(a.label)}</span>`}</div>
      </div>
      <div class="heat-body">
        <div class="heat-top"><strong class="heat-name">${esc(a.name)}</strong>${q ? `<span class="chip bad">In quarantine until ${esc(fmtDateTime(q.until))}</span>` : ''}</div>
        ${q ? `<p class="heat-advice small"><strong>Nothing is done on LinkedIn from this account until then.</strong> Scheduled messages wait in the queue.${q.reason ? ` ${esc(q.reason)}` : ''}${q.by ? ` <span class="muted">(${esc(q.by)})</span>` : ''}</p>`
          : `<p class="heat-advice small"><strong>${esc(a.advice)}</strong> <span class="muted">${esc(a.why)}</span></p>`}
        <div class="heat-actions">
          ${q ? `<button class="small" data-heat-release="${esc(a.id)}">End quarantine now</button>`
            : `<button class="small ${hot ? 'primary' : ''}" data-heat-q="${esc(a.id)}" data-hours="${a.level === 'hot' ? 4 : 24}">🧊 Quarantine ${a.level === 'hot' ? '4 h' : '24 h'}</button>
              <select class="small" data-heat-q-other="${esc(a.id)}" aria-label="Quarantine for another time"><option value="">Other…</option><option value="2">2 hours</option><option value="8">8 hours</option><option value="24">24 hours</option><option value="48">48 hours</option><option value="72">3 days</option></select>`}
        </div>
      </div>
      ${dayMeter(a.today)}
    </div>
    <details class="heat-details"><summary class="small"><span>What counts (last 24 hours)</span><span class="muted">${a.calls.minute} calls this minute · ${a.calls.hour} last hour · ${a.calls.day} last 24 h</span></summary>${parts}<p class="muted small">The limits are LinkupAPI's conservative recommendations per account. Messages and connection requests count from midnight in your time zone.</p></details>
  </div>`;
}
function toggleHeatInfo(open) {
  const box = $('#v3-heat-info');
  const show = open ?? box.hidden;
  box.hidden = !show;
  $('#v3-heat-info-btn').setAttribute('aria-expanded', String(show));
  if (show) box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}
$('#v3-heat-info-btn').addEventListener('click', () => toggleHeatInfo());
$('#v3-heat-info-close').addEventListener('click', () => { toggleHeatInfo(false); $('#v3-heat-info-btn').focus(); });
async function loadHeat() {
  const box = $('#v3-heat');
  clearTimeout(heatTimer);
  try {
    const d = await api('/v3/heat');
    if (!d.accounts.length) { box.hidden = true; return; }
    $('#v3-heat-cap').textContent = d.perMinute;
    const c = d.caps || {};
    $('#v3-heat-daily').textContent = c.invite ? `${c.invite.day} connection requests (${c.invite.week} a week), ${c.message.day} messages, ${c.search.day.toLocaleString('en-US')} search profiles, ${c.engage.day} comments/reactions and ${c.post.day} posts a day` : '';
    $('#v3-heat-updated').textContent = `Updated ${new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`;
    const open = new Set($$('#v3-heat-list details[open]').map((x) => x.closest('.heat-card').dataset.id));
    $('#v3-heat-list').innerHTML = d.accounts.map(heatCard).join('');
    $$('#v3-heat-list .heat-card').forEach((c) => { if (open.has(c.dataset.id)) c.querySelector('details').open = true; });
    box.hidden = false;
    const put = async (id, hours) => {
      try { await api(`/v3/heat/${encodeURIComponent(id)}/quarantine`, { body: { hours } }); toast(`In quarantine for ${hours} hours`); } catch (err) { toast(err.message, true); }
      loadHeat();
    };
    $$('[data-heat-q]').forEach((b) => b.addEventListener('click', () => put(b.dataset.heatQ, Number(b.dataset.hours))));
    $$('[data-heat-q-other]').forEach((s) => s.addEventListener('change', () => { if (s.value) put(s.dataset.heatQOther, Number(s.value)); }));
    $$('[data-heat-release]').forEach((b) => b.addEventListener('click', async () => {
      if (!confirm('End the quarantine? playdesc starts using the account on LinkedIn again right away.')) return;
      try { await api(`/v3/heat/${encodeURIComponent(b.dataset.heatRelease)}/quarantine`, { method: 'DELETE' }); toast('Quarantine ended'); } catch (err) { toast(err.message, true); }
      loadHeat();
    }));
  } catch { box.hidden = true; }
  // Keep it fresh while the home page is open.
  heatTimer = setTimeout(() => { if (!$('#v3-home').hidden && !document.hidden) loadHeat(); else heatTimer = setTimeout(loadHeat, 60000); }, 60000);
}
async function loadLimits() {
  const box = $('#v3-limits');
  try {
    const d = await api('/v3/limits');
    state.noteMax = Object.fromEntries(d.accounts.map((a) => [a.id, a.noteMax]));
    applyNoteMax();
    if (!d.accounts.length) { box.hidden = true; return; }
    const admin = state.me?.role === 'admin';
    $('#v3-limits-tz').textContent = `“Today” in ${d.timezone}`;
    $('#v3-limits-list').innerHTML = d.accounts.map((a) => limitCard(a, d.plans, admin)).join('');
    box.hidden = false;
    $$('[data-lim-plan]').forEach((sel) => sel.addEventListener('change', async () => {
      try { await api(`/v3/limits/${encodeURIComponent(sel.dataset.limPlan)}`, { method: 'PUT', body: { plan: sel.value } }); toast('LinkedIn plan saved'); } catch (err) { toast(err.message, true); }
      loadLimits();
    }));
    $$('[data-lim-check]').forEach((b) => b.addEventListener('click', async () => {
      b.disabled = true; b.textContent = 'Checking LinkedIn…';
      try { await api(`/v3/limits/${encodeURIComponent(b.dataset.limCheck)}/check`, { body: {} }); toast('LinkedIn plan updated'); } catch (err) { toast(err.message, true); }
      loadLimits();
    }));
  } catch { box.hidden = true; }
}

// ---------------- Inbox (replies) and cool down (contacted, waiting) ----------------
const ib = { filter: 'outreach', open: null, threads: [] };
const daysAgo = (s) => {
  if (!s) return '';
  const d = Math.floor((Date.now() - toDate(s)) / 86400e3);
  return d <= 0 ? 'today' : d === 1 ? 'yesterday' : `${d} days ago`;
};
function personPic(name, picture, size = 'lg') {
  const [fn, ...rest] = (name || '?').split(' ');
  return picture
    ? `<img class="tl-pic${size === 'sm' ? ' sm' : ''}" src="${esc(picture)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'tl-pic'}))">`
    : avatar(fn, rest.join(' '), size);
}
function setNavCount(id, n) {
  const el = $(id);
  if (!el) return;
  el.textContent = n > 99 ? '99+' : String(n || '');
  el.hidden = !n;
}
/** The small numbers in the sidebar: replies waiting for an answer, people in cool down. */
async function refreshNavCounts() {
  try { const d = await api('/v3/inbox?filter=outreach'); setNavCount('#nav-inbox-count', d.counts.needs_reply); } catch { /* not important */ }
  try { const d = await api('/v3/cooldown'); setNavCount('#nav-cooldown-count', d.counts.waiting); } catch { /* not important */ }
}

async function openInbox() {
  $('#ib-thread').innerHTML = '<div class="tl-empty">Choose a conversation to read it and reply.</div>';
  ib.open = null;
  await loadInbox({ sync: true });
}
async function loadInbox({ sync = false } = {}) {
  if (!ib.threads.length) $('#ib-list').innerHTML = '<div class="tl-empty">Loading…</div>';
  try {
    const d = await api(`/v3/inbox?filter=${ib.filter}${sync ? '&sync=1' : ''}`);
    ib.threads = d.threads;
    for (const [k, n] of Object.entries({ outreach: d.counts.outreach, all: d.counts.all, archived: d.counts.archived })) {
      const el = $(`[data-ib-n="${k}"]`);
      if (el) el.textContent = n ? String(n) : '';
    }
    setNavCount('#nav-inbox-count', d.counts.needs_reply);
    $('#ib-sub').textContent = `Replies from the people you have written to from playdesc${d.counts.needs_reply ? ` · ${d.counts.needs_reply} waiting for your answer` : ''}${d.syncedAt ? ` · checked ${fmtDateTime(d.syncedAt)}` : ''}`;
    const errs = [d.syncError, ...(d.syncErrors || [])].filter(Boolean);
    $('#ib-notice').innerHTML = errs.length ? `<div><span class="chip bad">Error</span> Couldn't read the LinkedIn inbox: ${esc(errs[0])}</div>` : '';
    renderInboxList();
  } catch (err) {
    $('#ib-list').innerHTML = `<div class="tl-empty error">Couldn't load the inbox: ${esc(err.message)}</div>`;
  }
}
function renderInboxList() {
  if (!ib.threads.length) {
    $('#ib-list').innerHTML = `<div class="tl-empty">${ib.filter === 'archived' ? 'No conversations marked as done.'
      : ib.filter === 'all' ? 'No conversations yet.' : 'No replies yet. When someone you have written to answers, the reply shows up here.'}</div>`;
    return;
  }
  $('#ib-list').innerHTML = ib.threads.map((t) => `<button type="button" class="ib-row${t.id === ib.open ? ' active' : ''}${!t.last_from_me ? ' needs' : ''}" data-ib-open="${t.id}">
      ${personPic(t.name, t.picture)}
      <span class="ib-row-main">
        <span class="ib-row-top"><strong>${esc(t.name || 'Unknown')}</strong><span class="muted small">${t.last_at ? fmtDate(t.last_at) : ''}</span></span>
        <span class="ib-snippet">${t.last_from_me ? '<span class="muted">You: </span>' : ''}${esc(t.last_text || '')}</span>
        <span class="ib-row-meta">${!t.last_from_me ? '<span class="chip warn">Needs reply</span>' : '<span class="chip neutral">Waiting for them</span>'}<span class="muted small">via ${esc(t.account_name || '')}</span></span>
      </span>
    </button>`).join('');
  $$('[data-ib-open]').forEach((b) => b.addEventListener('click', () => openThread(Number(b.dataset.ibOpen))));
}
/** The note under the reply box after a suggestion, with a button that opens what it was based on in a new window. */
function showSuggestNote(r) {
  const note = $('#ib-note');
  if (!note) return;
  note.innerHTML = `${r.note ? `${esc(r.note)} ` : ''}Read it through and edit before you send.
    <div class="ib-suggest-more"><button type="button" class="small" data-sg-open="${r.id}">See what it was based on ↗</button>
    <span class="muted small">Opens in a new window – there you can also run a new ChatGPT search about the company.</span></div>`;
  note.hidden = false;
  note.querySelector('[data-sg-open]').addEventListener('click', () => {
    const w = window.open(`/suggestion.html?id=${r.id}`, `playdesc-suggestion-${ib.open}`, 'popup,width=860,height=940');
    if (!w) toast('Your browser blocked the new window – allow pop-ups for playdesc.', true);
  });
}
// A suggestion chosen in the "what it was based on" window goes into the reply box.
if ('BroadcastChannel' in window) {
  new BroadcastChannel('playdesc-reply').addEventListener('message', (e) => {
    const m = e.data || {};
    if (m.type !== 'use') return;
    const ta = $('#ib-text');
    if (ib.open !== m.threadId || !ta) { toast('Open the conversation in the inbox first, then click "Put in the reply box" again.', true); return; }
    ta.value = m.text || '';
    ta.dispatchEvent(new Event('input'));
    showSuggestNote({ id: m.suggestionId, note: m.note });
    toast('The suggestion is in the reply box');
  });
}
async function openThread(id) {
  ib.open = id;
  renderInboxList();
  const box = $('#ib-thread');
  box.innerHTML = '<div class="tl-empty">Loading the conversation…</div>';
  if (window.matchMedia('(max-width: 860px)').matches) box.scrollIntoView({ behavior: 'smooth', block: 'start' });
  let d;
  try { d = await api(`/v3/inbox/${id}`); } catch (err) { box.innerHTML = `<div class="tl-empty error">${esc(err.message)}</div>`; return; }
  if (ib.open !== id) return;
  const t = d.thread;
  const row = ib.threads.find((x) => x.id === id);
  if (row) row.unread = false;
  const bubbles = d.messages.map((m) => `<div class="ib-msg${m.fromMe ? ' me' : ''}"><div class="ib-bubble">${esc(m.text)}</div><div class="ib-time">${m.at ? fmtDateTime(m.at) : ''}</div></div>`).join('');
  const queued = d.queued.map((q) => `<div class="ib-msg me queued"><div class="ib-bubble">${esc(q.text)}</div><div class="ib-time"><span class="chip warn">Scheduled</span> goes out ${fmtDateTime(q.scheduled_for)} <button type="button" class="link small" data-ib-unschedule="${q.id}">Cancel</button></div></div>`).join('');
  box.innerHTML = `<div class="ib-head">
      ${personPic(t.name, t.picture)}
      <div class="ib-who"><div class="pr-name">${tlLink(t.profile_url, esc(t.name || 'Unknown'))}</div><div class="pr-title">${esc(t.headline || '')}</div>
        <div class="muted small">Conversation with ${esc(t.account_name || '')}${t.outreach ? ' · started from playdesc' : ''}</div></div>
      ${crmBtn({ name: t.name, profileUrl: t.profile_url, headline: t.headline })}
      <button type="button" class="small ghost" data-ib-archive="${t.id}" data-to="${t.archived ? 'false' : 'true'}">${t.archived ? 'Move back to inbox' : 'Mark as done'}</button>
    </div>
    ${d.error ? `<div class="notice">${esc(d.error)}</div>` : ''}
    <div class="ib-msgs">${bubbles}${queued}</div>
    <div class="ib-reply">
      <textarea id="ib-text" rows="4" placeholder="Write a reply to ${esc((t.name || '').split(' ')[0] || 'them')}…" data-limit="1900"></textarea>
      <div class="ib-suggest-note muted small" id="ib-note" hidden></div>
      <div class="row"><span class="counter" id="ib-count"></span><button type="button" id="ib-suggest" title="Writes a reply from the conversation, what we know about ${esc((t.name || '').split(' ')[0] || 'them')}, your Context and the status">Suggest reply</button><button type="button" class="primary" id="ib-send">Send reply</button></div>
      <p class="muted small">Sent from ${esc(t.account_name || 'the account')} on LinkedIn. Outside the sending schedule the reply is queued until the next sending window.</p>
    </div>`;
  const msgs = box.querySelector('.ib-msgs');
  msgs.scrollTop = msgs.scrollHeight;
  const ta = $('#ib-text');
  const count = () => { $('#ib-count').textContent = ta.value.length ? `${ta.value.length} / 1900` : ''; $('#ib-count').classList.toggle('error', ta.value.length > 1900); };
  ta.addEventListener('input', count);
  $('#ib-suggest').addEventListener('click', async () => {
    const btn = $('#ib-suggest');
    if (ta.value.trim() && !confirm('Replace what you have written with a suggested reply?')) return;
    btn.disabled = true; btn.textContent = 'Writing…';
    try {
      const r = await api(`/v3/inbox/${id}/suggest`, { body: {} });
      if (ib.open !== id) return;
      ta.value = r.text;
      count();
      showSuggestNote(r);
      ta.focus();
    } catch (err) { toast(err.message, true); }
    btn.disabled = false; btn.textContent = 'Suggest again';
  });
  $('#ib-send').addEventListener('click', async () => {
    const btn = $('#ib-send');
    btn.disabled = true; btn.textContent = 'Sending…';
    try {
      const r = await api(`/v3/inbox/${id}/reply`, { body: { text: ta.value } });
      toast(r.scheduled ? `Reply scheduled – goes out ${r.scheduledText}` : 'Reply sent');
      await loadInbox();
      await openThread(id);
    } catch (err) {
      toast(err.message, true);
      btn.disabled = false; btn.textContent = 'Send reply';
    }
  });
  box.querySelector('[data-ib-archive]').addEventListener('click', async (e) => {
    try {
      await api(`/v3/inbox/${id}/archive`, { body: { archived: e.currentTarget.dataset.to === 'true' } });
      toast(e.currentTarget.dataset.to === 'true' ? 'Marked as done' : 'Moved back to the inbox');
      ib.open = null;
      box.innerHTML = '<div class="tl-empty">Choose a conversation to read it and reply.</div>';
      loadInbox();
    } catch (err) { toast(err.message, true); }
  });
  box.querySelectorAll('[data-ib-unschedule]').forEach((b) => b.addEventListener('click', async () => {
    try { await api(`/v3/messages/${b.dataset.ibUnschedule}/unschedule`, { body: {} }); await api(`/v3/messages/${b.dataset.ibUnschedule}/discard`, { body: {} }).catch(() => {}); toast('Scheduled reply cancelled'); openThread(id); }
    catch (err) { toast(err.message, true); }
  }));
}
$$('[data-ib-filter]').forEach((b) => b.addEventListener('click', () => {
  ib.filter = b.dataset.ibFilter;
  $$('[data-ib-filter]').forEach((x) => x.classList.toggle('active', x === b));
  ib.threads = []; ib.open = null;
  $('#ib-thread').innerHTML = '<div class="tl-empty">Choose a conversation to read it and reply.</div>';
  loadInbox();
}));
$('#ib-sync').addEventListener('click', async () => {
  const btn = $('#ib-sync');
  btn.disabled = true; btn.textContent = 'Checking…';
  try {
    const r = await api('/v3/inbox/sync', { body: {} });
    toast(r.errors.length ? r.errors[0] : r.replies ? `${r.replies} new ${r.replies === 1 ? 'reply' : 'replies'}` : 'No new replies', !!r.errors.length);
    await loadInbox();
  } catch (err) { toast(err.message, true); }
  btn.disabled = false; btn.textContent = 'Check for replies';
});

const cd = { filter: 'waiting', data: null };
async function loadCooldown() {
  try {
    cd.data = await api('/v3/cooldown');
    for (const [k, n] of Object.entries(cd.data.counts)) { const el = $(`[data-cd-n="${k}"]`); if (el) el.textContent = n ? String(n) : ''; }
    setNavCount('#nav-cooldown-count', cd.data.counts.waiting);
    renderCooldown();
  } catch (err) {
    $('#cd-list').innerHTML = `<div class="tl-empty error">Couldn't load cool down: ${esc(err.message)}</div>`;
  }
}
const CD_STATUS = {
  waiting: (p) => (p.scheduled ? `<span class="chip warn">Scheduled</span> <span class="muted small">goes out ${fmtDateTime(p.scheduled)}</span>` : `<span class="chip neutral">Waiting</span> <span class="muted small">sent ${daysAgo(p.at)}</span>`),
  connected: (p) => `<span class="chip ok">Connected</span> <span class="muted small">${daysAgo(p.left_at)} – now a new contact</span>`,
  replied: (p) => `<span class="chip info">Replied</span> <span class="muted small">${daysAgo(p.left_at)}</span>`,
  released: (p) => `<span class="chip neutral">Taken out</span> <span class="muted small">${daysAgo(p.left_at)}</span>`,
};
function renderCooldown() {
  const d = cd.data;
  const list = cd.filter === 'waiting' ? d.waiting : d.left.filter((p) => p.status === cd.filter);
  if (!list.length) {
    $('#cd-list').innerHTML = `<div class="tl-empty">${{
      waiting: 'Nobody in cool down. Everyone you send a connection request or a message from playdesc ends up here.',
      connected: 'Nobody has accepted a connection request in the last 60 days.',
      replied: 'No replies in the last 60 days.',
      released: 'Nobody taken out by hand in the last 60 days.',
    }[cd.filter]}</div>`;
    return;
  }
  $('#cd-list').innerHTML = `<div class="cd-list">${list.map((p) => `<article class="cd-row">
      ${personPic(p.name, '')}
      <div class="cd-main">
        <div class="cd-top"><span class="pr-name">${tlLink(p.profile_url, esc(p.name || 'Unknown'))}</span>${CD_STATUS[p.status](p)}</div>
        <div class="muted small">${p.mode === 'message' ? 'Message' : 'Connection request'} from ${esc(p.account_name || '')} · ${fmtDate(p.at)}${p.touches > 1 ? ` · ${p.touches} messages sent since ${fmtDate(p.first_at)}` : ''}</div>
        ${p.text ? `<div class="cd-text">${esc(p.text)}</div>` : ''}
      </div>
      <div class="cd-actions">${crmBtn({ name: p.name, profileUrl: p.profile_url })}${p.status === 'waiting' ? `<button type="button" class="small ghost" data-cd-release="${esc(p.key)}" data-name="${esc(p.name || '')}" title="They may show up in the lists again">Take out</button>`
        : p.status === 'replied' && p.thread_id ? `<button type="button" class="small" data-cd-thread="${p.thread_id}">Open in inbox</button>` : ''}</div>
    </article>`).join('')}</div>`;
  $$('[data-cd-release]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm(`Take ${b.dataset.name || 'this person'} out of cool down?\n\nThey may show up in the lists again (Work on today, Profile viewers, Activity, Find new people).`)) return;
    try { await api('/v3/cooldown/release', { body: { key: b.dataset.cdRelease } }); toast('Taken out of cool down'); loadCooldown(); } catch (err) { toast(err.message, true); }
  }));
  $$('[data-cd-thread]').forEach((b) => b.addEventListener('click', async () => {
    ib.filter = 'outreach';
    $$('[data-ib-filter]').forEach((x) => x.classList.toggle('active', x.dataset.ibFilter === 'outreach'));
    showV3Page('inbox');
    openThread(Number(b.dataset.cdThread));
  }));
}
$$('[data-cd-filter]').forEach((b) => b.addEventListener('click', () => {
  cd.filter = b.dataset.cdFilter;
  $$('[data-cd-filter]').forEach((x) => x.classList.toggle('active', x === b));
  if (cd.data) renderCooldown();
}));

// Pages: sources and configuration (admins only), the inbox and cool down (everyone).
const V3_PAGES = {
  inbox: { section: 'page-inbox', load: () => openInbox(), all: true },
  cooldown: { section: 'page-cooldown', load: () => loadCooldown(), all: true },
  flows: { section: 'page-flows', load: () => loadFlows(), all: true },
  watched: { section: 'page-watched', load: () => loadWatched() },
  newcontacts: { section: 'page-newcontacts', load: () => openNewContacts() },
  context: { section: 'page-context', load: () => loadContext() },
  linkedin: { section: 'page-linkedin', load: () => loadLinkedinAccounts() },
  settings: { section: 'page-settings', load: () => { loadSchedule(); loadAiSettings(); loadCrmSettings(); loadClaySettings(); loadMcp(); } },
  webhooks: { section: 'page-webhooks', load: () => loadWebhooks() },
  users: { section: 'page-users', load: () => loadUsers() },
};
/** Highlights the sidebar item and the header for 'home', 'task-<source>' or a setup page. */
function setV3Nav(key) {
  const btn = $(`[data-v3-nav="${key}"]`) || $('[data-v3-nav="home"]');
  $$('[data-v3-nav]').forEach((b) => b.classList.toggle('active', b === btn));
  const sq = btn.querySelector('.sq');
  $('#v3-crumb-sq').className = sq.className;
  $('#v3-crumb-sq').textContent = sq.textContent;
  $('#v3-crumb-label').textContent = btn.lastChild.textContent.trim();
  const isPage = !!V3_PAGES[key];
  $('.v3-main').classList.toggle('wide', isPage);
  $('#v3-pages').hidden = !isPage;
  try { isPage ? sessionStorage.setItem('pd_v3page', key) : sessionStorage.removeItem('pd_v3page'); } catch { /* ignoreras */ }
}
function showV3Page(page) {
  if (page === 'home' || !V3_PAGES[page] || (!V3_PAGES[page].all && state.me.role !== 'admin')) return v3Home();
  const def = V3_PAGES[page];
  const sec = $('#' + def.section);
  $$('#v3-pages > section').forEach((x) => (x.hidden = x !== sec));
  v3.task = null;
  $('#v3-home').hidden = true; $('#v3-task').hidden = true;
  setV3Nav(page);
  window.scrollTo(0, 0);
  def.load();
}
$$('[data-v3-nav]').forEach((b) => b.addEventListener('click', () => {
  const key = b.dataset.v3Nav;
  if (key === 'home') return v3Home();
  if (key.startsWith('task-')) return openV3Task(key.slice(5));
  showV3Page(key);
}));
function critKey(task) { return 'pd_crit_' + task; }
function critWanted(task) {
  try { const v = localStorage.getItem(critKey(task)); return v === null ? true : v === '1'; } catch { return true; }
}
async function showCompanyCriteria(task) {
  const box = $('#v3-crit');
  const first = crit.text === null;
  const text = first ? await loadCompanyCriteria() : crit.text;
  if (v3.task !== task) return;
  if (first && v3.data?.list && !v3.building) renderV3(); // the web-check button and chips depend on the criteria
  const has = !!text.trim();
  const admin = state.me.role === 'admin';
  box.hidden = !has && !admin;
  $('#v3-crit-on').disabled = !has;
  $('#v3-crit-on').checked = has && critWanted(task);
  const lines = text.split('\n').map((l) => l.replace(/^[-*•]\s*/, '').trim()).filter(Boolean);
  $('#v3-crit-info').innerHTML = has
    ? `<span title="${esc(text)}">${esc(lines.slice(0, 2).join(' · ').slice(0, 140))}${lines.length > 2 ? ` · +${lines.length - 2} more` : ''}</span>${admin ? ' · <a href="#" data-v3-go="context">Edit</a>' : ''}`
    : 'No company criteria yet. <a href="#" data-v3-go="context">Add them under Context</a>.';
  bindV3Links();
}
function useCompanyCriteria() { return !$('#v3-crit').hidden && !$('#v3-crit-on').disabled && $('#v3-crit-on').checked; }
$('#v3-crit-on').addEventListener('change', () => {
  try { localStorage.setItem(critKey(v3.task), $('#v3-crit-on').checked ? '1' : '0'); } catch { /* ignoreras */ }
  const d = v3.data;
  if (d && d.list && !!d.list.company_criteria !== $('#v3-crit-on').checked) toast(v3.task === 'discover' || v3.task === 'engaged' ? 'Run the search again to apply this.' : 'Click “Make a new list” to apply this.');
});
async function openV3Task(task) {
  v3.task = task; v3.data = null;
  try { sessionStorage.setItem('pd_v3task', task); } catch { /* ignoreras */ }
  setV3Nav('task-' + task);
  $('#v3-home').hidden = true; $('#v3-task').hidden = false;
  $('#v3-title').textContent = V3_TASKS[task].title;
  $('#v3-sub').textContent = '';
  $('#v3-notice').innerHTML = '';
  $('#v3-list').innerHTML = '<div class="tl-empty">Loading…</div>';
  showV3Level(task);
  showDiscover(task);
  showEngaged(task);
  showCompanyCriteria(task);
  window.scrollTo(0, 0);
  v3.saved = [];
  renderV3Saved();
  showV3ListActions();
  try {
    const keep = openListPref(task);
    let d;
    if (keep) {
      try { d = await api(`/v3/today?source=${task}&list=${keep}`); } catch { setOpenListPref(task, null); }
    }
    if (!d) d = await api('/v3/today?source=' + task);
    if (v3.task !== task) return;
    v3.data = d;
    v3.saved = d.saved || [];
    renderV3Saved();
    showV3ListActions();
    if (!d.list && v3.saved.length) { $('#v3-list').innerHTML = `<div class="tl-empty">Open one of your saved lists above, or ${task === 'discover' ? 'search again' : 'click <strong>Make a new list</strong>'}.</div>`; return; }
    if (!d.list && task === 'discover') { $('#v3-list').innerHTML = '<div class="tl-empty">Check who to search for above and click <strong>Search LinkedIn</strong>.</div>'; return; }
    if (!d.list) return buildV3List();
    renderV3();
  } catch (err) { $('#v3-list').innerHTML = `<div class="tl-empty error">${esc(err.message)}</div>`; }
}
// ---------- Saved lists ----------
const openListPref = (task) => { try { return Number(localStorage.getItem('pd_v3list:' + task)) || null; } catch { return null; } };
function setOpenListPref(task, id) {
  try { if (id) localStorage.setItem('pd_v3list:' + task, String(id)); else localStorage.removeItem('pd_v3list:' + task); } catch { /* ignoreras */ }
}
function showV3ListActions() {
  const list = v3.data && v3.data.list;
  $('#v3-save').hidden = !list;
  $('#v3-delete').hidden = !list;
  if (!list) return;
  $('#v3-save').textContent = list.saved_at ? '✓ Saved' : '💾 Save list';
  $('#v3-save').title = list.saved_at ? 'Saved – click to rename' : 'Keep this list until you delete it – reopen it later without searching again';
}
function renderV3Saved() {
  const box = $('#v3-saved');
  const saved = v3.saved || [];
  box.hidden = !saved.length;
  if (!saved.length) { box.innerHTML = ''; return; }
  const current = v3.data && v3.data.list ? v3.data.list.id : null;
  box.innerHTML = `<div class="v3-saved-head"><strong>Saved lists</strong> <span class="muted small">Kept until you delete them – opening one doesn't search again.</span></div>`
    + saved.map((l) => {
      const done = Math.min(l.total, (l.sent || 0) + (l.dismissed || 0));
      const left = Math.max(0, l.total - done);
      return `<div class="v3-saved-row${l.id === current ? ' is-current' : ''}">
        <button type="button" class="link v3-saved-name" data-v3-open-list="${l.id}">${esc(l.name || `List from ${fmtDateTime(l.created_at)}`)}</button>
        <span class="muted small">${fmtDateTime(l.created_at)} · ${l.total} ${l.total === 1 ? 'person' : 'people'} · ${left ? `${left} left` : 'all done ✓'}</span>
        <span class="v3-saved-btns">${l.id === current ? '<span class="chip info">Open</span>' : `<button type="button" class="small" data-v3-open-list="${l.id}">Open</button>`}
        <button type="button" class="small danger" data-v3-del-list="${l.id}">Delete</button></span>
      </div>`;
    }).join('');
}
async function openSavedList(id) {
  const task = v3.task;
  $('#v3-list').innerHTML = '<div class="tl-empty">Loading…</div>';
  try {
    const d = await api(`/v3/today?source=${task}&list=${id}`);
    if (v3.task !== task) return;
    setOpenListPref(task, id);
    v3.data = d;
    v3.saved = d.saved || v3.saved;
    $('#v3-notice').innerHTML = '';
    renderV3();
    renderV3Saved();
    window.scrollTo(0, 0);
  } catch (err) { toast(err.message, true); }
}
async function saveV3List() {
  const list = v3.data && v3.data.list;
  if (!list) return;
  const fallback = list.name || (v3.task === 'discover' && discoverPrompt() ? discoverPrompt().slice(0, 80) : `${V3_TASKS[v3.task].title} – ${fmtDateTime(list.created_at)}`);
  const name = window.prompt(list.saved_at ? 'Rename the list' : 'Name the list', fallback);
  if (name === null) return;
  try {
    const r = await api(`/v3/today/lists/${list.id}/save`, { method: 'PUT', body: { name: name.trim() || fallback } });
    v3.data.list = { ...list, ...r.list };
    v3.saved = r.saved || [];
    setOpenListPref(v3.task, list.id);
    renderV3();
    renderV3Saved();
    toast(list.saved_at ? 'Renamed.' : 'Saved – find it under Saved lists until you delete it.');
  } catch (err) { toast(err.message, true); }
}
async function deleteV3List(id) {
  const isOpen = v3.data && v3.data.list && v3.data.list.id === id;
  const entry = (v3.saved || []).find((l) => l.id === id);
  const name = entry ? (entry.name || 'this list') : 'this list';
  if (!window.confirm(`Delete ${entry && entry.name ? `“${name}”` : name}? Unsent drafts on it are discarded. Messages already sent stay in Cool down and the Inbox.`)) return;
  try {
    const r = await api(`/v3/today/lists/${id}?source=${v3.task}`, { method: 'DELETE' });
    v3.saved = r.saved || [];
    if (openListPref(v3.task) === id) setOpenListPref(v3.task, null);
    if (isOpen) {
      v3.data = { ...v3.data, list: null, items: [] };
      $('#v3-sub').textContent = '';
      $('#v3-bulk').hidden = true;
      setV3Step(1);
      $('#v3-list').innerHTML = `<div class="tl-empty">The list was deleted. ${v3.saved.length ? `Open a saved list above, or ${v3.task === 'discover' ? 'search again' : 'click <strong>Make a new list</strong>'}` : v3.task === 'discover' ? 'Search again above' : 'Click <strong>Make a new list</strong> for a new one'}.</div>`;
    }
    showV3ListActions();
    renderV3Saved();
    toast('List deleted.');
  } catch (err) { toast(err.message, true); }
}
$('#v3-save').addEventListener('click', saveV3List);
$('#v3-delete').addEventListener('click', () => { if (v3.data && v3.data.list) deleteV3List(v3.data.list.id); });
$('#v3-saved').addEventListener('click', (e) => {
  const open = e.target.closest('[data-v3-open-list]');
  if (open) { e.preventDefault(); openSavedList(Number(open.dataset.v3OpenList)); return; }
  const del = e.target.closest('[data-v3-del-list]');
  if (del) { e.preventDefault(); deleteV3List(Number(del.dataset.v3DelList)); }
});
async function buildV3List({ scan = false } = {}) {
  if (v3.building) return;
  const task = v3.task;
  v3.building = true;
  $('#v3-refresh').disabled = true;
  $('#v3-bulk').hidden = true;
  setV3Step(1);
  $('#v3-sub').textContent = '';
  $('#v3-notice').innerHTML = '';
  $('#v3-list').innerHTML = task === 'discover' && discoverVia() === 'clay'
    ? '<div class="v3-thinking"><span class="spinner"></span><div><strong>Searching Clay\'s people database…</strong><div class="muted small">The AI turns your request into a Clay search, we leave out people you already know, and the AI picks the ones who best fit your Context. This takes up to a minute.</div></div></div>'
    : task === 'discover'
    ? '<div class="v3-thinking"><span class="spinner"></span><div><strong>Searching LinkedIn…</strong><div class="muted small">We search for each job title, leave out people you already know, and the AI picks the ones who best fit your Context. This takes up to a minute.</div></div></div>'
    : `<div class="v3-thinking"><span class="spinner"></span><div><strong>Going through everything we know…</strong><div class="muted small">First the AI judges new activity and profile viewers against your Context, then it picks the people most worth your time. This takes up to a minute.</div></div></div>`;
  try {
    if (task === 'engaged') {
      // Search LinkedIn posts first (when asked, or when the last search is more than 12 hours old), then pick people.
      const st = v3.engaged || {};
      const topics = engagedTopics();
      const stale = !st.scannedAt || Date.now() - new Date(st.scannedAt).getTime() > 12 * 3600e3 || topics.join('\n') !== (st.topics || []).join('\n');
      if (scan || stale) {
        $('#v3-list').innerHTML = '<div class="v3-thinking"><span class="spinner"></span><div><strong>Searching LinkedIn posts from the last 30 days…</strong><div class="muted small">We search each topic, the AI judges which posts relate to your Context, and we look at who wrote, commented on and reacted to them. This takes up to a minute.</div></div></div>';
        const r = await api('/v3/engaged/scan', { body: { topics: topics.length ? topics : undefined } });
        showEngagedStatus(r);
        if (!engagedTopics().length) $('#v3-engaged-topics').value = (r.topics || []).join('\n');
        if (r.error && !r.saved) toast(`Part of the LinkedIn search failed: ${r.error}`, true);
      }
      if (v3.task !== task) return;
      $('#v3-list').innerHTML = '<div class="v3-thinking"><span class="spinner"></span><div><strong>Picking the people most worth your time…</strong><div class="muted small">The AI reads what each person did and writes why it matters to you.</div></div></div>';
    }
    const d = await api('/v3/today/build', { body: { source: task, prompt: task === 'discover' ? discoverPrompt() : undefined, companyCriteria: useCompanyCriteria(), via: task === 'discover' ? discoverVia() : undefined } });
    if (task === 'discover') { if (d.via === 'clay') showClayUsed(d.clayQuery); else showDiscoverUsed(d.criteria); }
    if (v3.task === task) {
      setOpenListPref(task, null);
      v3.data = d;
      v3.saved = d.saved || v3.saved;
      renderV3();
      renderV3Saved();
      $('#v3-notice').innerHTML = scoringNotice(d.scoring);
    }
  } catch (err) {
    if (v3.task === task) {
      $('#v3-list').innerHTML = `<div class="tl-empty error">${esc(err.message)}${/AI provider|Settings/.test(err.message) ? (state.me.role === 'admin' ? ' <a href="#" data-v3-go="settings">Open Settings</a>' : ' Ask an admin to connect the AI.') : ''}</div>`;
      bindV3Links();
    }
  }
  v3.building = false;
  $('#v3-refresh').disabled = false;
}
function setV3Step(n) {
  $$('.v3-steps li').forEach((li) => { const s = Number(li.dataset.step); li.classList.toggle('done', s < n); li.classList.toggle('current', s === n); });
}
function renderV3() {
  const d = v3.data;
  showV3ListActions();
  if (!d || !d.list) return;
  const items = d.items;
  const drafts = items.filter((i) => i.draft).length;
  const sent = items.filter((i) => i.sent).length;
  const todo = items.filter((i) => !i.draft && !i.sent);
  setV3Step(!items.length ? 1 : todo.length === items.length ? 1 : drafts ? 3 : sent === items.length ? 3 : 2);
  $('#v3-sub').textContent = (d.list.saved_at ? `💾 ${d.list.name || 'Saved list'} · ` : '') + (items.length
    ? `${items.length} ${items.length === 1 ? 'person' : 'people'} picked from ${d.list.candidate_count} ${d.list.source === 'discover' ? (d.via === 'clay' ? 'found in Clay' : 'found on LinkedIn') : d.list.source === 'engaged' ? 'engaged in your topics' : 'with signals'} · made ${fmtDateTime(d.list.created_at)}${d.list.company_criteria ? ' · filtered by your company criteria' : ''}${d.list.provider === 'fallback' ? ' (AI ranking failed – sorted by signal score)' : ''} · ${sent} sent`
    : `Made ${fmtDateTime(d.list.created_at)}`);
  const unchecked = crit.text ? items.filter((i) => !(i.research && i.research.criteriaCurrent && i.research.status !== 'failed')).length : 0;
  $('#v3-bulk').hidden = !todo.length && !unchecked;
  $('#v3-write-all').hidden = !todo.length;
  $('#v3-check').hidden = !unchecked;
  $('#v3-check').disabled = v3.checking;
  $('#v3-check').textContent = `🔎 Check company signals on the web (${unchecked})`;
  $('#v3-write-all').textContent = `Write messages to ${todo.length === items.length ? 'all' : 'the remaining'} ${todo.length}`;
  $('#v3-write-all').disabled = v3.writing;
  if (!items.length) {
    const why = v3.task === 'viewers' ? viewersEmptyText(v3.data?.scoring?.viewers) : null;
    $('#v3-list').innerHTML = `<div class="tl-empty">${esc(why || (state.me.role === 'admin' ? V3_TASKS[v3.task].empty : 'Nobody stands out right now. Try again later – new signals come in during the day.'))}</div>`;
    return;
  }
  const accounts = d.accounts || [];
  const open = items.filter((i) => !i.sent);
  const done = items.filter((i) => i.sent);
  $('#v3-list').innerHTML = open.map((it) => v3Card(it, accounts)).join('')
    + (done.length ? `<h3 class="v3-sent-head">Moved to Cool down (${done.length}) <a href="#" data-v3-go="cooldown" class="small">See everyone in cool down</a></h3>${done.map((it) => v3Card(it, accounts)).join('')}` : '');
  bindV3Events();
}
const V3_SIGNAL_ICON = { engagement: '🔥', activity: '💬', viewer: '👀', company: '⚡', new_contact: '🤝' };
function v3Card(it, accounts) {
  const connectedIds = new Set(it.accounts.map((a) => a.id));
  const mine = (state.me.linkedin?.accounts || []).map((a) => a.id);
  const chosen = v3.open[it.id] || (it.draft && it.draft.sender_account_id)
    || it.accounts.find((a) => mine.includes(a.id))?.id || mine.find((id) => accounts.some((a) => a.id === id))
    || it.accounts[0]?.id || accounts[0]?.id;
  const isConnected = connectedIds.has(chosen);
  const senderSelect = accounts.length > 1 ? `<select data-v3-sender="${it.id}" title="Send from">${accounts.map((a) => `<option value="${esc(a.id)}" ${a.id === chosen ? 'selected' : ''}>From ${esc(a.name)}${connectedIds.has(a.id) ? ' (connected)' : ''}</option>`).join('')}</select>` : '';
  const [fn, ...rest] = (it.name || '?').split(' ');
  const pic = it.picture ? `<img class="v3-pic" src="${esc(it.picture)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : avatar(fn, rest.join(' '));
  const signals = it.signals.map((s) => `<li>${V3_SIGNAL_ICON[s.type] || '•'} <strong>${esc(s.title)}</strong>${s.at ? ` <span class="muted">· ${fmtDate(s.at)}</span>` : ''}${s.text ? `<div class="v3-quote">${esc(s.text)}</div>` : ''}${s.url ? ` ${tlLink(s.url, 'View on LinkedIn')}` : ''}</li>`).join('');
  const dr = it.draft;
  const draft = dr ? `<div class="v3-draft">
      <div class="pr-draft-head">${dr.mode === 'message' ? 'LinkedIn message' : 'Connection request note'} from ${esc(dr.sender_account_name || '')}<span>${dr.provider === 'chatgpt' ? 'Written by ChatGPT' : dr.provider === 'mock' ? 'Test mode' : 'Written by Claude'}</span></div>
      ${dr.history_note ? `<div class="v3-history-note">🗂 ${esc(dr.history_note)}</div>` : ''}
      <textarea rows="${dr.mode === 'message' ? 6 : 4}" data-v3-text="${dr.id}" data-sender="${esc(dr.sender_account_id || '')}" data-mode="${dr.mode}" data-limit="${dr.mode === 'invite' ? noteMaxFor(dr.sender_account_id) : 1900}">${esc(dr.text)}</textarea>
      <div class="counter" data-v3-count="${dr.id}"></div>
      ${dr.error ? `<div class="small error">Last attempt failed: ${esc(dr.error)}</div>` : ''}
      <div class="row"><button class="primary" data-v3-send="${dr.id}" data-mode="${dr.mode}">${dr.mode === 'message' ? 'Send message' : 'Send connection request'}</button>
        <button class="small" data-v3-gen="${it.id}">Rewrite</button><button class="small danger" data-v3-discard="${dr.id}">Discard</button></div>
    </div>` : '';
  const kind = it.sent?.mode === 'message' ? 'Message' : 'Connection request';
  const sent = !it.sent ? '' : it.sent.status === 'scheduled'
    ? `<div class="pr-sent is-scheduled"><span class="chip warn">${kind} scheduled</span> <span class="muted">goes out ${fmtDateTime(it.sent.scheduled_for)} from ${esc(it.sent.sender_account_name || '')} (outside the sending schedule now)</span> <button type="button" class="small ghost" data-v3-unschedule="${it.sent.id}">Cancel &amp; edit</button><div class="txt">${esc(it.sent.text)}</div></div>`
    : `<div class="pr-sent"><span class="chip ok">${kind} sent</span> <span class="muted">${fmtDateTime(it.sent.sent_at)} from ${esc(it.sent.sender_account_name || '')} · now in <a href="#" data-v3-go="cooldown">Cool down</a> until they ${it.sent.mode === 'message' ? 'reply' : 'connect or reply'}</span><div class="txt">${esc(it.sent.text)}</div></div>`;
  return `<article class="v3-card${it.sent ? ' is-sent' : ''}" data-v3-item="${it.id}">
    <div class="v3-card-head">
      <div class="v3-rank">${it.rank}</div>
      ${pic}
      <div class="v3-who">
        <div class="pr-name">${tlLink(it.profile_url, esc(it.name || 'Unknown'))}</div>
        <div class="pr-title">${esc(it.headline || '')}${it.company && !String(it.headline || '').includes(it.company) ? ` · ${esc(it.company)}` : ''}</div>
        <div class="pr-meta">${it.accounts.length ? [...new Set(it.accounts.map((a) => a.name))].map((n) => `<span class="chip info">Connected to ${esc(n)}</span>`).join('') : '<span class="chip neutral">Not connected</span>'}${contactBits(it.contact)}${fitChip(it.research)}</div>
      </div>
      <div class="pr-score ${scoreClass(it.priority)}" style="--p:${Math.max(0, Math.min(100, Number(it.priority) || 0))}" title="Priority (0–100)">${it.priority}</div>
    </div>
    ${it.did ? `<div class="v3-reason"><div class="v3-did"><span class="v3-label">What they did</span>${esc(it.did)}</div>
    <div class="v3-why"><span class="v3-label">Why it's relevant to you</span>${esc(it.why)}${it.approach ? `<div class="muted small">Approach: ${esc(it.approach)}</div>` : ''}</div></div>`
    : `<div class="v3-why"><span class="v3-label">Why now</span>${esc(it.why)}${it.approach ? `<div class="muted small">Approach: ${esc(it.approach)}</div>` : ''}</div>`}
    <div class="v3-tools">
      <details class="v3-signals"><summary>${it.signals.length} ${it.signals.length === 1 ? 'signal' : 'signals'}</summary><ul>${signals}</ul></details>
      ${researchBlock(it)}
      ${crmBtn({ name: it.name, profileUrl: it.profile_url, company: it.company, headline: it.headline })}
      ${dr || it.sent || flowActive(it) ? '' : `<div class="pr-actions">${senderSelect}<button class="small primary" data-v3-gen="${it.id}">${isConnected ? 'Write message' : 'Write connection request'}</button><button class="small ghost" data-v3-dismiss="${it.id}" title="Remove from the list for 30 days">Not now</button></div>`}
    </div>
    ${draft}${sent}
    ${v3FlowBlock(it)}
  </article>`;
}
function fmtDate(s) { const d = new Date(s); return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }); }

// ---------------- Web research on a person (ChatGPT with web search) ----------------
const safeUrl = (u) => (/^https?:\/\//i.test(String(u || '')) ? String(u) : '');
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
const CRIT_MARK = { met: '✓', not_met: '✗', unclear: '?' };
const FIT = { strong: ['ok', '✓ Meets your company criteria'], partial: ['warn', '◐ Partly meets your company criteria'], weak: ['bad', '✗ Does not meet your company criteria'], unknown: ['neutral', '? Too little on the web to tell'] };
/** A chip with the web check against the company criteria (only when it was made against the current criteria, unless always). */
function fitChip(r, { always = false } = {}) {
  const cc = r && r.status === 'completed' ? r.result?.criteria_check : null;
  if (!cc || !FIT[cc.overall] || (!always && !r.criteriaCurrent)) return '';
  const items = cc.items || [];
  const met = items.filter((c) => c.status === 'met').length;
  return `<span class="chip fit-chip ${FIT[cc.overall][0]}" title="${esc(cc.summary || '')}">${FIT[cc.overall][1]}${items.length ? ` · ${met}/${items.length}` : ''}</span>`;
}
function researchBlock(it) {
  const r = it.research;
  const company = it.company || '';
  const who = `${(it.name || 'them').split(' ')[0]}${company ? ` and ${company}` : ''}`;
  let inner;
  if (!r) {
    inner = `<button class="small" data-v3-research="${it.id}" title="ChatGPT searches the web for news about the person and company that relate to your Context${crit.text ? ', and for signals that the company meets your company criteria' : ''}">🔎 Research ${esc(who)} on the web</button>`;
  } else if (r.status === 'running') {
    inner = `<div class="v3-research-wait"><span class="spinner"></span> Researching ${esc(who)} on the web… <span class="muted small">usually 1–3 minutes – you can keep working</span></div>`;
  } else if (r.status === 'failed') {
    inner = `<div class="small error">Research failed: ${esc(r.error || 'unknown error')}</div><button class="small" data-v3-research="${it.id}">Try again</button>`;
  } else {
    const x = r.result || {};
    const conf = x.identity?.confidence;
    const confChip = conf === 'high' ? '' : `<span class="chip ${conf === 'low' ? 'bad' : 'warn'}" title="${esc(x.identity?.note || '')}">${conf === 'low' ? 'Not sure it\'s the right person' : 'Probably the right person'}</span>`;
    const findings = (x.findings || []).map((f) => {
      const url = safeUrl(f.source_url);
      return `<li><strong>${esc(f.title)}</strong>${f.date ? ` <span class="muted small">· ${esc(f.date)}</span>` : ''} <span class="chip neutral">${f.about === 'person' ? 'Person' : 'Company'}</span>
        ${f.detail ? `<div>${esc(f.detail)}</div>` : ''}${f.relevance ? `<div class="v3-research-rel">↳ ${esc(f.relevance)}</div>` : ''}
        ${url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer" class="small">${esc(hostOf(url) || 'Source')} ↗</a>` : ''}</li>`;
    }).join('');
    const openers = (x.openers || []).map((o) => `<li>${esc(o)}</li>`).join('');
    const cc = x.criteria_check;
    const ccItems = (cc?.items || []).map((c) => {
      const url = safeUrl(c.source_url);
      return `<li class="crit-${esc(c.status)}"><span class="crit-mark">${CRIT_MARK[c.status] || '?'}</span><div><strong>${esc(c.criterion)}</strong>${c.evidence ? ` – ${esc(c.evidence)}` : ''}
        ${url ? ` <a href="${esc(url)}" target="_blank" rel="noopener noreferrer" class="small">${esc(hostOf(url) || 'Source')} ↗</a>` : ''}</div></li>`;
    }).join('');
    const ccBlock = cc ? `<div class="v3-label">Company criteria – signals on the web</div>
        <div class="v3-crit-check">${fitChip(r, { always: true })}${cc.summary ? ` <span>${esc(cc.summary)}</span>` : ''}
        ${ccItems ? `<ul class="v3-crit-list">${ccItems}</ul>` : ''}
        ${!r.criteriaCurrent ? '<p class="muted small">Your company criteria have changed since this check. Click <strong>Research again</strong> to check against the new ones.</p>' : ''}</div>` : '';
    const sources = (r.sources || []).filter((s) => safeUrl(s.url) && !(x.findings || []).some((f) => f.source_url === s.url)).slice(0, 6)
      .map((s) => `<a href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">${esc(s.title || hostOf(s.url))}</a>`).join(' · ');
    inner = `<details class="v3-research-done" ${v3.researchOpen[it.id] === false ? '' : 'open'} data-v3-research-toggle="${it.id}">
        <summary><strong>Web research</strong> <span class="muted small">${fmtDateTime(r.finishedAt || r.createdAt)}${r.provider === 'mock' ? ' · test mode' : ''}</span> ${confChip}</summary>
        ${x.summary ? `<p>${esc(x.summary)}</p>` : ''}
        ${x.company?.what_they_do ? `<p class="small"><strong>${esc(x.company.name || company || 'Company')}</strong>${safeUrl(x.company.website) ? ` (<a href="${esc(x.company.website)}" target="_blank" rel="noopener noreferrer">${esc(hostOf(x.company.website))}</a>)` : ''}: ${esc(x.company.what_they_do)}</p>` : ''}
        ${ccBlock}
        ${findings ? `<div class="v3-label">Found</div><ul class="v3-research-list">${findings}</ul>` : '<p class="muted small">Nothing relevant found.</p>'}
        ${openers ? `<div class="v3-label">Ways to open the conversation</div><ul class="v3-research-openers">${openers}</ul>` : ''}
        ${sources ? `<div class="muted small">More sources: ${sources}</div>` : ''}
        <div class="row">${it.draft ? `<button class="small primary" data-v3-gen="${it.id}">Rewrite the message using this</button>` : '<span class="muted small">Used automatically when you write the message.</span>'}
          <button class="small" data-v3-research="${it.id}">Research again</button></div>
      </details>`;
  }
  return `<div class="v3-research" id="v3-research-${it.id}">${inner}</div>`;
}
function bindResearch(root = document) {
  $$('[data-v3-research]', root).forEach((b) => b.addEventListener('click', async () => {
    const id = Number(b.dataset.v3Research);
    b.disabled = true;
    try {
      const r = await api(`/v3/today/items/${id}/research`, { body: {} });
      updateResearch(id, r);
    } catch (err) { toast(err.message, true); b.disabled = false; }
  }));
  $$('[data-v3-research-toggle]', root).forEach((d) => d.addEventListener('toggle', () => { v3.researchOpen[d.dataset.v3ResearchToggle] = d.open; }));
  $$('[data-v3-gen]', root).forEach((b) => {
    if (b.dataset.bound) return;
    b.dataset.bound = '1';
    b.addEventListener('click', async () => {
      b.disabled = true; b.textContent = 'Writing…';
      try { await v3Generate(b.dataset.v3Gen); } catch (err) { toast(err.message, true); }
      reloadV3().catch((err) => toast(err.message, true));
    });
  });
}
/** Puts a research state on its card without re-rendering the card (keeps unsaved edits), and polls while it runs. */
function updateResearch(itemId, r) {
  const it = v3.data?.items.find((i) => i.id === itemId);
  if (!it) return;
  it.research = r;
  if (r.status === 'completed' && r.criteria !== undefined) r.criteriaCurrent = !!crit.text && r.criteria === crit.text;
  const el = document.getElementById(`v3-research-${itemId}`);
  if (el) {
    el.outerHTML = researchBlock(it);
    bindResearch(document.getElementById(`v3-research-${itemId}`));
  }
  const meta = document.querySelector(`[data-v3-item="${itemId}"] .pr-meta`);
  if (meta) {
    meta.querySelectorAll('.fit-chip').forEach((c) => c.remove());
    meta.insertAdjacentHTML('beforeend', fitChip(r));
  }
  if (r.status === 'running') pollResearch(itemId, r.id);
  if (r.status === 'completed' && v3.researchPolling.has(itemId)) toast(`Research on ${it.name} is ready`);
  if (r.status !== 'running') v3.researchPolling.delete(itemId);
}
function pollResearch(itemId, researchId) {
  if (v3.researchPolling.has(itemId)) return;
  v3.researchPolling.add(itemId);
  const tick = async () => {
    if (!v3.researchPolling.has(itemId)) return;
    if (!v3.data?.items.some((i) => i.id === itemId)) { v3.researchPolling.delete(itemId); return; }
    try {
      const r = await api(`/v3/research/${researchId}`);
      if (r.status !== 'running') { updateResearch(itemId, r); return; }
    } catch { /* try again */ }
    setTimeout(tick, 5000);
  };
  setTimeout(tick, 5000);
}
// ---------------- Starting an outreach flow from a list card (only for people the flow's sender is connected to) ----------------
const flowActive = (it) => !!(it.flow && !['done', 'replied'].includes(it.flow.status));
/** Flows whose sending account the person is connected to. */
function flowsFor(it) {
  const ids = new Set(it.accounts.map((a) => a.id));
  const names = new Set(it.accounts.map((a) => String(a.name || '').toLowerCase()));
  return (v3.data?.flows || []).filter((f) => ids.has(f.sender_account_id) || names.has(String(f.sender_account_name || '').toLowerCase()));
}
/** When we last messaged each other on LinkedIn, and a 👍 if they reacted to one of our own posts. */
function contactBits(c, { compact = false } = {}) {
  if (!c) return '';
  const lc = c.lastContact;
  const last = lc
    ? `<span class="contact-last" title="Last LinkedIn message ${esc(fmtDateTime(lc.at))}, from ${lc.fromMe ? `you${lc.account ? ` (${esc(lc.account)})` : ''}` : 'them'}">💬 ${compact ? '' : 'Last message '}${fmtDate(lc.at)} · ${lc.fromMe ? 'from you' : 'from them'}</span>`
    : (compact ? '' : '<span class="contact-last none">💬 No LinkedIn messages yet</span>');
  const lk = c.likes;
  const like = lk
    ? `<span class="like-badge" title="${esc(`Liked ${lk.count === 1 ? 'one of your posts' : `${lk.count} of your posts`}: ${lk.posts.map((x) => `“${x.text || 'post'}”${x.at ? ` (${fmtDate(x.at)})` : ''}`).join(', ')}`)}">👍${compact ? (lk.count > 1 ? `<span>${lk.count}</span>` : '') : `<span>Liked ${lk.count === 1 ? 'your post' : `${lk.count} of your posts`}</span>`}</span>`
    : '';
  return `<span class="contact-bits">${like}${last}</span>`;
}
function v3FlowBlock(it) {
  const p = it.flow;
  if (!p) {
    if (it.draft || it.sent || !it.accounts.length) return `<div id="v3-flow-${it.id}"></div>`;
    const fs = flowsFor(it);
    if (!fs.length) return `<div id="v3-flow-${it.id}"></div>`;
    return `<div id="v3-flow-${it.id}" class="v3-flow-start"><select data-v3-flow-start="${it.id}" aria-label="Start an outreach flow"><option value="">▶ Start outreach flow…</option>${fs.map((f) => `<option value="${f.id}">${esc(f.name)} – from ${esc(f.sender_account_name)}</option>`).join('')}</select></div>`;
  }
  const ed = flEditable(p);
  const status = (FL_STATUS[p.status] || FL_STATUS.new)(p);
  const box = (n, text, label, rows) => (ed
    ? `<label class="fl-msg"><span class="v3-label">${label}</span><textarea rows="${rows}" data-v3-flow-text="${it.id}" data-n="${n}" maxlength="1900">${esc(text || '')}</textarea></label>`
    : `<div class="fl-msg"><span class="v3-label">${label}</span><div class="txt">${text ? esc(text) : '<span class="muted">– no message 2 –</span>'}</div></div>`);
  return `<div id="v3-flow-${it.id}" class="v3-flow">
    <div class="v3-flow-head"><span class="v3-label">Outreach flow · ${esc(p.flow_name || '')}</span>${status}</div>
    ${p.history_note ? `<div class="v3-history-note">🗂 ${esc(p.history_note)}</div>` : ''}
    ${p.message1 || !ed ? `${box(1, p.message1, 'Message 1', 5)}${box(2, p.message2, `Message 2 – after ${p.followup_days || '?'} days, only if no reply${ed ? ' (leave empty for none)' : ''}`, 3)}` : ''}
    ${ed ? `<div class="pr-actions">${p.message1 ? `<button class="small primary" data-v3-flow-approve="${it.id}">Approve &amp; send</button>` : ''}<button class="small${p.message1 ? '' : ' primary'}" data-v3-flow-gen="${it.id}">${p.message1 ? 'Write again' : 'Write suggestion'}</button><button class="small ghost" data-v3-flow-drop="${it.id}">Take out of the flow</button></div>` : ''}
  </div>`;
}
function v3FlowUpdate(it, person) {
  it.flow = person ? { ...(it.flow || {}), ...person } : null;
  // Unsaved edits in other flow boxes are kept when the list is redrawn.
  for (const x of v3.data?.items || []) {
    if (x === it || !x.flow) continue;
    const t = $$(`[data-v3-flow-text="${x.id}"]`);
    for (const el of t) x.flow[el.dataset.n === '1' ? 'message1' : 'message2'] = el.value;
  }
  renderV3();
}
function bindV3Flows() {
  const itemOf = (el, attr) => v3.data?.items.find((i) => i.id === Number(el.dataset[attr]));
  const once = (el) => { if (el.dataset.bound) return false; el.dataset.bound = '1'; return true; };
  $$('[data-v3-flow-start]').forEach((sel) => { if (!once(sel)) return; sel.addEventListener('change', async () => {
    const it = itemOf(sel, 'v3FlowStart');
    const flowId = Number(sel.value);
    if (!it || !flowId) return;
    const f = v3.data.flows.find((x) => x.id === flowId);
    sel.outerHTML = `<div class="v3-thinking small"><span class="spinner"></span> Reading your conversation with ${esc(String(it.name || '').split(' ')[0])} and writing the messages for “${esc(f?.name || '')}”…</div>`;
    try {
      const { person } = await api(`/v3/flows/${flowId}/from-item`, { body: { itemId: it.id } });
      v3FlowUpdate(it, { ...person, flow_id: flowId, flow_name: f?.name, followup_days: f?.followup_days });
    } catch (err) { toast(err.message, true); v3FlowUpdate(it, null); }
  }); });
  const texts = (id) => {
    const t = $$(`[data-v3-flow-text="${id}"]`);
    return { message1: t.find((x) => x.dataset.n === '1')?.value ?? '', message2: t.find((x) => x.dataset.n === '2')?.value ?? '' };
  };
  $$('[data-v3-flow-approve]').forEach((b) => { if (!once(b)) return; b.addEventListener('click', async () => {
    const it = itemOf(b, 'v3FlowApprove');
    b.disabled = true; b.textContent = 'Sending…';
    try {
      const { person } = await api(`/v3/flows/${it.flow.flow_id}/people/${it.flow.id}/approve`, { body: texts(it.id) });
      v3FlowUpdate(it, person);
      const d = await api(`/v3/flows/${it.flow.flow_id}/send`, { body: {} });
      const now = d.people.find((x) => x.id === it.flow.id);
      if (now) v3FlowUpdate(it, now);
      if (d.sent && !d.sent.open) toast('Outside the sending schedule – message 1 goes out when it opens.');
    } catch (err) { toast(err.message, true); b.disabled = false; b.textContent = 'Approve & send'; }
  }); });
  $$('[data-v3-flow-gen]').forEach((b) => { if (!once(b)) return; b.addEventListener('click', async () => {
    const it = itemOf(b, 'v3FlowGen');
    if (it.flow.message1 && !confirm('Replace both messages with a new suggestion?')) return;
    b.disabled = true; b.textContent = 'Writing…';
    try { v3FlowUpdate(it, (await api(`/v3/flows/${it.flow.flow_id}/people/${it.flow.id}/generate`, { body: {} })).person); } catch (err) { toast(err.message, true); b.disabled = false; }
  }); });
  $$('[data-v3-flow-drop]').forEach((b) => { if (!once(b)) return; b.addEventListener('click', async () => {
    const it = itemOf(b, 'v3FlowDrop');
    try { await api(`/v3/flows/${it.flow.flow_id}/people/${it.flow.id}`, { method: 'DELETE' }); v3FlowUpdate(it, null); } catch (err) { toast(err.message, true); }
  }); });
}
function bindV3Links() {
  $$('[data-v3-go]').forEach((a) => { if (a.dataset.bound) return; a.dataset.bound = '1'; a.addEventListener('click', (e) => { e.preventDefault(); showV3Page(a.dataset.v3Go); }); });
}
async function v3Generate(itemId) {
  const sel = $(`[data-v3-sender="${itemId}"]`);
  await api(`/v3/today/items/${itemId}/generate`, { body: { senderAccountId: sel ? sel.value : (v3.open[itemId] || null) } });
}
async function reloadV3() {
  if (!v3.data || !v3.data.list) return;
  const task = v3.task;
  const d = await api(`/v3/today?source=${task}&list=${v3.data.list.id}`);
  if (v3.task === task) { v3.data = d; renderV3(); }
}
function bindV3Events() {
  bindV3Links();
  bindV3Flows();
  $$('[data-v3-sender]').forEach((s) => s.addEventListener('change', () => { v3.open[s.dataset.v3Sender] = s.value; renderV3(); }));
  bindResearch();
  for (const it of v3.data?.items || []) if (it.research?.status === 'running') pollResearch(it.id, it.research.id);
  $$('[data-v3-dismiss]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    try { await api(`/v3/today/items/${b.dataset.v3Dismiss}/dismiss`, { body: {} }); } catch (err) { toast(err.message, true); }
    reloadV3().catch((err) => toast(err.message, true));
  }));
  $$('[data-v3-text]').forEach((ta) => {
    const counter = $(`[data-v3-count="${ta.dataset.v3Text}"]`);
    const upd = () => { const n = ta.value.length; const lim = Number(ta.dataset.limit); counter.textContent = `${n} / ${lim}`; counter.classList.toggle('over', n > lim); };
    ta.addEventListener('input', upd); upd();
  });
  $$('[data-v3-send]').forEach((b) => b.addEventListener('click', async () => {
    const id = b.dataset.v3Send;
    const text = $(`[data-v3-text="${id}"]`).value;
    if (!confirm(`${b.textContent}?`)) return;
    b.disabled = true; b.textContent = 'Sending…';
    try {
      const r = await api(`/v3/messages/${id}/send`, { body: { text } });
      const what = b.dataset.mode === 'message' ? 'Message' : 'Connection request';
      toast(r.scheduled ? `${what} scheduled – goes out ${r.scheduledText}. Moved to Cool down.` : `${what} sent ✔ – moved to Cool down`);
      refreshNavCounts();
    } catch (err) { toast(err.message, true); }
    reloadV3().catch((err) => toast(err.message, true));
  }));
  $$('[data-v3-unschedule]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    try { await api(`/v3/messages/${b.dataset.v3Unschedule}/unschedule`, { body: {} }); toast('Back to draft – edit and send again'); } catch (err) { toast(err.message, true); }
    reloadV3().catch((err) => toast(err.message, true));
  }));
  $$('[data-v3-discard]').forEach((b) => b.addEventListener('click', async () => {
    try { await api(`/v3/messages/${b.dataset.v3Discard}/discard`, { body: {} }); } catch (err) { toast(err.message, true); }
    reloadV3().catch((err) => toast(err.message, true));
  }));
}
async function checkAllV3() {
  if (v3.checking || !v3.data?.list) return;
  v3.checking = true;
  const task = v3.task;
  $('#v3-check').disabled = true;
  $('#v3-progress').textContent = 'Starting web checks of the companies…';
  try {
    for (let round = 0; round < 5; round++) {
      const r = await api(`/v3/today/lists/${v3.data.list.id}/check`, { body: {} });
      if (v3.task !== task) break;
      for (const [id, res] of Object.entries(r.research || {})) updateResearch(Number(id), res);
      if (r.errors?.length) toast(`Some checks failed: ${r.errors.slice(0, 2).join(' · ')}`, true);
      if (!r.left) break;
      $('#v3-progress').textContent = `Started ${Object.keys(r.research || {}).length} – ${r.left} left…`;
    }
    toast('The web checks are running – each takes 1–3 minutes. Results show on the cards.');
  } catch (err) { toast(err.message, true); }
  v3.checking = false;
  $('#v3-progress').textContent = '';
  if (v3.task === task) renderV3();
}
$('#v3-check').addEventListener('click', () => checkAllV3());
async function writeAllV3() {
  if (v3.writing || !v3.data) return;
  v3.writing = true;
  const task = v3.task;
  const todo = v3.data.items.filter((i) => !i.draft && !i.sent);
  setV3Step(2);
  $('#v3-write-all').disabled = true;
  let done = 0;
  const errors = [];
  for (const it of todo) {
    if (v3.task !== task) break;
    $('#v3-progress').textContent = `Writing ${done + 1} of ${todo.length} – ${it.name}…`;
    const card = $(`[data-v3-item="${it.id}"]`);
    if (card) card.classList.add('is-writing');
    try { await v3Generate(it.id); } catch (err) { errors.push(`${it.name}: ${err.message}`); if (/AI provider|Settings/.test(err.message)) break; }
    done++;
    try { await reloadV3(); } catch { /* next round */ }
  }
  v3.writing = false;
  $('#v3-progress').textContent = '';
  $('#v3-notice').innerHTML = errors.length ? `<div><span class="chip bad">Some messages failed</span> ${esc(errors.slice(0, 3).join(' · '))}</div>` : '';
  renderV3();
}
$$('[data-v3-home]').forEach((b) => b.addEventListener('click', () => v3Home()));
$$('[data-v3-task]').forEach((b) => b.addEventListener('click', () => openV3Task(b.dataset.v3Task)));
/** What the AI judged before the list was built – and what's still waiting. */
// ---------------- Find new people (LinkedIn search from the Context) ----------------
const joinList = (a) => (a || []).join(', ');
const NETWORK_TEXT = { S: '2nd-degree connections', O: '3rd-degree and beyond', SO: 'everyone not connected yet' };
/** What the last search actually looked for (read from the prompt by the AI). */
function showDiscoverUsed(c) {
  const el = $('#v3-discover-used');
  if (!c || (!c.titles?.length && !c.keywords?.length)) { el.hidden = true; return; }
  el.textContent = `Last search: ${[joinList(c.titles), c.keywords?.length ? `profile words: ${joinList(c.keywords)}` : '', joinList(c.industries), joinList(c.locations), NETWORK_TEXT[c.network] || ''].filter(Boolean).join(' · ')}`;
  el.hidden = false;
}
function showClayUsed(q) {
  const el = $('#v3-discover-used');
  if (!q || !q.query) { el.hidden = true; return; }
  el.innerHTML = `Searched Clay: ${esc(q.explanation || '')}${q.quota && typeof q.quota.remaining === 'number' ? ` · ${q.quota.remaining.toLocaleString('en-GB')} Clay search results left this period` : ''} <details class="clay-query"><summary>Clay query</summary><code>${esc(q.query)}</code></details>`;
  el.hidden = false;
}
function discoverPrompt() { return $('#v3-discover-prompt').value.trim(); }
async function suggestDiscover() {
  const btn = $('#v3-discover-suggest');
  const ta = $('#v3-discover-prompt');
  if (ta.value.trim() && !confirm('Replace your search text with a new one written from your Context?')) return;
  btn.disabled = true; btn.textContent = 'Reading your Context…';
  try { ta.value = (await api('/v3/discover/prompt/suggest', { body: {} })).prompt; } catch (err) { toast(err.message, true); }
  btn.disabled = false; btn.textContent = 'Write again from Context';
}
async function showDiscover(task) {
  const f = $('#v3-discover');
  f.hidden = task !== 'discover';
  if (f.hidden) return;
  try {
    const { criteria, prompt } = await api('/v3/discover/criteria');
    $('#v3-discover-prompt').value = prompt || '';
    showDiscoverUsed(criteria);
    if (!prompt) suggestDiscover();
  } catch (err) { toast(err.message, true); }
}
$('#v3-discover').addEventListener('submit', (e) => {
  e.preventDefault();
  if (!discoverPrompt()) { toast('Write who you want to find first.', true); $('#v3-discover-prompt').focus(); return; }
  buildV3List();
});
$('#v3-discover-suggest').addEventListener('click', suggestDiscover);

// ---------------- Outreach flows (two LinkedIn messages per person, approved by the user) ----------------
const fl = { flows: [], accounts: [], id: null, data: null, cand: [], sel: new Set(), offset: 0, total: 0, busy: false };
async function loadFlows() {
  fl.id = null;
  $('#fl-overview').hidden = false; $('#fl-detail').hidden = true;
  try {
    const d = await api('/v3/flows');
    fl.flows = d.flows; fl.accounts = d.accounts || [];
    $('#fl-new-sender').innerHTML = fl.accounts.map((a) => `<option value="${esc(a.id)}">${esc(a.name || a.id)}</option>`).join('');
    renderFlowList();
  } catch (err) { $('#fl-list').innerHTML = `<div class="tl-empty error">${esc(err.message)}</div>`; }
}
function renderFlowList() {
  if (!fl.flows.length) { $('#fl-list').innerHTML = '<div class="tl-empty">No flows yet. Click <strong>New flow</strong>, pick the people and approve the messages.</div>'; return; }
  $('#fl-list').innerHTML = `<div class="fl-list">${fl.flows.map((f) => `<button type="button" class="fl-row panel" data-fl-open="${f.id}">
      <div><strong>${esc(f.name)}</strong><div class="muted small">From ${esc(f.sender_account_name)} · message 2 after ${f.followup_days} days · created ${fmtDate(f.created_at)}</div></div>
      <div class="fl-counts"><span class="chip neutral">${f.people} ${f.people === 1 ? 'person' : 'people'}</span>${f.new + f.drafted ? `<span class="chip warn">${f.new + f.drafted} to approve</span>` : ''}${f.approved ? `<span class="chip ok">${f.approved} approved</span>` : ''}${f.replied ? `<span class="chip info">${f.replied} replied</span>` : ''}</div>
    </button>`).join('')}</div>`;
  $$('[data-fl-open]').forEach((b) => b.addEventListener('click', () => openFlow(Number(b.dataset.flOpen))));
}
$('#fl-new-btn').addEventListener('click', () => {
  if (!fl.accounts.length) { toast('Connect a LinkedIn account first (LinkedIn Setup).', true); return; }
  $('#fl-new').hidden = false; $('#fl-new [name=name]').focus();
});
$('#fl-new-cancel').addEventListener('click', () => { $('#fl-new').hidden = true; });
$('#fl-new').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    const { flow } = await api('/v3/flows', { body: { name: f.name.value, senderAccountId: f.senderAccountId.value, followupDays: Number(f.followupDays.value), goal: f.goal.value } });
    f.reset(); f.hidden = true;
    openFlow(flow.id, { pick: true });
  } catch (err) { toast(err.message, true); }
});
$('#fl-back').addEventListener('click', (e) => { e.preventDefault(); loadFlows(); });

async function openFlow(id, { pick = false } = {}) {
  fl.id = id; fl.sel = new Set();
  $('#fl-overview').hidden = true; $('#fl-detail').hidden = false;
  $('#fl-people').innerHTML = '<div class="tl-empty">Loading…</div>';
  $('#fl-notice').innerHTML = '';
  window.scrollTo(0, 0);
  try {
    fl.data = await api(`/v3/flows/${id}`);
    const f = fl.data.flow;
    const sf = $('#fl-settings-form');
    sf.name.value = f.name; sf.followupDays.value = f.followup_days; sf.goal.value = f.goal || '';
    $('#fl-pick').open = pick || !fl.data.people.length;
    renderFlow();
    if ($('#fl-pick').open) loadCandidates(true);
  } catch (err) { $('#fl-people').innerHTML = `<div class="tl-empty error">${esc(err.message)}</div>`; }
}
$('#fl-pick').addEventListener('toggle', () => { if ($('#fl-pick').open && !fl.cand.length) loadCandidates(true); });
const FL_STATUS = {
  new: () => '<span class="chip neutral">Not written yet</span>',
  drafted: () => '<span class="chip warn">Suggestion – edit or approve</span>',
  failed: (p) => `<span class="chip bad">Needs attention</span>${p.error ? ` <span class="small error">${esc(p.error)}</span>` : ''}`,
  approved: (p) => (p.msg1?.status === 'scheduled' && p.msg1.scheduled_for && new Date(p.msg1.scheduled_for) > new Date(Date.now() + 60e3)
    ? `<span class="chip warn">Approved</span> <span class="muted small">message 1 goes out ${fmtDateTime(p.msg1.scheduled_for)} (sending schedule)</span>`
    : '<span class="chip warn">Approved</span> <span class="muted small">message 1 is in the sending queue</span>'),
  waiting: (p) => `<span class="chip ok">Message 1 sent</span> <span class="muted small">${fmtDateTime(p.msg1?.sent_at)} · message 2 ${p.message2 ? `goes out ${fmtDate(p.step2_due_at)} if no reply` : '– none'}</span>`,
  followup: () => '<span class="chip ok">Message 1 sent</span> <span class="muted small">no reply – message 2 is in the sending queue</span>',
  done: (p) => `<span class="chip ok">Done</span> <span class="muted small">${p.msg2?.sent_at ? `message 2 sent ${fmtDateTime(p.msg2.sent_at)}` : 'message 1 sent, no follow-up'}</span>`,
  replied: () => '<span class="chip info">Replied</span> <span class="muted small">message 2 was not sent – the conversation is in the <a href="#" data-v3-go="inbox">Inbox</a></span>',
};
const flEditable = (p) => ['new', 'drafted', 'failed'].includes(p.status);
function renderFlow() {
  const { flow: f, people } = fl.data;
  $('#fl-name').textContent = f.name;
  $('#fl-meta').textContent = `From ${f.sender_account_name} · ${people.length} ${people.length === 1 ? 'person' : 'people'} · message 2 after ${f.followup_days} days if they haven't replied`;
  const toWrite = people.filter((p) => p.status === 'new' || (p.status === 'failed' && !p.message1));
  const toApprove = people.filter((p) => (p.status === 'drafted' || p.status === 'failed') && p.message1);
  const queued = people.filter((p) => p.status === 'approved' || p.status === 'followup');
  $('#fl-bulk').innerHTML = [
    toWrite.length ? `<button class="primary" id="fl-write-all"${fl.busy ? ' disabled' : ''}>Write suggestions for ${toWrite.length === people.length ? 'all' : 'the remaining'} ${toWrite.length}</button>` : '',
    toApprove.length ? `<button class="${toWrite.length ? '' : 'primary'}" id="fl-approve-all"${fl.busy ? ' disabled' : ''}>Approve all ${toApprove.length} suggestions</button>` : '',
    queued.length ? `<button class="ghost" id="fl-send-now"${fl.busy ? ' disabled' : ''}>Send the queue now (${queued.length})</button>` : '',
  ].join('');
  if ($('#fl-write-all')) $('#fl-write-all').addEventListener('click', () => flWriteAll(toWrite));
  if ($('#fl-approve-all')) $('#fl-approve-all').addEventListener('click', () => flApproveAll(toApprove));
  if ($('#fl-send-now')) $('#fl-send-now').addEventListener('click', flSendNow);
  if (!people.length) { $('#fl-people').innerHTML = '<div class="tl-empty">No people yet. Pick them under <strong>Add people</strong> above.</div>'; return; }
  $('#fl-people').innerHTML = people.map((p) => flCard(p, f)).join('');
  bindFlowCards();
  bindV3Links();
}
function flCard(p, f) {
  const ed = flEditable(p);
  const box = (n, text, label, rows) => (ed
    ? `<label class="fl-msg"><span class="v3-label">${label}</span><textarea rows="${rows}" data-fl-text="${p.id}" data-n="${n}" maxlength="1900" placeholder="${p.status === 'new' ? 'Click “Write suggestion”…' : ''}">${esc(text || '')}</textarea><span class="counter" data-fl-count="${p.id}-${n}">${(text || '').length} characters</span></label>`
    : `<div class="fl-msg"><span class="v3-label">${label}</span><div class="txt">${text ? esc(text) : '<span class="muted">– no message 2 –</span>'}</div></div>`);
  return `<article class="v3-card fl-card" data-fl-person="${p.id}">
    <div class="v3-card-head">
      ${personPic(p.name, p.picture, '')}
      <div class="v3-who">
        <div class="pr-name">${tlLink(p.profile_url, esc(p.name || 'Unknown'))}</div>
        <div class="pr-title">${esc(p.headline || '')}</div>
        <div class="pr-meta">${contactBits(p.contact)}</div>
        <div class="pr-meta">${(FL_STATUS[p.status] || FL_STATUS.new)(p)}</div>
      </div>
    </div>
    ${p.history_note ? `<div class="v3-history-note">🗂 ${esc(p.history_note)}</div>` : ''}
    ${p.status === 'new' ? '' : `${box(1, p.message1, 'Message 1', 5)}${box(2, p.message2, `Message 2 – after ${f.followup_days} days, only if no reply${ed ? ' (leave empty for none)' : ''}`, 3)}`}
    <div class="pr-actions">${ed ? `${p.message1 ? `<button class="small primary" data-fl-approve="${p.id}">Approve</button><button class="small" data-fl-save="${p.id}">Save changes</button>` : ''}<button class="small${p.message1 ? ' ghost' : ' primary'}" data-fl-gen="${p.id}">${p.message1 ? 'Write again' : 'Write suggestion'}</button>` : ''}
      <button class="small ghost danger" data-fl-remove="${p.id}">${['waiting', 'followup'].includes(p.status) ? 'Stop follow-up' : ['done', 'replied'].includes(p.status) ? '' : 'Remove'}</button></div>
  </article>`;
}
const flTexts = (pid) => {
  const t = $$(`[data-fl-text="${pid}"]`);
  return { message1: t.find((x) => x.dataset.n === '1')?.value ?? '', message2: t.find((x) => x.dataset.n === '2')?.value ?? '' };
};
function flReplace(person) {
  const i = fl.data.people.findIndex((x) => x.id === person.id);
  if (i >= 0) fl.data.people[i] = person;
}
function bindFlowCards() {
  $$('[data-fl-text]').forEach((t) => t.addEventListener('input', () => { $(`[data-fl-count="${t.dataset.flText}-${t.dataset.n}"]`).textContent = `${t.value.length} characters`; }));
  $$('[data-fl-remove]').forEach((b) => { if (!b.textContent.trim()) b.remove(); });
  $$('[data-fl-gen]').forEach((b) => b.addEventListener('click', async () => {
    const pid = Number(b.dataset.flGen);
    const p = fl.data.people.find((x) => x.id === pid);
    if (p.message1 && !confirm('Replace both messages with a new suggestion?')) return;
    b.disabled = true; b.textContent = 'Reading your conversation…';
    try { flReplace((await api(`/v3/flows/${fl.id}/people/${pid}/generate`, { body: {} })).person); } catch (err) { toast(err.message, true); }
    renderFlow();
  }));
  $$('[data-fl-save]').forEach((b) => b.addEventListener('click', async () => {
    const pid = Number(b.dataset.flSave);
    try { flReplace((await api(`/v3/flows/${fl.id}/people/${pid}`, { method: 'PUT', body: flTexts(pid) })).person); toast('Saved'); renderFlow(); } catch (err) { toast(err.message, true); }
  }));
  $$('[data-fl-approve]').forEach((b) => b.addEventListener('click', async () => {
    const pid = Number(b.dataset.flApprove);
    b.disabled = true;
    try { flReplace((await api(`/v3/flows/${fl.id}/people/${pid}/approve`, { body: flTexts(pid) })).person); renderFlow(); flSendNow({ quiet: true }); } catch (err) { toast(err.message, true); b.disabled = false; }
  }));
  $$('[data-fl-remove]').forEach((b) => b.addEventListener('click', async () => {
    const pid = Number(b.dataset.flRemove);
    const p = fl.data.people.find((x) => x.id === pid);
    if (!confirm(['waiting', 'followup'].includes(p.status) ? `Stop the follow-up to ${p.name}? Message 2 will not be sent.` : `Remove ${p.name} from the flow?`)) return;
    try { await api(`/v3/flows/${fl.id}/people/${pid}`, { method: 'DELETE' }); openFlow(fl.id); } catch (err) { toast(err.message, true); }
  }));
}
async function flWriteAll(list) {
  fl.busy = true; renderFlow();
  let done = 0; let failed = 0;
  const queue = [...list];
  const note = () => { $('#fl-notice').innerHTML = `<span class="spinner"></span> Writing suggestions… ${done + failed} of ${list.length}${failed ? ` (${failed} failed)` : ''}`; };
  note();
  // Three at a time: each one reads the LinkedIn conversation and asks the AI.
  await Promise.all([0, 1, 2].map(async () => {
    while (queue.length && fl.id) {
      const p = queue.shift();
      try { flReplace((await api(`/v3/flows/${fl.id}/people/${p.id}/generate`, { body: {} })).person); done++; } catch (err) { failed++; p.error = err.message; }
      note();
      if (fl.data) $('#fl-people').innerHTML = fl.data.people.map((x) => flCard(x, fl.data.flow)).join('');
    }
  }));
  fl.busy = false;
  $('#fl-notice').innerHTML = `${done} ${done === 1 ? 'suggestion' : 'suggestions'} written${failed ? `, ${failed} failed – try “Write suggestion” on them again` : ''}. Read through, edit where needed and approve.`;
  if (fl.id) openFlow(fl.id).then(() => { $('#fl-pick').open = false; });
}
async function flApproveAll(list) {
  if (!confirm(`Approve and send ${list.length} message sequences? Message 1 goes out now (within the sending schedule), message 2 after ${fl.data.flow.followup_days} days to those who haven't replied.`)) return;
  const texts = Object.fromEntries(list.map((p) => [p.id, flTexts(p.id)])); // what is in the boxes now, edits included
  fl.busy = true; renderFlow();
  let ok = 0; const errs = [];
  for (const p of list) {
    try { flReplace((await api(`/v3/flows/${fl.id}/people/${p.id}/approve`, { body: texts[p.id].message1 ? texts[p.id] : {} })).person); ok++; } catch (err) { errs.push(`${p.name}: ${err.message}`); }
  }
  fl.busy = false;
  renderFlow();
  if (errs.length) toast(errs[0], true);
  await flSendNow({ quiet: true });
  $('#fl-notice').innerHTML = `${ok} approved.${errs.length ? ` ${errs.length} could not be approved.` : ''}`;
}
async function flSendNow({ quiet = false } = {}) {
  if (!quiet) { fl.busy = true; renderFlow(); }
  try {
    const d = await api(`/v3/flows/${fl.id}/send`, { body: {} });
    fl.data = { flow: d.flow, people: d.people };
    const s = d.sent || {};
    if (!s.open) $('#fl-notice').innerHTML = 'Outside the sending schedule right now – the messages go out automatically when it opens.';
    else if (!quiet || s.sent || s.limited) $('#fl-notice').innerHTML = `${s.sent || 0} sent now${s.limited ? ` · ${s.limited} wait for LinkedIn's daily limit` : ''}${s.waiting ? ` · ${s.waiting} still in the queue (sent automatically every 10 minutes)` : ''}.`;
  } catch (err) { toast(err.message, true); }
  fl.busy = false;
  renderFlow();
}

// Picking people from the sender's connections.
let flSearchTimer = null;
async function loadCandidates(reset) {
  if (reset) { fl.offset = 0; fl.cand = []; }
  const q = $('#fl-q').value.trim();
  try {
    const d = await api(`/v3/flows/${fl.id}/candidates?q=${encodeURIComponent(q)}&offset=${fl.offset}&talked=${$('#fl-talked').checked ? 1 : 0}`);
    fl.cand = reset ? d.people : fl.cand.concat(d.people);
    fl.total = d.total; fl.offset = d.offset + d.people.length;
    renderCandidates();
  } catch (err) { $('#fl-cand').innerHTML = `<div class="tl-empty error">${esc(err.message)}</div>`; }
}
function renderCandidates() {
  if (!fl.cand.length) {
    $('#fl-cand').innerHTML = `<div class="tl-empty">${$('#fl-q').value || $('#fl-talked').checked ? 'Nobody matches.' : 'No connections synced for this LinkedIn account yet – they are fetched in the background under New Contacts.'}</div>`;
  } else {
    $('#fl-cand').innerHTML = fl.cand.map((c) => `<label class="fl-cand-row${c.in_this ? ' is-in' : ''}">
        <input type="checkbox" value="${esc(c.key)}"${c.in_this ? ' disabled checked' : fl.sel.has(c.key) ? ' checked' : ''}>
        ${personPic(c.name, c.picture, 'sm')}
        <span class="fl-cand-who"><strong>${esc(c.name || 'Unknown')}</strong><span class="muted small">${esc(c.headline || '')}</span></span>
        <span class="fl-cand-tags">${c.in_this ? '<span class="chip neutral">In this flow</span>' : ''}${c.in_flow && !c.in_this ? `<span class="chip warn">In “${esc(c.in_flow)}”</span>` : ''}${contactBits(c.contact, { compact: true })}</span>
      </label>`).join('');
    $$('#fl-cand input[type=checkbox]:not([disabled])').forEach((x) => x.addEventListener('change', () => { x.checked ? fl.sel.add(x.value) : fl.sel.delete(x.value); flSelCount(); }));
  }
  $('#fl-more').hidden = fl.offset >= fl.total;
  $('#fl-more').textContent = `Show more (${fl.total - fl.offset} left)`;
  flSelCount();
}
function flSelCount() {
  $('#fl-add').disabled = !fl.sel.size;
  $('#fl-add').textContent = fl.sel.size ? `Add ${fl.sel.size} selected` : 'Add selected';
}
$('#fl-q').addEventListener('input', () => { clearTimeout(flSearchTimer); flSearchTimer = setTimeout(() => loadCandidates(true), 300); });
$('#fl-talked').addEventListener('change', () => loadCandidates(true));
$('#fl-more').addEventListener('click', () => loadCandidates(false));
$('#fl-sel-page').addEventListener('click', () => {
  $$('#fl-cand input[type=checkbox]:not([disabled])').forEach((x) => { x.checked = true; fl.sel.add(x.value); });
  flSelCount();
});
$('#fl-add').addEventListener('click', async () => {
  try {
    const r = await api(`/v3/flows/${fl.id}/people`, { body: { keys: [...fl.sel] } });
    toast(`${r.added} added${r.skipped ? ` (${r.skipped} already in the flow)` : ''}`);
    fl.sel = new Set();
    fl.data = await api(`/v3/flows/${fl.id}`);
    renderFlow();
    loadCandidates(true);
  } catch (err) { toast(err.message, true); }
});
$('#fl-settings-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    fl.data = await api(`/v3/flows/${fl.id}`, { method: 'PUT', body: { name: f.name.value, followupDays: Number(f.followupDays.value), goal: f.goal.value } });
    toast('Saved'); renderFlow();
  } catch (err) { toast(err.message, true); }
});
$('#fl-delete').addEventListener('click', async () => {
  if (!confirm('Delete this flow? Messages that are still waiting in the queue are not sent. Messages already sent stay sent.')) return;
  try { await api(`/v3/flows/${fl.id}`, { method: 'DELETE' }); loadFlows(); } catch (err) { toast(err.message, true); }
});

// ---------------- Engaged now (people engaging with LinkedIn posts about the Context's topics) ----------------
function engagedTopics() { return $('#v3-engaged-topics').value.split('\n').map((t) => t.trim()).filter(Boolean).slice(0, 6); }
function showEngagedStatus(st) {
  v3.engaged = st;
  const el = $('#v3-engaged-status');
  if (!st || !st.scannedAt) { el.hidden = true; return; }
  const extra = st.found != null ? ` · this search: ${st.found} posts found, ${st.relevant} relevant` : '';
  el.textContent = `Last searched ${fmtDateTime(st.scannedAt)} · ${st.people} ${st.people === 1 ? 'person' : 'people'} engaged in ${st.posts} relevant ${st.posts === 1 ? 'post' : 'posts'} the last 30 days${extra}`;
  el.hidden = false;
}
async function suggestEngaged() {
  const btn = $('#v3-engaged-suggest');
  const ta = $('#v3-engaged-topics');
  if (ta.value.trim() && !confirm('Replace your topics with new ones suggested from your Context?')) return;
  btn.disabled = true; btn.textContent = 'Reading your Context…';
  try { ta.value = (await api('/v3/engaged/topics/suggest', { body: {} })).topics.join('\n'); } catch (err) { toast(err.message, true); }
  btn.disabled = false; btn.textContent = 'Suggest from Context';
}
async function showEngaged(task) {
  const f = $('#v3-engaged');
  f.hidden = task !== 'engaged';
  if (f.hidden) return;
  try {
    const st = await api('/v3/engaged');
    $('#v3-engaged-topics').value = (st.topics || []).join('\n');
    showEngagedStatus(st);
  } catch (err) { toast(err.message, true); }
}
$('#v3-engaged').addEventListener('submit', (e) => {
  e.preventDefault();
  buildV3List({ scan: true });
});
$('#v3-engaged-suggest').addEventListener('click', suggestEngaged);

/** Explains an empty profile-viewer list from what was fetched and judged. */
function viewersEmptyText(v) {
  const s = v?.stats;
  if (!s) return null;
  if (v.syncError) return `Couldn't fetch profile viewers from LinkedIn: ${v.syncError}`;
  if (!s.total) {
    return s.anonymous
      ? `LinkedIn only shows anonymous viewers ("Someone at …") for the last 30 days – they can't be contacted. Viewers with names appear when people view your profile with their name visible.`
      : 'LinkedIn shows no profile viewers for your account in the last 30 days. They appear here as soon as someone views your profile (a free LinkedIn account only shows the most recent few).';
  }
  if (s.scored < s.total) return `${s.total} profile viewers found, ${s.total - s.scored} not judged by the AI yet – make a new list again in a moment.`;
  return `${s.total} profile ${s.total === 1 ? 'viewer' : 'viewers'} in the last 30 days, but none scored 40+ against your Context. Check that the Context describes who you sell to.`;
}

function scoringNotice(s) {
  if (!s) return '';
  const parts = [];
  const a = s.activities;
  const v = s.viewers;
  if (a?.scored) parts.push(`${a.scored} new ${a.scored === 1 ? 'activity' : 'activities'}`);
  if (v?.scored) parts.push(`${v.scored} new profile ${v.scored === 1 ? 'viewer' : 'viewers'}`);
  const waiting = (a?.remaining || 0) + (v?.remaining || 0);
  const err = a?.error || v?.error;
  if (!parts.length && !waiting && !err) return '';
  return [
    parts.length ? `The AI judged ${parts.join(' and ')} against your Context.` : '',
    waiting ? ` <strong>${waiting} still waiting</strong> – make a new list again to include them.` : '',
    err ? ` <span class="chip warn">Couldn't judge everything</span> ${esc(err)}` : '',
  ].join('');
}

// ---------------- Match level for activity (admins) ----------------
const LEVEL_TEXT = (l) => (l <= 1
  ? 'Everything watched contacts do is included, also activity the AI hasn\'t judged or found unrelated.'
  : l >= 9
    ? `Only activity with a very clear link to your Context (AI score ${(l - 1) * 10}+).`
    : `Activity the AI scored ${(l - 1) * 10} or higher (out of 100) against your Context.${l <= 3 ? ' Loose links count too.' : ''}`);
async function showV3Level(task) {
  const box = $('#v3-level');
  box.hidden = !(state.me.role === 'admin' && (task === 'activity' || task === 'all'));
  if (box.hidden) return;
  try {
    const { level } = await api('/v3/activity-level');
    setLevelUi(level);
    v3.level = level;
  } catch { box.hidden = true; }
}
function setLevelUi(level) {
  $('#v3-level-range').value = level;
  $('#v3-level-value').textContent = `${level} / 10`;
  $('#v3-level-desc').textContent = LEVEL_TEXT(level);
}
$('#v3-level-range').addEventListener('input', (e) => setLevelUi(Number(e.target.value)));
$('#v3-level-range').addEventListener('change', async (e) => {
  const level = Number(e.target.value);
  try {
    await api('/v2/prospects/activity-level', { method: 'PUT', body: { level } });
    const changed = level !== v3.level;
    v3.level = level;
    if (changed && !v3.building) {
      $('#v3-notice').innerHTML = `Match level set to ${level}. <button class="small primary" id="v3-level-rebuild">Make a new list with it</button>`;
      $('#v3-level-rebuild').addEventListener('click', () => buildV3List());
    }
  } catch (err) { toast(err.message, true); setLevelUi(v3.level || 6); }
});

$('#v3-refresh').addEventListener('click', () => {
  if (v3.data && v3.data.items.some((i) => i.draft) && !confirm('Make a new list? Unsent drafts stay saved on each person.')) return;
  buildV3List();
});
$('#v3-write-all').addEventListener('click', writeAllV3);
bindV3Links();

// ---------------- Watched contacts ----------------
async function loadWatched() {
  try {
    const { watched, autoWatch } = await api('/v2/watched');
    $('#wa-auto').checked = autoWatch;
    $('#wa-count').textContent = `${watched.length} ${watched.length === 1 ? 'contact watched' : 'contacts watched'} · approx. ${watched.length * 3} credits per day`;
    $('#wa-table tbody').innerHTML = watched.map((w) => {
      const [fn, ...rest] = (w.name || '?').split(' ');
      return `<tr>
        <td><div class="name">${avatar(fn, rest.join(' '))}<div>${tlLink(w.profile_url, esc(w.name || w.profile_url))}<div class="muted small">${esc(w.headline)}</div></div></div></td>
        <td class="muted small">${esc(w.added_by)}<div>${fmtDateTime(w.added_at)}</div></td>
        <td>${w.last_scan_at ? fmtDateTime(w.last_scan_at) : '<span class="chip neutral">Pending</span>'}${w.last_error ? `<div class="small error">${esc(w.last_error)}</div>` : ''}</td>
        <td>${w.activity_count}</td>
        <td><div class="actions">${crmBtn({ name: w.name, profileUrl: w.profile_url, headline: w.headline }, '')}<button data-unwatch="${w.id}" class="danger">Stop watching</button></div></td>
      </tr>`;
    }).join('') || '<tr><td colspan="5" class="empty-row">No watched contacts yet.</td></tr>';
    $$('[data-unwatch]').forEach((b) => b.addEventListener('click', async () => {
      try { await api('/v2/watched/' + b.dataset.unwatch, { method: 'DELETE' }); } catch (err) { toast(err.message, true); }
      loadWatched();
    }));
  } catch (err) {
    $('#wa-table tbody').innerHTML = `<tr><td colspan="5" class="empty-row error">${esc(err.message)}</td></tr>`;
  }
}
async function addWatched(body) {
  try {
    const r = await api('/v2/watched', { body });
    toast(r.added ? `Now watching ${r.added} ${r.added === 1 ? 'contact' : 'contacts'}` : 'Nothing new – already watched');
    loadWatched();
    if (r.added) scanWatchedLoop().then(loadWatched);
  } catch (err) { toast(err.message, true); }
}
$('#wa-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const url = $('#wa-url').value.trim();
  if (!url) return;
  $('#wa-url').value = '';
  addWatched({ profile_url: url });
});
$('#wa-nc').addEventListener('click', () => addWatched({ from: 'new_contacts' }));
$('#wa-auto').addEventListener('change', async (e) => {
  try { await api('/v2/watched/settings', { method: 'PUT', body: { autoWatch: e.target.checked } }); toast(e.target.checked ? 'New connections are watched automatically' : 'Automatic watching turned off'); }
  catch (err) { toast(err.message, true); e.target.checked = !e.target.checked; }
});

// ---------------- Webhooks ----------------
const wh = { hooks: [], accounts: null };
const DELIVERY_STATUS = { sent: ['Delivered', 'ok'], pending: ['Queued', 'neutral'], sending: ['Sending', 'info'], retrying: ['Retrying', 'warn'], failed: ['Failed', 'bad'] };
async function whAccounts() {
  if (wh.accounts) return wh.accounts;
  try { wh.accounts = (await api('/v2/linkedin/accounts')).accounts.filter((a) => a.platform === 'linkedin'); } catch { wh.accounts = []; }
  return wh.accounts;
}
async function loadWebhooks() {
  try {
    const [{ webhooks, deliveries }, accounts] = await Promise.all([api('/v2/webhooks'), whAccounts()]);
    wh.hooks = webhooks;
    const accName = (id) => (accounts.find((a) => a.id === id) || {}).name || id;
    $('#wh-table tbody').innerHTML = webhooks.map((w) => `<tr>
      <td><div class="name"><span class="sq c-orange">WH</span>${esc(w.name)}</div></td>
      <td class="wh-url">${esc(w.url)}</td>
      <td>${w.account_id ? esc(accName(w.account_id)) : '<span class="muted">All accounts</span>'}</td>
      <td>${w.enabled ? '<span class="chip ok">Active</span>' : '<span class="chip neutral">Paused</span>'}</td>
      <td class="small">${w.sent_count} delivered${w.pending_count ? ` · <span class="chip warn">${w.pending_count} pending</span>` : ''}${w.failed_count ? ` · <span class="chip bad">${w.failed_count} failed</span>` : ''}</td>
      <td><div class="actions"><button data-whtest="${w.id}">Test</button><button data-whedit="${w.id}">Edit</button><button data-whdel="${w.id}" class="danger">Delete</button></div></td>
    </tr>`).join('') || '<tr><td colspan="6" class="empty-row">No webhooks yet. Click <strong>+ New webhook</strong> to add a URL.</td></tr>';
    $('#wh-deliveries tbody').innerHTML = deliveries.map((d) => {
      const [lbl, cls] = DELIVERY_STATUS[d.status] || [d.status, 'neutral'];
      return `<tr>
        <td class="muted">${fmtDateTime(d.delivered_at || d.created_at)}</td>
        <td>${esc(d.contact_name)}</td>
        <td>${esc(d.webhook_name)}</td>
        <td><span class="chip ${cls}">${lbl}</span>${d.attempts > 1 ? ` <span class="muted small">${d.attempts} attempts</span>` : ''}${d.error ? `<div class="muted small">${esc(d.error)}</div>` : ''}${d.status === 'retrying' && d.next_attempt_at ? `<div class="muted small">Next attempt no earlier than ${fmtDateTime(d.next_attempt_at)}</div>` : ''}</td>
        <td>${['failed', 'retrying'].includes(d.status) ? `<button data-whretry="${d.id}" class="small">Resend</button>` : ''}</td>
      </tr>`;
    }).join('') || '<tr><td colspan="5" class="empty-row">No deliveries yet. New connections are sent here when they appear in New Contacts.</td></tr>';
    $$('[data-whtest]').forEach((b) => b.addEventListener('click', () => testWebhook(b.dataset.whtest, b)));
    $$('[data-whedit]').forEach((b) => b.addEventListener('click', () => webhookDialog(wh.hooks.find((w) => w.id == b.dataset.whedit))));
    $$('[data-whdel]').forEach((b) => b.addEventListener('click', async () => {
      const w = wh.hooks.find((x) => x.id == b.dataset.whdel);
      if (!confirm(`Delete the webhook "${w.name}"? No more connections will be sent there.`)) return;
      try { await api('/v2/webhooks/' + w.id, { method: 'DELETE' }); toast('Webhook deleted'); } catch (err) { toast(err.message, true); }
      loadWebhooks();
    }));
    $$('[data-whretry]').forEach((b) => b.addEventListener('click', async () => {
      b.disabled = true;
      try { const r = await api(`/v2/webhook-deliveries/${b.dataset.whretry}/retry`, { body: {} }); toast(r.sent ? 'Delivered' : 'Failed again', !r.sent); } catch (err) { toast(err.message, true); }
      loadWebhooks();
    }));
  } catch (err) {
    $('#wh-table tbody').innerHTML = `<tr><td colspan="6" class="empty-row error">Couldn't fetch webhooks: ${esc(err.message)}</td></tr>`;
  }
}
async function testWebhook(id, btn) {
  btn.disabled = true; btn.textContent = 'Sending…';
  try {
    const r = await api(`/v2/webhooks/${id}/test`, { body: {} });
    toast(r.ok ? `Test request succeeded (HTTP ${r.status})` : `Test request failed: ${r.status ? 'HTTP ' + r.status + ' ' : ''}${r.response || ''}`, !r.ok);
  } catch (err) { toast(err.message, true); }
  btn.disabled = false; btn.textContent = 'Test';
}
async function webhookDialog(w) {
  const accounts = await whAccounts();
  const d = $('#dialog');
  const f = $('#dialog-form');
  const isNew = !w;
  w = w || { name: '', url: '', account_id: null, enabled: true };
  f.innerHTML = `<h2>${isNew ? 'New webhook' : 'Edit webhook'}</h2>
    <label>Name <input name="name" maxlength="80" value="${esc(w.name)}" placeholder="E.g. Zapier or HubSpot"></label>
    <label>URL (https) <input name="url" type="url" required value="${esc(w.url)}" placeholder="https://hooks.zapier.com/hooks/catch/…"></label>
    <label>Send new connections from <select name="account_id">
      <option value="">All connected LinkedIn accounts</option>
      ${accounts.map((a) => `<option value="${esc(a.id)}" ${a.id === w.account_id ? 'selected' : ''}>${esc(a.name || a.id)}</option>`).join('')}
    </select></label>
    <label style="display:flex;gap:8px;align-items:center"><input type="checkbox" name="enabled" style="width:auto;margin:0" ${w.enabled ? 'checked' : ''}> Active</label>
    ${isNew ? '' : '<div class="row" style="margin-top:0"><button type="button" id="wh-rotate" class="link small">Create new secret key</button></div>'}
    <div class="row"><button value="ok" class="primary">${isNew ? 'Add' : 'Save'}</button><button value="cancel" formnovalidate>Cancel</button></div>`;
  $('#wh-rotate')?.addEventListener('click', async () => {
    if (!confirm('Create a new secret key? The old one stops working immediately.')) return;
    try { const r = await api(`/v2/webhooks/${w.id}/secret`, { body: {} }); d.returnValue = 'cancel'; d.close(); showSecret(r.secret, 'New secret key'); } catch (err) { toast(err.message, true); }
  });
  d.onclose = async () => {
    if (d.returnValue !== 'ok') return;
    const fd = new FormData(f);
    const body = { name: fd.get('name'), url: fd.get('url'), account_id: fd.get('account_id') || null, enabled: fd.get('enabled') === 'on' };
    try {
      const r = await api('/v2/webhooks' + (isNew ? '' : '/' + w.id), { method: isNew ? 'POST' : 'PUT', body });
      if (isNew) showSecret(r.webhook.secret, 'Webhook added');
      else toast('Saved');
    } catch (err) { toast(err.message, true); }
    loadWebhooks();
  };
  d.returnValue = ''; d.showModal();
}
function showSecret(secret, title) {
  const d = $('#dialog');
  const f = $('#dialog-form');
  f.innerHTML = `<h2>${esc(title)}</h2>
    <p class="small">Secret key for verifying the signature (<code>X-Playdesc-Signature</code>). Store it with the receiver – it is only shown now. If the receiver doesn't need to verify the signature, you can skip it.</p>
    <div class="secret-box"><input readonly value="${esc(secret)}" id="wh-secret"><button type="button" id="wh-copy">Copy</button></div>
    <p class="small muted">Tip: click <strong>Test</strong> in the list to send a test request right away.</p>
    <div class="row"><button value="ok" class="primary">Done</button></div>`;
  $('#wh-copy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(secret); toast('Copied'); } catch { $('#wh-secret').select(); }
  });
  d.onclose = () => {};
  d.returnValue = ''; d.showModal();
}
$('#wh-new').addEventListener('click', () => webhookDialog(null));
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  try {
    await api('/login', { body: { name: f.get('name'), password: f.get('password') } });
    state.me = await api('/me');
    showV3();
  } catch (err) { $('#login-error').textContent = err.message; }
});
$('#logout').addEventListener('click', async () => { await api('/logout', { body: {} }); showLogin(); });

// ---------------- Users ----------------
const ROLE_LABEL = { admin: ['Admin', 'info'], user: ['User', 'neutral'] };
async function loadUsers() {
  loadInvites().catch(() => {});
  const { users, fixed, me } = await api('/users');
  const rows = [
    ...fixed.map((u) => ({ ...u, fixed: true })),
    ...users,
  ];
  $('#users-count').textContent = `${rows.length} ${rows.length === 1 ? 'person' : 'people'} can log in.`;
  $('#users-table tbody').innerHTML = rows.map((u) => {
    const [lbl, cls] = ROLE_LABEL[u.role] || [u.role, 'neutral'];
    const [fn, ...rest] = u.name.split(' ');
    const isMe = u.fixed ? me.fixed && me.name === u.name : me.id === u.id;
    return `<tr>
      <td><div class="name">${avatar(fn, rest.join(' '))}${esc(u.name)}${isMe ? ' <span class="muted small">(you)</span>' : ''}</div></td>
      <td><span class="chip ${cls}">${lbl}</span>${u.fixed ? ' <span class="chip neutral">Fixed</span>' : ''}</td>
      <td class="muted">${u.fixed ? '–' : u.last_login_at ? fmtDateTime(u.last_login_at) : 'Never'}</td>
      <td class="muted">${u.fixed ? 'Vercel' : `${fmtDateTime(u.created_at)}${u.created_by ? ' by ' + esc(u.created_by) : ''}`}</td>
      <td>${u.fixed ? '' : `<div class="actions"><button data-uedit="${u.id}">Edit</button>${isMe ? '' : `<button data-udel="${u.id}" class="danger">Delete</button>`}</div>`}</td>
    </tr>`;
  }).join('');
  $$('[data-uedit]').forEach((b) => b.addEventListener('click', () => userDialog(users.find((u) => u.id == b.dataset.uedit))));
  $$('[data-udel]').forEach((b) => b.addEventListener('click', async () => {
    const u = users.find((x) => x.id == b.dataset.udel);
    if (!confirm(`Delete ${u.name}? They are logged out immediately and can't log in again.`)) return;
    try { await api('/users/' + u.id, { method: 'DELETE' }); toast('User deleted'); } catch (err) { toast(err.message, true); }
    loadUsers();
  }));
}

function userDialog(u) {
  const d = $('#dialog');
  const f = $('#dialog-form');
  const isNew = !u;
  u = u || { name: '', role: 'user' };
  f.innerHTML = `<h2>${isNew ? 'New user' : 'Edit ' + esc(u.name)}</h2>
    <label>Name (used to log in) <input name="name" required maxlength="80" value="${esc(u.name)}" autocomplete="off"></label>
    <label>${isNew ? 'Password' : 'New password (leave blank to keep)'}
      <input name="password" type="text" minlength="8" ${isNew ? 'required' : ''} autocomplete="new-password" placeholder="At least 8 characters"></label>
    <div class="row" style="margin-top:0"><button type="button" id="gen-pw" class="link small">Generate a password for me</button></div>
    <label>Role <select name="role">
      <option value="user" ${u.role === 'user' ? 'selected' : ''}>User – can import, search and send</option>
      <option value="admin" ${u.role === 'admin' ? 'selected' : ''}>Admin – can also manage users</option>
    </select></label>
    <p class="small muted">Give the person the name and password. They can then change their password via <em>Change password</em> in the menu.</p>
    <div class="row"><button value="ok" class="primary">${isNew ? 'Add' : 'Save'}</button><button value="cancel" formnovalidate>Cancel</button></div>`;
  $('#gen-pw').addEventListener('click', () => {
    const chars = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const rnd = crypto.getRandomValues(new Uint32Array(12));
    f.password.value = Array.from(rnd, (n) => chars[n % chars.length]).join('');
  });
  d.onclose = async () => {
    if (d.returnValue !== 'ok') return;
    const body = Object.fromEntries(new FormData(f));
    if (!isNew && !body.password) delete body.password;
    try {
      await api('/users' + (isNew ? '' : '/' + u.id), { method: isNew ? 'POST' : 'PUT', body });
      toast(isNew ? `${body.name} can now log in` : 'Saved');
    } catch (err) { toast(err.message, true); }
    loadUsers();
  };
  d.returnValue = ''; d.showModal();
}
$('#new-user').addEventListener('click', () => userDialog(null));
$('#invite-user').addEventListener('click', () => inviteDialog());

// ---------------- Invitations (admins invite colleagues by email) ----------------
async function loadInvites() {
  const { invites } = await api('/invites');
  $('#invites-box').hidden = !invites.length;
  const now = Date.now();
  $('#invites-table tbody').innerHTML = invites.map((i) => {
    const expired = new Date(i.expires_at).getTime() < now;
    const status = expired ? '<span class="chip neutral">Expired</span>'
      : i.email_sent_at ? `<span class="chip warn">Invited</span> <span class="muted small">emailed ${fmtDateTime(i.email_sent_at)}</span>`
        : i.email_error ? `<span class="chip bad" title="${esc(i.email_error)}">Email not sent</span>` : '<span class="chip warn">Invited</span>';
    return `<tr>
      <td><strong>${esc(i.name || i.email)}</strong>${i.name ? `<div class="muted small">${esc(i.email)}</div>` : ''}</td>
      <td><span class="chip ${(ROLE_LABEL[i.role] || [])[1] || 'neutral'}">${(ROLE_LABEL[i.role] || [i.role])[0]}</span></td>
      <td>${status}${expired ? '' : `<div class="muted small">valid until ${fmtDate(i.expires_at)}</div>`}</td>
      <td class="muted small">${esc(i.created_by)}<div>${fmtDateTime(i.created_at)}</div></td>
      <td><div class="actions"><button data-inv-resend="${i.id}">Send again</button><button data-inv-revoke="${i.id}" class="danger">Withdraw</button></div></td>
    </tr>`;
  }).join('');
  $$('[data-inv-resend]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    try { inviteSent(await api(`/invites/${b.dataset.invResend}/resend`, { body: {} })); } catch (err) { toast(err.message, true); }
    loadInvites();
  }));
  $$('[data-inv-revoke]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm('Withdraw this invitation? The link stops working.')) return;
    try { await api(`/invites/${b.dataset.invRevoke}`, { method: 'DELETE' }); toast('Invitation withdrawn'); } catch (err) { toast(err.message, true); }
    loadInvites();
  }));
}
function inviteSent(r) {
  if (r.email.sent) { toast(`Invitation emailed to ${r.email.to}`); return; }
  // The email couldn't go out: show the link so it can be sent another way.
  const d = $('#dialog');
  const f = $('#dialog-form');
  f.innerHTML = `<h2>Send the link yourself</h2>
    <p class="small"><span class="error">The email could not be sent${r.email.error ? `: ${esc(r.email.error)}` : ''}.</span> Send this personal link to ${esc(r.email.to || 'the person')} another way (email, LinkedIn, Slack …). It works once and is valid for 14 days.</p>
    <div class="secret-box"><input id="inv-link" readonly value="${esc(r.link)}"><button type="button" id="inv-copy">Copy</button></div>
    <div class="row"><button value="cancel" class="primary">Done</button></div>`;
  $('#inv-copy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(r.link); toast('Link copied'); } catch { $('#inv-link').select(); }
  });
  d.onclose = null;
  d.returnValue = ''; d.showModal();
}
function inviteDialog() {
  const d = $('#dialog');
  const f = $('#dialog-form');
  f.innerHTML = `<h2>Invite a colleague</h2>
    <p class="small muted">They get an email with a personal link, choose their own login name and password, and connect their LinkedIn.</p>
    <div class="grid2">
      <label>Email <input name="email" type="email" required maxlength="200" autocomplete="off" placeholder="name@company.com"></label>
      <label>Name (optional) <input name="name" maxlength="80" autocomplete="off"></label>
    </div>
    <label>Role <select name="role">
      <option value="user">User – can work on the tasks and send messages</option>
      <option value="admin">Admin – can also manage Context, sources, settings and users</option>
    </select></label>
    <div class="row"><button value="ok" class="primary">Send invitation</button><button value="cancel" formnovalidate>Cancel</button></div>`;
  d.onclose = async () => {
    if (d.returnValue !== 'ok') return;
    const body = Object.fromEntries(new FormData(f));
    try { inviteSent(await api('/invites', { body })); } catch (err) { toast(err.message, true); }
    loadInvites().catch(() => {});
  };
  d.returnValue = ''; d.showModal();
}

$('#change-password').addEventListener('click', () => {
  const d = $('#dialog');
  const f = $('#dialog-form');
  f.innerHTML = `<h2>Change password</h2>
    <label>Current password <input name="current" type="password" required autocomplete="current-password"></label>
    <label>New password <input name="password" type="password" required minlength="8" autocomplete="new-password" placeholder="At least 8 characters"></label>
    <label>Repeat new password <input name="again" type="password" required minlength="8" autocomplete="new-password"></label>
    <div class="row"><button value="ok" class="primary">Change password</button><button value="cancel" formnovalidate>Cancel</button></div>`;
  d.onclose = async () => {
    if (d.returnValue !== 'ok') return;
    const b = Object.fromEntries(new FormData(f));
    if (b.password !== b.again) return toast("The new passwords don't match.", true);
    try { await api('/me/password', { body: { current: b.current, password: b.password } }); toast('Password changed'); } catch (err) { toast(err.message, true); }
  };
  d.returnValue = ''; d.showModal();
});

// ---------------- Back to playdesc (playdesc's admin viewing a customer) ----------------
$('#cust-back').addEventListener('click', async () => {
  try {
    await api('/admin/tenants/1/open', { body: {} });
    state.me = await api('/me');
    showV3();
  } catch (err) { toast(err.message, true); }
});

// ---------------- Accept an invitation (/?invite=…) ----------------
async function showInvite(token) {
  showOnly('#invite-view');
  const f = $('#invite-form');
  const fail = (msg) => {
    $('#invite-title').textContent = 'Invitation';
    $('#invite-sub').textContent = '';
    $('#invite-fields').hidden = true;
    $('#invite-error').textContent = msg;
    $('#invite-login').hidden = false;
  };
  let inv;
  try {
    const res = await fetch('/api/invite/' + encodeURIComponent(token));
    inv = await res.json().catch(() => ({}));
    if (!res.ok) return fail(inv.error || 'This invitation link is not valid.');
  } catch { return fail('Could not load the invitation. Check your connection and reload the page.'); }
  $('#invite-title').textContent = `Join ${inv.customer}`;
  $('#invite-sub').textContent = `You've been invited to ${inv.customer}'s playdesc. Choose a login name and a password.`;
  f.elements.name.value = inv.name || inv.email || '';
  f.onsubmit = async (e) => {
    e.preventDefault();
    $('#invite-error').textContent = '';
    if (f.elements.password.value !== f.elements.password2.value) { $('#invite-error').textContent = "The passwords don't match."; return; }
    const btn = $('button[type=submit]', f);
    btn.disabled = true;
    try {
      const res = await fetch('/api/invite/' + encodeURIComponent(token), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: f.elements.name.value, password: f.elements.password.value }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
      history.replaceState(null, '', '/');
      state.me = await api('/me');
      showV3();
      toast(`Welcome to ${inv.customer}!`);
    } catch (err) { $('#invite-error').textContent = err.message; } finally { btn.disabled = false; }
  };
}

// ---------------- Paying by card (Stripe) ----------------
const fmtDay = (d) => (d ? new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : '');
function priceSummary() {
  const b = state.me.billing;
  const p = b || null;
  if (!p) return '';
  return `<div class="billing-price"><div><strong>${kr(p.monthly)}</strong> per month</div><div class="muted small">${kr(p.base)}/month including up to ${p.included} LinkedIn accounts${p.extraAccounts ? ` + ${p.extraAccounts} extra × ${kr(p.extra)}` : `, then ${kr(p.extra)}/month per extra account`}. You have ${p.accounts} ${p.accounts === 1 ? 'account' : 'accounts'}.</div></div>`;
}
async function startCheckout(btn) {
  if (btn) { btn.disabled = true; btn.textContent = 'Opening Stripe…'; }
  try {
    const { url } = await api('/billing/checkout', { body: {} });
    location.href = url; // Stripe Checkout – it sends the user back to /?billing=done
  } catch (err) {
    toast(err.message, true);
    if ($('#billing-error')) $('#billing-error').textContent = err.message;
    if (btn) { btn.disabled = false; btn.textContent = btn.dataset.label || 'Pay with card'; }
  }
}
async function openPortal(btn) {
  if (btn) btn.disabled = true;
  try { const { url } = await api('/billing/portal', { body: {} }); location.href = url; } catch (err) { toast(err.message, true); if (btn) btn.disabled = false; }
}
/** The page a locked account sees: admins pay, others are asked to tell an admin. */
function showBilling() {
  const a = state.me.access || {};
  const admin = state.me.role === 'admin';
  $('#billing-title').textContent = a.subscriptionStatus === 'canceled' ? 'Your subscription has ended'
    : a.subscriptionStatus === 'unpaid' || a.subscriptionStatus === 'incomplete_expired' ? 'The payment did not go through' : 'Supercharge your LinkedIn Sales Navigator';
  const lead = a.paidFrom ? `Your free period is over – the account is paid from ${esc(fmtDay(a.paidFrom))}.` : 'This account is paid by card.';
  $('#billing-body').innerHTML = !a.stripeReady
    ? `<p class="muted">${lead} Card payment isn't available right now – contact playdesc and we'll sort it out.</p>`
    : admin
      ? `<p class="muted">${lead} Start the subscription to keep using playdesc – your lists, contacts and settings are all kept.</p>
        ${priceSummary()}
        <button id="billing-pay" class="primary block" data-label="Pay with card">Pay with card</button>
        <p class="small muted">Payment is handled securely by Stripe. You can change card, get receipts and cancel any time.</p>
        ${a.subscriptionStatus && a.subscriptionStatus !== 'incomplete' ? '<p class="small"><button class="link small" id="billing-portal">Manage payment details</button></p>' : ''}`
      : `<p class="muted">${lead} An admin of your company needs to start the subscription before you can continue. Ask them to log in to playdesc – they will be asked to pay by card.</p>`;
  $('#billing-error').textContent = '';
  const pay = $('#billing-pay');
  if (pay) pay.addEventListener('click', () => startCheckout(pay));
  const portal = $('#billing-portal');
  if (portal) portal.addEventListener('click', () => openPortal(portal));
  showOnly('#billing-view');
}
$('#billing-logout').addEventListener('click', () => $('#logout').click());
/** Before the paid date: a reminder to add a card (charged from that date). */
function renderTrialBanner() {
  const a = state.me.access || {};
  const el = $('#trial-banner');
  if (a.state !== 'trial' || a.subscribed || !a.stripeReady) { el.hidden = true; return; }
  const days = Math.max(0, Math.ceil((new Date(`${a.paidFrom}T00:00:00`) - new Date()) / 86400e3));
  el.innerHTML = `<span>Free until <strong>${esc(fmtDay(a.paidFrom))}</strong>${days <= 14 ? ` – ${days} ${days === 1 ? 'day' : 'days'} left` : ''}. After that playdesc needs a subscription to keep working.</span>`
    + (state.me.role === 'admin' ? ' <button class="small primary" id="trial-pay" data-label="Add card now">Add card now</button> <span class="small">Nothing is charged before then.</span>' : ' <span class="small">An admin of your company adds the card.</span>');
  el.hidden = false;
  const b = $('#trial-pay');
  if (b) b.addEventListener('click', () => startCheckout(b));
}
/** Back from Stripe Checkout. */
async function finishCheckout(sessionId) {
  history.replaceState(null, '', '/');
  try {
    await api('/billing/confirm', { body: { sessionId } });
    state.me = await api('/me');
    toast(state.me.access?.state === 'trial' ? 'Card saved – nothing is charged before your free period ends. Thank you!' : 'Thank you! Your subscription is active.');
  } catch (err) { toast(err.message, true); }
  showV3();
}

// ---------------- Start ----------------
(async () => {
  const q = new URLSearchParams(location.search);
  const invite = q.get('invite');
  if (invite) return showInvite(invite);
  try { state.me = await api('/me'); } catch { return showLogin(); }
  if (q.get('linkedin')) return finishLinkedinConnect(q.get('linkedin') === 'failed');
  if (q.get('billing') === 'done' && q.get('session_id')) return finishCheckout(q.get('session_id'));
  if (q.get('billing') === 'cancel') { history.replaceState(null, '', '/'); toast('Payment cancelled – nothing was charged.'); }
  showV3();
})();

// ---------------- CRM: Attio and HubSpot ----------------
const crmState = { on: false, cfg: null };
const clayState = { on: false, enrich: '', send: '' };
async function loadCrmFlag() {
  try {
    crmState.cfg = await api('/v2/crm');
    const was = crmState.on;
    crmState.on = Object.values(crmState.cfg).some((c) => c.connected);
    if (was !== crmState.on) document.body.classList.toggle('crm-on', crmState.on);
  } catch { crmState.on = false; }
  await loadClayFlag();
}
async function loadClayFlag(cfg) {
  try { setClayState(cfg || await api('/v2/clay')); } catch { setClayState(null); }
}
function setClayState(c) {
  clayState.on = !!(c && c.connected);
  clayState.enrich = clayState.on && c.enrich ? c.enrich.name : '';
  clayState.send = clayState.on && c.send ? c.send.name : '';
  clayState.workspace = clayState.on && c.account ? c.account.workspace : '';
  const wrap = $('#v3-discover-via-wrap');
  if (wrap) { wrap.hidden = !clayState.on; if (!clayState.on) $('#v3-discover-via').value = 'linkedin'; updateDiscoverGo(); }
}
function discoverVia() { const s = $('#v3-discover-via'); return s && clayState.on ? s.value : 'linkedin'; }
function updateDiscoverGo() { const b = $('#v3-discover-go'); if (b) b.textContent = discoverVia() === 'clay' ? 'Search Clay' : 'Search LinkedIn'; }
$('#v3-discover-via')?.addEventListener('change', updateDiscoverGo);

// Clay Enrich: run the chosen Clay function on a contact and show what it found.
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-clay-enrich], [data-clay-send]');
  if (!b) return;
  e.preventDefault(); e.stopPropagation();
  let p = null;
  try { p = JSON.parse(b.dataset.clayEnrich || b.dataset.claySend); } catch { return; }
  if (b.dataset.clayEnrich) clayEnrichDialog(p);
  else claySend(p, b);
});
async function claySend(p, b) {
  b.disabled = true; const label = b.textContent; b.textContent = 'Sending…';
  try {
    const r = await api('/v2/clay/send', { body: p });
    toast(`${p.name || 'The contact'} sent to “${r.routine}” in Clay`);
    b.textContent = 'Sent ✓';
    setTimeout(() => { b.textContent = label; b.disabled = false; }, 4000);
  } catch (err) { toast(err.message, true); b.textContent = label; b.disabled = false; }
}
async function clayEnrichDialog(p) {
  const d = $('#dialog');
  const f = $('#dialog-form');
  const who = esc(p.name || 'the contact');
  f.innerHTML = `<h2>Clay Enrich · ${who}</h2><div class="crm-body" id="clay-body"><div class="v3-research-wait"><span class="spinner"></span> Running “${esc(clayState.enrich)}” in Clay for ${who}… this usually takes 5–30 seconds.</div></div>
    <div class="row"><button value="cancel" class="primary">Close</button></div>`;
  d.classList.add('crm-dialog');
  d.onclose = () => d.classList.remove('crm-dialog');
  d.returnValue = ''; d.showModal();
  const show = (html) => { const box = $('#clay-body'); if (box && d.open) box.innerHTML = html; return !!(box && d.open); };
  try {
    let r = await api('/v2/clay/enrich', { body: p });
    for (let i = 0; r.status === 'in_progress' && i < 40; i++) {
      if (!show(`<div class="v3-research-wait"><span class="spinner"></span> Clay is still working on “${esc(r.routine || clayState.enrich)}”… we check again every few seconds.</div>`)) return;
      await new Promise((ok) => setTimeout(ok, 4000));
      r = await api(`/v2/clay/enrich/${encodeURIComponent(r.runId)}`, { body: p });
    }
    if (r.status === 'in_progress') { show('<div class="notice">Clay is taking unusually long. The result will be in Clay – try Clay Enrich again in a while.</div>'); return; }
    if (!r.ok) { show(`<section class="crm-sec"><h3>${esc(r.routine || 'Clay')}</h3><div class="crm-rec missing"><span class="chip neutral">Nothing found</span> <span class="muted small">${esc(r.error || 'Clay found nothing for this contact.')}</span></div></section>`); return; }
    const key = [r.email ? `<span class="crm-fact"><span class="muted">Email:</span> <a href="mailto:${esc(r.email)}">${esc(r.email)}</a></span>` : '', r.phone ? `<span class="crm-fact"><span class="muted">Phone:</span> <a href="tel:${esc(r.phone.replace(/[^\d+]/g, ''))}">${esc(r.phone)}</a></span>` : '', r.domain ? `<span class="crm-fact"><span class="muted">Website:</span> ${esc(r.domain)}</span>` : ''].join('');
    show(`<section class="crm-sec"><h3>${esc(r.routine || 'Clay')} <span class="muted small">· ${esc(crmDate(r.at))}</span></h3>
      ${key ? `<div class="crm-facts clay-key">${key}</div>` : '<p class="muted small">No email or phone number in the result.</p>'}
      ${r.rows.length ? `<div class="crm-sub">Everything Clay returned</div><dl class="clay-rows">${r.rows.map((x) => `<dt>${esc(x.label)}</dt><dd>${esc(x.value)}</dd>`).join('')}</dl>` : ''}
      ${r.email && crmState.on ? '<p class="muted small">CRM Sync and Create now use this email for the contact.</p>' : ''}
    </section>`);
  } catch (err) { show(`<div class="notice error">${esc(err.message)}</div>`); }
}

// Settings → Clay
async function loadClaySettings() {
  try {
    const c = await api('/v2/clay');
    $('#clay-status').innerHTML = c.connected ? `<span class="chip ok">Connected${c.keyHint ? ` · ${esc(c.keyHint)}` : ''}</span>` : c.broken ? '<span class="chip warn">Re-enter the key</span>' : '<span class="chip neutral">Not connected</span>';
    $('#clay-account').textContent = c.connected && c.account ? [c.account.workspace ? `Workspace: ${c.account.workspace}` : '', typeof c.account.credits === 'number' ? `${Math.round(c.account.credits).toLocaleString('en-GB')} credits left when connected` : '', c.connectedAt ? `connected ${crmDate(c.connectedAt)}${c.connectedBy ? ` by ${c.connectedBy}` : ''}` : ''].filter(Boolean).join(' · ') : '';
    $('#clay-test').hidden = !c.connected;
    $('#clay-remove').hidden = !c.connected && !c.broken;
    $('#clay-save').textContent = c.connected ? 'Replace key' : 'Connect';
    $('#clay-routines').hidden = !c.connected || state.me.role !== 'admin';
    setClayState(c);
    if (c.connected && state.me.role === 'admin') fillClayRoutines(c);
  } catch (err) { toast(err.message, true); }
}
function clayFillText(r) {
  if (!r) return '';
  const used = (r.inputs || []).filter((i) => i.field).map((i) => `${esc(i.name)} ← ${CLAY_FIELD[i.field] || i.field}`);
  return `${r.notListed ? `<span class="error">Clay doesn't list this routine for ${esc((clayState.workspace) || 'the workspace of your API key')} – check that the id comes from that workspace.</span> ` : ''}${used.length ? `Fills: ${used.join(', ')}.` : 'None of its inputs match contact fields.'}${r.unfilled && r.unfilled.length ? ` Left empty: ${esc(r.unfilled.join(', '))} (no matching contact field).` : ''}${r.missing && r.missing.length ? ` <span class="error">Needs ${esc(r.missing.join(', '))}, which playdesc can't fill – use another routine or rename the input in Clay.</span>` : ''}`;
}
const CLAY_FIELD = { profileUrl: 'LinkedIn URL', name: 'full name', first: 'first name', last: 'last name', company: 'company name', domain: 'company domain', title: 'job title', email: 'email', headline: 'LinkedIn headline' };
function fillClayRoutines(c) {
  for (const kind of ['enrich', 'send']) {
    const r = c[kind];
    $(`#clay-${kind}-id`).value = r ? r.id : '';
    $(`#clay-${kind}-inputs`).value = r && r.manual ? r.inputs.map((i) => i.name).join(', ') : '';
    $(`#clay-${kind}-current`).textContent = r ? `· ${r.name !== r.id ? `“${r.name}”` : 'in use'}` : '· not set';
    $(`[data-clay-routine-clear="${kind}"]`).hidden = !r;
    $(`#clay-${kind}-fill`).innerHTML = r ? clayFillText(r)
      : kind === 'enrich' ? 'A routine that finds data about a person, e.g. a work email finder.' : 'A routine that takes in a lead, e.g. one that adds it to a table.';
  }
}
const CLAY_KIND = { enrich: 'Clay Enrich', send: 'Send to Clay' };
async function saveClayRoutine(kind, id, inputs) {
  const c = await api(`/v2/clay/routine/${kind}`, { method: 'PUT', body: { id, inputs } });
  toast(id ? `${CLAY_KIND[kind]} now calls ${c[kind].name !== c[kind].id ? `“${c[kind].name}”` : c[kind].id}` : `${CLAY_KIND[kind]} turned off`);
  fillClayRoutines(c);
  setClayState(c);
}
$$('[data-clay-routine-save]').forEach((b) => b.addEventListener('click', async () => {
  const kind = b.dataset.clayRoutineSave;
  const id = $(`#clay-${kind}-id`).value.trim();
  if (!id) { toast('Enter the routine id first', true); $(`#clay-${kind}-id`).focus(); return; }
  b.disabled = true; b.textContent = 'Checking…';
  try { await saveClayRoutine(kind, id, $(`#clay-${kind}-inputs`).value.trim()); } catch (err) { toast(err.message, true); }
  b.disabled = false; b.textContent = 'Save';
}));
$$('[data-clay-routine-clear]').forEach((b) => b.addEventListener('click', async () => {
  try { await saveClayRoutine(b.dataset.clayRoutineClear, '', ''); } catch (err) { toast(err.message, true); }
}));
$('#clay-save').addEventListener('click', async () => {
  const b = $('#clay-save');
  const input = $('#clay-key');
  const key = input.value.trim();
  if (!key) { toast('Paste the API key first', true); input.focus(); return; }
  b.disabled = true; const label = b.textContent; b.textContent = 'Checking…';
  try {
    await api('/v2/clay', { method: 'PUT', body: { key } });
    input.value = '';
    toast('Clay connected – now enter which Clay routines to call');
  } catch (err) { toast(err.message, true); }
  b.disabled = false; b.textContent = label;
  loadClaySettings();
});
$('#clay-test').addEventListener('click', async () => {
  const b = $('#clay-test');
  b.disabled = true; b.textContent = 'Testing…';
  try { const r = await api('/v2/clay/test', { body: {} }); toast(`Works${r.account && r.account.workspace ? ` – ${r.account.workspace}` : ''}${typeof r.account.credits === 'number' ? ` · ${Math.round(r.account.credits).toLocaleString('en-GB')} credits left` : ''}`); } catch (err) { toast(err.message, true); }
  b.disabled = false; b.textContent = 'Test';
});
$('#clay-remove').addEventListener('click', async () => {
  if (!confirm('Remove the connection to Clay? The key is deleted from playdesc and the Clay buttons disappear. Nothing changes in Clay.')) return;
  try { await api('/v2/clay', { method: 'DELETE' }); toast('Clay removed'); } catch (err) { toast(err.message, true); }
  loadClaySettings();
});
/** The "CRM Sync", "Clay Enrich" and "Send to Clay" buttons for a contact – each only when that is set up. */
function crmBtn(p, cls = 'small') {
  if (!p || (!p.name && !p.profileUrl)) return '';
  const data = esc(JSON.stringify(p));
  const who = esc(p.name || 'the contact');
  return [
    crmState.on ? `<button type="button" class="${cls} crm-btn" data-crm="${data}" title="Check whether ${who} and their company are in your CRM, and what history there is">CRM Sync</button>` : '',
    clayState.enrich ? `<button type="button" class="${cls} crm-btn clay-btn" data-clay-enrich="${data}" title="Run “${esc(clayState.enrich)}” in Clay for ${who}">Clay Enrich</button>` : '',
    clayState.send ? `<button type="button" class="${cls} crm-btn clay-btn" data-clay-send="${data}" title="Send ${who} to “${esc(clayState.send)}” in Clay">Send to Clay</button>` : '',
  ].join('');
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-crm]');
  if (!b) return;
  e.preventDefault(); e.stopPropagation();
  let p = null;
  try { p = JSON.parse(b.dataset.crm); } catch { return; }
  crmDialog(p);
});
const CRM_KIND = { note: ['📝', 'Note'], email: ['✉️', 'Email'], call: ['📞', 'Call'], meeting: ['📅', 'Meeting'], task: ['☑️', 'Task'], list: ['📋', 'List'] };
const CRM_MATCH = { email: 'matched on email', linkedin: 'matched on the LinkedIn profile', name: 'matched on name – check it is the right person', domain: 'matched on the website', person: "the person's company in the CRM" };
function crmDate(s) { const d = new Date(s); return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' }); }
function crmRecord(rec, what, label, fallback) {
  if (!rec) return `<div class="crm-rec missing"><div class="crm-rec-head"><span class="chip neutral">Not in ${esc(label)}</span> <span class="muted small">No ${what} ${fallback ? `“${esc(fallback)}”` : ''} found</span></div></div>`;
  const facts = (rec.facts || []).map((f) => `<span class="crm-fact"><span class="muted">${esc(f.label)}${f.type ? ` (${esc(f.type)})` : ''}:</span> ${f.date ? esc(crmDate(f.value)) : esc(f.value)}</span>`).join('');
  return `<div class="crm-rec">
    <div class="crm-rec-head"><span class="chip ok">In ${esc(label)}</span> <strong>${esc(rec.name || '')}</strong>${rec.url ? ` <a href="${esc(rec.url)}" target="_blank" rel="noopener" class="small">Open in ${esc(label)} ↗</a>` : ''}</div>
    <div class="muted small">${[rec.title, rec.email, rec.domain].filter(Boolean).map(esc).join(' · ')}${rec.matchedBy ? `${rec.title || rec.email || rec.domain ? ' · ' : ''}${esc(CRM_MATCH[rec.matchedBy] || rec.matchedBy)}` : ''}${rec.others ? ` · ${rec.others} more with the same ${rec.matchedBy === 'name' ? 'name' : 'match'}` : ''}${rec.createdAt ? ` · in the CRM since ${esc(crmDate(rec.createdAt))}` : ''}</div>
    ${facts ? `<div class="crm-facts">${facts}</div>` : ''}
  </div>`;
}
function crmResult(r, p) {
  if (r.error) return `<section class="crm-sec"><h3>${esc(r.label)}</h3><div class="notice error">${esc(r.error)}</div></section>`;
  const history = (r.history || []).map((h) => {
    const [icon, kind] = CRM_KIND[h.kind] || ['•', h.kind];
    return `<li><span class="crm-ico" aria-hidden="true">${icon}</span><div class="crm-h-main"><div class="crm-h-top"><strong>${esc(h.title || kind)}</strong><span class="muted small">${esc(crmDate(h.at))}</span></div>
      <div class="muted small">${esc(kind)}${h.direction === 'in' ? ' · from them' : h.direction === 'out' ? ' · from you' : ''}${h.about === 'company' ? ' · on the company' : ''}</div>${h.text ? `<div class="crm-h-text">${esc(h.text)}</div>` : ''}</div></li>`;
  }).join('');
  const deals = (r.deals || []).map((d) => `<li><strong>${d.url ? `<a href="${esc(d.url)}" target="_blank" rel="noopener">${esc(d.name)}</a>` : esc(d.name)}</strong> <span class="muted small">${[d.stage, d.amount, d.closeDate ? `closes ${crmDate(d.closeDate)}` : ''].filter(Boolean).map(esc).join(' · ')}</span></li>`).join('');
  const nothing = !r.person && !r.company;
  const create = !r.person && r.canCreate && p.name
    ? `<div class="crm-create"><button type="button" class="primary small" data-crm-create="${esc(r.provider)}">Create</button>
        <span class="muted small">Adds ${esc(p.name)}${p.title ? ` (${esc(p.title)})` : ''} to ${esc(r.label)}${r.company ? `, linked to ${esc(r.company.name || p.company)}` : p.company ? `, and ${esc(p.company)} as a new company` : ''}${p.profileUrl ? ', with the LinkedIn profile' : ''}.</span></div>`
    : '';
  return `<section class="crm-sec">
    <h3>${esc(r.label)}${r.account ? ` <span class="muted small">· ${esc(r.account)}</span>` : ''}</h3>
    ${crmRecord(r.person, 'person', r.label, p.name)}
    ${crmRecord(r.company, 'company', r.label, r.company ? '' : (p.company || ''))}
    ${create}
    ${deals ? `<div class="crm-sub">Deals</div><ul class="crm-deals">${deals}</ul>` : ''}
    ${nothing ? '' : history ? `<div class="crm-sub">History <span class="muted small">– newest first</span></div><ul class="crm-history">${history}</ul>` : '<p class="muted small">No notes, emails, calls, meetings or tasks on them in the CRM.</p>'}
  </section>`;
}
async function crmDialog(p) {
  const d = $('#dialog');
  const f = $('#dialog-form');
  const who = esc(p.name || 'the contact');
  f.innerHTML = `<h2>CRM Sync · ${who}</h2><div class="crm-body" id="crm-body"><div class="v3-research-wait"><span class="spinner"></span> Looking up ${who} in your CRM…</div></div>
    <div class="row"><button value="cancel" class="primary">Close</button></div>`;
  d.classList.add('crm-dialog');
  d.onclose = () => d.classList.remove('crm-dialog');
  d.returnValue = ''; d.showModal();
  await crmLoad(p);
}
async function crmLoad(p) {
  try {
    const r = await api('/v2/crm/sync', { body: p });
    const box = $('#crm-body');
    if (!box) return;
    box.innerHTML = r.results.map((x) => crmResult(x, r.person)).join('') + `<p class="muted small">Checked ${esc(new Date(r.checkedAt).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' }))}${r.person.company ? ` · company: ${esc(r.person.company)}` : ''}</p>`;
    box.querySelectorAll('[data-crm-create]').forEach((b) => b.addEventListener('click', async () => {
      const label = b.dataset.crmCreate === 'attio' ? 'Attio' : b.dataset.crmCreate === 'hubspot' ? 'HubSpot' : 'the CRM';
      b.disabled = true; b.textContent = 'Creating…';
      try {
        const c = await api(`/v2/crm/${b.dataset.crmCreate}/create`, { body: { ...p, ...r.person } });
        toast(c.existed ? `${c.person.name} was already in ${label}` : `${c.person.name} created in ${label}${c.company && c.company.created ? ` together with ${c.company.name}` : ''}`);
        await crmLoad(p);
      } catch (err) {
        toast(err.message, true);
        b.disabled = false; b.textContent = 'Create';
      }
    }));
  } catch (err) {
    const box = $('#crm-body');
    if (box) box.innerHTML = `<div class="notice error">${esc(err.message)}</div>`;
  }
}

// Settings → CRM
async function loadCrmSettings() {
  try {
    const c = await api('/v2/crm');
    for (const p of ['attio', 'hubspot']) {
      const x = c[p];
      $(`#crm-${p}-status`).innerHTML = x.connected ? `<span class="chip ok">Connected${x.keyHint ? ` · ${esc(x.keyHint)}` : ''}</span>` : x.broken ? '<span class="chip warn">Re-enter the key</span>' : '<span class="chip neutral">Not connected</span>';
      $(`#crm-${p}-account`).textContent = x.connected && x.account ? `${x.account.name ? `${p === 'attio' ? 'Workspace' : 'Account'}: ${x.account.name}` : ''}${x.connectedAt ? ` · connected ${crmDate(x.connectedAt)}${x.connectedBy ? ` by ${x.connectedBy}` : ''}` : ''}` : '';
      $(`[data-crm-test="${p}"]`).hidden = !x.connected;
      $(`[data-crm-remove="${p}"]`).hidden = !x.connected && !x.broken;
      $(`[data-crm-save="${p}"]`).textContent = x.connected ? 'Replace key' : 'Connect';
    }
    crmState.cfg = c;
    crmState.on = Object.values(c).some((x) => x.connected);
  } catch (err) { toast(err.message, true); }
}
$$('[data-crm-save]').forEach((b) => b.addEventListener('click', async () => {
  const p = b.dataset.crmSave;
  const input = $(`#crm-${p}-key`);
  const key = input.value.trim();
  if (!key) { toast('Paste the API key first', true); input.focus(); return; }
  b.disabled = true; const label = b.textContent; b.textContent = 'Checking…';
  try {
    await api(`/v2/crm/${p}`, { method: 'PUT', body: { key } });
    input.value = '';
    toast(`${p === 'attio' ? 'Attio' : 'HubSpot'} connected – CRM Sync now shows on your contacts`);
  } catch (err) { toast(err.message, true); }
  b.disabled = false; b.textContent = label;
  loadCrmSettings();
}));
$$('[data-crm-test]').forEach((b) => b.addEventListener('click', async () => {
  b.disabled = true; b.textContent = 'Testing…';
  try { const r = await api(`/v2/crm/${b.dataset.crmTest}/test`, { body: {} }); toast(`Works${r.account && r.account.name ? ` – ${r.account.name}` : ''}`); } catch (err) { toast(err.message, true); }
  b.disabled = false; b.textContent = 'Test';
}));
$$('[data-crm-remove]').forEach((b) => b.addEventListener('click', async () => {
  const name = b.dataset.crmRemove === 'attio' ? 'Attio' : 'HubSpot';
  if (!confirm(`Remove the connection to ${name}? The key is deleted from playdesc and CRM Sync stops using ${name}. Nothing changes in ${name}.`)) return;
  try { await api(`/v2/crm/${b.dataset.crmRemove}`, { method: 'DELETE' }); toast(`${name} removed`); } catch (err) { toast(err.message, true); }
  loadCrmSettings();
}));

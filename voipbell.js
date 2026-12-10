// VoIPBell portal (eu1.voipbell.net) — login + fetch a panel's softphone QR.
// Reproduces the browser login: password = CryptoJS.AES.encrypt(plain, passphrase)
// where the passphrase rotates per page load and is scraped from the login page.
const axios = require('axios');
const CryptoJS = require('crypto-js');

const VB_URL = 'https://eu1.voipbell.net';
const VB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36';

const session = { cookies: {}, ts: 0 };
const qrCache = {};                 // account -> { payload, intercomId, ts }
const QR_TTL = 60 * 60 * 1000;      // 1h (QR payload is stable per panel)
let chain = Promise.resolve();      // serialize all portal ops (single session per user)

// Rolling debug log (viewable at /api/manager/voipbell-debug)
const debugLog = [];
function dbg(step, extra) {
  debugLog.push({ t: new Date().toISOString(), step, ...(extra || {}) });
  while (debugLog.length > 60) debugLog.shift();
}
function snippet(data) {
  try { return String(typeof data === 'object' ? JSON.stringify(data) : data).replace(/\s+/g, ' ').slice(0, 300); }
  catch (e) { return '(unprintable)'; }
}
function getDebug() { return debugLog.slice(-40); }

function cookieHeader() {
  return Object.entries(session.cookies).map(([k, v]) => `${k}=${v}`).join('; ');
}
function storeCookies(setCookie) {
  if (!setCookie) return;
  for (const c of (Array.isArray(setCookie) ? setCookie : [setCookie])) {
    const first = c.split(';')[0];
    const i = first.indexOf('=');
    if (i > 0) session.cookies[first.slice(0, i).trim()] = first.slice(i + 1).trim();
  }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function vbGet(url, extra = {}) {
  const res = await axios.get(url, {
    headers: { 'User-Agent': VB_UA, Cookie: cookieHeader(), ...extra },
    maxRedirects: 0, validateStatus: s => s >= 200 && s < 400, timeout: 20000,
  });
  storeCookies(res.headers['set-cookie']);
  dbg('GET', { url: url.split('?')[0] + (url.includes('print=') ? '?print' : url.includes('background=') ? '?list' : ''), status: res.status, len: String(res.data || '').length, body: snippet(res.data) });
  return res;
}
async function vbPostForm(url, fields, extra = {}) {
  const body = new URLSearchParams(fields).toString();
  const res = await axios.post(url, body, {
    headers: { 'User-Agent': VB_UA, Cookie: cookieHeader(),
      'Content-Type': 'application/x-www-form-urlencoded', ...extra },
    maxRedirects: 0, validateStatus: s => s >= 200 && s < 400, timeout: 20000,
  });
  storeCookies(res.headers['set-cookie']);
  return res;
}

// The portal's login page carries the password-encrypt login form. Detect it by
// those form markers (language-independent) — the prompt text itself is Spanish
// ("por favor introduzca los datos de acceso"), so matching English text failed
// and the page was wrongly treated as already-authenticated.
function isLoginPage(html) {
  if (typeof html !== 'string') return false;
  return /password_protect\(|do_login|index\.php\?a=login/i.test(html);
}

async function vbLogin() {
  const user = process.env.VOIPBELL_USER;
  const pass = process.env.VOIPBELL_PASS;
  if (!user || !pass) throw new Error('VoIPBell not configured (set VOIPBELL_USER / VOIPBELL_PASS)');

  // 1) GET the login page → scrape the rotating passphrase
  const page = await vbGet(`${VB_URL}/index.php`);
  const m = String(page.data).match(/CryptoJS\.AES\.encrypt\([^,]+,\s*["']([0-9a-fA-F]{16,})["']/);
  if (!m) {
    // No login form on the page — most likely we're already authenticated. Accept it.
    if (!isLoginPage(page.data)) { session.ts = Date.now(); return; }
    throw new Error('Could not scrape VoIPBell login passphrase');
  }
  const passphrase = m[1];

  // 2) encrypt exactly like the browser's password_protect()
  const encPass = CryptoJS.AES.encrypt(pass, passphrase).toString();

  // 3) small delay (the fresh passphrase must commit server-side) then POST
  await sleep(900);
  await vbPostForm(`${VB_URL}/index.php?a=login`,
    { username: user, password: encPass, do_login: '' },
    { Referer: `${VB_URL}/index.php` });

  // 4) verify
  const check = await vbGet(`${VB_URL}/index.php?p=intercom`);
  if (isLoginPage(check.data)) throw new Error('VoIPBell login failed (check creds / another session is active)');
  session.ts = Date.now();
}

async function ensureLogin() {
  if (session.ts && Date.now() - session.ts < 6 * 60 * 1000) return;  // trust a very recent login
  // Otherwise check the REAL auth state — only log in if actually logged out.
  // (Blindly re-logging in while the portal session is still valid returns the
  //  dashboard instead of the login form, so the passphrase scrape fails.)
  try {
    const r = await vbGet(`${VB_URL}/index.php?p=intercom`);
    if (!isLoginPage(r.data) && String(r.data).length > 500) { session.ts = Date.now(); return; }
  } catch (e) { /* fall through to login */ }
  // back-to-back logins can be rejected; retry a few times with back-off
  let lastErr;
  for (let i = 0; i < 4; i++) {
    try { await vbLogin(); return; }
    catch (e) { lastErr = e; await sleep(1000 * (i + 1)); }
  }
  throw lastErr;
}

// DataTables list query (minimal but with the columns the backend expects)
function listUrl(search, start = 0, length = 25) {
  const cols = ['action','name','client','description','softphones','monitors','card',
    'administration','pin_app','phonenumber_app','apartmentnumber_app','allow_ip','billing',
    'activated','last_register','status','validate_softphones'];
  const p = new URLSearchParams();
  p.set('background', 'intercom'); p.set('draw', '1');
  cols.forEach((c, i) => {
    p.set(`columns[${i}][data]`, c);
    p.set(`columns[${i}][searchable]`, 'true');
    p.set(`columns[${i}][orderable]`, 'false');
    p.set(`columns[${i}][search][value]`, '');
    p.set(`columns[${i}][search][regex]`, 'false');
  });
  p.set('order[0][column]', '1'); p.set('order[0][dir]', 'asc');
  p.set('start', String(start)); p.set('length', String(length));
  p.set('search[value]', search); p.set('search[regex]', 'false');
  p.set('_', String(Date.now()));
  return `${VB_URL}/index.php?${p.toString()}`;
}

// Extra intercoms (p=extraintercom) share the same name space as intercoms on the server — e.g. g510-010
// can be an extra intercom of t98_5_32. HAR: GET index.php?background=extraintercom&… (DataTables JSON).
function extraListUrl(search, start = 0, length = 1000) {
  const cols = ['action', 'name', 'description', 'intercom', 'extension', 'status'];
  const p = new URLSearchParams();
  p.set('background', 'extraintercom'); p.set('draw', '1');
  cols.forEach((c, i) => {
    p.set(`columns[${i}][data]`, c); p.set(`columns[${i}][name]`, '');
    p.set(`columns[${i}][searchable]`, 'true'); p.set(`columns[${i}][orderable]`, i ? 'true' : 'false');
    p.set(`columns[${i}][search][value]`, ''); p.set(`columns[${i}][search][regex]`, 'false');
  });
  p.set('order[0][column]', '1'); p.set('order[0][dir]', 'asc');
  p.set('start', String(start)); p.set('length', String(length));
  p.set('search[value]', search); p.set('search[regex]', 'false');
  p.set('_', String(Date.now()));
  return `${VB_URL}/index.php?${p.toString()}`;
}
// [{ name, intercom }] of extra intercoms matching `search` (null if the answer isn't JSON).
async function extraRows(search) {
  const all = [];
  for (let start = 0, page = 0; page < 20; page++) {
    const res = await vbGet(extraListUrl(search, start, 1000), { 'X-Requested-With': 'XMLHttpRequest', Referer: `${VB_URL}/index.php?p=extraintercom` });
    let d = res.data;
    if (typeof d === 'string') { try { d = JSON.parse(d); } catch (e) { d = null; } }
    if (!d || !Array.isArray(d.data)) { dbg('extra:not_json', { search }); return page ? all : null; }
    d.data.forEach(r => all.push({ name: stripTags(r.name), intercom: stripTags(r.intercom) }));
    start += d.data.length;
    if (!d.data.length || d.data.length < 1000 || start >= (parseInt(d.recordsFiltered || 0, 10) || 0)) break;
  }
  return all;
}

// Fetch the QR "manual loading" payload for a VoIPBell account (intercom name).
// Returns { account, intercomId, payload }. payload is the base64 the QR encodes.
async function getQrForAccount(account) {
  const acct = String(account || '').trim();
  if (!acct) throw new Error('account required');

  const cached = qrCache[acct];
  if (cached && Date.now() - cached.ts < QR_TTL) return { account: acct, intercomId: cached.intercomId, payload: cached.payload };

  // serialize portal access (single session)
  const run = chain.then(async () => {
    dbg('getQr:start', { account: acct });

    // Fetch the list, parsing to JSON; one re-login + retry if it comes back as
    // HTML / a redirect / the login page (non-JSON).
    async function fetchList(search) {
      await ensureLogin();
      const res = await vbGet(listUrl(search || acct), { 'X-Requested-With': 'XMLHttpRequest', Referer: `${VB_URL}/index.php?p=intercom` });
      if (typeof res.data === 'object' && res.data && res.data.data) return res.data;       // already JSON
      if (typeof res.data === 'string') { try { return JSON.parse(res.data); } catch (e) {} }
      return null; // not JSON (redirect/login/html)
    }

    let data = await fetchList();
    if (!data) { dbg('list:not-json → re-login+retry'); session.ts = 0; data = await fetchList(); }
    if (!data) throw new Error('Unexpected VoIPBell list response (not JSON) — see voipbell-debug');

    let rows = (data && data.data) || [];
    dbg('list:ok', { rows: rows.length, names: rows.slice(0, 5).map(r => r.name) });
    const exact = rr => rr.find(r => String(r.name).trim().toLowerCase() === acct.toLowerCase());
    // The VoIPBell search is case-sensitive ("T98_5_007" finds nothing, the account is "t98_5_007") —
    // retry in lowercase. Only an EXACT name match counts: never fall back to another account's QR.
    if (!exact(rows) && acct !== acct.toLowerCase()) {
      const d2 = await fetchList(acct.toLowerCase());
      rows = (d2 && d2.data) || [];
      dbg('list:lowercase', { rows: rows.length, names: rows.slice(0, 5).map(r => r.name) });
    }
    const row = exact(rows);
    if (!row) { dbg('row:not-found', { account: acct, got: rows.map(r => r.name) }); throw new Error(`VoIPBell account "${acct}" not found`); }

    const idm = String(row.action).match(/print=(\d+)/);
    if (!idm) { dbg('id:not-found', { name: row.name, action: snippet(row.action) }); throw new Error('Could not find intercom id for ' + acct); }
    const intercomId = idm[1];
    dbg('matched', { name: row.name, intercomId });

    const printPage = await vbGet(`${VB_URL}/index.php?p=intercom&print=${intercomId}`, { Referer: `${VB_URL}/index.php?p=intercom` });
    const pm = String(printPage.data).match(/(eyJ[A-Za-z0-9+/=]{20,})/);
    if (!pm) throw new Error('Could not extract QR payload from print page');
    const payload = pm[1];

    qrCache[acct] = { payload, intercomId, ts: Date.now() };
    return { account: acct, intercomId, payload };
  });
  chain = run.catch(() => {});   // keep the chain alive even on error
  return run;
}

// ── Create a new intercom account — ported 1:1 from ResidentEnroll voipbell_create_account ──
function rand5() { const a = 'abcdefghijklmnopqrstuvwxyz'; let s = ''; for (let i = 0; i < 5; i++) s += a[Math.floor(Math.random() * 26)]; return s; }
function multipart(fields, boundary) {
  // fields: ['text', name, value] | ['file', name, filename, ctype, Buffer]
  const parts = [];
  for (const f of fields) {
    parts.push(Buffer.from('--' + boundary + '\r\n'));
    if (f[0] === 'text') {
      parts.push(Buffer.from(`Content-Disposition: form-data; name="${f[1]}"\r\n\r\n`));
      parts.push(Buffer.from(String(f[2]), 'utf8'));
    } else {
      parts.push(Buffer.from(`Content-Disposition: form-data; name="${f[1]}"; filename="${f[2]}"\r\nContent-Type: ${f[3]}\r\n\r\n`));
      parts.push(f[4]);
    }
    parts.push(Buffer.from('\r\n'));
  }
  parts.push(Buffer.from('--' + boundary + '--\r\n'));
  return Buffer.concat(parts);
}
async function listRows(search) {
  const res = await vbGet(listUrl(search), { 'X-Requested-With': 'XMLHttpRequest', Referer: `${VB_URL}/index.php?p=intercom` });
  let d = res.data;
  if (typeof d === 'string') { try { d = JSON.parse(d); } catch (e) { d = null; } }
  return d && Array.isArray(d.data) ? d.data : null;
}
async function accountExists(name) {
  const rows = await listRows(name);
  if (!rows) return null; // unknown (not JSON)
  return rows.some(r => String(r.name || '').trim() === String(name).trim());
}
// Debug helpers for the create flow: what fields does the portal's add form expect, and what
// message did it show after our POST? (kept in lastCreate, shown at /api/manager/voipbell/create-debug)
let lastCreate = null;
function formFields(html) {
  const out = []; const h = String(html || '');
  for (const m of h.matchAll(/<(input|select|textarea)\b[^>]*name=["']([^"']+)["'][^>]*>/gi)) {
    const tag = m[0]; const type = (tag.match(/type=["']([^"']+)["']/i) || [])[1] || m[1].toLowerCase();
    const val = (tag.match(/value=["']([^"']*)["']/i) || [])[1];
    const f = { name: m[2], type, required: /\brequired\b/i.test(tag) };
    if (val != null && type !== 'password') f.value = val.slice(0, 40);
    if (m[1].toLowerCase() === 'select') {
      const close = h.indexOf('</select>', m.index);
      const body = h.slice(m.index, close > 0 ? close : m.index + 4000);
      f.options = [...body.matchAll(/<option[^>]*value=["']([^"']*)["'][^>]*>([^<]*)/gi)].slice(0, 25).map(o => (o[1] + '=' + o[2].trim()).slice(0, 50));
    }
    out.push(f);
  }
  return out;
}
function pageMessages(html) {
  const h = String(html || ''); const msgs = [];
  const re = /<(div|span|p|li|small)[^>]*class=["'][^"']*(alert|error|invalid-feedback|text-danger|danger|warning|notice|message)[^"']*["'][^>]*>([\s\S]{0,400}?)<\/\1>/gi;
  for (const m of h.matchAll(re)) { const t = m[3].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(); if (t) msgs.push(t.slice(0, 200)); }
  for (const m of h.matchAll(/(?:alert|swal|toastr\.\w+)\(\s*["']([^"']{3,200})["']/gi)) msgs.push('js: ' + m[1]);
  const title = (h.match(/<h[1-4][^>]*>([\s\S]{0,120}?)<\/h[1-4]>/i) || [])[1];
  if (title) msgs.push('h: ' + title.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
  return [...new Set(msgs)].slice(0, 15);
}
function getCreateDebug() { return lastCreate; }

function hiddenInputs(html) {
  const out = {};
  for (const m of String(html || '').matchAll(/<input[^>]*type=["']hidden["'][^>]*>/gi)) {
    const nm = m[0].match(/name=["']([^"']+)["']/); const vl = m[0].match(/value=["']([^"']*)["']/);
    if (nm) out[nm[1]] = vl ? vl[1] : '';
  }
  return out;
}

// Names the portal refused with "nombre ya existe" although they're not in our list (taken on the
// server by another user / a deleted account). Skipped when suggesting the next free number.
const takenNames = new Set();

// Returns { created, already, adminUser, adminPass }.
async function createAccount(name, client) {
  const acct = String(name || '').trim();
  const cli = String(client || '').trim() || 'not assigned';
  if (!acct) throw new Error('name required');
  const run = chain.then(async () => {
    dbg('create:start', { name: acct, client: cli });
    await ensureLogin();
    let ex = await accountExists(acct);
    if (ex === null) { session.ts = 0; await ensureLogin(); ex = await accountExists(acct); }
    if (ex === null) throw new Error('Unexpected VoIPBell list response (not JSON) — see voipbell-debug');
    if (ex) { dbg('create:already', { name: acct }); return { created: true, already: true }; }
    try {
      const ext = (await extraRows(acct)) || [];
      const hitX = ext.find(r => r.name.toLowerCase() === acct.toLowerCase());
      if (hitX) {
        takenNames.add(acct.toLowerCase());
        dbg('create:taken_by_extra', { name: acct, intercom: hitX.intercom });
        const err = new Error('השם ' + acct + ' תפוס — הוא קיים כאינטרקום נוסף (extra intercom) של ' + (hitX.intercom || 'מערכת אחרת') + '. בחר מספר אחר.');
        err.code = 'NAME_TAKEN'; throw err;
      }
    } catch (e) { if (e.code === 'NAME_TAKEN') throw e; dbg('extra:error', { error: e.message }); }

    const adminUser = rand5(), adminPass = rand5();
    for (let attempt = 1; attempt <= 3; attempt++) {
      const form = await vbGet(`${VB_URL}/index.php?p=intercom&subpage=addmod`, { Referer: `${VB_URL}/index.php?p=intercom` });
      if (isLoginPage(form.data)) { session.ts = 0; await ensureLogin(); continue; }
      const hidden = hiddenInputs(form.data);
      if (attempt === 1) {
        const ff = formFields(form.data);
        lastCreate = { at: new Date().toISOString(), name: acct, client: cli, formLen: String(form.data || '').length,
          formFields: ff, posts: [] };
      }
      const fields = [
        ['text', 'intercom[name]', acct],
        ['text', 'intercom[client]', cli],
        ['text', 'intercom[description]', 'דלת כניסה'],
        ['text', 'intercom[parameters][deviceType]', 'other'],
        ['text', 'intercom[parameters][sipPassword]', 'Tador@032'],
        ['text', 'intercom[parameters][sip][transport]', 'udp'],
        ['text', 'intercom[parameters][sip][port]', '5071'],
        ['text', 'intercom[parameters][webservice_licence][username]', 'Tador'],
        ['text', 'intercom[parameters][webservice_licence][password]', 'Tador20Tech19'],
        ['text', 'intercom[parameters][type_template]', 'template'],
        ['text', 'intercom[parameters][titleColor]', '#3eb5c0'],
        ['text', 'intercom[parameters][logo]', 'default'],
        ['file', 'logo', '', 'application/octet-stream', Buffer.alloc(0)],
        ['text', 'intercom[parameters][template_intercom_id]', '2'],
        ['text', 'intercom[admin_username]', adminUser],
        ['text', 'intercom[admin_password]', adminPass],
        ['text', 'intercom[parameters][billing_name]', ''],
        ['text', 'intercom[parameters][pin_code]', ''],
        ['text', 'intercom[parameters][relay_1_option_open_door]', 'dtmf'],
        ['text', 'intercom[parameters][relay_1_code]', '31'],
        ['text', 'intercom[parameters][relay_2_option_open_door]', 'dtmf'],
        ['text', 'intercom[parameters][relay_2_code]', '32'],
        ['text', 'intercom[parameters][allow_ip]', ''],
        ['text', 'intercom[parameters][valid][type]', 'no'],
        ['text', 'intercom[parameters][valid][softphones]', ''],
        ['text', 'intercom[parameters][vpn_l2tp_ip]', ''],
        ['text', 'doadd', 'add'],
      ];
      const present = new Set(fields.map(f => f[1]));
      for (const [k, v] of Object.entries(hidden)) if (!present.has(k)) fields.push(['text', k, v]);
      const boundary = '----GenesisTracer' + Date.now().toString(16) + Math.random().toString(16).slice(2);
      const body = multipart(fields, boundary);
      try {
        const res = await axios.post(`${VB_URL}/index.php?p=intercom`, body, {
          headers: { 'User-Agent': VB_UA, Cookie: cookieHeader(), 'Content-Type': 'multipart/form-data; boundary=' + boundary,
            Referer: `${VB_URL}/index.php?p=intercom&subpage=addmod`, Accept: 'text/html,*/*' },
          maxRedirects: 0, validateStatus: s => s >= 200 && s < 400, timeout: 30000,
        });
        storeCookies(res.headers['set-cookie']);
        const msgs = pageMessages(res.data);
        dbg('create:POST', { attempt, status: res.status, location: res.headers.location || '', messages: msgs });
        if (lastCreate) lastCreate.posts.push({ attempt, status: res.status, location: res.headers.location || '', len: String(res.data || '').length,
          messages: msgs, isLogin: isLoginPage(res.data), sentFields: fields.map(f => f[1]),
          missingFromForm: lastCreate.formFields.map(f => f.name).filter(n => !fields.some(x => x[1] === n)) });
        if (msgs.some(m => /ya existe/i.test(String(m)))) {
          takenNames.add(acct.toLowerCase());
          dbg('create:name_taken', { name: acct });
          const err = new Error('השם ' + acct + ' כבר תפוס בשרת VoIPBell (לא מופיע ברשימה שלנו — כנראה חשבון של משתמש אחר או חשבון שנמחק). בחר מספר אחר.');
          err.code = 'NAME_TAKEN'; throw err;
        }
      } catch (e) { if (e.code === 'NAME_TAKEN') throw e; dbg('create:POST_error', { attempt, error: e.message }); }
      await sleep(1300);
      if (await accountExists(acct)) { dbg('create:ok', { name: acct, attempt }); qrCache[acct] = undefined; return { created: true, already: false, adminUser, adminPass }; }
      dbg('create:not-found-yet', { attempt });
    }
    throw new Error('יצירת החשבון לא אומתה ב-VoIPBell אחרי 3 ניסיונות — ראה voipbell-debug');
  });
  chain = run.catch(() => {});
  return run;
}

// All accounts whose name starts with `prefix` (e.g. t98 / g510), natural-sorted like ResidentEnroll vb_list_t98.
// Returns { prefix, count, last, next, recent:[...last 5] }.
const natKey = s => String(s).split(/(\d+)/).map(t => (/^\d+$/.test(t) ? t.padStart(12, '0') : t.toLowerCase())).join('');
function stripTags(s) { return String(s || '').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").trim(); }
function nextName(name) {
  // increment the LAST number in the name, keeping its zero padding: t98_5_037 -> t98_5_038
  const m = String(name).match(/^(.*?)(\d+)(\D*)$/);
  if (!m) return '';
  const n = String(parseInt(m[2], 10) + 1).padStart(m[2].length, '0');
  return m[1] + n + m[3];
}
async function lastByPrefix(prefix) {
  const pre = String(prefix || '').trim().toLowerCase();
  if (!pre) throw new Error('prefix required');
  const run = chain.then(async () => {
    await ensureLogin();
    const names = new Set();
    let start = 0;
    for (let page = 0; page < 20; page++) {
      let res = await vbGet(listUrl(pre, start, 1000), { 'X-Requested-With': 'XMLHttpRequest', Referer: `${VB_URL}/index.php?p=intercom` });
      let d = res.data;
      if (typeof d === 'string') { try { d = JSON.parse(d); } catch (e) { d = null; } }
      if (!d && page === 0) { session.ts = 0; await ensureLogin(); res = await vbGet(listUrl(pre, start, 1000), { 'X-Requested-With': 'XMLHttpRequest' }); d = res.data; if (typeof d === 'string') { try { d = JSON.parse(d); } catch (e) { d = null; } } }
      if (!d || !Array.isArray(d.data)) throw new Error('Unexpected VoIPBell list response (not JSON) — see voipbell-debug');
      d.data.forEach(r => { const n = stripTags(r.name); if (n.toLowerCase().startsWith(pre)) names.add(n); });
      start += d.data.length;
      const total = parseInt(d.recordsFiltered || d.recordsTotal || 0, 10) || 0;
      if (!d.data.length || d.data.length < 1000 || start >= total) break;
    }
    // Extra intercoms use the same name space — a number used by an extra intercom isn't free.
    const extraNames = new Set();
    try { ((await extraRows(pre)) || []).forEach(r => { if (r.name.toLowerCase().startsWith(pre)) extraNames.add(r.name.toLowerCase()); }); }
    catch (e) { dbg('extra:error', { error: e.message }); }
    // Running number = everything after the fixed prefix (t98_5_037 -> 37). Suggest the FIRST FREE
    // number (a gap left by a deleted account), else highest+1. Keep the usual zero padding.
    const nums = new Map(); const widths = {};
    for (const n of names) {
      const rest = n.slice(pre.length);
      if (!/^\d+$/.test(rest)) continue;
      nums.set(parseInt(rest, 10), n); widths[rest.length] = (widths[rest.length] || 0) + 1;
    }
    const sortedNums = [...nums.keys()].sort((a, b) => a - b);
    const max = sortedNums.length ? sortedNums[sortedNums.length - 1] : 0;
    const width = Number(Object.entries(widths).sort((a, b) => b[1] - a[1])[0]?.[0] || 0);
    const fmt = n => pre + String(n).padStart(width, '0');
    const free = [];
    const usedByExtra = n => [...extraNames].some(x => /^\d+$/.test(x.slice(pre.length)) && parseInt(x.slice(pre.length), 10) === n);
    for (let i = 1; i < max && free.length < 50; i++) if (!nums.has(i) && !takenNames.has(fmt(i).toLowerCase()) && !usedByExtra(i)) free.push(i);
    let nextNum = free.length ? free[0] : max + 1;
    while (!free.length && (usedByExtra(nextNum) || takenNames.has(fmt(nextNum).toLowerCase()))) nextNum++;
    const last = max ? nums.get(max) : '';
    dbg('lastByPrefix', { prefix: pre, count: nums.size, last, free: free.slice(0, 10), skippedTaken: [...takenNames].filter(n => n.startsWith(pre)), extra: [...extraNames] });
    return { prefix: pre, count: nums.size, last, next: fmt(nextNum), nextIsGap: free.length > 0,
      free: free.map(fmt), extraCount: extraNames.size, recent: sortedNums.slice(-5).reverse().map(n => nums.get(n)) };
  });
  chain = run.catch(() => {});
  return run;
}

module.exports = { getCreateDebug, getQrForAccount, getDebug, createAccount, lastByPrefix, _nextName: nextName, _natKey: natKey };

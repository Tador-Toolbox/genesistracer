// ==================== GENESIS GYM PORTAL ====================
// Separate management portal for gym managers (public/gym.html).
// Self-contained: own collections (gyms, gym_sessions, gym_plans, gym_members,
// gym_entries, gym_actions), own login, own routes under /api/gym/* plus a few
// admin routes under /api/manager/gyms/*. Does not touch any existing route.
//
// Panel writes are deliberately limited to ONE member at a time (push-face).
// Freeze / renew / expiry write-back to the panel is NOT automated yet: it waits
// for the test-panel check (TODO list). Until then those actions update the
// portal and mark the member panelSync = 'needs_update'.

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { ObjectId } = require('mongodb');

const SESSION_HOURS = 12;
const EXPIRING_DAYS = 7;
const TZ = 'Asia/Jerusalem';

module.exports = function registerGym(app, deps) {
  const {
    db, resolvePanelAddress, panelHttpPost, panelHttpGetWithHeaders,
    getAllPanelFaces, deleteFaceFromPanel, relayPostViaCurl, panelHttpPostWithHeaders, exec, axios, upload, cloudinary, loginLimiter, logActivity,
    openInNexhome,
  } = deps;

  // ---------- in-memory debug log (read-only route: /api/gym/debug) ----------
  const DEBUG_MAX = 300;
  const debugLog = [];
  function dbg(gymId, event, data) {
    debugLog.push({ at: new Date().toISOString(), gymId: gymId ? String(gymId) : null, event, data });
    if (debugLog.length > DEBUG_MAX) debugLog.shift();
    console.log(`🏋️ [gym] ${event}`, data ? JSON.stringify(data).slice(0, 300) : '');
  }

  // ---------- helpers ----------
  const database = () => db.connectDB();
  const oid = (id) => { try { return new ObjectId(String(id)); } catch (e) { return null; } };
  const cleanMac = (m) => String(m || '').replace(/[:\-\s]/g, '').toUpperCase();
  const cleanPhone = (p) => String(p || '').replace(/[^\d]/g, '');
  // Every link we build and send uses the public domain (old onrender.com links keep working: same server).
  const PUBLIC_URL = (process.env.PUBLIC_BASE_URL || 'https://genesis.tador.com').replace(/\/$/, '');
  // The name customers see in messages and on their pages: the display name the gym set, else the account name.
  const gymLabel = (g) => (g && String(g.displayName || '').trim()) || (g && g.name) || '';
  const isAdmin = (b) => b && b.username === (process.env.ADMIN_USER || 'admin') && b.password === process.env.ADMIN_PASS;
  const genPassword = () => {
    const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    let s = ''; for (let i = 0; i < 8; i++) s += chars[crypto.randomInt(chars.length)];
    return s;
  };

  // Wall-clock time in Jerusalem → epoch ms. dateStr 'YYYY-MM-DD'.
  function jerusalemMs(dateStr, hh = 0, mm = 0, ss = 0) {
    const [y, m, d] = String(dateStr).split('-').map(Number);
    const guess = Date.UTC(y, m - 1, d, hh, mm, ss);
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(new Date(guess)).reduce((a, p) => (a[p.type] = p.value, a), {});
    const asIfUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
    return guess - (asIfUtc - guess);
  }
  function todayStr(offsetDays = 0) {
    const d = new Date(Date.now() + offsetDays * 86400000);
    return new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(d); // YYYY-MM-DD
  }
  // Membership of N months from a start date: last valid day = start + N months - 1 day.
  // Example: start 2026-11-16, 1 month → valid until 2026-12-15. Jan 31 + 1 month clamps to Feb 28.
  function monthsEnd(startStr, months) {
    const [y, m, d] = startStr.split('-').map(Number);
    const lastDay = new Date(Date.UTC(y, m - 1 + months + 1, 0)).getUTCDate();
    // Start day missing in the target month (e.g. Jan 31 → Feb): valid to that month's last day.
    if (d > lastDay) return new Date(Date.UTC(y, m - 1 + months, lastDay)).toISOString().slice(0, 10);
    const t = new Date(Date.UTC(y, m - 1 + months, d));
    return addDays(t.toISOString().slice(0, 10), -1);
  }
  const parseMonths = (v) => { const n = parseInt(v, 10); return n >= 1 && n <= 12 ? n : null; };
  // Default months for a time plan. 'monthly' = 1. Old plans saved as 'days' (before 2.3.0) keep
  // working as calendar months: 30 days → 1 month, 90 → 3 months (1–12).
  const planMonths = (plan) => (plan.durationType === 'days' ? Math.min(12, Math.max(1, Math.round((plan.durationValue || 30) / 30))) : 1);
  function addDays(dateStr, n) {
    const [y, m, d] = dateStr.split('-').map(Number);
    const t = new Date(Date.UTC(y, m - 1, d + n));
    return t.toISOString().slice(0, 10);
  }

  // ---------- entry log retention (2.5.0) ----------
  // Each gym keeps its entry log (gym_entries) for logDays; older entries are deleted every night.
  // Default one month. Example: logDays 30 → on Dec 28 the oldest entry kept is from Nov 28.
  const LOG_DAYS_DEFAULT = 30;
  const LOG_DAYS_OPTIONS = [30, 60, 90, 182, 365, 730];
  const LOG_PERIOD_HE = { 30: 'חודש', 60: 'חודשיים', 90: '3 חודשים', 182: 'חצי שנה', 365: 'שנה', 730: 'שנתיים' };
  const logDaysOf = (g) => (LOG_DAYS_OPTIONS.includes(g && g.logDays) ? g.logDays : LOG_DAYS_DEFAULT);
  const logCutoff = (g) => new Date(Date.now() - logDaysOf(g) * 86400000);
  const logPeriodHe = (days) => LOG_PERIOD_HE[days] || `${days} ימים`;

  // Effective status of a member, computed (never stored as truth).
  function memberStatus(m) {
    const today = todayStr();
    if (m.frozen) return 'frozen';
    if (m.entriesLeft !== undefined && m.entriesLeft !== null && m.entriesLeft <= 0) return 'expired';
    if (!m.endDate || m.endDate < today) return 'expired';
    if (m.endDate <= todayStr(EXPIRING_DAYS)) return 'expiring';
    return 'active';
  }
  function publicMember(m, plansById) {
    const plan = plansById ? plansById[String(m.planId)] : null;
    return {
      id: String(m._id), firstName: m.firstName, lastName: m.lastName, phone: m.phone,
      planId: m.planId ? String(m.planId) : null, planName: plan ? plan.name : '',
      startDate: m.startDate, endDate: m.endDate, entriesLeft: m.entriesLeft ?? null,
      frozen: !!m.frozen, frozenUntil: m.frozenUntil || null,
      status: memberStatus(m), notes: m.notes || '', faceSaved: !!m.snapshot,
      consent: !!m.consent, card: m.card || '', pin: m.pin || '',
      faceOnPanel: !!(m.face && m.face.panels && Object.keys(m.face.panels).length),
      pinOnPanel: !!(m.creds && m.creds.pin && Object.keys(m.creds.pin).length),
      cardOnPanel: !!(m.creds && m.creds.card && Object.keys(m.creds.card).length),
      enrollPending: !!(m.enrollToken && m.enrollExpires && new Date(m.enrollExpires) > new Date()),
      panelSync: m.panelSync || 'none', lastEntry: m.lastEntry || null,
      createdAt: m.createdAt,
    };
  }
  async function plansMap(d, gymId) {
    const plans = await d.collection('gym_plans').find({ gymId }).toArray();
    return Object.fromEntries(plans.map(p => [String(p._id), p]));
  }
  async function logAction(gymId, memberId, action, by, details = {}) {
    try {
      const d = await database();
      await d.collection('gym_actions').insertOne({ gymId, memberId: memberId || null, action, by: by || null, details, at: new Date() });
    } catch (e) { dbg(gymId, 'action_log_error', { error: e.message }); }
  }

  // ---------- indexes ----------
  (async () => {
    try {
      const d = await database();
      await d.collection('gyms').createIndex({ loginPhone: 1 }, { unique: true });
      await d.collection('gym_sessions').createIndex({ token: 1 }, { unique: true });
      await d.collection('gym_sessions').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
      await d.collection('gym_members').createIndex({ gymId: 1, lastName: 1 });
      await d.collection('gym_entries').createIndex({ gymId: 1, time: -1 });
      await d.collection('gym_entries').createIndex({ gymId: 1, key: 1 }, { unique: true });
      await d.collection('gym_signup_links').createIndex({ token: 1 }, { unique: true });
    } catch (e) { console.log('🏋️ [gym] index init:', e.message); }
  })();

  // ---------- auth middleware ----------
  async function gymAuth(req, res, next) {
    try {
      const token = req.headers['x-gym-token'];
      if (!token) return res.status(401).json({ success: false, error: 'not_logged_in' });
      const d = await database();
      const s = await d.collection('gym_sessions').findOne({ token, expiresAt: { $gt: new Date() } });
      if (!s) return res.status(401).json({ success: false, error: 'session_expired' });
      const gym = await d.collection('gyms').findOne({ _id: s.gymId });
      if (!gym || gym.disabled) return res.status(401).json({ success: false, error: 'gym_disabled' });
      req.gym = gym;
      req.gymUser = s.user || gym.loginPhone;
      next();
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  }
  async function memberOf(req, res) {
    const id = oid(req.params.id);
    if (!id) { res.status(400).json({ success: false, error: 'bad_id' }); return null; }
    const d = await database();
    const m = await d.collection('gym_members').findOne({ _id: id, gymId: req.gym._id });
    if (!m) { res.status(404).json({ success: false, error: 'member_not_found' }); return null; }
    return m;
  }

  // ==================== GYM LOGIN ====================
  app.post('/api/gym/login', loginLimiter, async (req, res) => {
    try {
      const phone = cleanPhone(req.body.phone);
      const password = String(req.body.password || '');
      const d = await database();
      const gym = await d.collection('gyms').findOne({ loginPhone: phone });
      const ok = gym && !gym.disabled && bcrypt.compareSync(password, gym.password || '');
      logActivity({ phoneNumber: phone || 'unknown', action: ok ? 'gym_login' : 'login_failed', mac: null, details: { portal: 'gym' }, success: !!ok });
      if (!ok) return res.status(401).json({ success: false, error: 'מספר טלפון או סיסמה שגויים' });
      const token = crypto.randomBytes(24).toString('hex');
      await d.collection('gym_sessions').insertOne({
        token, gymId: gym._id, user: phone, createdAt: new Date(),
        expiresAt: new Date(Date.now() + SESSION_HOURS * 3600000),
      });
      await d.collection('gyms').updateOne({ _id: gym._id }, { $set: { lastLogin: new Date() } });
      res.json({ success: true, token, gym: { id: String(gym._id), name: gym.name, displayName: gym.displayName || '', panels: gym.panels || [] } });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  // 🔑 Quick login from the manager panel: the manager gets a one-time code (valid 60 s) that gym.html swaps for a
  // normal gym session (MANAGER_SESSION_HOURS). Actions done in it are recorded as "מנהל תדאור". Logged in the activity log.
  const MANAGER_SESSION_HOURS = 2;
  const MANAGER_USER = 'מנהל תדאור';
  app.post('/api/manager/gyms/quick-login', async (req, res) => {
    try {
      if (!isAdmin(req.body)) return res.status(401).json({ success: false, error: 'unauthorized' });
      const id = oid(req.body.id); if (!id) return res.status(400).json({ success: false, error: 'bad_id' });
      const d = await database();
      const gym = await d.collection('gyms').findOne({ _id: id });
      if (!gym) return res.status(404).json({ success: false, error: 'חדר הכושר לא נמצא' });
      if (gym.disabled) return res.status(400).json({ success: false, error: 'חדר הכושר מושבת. הפעילו אותו קודם.' });
      const code = crypto.randomBytes(24).toString('hex');
      await d.collection('gym_sso').insertOne({ code, gymId: gym._id, createdAt: new Date(), expiresAt: new Date(Date.now() + 60000), used: false });
      logActivity({ phoneNumber: req.body.username, action: 'gym_quick_login', mac: null, details: { gym: gym.name, gymId: String(gym._id) }, success: true });
      res.json({ success: true, url: `/gym.html#sso=${code}` });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });
  app.post('/api/gym/sso', loginLimiter, async (req, res) => {
    try {
      const code = String(req.body.code || '');
      if (!/^[a-f0-9]{48}$/.test(code)) return res.status(400).json({ success: false, error: 'הקישור לא בתוקף' });
      const d = await database();
      const sso = await d.collection('gym_sso').findOne({ code, used: false, expiresAt: { $gt: new Date() } });
      if (!sso) return res.status(401).json({ success: false, error: 'הקישור לא בתוקף. פתחו שוב מפאנל המנהל.' });
      await d.collection('gym_sso').updateOne({ _id: sso._id }, { $set: { used: true, usedAt: new Date() } });
      const gym = await d.collection('gyms').findOne({ _id: sso.gymId });
      if (!gym || gym.disabled) return res.status(401).json({ success: false, error: 'gym_disabled' });
      const token = crypto.randomBytes(24).toString('hex');
      await d.collection('gym_sessions').insertOne({ token, gymId: gym._id, user: MANAGER_USER, viaManager: true, createdAt: new Date(),
        expiresAt: new Date(Date.now() + MANAGER_SESSION_HOURS * 3600000) });
      res.json({ success: true, token, gym: { id: String(gym._id), name: gym.name, displayName: gym.displayName || '', panels: gym.panels || [] } });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  app.post('/api/gym/logout', gymAuth, async (req, res) => {
    const d = await database();
    await d.collection('gym_sessions').deleteOne({ token: req.headers['x-gym-token'] });
    res.json({ success: true });
  });

  // ✏️ the gym sets the name customers see (WhatsApp messages, signup / photo pages). Empty → the account name.
  app.post('/api/gym/display-name', gymAuth, async (req, res) => {
    try {
      const displayName = String(req.body.displayName || '').trim().slice(0, 60);
      const d = await database();
      await d.collection('gyms').updateOne({ _id: req.gym._id }, { $set: { displayName } });
      logAction(req.gym._id, null, 'display_name', req.gymUser, { displayName });
      res.json({ success: true, displayName, shown: displayName || req.gym.name });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });
  app.get('/api/gym/me', gymAuth, (req, res) => {
    res.json({ success: true, gym: { id: String(req.gym._id), name: req.gym.name, displayName: req.gym.displayName || '', panels: req.gym.panels || [] } });
  });

  // ==================== MEMBERSHIP-END POPUP (2.23.0) ====================
  // Per gym: gyms.endAlertDays (0–60, default 3, 0 = off). Members whose membership ends from today
  // up to today + N days (not frozen, entries not used up). Example: N=3 on Jan 2 → ends Jan 2..Jan 5.
  const END_ALERT_DEFAULT = 3;
  const endAlertDaysOf = (g) => { const n = parseInt(g && g.endAlertDays, 10); return Number.isFinite(n) && n >= 0 && n <= 60 ? n : END_ALERT_DEFAULT; };
  function endAlertFor(gym, members) {
    const days = endAlertDaysOf(gym);
    if (!days) return { days, members: [] };
    const today = todayStr(), last = addDays(today, days);
    const list = members.filter(m => !m.frozen && m.endDate && m.endDate >= today && m.endDate <= last
      && !(m.entriesLeft !== undefined && m.entriesLeft !== null && m.entriesLeft <= 0))
      .sort((a, b) => a.endDate.localeCompare(b.endDate) || String(a.firstName || '').localeCompare(String(b.firstName || '')))
      .map(m => ({ id: String(m._id), firstName: m.firstName || '', lastName: m.lastName || '', phone: m.phone || '', endDate: m.endDate,
        daysLeft: Math.round((Date.parse(m.endDate) - Date.parse(today)) / 86400000) }));
    return { days, members: list };
  }
  app.get('/api/gym/end-alert', gymAuth, async (req, res) => {
    try {
      const d = await database();
      const members = await d.collection('gym_members').find({ gymId: req.gym._id }).toArray();
      res.json({ success: true, ...endAlertFor(req.gym, members) });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });
  app.post('/api/gym/end-alert-days', gymAuth, async (req, res) => {
    try {
      const n = parseInt(req.body.days, 10);
      if (!(Number.isFinite(n) && n >= 0 && n <= 60)) return res.status(400).json({ success: false, error: 'מספר ימים בין 0 ל-60' });
      const d = await database();
      await d.collection('gyms').updateOne({ _id: req.gym._id }, { $set: { endAlertDays: n } });
      logAction(req.gym._id, null, 'end_alert_days', req.gymUser, { days: n });
      res.json({ success: true, days: n });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  // ==================== DASHBOARD ====================
  app.get('/api/gym/dashboard', gymAuth, async (req, res) => {
    try {
      const d = await database();
      const gymId = req.gym._id;
      const pm = await plansMap(d, gymId);
      const members = await d.collection('gym_members').find({ gymId }).toArray();
      const counts = { active: 0, expiring: 0, frozen: 0, expired: 0, total: members.length };
      members.forEach(m => { counts[memberStatus(m)]++; });
      const weekAgo = new Date(Date.now() - 7 * 86400000);
      const joinedWeek = members.filter(m => m.createdAt && m.createdAt > weekAgo).length;
      const expiring = members.filter(m => memberStatus(m) === 'expiring')
        .sort((a, b) => (a.endDate || '').localeCompare(b.endDate || ''))
        .slice(0, 8).map(m => publicMember(m, pm));
      const dayStart = new Date(jerusalemMs(todayStr(), 0, 0, 0));
      const todayEntries = await d.collection('gym_entries').find({ gymId, time: { $gte: dayStart }, result: { $ne: 'issued' } }).toArray();
      const byHour = {};
      todayEntries.forEach(e => {
        const h = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' }).format(e.time);
        byHour[h] = (byHour[h] || 0) + 1;
      });
      const peak = Object.entries(byHour).sort((a, b) => b[1] - a[1])[0];
      const recent = await d.collection('gym_entries').find({ gymId }).sort({ time: -1 }).limit(8).toArray();
      const lastSync = req.gym.lastEntrySync || null;
      res.json({
        success: true,
        counts: { ...counts, activeAll: counts.active + counts.expiring, joinedWeek },
        entriesToday: todayEntries.filter(e => e.result !== 'denied').length,
        deniedToday: todayEntries.filter(e => e.result === 'denied').length,
        peakHour: peak ? `${peak[0]}:00` : null,
        expiring, recent: recent.map(publicEntry), lastSync, occupancy: await occupancy(gymId),
        hasExitDoor: (req.gym.panels || []).some(p => p.direction === 'out'),
        panels: req.gym.panels || [],
        endAlert: endAlertFor(req.gym, members),
      });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  // ==================== PLANS ====================
  function sanitizePlan(b) {
    const days = Array.isArray(b.days) ? b.days.map(Number).filter(n => n >= 0 && n <= 6) : [0, 1, 2, 3, 4, 5, 6];
    const hm = (s, def) => (/^\d{2}:\d{2}$/.test(String(s || '')) ? s : def);
    // 'monthly' = one calendar month from the member's start date (no number to type).
    // 'entries' = punch card: durationValue is the number of entries.
    const durationType = b.durationType === 'entries' ? 'entries' : 'monthly';
    const durationValue = durationType === 'entries' ? Math.max(1, Math.min(3650, parseInt(b.durationValue, 10) || 10)) : 1;
    return {
      name: String(b.name || '').trim().slice(0, 60),
      days: [...new Set(days)].sort(),
      start: hm(b.start, '06:00'), end: hm(b.end, '23:00'),
      durationType, durationValue,
      doors: Array.isArray(b.doors) ? b.doors.map(cleanMac).filter(Boolean) : [],
      price: String(b.price || '').slice(0, 30),
    };
  }
  // Sample plans added to every NEW gym account (existing gyms are not touched). Days א-ש, all doors, monthly.
  const SAMPLE_PLANS = [
    { name: 'דוגמא : מסלול מלא', start: '06:00', end: '23:00' },
    { name: 'דוגמא : מסלול חצי יום בוקר', start: '06:00', end: '16:00' },
    { name: 'דוגמא : מסלול חצי יום ערב', start: '16:00', end: '23:59' },
  ];
  async function addSamplePlans(d, gymId) {
    const t = Date.now();
    const docs = SAMPLE_PLANS.map((sp, i) => ({
      ...sanitizePlan({ ...sp, days: [0, 1, 2, 3, 4, 5, 6], durationType: 'monthly', doors: [], price: '' }),
      gymId, sample: true, createdAt: new Date(t + i),
    }));
    await d.collection('gym_plans').insertMany(docs);
  }
  app.get('/api/gym/plans', gymAuth, async (req, res) => {
    const d = await database();
    const plans = await d.collection('gym_plans').find({ gymId: req.gym._id }).sort({ createdAt: 1 }).toArray();
    const counts = await d.collection('gym_members').aggregate([{ $match: { gymId: req.gym._id } }, { $group: { _id: '$planId', n: { $sum: 1 } } }]).toArray();
    const cm = Object.fromEntries(counts.map(c => [String(c._id), c.n]));
    res.json({ success: true, plans: plans.map(p => ({ ...p, id: String(p._id), _id: undefined, gymId: undefined, members: cm[String(p._id)] || 0 })) });
  });
  app.post('/api/gym/plans', gymAuth, async (req, res) => {
    const p = sanitizePlan(req.body);
    if (!p.name) return res.status(400).json({ success: false, error: 'חסר שם מסלול' });
    if (!p.days.length) return res.status(400).json({ success: false, error: 'יש לבחור לפחות יום אחד' });
    if (p.start >= p.end) return res.status(400).json({ success: false, error: 'שעת הסיום חייבת להיות אחרי שעת ההתחלה' });
    const d = await database();
    const r = await d.collection('gym_plans').insertOne({ ...p, gymId: req.gym._id, createdAt: new Date() });
    logAction(req.gym._id, null, 'plan_create', req.gymUser, { name: p.name });
    res.json({ success: true, id: String(r.insertedId) });
  });
  app.put('/api/gym/plans/:id', gymAuth, async (req, res) => {
    const id = oid(req.params.id); if (!id) return res.status(400).json({ success: false, error: 'bad_id' });
    const p = sanitizePlan(req.body);
    if (!p.name) return res.status(400).json({ success: false, error: 'חסר שם מסלול' });
    if (p.start >= p.end) return res.status(400).json({ success: false, error: 'שעת הסיום חייבת להיות אחרי שעת ההתחלה' });
    const d = await database();
    const r = await d.collection('gym_plans').updateOne({ _id: id, gymId: req.gym._id }, { $set: { ...p, updatedAt: new Date() } });
    if (!r.matchedCount) return res.status(404).json({ success: false, error: 'plan_not_found' });
    // Hours/days changed → every member on this plan needs a panel update.
    await d.collection('gym_members').updateMany({ gymId: req.gym._id, planId: id, 'face.panels': { $exists: true } }, { $set: { panelSync: 'needs_update' } });
    logAction(req.gym._id, null, 'plan_update', req.gymUser, { name: p.name });
    res.json({ success: true });
  });
  app.delete('/api/gym/plans/:id', gymAuth, async (req, res) => {
    const id = oid(req.params.id); if (!id) return res.status(400).json({ success: false, error: 'bad_id' });
    const d = await database();
    const used = await d.collection('gym_members').countDocuments({ gymId: req.gym._id, planId: id });
    if (used) return res.status(409).json({ success: false, error: `יש ${used} מנויים במסלול הזה. העבר אותם למסלול אחר לפני מחיקה.` });
    await d.collection('gym_plans').deleteOne({ _id: id, gymId: req.gym._id });
    logAction(req.gym._id, null, 'plan_delete', req.gymUser, {});
    res.json({ success: true });
  });

  // ==================== MEMBERS ====================
  async function planFor(d, gymId, planId) {
    const id = oid(planId); if (!id) return null;
    return d.collection('gym_plans').findOne({ _id: id, gymId });
  }
  function sanitizeMember(b) {
    const date = (s) => (/^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) ? s : null);
    return {
      firstName: String(b.firstName || '').trim().slice(0, 40),
      lastName: String(b.lastName || '').trim().slice(0, 40),
      phone: cleanPhone(b.phone).slice(0, 15),
      startDate: date(b.startDate), endDate: date(b.endDate),
      notes: String(b.notes || '').slice(0, 500),
      card: String(b.card || '').trim().toUpperCase().replace(/[^0-9A-F]/g, '').slice(0, 16),
      pin: String(b.pin || '').replace(/\D/g, '').slice(0, 8),  // 4-8 digits, checked in the routes
      consent: !!b.consent,
    };
  }

  app.get('/api/gym/members', gymAuth, async (req, res) => {
    try {
      const d = await database();
      const pm = await plansMap(d, req.gym._id);
      let list = (await d.collection('gym_members').find({ gymId: req.gym._id }).sort({ firstName: 1, lastName: 1 }).toArray()).map(m => publicMember(m, pm));
      const counts = { all: list.length, active: 0, expiring: 0, frozen: 0, expired: 0 };
      list.forEach(m => { counts[m.status]++; });
      const q = String(req.query.q || '').trim().toLowerCase();
      if (q) list = list.filter(m => `${m.firstName} ${m.lastName}`.toLowerCase().includes(q) || (m.phone || '').includes(q.replace(/\D/g, '') || '§'));
      const st = String(req.query.status || 'all');
      if (st !== 'all') list = list.filter(m => (st === 'active' ? (m.status === 'active' || m.status === 'expiring') : m.status === st));
      const page = Math.max(1, parseInt(req.query.page, 10) || 1);
      const size = 25;
      res.json({ success: true, counts, total: list.length, page, pageSize: size, members: list.slice((page - 1) * size, page * size) });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  app.post('/api/gym/members', gymAuth, async (req, res) => {
    try {
      const d = await database();
      const m = sanitizeMember(req.body);
      if (!m.firstName) return res.status(400).json({ success: false, error: 'חסר שם פרטי' });
      if (!/^05\d{8}$/.test(m.phone)) return res.status(400).json({ success: false, error: 'מספר טלפון לא תקין: נייד בן 10 ספרות שמתחיל ב-05' });
      const plan = await planFor(d, req.gym._id, req.body.planId);
      if (!plan) return res.status(400).json({ success: false, error: 'יש לבחור מסלול' });
      const dup = await d.collection('gym_members').findOne({ gymId: req.gym._id, phone: m.phone });
      if (dup) return res.status(409).json({ success: false, error: 'כבר קיים מנוי עם מספר הטלפון הזה' });
      if (m.pin && (req.gym.doorCodes || []).some(c => c.code === m.pin)) return res.status(409).json({ success: false, error: 'הקוד הזה משמש כקוד כניסה קבוע של חדר הכושר — בחרו קוד אחר' });
      m.startDate = m.startDate || todayStr();
      if (m.endDate && m.endDate < m.startDate) return res.status(400).json({ success: false, error: 'תאריך הסיום לפני תאריך ההתחלה' });
      const months = parseMonths(req.body.months);
      if (plan.durationType === 'entries') {
        m.entriesLeft = plan.durationValue;
        m.endDate = m.endDate || (months ? monthsEnd(m.startDate, months) : addDays(m.startDate, 365));
      } else {
        m.endDate = m.endDate || monthsEnd(m.startDate, months || planMonths(plan));
      }
      if (months) m.months = months;
      const doc = { ...m, planId: plan._id, gymId: req.gym._id, frozen: false, panelSync: 'none', createdAt: new Date(), createdBy: req.gymUser };
      const r = await d.collection('gym_members').insertOne(doc);
      logAction(req.gym._id, r.insertedId, 'member_create', req.gymUser, { name: `${m.firstName} ${m.lastName}` });
      res.json({ success: true, id: String(r.insertedId) });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  app.get('/api/gym/members/:id', gymAuth, async (req, res) => {
    try {
      const m = await memberOf(req, res); if (!m) return;
      const d = await database();
      const pm = await plansMap(d, req.gym._id);
      const plan = pm[String(m.planId)] || null;
      const entries = await d.collection('gym_entries').find({ gymId: req.gym._id, memberId: m._id }).sort({ time: -1 }).limit(30).toArray();
      const since30 = new Date(Date.now() - 30 * 86400000);
      const count30 = await d.collection('gym_entries').countDocuments({ gymId: req.gym._id, memberId: m._id, time: { $gte: since30 }, result: { $ne: 'denied' } });
      const actions = await d.collection('gym_actions').find({ gymId: req.gym._id, memberId: m._id }).sort({ at: -1 }).limit(20).toArray();
      res.json({
        success: true, member: publicMember(m, pm),
        plan: plan ? { id: String(plan._id), name: plan.name, days: plan.days, start: plan.start, end: plan.end, durationType: plan.durationType, durationValue: plan.durationValue } : null,
        entries: entries.map(publicEntry), entries30: count30,
        inside: ((await occupancy(req.gym._id)).people.find(p => p.memberId === String(m._id))) || null,
        hasExitDoor: (req.gym.panels || []).some(p => p.direction === 'out'),
        actions: actions.map(a => ({ action: a.action, by: a.by, at: a.at, details: a.details })),
      });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  // ==================== PANEL SYNC ====================
  // Face photos live ON THE PANEL only. The server keeps a private copy only while a
  // member is frozen (same idea as the installer "חסום משתמש" flow):
  //   freeze   = save a private copy (from the panel) + delete the face from every panel
  //   unfreeze = upload the copy back with fresh dates + delete the copy
  //   renew / edit = re-upload the face with the new dates, then delete the old record
  const fs = require('fs'); const os = require('os'); const path = require('path');
  function curlJson(cmd) {
    return new Promise((resolve) => {
      exec(cmd, { maxBuffer: 2 * 1024 * 1024 }, (err, stdout) => {
        if (err) return resolve({ _error: err.message });
        try { resolve(JSON.parse(stdout)); } catch (e) { resolve({ _raw: String(stdout || '').slice(0, 300) }); }
      });
    });
  }
  async function panelConn(mac) {
    const addr = await resolvePanelAddress(mac);
    if (!addr) throw new Error('הפנל לא מחובר');
    const [host, portStr] = addr.split(':'); const port = parseInt(portStr, 10) || 80;
    const login = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
    const token = login?.data?.token;
    if (!token) throw new Error('התחברות לפנל נכשלה');
    return { host, port, token };
  }
  async function downloadFace(conn, id) {
    const tmp = path.join(os.tmpdir(), `gymdl_${Date.now()}_${crypto.randomInt(1e6)}.jpg`);
    try {
      // Same request the panel web page makes (HAR 16.11): GET /api/v1/access/image/{id}.jpg?id={id} with a Referer.
      const base = `http://${conn.host}:${conn.port}`;
      await new Promise((resolve) => exec(`curl -s --max-time 20 -H "Authorization: Bearer ${conn.token}" -H "Referer: ${base}/" "${base}/api/v1/access/image/${id}.jpg?id=${id}" -o "${tmp}"`, { maxBuffer: 8 * 1024 * 1024 }, () => resolve()));
      if (!fs.existsSync(tmp) || fs.statSync(tmp).size < 500) return null;
      return fs.readFileSync(tmp);
    } finally { fs.unlink(tmp, () => {}); }
  }
  async function uploadFace(conn, label, buf, access) {
    const stamp = `${Date.now()}_${crypto.randomInt(1e6)}`;
    const tmpImg = path.join(os.tmpdir(), `gymface_${stamp}.jpg`);
    const tmpJson = path.join(os.tmpdir(), `gymaccess_${stamp}.json`);
    try {
      const before = new Set((await getAllPanelFaces(conn.host, conn.port, conn.token)).map(f => String(f.id)));
      fs.writeFileSync(tmpImg, buf);
      const up = await curlJson(`curl -s --max-time 20 -X POST -H "Authorization: Bearer ${conn.token}" -F "file=@${tmpImg};type=image/jpeg" "http://${conn.host}:${conn.port}/api/v1/access/image/jpg"`);
      const serverFile = up?.data?.name || up?.data?.filename || up?.name || up?.data?.face_picture_name || (typeof up?.data === 'string' ? up.data : null);
      if (!serverFile) return { ok: false, step: 'image', response: up };
      const body = {
        label, effective_date: access.effective, expired_date: access.expired,
        valid_weekdays: access.weekdays, valid_count: access.count,
        facePictureName: serverFile, content: serverFile,
        valid_periods: JSON.stringify([{ begin: access.begin, end: access.end }]),
        valid_door: '1',
      };
      fs.writeFileSync(tmpJson, JSON.stringify(body));
      const rec = await curlJson(`curl -s --max-time 15 -X POST -H "Authorization: Bearer ${conn.token}" -H "Content-Type: application/json;charset=UTF-8" --data @${tmpJson} "http://${conn.host}:${conn.port}/api/v1/access"`);
      const failed = rec?._error || rec?.error || (rec?.status && !['OK', 0, '0'].includes(rec.status));
      if (failed) return { ok: false, step: 'record', response: rec, sent: body };
      const after = await getAllPanelFaces(conn.host, conn.port, conn.token);
      const created = after.filter(f => !before.has(String(f.id)) && (f.label || '').trim() === label);
      return { ok: true, id: created.length ? created[created.length - 1].id : null, sent: body };
    } finally { fs.unlink(tmpImg, () => {}); fs.unlink(tmpJson, () => {}); }
  }
  function accessFor(m, plan) {
    return {
      effective: jerusalemMs(m.startDate || todayStr(), 0, 0, 0),
      expired: jerusalemMs(m.endDate, 23, 59, 59),
      weekdays: plan.days,
      begin: `${plan.start}:00`, end: `${plan.end}:59`,
      count: plan.durationType === 'entries' ? Math.max(0, m.entriesLeft || 0) : -1,
    };
  }
  function doorsFor(gym, plan) {
    const gymMacs = (gym.panels || []).map(p => p.mac);
    const exits = (gym.panels || []).filter(p => p.direction === 'out').map(p => p.mac);
    const chosen = (plan && plan.doors && plan.doors.length ? plan.doors : gymMacs).filter(mac => gymMacs.includes(mac));
    return [...new Set([...chosen, ...exits])]; // exit doors always: a member must be able to leave
  }
  // Private copy (Cloudinary "authenticated" = no public URL), only while frozen.
  async function snapshotSave(gymId, buf) {
    const r = await new Promise((resolve, reject) => {
      cloudinary.uploader.upload_stream({ folder: `tador/gym-frozen/${String(gymId)}`, resource_type: 'image', type: 'authenticated' },
        (err, out) => (err ? reject(err) : resolve(out))).end(buf);
    });
    return { publicId: r.public_id, format: r.format || 'jpg' };
  }
  async function snapshotLoad(snap) {
    const url = cloudinary.utils.private_download_url(snap.publicId, snap.format || 'jpg', { resource_type: 'image', type: 'authenticated', expires_at: Math.floor(Date.now() / 1000) + 300 });
    const r = await axios.get(url, { responseType: 'arraybuffer', timeout: 20000 });
    return Buffer.from(r.data);
  }
  async function snapshotDrop(snap) {
    if (!snap) return;
    try { await cloudinary.uploader.destroy(snap.publicId, { resource_type: 'image', type: 'authenticated', invalidate: true }); } catch (e) {}
  }
  // Best available face image: frozen copy → older public test photo → any panel record.
  async function sourceImage(m) {
    if (m.snapshot) { try { return await snapshotLoad(m.snapshot); } catch (e) { dbg(m.gymId, 'snapshot_load_error', { error: e.message }); } }
    if (m.photoUrl) { try { return Buffer.from((await axios.get(m.photoUrl, { responseType: 'arraybuffer', timeout: 20000 })).data); } catch (e) {} }
    for (const [mac, info] of Object.entries((m.face && m.face.panels) || {})) {
      if (!info || info.id === null || info.id === undefined) continue;
      try { const buf = await downloadFace(await panelConn(mac), info.id); if (buf) return buf; } catch (e) {}
    }
    return null;
  }

  // ---------- PIN / card records on the panel ----------
  // A PIN is a "password" access record, a card a "card" record (cardNum, valid_door '' as in the RFID page).
  // We keep the value in the portal, so freeze = delete from the panel, unfreeze = create again.
  async function listAccess(conn) {
    const r = await panelHttpGetWithHeaders(conn.host, conn.port, '/api/v1/access?page_num=1&page_size=500&type=&label=', { Authorization: 'Bearer ' + conn.token });
    return r?.data?.list || [];
  }
  const credMatch = (kind, value) => (a) => (kind === 'pin'
    ? a.type === 'password' && String(a.content) === String(value)
    : a.type === 'card' && String(a.content || a.cardNum || '').toUpperCase() === String(value).toUpperCase());
  async function createCred(conn, kind, value, label, access) {
    const body = {
      label, effective_date: access.effective, expired_date: access.expired,
      valid_weekdays: access.weekdays, valid_count: access.count,
      valid_periods: JSON.stringify([{ begin: access.begin, end: access.end }]),
      ...(kind === 'pin' ? { password: value, valid_door: '1' } : { cardNum: value, valid_door: '' }),
    };
    const cr = await panelHttpPostWithHeaders(conn.host, conn.port, '/api/v1/access', body, { Authorization: 'Bearer ' + conn.token });
    dbg(null, 'cred_create', { kind, response: cr });
    if (cr?.status !== 'OK') {
      if (cr?.error?.code === 409012) throw new Error(kind === 'pin' ? `הקוד ${value} כבר בשימוש בפנל` : `הכרטיס ${value} כבר רשום בפנל`);
      throw new Error(cr?.error?.message || 'הפנל דחה את הרשומה');
    }
    const rec = (await listAccess(conn)).filter(credMatch(kind, value)).pop();
    return rec ? rec.id : null;
  }
  // Delete an access record. batchdelete works for faces and codes; for cards the RFID page used
  // DELETE /api/v1/access/{id}, so if the record is still there we try that too, then verify.
  async function deleteCred(conn, kind, id) {
    if (id === null || id === undefined) return;
    await deleteFaceFromPanel(conn.host, conn.port, conn.token, id);
    let still = (await listAccess(conn)).some(a => Number(a.id) === Number(id));
    if (still) {
      const base = `http://${conn.host}:${conn.port}`;
      await new Promise((resolve) => exec(`curl -s --max-time 15 -X DELETE -H "Authorization: Bearer ${conn.token}" -H "Origin: ${base}" -H "Referer: ${base}/" "${base}/api/v1/access/${id}"`, () => resolve()));
      still = (await listAccess(conn)).some(a => Number(a.id) === Number(id));
      dbg(null, 'cred_delete_fallback', { kind, id, still });
    }
    if (still) throw new Error(kind === 'pin' ? 'הקוד לא נמחק מהפנל' : 'הכרטיס לא נמחק מהפנל');
  }

  // Bring the panel in line with the member, for face, PIN and card:
  //   frozen → all three off the panel (face keeps a private copy to bring it back);
  //   otherwise → on the plan's doors with the member's current dates and hours.
  async function syncMember(gym, m, opts = {}) {
    const d = await database();
    const label = `${m.firstName} ${m.lastName}`.trim();
    const facePanels = { ...((m.face && m.face.panels) || {}) };
    const creds = { pin: { ...((m.creds && m.creds.pin) || {}) }, card: { ...((m.creds && m.creds.card) || {}) } };
    const results = [];
    const set = {}; const unset = {};
    const has = (o) => Object.keys(o).length > 0;

    if (m.frozen) {
      if (!has(facePanels) && !has(creds.pin) && !has(creds.card)) return { ok: true, results, message: 'אין פנים בפנל' };
      if (has(facePanels)) {
        let snap = m.snapshot || null;
        if (!snap) {
          const buf = await sourceImage(m);
          if (!buf) return { ok: false, results, message: 'לא הצלחנו להוריד את תמונת הפנים מהפנל, לכן היא לא נמחקה. נסו שוב כשהפנל מחובר.' };
          snap = await snapshotSave(gym._id, buf);
          set.snapshot = snap;
        }
      }
      const macs = new Set([...Object.keys(facePanels), ...Object.keys(creds.pin), ...Object.keys(creds.card)]);
      for (const mac of macs) {
        const r = { mac };
        try {
          const conn = await panelConn(mac);
          if (facePanels[mac]) { if (facePanels[mac].id != null) await deleteFaceFromPanel(conn.host, conn.port, conn.token, facePanels[mac].id); delete facePanels[mac]; }
          for (const kind of ['pin', 'card']) if (creds[kind][mac]) { await deleteCred(conn, kind, creds[kind][mac].id); delete creds[kind][mac]; }
          r.ok = true;
        } catch (e) { r.error = e.message; }
        results.push(r);
      }
      set['face.panels'] = facePanels; set['creds'] = creds;
      set.panelSync = has(facePanels) || has(creds.pin) || has(creds.card) ? 'pending' : 'frozen_saved';
    } else {
      const wantFace = !!(opts.newPhoto || has(facePanels) || m.snapshot || m.photoUrl);
      const wantPin = !!m.pin || has(creds.pin);
      const wantCard = !!m.card || has(creds.card);
      if (!wantFace && !wantPin && !wantCard) return { ok: true, results, message: 'אין אמצעי כניסה' };
      if (memberStatus(m) === 'expired' && !opts.newPhoto) return { ok: true, results, message: 'המנוי לא בתוקף, הפנל חוסם לפי תאריך' };
      const plan = await planFor(d, gym._id, m.planId);
      if (!plan) return { ok: false, results, message: 'למנוי אין מסלול' };
      const doors = doorsFor(gym, plan);
      if (!doors.length) return { ok: false, results, message: 'לא הוגדרו דלתות לחדר הכושר' };
      const access = accessFor(m, plan);
      let buf = null;
      if (wantFace) {
        buf = opts.newPhoto || await sourceImage(m);
        if (!buf) results.push({ mac: '-', error: 'לא נמצאה תמונת פנים לשליחה' });
      }
      const allMacs = new Set([...doors, ...Object.keys(facePanels), ...Object.keys(creds.pin), ...Object.keys(creds.card)]);
      for (const mac of allMacs) {
        const r = { mac };
        try {
          const conn = await panelConn(mac);
          const isDoor = doors.includes(mac);
          // Face
          if (buf && isDoor) {
            const old = facePanels[mac];
            if (!old) {
              const existing = await getAllPanelFaces(conn.host, conn.port, conn.token);
              if (existing.some(f => (f.label || '').trim() === label)) throw new Error(`כבר קיימת בפנל פנים בשם "${label}" שלא נוצרה מהפורטל`);
            }
            const out = await uploadFace(conn, label, buf, access);
            dbg(gym._id, 'upload_face', { member: String(m._id), mac, ok: out.ok, step: out.step, id: out.id, response: out.response });
            if (!out.ok) throw new Error('הפנל דחה את התמונה');
            if (old && old.id != null && String(old.id) !== String(out.id)) {
              try { await deleteFaceFromPanel(conn.host, conn.port, conn.token, old.id); } catch (e) { dbg(gym._id, 'old_record_delete_error', { mac, id: old.id, error: e.message }); }
            }
            facePanels[mac] = { id: out.id, uploadedAt: new Date(), expired: access.expired };
          } else if (!isDoor && facePanels[mac]) {
            if (facePanels[mac].id != null) await deleteFaceFromPanel(conn.host, conn.port, conn.token, facePanels[mac].id);
            delete facePanels[mac];
          }
          // PIN and card: delete the old record first (same value can't exist twice), then create.
          for (const kind of ['pin', 'card']) {
            const value = kind === 'pin' ? m.pin : m.card;
            if (creds[kind][mac]) { await deleteCred(conn, kind, creds[kind][mac].id); delete creds[kind][mac]; }
            if (value && isDoor) creds[kind][mac] = { id: await createCred(conn, kind, value, label, access), value };
          }
          r.ok = true;
        } catch (e) { r.error = e.message; }
        results.push(r);
      }
      const allOk = results.every(r => r.ok);
      set['face.panels'] = facePanels; set['creds'] = creds;
      set.panelSync = allOk ? 'synced' : 'pending';
      if (allOk) {
        if (m.snapshot) { await snapshotDrop(m.snapshot); unset.snapshot = ''; }
        if (m.photoPublicId) { try { await cloudinary.uploader.destroy(m.photoPublicId); } catch (e) {} unset.photoUrl = ''; unset.photoPublicId = ''; }
      }
    }
    const upd = { $set: set }; if (Object.keys(unset).length) upd.$unset = unset;
    await d.collection('gym_members').updateOne({ _id: m._id }, upd);
    const ok = results.every(r => r.ok);
    return { ok, results, message: ok ? '' : 'חלק מהפנלים לא עודכנו. אפשר לנסות שוב מכרטיס המנוי.' };
  }
  async function reloadMember(id) { const d = await database(); return d.collection('gym_members').findOne({ _id: id }); }

  // ==================== MEMBER ACTIONS ====================
  app.put('/api/gym/members/:id', gymAuth, async (req, res) => {
    try {
      const m = await memberOf(req, res); if (!m) return;
      const d = await database();
      const u = sanitizeMember({ ...m, ...req.body });
      if (!u.firstName) return res.status(400).json({ success: false, error: 'חסר שם פרטי' });
      if (u.pin && u.pin.length < 4) return res.status(400).json({ success: false, error: 'קוד אישי: 4 עד 8 ספרות' });
      if (u.pin && (req.gym.doorCodes || []).some(c => c.code === u.pin)) return res.status(409).json({ success: false, error: 'הקוד הזה משמש כקוד כניסה קבוע של חדר הכושר — בחרו קוד אחר' });
      if (u.card && u.card.length < 6) return res.status(400).json({ success: false, error: 'מספר כרטיס לא תקין' });
      if (u.phone !== m.phone && !/^05\d{8}$/.test(u.phone)) return res.status(400).json({ success: false, error: 'מספר טלפון לא תקין: נייד בן 10 ספרות שמתחיל ב-05' });
      const set = { ...u, updatedAt: new Date() };
      if (req.body.planId && String(req.body.planId) !== String(m.planId)) {
        const plan = await planFor(d, req.gym._id, req.body.planId);
        if (!plan) return res.status(400).json({ success: false, error: 'מסלול לא קיים' });
        set.planId = plan._id;
      }
      const panelFieldsChanged = set.planId || u.endDate !== m.endDate || u.startDate !== m.startDate || u.firstName !== m.firstName || u.lastName !== m.lastName || u.pin !== (m.pin || '') || u.card !== (m.card || '');
      await d.collection('gym_members').updateOne({ _id: m._id }, { $set: set });
      logAction(req.gym._id, m._id, 'member_update', req.gymUser, {});
      let panel = null;
      const hasCreds = (m.face && m.face.panels && Object.keys(m.face.panels).length) || u.pin || u.card || (m.creds && (Object.keys(m.creds.pin || {}).length || Object.keys(m.creds.card || {}).length));
      if (panelFieldsChanged && hasCreds && !m.frozen) {
        // Name changes need the old label gone: the sync re-uploads under the new name and deletes the old record.
        panel = await syncMember(req.gym, await reloadMember(m._id));
      }
      res.json({ success: true, panel });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  // Renew: extends from the day after the current end (or today if already expired).
  app.post('/api/gym/members/:id/renew', gymAuth, async (req, res) => {
    try {
      const m = await memberOf(req, res); if (!m) return;
      const d = await database();
      const plan = await planFor(d, req.gym._id, req.body.planId || m.planId);
      if (!plan) return res.status(400).json({ success: false, error: 'מסלול לא קיים' });
      const set = { planId: plan._id, updatedAt: new Date() };
      const months = parseMonths(req.body.months);
      const untilDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.endDate || '')) ? req.body.endDate : null;
      if (untilDate && untilDate < todayStr()) return res.status(400).json({ success: false, error: 'התאריך כבר עבר' });
      const base = m.endDate && m.endDate >= todayStr() ? addDays(m.endDate, 1) : todayStr();
      if (!(m.endDate && m.endDate >= todayStr())) set.startDate = todayStr();
      if (plan.durationType === 'entries') {
        set.entriesLeft = (m.entriesLeft > 0 ? m.entriesLeft : 0) + plan.durationValue;
        set.endDate = untilDate || (months ? monthsEnd(base, months) : addDays(todayStr(), 365));
      } else {
        set.endDate = untilDate || monthsEnd(base, months || planMonths(plan));
      }
      if (months && !untilDate) set.months = months;
      await d.collection('gym_members').updateOne({ _id: m._id }, { $set: set });
      logAction(req.gym._id, m._id, 'member_renew', req.gymUser, { endDate: set.endDate, entriesLeft: set.entriesLeft });
      const panel = await syncMember(req.gym, await reloadMember(m._id));
      res.json({ success: true, endDate: set.endDate, entriesLeft: set.entriesLeft ?? null, panel });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  app.post('/api/gym/members/:id/freeze', gymAuth, async (req, res) => {
    try {
      const m = await memberOf(req, res); if (!m) return;
      if (m.frozen) return res.status(400).json({ success: false, error: 'המנוי כבר מוקפא' });
      const until = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.until || '')) ? req.body.until : null;
      const d = await database();
      await d.collection('gym_members').updateOne({ _id: m._id }, { $set: { frozen: true, frozenUntil: until, frozenAt: new Date() } });
      const panel = await syncMember(req.gym, await reloadMember(m._id));
      if (!panel.ok && !(panel.results || []).some(r => r.ok)) {
        // Could not save a copy / reach any panel: the face is still on the panel.
        await d.collection('gym_members').updateOne({ _id: m._id }, { $set: { panelSync: 'pending' } });
      }
      logAction(req.gym._id, m._id, 'member_freeze', req.gymUser, { until, panel: panel.results });
      res.json({ success: true, panel });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  // Unfreeze: frozen days are added back to the end date, then the face goes back on the panel.
  app.post('/api/gym/members/:id/unfreeze', gymAuth, async (req, res) => {
    try {
      const m = await memberOf(req, res); if (!m) return;
      const d = await database();
      const set = { frozen: false, frozenUntil: null, updatedAt: new Date() };
      if (m.frozenAt && m.endDate) {
        const frozenDays = Math.max(0, Math.round((Date.now() - new Date(m.frozenAt).getTime()) / 86400000));
        if (frozenDays > 0) set.endDate = addDays(m.endDate, frozenDays);
        set.lastFreezeDays = frozenDays;
      }
      await d.collection('gym_members').updateOne({ _id: m._id }, { $set: set, $unset: { frozenAt: '' } });
      const panel = await syncMember(req.gym, await reloadMember(m._id));
      logAction(req.gym._id, m._id, 'member_unfreeze', req.gymUser, { endDate: set.endDate, frozenDays: set.lastFreezeDays, panel: panel.results });
      res.json({ success: true, endDate: set.endDate || m.endDate, panel });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  // Retry: bring the panel in line with the member (after a panel was offline).
  app.post('/api/gym/members/:id/panel-sync', gymAuth, async (req, res) => {
    try {
      const m = await memberOf(req, res); if (!m) return;
      const panel = await syncMember(req.gym, m);
      logAction(req.gym._id, m._id, 'panel_sync', req.gymUser, { results: panel.results });
      res.json({ success: panel.ok, panel, error: panel.ok ? undefined : panel.message });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  app.delete('/api/gym/members/:id', gymAuth, async (req, res) => {
    try {
      const m = await memberOf(req, res); if (!m) return;
      const d = await database();
      const results = [];
      for (const [mac, info] of Object.entries((m.face && m.face.panels) || {})) {
        const r = { mac };
        try {
          if (!info || info.id === null || info.id === undefined) throw new Error('מזהה הרשומה בפנל לא ידוע');
          const conn = await panelConn(mac);
          await deleteFaceFromPanel(conn.host, conn.port, conn.token, info.id);
          r.ok = true;
        } catch (e) { r.error = e.message; }
        results.push(r);
      }
      for (const kind of ['pin', 'card']) {
        for (const [mac, info] of Object.entries((m.creds && m.creds[kind]) || {})) {
          const r = { mac, kind };
          try { await deleteCred(await panelConn(mac), kind, info.id); r.ok = true; } catch (e) { r.error = e.message; }
          results.push(r);
        }
      }
      const failed = results.filter(r => !r.ok);
      if (failed.length && req.query.force !== '1') {
        return res.status(409).json({ success: false, error: 'לא ניתן היה להסיר את כל אמצעי הכניסה מהפנלים', results });
      }
      await snapshotDrop(m.snapshot);
      if (m.photoPublicId) { try { await cloudinary.uploader.destroy(m.photoPublicId); } catch (e) {} }
      await d.collection('gym_members').deleteOne({ _id: m._id });
      logAction(req.gym._id, m._id, 'member_delete', req.gymUser, { name: `${m.firstName} ${m.lastName}`, panels: results });
      res.json({ success: true, results });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  // Photo (multipart "photo"): goes straight to the panel(s). Not stored on our server.
  app.post('/api/gym/members/:id/photo', gymAuth, upload.single('photo'), async (req, res) => {
    try {
      const m = await memberOf(req, res); if (!m) return;
      if (!req.file) return res.status(400).json({ success: false, error: 'לא נבחרה תמונה' });
      if (req.body.consent !== 'true' && !m.consent) return res.status(400).json({ success: false, error: 'נדרשת הסכמת המנוי לשמירת תמונת פנים' });
      if (m.frozen) return res.status(400).json({ success: false, error: 'המנוי מוקפא. הפשירו אותו קודם' });
      if (memberStatus(m) === 'expired') return res.status(400).json({ success: false, error: 'המנוי לא בתוקף. חדשו אותו קודם' });
      const d = await database();
      await d.collection('gym_members').updateOne({ _id: m._id }, { $set: { consent: true, consentAt: m.consentAt || new Date() } });
      const panel = await syncMember(req.gym, await reloadMember(m._id), { newPhoto: req.file.buffer });
      logAction(req.gym._id, m._id, 'member_photo', req.gymUser, { results: panel.results });
      const anyOk = (panel.results || []).some(r => r.ok);
      res.status(anyOk ? 200 : 502).json({ success: anyOk, panel, error: anyOk ? undefined : (panel.message && panel.results.length === 0 ? panel.message : (panel.results.map(r => r.error).filter(Boolean)[0] || panel.message)) });
    } catch (e) { dbg(req.gym._id, 'photo_error', { error: e.message }); res.status(500).json({ success: false, error: e.message }); }
  });

  // ---------- Faces already on the panel (enrolled by hand, not through the portal) ----------
  // List every face record on the gym's doors so the manager can link one to a member.
  app.get('/api/gym/panel-faces', gymAuth, async (req, res) => {
    try {
      const d = await database();
      const members = await d.collection('gym_members').find({ gymId: req.gym._id }).project({ firstName: 1, lastName: 1, face: 1 }).toArray();
      const linked = {};
      members.forEach(m => Object.entries((m.face && m.face.panels) || {}).forEach(([mac, info]) => { if (info && info.id != null) linked[`${mac}|${info.id}`] = `${m.firstName} ${m.lastName}`.trim(); }));
      const out = [];
      for (const p of (req.gym.panels || [])) {
        try {
          const conn = await panelConn(p.mac);
          const faces = (await getAllPanelFaces(conn.host, conn.port, conn.token)).filter(f => !f.type || f.type === 'face');
          faces.forEach(f => out.push({ mac: p.mac, door: p.label, id: f.id, label: f.label || '', linkedTo: linked[`${p.mac}|${f.id}`] || null }));
        } catch (e) { out.push({ mac: p.mac, door: p.label, error: e.message }); }
      }
      res.json({ success: true, faces: out });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  app.get('/api/gym/panel-faces/:mac/:faceId/image', gymAuth, async (req, res) => {
    try {
      const mac = cleanMac(req.params.mac);
      if (!(req.gym.panels || []).some(p => p.mac === mac)) return res.status(404).end();
      const buf = await downloadFace(await panelConn(mac), parseInt(req.params.faceId, 10));
      if (!buf) return res.status(404).end();
      res.setHeader('Cache-Control', 'no-store');
      res.type('jpg').send(buf);
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  // Link an existing panel face record to a member (then freeze / renew / delete act on it).
  app.post('/api/gym/members/:id/link-face', gymAuth, async (req, res) => {
    try {
      const m = await memberOf(req, res); if (!m) return;
      const mac = cleanMac(req.body.mac); const faceId = parseInt(req.body.faceId, 10);
      if (!(req.gym.panels || []).some(p => p.mac === mac) || !Number.isFinite(faceId)) return res.status(400).json({ success: false, error: 'פנים לא תקינות' });
      const d = await database();
      const taken = await d.collection('gym_members').findOne({ gymId: req.gym._id, _id: { $ne: m._id }, [`face.panels.${mac}.id`]: faceId });
      if (taken) return res.status(409).json({ success: false, error: `הפנים כבר משויכות ל${taken.firstName} ${taken.lastName}` });
      const conn = await panelConn(mac);
      const exists = (await getAllPanelFaces(conn.host, conn.port, conn.token)).some(f => Number(f.id) === faceId);
      if (!exists) return res.status(404).json({ success: false, error: 'הפנים לא נמצאו בפנל' });
      await d.collection('gym_members').updateOne({ _id: m._id }, { $set: { [`face.panels.${mac}`]: { id: faceId, linkedAt: new Date() }, panelSync: 'synced' } });
      logAction(req.gym._id, m._id, 'link_face', req.gymUser, { mac, faceId });
      // Already frozen? Take the face off the panel right away.
      let panel = null;
      if (m.frozen) panel = await syncMember(req.gym, await reloadMember(m._id));
      res.json({ success: true, panel });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  // Live face image: from the panel (or the frozen copy). Fetched by the page as a blob.
  app.get('/api/gym/members/:id/face', gymAuth, async (req, res) => {
    try {
      const m = await memberOf(req, res); if (!m) return;
      const buf = await sourceImage(m);
      if (!buf) return res.status(404).json({ success: false, error: 'לא נמצאה תמונה' });
      res.setHeader('Cache-Control', 'no-store');
      res.type('jpg').send(buf);
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  // ==================== MEMBER SELF-ENROLLMENT ====================
  // The manager sends a one-time link (WhatsApp). The member opens /gym-enroll.html?t=TOKEN on the
  // phone, takes a selfie and agrees; the photo goes straight to the panel (same as a manager upload).
  const ENROLL_HOURS = 72;
  app.post('/api/gym/members/:id/enroll-link', gymAuth, async (req, res) => {
    try {
      const m = await memberOf(req, res); if (!m) return;
      if (m.frozen) return res.status(400).json({ success: false, error: 'המנוי מוקפא. הפשירו אותו קודם' });
      if (memberStatus(m) === 'expired') return res.status(400).json({ success: false, error: 'המנוי לא בתוקף. חדשו אותו קודם' });
      const token = crypto.randomBytes(16).toString('hex');
      const d = await database();
      await d.collection('gym_members').updateOne({ _id: m._id }, { $set: { enrollToken: token, enrollExpires: new Date(Date.now() + ENROLL_HOURS * 3600000) } });
      logAction(req.gym._id, m._id, 'enroll_link', req.gymUser, {});
      const base = PUBLIC_URL;
      res.json({ success: true, url: `${base}/gym-enroll.html?t=${token}`, hours: ENROLL_HOURS, firstName: m.firstName, phone: m.phone, gymName: gymLabel(req.gym) });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  async function enrollMember(token) {
    if (!/^[0-9a-f]{32}$/.test(String(token || ''))) return null;
    const d = await database();
    const m = await d.collection('gym_members').findOne({ enrollToken: token, enrollExpires: { $gt: new Date() } });
    if (!m) return null;
    const gym = await d.collection('gyms').findOne({ _id: m.gymId });
    if (!gym || gym.disabled) return null;
    return { m, gym };
  }
  app.get('/api/gym/enroll/:token', async (req, res) => {
    const x = await enrollMember(req.params.token);
    if (!x) return res.status(404).json({ success: false, error: 'הקישור לא בתוקף או שכבר נוצל. בקשו קישור חדש מחדר הכושר.' });
    res.json({ success: true, firstName: x.m.firstName, gymName: gymLabel(x.gym) });
  });
  app.post('/api/gym/enroll/:token', loginLimiter, upload.single('photo'), async (req, res) => {
    try {
      const x = await enrollMember(req.params.token);
      if (!x) return res.status(404).json({ success: false, error: 'הקישור לא בתוקף או שכבר נוצל. בקשו קישור חדש מחדר הכושר.' });
      if (!req.file) return res.status(400).json({ success: false, error: 'לא צולמה תמונה' });
      if (req.body.consent !== 'true') return res.status(400).json({ success: false, error: 'יש לאשר את השימוש בתמונה' });
      const { m, gym } = x;
      if (m.frozen || memberStatus(m) === 'expired') return res.status(400).json({ success: false, error: 'המנוי לא פעיל כרגע. פנו לחדר הכושר.' });
      const d = await database();
      await d.collection('gym_members').updateOne({ _id: m._id }, { $set: { consent: true, consentAt: new Date(), consentVia: 'self' } });
      const panel = await syncMember(gym, await reloadMember(m._id), { newPhoto: req.file.buffer });
      const anyOk = (panel.results || []).some(r => r.ok);
      logAction(gym._id, m._id, 'self_enroll', 'member', { results: panel.results });
      if (!anyOk) return res.status(502).json({ success: false, error: 'לא הצלחנו לשלוח את התמונה לדלת כרגע. נסו שוב בעוד כמה דקות.' });
      await d.collection('gym_members').updateOne({ _id: m._id }, { $unset: { enrollToken: '', enrollExpires: '' } });
      res.json({ success: true, firstName: m.firstName });
    } catch (e) { dbg(null, 'self_enroll_error', { error: e.message }); res.status(500).json({ success: false, error: 'שגיאה. נסו שוב.' }); }
  });

  // ==================== ONE-TIME SELF-SIGNUP LINK ====================
  // Staff enter a name + phone (and the plan / length) and get a link. The customer opens
  // /gym-signup.html?t=TOKEN, enters phone, first + last name, takes a selfie and becomes an active
  // member. The selfie goes straight to the panel (same as the selfie link); if the panel is
  // offline the photo is kept as a private copy and panelSync = 'pending' so staff can retry.
  // Each link works for ONE signup only and expires after SIGNUP_DAYS.
  const SIGNUP_DAYS = 7;
  const fillText = (t, vars) => String(t || '').replace(/\{(\w+)\}/g, (all, k) => (vars[k] !== undefined ? vars[k] : all));
  function splitName(full) {
    const parts = String(full || '').trim().split(/\s+/).filter(Boolean);
    return { firstName: (parts[0] || '').slice(0, 40), lastName: parts.slice(1).join(' ').slice(0, 40) };
  }
  // Last valid day for a membership that starts on startStr (same rules as the new-member form).
  function membershipEnd(plan, startStr, months, endDate) {
    if (endDate) return endDate;
    if (months) return monthsEnd(startStr, months);
    return plan.durationType === 'entries' ? addDays(startStr, 365) : monthsEnd(startStr, planMonths(plan));
  }
  const signupUrl = (req, token) => `${PUBLIC_URL}/gym-signup.html?t=${token}`;

  app.post('/api/gym/signup-links', gymAuth, async (req, res) => {
    try {
      const d = await database();
      const name = String(req.body.name || '').trim().slice(0, 80);
      const phone = cleanPhone(req.body.phone);
      if (!name) return res.status(400).json({ success: false, error: 'חסר שם' });
      if (!/^05\d{8}$/.test(phone)) return res.status(400).json({ success: false, error: 'מספר טלפון לא תקין: נייד בן 10 ספרות שמתחיל ב-05' });
      const plan = await planFor(d, req.gym._id, req.body.planId);
      if (!plan) return res.status(400).json({ success: false, error: 'יש לבחור מסלול' });
      const months = parseMonths(req.body.months);
      const endDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.endDate || '')) ? req.body.endDate : null;
      if (!months && !endDate) return res.status(400).json({ success: false, error: 'בחרו את תוקף המנוי' });
      if (endDate && endDate < todayStr()) return res.status(400).json({ success: false, error: 'תאריך הסיום כבר עבר' });
      const dup = await d.collection('gym_members').findOne({ gymId: req.gym._id, phone });
      if (dup) return res.status(409).json({ success: false, error: 'כבר קיים מנוי עם מספר הטלפון הזה' });
      const token = crypto.randomBytes(16).toString('hex');
      const doc = {
        gymId: req.gym._id, token, name, phone, planId: plan._id,
        months: endDate ? null : months, endDate: endDate || null,
        createdBy: req.gymUser, createdAt: new Date(), expiresAt: new Date(Date.now() + SIGNUP_DAYS * 86400000), usedAt: null,
      };
      await d.collection('gym_signup_links').insertOne(doc);
      logAction(req.gym._id, null, 'signup_link', req.gymUser, { name, phone });
      const url = signupUrl(req, token);
      const texts = await gymTexts();
      const firstName = splitName(name).firstName;
      res.json({
        success: true, url, days: SIGNUP_DAYS, name, firstName, phone,
        message: fillText(texts.signupWhatsapp, { name: firstName, gym: gymLabel(req.gym), link: url, days: SIGNUP_DAYS }),
      });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  // Open links (not used, not expired) so staff can see who hasn't signed up yet, and cancel.
  app.get('/api/gym/signup-links', gymAuth, async (req, res) => {
    try {
      const d = await database();
      const pm = await plansMap(d, req.gym._id);
      const list = await d.collection('gym_signup_links').find({ gymId: req.gym._id, usedAt: null, expiresAt: { $gt: new Date() } }).sort({ createdAt: -1 }).limit(100).toArray();
      res.json({ success: true, links: list.map(l => ({ id: String(l._id), name: l.name, phone: l.phone, planName: (pm[String(l.planId)] || {}).name || '', createdAt: l.createdAt, expiresAt: l.expiresAt, url: signupUrl(req, l.token) })) });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });
  app.delete('/api/gym/signup-links/:id', gymAuth, async (req, res) => {
    const id = oid(req.params.id); if (!id) return res.status(400).json({ success: false, error: 'bad_id' });
    const d = await database();
    const r = await d.collection('gym_signup_links').deleteOne({ _id: id, gymId: req.gym._id, usedAt: null });
    if (!r.deletedCount) return res.status(404).json({ success: false, error: 'הקישור לא נמצא או שכבר נוצל' });
    logAction(req.gym._id, null, 'signup_link_cancel', req.gymUser, {});
    res.json({ success: true });
  });

  async function signupLink(token) {
    if (!/^[0-9a-f]{32}$/.test(String(token || ''))) return null;
    const d = await database();
    const link = await d.collection('gym_signup_links').findOne({ token, usedAt: null, expiresAt: { $gt: new Date() } });
    if (!link) return null;
    const gym = await d.collection('gyms').findOne({ _id: link.gymId });
    if (!gym || gym.disabled) return null;
    return { link, gym };
  }
  app.get('/api/gym/signup/:token', async (req, res) => {
    try {
      const texts = await gymTexts();
      const x = await signupLink(req.params.token);
      if (!x) return res.status(404).json({ success: false, error: texts.signupInvalid, texts });
      const n = splitName(x.link.name);
      res.json({ success: true, gymName: gymLabel(x.gym), firstName: n.firstName, lastName: n.lastName, phone: x.link.phone, texts });
    } catch (e) { res.status(500).json({ success: false, error: 'שגיאה. נסו שוב.' }); }
  });
  app.post('/api/gym/signup/:token', loginLimiter, upload.single('photo'), async (req, res) => {
    let claimed = null;
    try {
      const texts = await gymTexts();
      const x = await signupLink(req.params.token);
      if (!x) return res.status(404).json({ success: false, error: texts.signupInvalid });
      const { link, gym } = x;
      const m = sanitizeMember(req.body);
      if (!m.firstName) return res.status(400).json({ success: false, error: 'חסר שם פרטי' });
      if (!m.lastName) return res.status(400).json({ success: false, error: 'חסר שם משפחה' });
      if (!/^05\d{8}$/.test(m.phone)) return res.status(400).json({ success: false, error: 'מספר טלפון לא תקין: נייד בן 10 ספרות שמתחיל ב-05' });
      if (!req.file || !req.file.buffer || !req.file.buffer.length) return res.status(400).json({ success: false, error: 'לא צולמה תמונה' });
      if (req.body.consent !== 'true') return res.status(400).json({ success: false, error: 'יש לאשר את השימוש בתמונה' });
      const d = await database();
      const plan = await d.collection('gym_plans').findOne({ _id: link.planId, gymId: gym._id });
      if (!plan) return res.status(400).json({ success: false, error: 'המסלול כבר לא קיים. פנו לחדר הכושר.' });
      const dup = await d.collection('gym_members').findOne({ gymId: gym._id, phone: m.phone });
      if (dup) return res.status(409).json({ success: false, error: 'מספר הטלפון הזה כבר רשום בחדר הכושר. פנו לצוות.' });
      // Claim the link atomically: two taps / two phones can't both use it.
      const c = await d.collection('gym_signup_links').updateOne({ _id: link._id, usedAt: null }, { $set: { usedAt: new Date() } });
      if (!c.modifiedCount) return res.status(404).json({ success: false, error: texts.signupInvalid });
      claimed = link._id;
      const startDate = todayStr();
      const endDate = membershipEnd(plan, startDate, link.months, link.endDate && link.endDate >= startDate ? link.endDate : null);
      const doc = {
        firstName: m.firstName, lastName: m.lastName, phone: m.phone, notes: '', card: '', pin: '', consent: true, consentAt: new Date(), consentVia: 'self',
        startDate, endDate, planId: plan._id, gymId: gym._id, frozen: false, panelSync: 'none',
        createdAt: new Date(), createdBy: 'self-signup', signupLinkId: link._id,
      };
      if (plan.durationType === 'entries') doc.entriesLeft = plan.durationValue;
      if (link.months) doc.months = link.months;
      const r = await d.collection('gym_members').insertOne(doc);
      await d.collection('gym_signup_links').updateOne({ _id: link._id }, { $set: { memberId: r.insertedId } });
      logAction(gym._id, r.insertedId, 'self_signup', 'member', { name: `${m.firstName} ${m.lastName}`, invitedBy: link.createdBy });
      // Selfie → panel. The member already exists, so a panel problem never loses the signup:
      // keep a private copy of the photo and leave panelSync 'pending' for a retry from the member card.
      let panel = { results: [] };
      try { panel = await syncMember(gym, await reloadMember(r.insertedId), { newPhoto: req.file.buffer }); }
      catch (e) { panel = { results: [{ error: e.message }] }; }
      const photoOk = (panel.results || []).length > 0 && panel.results.every(x => x.ok);
      if (!photoOk) {
        try {
          const snap = await snapshotSave(gym._id, req.file.buffer);
          await d.collection('gym_members').updateOne({ _id: r.insertedId }, { $set: { snapshot: snap, panelSync: 'pending' } });
        } catch (e) { dbg(gym._id, 'self_signup_snapshot_error', { error: e.message }); }
      }
      logAction(gym._id, r.insertedId, 'self_enroll', 'member', { results: panel.results });
      dbg(gym._id, 'self_signup', { member: String(r.insertedId), photoOk, results: panel.results });
      res.json({ success: true, firstName: m.firstName, gymName: gymLabel(gym), photoOk });
    } catch (e) {
      if (claimed) { try { const d = await database(); await d.collection('gym_signup_links').updateOne({ _id: claimed, memberId: { $exists: false } }, { $set: { usedAt: null } }); } catch (e2) {} }
      dbg(null, 'self_signup_error', { error: e.message });
      res.status(500).json({ success: false, error: 'שגיאה. נסו שוב.' });
    }
  });

  // ==================== ENTRY LOG ====================
  // The code typed at the door: issued rows keep it; panel records carry it in access_content for keypad entries.
  function entryCode(e) {
    if (e.code) return String(e.code);
    const c = e.method === 'pin' && e.raw ? String(e.raw.access_content || '') : '';
    return /^\d{4,8}$/.test(c) ? c : '';
  }
  function publicEntry(e) {
    return {
      id: String(e._id), time: e.time, name: e.name || '', memberId: e.memberId ? String(e.memberId) : null,
      mac: e.mac, door: e.door || '', direction: e.direction || 'in', method: e.method || '', result: e.result || 'unknown', code: entryCode(e), raw: undefined,
    };
  }
  function methodOf(t) {
    const s = String(t || '').toLowerCase();
    if (s.includes('face')) return 'face';
    if (s.includes('card')) return 'card';
    if (s.includes('pass') || s.includes('pin') || s.includes('code')) return 'pin';
    if (s.includes('app') || s.includes('remote') || s.includes('call')) return 'remote';
    return s || 'other';
  }
  function resultOf(r) {
    const s = r.status ?? r.result ?? r.unlock_result;
    if (s === undefined || s === null || s === '') return 'unknown';
    const v = String(s).toLowerCase();
    if (['1', 'true', 'ok', 'success', 'succeed', 'pass'].includes(v)) return 'granted';
    if (['0', 'false', 'fail', 'failed', 'failure', 'denied', 'refuse'].includes(v)) return 'denied';
    return 'unknown';
  }

  // Pull recent unlock records from every gym panel into gym_entries.
  // Field names are calibrated from the debug log (first record's keys are logged).
  // Pull recent unlock records from every door of a gym into gym_entries.
  // Each record gets the door's direction: 'in' (entry door, default) or 'out' (exit door).
  async function syncGymEntries(gym) {
    const gymId = gym._id;
    const d = await database();
    const members = await d.collection('gym_members').find({ gymId }).project({ firstName: 1, lastName: 1 }).toArray();
    const byName = Object.fromEntries(members.map(m => [`${m.firstName} ${m.lastName}`.trim(), m._id]));
    const out = [];
    const cutoffMs = logCutoff(gym).getTime();
    for (const p of (gym.panels || [])) {
      const r = { mac: p.mac, label: p.label, added: 0 };
      try {
        const conn = await panelConn(p.mac);
        const page = await panelHttpGetWithHeaders(conn.host, conn.port, '/api/v1/records/unlock?page_num=1&page_size=100&type=&label=', { Authorization: 'Bearer ' + conn.token });
        const list = page?.data?.list || [];
        dbg(gymId, 'entries_page', { mac: p.mac, count: list.length, total: page?.data?.total, first: list[0] || null });
        for (const rec of list) {
          const t = Number(rec.unlock_time || rec.time || rec.create_time || 0);
          if (!t) continue;
          if (t < cutoffMs) continue; // older than this gym's keep time: the nightly cleanup would delete it anyway
          // Panel unlock record fields (same as the installer panel-history route): access_label, access_type
          // (face | card | password), access_content, relay, unlock_time (ms), status (success | failure).
          const name = String(rec.access_label || rec.label || rec.name || '').trim();
          const key = `${p.mac}|${rec.id != null ? 'id' + rec.id : t + '|' + (rec.access_content || name)}`;
          const doc = {
            gymId, key, mac: p.mac, door: p.label || p.mac, direction: p.direction === 'out' ? 'out' : 'in',
            time: new Date(t), name, memberId: byName[name] || null,
            method: methodOf(rec.access_type || rec.type), result: resultOf(rec), raw: rec,
          };
          const u = await d.collection('gym_entries').updateOne({ gymId, key }, { $setOnInsert: doc }, { upsert: true });
          if (u.upsertedCount) {
            r.added++;
            if (doc.memberId && doc.result !== 'denied' && doc.direction === 'in') {
              await d.collection('gym_members').updateOne({ _id: doc.memberId, $or: [{ lastEntry: null }, { lastEntry: { $lt: doc.time } }, { lastEntry: { $exists: false } }] }, { $set: { lastEntry: doc.time } });
            }
          }
        }
        r.ok = true;
      } catch (e) { r.error = e.message; }
      out.push(r);
    }
    await d.collection('gyms').updateOne({ _id: gymId }, { $set: { lastEntrySync: new Date() } });
    return out;
  }
  app.post('/api/gym/entries/sync', gymAuth, async (req, res) => {
    try { res.json({ success: true, panels: await syncGymEntries(req.gym) }); }
    catch (e) { dbg(req.gym._id, 'entries_sync_error', { error: e.message }); res.status(500).json({ success: false, error: e.message }); }
  });

  // Who is inside now: per person, the last allowed passage within INSIDE_HOURS.
  // Last passage through an entry door → inside; through an exit door → outside.
  // Someone who never scans out drops off after INSIDE_HOURS (door held open, tailgating out…).
  const INSIDE_HOURS = 4;
  async function occupancy(gymId) {
    const d = await database();
    const rows = await d.collection('gym_entries').find({ gymId, result: { $nin: ['denied', 'issued'] }, time: { $gte: new Date(Date.now() - INSIDE_HOURS * 3600000) }, name: { $ne: '' } }).sort({ time: 1 }).toArray();
    const last = {};
    rows.forEach(e => { last[e.memberId ? 'm' + e.memberId : 'n' + e.name] = e; });
    const people = Object.values(last).filter(e => e.direction !== 'out')
      .map(e => ({ name: e.name, memberId: e.memberId ? String(e.memberId) : null, since: e.time, door: e.door }))
      .sort((a, b) => new Date(b.since) - new Date(a.since));
    return { count: people.length, people, hours: INSIDE_HOURS };
  }
  // Portal texts the manager can edit from manager-v2 (settings key 'gymTexts'); empty → default.
  const GYM_TEXT_DEFAULTS = {
    statsNoExitTitle: 'נדרש פנל יציאה',
    // Dashboard guest card + the keypad codes page.
    dashGuestTitle: 'כניסת אורח',
    dashGuestButton: 'אורח חדש',
    dashGuestNote: 'קוד חד פעמי לאורח או לאימון ניסיון. הקוד עובד רק בתאריך ובשעות שנבחרו.',
    dashGuestEmpty: 'אין קודי אורח פעילים כרגע.',
    dashGuestAll: 'לכל האורחים',
    // Membership-end popup when the gym manager opens the dashboard (2.23.0). Placeholders: {count} {days} {n}.
    endAlertTitle: 'מנויים שמסתיימים בקרוב',
    endAlertIntro: '{count} מנויים מסתיימים בתוך {days} ימים:',
    endAlertToday: 'מסתיים היום',
    endAlertTomorrow: 'מסתיים מחר',
    endAlertInDays: 'מסתיים בעוד {n} ימים',
    endAlertRenew: 'חידוש',
    endAlertMembers: 'לרשימת המנויים',
    endAlertClose: 'הבנתי',
    endAlertSetting: 'התראה לפני סיום מנוי',
    endAlertSettingHint: 'כמה ימים לפני סיום המנוי תקפוץ התראה כשנכנסים לפורטל. 0 = בלי התראה.',
    codesNav: 'קודי כניסה לקודן',
    codesTitle: 'קודי כניסה לקודן',
    codesIntro: 'קודים קבועים לכל הדלתות, למשל לצוות או לניקיון. מקלידים אותם בקודן של הדלת.',
    codesButton: 'קוד חדש',
    codesEmpty: 'אין קודי כניסה קבועים.',
    // Guest entry by face: the guest gets a one-time selfie link (gym-guest.html). Placeholders: {gym} {name} {date} {start} {end} {link}.
    guestCodeWhatsapp: 'שלום {name}, קוד הכניסה שלך ל{gym}: {pin}. תקף ב-{date} בין {start}-{end}{once}.',
    guestCodeOnce: ', לכניסה אחת',
    // Codewebhook window in the gym portal while a request waits for Tador / after Tador said no.
    webhookPending: 'הבקשה נשלחה לתדאור וממתינה לאישור. הקישור יופיע כאן אחרי האישור.',
    webhookRejected: 'תדאור לא אישרו את הבקשה. אפשר לשלוח בקשה חדשה או לפנות לתדאור.',
    // Codewebhook plain-text answers (the app company reads them). The success answer is the code alone.
    webhookLimit: 'הגעתם למספר הקודים המרבי להיום. פנו לצוות חדר הכושר.',
    webhookInvalid: 'הקישור לא בתוקף. פנו לצוות חדר הכושר.',
    guestFaceWhatsapp: 'שלום {name}, כדי להיכנס ל{gym} בזיהוי פנים ב-{date} בין {start}-{end}, צלמו תמונה בקישור: {link}',
    guestFaceTitle: 'צילום תמונה לכניסה',
    guestFaceIntro: 'שלום {name}, הדלת ב{gym} תיפתח לך בזיהוי פנים ב-{date} בין {start}-{end}. אחרי זה התמונה נמחקת מהדלת.',
    guestFaceTips: 'תאורה טובה, הפנים מול המצלמה, בלי משקפי שמש, כובע או מסכה, ורק אתם בתמונה.',
    guestFaceButton: 'שליחה',
    guestFaceConsent: 'אני מסכים/ה שחדר הכושר ישתמש בתמונת הפנים שלי לצורך כניסה, רק בזמן שנקבע.',
    guestFaceDoneTitle: 'מוכן!',
    guestFaceDoneBody: 'התמונה נשלחה לדלת. הדלת תיפתח לך בזיהוי פנים ב-{date} בין {start}-{end}.',
    guestFaceInvalid: 'הקישור לא בתוקף או שכבר נוצל. פנו לחדר הכושר.',
    logKeepNote: 'יומן הכניסות נשמר {period} אחורה. כניסות ישנות יותר נמחקות אוטומטית. לשמירה לתקופה ארוכה יותר, פנו לתדאור.',
    statsNoExitBody: 'כדי לדעת מי נמצא עכשיו בחדר הכושר צריך שני פנלים: פנל אחד בכניסה ופנל אחד ביציאה. כרגע מוגדר רק פנל בכניסה. כדי להוסיף פנל ביציאה, פנו לתדאור.',
    // Self-signup page (gym-signup.html) + the WhatsApp message. Placeholders: {gym} {name} {link} {days}.
    signupTitle: 'הרשמה ל{gym}',
    signupIntro: 'מלאו את הפרטים כדי להצטרף. הקישור מיועד להרשמה אחת בלבד.',
    signupPhoneLabel: 'טלפון נייד',
    signupFirstLabel: 'שם פרטי',
    signupLastLabel: 'שם משפחה',
    signupPhotoTitle: 'צילום תמונה לכניסה',
    signupPhotoTips: 'התמונה תשמש לפתיחת הדלת בזיהוי פנים.\nתאורה טובה, הפנים מול המצלמה, בלי משקפי שמש, כובע או מסכה, ורק אתם בתמונה.',
    signupPhotoButton: 'צילום תמונה',
    signupPhotoRetake: 'צילום מחדש',
    signupGallery: 'או בחירת תמונה מהגלריה',
    signupConsent: 'אני מסכים/ה שחדר הכושר ישתמש בתמונת הפנים שלי לצורך כניסה.',
    signupButton: 'הרשמה',
    signupDoneTitle: 'נרשמת בהצלחה!',
    signupDoneBody: 'ברוכים הבאים ל{gym}, {name}. צוות חדר הכושר ימשיך איתך משם.',
    signupPhotoPending: 'התמונה נשמרה ותישלח לדלת בקרוב. אם הדלת לא מזהה אותך, פנו לצוות.',
    signupInvalid: 'הקישור לא בתוקף או שכבר נוצל. בקשו קישור חדש מחדר הכושר.',
    signupWhatsapp: 'שלום {name}, להרשמה ל{gym} מלאו את הפרטים וצלמו תמונה לכניסה בקישור: {link} (הקישור להרשמה אחת ותקף {days} ימים)',
  };
  async function gymTexts() {
    const d = await database();
    const doc = await d.collection('settings').findOne({ key: 'gymTexts' });
    const saved = (doc && doc.value) || {};
    const out = {};
    Object.keys(GYM_TEXT_DEFAULTS).forEach(k => { out[k] = (typeof saved[k] === 'string' && saved[k].trim()) ? saved[k] : GYM_TEXT_DEFAULTS[k]; });
    return out;
  }
  app.get('/api/gym/texts', gymAuth, async (req, res) => {
    try { res.json({ success: true, texts: await gymTexts() }); }
    catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });
  app.get('/api/gym/occupancy', gymAuth, async (req, res) => {
    try { res.json({ success: true, ...(await occupancy(req.gym._id)), hasExitDoor: (req.gym.panels || []).some(p => p.direction === 'out'), texts: await gymTexts() }); }
    catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  // Gyms with an exit door need fresh records for "who is inside": pull every 3 minutes.
  setInterval(async () => {
    try {
      const d = await database();
      const gyms = await d.collection('gyms').find({ disabled: { $ne: true }, 'panels.direction': 'out' }).toArray();
      for (const g of gyms) { try { await syncGymEntries(g); } catch (e) { dbg(g._id, 'auto_sync_error', { error: e.message }); } }
    } catch (e) { /* db not ready */ }
  }, 3 * 60 * 1000).unref();

  // Nightly cleanup: delete each gym's entries older than its keep time (logDays, default 30).
  // Runs once a day between 03:00 and 07:59 Israel time; the last run is kept in settings 'gymLogPrune'
  // so a restart doesn't run it twice. Read the last result in the manager gyms list.
  async function pruneGymEntries() {
    const d = await database();
    const gyms = await d.collection('gyms').find({}).project({ name: 1, logDays: 1 }).toArray();
    const perGym = [];
    let deleted = 0;
    for (const g of gyms) {
      const r = await d.collection('gym_entries').deleteMany({ gymId: g._id, time: { $lt: logCutoff(g) } });
      deleted += r.deletedCount;
      if (r.deletedCount) perGym.push({ gym: g.name, days: logDaysOf(g), deleted: r.deletedCount });
    }
    const value = { day: todayStr(), at: new Date(), deleted, gyms: perGym };
    await d.collection('settings').updateOne({ key: 'gymLogPrune' }, { $set: { key: 'gymLogPrune', value } }, { upsert: true });
    dbg(null, 'log_prune', value);
    return value;
  }
  const PRUNE_FROM_HOUR = 3, PRUNE_TO_HOUR = 8;
  setInterval(async () => {
    try {
      const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' }).format(new Date()));
      if (hour < PRUNE_FROM_HOUR || hour >= PRUNE_TO_HOUR) return;
      const d = await database();
      const last = await d.collection('settings').findOne({ key: 'gymLogPrune' });
      if (last && last.value && last.value.day === todayStr()) return;
      await pruneGymEntries();
    } catch (e) { dbg(null, 'log_prune_error', { error: e.message }); }
  }, 20 * 60 * 1000).unref();

  app.get('/api/gym/entries', gymAuth, async (req, res) => {
    try {
      const d = await database();
      const q = { gymId: req.gym._id };
      const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || '') ? req.query.from : todayStr();
      const to = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to || '') ? req.query.to : from;
      q.time = { $gte: new Date(jerusalemMs(from, 0, 0, 0)), $lte: new Date(jerusalemMs(to, 23, 59, 59)) };
      if (['granted', 'denied', 'unknown', 'issued'].includes(req.query.result)) q.result = req.query.result;
      if (req.query.method && req.query.method !== 'all') q.method = String(req.query.method);
      if (req.query.door && req.query.door !== 'all') q.mac = cleanMac(req.query.door);
      if (req.query.q) q.name = { $regex: String(req.query.q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
      const total = await d.collection('gym_entries').countDocuments(q);
      const page = Math.max(1, parseInt(req.query.page, 10) || 1);
      const size = 50;
      const rows = await d.collection('gym_entries').find(q).sort({ time: -1 }).skip((page - 1) * size).limit(size).toArray();
      const all = (await d.collection('gym_entries').find(q).project({ result: 1, time: 1 }).toArray()).filter(e => e.result !== 'issued');
      const byHour = {};
      all.forEach(e => { const h = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' }).format(e.time); byHour[h] = (byHour[h] || 0) + 1; });
      const peak = Object.entries(byHour).sort((a, b) => b[1] - a[1])[0];
      const memberIds = [...new Set(rows.map(r => r.memberId).filter(Boolean).map(String))];
      const pm = await plansMap(d, req.gym._id);
      const ms = memberIds.length ? await d.collection('gym_members').find({ _id: { $in: memberIds.map(oid) } }).project({ planId: 1 }).toArray() : [];
      const planOf = Object.fromEntries(ms.map(m => [String(m._id), pm[String(m.planId)] ? pm[String(m.planId)].name : '']));
      res.json({
        success: true, total, page, pageSize: size,
        totals: { attempts: all.length, granted: all.filter(e => e.result === 'granted').length, denied: all.filter(e => e.result === 'denied').length, peakHour: peak ? `${peak[0]}:00` : null },
        entries: rows.map(e => ({ ...publicEntry(e), planName: e.memberId ? planOf[String(e.memberId)] || '' : '' })),
        lastSync: req.gym.lastEntrySync || null,
        keepDays: logDaysOf(req.gym), keepFrom: logCutoff(req.gym),
        keepNote: (await gymTexts()).logKeepNote.split('{period}').join(logPeriodHe(logDaysOf(req.gym))),
      });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  app.get('/api/gym/entries/export', gymAuth, async (req, res) => {
    try {
      const d = await database();
      const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || '') ? req.query.from : todayStr();
      const to = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to || '') ? req.query.to : from;
      const rows = await d.collection('gym_entries').find({ gymId: req.gym._id, time: { $gte: new Date(jerusalemMs(from, 0, 0, 0)), $lte: new Date(jerusalemMs(to, 23, 59, 59)) } }).sort({ time: -1 }).toArray();
      const fmt = new Intl.DateTimeFormat('he-IL', { timeZone: TZ, dateStyle: 'short', timeStyle: 'short' });
      const esc = (s) => `"${String(s ?? '').replace(/"/g, '""')}"`;
      const METHOD_HE = { face: 'פנים', card: 'כרטיס', pin: 'קוד', remote: 'מרחוק', other: 'אחר' };
      const RESULT_HE = { granted: 'נכנס', denied: 'נדחה', unknown: 'לא ידוע', issued: 'הונפק קוד' };
      const lines = [['מועד', 'מנוי', 'דלת', 'אמצעי', 'קוד', 'תוצאה'].map(esc).join(',')]
        .concat(rows.map(r => [fmt.format(r.time), r.name || 'לא מזוהה', r.door, METHOD_HE[r.method] || r.method, entryCode(r), RESULT_HE[r.result] || r.result].map(esc).join(',')));
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="entries-${from}-${to}.csv"`);
      res.send('﻿' + lines.join('\r\n'));
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  // Door connectivity check (one NexHome resolve per door).
  app.get('/api/gym/doors/status', gymAuth, async (req, res) => {
    const out = [];
    for (const p of (req.gym.panels || [])) {
      try { const addr = await resolvePanelAddress(p.mac); out.push({ mac: p.mac, label: p.label, online: !!addr }); }
      catch (e) { out.push({ mac: p.mac, label: p.label, online: false, error: e.message }); }
    }
    res.json({ success: true, doors: out });
  });

  // Open the door: relay1 to "always on" for a few seconds, then back to "normal".
  // Uses the same relay config calls as the installer emergency button (GET with Bearer,
  // POST via curl without Authorization through the NexHome tunnel).
  const OPEN_SECONDS = 5;
  app.post('/api/gym/doors/:mac/open', gymAuth, async (req, res) => {
    const gymId = req.gym._id;
    const mac = cleanMac(req.params.mac);
    if (!(req.gym.panels || []).some(p => p.mac === mac)) return res.status(404).json({ success: false, error: 'דלת לא קיימת' });
    try {
      const conn = await panelConn(mac);
      const cfg = await panelHttpGetWithHeaders(conn.host, conn.port, '/api/v1/configurations/relayfunction/relay1', { Authorization: 'Bearer ' + conn.token });
      const list = cfg?.data?.relay_list || [];
      const count = cfg?.data?.relay_count;
      const relay1 = list.find(r => r.relay_id === 'relay1');
      dbg(gymId, 'door_cfg', { mac, mode: relay1?.relay_mode, count });
      if (!relay1) return res.status(502).json({ success: false, error: 'לא הצלחנו לקרוא את הגדרות הדלת מהפנל' });
      if (relay1.relay_mode === 'alwayson') return res.status(409).json({ success: false, error: 'הדלת כבר במצב פתוח קבוע (מצב חירום). סגרו אותה מפורטל המתקינים.' });
      const body = (mode) => ({ relay_count: count, relay_list: list.map(r => (r.relay_id === 'relay1' ? { ...r, relay_mode: mode } : r)), relay_changed_pub: 'disable' });
      const okStatus = (r) => !r?.status || r.status === 'OK';
      const open = await relayPostViaCurl(conn.host, conn.port, '/api/v1/configurations/relayfunction', body('alwayson'), {});
      if (!okStatus(open)) return res.status(502).json({ success: false, error: 'הפנל דחה את הפתיחה' });
      await new Promise(r => setTimeout(r, OPEN_SECONDS * 1000));
      let closed = false;
      for (let i = 0; i < 3 && !closed; i++) {
        try { closed = okStatus(await relayPostViaCurl(conn.host, conn.port, '/api/v1/configurations/relayfunction', body('normal'), {})); }
        catch (e) { dbg(gymId, 'door_close_retry', { mac, i, error: e.message }); }
        if (!closed) await new Promise(r => setTimeout(r, 1500));
      }
      logAction(gymId, null, 'door_open', req.gymUser, { mac, closedBack: closed });
      if (!closed) return res.status(502).json({ success: false, error: 'הדלת נפתחה אבל לא חזרה למצב רגיל. בדקו את הדלת מפורטל המתקינים.' });
      res.json({ success: true, seconds: OPEN_SECONDS });
    } catch (e) { dbg(gymId, 'door_open_error', { mac, error: e.message }); res.status(500).json({ success: false, error: e.message }); }
  });

  // ==================== GUEST / TRIAL PASS ====================
  // A 4-digit code on the panel, valid on one date between chosen hours, optionally for
  // one entry only (valid_count 1). Same access-record body as the installer temp code.
  async function guestStatus(d, g) {
    if (g.status === 'cancelled') return 'cancelled';
    const used = await d.collection('gym_entries').countDocuments({ gymId: g.gymId, name: g.label, result: { $nin: ['denied', 'issued'] } });
    if (g.oneTime && used) return 'used';
    if (jerusalemMs(g.date, ...g.end.split(':').map(Number), 59) < Date.now()) return 'expired';
    return used ? 'active_used' : 'active';
  }
  // ---------- 🙂 guest entry by face ----------
  // The guest's selfie goes straight to every door as a face record that the PANEL limits to the guest's date
  // and hours (and to one entry when oneTime). The photo is not kept anywhere else. After the window ends the
  // record is deleted from the doors by the cleanup below (retried every 20 minutes while a door is offline).
  const guestEndMs = (g) => jerusalemMs(g.date, ...String(g.end || '23:59').split(':').map(Number), 59);
  const heDate = (s) => `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}`;
  const guestFaceUrl = (req, token) => `${PUBLIC_URL}/gym-guest.html?t=${token}`;
  const guestVars = (g, gymName, link) => ({ name: g.name, gym: gymName || '', date: heDate(g.date), start: g.start, end: g.end, link: link || '' });
  function guestFaceWaText(req, g, texts) { return fillText(texts.guestFaceWhatsapp, guestVars(g, gymLabel(req.gym), guestFaceUrl(req, g.faceToken))); }
  async function guestByFaceToken(token) {
    if (!/^[a-f0-9]{32}$/.test(String(token || ''))) return null;
    const d = await database();
    const g = await d.collection('gym_guests').findOne({ faceToken: token, method: 'face', faceStatus: 'waiting', status: { $ne: 'cancelled' }, faceTokenExpires: { $gt: new Date() } });
    if (!g) return null;
    const gym = await d.collection('gyms').findOne({ _id: g.gymId });
    if (!gym || gym.disabled) return null;
    return { g, gym };
  }
  app.get('/api/gym/guest-face/:token', async (req, res) => {
    const texts = await gymTexts();
    const x = await guestByFaceToken(req.params.token);
    if (!x) return res.status(404).json({ success: false, error: texts.guestFaceInvalid, texts });
    const v = guestVars(x.g, gymLabel(x.gym));
    const out = {};
    ['guestFaceTitle', 'guestFaceIntro', 'guestFaceTips', 'guestFaceButton', 'guestFaceConsent', 'guestFaceDoneTitle', 'guestFaceDoneBody'].forEach(k => { out[k] = fillText(texts[k], v); });
    res.json({ success: true, gymName: gymLabel(x.gym), name: x.g.name, texts: out });
  });
  app.post('/api/gym/guest-face/:token', loginLimiter, upload.single('photo'), async (req, res) => {
    try {
      const texts = await gymTexts();
      const x = await guestByFaceToken(req.params.token);
      if (!x) return res.status(404).json({ success: false, error: texts.guestFaceInvalid });
      if (!req.file) return res.status(400).json({ success: false, error: 'לא צולמה תמונה' });
      if (req.body.consent !== 'true') return res.status(400).json({ success: false, error: 'יש לאשר את השימוש בתמונה' });
      const { g, gym } = x;
      const access = { effective: jerusalemMs(g.date, 0, 0, 0), expired: jerusalemMs(g.date, 23, 59, 59), weekdays: [0, 1, 2, 3, 4, 5, 6],
        count: g.oneTime ? 1 : -1, begin: `${g.start}:00`, end: `${g.end}:59` };
      const panels = {}, results = [];
      for (const p of (gym.panels || [])) {
        try {
          const r = await uploadFace(await panelConn(p.mac), g.label, req.file.buffer, access);
          dbg(gym._id, 'guest_face_upload', { mac: p.mac, ok: r.ok, id: r.id, step: r.step, response: r.response });
          if (!r.ok) throw new Error('הדלת לא קיבלה את התמונה');
          panels[p.mac] = { id: r.id }; results.push({ mac: p.mac, ok: true });
        } catch (e) { results.push({ mac: p.mac, error: e.message }); }
      }
      const d = await database();
      if (!Object.keys(panels).length) {
        await d.collection('gym_guests').updateOne({ _id: g._id }, { $set: { faceError: results[0]?.error || '', faceErrorAt: new Date() } });
        return res.status(502).json({ success: false, error: 'לא הצלחנו לשלוח את התמונה לדלת כרגע. נסו שוב בעוד כמה דקות.' });
      }
      await d.collection('gym_guests').updateOne({ _id: g._id }, { $set: { panels, faceStatus: 'enrolled', enrolledAt: new Date(), consent: true, consentAt: new Date(), faceResults: results }, $unset: { faceToken: '' } });
      logAction(gym._id, null, 'guest_face', 'guest', { name: g.name, results });
      res.json({ success: true, partial: results.some(r => !r.ok) });
    } catch (e) { dbg(null, 'guest_face_error', { error: e.message }); res.status(500).json({ success: false, error: 'שגיאה. נסו שוב.' }); }
  });
  // Delete a guest's face record from one door: by its id, or by its label when the id wasn't read back.
  async function deleteGuestFace(conn, g, info) {
    const ids = info && info.id != null ? [info.id]
      : (await getAllPanelFaces(conn.host, conn.port, conn.token)).filter(f => (f.label || '').trim() === g.label).map(f => f.id);
    for (const id of ids) await deleteFaceFromPanel(conn.host, conn.port, conn.token, id);
  }
  // Remove face guests from the doors once their time is over. A door that is offline keeps its entry and is retried.
  async function removeEndedGuestFaces() {
    const d = await database();
    const rows = await d.collection('gym_guests').find({ method: 'face', faceStatus: 'enrolled' }).toArray();
    for (const g of rows) {
      if (guestEndMs(g) > Date.now()) continue;
      const left = {};
      for (const [mac, info] of Object.entries(g.panels || {})) {
        try { await deleteGuestFace(await panelConn(mac), g, info); }
        catch (e) { left[mac] = { ...info, error: e.message }; }
      }
      if (Object.keys(left).length) { await d.collection('gym_guests').updateOne({ _id: g._id }, { $set: { panels: left } }); dbg(g.gymId, 'guest_face_remove_retry', { name: g.name, left }); }
      else { await d.collection('gym_guests').updateOne({ _id: g._id }, { $set: { faceStatus: 'removed', facesRemovedAt: new Date(), panels: {} } }); dbg(g.gymId, 'guest_face_removed', { name: g.name }); }
    }
  }
  setInterval(() => { removeEndedGuestFaces().catch(e => dbg(null, 'guest_face_remove_error', { error: e.message })); }, 20 * 60 * 1000).unref();

  app.get('/api/gym/guests', gymAuth, async (req, res) => {
    try {
      const d = await database();
      const since = todayStr(-30);
      const rows = await d.collection('gym_guests').find({ gymId: req.gym._id, date: { $gte: since } }).sort({ createdAt: -1 }).limit(200).toArray();
      const out = [];
      const texts = await gymTexts();
      for (const g of rows) {
        const o = { id: String(g._id), name: g.name, phone: g.phone, date: g.date, start: g.start, end: g.end, oneTime: g.oneTime, pin: g.pin, status: await guestStatus(d, g), createdAt: g.createdAt, createdBy: g.createdBy, method: g.method === 'face' ? 'face' : 'code' };
        if (o.method === 'face') {
          o.faceStatus = g.faceStatus || 'waiting';
          if (o.faceStatus === 'waiting' && g.faceToken && g.faceTokenExpires > new Date()) o.waText = guestFaceWaText(req, g, texts);
        }
        out.push(o);
      }
      res.json({ success: true, guests: out });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  // ---------- 🔢 fixed door codes (typed on the door keypad) ----------
  // Up to 5 permanent PIN codes per gym, created on EVERY door. The system keeps the name + code and the
  // panel record id per door, so the gym can see / change / delete them; a door that failed is retried by "sync".
  const DOOR_CODES_MAX = 5;
  const DOOR_CODE_PREFIX = 'קוד קבוע ';
  const PERMANENT = { effective: 0, expired: 7258175999000, weekdays: [0, 1, 2, 3, 4, 5, 6], count: -1, begin: '00:00:00', end: '23:59:59' };
  const doorCodeOut = (c, doors) => ({ id: c.id, name: c.name, code: c.code, updatedAt: c.updatedAt,
    doors: doors.map(p => ({ mac: p.mac, label: p.label, ok: !!(c.panels && c.panels[p.mac] && c.panels[p.mac].id != null), error: (c.panels && c.panels[p.mac] && c.panels[p.mac].error) || '' })) });
  async function codeInUse(gym, code, exceptId) {
    if ((gym.doorCodes || []).some(c => c.code === code && c.id !== exceptId)) return 'הקוד כבר קיים ברשימת קודי הכניסה';
    const d = await database();
    const m = await d.collection('gym_members').findOne({ gymId: gym._id, pin: code });
    if (m) return `הקוד כבר משמש כקוד אישי של ${m.firstName || ''} ${m.lastName || ''}`.trim();
    return '';
  }
  // Put one code on every door it's missing from (old panel records listed in `remove` are deleted first).
  async function pushDoorCode(gym, c, remove) {
    const panels = { ...(c.panels || {}) };
    for (const p of (gym.panels || [])) {
      try {
        const conn = await panelConn(p.mac);
        const old = remove && remove[p.mac];
        if (old && old.id != null) { await deleteCred(conn, 'pin', old.id); delete panels[p.mac]; }
        if (panels[p.mac] && panels[p.mac].id != null) continue;
        const id = await createCred(conn, 'pin', c.code, DOOR_CODE_PREFIX + c.name, { ...PERMANENT, effective: Date.now() });
        panels[p.mac] = { id, at: new Date() };
      } catch (e) { panels[p.mac] = { id: null, error: e.message }; dbg(gym._id, 'door_code_error', { mac: p.mac, error: e.message }); }
    }
    return panels;
  }
  async function saveDoorCodes(gymId, list) { const d = await database(); await d.collection('gyms').updateOne({ _id: gymId }, { $set: { doorCodes: list } }); }
  function readCode(b) {
    const name = String(b.name || '').trim().slice(0, 30);
    const code = String(b.code || '').replace(/\D/g, '');
    if (!name) return { error: 'חסר שם לקוד (למשל: צוות, ניקיון)' };
    if (code.length < 4 || code.length > 8) return { error: 'הקוד חייב להיות 4 עד 8 ספרות' };
    return { name, code };
  }

  app.get('/api/gym/door-codes', gymAuth, async (req, res) => {
    const doors = req.gym.panels || [];
    res.json({ success: true, max: DOOR_CODES_MAX, codes: (req.gym.doorCodes || []).map(c => doorCodeOut(c, doors)) });
  });
  app.post('/api/gym/door-codes', gymAuth, async (req, res) => {
    try {
      const gym = req.gym, list = [...(gym.doorCodes || [])];
      if (list.length >= DOOR_CODES_MAX) return res.status(400).json({ success: false, error: `אפשר עד ${DOOR_CODES_MAX} קודי כניסה` });
      if (!(gym.panels || []).length) return res.status(400).json({ success: false, error: 'לא הוגדרו דלתות' });
      const v = readCode(req.body); if (v.error) return res.status(400).json({ success: false, error: v.error });
      const used = await codeInUse(gym, v.code); if (used) return res.status(409).json({ success: false, error: used });
      const c = { id: crypto.randomBytes(6).toString('hex'), name: v.name, code: v.code, createdAt: new Date(), updatedAt: new Date() };
      c.panels = await pushDoorCode(gym, c);
      if (!Object.values(c.panels).some(x => x.id != null)) {
        return res.status(502).json({ success: false, error: Object.values(c.panels)[0]?.error || 'הפנל לא עודכן' });
      }
      list.push(c); await saveDoorCodes(gym._id, list);
      dbg(gym._id, 'door_code_create', { name: c.name });
      res.json({ success: true, code: doorCodeOut(c, gym.panels) });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });
  app.put('/api/gym/door-codes/:id', gymAuth, async (req, res) => {
    try {
      const gym = req.gym, list = [...(gym.doorCodes || [])];
      const i = list.findIndex(c => c.id === req.params.id); if (i < 0) return res.status(404).json({ success: false, error: 'הקוד לא נמצא' });
      const v = readCode(req.body); if (v.error) return res.status(400).json({ success: false, error: v.error });
      const used = await codeInUse(gym, v.code, list[i].id); if (used) return res.status(409).json({ success: false, error: used });
      const old = list[i];
      const c = { ...old, name: v.name, code: v.code, updatedAt: new Date(), panels: {} };
      c.panels = await pushDoorCode(gym, c, old.panels);   // delete the old record on each door, then create the new one
      list[i] = c; await saveDoorCodes(gym._id, list);
      dbg(gym._id, 'door_code_update', { name: c.name });
      res.json({ success: true, code: doorCodeOut(c, gym.panels || []) });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });
  app.post('/api/gym/door-codes/:id/sync', gymAuth, async (req, res) => {
    try {
      const gym = req.gym, list = [...(gym.doorCodes || [])];
      const i = list.findIndex(c => c.id === req.params.id); if (i < 0) return res.status(404).json({ success: false, error: 'הקוד לא נמצא' });
      list[i] = { ...list[i], panels: await pushDoorCode(gym, list[i]) };
      await saveDoorCodes(gym._id, list);
      res.json({ success: true, code: doorCodeOut(list[i], gym.panels || []) });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });
  app.delete('/api/gym/door-codes/:id', gymAuth, async (req, res) => {
    try {
      const gym = req.gym, list = [...(gym.doorCodes || [])];
      const i = list.findIndex(c => c.id === req.params.id); if (i < 0) return res.status(404).json({ success: false, error: 'הקוד לא נמצא' });
      const c = list[i], left = {};
      for (const [mac, info] of Object.entries(c.panels || {})) {
        if (!info || info.id == null) continue;
        try { await deleteCred(await panelConn(mac), 'pin', info.id); } catch (e) { left[mac] = { ...info, error: e.message }; }
      }
      if (Object.keys(left).length) {   // keep it listed so the gym can try again — the code still opens that door
        list[i] = { ...c, panels: left }; await saveDoorCodes(gym._id, list);
        return res.status(502).json({ success: false, error: 'הקוד לא נמחק מחלק מהדלתות: ' + Object.values(left)[0].error });
      }
      list.splice(i, 1); await saveDoorCodes(gym._id, list);
      dbg(gym._id, 'door_code_delete', { name: c.name });
      res.json({ success: true });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  // Create a guest (code or face). Used by the portal's "כניסת אורח" and by the Codewebhook page. Returns { status, json }.
  async function createGuest(req, gym, gymUser, input) {
    const R = (status, json) => ({ status, json });
    const gymId = gym._id;
    try {
      let name = String(input.name || '').trim().slice(0, 30);
      const phone = cleanPhone(input.phone);
      const date = /^\d{4}-\d{2}-\d{2}$/.test(input.date || '') ? input.date : todayStr();
      const hm = (v) => (/^\d{2}:\d{2}$/.test(String(v || '')) ? v : null);
      const start = hm(input.start) || '00:00', end = hm(input.end) || '23:59';
      const oneTime = input.oneTime !== false;
      if (!name) return R(400, { success: false, error: 'חסר שם האורח' });
      if (phone && !/^05\d{8}$/.test(phone)) return R(400, { success: false, error: 'מספר טלפון לא תקין: נייד בן 10 ספרות שמתחיל ב-05' });
      if (date < todayStr()) return R(400, { success: false, error: 'התאריך כבר עבר' });
      if (start >= end) return R(400, { success: false, error: 'שעת הסיום חייבת להיות אחרי שעת ההתחלה' });
      if (jerusalemMs(date, ...end.split(':').map(Number), 59) < Date.now()) return R(400, { success: false, error: 'שעת הסיום כבר עברה' });
      const doors = (gym.panels || []).map(p => p.mac);
      if (!doors.length) return R(400, { success: false, error: 'לא הוגדרו דלתות' });
      let label = `אורח ${name} ${date.slice(8, 10)}/${date.slice(5, 7)}`;

      // Face guest: nothing goes to the panel yet. The guest gets a one-time selfie link that works until the window ends.
      if (input.method === 'face') {
        if (!/^05\d{8}$/.test(phone)) return R(400, { success: false, error: 'לכניסה בזיהוי פנים צריך טלפון נייד, כדי לשלוח לאורח קישור לצילום' });
        const d = await database();
        const doc = { gymId, name, phone, date, start, end, oneTime, label, method: 'face', faceStatus: 'waiting', panels: {},
          faceToken: crypto.randomBytes(16).toString('hex'), faceTokenExpires: new Date(guestEndMs({ date, end })),
          status: 'active', createdAt: new Date(), createdBy: gymUser };
        const ins = await d.collection('gym_guests').insertOne(doc);
        logAction(gymId, null, 'guest_create', gymUser, { name, date, start, end, oneTime, method: 'face' });
        return R(200, { success: true, id: String(ins.insertedId), method: 'face', label, date, start, end, oneTime, gymName: gymLabel(gym),
          link: guestFaceUrl(req, doc.faceToken), waText: guestFaceWaText(req, doc, await gymTexts()) });
      }

      // Connect to every door first and collect the codes already in use, so the PIN is free on all of them.
      const conns = {}; const results = []; const usedPins = new Set();
      for (const mac of doors) {
        try {
          conns[mac] = await panelConn(mac);
          const list = await panelHttpGetWithHeaders(conns[mac].host, conns[mac].port, '/api/v1/access?page_num=1&page_size=500&type=&label=', { Authorization: 'Bearer ' + conns[mac].token });
          (list?.data?.list || []).forEach(a => { if (a.type === 'password') usedPins.add(String(a.content)); });
        } catch (e) { results.push({ mac, error: e.message }); }
      }
      if (!Object.keys(conns).length) return R(502, { success: false, error: results[0]?.error || 'הפנל לא מחובר', results });
      let pin = null;
      for (let i = 0; i < 50 && !pin; i++) { const c = String(crypto.randomInt(1000, 10000)); if (!usedPins.has(c)) pin = c; }
      if (!pin) return R(500, { success: false, error: 'לא נמצא קוד פנוי' });
      // Codewebhook: put the code in the name, so each code has its own name on the door and in the log
      if (input.nameWithPin) { name = `${name} ${pin}`; label = `אורח ${name} ${date.slice(8, 10)}/${date.slice(5, 7)}`; }

      const body = {
        label, password: pin,
        effective_date: jerusalemMs(date, 0, 0, 0),
        expired_date: jerusalemMs(date, 23, 59, 59),
        valid_weekdays: [0, 1, 2, 3, 4, 5, 6],
        valid_count: oneTime ? 1 : -1,
        valid_periods: JSON.stringify([{ begin: `${start}:00`, end: `${end}:59` }]),
        valid_door: '1',
      };
      const panels = {};
      for (const [mac, conn] of Object.entries(conns)) {
        const r = { mac };
        try {
          const cr = await panelHttpPostWithHeaders(conn.host, conn.port, '/api/v1/access', body, { Authorization: 'Bearer ' + conn.token });
          dbg(gymId, 'guest_create', { mac, response: cr });
          if (cr?.status !== 'OK') throw new Error(cr?.error?.code === 409012 ? 'הקוד כבר קיים בפנל, נסו שוב' : (cr?.error?.message || 'הפנל דחה את הקוד'));
          const list = await panelHttpGetWithHeaders(conn.host, conn.port, '/api/v1/access?page_num=1&page_size=500&type=&label=', { Authorization: 'Bearer ' + conn.token });
          const rec = (list?.data?.list || []).filter(a => a.type === 'password' && String(a.content) === pin).pop();
          panels[mac] = { id: rec ? rec.id : null };
          r.ok = true;
        } catch (e) { r.error = e.message; }
        results.push(r);
      }
      if (!Object.keys(panels).length) return R(502, { success: false, error: results.find(r => r.error)?.error || 'הקוד לא נוצר', results });
      const d = await database();
      const ins = await d.collection('gym_guests').insertOne({ gymId, name, phone, date, start, end, oneTime, pin, label, panels, status: 'active', createdAt: new Date(), createdBy: gymUser });
      logAction(gymId, null, 'guest_create', gymUser, { name, date, start, end, oneTime });
      // 📝 history: an "issued" row in the entry log (shown in the log, never counted as an entry)
      try {
        await d.collection('gym_entries').insertOne({ gymId, key: 'issued:' + String(ins.insertedId), mac: null, door: 'כל הדלתות', direction: 'in',
          time: new Date(), name: label, memberId: null, method: 'pin', result: 'issued', code: pin, by: gymUser });
      } catch (e) { dbg(gymId, 'issued_row_error', { error: e.message }); }
      return R(200, { success: true, id: String(ins.insertedId), pin, label, date, start, end, oneTime, gymName: gymLabel(gym), results });
    } catch (e) { dbg(gymId, 'guest_error', { error: e.message }); return R(500, { success: false, error: e.message }); }
  }
  // 🔗 Codewebhook: a secret per-gym link (gym/randomcode.html?k=TOKEN) for the app company's system. Each call issues a
  // new 4-digit code valid from now until 23:59 today, for one entry, on every door, and answers with the code as plain
  // text. Limited per day (WEBHOOK_DAILY_MAX), listed as a guest ("Codewebhook HH:MM"); the gym can renew or turn off the link.
  const WEBHOOK_DAILY_MAX = 100;
  const nowHM = () => new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date());
  const webhookUrl = (req, token) => `${PUBLIC_URL}/gym/randomcode.html?k=${token}`;
  // Approval by Tador: a new link, a new link in place of the old one, or turning the link on again waits in the manager
  // panel (רשימות דיירים › בקשות Codewebhook). Until it's approved the link makes no codes and the gym doesn't see it.
  // A link that was on before approvals existed (no status) counts as approved. Turning the link off needs no approval.
  const webhookStatus = (wh) => (wh && wh.status) || (wh && wh.enabled ? 'approved' : 'none');
  const webhookLive = (wh) => !!(wh && wh.enabled && webhookStatus(wh) === 'approved');
  async function webhookInfo(req, gym) {
    const d = await database();
    const wh = gym.webhook || {};
    const usedToday = await d.collection('gym_guests').countDocuments({ gymId: gym._id, source: 'webhook', date: todayStr() });
    const status = webhookStatus(wh);
    return { status, enabled: webhookLive(wh), url: webhookLive(wh) ? webhookUrl(req, wh.token) : '', requestedAt: wh.requestedAt || null,
      requestKind: wh.requestKind || '', decidedAt: wh.decidedAt || null, dailyMax: WEBHOOK_DAILY_MAX, usedToday };
  }
  app.post('/api/gym/webhook', gymAuth, async (req, res) => {
    try {
      const d = await database();
      const gym = req.gym; let wh = { ...(gym.webhook || {}) };
      const status = webhookStatus(wh);
      const action = String(req.body.action || 'get');
      const request = (kind, newToken) => ({ ...wh, token: newToken || wh.token || crypto.randomBytes(16).toString('hex'), enabled: false,
        status: 'pending', requestKind: kind, requestedAt: new Date(), requestedBy: req.gymUser });
      let changed = true;
      if (action === 'get' && req.body.create && status === 'none') wh = request('new');
      else if (action === 'rotate' && status !== 'pending') wh = request('rotate', crypto.randomBytes(16).toString('hex'));   // the old link stops now
      else if (action === 'enable' && ['off', 'rejected'].includes(status)) wh = request(status === 'rejected' ? 'new' : 'enable', status === 'rejected' ? crypto.randomBytes(16).toString('hex') : null);
      else if (action === 'disable' && status !== 'none') wh = { ...wh, enabled: false, status: 'off' };
      else if (action === 'cancel' && status === 'pending') wh = { ...wh, enabled: false, status: 'off' };
      else changed = false;
      if (changed) {
        await d.collection('gyms').updateOne({ _id: gym._id }, { $set: { webhook: { ...wh, updatedAt: new Date() } } });
        logAction(gym._id, null, 'webhook_' + (action === 'get' ? 'request' : action), req.gymUser, {});
        if (wh.status === 'pending') logActivity({ phoneNumber: gym.loginPhone, action: 'gym_webhook_request', mac: null, details: { gym: gym.name, kind: wh.requestKind }, success: true });
      }
      res.json({ success: true, ...(await webhookInfo(req, { ...gym, webhook: wh })) });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });
  // Manager: pending Codewebhook requests, approve / reject.
  app.post('/api/manager/gyms/webhook-requests', async (req, res) => {
    if (!isAdmin(req.body)) return res.status(401).json({ success: false, error: 'unauthorized' });
    try {
      const d = await database();
      const gyms = await d.collection('gyms').find({ 'webhook.status': 'pending' }).toArray();
      res.json({ success: true, requests: gyms.map(g => ({ id: String(g._id), name: g.name, displayName: g.displayName || '', loginPhone: g.loginPhone,
        kind: g.webhook.requestKind || 'new', requestedAt: g.webhook.requestedAt || null })) });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });
  app.post('/api/manager/gyms/webhook-decide', async (req, res) => {
    if (!isAdmin(req.body)) return res.status(401).json({ success: false, error: 'unauthorized' });
    try {
      const id = oid(req.body.id); if (!id) return res.status(400).json({ success: false, error: 'bad_id' });
      const d = await database();
      const gym = await d.collection('gyms').findOne({ _id: id });
      if (!gym || webhookStatus(gym.webhook) !== 'pending') return res.status(409).json({ success: false, error: 'אין בקשה ממתינה לחדר הכושר הזה' });
      const ok = !!req.body.approve;
      const wh = { ...gym.webhook, enabled: ok, status: ok ? 'approved' : 'rejected', decidedAt: new Date(), decidedBy: req.body.username };
      await d.collection('gyms').updateOne({ _id: id }, { $set: { webhook: wh } });
      logAction(id, null, ok ? 'webhook_approved' : 'webhook_rejected', 'מנהל תדאור', {});
      logActivity({ phoneNumber: req.body.username, action: ok ? 'gym_webhook_approve' : 'gym_webhook_reject', mac: null, details: { gym: gym.name, kind: gym.webhook.requestKind }, success: true });
      res.json({ success: true, status: wh.status });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });
  // GET /gym/randomcode.html?k=KEY → plain text. Success: the code alone, e.g. "4821" (HTTP 200).
  // Errors are plain text too: 404 bad / turned-off link, 429 daily limit, 502 door offline.
  // (No file by this name in public/, so this route answers; express.static would otherwise win.)
  app.get('/gym/randomcode.html', loginLimiter, async (req, res) => {
    const text = (status, body) => res.status(status).set({ 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }).send(body);
    const texts = await gymTexts();
    try {
      const k = String(req.query.k || '');
      if (!/^[a-f0-9]{32}$/.test(k)) return text(404, texts.webhookInvalid);
      const d = await database();
      const gym = await d.collection('gyms').findOne({ 'webhook.token': k, 'webhook.enabled': true });
      if (!gym || gym.disabled || !webhookLive(gym.webhook)) return text(404, texts.webhookInvalid);
      const today = todayStr();
      const used = await d.collection('gym_guests').countDocuments({ gymId: gym._id, source: 'webhook', date: today });
      if (used >= WEBHOOK_DAILY_MAX) { dbg(gym._id, 'webhook_limit', { used }); return text(429, texts.webhookLimit); }
      const hm = nowHM();
      if (hm >= '23:59') return text(404, texts.webhookInvalid);
      req.gym = gym;
      const r = await createGuest(req, gym, 'Codewebhook', { name: 'Codewebhook', nameWithPin: true, date: today, start: hm, end: '23:59', oneTime: true });
      if (r.status !== 200) return text(r.status === 400 ? 400 : 502, r.json.error || 'הקוד לא נוצר');
      await d.collection('gym_guests').updateOne({ _id: oid(r.json.id) }, { $set: { source: 'webhook' } });
      dbg(gym._id, 'webhook_code', { at: hm });
      return text(200, String(r.json.pin));
    } catch (e) { dbg(null, 'webhook_error', { error: e.message }); return text(500, 'שגיאה. נסו שוב.'); }
  });

  app.post('/api/gym/guests', gymAuth, async (req, res) => {
    const r = await createGuest(req, req.gym, req.gymUser, req.body);
    res.status(r.status).json(r.json);
  });

  app.delete('/api/gym/guests/:id', gymAuth, async (req, res) => {
    try {
      const id = oid(req.params.id); if (!id) return res.status(400).json({ success: false, error: 'bad_id' });
      const d = await database();
      const g = await d.collection('gym_guests').findOne({ _id: id, gymId: req.gym._id });
      if (!g) return res.status(404).json({ success: false, error: 'not_found' });
      const results = [];
      for (const [mac, info] of Object.entries(g.panels || {})) {
        const r = { mac };
        try {
          const conn = await panelConn(mac);
          if (g.method === 'face') await deleteGuestFace(conn, g, info);
          else {
            if (info.id == null) throw new Error('מזהה הקוד בפנל לא ידוע');
            await deleteFaceFromPanel(conn.host, conn.port, conn.token, info.id); // batchdelete works for codes too
          }
          r.ok = true;
        } catch (e) { r.error = e.message; }
        results.push(r);
      }
      const failed = results.filter(r => !r.ok);
      if (failed.length) return res.status(502).json({ success: false, error: failed[0].error, results });
      await d.collection('gym_guests').updateOne({ _id: id }, { $set: { status: 'cancelled', cancelledAt: new Date(), ...(g.method === 'face' ? { faceStatus: 'removed', facesRemovedAt: new Date() } : {}) }, $unset: { faceToken: '' } });
      logAction(req.gym._id, null, 'guest_cancel', req.gymUser, { name: g.name });
      res.json({ success: true });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  app.get('/api/gym/actions', gymAuth, async (req, res) => {
    const d = await database();
    const rows = await d.collection('gym_actions').find({ gymId: req.gym._id }).sort({ at: -1 }).limit(100).toArray();
    res.json({ success: true, actions: rows.map(a => ({ action: a.action, by: a.by, at: a.at, details: a.details, memberId: a.memberId ? String(a.memberId) : null })) });
  });

  // Read-only debug log for this gym (calibrating panel record fields).
  app.get('/api/gym/debug', gymAuth, (req, res) => {
    res.json({ success: true, log: debugLog.filter(l => l.gymId === String(req.gym._id)).slice(-100) });
  });

  // ==================== MANAGER: GYM ACCOUNTS ====================
  app.post('/api/manager/gyms/texts', async (req, res) => {
    if (!isAdmin(req.body)) return res.status(401).json({ success: false, error: 'unauthorized' });
    try { res.json({ success: true, texts: await gymTexts(), defaults: GYM_TEXT_DEFAULTS }); }
    catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });
  app.post('/api/manager/gyms/texts/save', async (req, res) => {
    try {
      if (!isAdmin(req.body)) return res.status(401).json({ success: false, error: 'unauthorized' });
      const value = {};
      const t = req.body.texts || {};
      Object.keys(GYM_TEXT_DEFAULTS).forEach(k => { if (typeof t[k] === 'string') value[k] = t[k].trim().slice(0, 500); });
      const d = await database();
      await d.collection('settings').updateOne({ key: 'gymTexts' }, { $set: { key: 'gymTexts', value, updatedAt: new Date() } }, { upsert: true });
      res.json({ success: true, texts: await gymTexts() });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  app.post('/api/manager/gyms/list', async (req, res) => {
    if (!isAdmin(req.body)) return res.status(401).json({ success: false, error: 'unauthorized' });
    const d = await database();
    const gyms = await d.collection('gyms').find({}).sort({ createdAt: -1 }).toArray();
    const counts = await d.collection('gym_members').aggregate([{ $group: { _id: '$gymId', n: { $sum: 1 } } }]).toArray();
    const cm = Object.fromEntries(counts.map(c => [String(c._id), c.n]));
    // Entry log size per gym: total + how many are older than the gym's keep time (deleted at the next nightly cleanup).
    const logs = {};
    for (const g of gyms) {
      const coll = d.collection('gym_entries');
      logs[String(g._id)] = { total: await coll.countDocuments({ gymId: g._id }), old: await coll.countDocuments({ gymId: g._id, time: { $lt: logCutoff(g) } }) };
    }
    // doors that appear in more than one gym (shown as a warning in the list)
    const macGyms = {};
    gyms.forEach(g => (g.panels || []).forEach(p => { (macGyms[p.mac] = macGyms[p.mac] || []).push(g.name); }));
    const sharedOf = (g) => (g.panels || []).filter(p => macGyms[p.mac].length > 1).map(p => ({ mac: p.mac, gyms: macGyms[p.mac].filter(n => n !== g.name) }));
    const prune = await d.collection('settings').findOne({ key: 'gymLogPrune' });
    res.json({
      success: true, logDaysOptions: LOG_DAYS_OPTIONS.map(v => ({ days: v, label: logPeriodHe(v) })), logDaysDefault: LOG_DAYS_DEFAULT,
      lastPrune: (prune && prune.value) || null, pruneHours: [PRUNE_FROM_HOUR, PRUNE_TO_HOUR],
      gyms: gyms.map(g => ({ id: String(g._id), name: g.name, displayName: g.displayName || '', sharedDoors: sharedOf(g), address: g.address || '', loginPhone: g.loginPhone, plainPassword: g.plainPassword, panels: g.panels || [], disabled: !!g.disabled, members: cm[String(g._id)] || 0, createdAt: g.createdAt, lastLogin: g.lastLogin || null, logDays: logDaysOf(g), log: logs[String(g._id)] })),
    });
  });

  // One door (MAC) belongs to one gym: two gyms on the same door would write members and codes onto each other's panel.
  async function macInOtherGym(d, macs, exceptId) {
    if (!macs.length) return '';
    const q = { 'panels.mac': { $in: macs } };
    if (exceptId) q._id = { $ne: exceptId };
    const other = await d.collection('gyms').findOne(q);
    if (!other) return '';
    const mac = (other.panels || []).map(p => p.mac).find(m => macs.includes(m));
    return `הדלת ${mac} כבר משויכת לחדר הכושר ${other.name}. כל דלת יכולה להיות בחדר כושר אחד בלבד.`;
  }

  // 🗑️ Delete a gym account. First call with preview:true shows what goes with it. The delete removes every
  // record the gym put on its doors (members' faces / codes / cards, keypad codes, guest codes and faces), then
  // all its data. If a door can't be reached the delete stops and lists it, unless force:true (records stay on that door).
  async function gymFootprint(d, gym) {
    const gymId = gym._id;
    const members = await d.collection('gym_members').find({ gymId }).toArray();
    const guests = await d.collection('gym_guests').find({ gymId, status: { $ne: 'cancelled' } }).toArray();
    const ops = [];   // { mac, kind, id, label, guest? }
    for (const m of members) {
      const who = `${m.firstName || ''} ${m.lastName || ''}`.trim();
      for (const [mac, info] of Object.entries((m.face && m.face.panels) || {})) if (info && info.id != null) ops.push({ mac, kind: 'face', id: info.id, label: who });
      for (const kind of ['pin', 'card']) for (const [mac, info] of Object.entries((m.creds && m.creds[kind]) || {})) if (info && info.id != null) ops.push({ mac, kind, id: info.id, label: who });
    }
    for (const c of (gym.doorCodes || [])) for (const [mac, info] of Object.entries(c.panels || {})) if (info && info.id != null) ops.push({ mac, kind: 'pin', id: info.id, label: 'קוד ' + c.name });
    for (const g of guests) for (const [mac, info] of Object.entries(g.panels || {})) {
      if (g.method === 'face' && g.faceStatus === 'enrolled') ops.push({ mac, kind: 'guestFace', id: info && info.id, label: 'אורח ' + g.name, guest: g });
      else if (g.method !== 'face' && info && info.id != null) ops.push({ mac, kind: 'code', id: info.id, label: 'אורח ' + g.name });
    }
    const count = async (c) => d.collection(c).countDocuments({ gymId });
    const shared = [];
    for (const p of (gym.panels || [])) {
      const o = await d.collection('gyms').findOne({ _id: { $ne: gymId }, 'panels.mac': p.mac });
      if (o) shared.push({ mac: p.mac, gym: o.name });
    }
    return { members, ops, shared, counts: { members: members.length, plans: await count('gym_plans'), entries: await count('gym_entries'),
      guests: guests.length, doorCodes: (gym.doorCodes || []).length, panelRecords: ops.length } };
  }
  app.post('/api/manager/gyms/delete', async (req, res) => {
    try {
      if (!isAdmin(req.body)) return res.status(401).json({ success: false, error: 'unauthorized' });
      const id = oid(req.body.id); if (!id) return res.status(400).json({ success: false, error: 'bad_id' });
      const d = await database();
      const gym = await d.collection('gyms').findOne({ _id: id });
      if (!gym) return res.status(404).json({ success: false, error: 'חדר הכושר לא נמצא' });
      const fp = await gymFootprint(d, gym);
      if (req.body.preview) return res.json({ success: true, name: gym.name, counts: fp.counts, shared: fp.shared });

      // 1) remove this gym's records from the doors — one login per door
      const conns = {}, failed = [];
      for (const op of fp.ops) {
        try {
          if (!conns[op.mac]) conns[op.mac] = await panelConn(op.mac);
          const conn = conns[op.mac];
          if (op.kind === 'pin' || op.kind === 'card') await deleteCred(conn, op.kind, op.id);
          else if (op.kind === 'guestFace') await deleteGuestFace(conn, op.guest, { id: op.id });
          else await deleteFaceFromPanel(conn.host, conn.port, conn.token, op.id);
        } catch (e) { failed.push({ mac: op.mac, kind: op.kind, label: op.label, error: e.message }); }
      }
      if (failed.length && !req.body.force) {
        dbg(id, 'gym_delete_blocked', { failed });
        return res.status(409).json({ success: false, error: `${failed.length} רשומות לא הוסרו מהדלתות (${failed[0].error})`, failed });
      }
      // 2) private copies of frozen members' photos, then all the gym's data
      for (const m of fp.members) { await snapshotDrop(m.snapshot); if (m.photoPublicId) { try { await cloudinary.uploader.destroy(m.photoPublicId); } catch (e) {} } }
      for (const c of ['gym_members', 'gym_plans', 'gym_entries', 'gym_actions', 'gym_guests', 'gym_signup_links', 'gym_sessions', 'gym_sso']) {
        await d.collection(c).deleteMany({ gymId: id });
      }
      await d.collection('gyms').deleteOne({ _id: id });
      logActivity({ phoneNumber: req.body.username, action: 'gym_delete', mac: (gym.panels || [])[0]?.mac || null,
        details: { name: gym.name, loginPhone: gym.loginPhone, counts: fp.counts, leftOnDoors: failed.length }, success: true });
      dbg(id, 'gym_delete', { name: gym.name, counts: fp.counts, leftOnDoors: failed });
      res.json({ success: true, counts: fp.counts, leftOnDoors: failed });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  app.post('/api/manager/gyms/create', async (req, res) => {
    try {
      if (!isAdmin(req.body)) return res.status(401).json({ success: false, error: 'unauthorized' });
      const name = String(req.body.name || '').trim().slice(0, 80);
      const loginPhone = cleanPhone(req.body.loginPhone);
      if (!name) return res.status(400).json({ success: false, error: 'חסר שם חדר הכושר' });
      if (loginPhone.length < 9) return res.status(400).json({ success: false, error: 'מספר טלפון לא תקין' });
      const panels = (Array.isArray(req.body.panels) ? req.body.panels : [])
        .map(p => ({ mac: cleanMac(p.mac), label: String(p.label || '').trim().slice(0, 40) || 'כניסה ראשית', direction: p.direction === 'out' ? 'out' : 'in' }))
        .filter(p => /^[0-9A-F]{12}$/.test(p.mac));
      const d = await database();
      const exists = await d.collection('gyms').findOne({ loginPhone });
      if (exists) return res.status(409).json({ success: false, error: 'מספר הטלפון כבר קיים במערכת' });
      const macTaken = await macInOtherGym(d, panels.map(p => p.mac));
      if (macTaken) return res.status(409).json({ success: false, error: macTaken });
      const plain = genPassword();
      const r = await d.collection('gyms').insertOne({
        name, loginPhone, password: bcrypt.hashSync(plain, 10), plainPassword: plain,
        address: String(req.body.address || '').trim().slice(0, 120),
        panels, disabled: false, createdAt: new Date(), createdBy: req.body.username,
      });
      // Every new gym opens with 3 sample plans (normal plans: the gym manager can edit or delete them).
      try { await addSamplePlans(d, r.insertedId); } catch (e) { dbg(r.insertedId, 'sample_plans_failed', { error: e.message }); }
      logActivity({ phoneNumber: req.body.username, action: 'gym_create', mac: panels[0]?.mac || null, details: { name, loginPhone }, success: true });
      res.json({ success: true, id: String(r.insertedId), loginPhone, password: plain });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  app.post('/api/manager/gyms/update', async (req, res) => {
    try {
      if (!isAdmin(req.body)) return res.status(401).json({ success: false, error: 'unauthorized' });
      const id = oid(req.body.id); if (!id) return res.status(400).json({ success: false, error: 'bad_id' });
      const d = await database();
      const set = {};
      if (req.body.name !== undefined) {
        set.name = String(req.body.name).trim().slice(0, 80);
        if (!set.name) return res.status(400).json({ success: false, error: 'חסר שם חדר הכושר' });
        const same = await d.collection('gyms').findOne({ name: set.name, _id: { $ne: id } });
        if (same) return res.status(409).json({ success: false, error: 'כבר יש חדר כושר בשם הזה' });
      }
      if (req.body.displayName !== undefined) set.displayName = String(req.body.displayName).trim().slice(0, 60);
      if (req.body.disabled !== undefined) set.disabled = !!req.body.disabled;
      if (req.body.logDays !== undefined) {
        const n = Number(req.body.logDays);
        if (!LOG_DAYS_OPTIONS.includes(n)) return res.status(400).json({ success: false, error: 'משך שמירה לא תקין' });
        set.logDays = n;
      }
      if (Array.isArray(req.body.panels)) {
        const cur = await d.collection('gyms').findOne({ _id: id });
        const flag = Object.fromEntries(((cur && cur.panels) || []).map(p => [p.mac, p.nexhome]));
        set.panels = req.body.panels.map(p => ({ mac: cleanMac(p.mac), label: String(p.label || '').trim().slice(0, 40) || 'כניסה', direction: p.direction === 'out' ? 'out' : 'in' }))
          .filter(p => /^[0-9A-F]{12}$/.test(p.mac))
          .map(p => (flag[p.mac] ? { ...p, nexhome: flag[p.mac] } : p));
        // a door that is new to this gym may not belong to another gym (doors already here stay as they are)
        const had = new Set(((cur && cur.panels) || []).map(p => p.mac));
        const macTaken = await macInOtherGym(d, set.panels.map(p => p.mac).filter(m => !had.has(m)), id);
        if (macTaken) return res.status(409).json({ success: false, error: macTaken });
      }
      // ✏️ change the login phone (manager): must be valid + not used by another gym; logs everyone out
      let phoneChanged = false;
      if (req.body.loginPhone !== undefined) {
        const loginPhone = cleanPhone(req.body.loginPhone);
        if (loginPhone.length < 9) return res.status(400).json({ success: false, error: 'מספר טלפון לא תקין' });
        const other = await d.collection('gyms').findOne({ loginPhone, _id: { $ne: id } });
        if (other) return res.status(409).json({ success: false, error: 'הטלפון כבר משמש חדר כושר אחר: ' + (other.name || '') });
        const cur = await d.collection('gyms').findOne({ _id: id }, { projection: { loginPhone: 1 } });
        if (!cur || cur.loginPhone !== loginPhone) { set.loginPhone = loginPhone; phoneChanged = true; }
      }
      let password;
      if (req.body.resetPassword) { password = genPassword(); set.password = bcrypt.hashSync(password, 10); set.plainPassword = password; }
      const before = await d.collection('gyms').findOne({ _id: id });
      await d.collection('gyms').updateOne({ _id: id }, { $set: set });
      if (req.body.resetPassword || set.disabled || phoneChanged) await d.collection('gym_sessions').deleteMany({ gymId: id });
      // A door that just became an exit door doesn't have the members' faces yet.
      if (set.panels) {
        const wasOut = new Set(((before && before.panels) || []).filter(p => p.direction === 'out').map(p => p.mac));
        if (set.panels.some(p => p.direction === 'out' && !wasOut.has(p.mac))) {
          await d.collection('gym_members').updateMany({ gymId: id, frozen: { $ne: true }, 'face.panels': { $exists: true } }, { $set: { panelSync: 'pending' } });
        }
      }
      res.json({ success: true, password });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  // Open every door of a gym in NexHome once. A door that succeeded (or was already in a
  // project) is marked panels[].nexhome and is never sent again.
  app.post('/api/manager/gyms/nexhome', async (req, res) => {
    try {
      if (!isAdmin(req.body)) return res.status(401).json({ success: false, error: 'unauthorized' });
      const id = oid(req.body.id); if (!id) return res.status(400).json({ success: false, error: 'bad_id' });
      const d = await database();
      const gym = await d.collection('gyms').findOne({ _id: id });
      if (!gym) return res.status(404).json({ success: false, error: 'gym_not_found' });
      const address = String(req.body.address || gym.address || '').trim();
      if (address && !gym.address) await d.collection('gyms').updateOne({ _id: id }, { $set: { address } });
      const results = [];
      for (const p of (gym.panels || [])) {
        if (p.nexhome) { results.push({ mac: p.mac, skipped: true, project: p.nexhome.project }); continue; }
        const out = await openInNexhome({ name: gym.name, address, mac: p.mac });
        results.push({ mac: p.mac, ...out });
        if (out.ok) {
          const cur = await d.collection('gyms').findOne({ _id: id });
          const panels = (cur.panels || []).map(x => (x.mac === p.mac ? { ...x, nexhome: { project: out.project || gym.name, already: !!out.already, at: new Date() } } : x));
          await d.collection('gyms').updateOne({ _id: id }, { $set: { panels } });
        }
      }
      res.json({ success: results.every(r => r.ok || r.skipped), results });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  dbg(null, 'gym_module_loaded', null);
};

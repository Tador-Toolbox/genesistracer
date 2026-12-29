require('dotenv').config();
const express = require('express');
const axios = require('axios');
const cors = require('cors');
const crypto = require('crypto');
const zlib = require('zlib');
const rateLimit = require('express-rate-limit');
const db = require('./db');
const voipbell = require('./voipbell');

const app = express();
app.set('trust proxy', 1); // Render runs behind a proxy — needed for correct client IP + rate limiting
app.use(cors());
app.use(express.json());

// ==================== IP RESTRICTION (ISRAEL ONLY) ====================
const ISRAEL_IP_RANGES = [
  '2.176.0.0/12', '5.28.0.0/14', '31.154.0.0/15', '37.142.0.0/15',
  '46.116.0.0/14', '77.124.0.0/14', '79.176.0.0/13', '80.178.0.0/15',
  '82.80.0.0/12', '85.64.0.0/13', '85.250.0.0/15', '87.68.0.0/14',
  '89.138.0.0/15', '91.90.0.0/15', '94.188.0.0/14', '109.64.0.0/13',
  '176.12.0.0/14', '185.2.0.0/16', '185.94.0.0/16', '188.64.0.0/13',
  '212.25.0.0/16', '217.11.16.0/20'
];

function ipToInt(ip) {
  return ip.split('.').reduce((int, octet) => (int << 8) + parseInt(octet, 10), 0) >>> 0;
}

function isIsraeliIP(ip) {
  // Local/Private IPs are always allowed
  if (ip === '127.0.0.1' || ip === '::1' || ip.startsWith('192.168.') || ip.startsWith('10.') || ip.startsWith('172.')) {
    return true;
  }

  // IPv6 localhost
  if (ip === '::ffff:127.0.0.1') return true;

  // Extract IPv4 from IPv6 format
  if (ip.startsWith('::ffff:')) {
    ip = ip.substring(7);
  }

  const ipInt = ipToInt(ip);

  for (const range of ISRAEL_IP_RANGES) {
    const [subnet, bits] = range.split('/');
    const mask = ~(2 ** (32 - parseInt(bits)) - 1);
    const subnetInt = ipToInt(subnet);

    if ((ipInt & mask) === (subnetInt & mask)) {
      return true;
    }
  }

  return false;
}

// Manually-banned IPs (persistent, loaded from DB at startup). A banned IP is
// blocked from the whole site until a manager lifts it.
const bannedIpSet = new Set();
async function loadBannedIps() {
  try {
    const list = await db.listBannedIps();
    bannedIpSet.clear();
    list.forEach(b => bannedIpSet.add(b.ip));
    console.log(`🔒 Loaded ${bannedIpSet.size} manually-banned IP(s)`);
  } catch (e) { console.error('⚠️ loadBannedIps failed:', e.message); }
}

// Middleware: reject manually-banned IPs on every request (runs regardless of the Israel flag)
app.use((req, res, next) => {
  if (bannedIpSet.size) {
    const clientIP = req.headers['x-forwarded-for']?.split(',')[0] || req.ip;
    if (bannedIpSet.has(clientIP)) {
      return res.status(403).json({ success: false, error: 'Access denied. / גישה נדחתה.' });
    }
  }
  next();
});

// Middleware: Check IP before every request
app.use((req, res, next) => {
  // Enable/disable IP restriction via environment variable
  const ENABLE_IP_RESTRICTION = process.env.RESTRICT_TO_ISRAEL === 'true';

  if (!ENABLE_IP_RESTRICTION) return next();

  const clientIP = req.headers['x-forwarded-for']?.split(',')[0] || req.ip || req.connection.remoteAddress;

  if (!isIsraeliIP(clientIP)) {
    console.log(`❌ Blocked IP: ${clientIP}`);
    return res.status(403).json({ 
      success: false, 
      error: 'Access denied. This service is only available in Israel. / גישה נדחתה. שירות זה זמין רק בישראל.' 
    });
  }

  next();
});

app.use(express.static('public'));

const NEXHOME_BASE = 'https://nexsmart-us.nexhome.ai';
const APP_ID = 'INTERNATIONAL_COMMUNITY_MANAGER_WEB';

function md5(str) {
  return crypto.createHash('md5').update(str).digest('hex');
}

// -------------------- NexHome account pool (round-robin) --------------------
const NEXHOME_ACCOUNTS = [
  {
    username: process.env.NEXHOME_USERNAME_1 || 'ort_tadorcom',
    password: process.env.NEXHOME_PASSWORD_1 || '5uWRg8sR',
    token: null,
    employeeAccountId: null,
    customerId: null,
    engineeringId: null,
    expiresAt: 0,
  },
  {
    username: process.env.NEXHOME_USERNAME_2 || 'mobile_tadorcom',
    password: process.env.NEXHOME_PASSWORD_2 || 'Zv4QM88EC',
    token: null,
    employeeAccountId: null,
    customerId: null,
    engineeringId: null,
    expiresAt: 0,
  },
  {
    username: process.env.NEXHOME_USERNAME_3 || 'sales_tadorcom',
    password: process.env.NEXHOME_PASSWORD_3 || '',
    token: null,
    employeeAccountId: null,
    customerId: null,
    engineeringId: null,
    expiresAt: 0,
  },
];

let roundRobinIndex = 0;
let requestCounter = 0;

function logAccountStatus() {
  const now = Date.now();
  NEXHOME_ACCOUNTS.forEach((a, i) => {
    const valid = a.token && now < a.expiresAt;
    const expiresIn = valid ? Math.round((a.expiresAt - now) / 1000) + 's' : 'expired';
    console.log(`   📋 Account[${i}] ${a.username} — ${valid ? `✅ valid (expires in ${expiresIn})` : '❌ no valid token'}`);
  });
}

async function loginAccount(account) {
  const candidates = [md5(account.password), account.password];

  for (const pass of candidates) {
    try {
      const res = await axios.post(
        `${NEXHOME_BASE}/api/employees/account/login`,
        { loginName: account.username, password: pass },
        {
          headers: {
            'Content-Type': 'application/json',
            AppId: APP_ID,
            Referer: NEXHOME_BASE + '/login',
            Origin: NEXHOME_BASE,
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
            Accept: 'application/json, text/plain, */*',
          },
          timeout: 15000,
        }
      );

      const token = res.data?.result?.tokenInfo?.token;
      if (token) {
        account.token = token;
        account.employeeAccountId = res.data?.result?.employeeInfo?.accountId;
        account.customerId = res.data?.result?.employeeInfo?.customerId;
        account.engineeringId = res.data?.result?.employeeInfo?.engineeringId;
        account.expiresAt = Date.now() + 8 * 60 * 1000;
        console.log(`✅ NexHome login success: ${account.username} (token valid 8 min)`);
        return true;
      }
    } catch (err) {
      console.log(`❌ NexHome login failed for ${account.username}: ${err.message}`);
    }
  }
  return false;
}

async function getAuthToken(requestLabel = 'unknown') {
  const reqId = ++requestCounter;
  const accountIndex = roundRobinIndex % NEXHOME_ACCOUNTS.length;
  const account = NEXHOME_ACCOUNTS[accountIndex];
  roundRobinIndex++;

  if (account.token && Date.now() < account.expiresAt) {
    console.log(`🔄 [req#${reqId}] ${requestLabel} → account[${accountIndex}] ${account.username} (cached token)`);
    return account;
  }

  console.log(`🔑 [req#${reqId}] ${requestLabel} → account[${accountIndex}] ${account.username} token expired, re-logging in...`);
  const success = await loginAccount(account);
  if (success) {
    console.log(`✅ [req#${reqId}] ${requestLabel} → account[${accountIndex}] ${account.username} ready`);
    return account;
  }

  const fallbackIndex = NEXHOME_ACCOUNTS.findIndex(a => a !== account);
  const fallback = NEXHOME_ACCOUNTS[fallbackIndex];
  console.log(`⚠️ [req#${reqId}] ${requestLabel} → account[${accountIndex}] failed, trying fallback account[${fallbackIndex}] ${fallback.username}`);

  if (fallback.token && Date.now() < fallback.expiresAt) {
    console.log(`✅ [req#${reqId}] ${requestLabel} → fallback account[${fallbackIndex}] ${fallback.username} (cached token)`);
    return fallback;
  }

  const fallbackSuccess = await loginAccount(fallback);
  if (fallbackSuccess) {
    console.log(`✅ [req#${reqId}] ${requestLabel} → fallback account[${fallbackIndex}] ${fallback.username} ready`);
    return fallback;
  }

  throw new Error(`[req#${reqId}] All NexHome accounts failed for: ${requestLabel}`);
}

// Pre-login both accounts at startup for zero-delay on first request
async function initNexHomeAccounts() {
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('🔑 Initializing NexHome account pool...');
  for (const account of NEXHOME_ACCOUNTS) {
    await loginAccount(account);
  }
  console.log('📊 Account pool status after init:');
  logAccountStatus();
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
}

// ==================== ACTIVITY LOG ====================
async function logActivity({ phoneNumber, action, mac, details = {}, success = true }) {
  try {
    const db_module = require('./db');
    const database = await db_module.connectDB();
    const col = database.collection('activity_logs');
    await col.insertOne({
      phoneNumber,
      action,        // 'door_open' | 'reboot' | 'temp_code' | 'relay_toggle' | 'lookup'
      mac: mac || null,
      details,       // extra info: pin, days, mode, error etc.
      success,
      timestamp: new Date(),
    });
  } catch (err) {
    console.error('⚠️ Failed to log activity:', err.message);
  }
}

async function searchMac(auth, mac) {
  const headers = {
    Authorization: auth.token,
    AppId: APP_ID,
    Version: '1.0.0',
    ApiVersion: '1.0',
    Language: 'en',
    EmployeeAccountId: auth.employeeAccountId,
    'Customer-Id': auth.customerId,
    RequestId: crypto.randomUUID(),
    'User-Agent': 'Mozilla/5.0',
    Accept: 'application/json, text/plain, */*',
  };

  const endpoints = [
    `${NEXHOME_BASE}/api/employees/publics/devicelibraries?page=0&size=10&engineeringId=${auth.engineeringId}&mac=${mac}`,
    `${NEXHOME_BASE}/api/employees/device/mac/list`,
    `${NEXHOME_BASE}/api/device/mac/list`,
  ];

  for (const url of endpoints) {
    try {
      const params = url.includes('?') ? {} : { mac, pageNum: 1, pageSize: 10 };
      const res = await axios.get(url, { params, headers, timeout: 15000 });
      if (
        res.data?.code === '0' ||
        (res.data?.code !== 'SYS_1' && res.data?.code !== 'SYS_0050')
      ) {
        return res.data;
      }
    } catch (err) {
      // Try next endpoint
    }
  }
  return null;
}

async function getDeviceByMac(auth, mac, communityId) {
  const headers = {
    Authorization: auth.token,
    AppId: APP_ID,
    Version: '1.0',
    Apiversion: '1.0',
    Language: 'en',
    'Community-Id': communityId,
    'Customer-Id': auth.customerId,
    EmployeeAccountId: auth.employeeAccountId,
    RequestId: crypto.randomUUID(),
    'User-Agent': 'Mozilla/5.0',
    Accept: 'application/json',
  };

  const url = `${NEXHOME_BASE}/api/employees/publics/devices`;

  const res = await axios.get(url, {
    params: {
      type: '2,3,7,8,9',
      size: 10,
      page: 0,
      isReload: true,
      mac,
      isCloudEnabled: true,
    },
    headers,
    timeout: 15000,
  });

  return res.data;
}

async function getReverseLoginInfo(auth, deviceId, communityId) {
  const headers = {
    Authorization: auth.token,
    AppId: APP_ID,
    Version: '1.0',
    Apiversion: '1.0',
    Language: 'en',
    'Community-Id': communityId,
    'Customer-Id': auth.customerId,
    EmployeeAccountId: auth.employeeAccountId,
    RequestId: crypto.randomUUID(),
    'User-Agent': 'Mozilla/5.0',
    Accept: 'application/json',
    'Content-Type': 'application/json; charset=UTF-8',
  };

  const url = `${NEXHOME_BASE}/api/employees/publics/devices/${deviceId}:reverseLogin`;
  const res = await axios.post(url, { type: 'WEB' }, { headers, timeout: 15000 });
  return res.data;
}

// -------------------- API: Lookup --------------------
app.post('/api/lookup', async (req, res) => {
  const { mac } = req.body;
  if (!mac || !mac.trim()) {
    return res.status(400).json({ success: false, error: 'MAC address is required' });
  }

  const cleanMac = mac.replace(/[:\-\s]/g, '').toUpperCase();

  try {
    const auth = await getAuthToken('lookup');
    const macData = await searchMac(auth, cleanMac);

    const macList = macData?.result?.elements || macData?.result?.list || [];
    const macEntry = macList[0] || null;

    if (!macEntry) {
      return res.json({ success: false, error: 'No device found with this MAC in MAC library' });
    }

    const communityId = macEntry.usedCommunityId || macEntry.communityId;
    const deviceData = await getDeviceByMac(auth, cleanMac, communityId);

    const deviceList = deviceData?.result?.elements || deviceData?.result?.list || [];
    const deviceEntry = deviceList[0] || null;

    if (!deviceEntry) {
      return res.json({ success: false, error: 'No device found in device list' });
    }

    const deviceId = deviceEntry.id;
    const reverseLoginData = await getReverseLoginInfo(auth, deviceId, communityId);

    const ip = reverseLoginData?.result?.targetHost || null;
    const port = reverseLoginData?.result?.targetPort || null;

    const lookupResult = {
      success: true,
      mac: cleanMac,
      ip: ip || 'Not found',
      port: port || null,
      fullAddress: ip && port ? `${ip}:${port}` : ip || 'Not available',
      sn: macEntry.sn || deviceEntry.mac,
      project: macEntry.communityName || deviceEntry.communityName,
      deviceName: deviceEntry.name || macEntry.communityName,
      deviceType: deviceEntry.type || 'Door Phone',
      deviceModel: deviceEntry.model || 'T98',
      status: deviceEntry.onlineStatus || macEntry.status,
      building: deviceEntry.buildingName || null,
      apartment: deviceEntry.roomNumber || null,
    };
    await logActivity({
      phoneNumber: req.body.installerPhone || 'unknown',
      action: 'lookup',
      mac: cleanMac,
      details: { status: lookupResult.status, project: lookupResult.project, ip: lookupResult.fullAddress },
      success: true,
    });
    return res.json(lookupResult);
  } catch (err) {
    console.error('Lookup error:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Debug endpoint
app.get('/api/debug/:mac', async (req, res) => {
  try {
    const auth = await getAuthToken('debug');
    const cleanMac = req.params.mac.replace(/[:\-\s]/g, '').toUpperCase();
    const macData = await searchMac(auth, cleanMac);
    res.json({ success: true, macData });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== MANAGEMENT ENDPOINTS ====================

// Manager login
// Login brute-force protection: max 8 failed attempts per IP per 15 min.
// Successful logins are skipped so a legitimate user is never locked out.
// A blocked attempt is recorded in activity_logs as 'login_blocked'.
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
// Live list of IPs currently blocked by the limiter: ip -> unblockAt (ms epoch).
const blockedIps = new Map();
const loginLimiter = rateLimit({
  windowMs: LOGIN_WINDOW_MS,
  max: 8,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  handler: (req, res) => {
    const ip = req.headers['x-forwarded-for']?.split(',')[0] || req.ip;
    const who = req.body?.username || req.body?.phoneNumber || 'unknown';
    blockedIps.set(ip, Date.now() + LOGIN_WINDOW_MS);
    logActivity({ phoneNumber: who, action: 'login_blocked', mac: null, details: { ip }, success: false });
    res.status(429).json({ success: false, error: 'יותר מדי ניסיונות התחברות. נסה שוב בעוד 15 דקות. / Too many login attempts, try again in 15 minutes.' });
  },
});

app.post('/api/manager/login', loginLimiter, async (req, res) => {
  const { username, password } = req.body;
  const ip = req.headers['x-forwarded-for']?.split(',')[0] || req.ip;
  const result = await db.loginManager(username, password);
  if (result.success) {
    await logActivity({ phoneNumber: username, action: 'login', mac: null, details: { ip, role: 'manager' }, success: true });
  } else {
    await logActivity({ phoneNumber: username || 'unknown', action: 'login_failed', mac: null, details: { ip, role: 'manager' }, success: false });
  }
  res.status(result.success ? 200 : 401).json(result); // 401 so the rate limiter counts failed attempts
});

// Create installer account
app.post('/api/manager/installers', async (req, res) => {
  try {
    const { phoneNumber, macAddresses, panelType, accountType, ownerInstaller } = req.body;
    if (!phoneNumber) {
      return res.status(400).json({ success: false, error: 'Phone number required' });
    }
    const password = await db.createInstaller(phoneNumber, macAddresses || [], panelType || "genesis7");
    if (accountType && accountType !== 'installer') {
      await db.updateAccountType(phoneNumber, accountType);
    }
    let owner = null;
    if (accountType === 'committee' && ownerInstaller) {
      try { owner = await db.setCommitteeOwner(phoneNumber, ownerInstaller); } catch (e) { owner = { error: e.message }; }
    }
    res.json({ success: true, phoneNumber, password, owner });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Get all installers
app.get('/api/manager/installers', async (req, res) => {
  const installers = await db.getInstallers();
  res.json({ success: true, installers });
});

// Get installer details
app.get('/api/manager/installers/:phoneNumber', async (req, res) => {
  const installer = await db.getInstallerDetails(req.params.phoneNumber);
  if (!installer) {
    return res.status(404).json({ success: false, error: 'Installer not found' });
  }
  res.json({ success: true, installer });
});

// Assign MAC to installer
app.post('/api/manager/installers/:phoneNumber/macs', async (req, res) => {
  try {
    // NOTE: no '' defaults here on purpose — a missing field must stay `undefined`
    // so db.assignMacToInstaller keeps the value already stored (merge, not replace).
    const {
      macAddress,
      address,
      city,
      notes,
      purchaseDate,
      startDate,
      technicianName,
      technicianPhone,
      supplierName,
      committeeName,
      committeePhone,
      description,
      annualFee,
      licensesPurchased,
      licensePaid,
      panelType,
      voipbellAccount,
    } = req.body;

    const cleanMac = (macAddress || '').replace(/[:\s-]/g, '').toUpperCase();
    if (!cleanMac) return res.status(400).json({ success: false, error: 'macAddress required' });

    await db.assignMacToInstaller(
      req.params.phoneNumber,
      cleanMac,
      address,
      city,
      notes,
      purchaseDate,
      startDate,
      technicianName,
      technicianPhone,
      supplierName,
      committeeName,
      committeePhone,
      description,
      annualFee,
      licensesPurchased,
      licensePaid,
      panelType,
      voipbellAccount
    );

    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Remove MAC
app.delete('/api/manager/installers/:phoneNumber/macs/:macAddress', async (req, res) => {
  try {
    const cleanMac = (req.params.macAddress || '').replace(/[:\s-]/g, '').toUpperCase();
    await db.removeMacFromInstaller(req.params.phoneNumber, cleanMac);
    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Delete installer
app.delete('/api/manager/installers/:phoneNumber', async (req, res) => {
  await db.deleteInstaller(req.params.phoneNumber);
  res.json({ success: true });
});


app.post('/api/manager/installers/:phoneNumber/panel-type', async (req, res) => {
  try {
    const { phoneNumber } = req.params;
    const { panelType } = req.body;
    if (!['genesis7', 'genesis5'].includes(panelType)) return res.status(400).json({ success: false, error: 'Invalid panel type' });
    await require('./db').updateInstallerPanelType(phoneNumber, panelType);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});
// Reset installer password
app.post('/api/manager/installers/:phoneNumber/reset-password', async (req, res) => {
  try {
    const newPassword = await db.resetPassword(req.params.phoneNumber);
    res.json({ success: true, password: newPassword });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Get login logs
app.get('/api/manager/logs', async (req, res) => {
  const logs = await db.getLoginLogs();
  res.json({ success: true, logs });
});

// ==================== DATABASE BACKUP ENDPOINT ====================
app.get('/api/manager/backup', async (req, res) => {
  try {
    const backup = await db.getFullDatabaseBackup();

    const filename = `genesistracer-backup-${new Date().toISOString().split('T')[0]}.json`;

    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.json(backup);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== AUTOMATIC DAILY DB BACKUP ====================
// Dumps ALL collections -> gzip -> private (authenticated) Cloudinary raw file.
// Keeps a rolling 30 days; older backups are deleted automatically.
const BACKUP_KEEP_DAYS = 30;
async function runDailyBackup() {
  try {
    const backup = await db.getFullBackup();
    const gz = zlib.gzipSync(Buffer.from(JSON.stringify(backup), 'utf8'));
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const publicIdBase = `genesistracer-backup-${stamp}`;
    const result = await new Promise((resolve, reject) => {
      cloudinary.uploader.upload_stream(
        { folder: 'tador/db-backups', resource_type: 'raw', type: 'authenticated', public_id: publicIdBase, use_filename: false },
        (error, result) => error ? reject(error) : resolve(result)
      ).end(gz);
    });
    await db.addBackupRecord({ publicId: result.public_id, bytes: result.bytes, filename: publicIdBase + '.json.gz', createdAt: new Date() });
    console.log(`💾 Daily backup uploaded: ${result.public_id} (${result.bytes} bytes)`);
    // Prune older than BACKUP_KEEP_DAYS
    const cutoff = new Date(Date.now() - BACKUP_KEEP_DAYS * 24 * 60 * 60 * 1000);
    const old = await db.removeBackupRecordsOlderThan(cutoff);
    for (const o of old) {
      try { await cloudinary.uploader.destroy(o.publicId, { resource_type: 'raw', type: 'authenticated' }); } catch (e) {}
    }
    if (old.length) console.log(`🧹 Pruned ${old.length} backup(s) older than ${BACKUP_KEEP_DAYS} days`);
    return { success: true, publicId: result.public_id, bytes: result.bytes };
  } catch (err) {
    console.error('⚠️ Daily backup failed:', err.message);
    return { success: false, error: err.message };
  }
}

// List backups (metadata only)
app.get('/api/manager/backups', async (req, res) => {
  try {
    const list = await db.listBackupRecords();
    res.json({ success: true, backups: list.map(b => ({ publicId: b.publicId, filename: b.filename, bytes: b.bytes, createdAt: b.createdAt })) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Run a backup now (manager-auth)
app.post('/api/manager/backups/run', async (req, res) => {
  const { username, password } = req.body || {};
  if (username !== (process.env.ADMIN_USER || 'admin') || password !== process.env.ADMIN_PASS) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }
  const r = await runDailyBackup();
  res.json(r);
});

// Get a short-lived signed download URL for a backup (manager-auth)
app.post('/api/manager/backups/download', async (req, res) => {
  const { publicId, username, password } = req.body || {};
  if (username !== (process.env.ADMIN_USER || 'admin') || password !== process.env.ADMIN_PASS) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }
  if (!publicId) return res.status(400).json({ success: false, error: 'publicId required' });
  try {
    const url = cloudinary.utils.private_download_url(publicId, null, {
      resource_type: 'raw', type: 'authenticated', expires_at: Math.floor(Date.now() / 1000) + 300,
    });
    res.json({ success: true, url });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== EXCEL EXPORT ====================
app.get('/api/manager/export-excel', async (req, res) => {
  try {
    const installers = await db.getAllInstallersWithMacs();
    // Build CSV with BOM for Excel Hebrew support
    const bom = '﻿';
    const headers = ['מספר טלפון','סיסמה','דגם','כתובת MAC','עיר','כתובת','שם טכנאי','טלפון טכנאי','שם ועד','טלפון ועד','שם ספק','תאריך רכישה','תאריך תחילת עבודה','דמי רישיון','כמה רשיונות','שולם','הערות מנהל','תאריך יצירה'];
    const rows = [];
    for (const inst of installers) {
      if (!inst.macAddresses || inst.macAddresses.length === 0) {
        rows.push([inst.phoneNumber, inst.plainPassword || '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', inst.managerNote || '', inst.createdAt ? new Date(inst.createdAt).toLocaleDateString('he-IL') : '']);
      } else {
        for (const mac of inst.macAddresses) {
          rows.push([
            inst.phoneNumber, inst.plainPassword || '',
            (mac.panelType||'genesis7')==='genesis5'?'Genesis 5':'Genesis 7',
            mac.mac||'', mac.city||'', mac.address||'',
            mac.technicianName||'', mac.technicianPhone||'',
            mac.committeeName||'', mac.committeePhone||'',
            mac.supplierName||'', mac.purchaseDate||'', mac.startDate||'',
            mac.annualFee||'', mac.licensesPurchased||'',
            mac.licensePaid?'כן':'לא',
            inst.managerNote||'',
            inst.createdAt ? new Date(inst.createdAt).toLocaleDateString('he-IL') : ''
          ]);
        }
      }
    }
    const escape = v => '"' + String(v||'').replace(/"/g,'""') + '"';
    const csv = bom + [headers, ...rows].map(r => r.map(escape).join(',')).join('\r\n');

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="genesistracer-export-${new Date().toISOString().slice(0,10)}.csv"`);
    res.send(csv);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== CHAT ====================
// IMPORTANT: specific routes before :phoneNumber wildcard
app.get('/api/chat/unread/all', async (req, res) => {
  try {
    const counts = await db.getAllUnreadCounts();
    const updateCount = await db.getUnreadResidentUpdateCount();
    const serviceCount = await db.getUnreadServiceRequestCount();
    res.json({ success: true, counts, updateCount, serviceCount });
  } catch(e) { res.status(500).json({ success: false, error: e.message }); }
});

app.get('/api/chat/:phoneNumber', async (req, res) => {
  try {
    const messages = await db.getChatMessages(req.params.phoneNumber);
    console.log(`💬 Chat GET: phone=${req.params.phoneNumber} count=${messages.length}`);
    res.json({ success: true, messages });
  } catch(e) {
    console.error(`❌ Chat GET error:`, e.message);
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post('/api/chat/:phoneNumber/read', async (req, res) => {
  try {
    const { from } = req.body;
    await db.markMessagesRead(req.params.phoneNumber, from);
    res.json({ success: true });
  } catch(e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/chat/:phoneNumber', async (req, res) => {
  try {
    const { from, text, type, linkUrl } = req.body;
    console.log(`💬 Chat POST: phone=${req.params.phoneNumber} from=${from} text=${text}`);
    if (!text || !from) return res.status(400).json({ success: false, error: 'missing fields' });
    if (linkUrl && !/^https?:\/\/\S+$/i.test(linkUrl)) return res.status(400).json({ success: false, error: 'invalid link' });
    const msg = await db.sendChatMessage(req.params.phoneNumber, from, text, type, undefined, linkUrl);
    console.log(`✅ Chat message saved`);
    res.json({ success: true, message: msg });
  } catch(e) {
    console.error(`❌ Chat POST error:`, e.message);
    res.status(500).json({ success: false, error: e.message });
  }
});

// Delete a single chat message (manager)
app.delete('/api/chat/message/:id', async (req, res) => {
  try {
    const ok = await db.deleteChatMessage(req.params.id);
    if (!ok) return res.status(404).json({ success: false, error: 'not found' });
    res.json({ success: true });
  } catch(e) { res.status(500).json({ success: false, error: e.message }); }
});

// ==================== MANAGER NOTES ====================
app.post('/api/manager/installers/:phoneNumber/note', async (req, res) => {
  try {
    const { note } = req.body;
    await db.setManagerNote(req.params.phoneNumber, note || '');
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/installer/note', async (req, res) => {
  try {
    const { phoneNumber } = req.query;
    const note = await db.getManagerNote(phoneNumber);
    res.json({ success: true, note });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Installer saves description (role-aware: installer vs committee get separate fields)
app.post('/api/installer/description', async (req, res) => {
  try {
    const { phoneNumber, mac, description, accountType } = req.body;
    const cleanMac = (mac || '').replace(/[:\s-]/g, '').toUpperCase();

    // Committee-type accounts write descriptionCommittee; everyone else writes descriptionInstaller.
    // The legacy 'description' field is kept in sync with the installer one for backward compatibility.
    const field = (accountType === 'committee') ? 'descriptionCommittee' : 'descriptionInstaller';
    await db.updateMacField(phoneNumber, cleanMac, field, description || '');
    if (field === 'descriptionInstaller') {
      await db.updateMacField(phoneNumber, cleanMac, 'description', description || '');
    }

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


// ==================== RESIDENTER: installer resident/contact list per panel ====================
function prCleanMac(m) { return String(m || '').replace(/[:\s-]/g, '').toUpperCase(); }
function prSanitizeResidents(arr) {
  const out = [];
  let sip = 1001;                          // SIP auto-assigned sequentially from 1001 (server is authoritative)
  (Array.isArray(arr) ? arr : []).forEach(r => {
    if (!r) return;
    const firstName = String(r.firstName || '').trim().slice(0, 60);
    const lastName  = String(r.lastName  || '').trim().slice(0, 60);
    const apartment = String(r.apartment || '').trim().slice(0, 20);
    const phone     = String(r.phone     || '').trim().slice(0, 30);
    if (!firstName && !lastName && !apartment && !phone) return; // skip blank rows
    const rec = { firstName, lastName, apartment, phone, sip: sip++ };
    if (r.wantsTag === true || r.wantsTag === 'true') rec.wantsTag = true;   // resident wants a proximity tag (תג קרבה)
    out.push(rec);
  });
  return out;
}
// Building address for the panel home screen, and per-apartment group names ({"01": "משפחת כהן"}).
function prSanitizeListExtras(body) {
  const out = {};
  if (body && typeof body.buildingAddress === 'string') out.buildingAddress = body.buildingAddress.trim().slice(0, 120);
  // Desired building entry code (permanent PIN on the panel) — digits only, up to 5 (panel limit).
  if (body && typeof body.entryCode === 'string') out.entryCode = body.entryCode.replace(/\D/g, '').slice(0, 5);
  if (body && body.groupNames && typeof body.groupNames === 'object') {
    const g = {};
    Object.entries(body.groupNames).slice(0, 300).forEach(([k, v]) => {
      const key = prPad2(String(k).trim().slice(0, 20)); const val = String(v == null ? '' : v).trim().slice(0, 40);
      if (key && val) g[key] = val;
    });
    out.groupNames = g;
  }
  return out;
}
async function prInstallerOwnsMac(phoneNumber, cleanMac) {
  try {
    const d = await db.getInstallerDetails(phoneNumber);
    return !!(d && Array.isArray(d.macAddresses) && d.macAddresses.some(m => prCleanMac(m.mac) === cleanMac));
  } catch (e) { return false; }
}

// Installer: load the saved resident list for a panel
app.get('/api/installer/residents', async (req, res) => {
  try {
    const cleanMac = prCleanMac(req.query.mac);
    if (!cleanMac) return res.status(400).json({ success: false, error: 'mac required' });
    const doc = await db.getPanelResidents(cleanMac);
    res.json({ success: true, residents: doc ? doc.residents : [], status: doc ? (doc.status || 'draft') : 'draft', groupNameBy: doc ? (doc.groupNameBy || 'apartment') : 'apartment',
      buildingAddress: (doc && doc.buildingAddress) || '', groupNames: (doc && doc.groupNames) || {}, entryCode: (doc && doc.entryCode) || '',
      signups: ((doc && doc.signups) || []).filter(x => x.status === 'pending') });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Installer: save (draft) or submit (pending approval) the resident list
app.post('/api/installer/residents/save', async (req, res) => {
  try {
    const phoneNumber = (req.body.phoneNumber || '').trim();
    const cleanMac = prCleanMac(req.body.mac);
    if (!phoneNumber || !cleanMac) return res.status(400).json({ success: false, error: 'phoneNumber and mac required' });
    if (!(await prInstallerOwnsMac(phoneNumber, cleanMac))) return res.status(403).json({ success: false, error: 'not your panel' });
    const residents = prSanitizeResidents(req.body.residents);
    const status = req.body.submit ? 'pending' : 'draft';
    const doc = await db.savePanelResidents(cleanMac, phoneNumber, residents, status, { groupNameBy: req.body.groupNameBy, savedBy: phoneNumber, ...prSanitizeListExtras(req.body) });
    try { await db.addResidentHistory(cleanMac, { event: req.body.submit ? 'submit' : 'save', by: phoneNumber, count: residents.length }); } catch (e) {}
    try { await logActivity({ phoneNumber, action: req.body.submit ? 'residents_submit' : 'residents_save', mac: cleanMac, details: { count: residents.length }, success: true }); } catch (e) {}
    res.json({ success: true, residents: doc.residents, status: doc.status });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Manager: list resident submissions (optionally filter by ?status=pending)
// New apartments that came in through עדכון דייר (an incoming resident in an apartment that isn't in the
// panel's resident list). Walks the swaps oldest → newest so only the first one that brings an apartment counts.
const aptKey = (a) => String(a == null ? '' : a).trim().replace(/^0+(?=\d)/, '');
function newApartmentsFromSwaps(listDoc, swaps) {
  const known = new Set(((listDoc && listDoc.residents) || []).map(r => aptKey(r && r.apartment)).filter(Boolean));
  const out = [];   // [{apartment, swapId, status, at, names}]
  const base = listBaselineTime(listDoc);
  const sorted = [...(swaps || [])].filter(sw => swapTime(sw) > base || sw.status === 'pending')
    .sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));
  for (const sw of sorted) {
    if (sw.leaveOnly || !(sw.entering || []).length || sw.status === 'rejected') continue;
    const k = aptKey(sw.apartment);
    if (!k || known.has(k)) continue;
    out.push({ apartment: k, swapId: String(sw._id), status: sw.status, at: sw.approvedAt || sw.createdAt,
      names: (sw.entering || []).map(e => ((e.firstName || '') + ' ' + (e.lastName || '')).trim()).filter(Boolean) });
    if (sw.status === 'approved') known.add(k);
  }
  return out;
}

app.get('/api/manager/resident-submissions', async (req, res) => {
  try {
    const list = await db.listPanelResidentSubmissions(req.query.status);
    // Approved new apartments from resident updates → shown in the list and counted in דירות (רישיונות).
    for (const doc of (list || [])) {
      try {
        const swaps = await db.listApprovedSwapsForMac(doc.mac);
        const na = newApartmentsFromSwaps(doc, swaps).filter(x => x.status === 'approved');
        if (na.length) {
          doc.newApartments = na;
          doc.baseApartmentsCount = doc.apartmentsCount;
          doc.apartmentsCount = (doc.apartmentsCount || 0) + na.length;
        }
      } catch (e) {}
    }
    res.json({ success: true, submissions: list });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Read ALL contacts from a panel, paging past the default page size.
async function getAllPanelContacts(host, port, token, pageSize = 50) {
  const all = [];
  let pageNum = 1, total = Infinity;
  const auth = { Authorization: 'Bearer ' + token };
  while (all.length < total) {
    const pg = await panelHttpGetWithHeaders(host, port,
      `/api/v1/intercoms/contacts?page_num=${pageNum}&page_size=${pageSize}`, auth);
    const list = (pg && pg.data && pg.data.list) || [];
    total = (pg && pg.data && typeof pg.data.total === 'number') ? pg.data.total : list.length;
    if (!list.length) break;
    all.push(...list);
    if (list.length < pageSize) break;
    pageNum++;
    if (pageNum > 40) break; // safety cap
  }
  return all;
}

// Installer: read the panel's CURRENT contacts (the "check existing list" button).
app.get('/api/installer/panel-contacts', async (req, res) => {
  try {
    const cleanMac = prCleanMac(req.query.mac);
    const phoneNumber = (req.query.phone || '').trim();
    if (!cleanMac) return res.status(400).json({ success: false, error: 'mac required' });
    if (phoneNumber && !(await prInstallerOwnsMac(phoneNumber, cleanMac))) return res.status(403).json({ success: false, error: 'not your panel' });
    const panelAddress = await resolvePanelAddress(cleanMac);
    if (!panelAddress) return res.status(502).json({ success: false, error: 'הפנל אינו מחובר או לא נמצא' });
    const [host, portStr] = panelAddress.split(':');
    const port = parseInt(portStr) || 80;
    const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
    const token = loginRes && loginRes.data && loginRes.data.token;
    if (!token) return res.status(502).json({ success: false, error: 'כניסה לפנל נכשלה' });
    const allContacts = await getAllPanelContacts(host, port, token);
    // Blocked residents (SIP 7777) are hidden from every picker / print unless ?all=1.
    const contacts = req.query.all === '1' ? allContacts : allContacts.filter(c => !isBlockSip(c.sip_number));
    let groupcalls = [];
    try {
      const g = await panelHttpGetWithHeaders(host, port, '/api/v1/intercoms/contacts/groupcall?page_num=1&page_size=100', { Authorization: 'Bearer ' + token });
      groupcalls = (g && g.data && g.data.list) || [];
    } catch (e) {}
    res.json({ success: true, contacts, groupcalls });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// חסימה זמנית: a blocked resident stays on the panel with this dummy SIP (dialing reaches no one).
// The panel accepts the same SIP on several contacts. Never counted as a real resident number.
const BLOCK_SIP = '7777';
const isBlockSip = s => String(s == null ? '' : s).trim() === BLOCK_SIP;

// Pad an apartment number to 2 digits for the panel call_number ("3" -> "03").
function prPad2(apt) { apt = String(apt == null ? '' : apt).trim(); return /^\d+$/.test(apt) ? apt.padStart(2, '0') : apt; }

// Create one contact on the panel via curl. Panel POSTs take NO Authorization
// through the NexHome tunnel — only Content-Type + Origin + Referer (same as relay).
function panelCreateContactCurl(host, port, contact) {
  return new Promise((resolve) => {
    const os = require('os'), fs = require('fs'), path = require('path');
    const tmp = path.join(os.tmpdir(), `contact_${Date.now()}_${Math.random().toString(36).slice(2)}.json`);
    try { fs.writeFileSync(tmp, JSON.stringify(contact)); } catch (e) { return resolve({ ok: false, error: 'tmp write' }); }
    const cmd = `curl -s --max-time 15 -X POST ` +
      `-H "Content-Type: application/json;charset=UTF-8" ` +
      `-H "Origin: http://${host}:${port}" -H "Referer: http://${host}:${port}/" ` +
      `--data @${tmp} "http://${host}:${port}/api/v1/intercoms/contacts"`;
    exec(cmd, { maxBuffer: 1024 * 1024 }, (err, stdout) => {
      fs.unlink(tmp, () => {});
      if (err) return resolve({ ok: false, error: err.message });
      let j = null; try { j = JSON.parse(stdout); } catch (e) {}
      resolve({ ok: !!(j && j.status === 'OK'), raw: (stdout || '').slice(0, 160) });
    });
  });
}
// Generic panel JSON POST via curl (NexHome tunnel: NO Authorization, only Content-Type + Origin + Referer).
function panelPostJsonCurl(host, port, apiPath, body) {
  return new Promise((resolve) => {
    const os = require('os'), fs = require('fs'), path = require('path');
    const tmp = path.join(os.tmpdir(), `ppost_${Date.now()}_${Math.random().toString(36).slice(2)}.json`);
    try { fs.writeFileSync(tmp, JSON.stringify(body)); } catch (e) { return resolve({ ok: false, error: 'tmp write' }); }
    const cmd = `curl -s --max-time 15 -X POST ` +
      `-H "Content-Type: application/json;charset=UTF-8" ` +
      `-H "Origin: http://${host}:${port}" -H "Referer: http://${host}:${port}/" ` +
      `--data @${tmp} "http://${host}:${port}${apiPath}"`;
    exec(cmd, { maxBuffer: 1024 * 1024 }, (err, stdout) => {
      fs.unlink(tmp, () => {});
      if (err) return resolve({ ok: false, error: err.message });
      let j = null; try { j = JSON.parse(stdout); } catch (e) {}
      resolve({ ok: !!(j && j.status === 'OK'), json: j, raw: (stdout || '').slice(0, 300) });
    });
  });
}

// Rename an auto-created apartment group call via curl PATCH.
function panelPatchGroupcallCurl(host, port, id, name) {
  return new Promise((resolve) => {
    const os = require('os'), fs = require('fs'), path = require('path');
    const tmp = path.join(os.tmpdir(), `gc_${Date.now()}_${Math.random().toString(36).slice(2)}.json`);
    try { fs.writeFileSync(tmp, JSON.stringify({ name })); } catch (e) { return resolve({ ok: false }); }
    const cmd = `curl -s --max-time 15 -X PATCH ` +
      `-H "Content-Type: application/json;charset=UTF-8" ` +
      `-H "Origin: http://${host}:${port}" -H "Referer: http://${host}:${port}/" ` +
      `--data @${tmp} "http://${host}:${port}/api/v1/intercoms/contacts/groupcall/${id}"`;
    exec(cmd, { maxBuffer: 1024 * 1024 }, (err, stdout) => {
      fs.unlink(tmp, () => {});
      resolve({ ok: !err });
    });
  });
}

// Edit one existing contact via curl PATCH (change name + sip_number, keep apartment).
// HAR-confirmed: PATCH /api/v1/intercoms/contacts/{id}, no Authorization (tunnel headers only),
// body {name,sip_account_id,call_number,sip_number,contact_group_id,top,email}, returns {status:"OK"}.
function panelPatchContactCurl(host, port, id, contact) {
  return new Promise((resolve) => {
    const os = require('os'), fs = require('fs'), path = require('path');
    const tmp = path.join(os.tmpdir(), `cedit_${Date.now()}_${Math.random().toString(36).slice(2)}.json`);
    try { fs.writeFileSync(tmp, JSON.stringify(contact)); } catch (e) { return resolve({ ok: false, error: 'tmp write' }); }
    const cmd = `curl -s --max-time 15 -X PATCH ` +
      `-H "Content-Type: application/json;charset=UTF-8" ` +
      `-H "Origin: http://${host}:${port}" -H "Referer: http://${host}:${port}/" ` +
      `--data @${tmp} "http://${host}:${port}/api/v1/intercoms/contacts/${id}"`;
    exec(cmd, { maxBuffer: 1024 * 1024 }, (err, stdout) => {
      fs.unlink(tmp, () => {});
      if (err) return resolve({ ok: false, error: err.message });
      let j = null; try { j = JSON.parse(stdout); } catch (e) {}
      resolve({ ok: !!(j && j.status === 'OK'), raw: (stdout || '').slice(0, 160) });
    });
  });
}
// Delete contacts via curl POST batchdelete. HAR-confirmed: POST /api/v1/intercoms/contacts/batchdelete,
// no Authorization, body {list:[id,...]}, returns {status:"OK"}.
function panelBatchDeleteCurl(host, port, ids) {
  return new Promise((resolve) => {
    const os = require('os'), fs = require('fs'), path = require('path');
    const tmp = path.join(os.tmpdir(), `cdel_${Date.now()}_${Math.random().toString(36).slice(2)}.json`);
    try { fs.writeFileSync(tmp, JSON.stringify({ list: ids })); } catch (e) { return resolve({ ok: false, error: 'tmp write' }); }
    const cmd = `curl -s --max-time 15 -X POST ` +
      `-H "Content-Type: application/json;charset=UTF-8" ` +
      `-H "Origin: http://${host}:${port}" -H "Referer: http://${host}:${port}/" ` +
      `--data @${tmp} "http://${host}:${port}/api/v1/intercoms/contacts/batchdelete"`;
    exec(cmd, { maxBuffer: 1024 * 1024 }, (err, stdout) => {
      fs.unlink(tmp, () => {});
      if (err) return resolve({ ok: false, error: err.message });
      let j = null; try { j = JSON.parse(stdout); } catch (e) {}
      resolve({ ok: !!(j && j.status === 'OK'), raw: (stdout || '').slice(0, 160) });
    });
  });
}

// Apply a resident swap to the panel (one apartment). Edits departing contacts in place
// (name -> new resident, sip_number -> last+N), creates extra incoming, and deletes any
// surplus departing contacts (more leaving than entering). SIP base = highest sip on the panel.
async function applySwapToPanel(cleanMac, swap) {
  const rep = { edited: 0, created: 0, deleted: 0, failed: 0, error: null, assignments: [] };
  const panelAddress = await resolvePanelAddress(cleanMac);
  if (!panelAddress) { rep.error = 'הפנל אינו מחובר או לא נמצא'; return rep; }
  const [host, portStr] = panelAddress.split(':');
  const port = parseInt(portStr) || 80;

  let contacts = [];
  try {
    const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
    const token = loginRes && loginRes.data && loginRes.data.token;
    if (!token) { rep.error = 'כניסה לפנל נכשלה'; return rep; }
    contacts = await getAllPanelContacts(host, port, token);
  } catch (e) { rep.error = e.message; return rep; }

  const apt = prPad2(swap.apartment);
  const leaving = Array.isArray(swap.leaving) ? swap.leaving : [];
  const entering = Array.isArray(swap.entering) ? swap.entering : [];

  // SIP base = highest sip_number across the whole panel; incoming get base+1, base+2, ...
  // Also count SIPs held by currently-blocked residents (חסימה זמנית): they're off the panel
  // but their number stays reserved so a new contact never reuses it while they're blocked.
  let base = 1000;
  contacts.forEach(c => { if (isBlockSip(c.sip_number)) return; const n = parseInt(c.sip_number, 10); if (!isNaN(n) && n > base) base = n; });
  try {
    const blockedSips = await db.listActiveBlockedSips(cleanMac);
    blockedSips.forEach(s => { const n = parseInt(s, 10); if (!isNaN(n) && n > base) base = n; });
  } catch (e) {}

  // Resolve each departing contact's panel id (stored contactId first, else match by sip_number).
  const leavingIds = leaving.map(l => {
    if (l.contactId != null && l.contactId !== '') return l.contactId;
    const m = contacts.find(c => String(c.sip_number) === String(l.sip));
    return m ? m.id : null;
  });

  // ✏️ Rename: PATCH only the name of each contact (same SIP, apartment, group).
  if (swap.rename) {
    rep.renamed = [];
    for (const r of (swap.renames || [])) {
      const c = contacts.find(x => (r.contactId != null && String(x.id) === String(r.contactId))) || contacts.find(x => String(x.sip_number) === String(r.sip));
      if (!c) { rep.failed++; continue; }
      const contact = { name: r.newName, sip_account_id: c.sip_account_id || 2, call_number: String(c.call_number || ''), sip_number: String(c.sip_number || ''),
        contact_group_id: c.contact_group_id || 1, top: String(c.top == null ? 'false' : c.top), email: c.email || '' };
      const out = await panelPatchContactCurl(host, port, c.id, contact);
      if (out.ok) { rep.edited++; rep.renamed.push({ sip: String(c.sip_number || ''), oldName: c.name || r.oldName, newName: r.newName }); }
      else rep.failed++;
    }
    if (!rep.renamed.length) rep.error = 'שינוי השם בפנל נכשל';
    return rep;
  }

  // 🔁 Move within the building: delete the target apartment's residents (if asked), then PATCH only the
  // apartment (call_number) of the moving contacts — SIP numbers stay, so apps keep working; faces untouched.
  if (swap.move) {
    const to = prPad2(swap.toApartment);
    const moving = Array.isArray(swap.moving) ? swap.moving : [];
    const findId = m => (m.contactId != null && m.contactId !== '' && contacts.some(c => String(c.id) === String(m.contactId)))
      ? m.contactId : ((contacts.find(c => String(c.sip_number) === String(m.sip)) || {}).id);
    const moveIds = moving.map(findId);
    if (moveIds.some(x => x == null)) { rep.error = 'חלק מהדיירים שעוברים לא נמצאו בפנל'; return rep; }
    const moveSet = new Set(moveIds.map(String));
    const inTarget = contacts.filter(c => prPad2(c.call_number) === to && !moveSet.has(String(c.id)));
    const delSet = new Set(leavingIds.filter(x => x != null).map(String));
    const stay = inTarget.filter(c => !delSet.has(String(c.id)));
    if (stay.length) { rep.error = 'בדירה ' + swap.toApartment + ' יש דיירים שלא סומנו למחיקה (' + stay.map(c => c.name).join(', ') + ')'; return rep; }
    // 1) delete the existing residents of the target apartment (SIPs reserved 6 months, like a departure)
    const toDel = inTarget.filter(c => delSet.has(String(c.id)));
    if (toDel.length) {
      const out = await panelBatchDeleteCurl(host, port, toDel.map(c => c.id));
      if (!out.ok) { rep.error = 'מחיקת הדיירים הקיימים בדירה ' + swap.toApartment + ' נכשלה'; return rep; }
      rep.deleted = toDel.length; rep.departed = [];
      for (const c of toDel) {
        try {
          await db.saveResidentDeparture({ mac: cleanMac, phoneNumber: swap.phoneNumber, panelLabel: swap.panelLabel,
            name: c.name || '', sip: c.sip_number, apartment: c.call_number, contact: c, swapId: String(swap._id || ''), by: swap.phoneNumber });
          rep.departed.push({ name: c.name || '', sip: String(c.sip_number || '') });
        } catch (e) {}
      }
    }
    // 2) move: same contact, new call_number
    const from = prPad2(swap.apartment);
    rep.moved = [];
    for (const id of moveIds) {
      const c = contacts.find(x => String(x.id) === String(id)) || {};
      const contact = { name: c.name || '', sip_account_id: c.sip_account_id || 2, call_number: to, sip_number: String(c.sip_number || ''),
        contact_group_id: c.contact_group_id || 1, top: String(c.top == null ? 'false' : c.top), email: c.email || '' };
      const out = await panelPatchContactCurl(host, port, id, contact);
      if (out.ok) { rep.edited++; rep.moved.push({ name: c.name || '', sip: String(c.sip_number || ''), from, to }); }
      else rep.failed++;
      rep.assignments.push({ name: c.name || '', apartment: to, sip: String(c.sip_number || ''), phone: '' });
    }
    rep.apartmentRemoved = contacts.filter(c => prPad2(c.call_number) === from).every(c => moveSet.has(String(c.id)));
    if (!rep.moved.length) rep.error = 'העברת הדיירים לדירה החדשה נכשלה';
    return rep;
  }

  // Leave-only ("עזיבה בלבד"): no one moves in. Never empty an apartment completely;
  // snapshot each departing contact (SIP reserved ~6 months) before deleting it.
  if (swap.leaveOnly) {
    // "אין דייר שנכנס" — the departing residents are deleted from the panel. Removing ALL of an
    // apartment's residents is allowed: the apartment then simply no longer exists on the panel.
    // Their SIPs are kept reserved for 6 months (resident_blocks 'left') so a new resident never
    // gets a number a departed resident's app still dials.
    const inApt = contacts.filter(c => prPad2(c.call_number) === apt);
    const leavingSet = new Set(leavingIds.filter(x => x != null).map(String));
    if (!leavingSet.size) { rep.error = 'הדיירים העוזבים לא נמצאו בפנל'; return rep; }
    rep.apartmentRemoved = inApt.every(c => leavingSet.has(String(c.id)));
    const toDel = contacts.filter(c => leavingSet.has(String(c.id)));
    const out = await panelBatchDeleteCurl(host, port, toDel.map(c => c.id));
    if (!out.ok) { rep.error = 'מחיקת הדיירים מהפנל נכשלה'; return rep; }
    rep.deleted = toDel.length;
    rep.departed = [];
    for (const c of toDel) {
      try {
        await db.saveResidentDeparture({ mac: cleanMac, phoneNumber: swap.phoneNumber, panelLabel: swap.panelLabel,
          name: c.name || '', sip: c.sip_number, apartment: c.call_number, contact: c, swapId: String(swap._id || ''), by: swap.phoneNumber });
        rep.departed.push({ name: c.name || '', sip: String(c.sip_number || '') });
      } catch (e) {}
    }
    return rep;
  }

  const n = entering.length;
  for (let i = 0; i < n; i++) {
    const e = entering[i] || {};
    const name = ((e.firstName || '') + ' ' + (e.lastName || '')).trim() || String(e.name || '').trim();
    const sip = String(base + i + 1);
    if (i < leavingIds.length && leavingIds[i] != null) {
      const contact = { name, sip_account_id: 2, call_number: apt, sip_number: sip, contact_group_id: 1, top: 'false', email: '' };
      const out = await panelPatchContactCurl(host, port, leavingIds[i], contact);
      if (out.ok) rep.edited++; else rep.failed++;
    } else {
      const contact = { name, sip_account_id: 2, call_number: apt, sip_number: sip, contact_group_id: 1, top: 'false', allow_unlock: 'true' };
      const out = await panelCreateContactCurl(host, port, contact);
      if (out.ok) rep.created++; else rep.failed++;
    }
    rep.assignments.push({ name, apartment: apt, sip, phone: String(e.phone || '').trim() });
  }

  // Surplus departing (more leaving than entering) -> delete them.
  if (leavingIds.length > n) {
    const delIds = leavingIds.slice(n).filter(x => x != null);
    if (delIds.length) {
      const out = await panelBatchDeleteCurl(host, port, delIds);
      if (out.ok) rep.deleted += delIds.length; else rep.failed += delIds.length;
    }
  }
  return rep;
}

// Push an approved resident list to the panel's Contacts.
// Dedupes by sip_number (so re-running won't duplicate), then names apartment groups.
// Decide what an upload does to the panel's contact list (pure — also used for the preview before approving).
// • Resident contacts = sip_account_id 2, not blocked (7777).
// • Apartment that is in the list → its resident contacts on the panel are deleted and the list's residents created,
//   except a contact that is EXACTLY the same (name + resident number + apartment) → left as is.
// • A list resident whose resident number is held by a contact that stays (another apartment / not a resident)
//   is NOT created (conflict) — numbers are what residents type in the app, so they never move silently.
function planResidentsPush(contacts, residents) {
  const isRes = c => String(c.sip_account_id) === '2' && !isBlockSip(c.sip_number);
  const keyOf = (name, sip, apt) => String(name || '').trim().replace(/\s+/g, ' ') + '|' + String(sip) + '|' + prPad2(apt);
  const listApts = new Set((residents || []).map(r => prPad2(r.apartment)).filter(Boolean));
  const listKeys = new Set((residents || []).map(r => keyOf(((r.firstName || '') + ' ' + (r.lastName || '')).trim(), r.sip, r.apartment)));
  const panelKeys = new Set();
  const replaceByApt = {}; const deleteIds = [];
  (contacts || []).forEach(c => {
    if (!isRes(c)) return;
    const apt = prPad2(c.call_number);
    if (!listApts.has(apt)) return;
    const k = keyOf(c.name, c.sip_number, c.call_number);
    if (listKeys.has(k) && !panelKeys.has(k)) { panelKeys.add(k); return; }   // identical → keep
    deleteIds.push(c.id);
    (replaceByApt[apt] = replaceByApt[apt] || []).push({ id: c.id, name: c.name || '', sip: String(c.sip_number) });
  });
  const del = new Set(deleteIds.map(String));
  const holders = {};
  (contacts || []).forEach(c => { if (!del.has(String(c.id)) && c.sip_number != null && String(c.sip_number) !== '') holders[String(c.sip_number)] = c; });
  const create = [], unchanged = [], conflicts = [];
  (residents || []).forEach(r => {
    const name = ((r.firstName || '') + ' ' + (r.lastName || '')).trim();
    const k = keyOf(name, r.sip, r.apartment);
    if (panelKeys.has(k)) { unchanged.push({ name, sip: String(r.sip), apartment: prPad2(r.apartment) }); return; }
    const h = holders[String(r.sip)];
    if (h) { conflicts.push({ name, sip: String(r.sip), apartment: prPad2(r.apartment), heldBy: h.name || '', heldApartment: prPad2(h.call_number) }); return; }
    create.push(r); holders[String(r.sip)] = { name, call_number: r.apartment };
  });
  const replace = Object.keys(replaceByApt).sort().map(apt => ({
    apartment: apt, old: replaceByApt[apt],
    new: (residents || []).filter(r => prPad2(r.apartment) === apt).map(r => ({ name: ((r.firstName || '') + ' ' + (r.lastName || '')).trim(), sip: String(r.sip) })),
  }));
  return { replace, deleteIds, create, unchanged, conflicts };
}

async function pushResidentsToPanel(cleanMac, residents, groupNameBy, opts) {
  opts = opts || {};
  const groupNames = opts.groupNames || {};
  const rep = { created: 0, skipped: 0, failed: 0, groupsNamed: 0, error: null };
  const panelAddress = await resolvePanelAddress(cleanMac);
  if (!panelAddress) { rep.error = 'הפנל אינו מחובר או לא נמצא'; return rep; }
  const [host, portStr] = panelAddress.split(':');
  const port = parseInt(portStr) || 80;

  // Read the panel's contacts. An apartment in the list REPLACES the residents already on the panel for that
  // apartment (old contacts deleted, new ones created). Other apartments, screens/IP rows and blocked (7777) stay.
  let contacts = null;
  try {
    const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
    const token = loginRes && loginRes.data && loginRes.data.token;
    if (token) contacts = await getAllPanelContacts(host, port, token);
  } catch (e) {}
  if (!contacts) { rep.error = 'לא הצלחתי לקרוא את אנשי הקשר מהפנל'; return rep; }
  const plan = planResidentsPush(contacts, residents);
  rep.plan = plan;
  if (opts.dryRun) return rep;
  rep.unchanged = plan.unchanged.length; rep.conflicts = plan.conflicts;
  rep.replaced = 0; rep.replacedList = [];
  let deleteOk = true;
  if (plan.deleteIds.length) {
    const del = await panelBatchDeleteCurl(host, port, plan.deleteIds);
    deleteOk = del.ok;
    if (del.ok) { rep.replaced = plan.deleteIds.length; rep.replacedList = plan.replace.map(x => ({ apartment: x.apartment, old: x.old.map(o => o.name + ' (' + o.sip + ')') })); }
    else rep.deleteError = del.raw || del.error || 'batchdelete failed';
  }
  const blockedApts = deleteOk ? new Set() : new Set(plan.replace.map(x => x.apartment));
  for (const r of plan.create) {
    const name = ((r.firstName || '') + ' ' + (r.lastName || '')).trim();
    const apt = prPad2(r.apartment);
    if (blockedApts.has(apt)) { rep.failed++; continue; }   // old contacts not removed → don't add a second set
    const contact = { name, sip_account_id: 2, call_number: apt, sip_number: String(r.sip), contact_group_id: 1, top: 'false', allow_unlock: 'true' };
    const out = await panelCreateContactCurl(host, port, contact);
    if (out.ok) rep.created++; else rep.failed++;
  }
  rep.skipped = plan.unchanged.length + plan.conflicts.length;

  // Name the apartment groups (apartments with 2+ residents -> auto group call)
  try {
    const byApt = {};
    (residents || []).forEach(r => { const cn = prPad2(r.apartment); if (cn) (byApt[cn] = byApt[cn] || []).push(r); });
    const multi = Object.keys(byApt).filter(cn => byApt[cn].length >= 2);
    if (multi.length) {
      const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
      const token = loginRes && loginRes.data && loginRes.data.token;
      if (token) {
        const g = await panelHttpGetWithHeaders(host, port, '/api/v1/intercoms/contacts/groupcall?page_num=1&page_size=100', { Authorization: 'Bearer ' + token });
        const gcs = (g && g.data && g.data.list) || [];
        for (const cn of multi) {
          const gc = gcs.find(x => String(x.call_number) === cn);
          if (!gc || !gc.id) continue;
          let gname = 'דירה ' + cn;                 // default: name by apartment
          if (groupNames[cn]) gname = groupNames[cn];   // a name the committee/installer chose for this apartment wins
          else if (groupNameBy === 'office') gname = 'משרד ' + cn;   // office: no family names
          else if (groupNameBy === 'family') {
            const surnames = [...new Set((byApt[cn] || []).map(r => String((r && r.lastName) || '').trim()).filter(Boolean))];
            if (surnames.length === 1) gname = 'משפחת ' + surnames[0];   // one shared surname -> "משפחת <שם>"; else keep "דירה NN"
          }
          const pr = await panelPatchGroupcallCurl(host, port, gc.id, gname);
          if (pr.ok) rep.groupsNamed++;
        }
      }
    }
  } catch (e) {}

  // Desired entry code → a permanent PIN code on the panel (same body as the installer's קודים קבועים).
  if (opts.entryCode) {
    try { rep.entryCode = await setPanelEntryCode(host, port, opts.entryCode); }
    catch (e) { rep.entryCode = { ok: false, error: e.message }; }
  }

  // Turn off automatic discovery of indoor screens on the network ("discover_on_cloud": "disable").
  try { rep.discover = await setPanelDiscoverOff(host, port); }
  catch (e) { rep.discover = { ok: false, error: e.message }; }

  // Building address → panel home screen text (HAR: display/homepage, info.type customText).
  if (opts.buildingAddress) {
    try { rep.address = await setPanelHomeText(host, port, opts.buildingAddress); }
    catch (e) { rep.address = { ok: false, error: e.message }; }
  }
  return rep;
}

// Create the building entry code as a permanent PIN ("קוד קבוע קוד כניסה לבניין", relay 1, always valid).
// Already on the panel → ok (nothing to do). Max 5 permanent codes per panel, as in the installer portal.
async function setPanelEntryCode(host, port, code) {
  code = String(code || '').replace(/\D/g, '');
  if (!/^\d{1,5}$/.test(code)) return { ok: false, error: 'קוד לא תקין' };
  const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
  const token = loginRes && loginRes.data && loginRes.data.token;
  const authHeaders = token ? { Authorization: 'Bearer ' + token } : {};
  const listRes = await panelHttpGetWithHeaders(host, port, '/api/v1/access?page_num=1&page_size=500', authHeaders);
  const existing = (listRes && listRes.data && listRes.data.list) || [];
  if (existing.some(i => String(i.content || i.password || '') === code)) return { ok: true, already: true };
  const perm = await listPanelPermCodes(host, port, authHeaders);
  if (perm.length >= 5) return { ok: false, error: 'בפנל כבר יש 5 קודים קבועים' };
  const body = {
    label: PERM_CODE_PREFIX + 'קוד כניסה לבניין', password: code,
    effective_date: Date.now(), expired_date: 7258175999000,
    valid_weekdays: [0, 1, 2, 3, 4, 5, 6], valid_count: -1,
    valid_periods: JSON.stringify([{ begin: '00:00:00', end: '23:59:59' }]), valid_door: '1',
  };
  const r = await panelHttpPostWithHeaders(host, port, '/api/v1/access', body, authHeaders);
  if (r && r.status === 'OK') return { ok: true };
  return { ok: false, error: String((r && r.error && (r.error.message || r.error)) || (r && r.status) || 'נכשל') };
}

// Panel setting: automatic discovery of screens on the network → off (HAR "192.168.1.57 discover on cloud off").
// GET /api/v1/configurations/connection (+ serverinfo for server_mode) with Bearer, then POST the same fields the
// panel's web page sends, with discover_on_cloud:'disable', through the tunnel without Authorization. Read back to verify.
async function setPanelDiscoverOff(host, port) {
  const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
  const token = loginRes && loginRes.data && loginRes.data.token;
  if (!token) return { ok: false, error: 'login failed' };
  const auth = { Authorization: 'Bearer ' + token };
  const cur = await panelHttpGetWithHeaders(host, port, '/api/v1/configurations/connection', auth);
  const c = cur && cur.data;
  if (!c) return { ok: false, error: 'read failed' };
  if (c.discover_on_cloud === 'disable') return { ok: true, already: true };
  let serverMode = 'cloud';
  try { const si = await panelHttpGetWithHeaders(host, port, '/api/v1/configurations/serverinfo', auth); if (si && si.data && si.data.server_mode) serverMode = si.data.server_mode; } catch (e) {}
  const body = {
    server_mode: serverMode, sys_name: c.sys_name || '', sys_addr: c.sys_addr || '', sys_callnum: c.sys_callnum || '',
    target_ip: c.target_ip || '255.255.255.255', be_discover_type: Array.isArray(c.be_discover_type) ? c.be_discover_type : [],
    discover_code_enable: c.discover_code_enable || 'disable', discover_on_cloud: 'disable',
  };
  const out = await panelPostJsonCurl(host, port, '/api/v1/configurations/connection', body);
  if (!out.ok) return { ok: false, error: String(out.raw || 'POST failed').slice(0, 160) };
  try {
    const chk = await panelHttpGetWithHeaders(host, port, '/api/v1/configurations/connection', auth);
    if (chk && chk.data && chk.data.discover_on_cloud !== 'disable') return { ok: false, error: 'panel did not keep the change' };
  } catch (e) {}
  return { ok: true };
}

// Write a custom text (the building address) on the panel's home screen.
// GET keeps the panel's language + reset timeout; POST goes through the tunnel without Authorization.
async function setPanelHomeText(host, port, text) {
  let language = 'en_US,he_IL', lang_reset_timeout = 15;
  try {
    const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
    const token = loginRes && loginRes.data && loginRes.data.token;
    if (token) {
      const cur = await panelHttpGetWithHeaders(host, port, '/api/v1/configurations/display/homepage', { Authorization: 'Bearer ' + token });
      const d = (cur && cur.data) || {};
      if (d.language) language = d.language;
      if (d.lang_reset_timeout != null) lang_reset_timeout = d.lang_reset_timeout;
    }
  } catch (e) {}
  const out = await panelPostJsonCurl(host, port, '/api/v1/configurations/display/homepage',
    { language, lang_reset_timeout, info: { type: 'customText', content: String(text) } });
  return { ok: out.ok, raw: out.ok ? undefined : out.raw };
}

// Manager: approve (pushes to the panel) / reject a submission
// Read-only preview of what "⬆ אשר והעלה לפנל" will do on the panel (which existing contacts get replaced, conflicts).
app.post('/api/manager/resident-submissions/preview', async (req, res) => {
  const { mac, username, password } = req.body || {};
  const adminUser = process.env.ADMIN_USER || 'admin';
  if (username !== adminUser || password !== process.env.ADMIN_PASS) return res.status(401).json({ success: false, error: 'Unauthorized' });
  const cleanMac = prCleanMac(mac);
  if (!cleanMac) return res.status(400).json({ success: false, error: 'mac required' });
  try {
    const doc = await db.getPanelResidents(cleanMac);
    const r = await pushResidentsToPanel(cleanMac, (doc && doc.residents) || [], doc && doc.groupNameBy, { dryRun: true });
    if (r.error) return res.json({ success: false, error: r.error });
    const p = r.plan;
    res.json({ success: true, replace: p.replace.map(x => ({ apartment: x.apartment, old: x.old.map(o => ({ name: o.name, sip: o.sip })), new: x.new })),
      create: p.create.length, unchanged: p.unchanged.length, conflicts: p.conflicts });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/manager/resident-submissions/status', async (req, res) => {
  const { mac, status, username, password } = req.body || {};
  const adminUser = process.env.ADMIN_USER || 'admin';
  if (username !== adminUser || password !== process.env.ADMIN_PASS) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }
  if (!mac || !['approved', 'rejected', 'pending', 'draft'].includes(status)) {
    return res.status(400).json({ success: false, error: 'mac and valid status required' });
  }
  try {
    const doc = await db.setPanelResidentsStatus(prCleanMac(mac), status, username);
    let push = null;
    if (status === 'approved') {
      try { push = await pushResidentsToPanel(prCleanMac(mac), (doc && doc.residents) || [], doc && doc.groupNameBy,
        { groupNames: (doc && doc.groupNames) || {}, buildingAddress: (doc && doc.buildingAddress) || '', entryCode: (doc && doc.entryCode) || '' }); }
      catch (e) { push = { error: e.message }; }
      try {
        await db.addResidentHistory(prCleanMac(mac), {
          event: (push && !push.error) ? 'uploaded' : 'upload_failed', by: username,
          created: push && push.created, skipped: push && push.skipped, failed: push && push.failed, error: push && push.error,
          replaced: push && push.replaced, replacedList: push && push.replacedList, conflicts: push && push.conflicts
        });
      } catch (e) {}
    }
    try { await logActivity({ phoneNumber: username, action: 'residents_' + status, mac: prCleanMac(mac), details: { count: ((doc && doc.residents) || []).length, push }, success: true }); } catch (e) {}
    res.json({ success: true, status: doc ? doc.status : status, push });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ── Resident swap ("עדכון דייר גרסא 2" beta) ──
// Installer submits a per-apartment swap: departing resident(s) out, incoming name(s) in.
app.post('/api/installer/resident-swap/save', async (req, res) => {
  try {
    const phoneNumber = (req.body.phoneNumber || '').trim();
    const cleanMac = prCleanMac(req.body.mac);
    if (!phoneNumber || !cleanMac) return res.status(400).json({ success: false, error: 'phoneNumber and mac required' });
    if (!(await prInstallerOwnsMac(phoneNumber, cleanMac))) return res.status(403).json({ success: false, error: 'not your panel' });
    const apartment = String(req.body.apartment || '').trim();
    if (!apartment) return res.status(400).json({ success: false, error: 'apartment required' });
    const leaving = (Array.isArray(req.body.leaving) ? req.body.leaving : []).map(l => ({
      name: String((l && l.name) || '').trim().slice(0, 80),
      sip: String((l && l.sip) != null ? l.sip : '').trim(),
      contactId: (l && l.contactId != null) ? l.contactId : null
    }));
    const entering = (Array.isArray(req.body.entering) ? req.body.entering : []).map(e => ({
      firstName: String((e && e.firstName) || '').trim().slice(0, 60),
      lastName: String((e && e.lastName) || '').trim().slice(0, 60),
      phone: String((e && e.phone) || '').trim().slice(0, 30),              // resident phone — stored + printed only, NOT written to the panel
      sip: String((e && e.sip) != null ? e.sip : '').trim().slice(0, 10)   // preview SIP computed at submit
    })).filter(e => e.firstName || e.lastName);
    const leaveOnly = !!req.body.leaveOnly;   // "אין דייר שנכנס" — residents leave, nobody moves in
    // ✏️ "שינוי שם": only the contact's display name changes on the panel (SIP, apartment, face unchanged).
    if (req.body.rename) {
      const renames = (Array.isArray(req.body.renames) ? req.body.renames : []).map(r => ({
        contactId: (r && r.contactId != null) ? r.contactId : null,
        sip: String((r && r.sip) != null ? r.sip : '').trim(),
        oldName: String((r && r.oldName) || '').trim().slice(0, 80),
        newName: String((r && r.newName) || '').trim().replace(/\s+/g, ' ').slice(0, 60),
      })).filter(r => r.newName && r.newName !== r.oldName);
      if (!renames.length) return res.status(400).json({ success: false, error: 'הזינו שם חדש' });
      const p = await db.listPendingSwapsFor(cleanMac, apartment);
      if (p.length) return res.status(409).json({ success: false, duplicate: true, error: 'יש כבר בקשה ממתינה לדירה ' + apartment + ' — המתן לאישור המנהל' });
      const rec = await db.saveResidentSwap({ mac: cleanMac, phoneNumber, panelLabel: req.body.panelLabel, apartment,
        leaving: [], entering: [], rename: true, renames, by: phoneNumber });
      try { await logActivity({ phoneNumber, action: 'resident_rename_submit', mac: cleanMac, details: { apartment, renames: renames.length }, success: true }); } catch (e) {}
      return res.json({ success: true, id: String(rec._id) });
    }
    // 🔁 "מעבר דירה בבניין": residents change apartment, keeping their SIP + face.
    if (req.body.move) {
      const toApartment = String(req.body.toApartment || '').trim().slice(0, 20);
      const moving = (Array.isArray(req.body.moving) ? req.body.moving : []).map(m => ({
        name: String((m && m.name) || '').trim().slice(0, 80),
        sip: String((m && m.sip) != null ? m.sip : '').trim(),
        contactId: (m && m.contactId != null) ? m.contactId : null
      }));
      const aptN = a => String(a || '').trim().replace(/^0+(?=\d)/, '');
      if (!moving.length) return res.status(400).json({ success: false, error: 'בחרו את הדיירים שעוברים' });
      if (!toApartment) return res.status(400).json({ success: false, error: 'הזינו לאיזו דירה עוברים' });
      if (aptN(toApartment) === aptN(apartment)) return res.status(400).json({ success: false, error: 'הדירה החדשה זהה לדירה הנוכחית' });
      const deleteExisting = !!req.body.deleteExisting;
      for (const a of [apartment, toApartment]) {
        const p = await db.listPendingSwapsFor(cleanMac, a);
        if (p.length) return res.status(409).json({ success: false, duplicate: true, error: 'יש כבר בקשה ממתינה לדירה ' + a + ' — המתן לאישור המנהל' });
      }
      const rec = await db.saveResidentSwap({ mac: cleanMac, phoneNumber, panelLabel: req.body.panelLabel, apartment,
        leaving: deleteExisting ? leaving : [], entering: [], move: true, toApartment, moving, deleteExisting, by: phoneNumber });
      try { await logActivity({ phoneNumber, action: 'resident_move_submit', mac: cleanMac, details: { from: apartment, to: toApartment, moving: moving.length, deleted: deleteExisting ? leaving.length : 0 }, success: true }); } catch (e) {}
      return res.json({ success: true, id: String(rec._id) });
    }
    if (leaveOnly) {
      if (!leaving.length) return res.status(400).json({ success: false, error: 'בחרו לפחות דייר אחד שעוזב' });
      entering.length = 0;
    } else if (!entering.length) return res.status(400).json({ success: false, error: 'אין דיירים נכנסים' });
    if (entering.length > 5) return res.status(400).json({ success: false, error: 'מקסימום 5 דיירים לדירה' });
    // Duplicate guard: one pending request per panel+apartment.
    const pendingSame = await db.listPendingSwapsFor(cleanMac, apartment);
    if (pendingSame.length) return res.status(409).json({ success: false, duplicate: true, error: 'יש כבר בקשה ממתינה לדירה הזו — המתן לאישור המנהל' });
    const rec = await db.saveResidentSwap({ mac: cleanMac, phoneNumber, panelLabel: req.body.panelLabel, apartment, leaving, entering, leaveOnly, by: phoneNumber });
    try { await logActivity({ phoneNumber, action: 'resident_swap_submit', mac: cleanMac, details: { apartment, leaving: leaving.length, entering: entering.length }, success: true }); } catch (e) {}
    res.json({ success: true, id: String(rec._id) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Manager: list resident swaps (optionally ?status=pending)
app.get('/api/manager/resident-swaps', async (req, res) => {
  try {
    const list = await db.listResidentSwaps(req.query.status);
    // Flag add-only requests that bring a NEW apartment (not in the panel's resident list).
    const newIds = new Set();
    const byMac = {};
    (list || []).forEach(s => { (byMac[s.mac] = byMac[s.mac] || []).push(s); });
    for (const mac of Object.keys(byMac)) {
      try {
        const doc = await db.getPanelResidents(mac);
        if (!doc || !(doc.residents || []).length) continue;
        const all = await db.listResidentSwapsForMac(mac);
        newApartmentsFromSwaps(doc, all).forEach(x => newIds.add(x.swapId));
      } catch (e) {}
    }
    res.json({ success: true, swaps: (list || []).map(s => ({ ...s, _id: String(s._id), newApartment: newIds.has(String(s._id)) })) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Manager: approve (→ apply to panel) or reject a resident swap
app.post('/api/manager/resident-swaps/status', async (req, res) => {
  const { id, status, username, password } = req.body || {};
  const adminUser = process.env.ADMIN_USER || 'admin';
  if (username !== adminUser || password !== process.env.ADMIN_PASS) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }
  if (!id || !['approved', 'rejected'].includes(status)) {
    return res.status(400).json({ success: false, error: 'id and valid status required' });
  }
  try {
    const swap = await db.getResidentSwap(id);
    if (!swap) return res.status(404).json({ success: false, error: 'swap not found' });
    // Never apply the same request twice.
    if (swap.status !== 'pending') return res.status(409).json({ success: false, error: 'הבקשה כבר טופלה (' + swap.status + ')' });
    // Resolve the building (committee) this panel belongs to, so the committee portal can show it.
    let buildingCode = '';
    try {
      const col = (await require('./db').connectDB()).collection('buildings');
      const b = await findBuildingByMac(col, swap.mac);
      if (b && b.buildingCode) buildingCode = b.buildingCode;
    } catch (e) {}
    let report = null;
    if (status === 'approved') {
      try { report = await applySwapToPanel(swap.mac, swap); }
      catch (e) { report = { error: e.message }; }
      // Nothing was applied → keep the request pending so it can be retried (don't mark approved).
      if (report && report.error) {
        try { await logActivity({ phoneNumber: username, action: 'resident_swap_apply_failed', mac: swap.mac, details: { apartment: swap.apartment, error: report.error }, success: false }); } catch (e) {}
        return res.json({ success: false, error: report.error + ' — הבקשה נשארה ממתינה', report });
      }
      // Dated history on the panel's resident doc: leaving, entering, intercom + date.
      try {
        await db.addResidentHistory(swap.mac, {
          event: swap.rename ? 'rename' : swap.move ? 'move' : (swap.leaveOnly ? 'leave' : ((report && !report.error && !report.failed) ? 'swap' : 'swap_partial')),
          toApartment: swap.move ? swap.toApartment : undefined, moved: swap.move ? (report && report.moved || []).map(m => m.name + ' (' + m.sip + ')') : undefined,
          by: username, apartment: swap.apartment, panelLabel: swap.panelLabel || '',
          leaving: (swap.leaving || []).map(l => (l.name || '') + (l.sip ? ' (' + l.sip + ')' : '')),
          entering: (report && report.assignments || []).map(a => a.name + ' (' + a.sip + ')'),
          edited: report && report.edited, created: report && report.created, deleted: report && report.deleted,
          failed: report && report.failed, error: report && report.error
        });
      } catch (e) {}
    }
    // Departing residents: delete their registration photo from Cloudinary (panel faces are NOT touched).
    let photos = null;
    if (status === 'approved' && (swap.leaving || []).length) {
      try { photos = await deleteDepartedResidentPhotos(buildingCode, swap.move ? swap.toApartment : swap.apartment, swap.leaving, swap.mac); }
      catch (e) { photos = [{ name: '', result: 'error', error: e.message }]; }
      if (report && typeof report === 'object') report.photos = photos;
      // …and delete their face from the panel(s) so the door no longer opens for them (HAR: POST /api/v1/access/batchdelete {list:[id]}).
      let faces = null;
      try {
        let macs = [swap.mac];
        try {
          const col = (await require('./db').connectDB()).collection('buildings');
          const b = await findBuildingByMac(col, swap.mac);
          if (b) macs = [...new Set([swap.mac, b.mac, ...((b.panels || []).map(p => p && p.mac))].filter(Boolean).map(m => String(m).replace(/[:\-\s]/g, '').toUpperCase()))];
        } catch (e) {}
        const skip = new Set((photos || []).filter(p => p.result === 'ambiguous').map(p => String(p.name || '').replace(/\s+/g, ' ').trim().toLowerCase()));
        const oldNamesBySip = {};
        try { (await db.listApprovedSwapsForMac(swap.mac)).filter(x => x.rename).forEach(x => (x.renames || []).forEach(r => { (oldNamesBySip[String(r.sip)] = oldNamesBySip[String(r.sip)] || []).push(r.oldName); })); } catch (e) {}
        const leavingForFaces = (swap.leaving || []).map(l => {
          const p = (photos || []).find(x => x.name === l.name && x.recordName && !x.family);
          return { ...l, altName: p ? p.recordName : '', oldNames: (oldNamesBySip[String(l.sip || '')] || []) };
        }).concat((photos || []).filter(x => x.family).map(x => ({ name: x.recordName })));
        faces = await deleteDepartedFacesFromPanels(macs, leavingForFaces, skip, buildingCode);
      } catch (e) { faces = [{ name: '', result: 'error', error: e.message }]; }
      if (report && typeof report === 'object') report.faces = faces;
    }
    // 🔁 Move: the movers' face-registration records (and family members they added) get the new apartment.
    if (status === 'approved' && swap.move && buildingCode && report && !report.error) {
      try { report.recordsMoved = await moveResidentRecords(buildingCode, swap); } catch (e) {}
    }
    const updated = await db.setResidentSwapStatus(id, status, username, report, buildingCode ? { buildingCode } : null);
    // Auto-clean: on approve, reject other pending requests that are an EXACT copy of this one.
    let duplicatesRejected = 0;
    if (status === 'approved') {
      try {
        const sig = db.swapSignature(swap);
        const others = await db.listPendingSwapsFor(swap.mac, swap.apartment);
        for (const o of others) {
          if (String(o._id) === String(swap._id) || db.swapSignature(o) !== sig) continue;
          await db.setResidentSwapStatus(o._id, 'rejected', username, null, { rejectReason: 'duplicate', duplicateOf: String(swap._id) });
          duplicatesRejected++;
        }
      } catch (e) {}
    }
    try { await logActivity({ phoneNumber: username, action: 'resident_swap_' + status, mac: swap.mac, details: { apartment: swap.apartment, report }, success: true }); } catch (e) {}
    res.json({ success: true, status: updated ? updated.status : status, report, duplicatesRejected });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Once a face is on the panel the photo isn't kept: delete it from Cloudinary and from the record.
// (Re-uploading later — second entrance / panel replacement — needs a new photo; Oren approved this 29.11.2026.)
async function purgeResidentPhotoAfterUpload(database, resident) {
  try {
    const url = String((resident && resident.photoUrl) || '');
    const m = url.match(/\/(genesistracer-residents\/[^./?]+)/);
    let cl = null;
    if (m) { try { cl = (await cloudinary.uploader.destroy(m[1], { resource_type: 'image' })).result; } catch (e) { cl = 'error: ' + e.message; } }
    if (m && cl !== 'ok' && cl !== 'not found') {
      PHOTO_DELETE_LOG.unshift({ at: new Date().toISOString(), kind: 'after_upload', residentId: String(resident._id), result: 'error', cloudinary: cl });
      return false;
    }
    await database.collection('residents').updateOne({ _id: resident._id }, { $unset: { photoUrl: '' }, $set: { photoDeletedAt: new Date(), photoDeletedReason: 'uploaded_to_panel' } });
    PHOTO_DELETE_LOG.unshift({ at: new Date().toISOString(), kind: 'after_upload', residentId: String(resident._id),
      name: ((resident.firstName || '') + ' ' + (resident.lastName || '')).trim(), result: 'deleted', publicId: m ? m[1] : null, cloudinary: cl });
    if (PHOTO_DELETE_LOG.length > 200) PHOTO_DELETE_LOG.length = 200;
    return true;
  } catch (e) { console.error('purgeResidentPhotoAfterUpload:', e.message); return false; }
}

// When a resident leaves (approved עדכון דייר): find their face-registration record in the building
// (same full name, same apartment if the record has one) and delete the photo from Cloudinary.
// Same name twice → nothing is deleted ('ambiguous'). Every result is kept in PHOTO_DELETE_LOG (debug route below).
const PHOTO_DELETE_LOG = [];
async function deleteDepartedResidentPhotos(buildingCode, apartment, leaving, mac) {
  const out = [];
  const log = (e) => { PHOTO_DELETE_LOG.unshift({ at: new Date().toISOString(), buildingCode, apartment, ...e }); PHOTO_DELETE_LOG.length = Math.min(PHOTO_DELETE_LOG.length, 200); };
  if (!buildingCode) { (leaving || []).forEach(l => { const e = { name: l.name || '', result: 'no_building' }; out.push(e); log(e); }); return out; }
  const norm = (x) => String(x || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const aptN = (x) => String(x || '').trim().replace(/^0+(?=\d)/, '');
  const col = (await require('./db').connectDB()).collection('residents');
  const all = await col.find({ buildingCode }).toArray();
  // SIP → phone from the resident list + approved updates (the departing resident is still in it at this point).
  let rows = [];
  try { if (mac) rows = await residentListRowsForMac(mac); } catch (e) {}
  for (const l of (leaving || [])) {
    const name = norm(l.name);
    const row = l.sip ? rows.find(r => r.sip && String(r.sip) === String(l.sip)) : null;
    const ph = row && regNormPhone(row.phone);
    let hits = (ph && ph.length >= 7) ? all.filter(r => regNormPhone(r.phone) === ph) : [];
    if (!hits.length) hits = all.filter(r => norm((r.firstName || '') + ' ' + (r.lastName || '')) === name
      && (!r.apartment || !apartment || aptN(r.apartment) === aptN(apartment)));
    let e;
    if (!hits.length) e = { name: l.name || '', result: 'not_found' };
    else if (hits.length > 1) e = { name: l.name || '', result: 'ambiguous', count: hits.length };
    else {
      const r = hits[0];
      const m = String(r.photoUrl || '').match(/\/(genesistracer-residents\/[^./?]+)/);
      if (!m) { e = { name: l.name || '', result: 'no_photo', residentId: String(r._id), recordName: ((r.firstName || '') + ' ' + (r.lastName || '')).trim() };
        await col.updateOne({ _id: r._id }, { $set: { leftAt: new Date() } }); }
      else {
        let destroy = null;
        try { destroy = await cloudinary.uploader.destroy(m[1], { resource_type: 'image' }); } catch (err) { destroy = { result: 'error', error: err.message }; }
        const ok = destroy && (destroy.result === 'ok' || destroy.result === 'not found');
        if (ok) await col.updateOne({ _id: r._id }, { $unset: { photoUrl: '' }, $set: { photoDeletedAt: new Date(), leftAt: new Date() } });
        e = { name: l.name || '', result: ok ? 'deleted' : 'error', publicId: m[1], cloudinary: destroy && destroy.result, error: destroy && destroy.error, residentId: String(r._id), recordName: ((r.firstName || '') + ' ' + (r.lastName || '')).trim() };
      }
    }
    out.push(e); log(e);
  }
  // Family members (children added by a parent, face only) leave when the parent who added them leaves
  // and that phone isn't still on the list for another row.
  try {
    const outSips = new Set((leaving || []).map(l => String(l.sip || '')).filter(Boolean));
    const goingPhones = new Set(rows.filter(r => outSips.has(String(r.sip))).map(r => regNormPhone(r.phone)).filter(p => p.length >= 7));
    const stayPhones = new Set(rows.filter(r => !outSips.has(String(r.sip))).map(r => regNormPhone(r.phone)));
    const kids = all.filter(r => r.familyMember && !r.leftAt && goingPhones.has(regNormPhone(r.parentPhone)) && !stayPhones.has(regNormPhone(r.parentPhone)));
    for (const k of kids) {
      const m = String(k.photoUrl || '').match(/\/(genesistracer-residents\/[^./?]+)/);
      if (m) { try { await cloudinary.uploader.destroy(m[1], { resource_type: 'image' }); } catch (x) {} }
      await col.updateOne({ _id: k._id }, { $unset: { photoUrl: '' }, $set: { leftAt: new Date(), photoDeletedAt: new Date() } });
      const nm = ((k.firstName || '') + ' ' + (k.lastName || '')).trim();
      const e = { name: nm, result: 'family_left', family: true, recordName: nm, parentPhone: k.parentPhone, residentId: String(k._id) };
      out.push(e); log(e);
    }
  } catch (x) { log({ name: '', result: 'family_error', error: x.message }); }
  return out;
}
// Delete departing residents' FACES from the panel(s): match face label == contact name (exactly one
// face with that name per panel; more than one → 'ambiguous', nothing deleted). Verified by re-reading the list.
async function deleteDepartedFacesFromPanels(macs, leaving, skipNames, buildingCode) {
  const out = [];
  const norm = (x) => String(x || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const log = (e) => { PHOTO_DELETE_LOG.unshift({ at: new Date().toISOString(), kind: 'face', buildingCode, ...e }); PHOTO_DELETE_LOG.length = Math.min(PHOTO_DELETE_LOG.length, 200); };
  for (const mac of macs) {
    let host, port, token, faces;
    try {
      const addr = await resolvePanelAddress(mac);
      if (!addr) { (leaving || []).forEach(l => { const e = { mac, name: l.name || '', result: 'panel_offline' }; out.push(e); log(e); }); continue; }
      [host, port] = [addr.split(':')[0], parseInt(addr.split(':')[1]) || 80];
      const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
      token = loginRes && loginRes.data && loginRes.data.token;
      if (!token) throw new Error('כניסה לפנל נכשלה');
      faces = await getAllPanelFaces(host, port, token);
    } catch (err) { (leaving || []).forEach(l => { const e = { mac, name: l.name || '', result: 'error', error: err.message }; out.push(e); log(e); }); continue; }
    for (const l of (leaving || [])) {
      const name = norm(l.name);
      let e;
      if (!name) continue;
      if (skipNames && skipNames.has(name)) e = { mac, name: l.name, result: 'ambiguous' };
      else {
        let hits = faces.filter(f => norm(f.label) === name);
        if (!hits.length && l.altName) hits = faces.filter(f => norm(f.label) === norm(l.altName));
        for (const on of (l.oldNames || [])) { if (hits.length) break; hits = faces.filter(f => norm(f.label) === norm(on)); }
        if (!hits.length) e = { mac, name: l.name, result: 'not_found' };
        else if (hits.length > 1) e = { mac, name: l.name, result: 'ambiguous', count: hits.length };
        else {
          const id = Number(hits[0].id);
          const out2 = await new Promise((resolve) => {
            const fs = require('fs'), os = require('os');
            const tmp = require('path').join(os.tmpdir(), `facedel_${Date.now()}_${id}.json`);
            fs.writeFileSync(tmp, JSON.stringify({ list: [Number.isFinite(id) ? id : hits[0].id] }));
            const cmd = `curl -s --max-time 15 -X POST -H "Authorization: Bearer ${token}" -H "Content-Type: application/json;charset=UTF-8" ` +
              `-H "Origin: http://${host}:${port}" -H "Referer: http://${host}:${port}/" --data @${tmp} "http://${host}:${port}/api/v1/access/batchdelete"`;
            exec(cmd, { maxBuffer: 1024 * 1024 }, (err, stdout) => { fs.unlink(tmp, () => {}); resolve(err ? { error: err.message } : { stdout }); });
          });
          let gone = false;
          try { gone = !(await getAllPanelFaces(host, port, token)).some(f => String(f.id) === String(hits[0].id)); } catch (x) {}
          e = { mac, name: l.name, result: gone ? 'deleted' : 'error', faceId: hits[0].id, panel: (out2.stdout || out2.error || '').slice(0, 200) };
        }
      }
      out.push(e); log(e);
    }
  }
  return out;
}

app.get('/api/manager/photo-delete-debug', (req, res) => res.json({ success: true, log: PHOTO_DELETE_LOG }));

// Manager: departed residents ("עזיבה בלבד") still inside their 6-month keep window.
app.get('/api/manager/departed', async (req, res) => {
  try {
    const rows = await db.listDepartedResidents();
    res.json({ success: true, keepDays: db.DEPARTED_KEEP_DAYS, departed: (rows || []).map(b => ({
      id: String(b._id), mac: b.mac, panelLabel: b.panelLabel || '', name: b.name || '', sip: b.sip || '',
      apartment: b.apartment || '', leftAt: b.blockedAt, expiresAt: b.expiresAt, phoneNumber: b.phoneNumber || ''
    })) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Manager: a departed resident came back → restore to the panel with the SAME SIP (if still free).
app.post('/api/manager/departed/restore', async (req, res) => {
  const { id, username, password } = req.body || {};
  const adminUser = process.env.ADMIN_USER || 'admin';
  if (username !== adminUser || password !== process.env.ADMIN_PASS) return res.status(401).json({ success: false, error: 'Unauthorized' });
  try {
    const blk = await db.getResidentBlock(id);
    if (!blk || blk.status !== 'left') return res.status(404).json({ success: false, error: 'הדייר לא נמצא ברשימת העוזבים' });
    const cleanMac = String(blk.mac || '').toUpperCase();
    const panelAddress = await resolvePanelAddress(cleanMac);
    if (!panelAddress) return res.status(502).json({ success: false, error: 'הפנל אינו מחובר או לא נמצא' });
    const [host, portStr] = panelAddress.split(':');
    const port = parseInt(portStr) || 80;
    const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
    const token = loginRes && loginRes.data && loginRes.data.token;
    if (!token) return res.status(502).json({ success: false, error: 'כניסה לפנל נכשלה' });
    const contacts = await getAllPanelContacts(host, port, token);
    const usedSips = new Set(contacts.map(c => String(c.sip_number)));
    const snap = blk.contact || {};
    let sip = String(blk.sip || snap.sip_number || '').trim();
    let reassigned = false;
    if (!sip || usedSips.has(sip)) {
      let base = 1000;
      contacts.forEach(c => { if (isBlockSip(c.sip_number)) return; const n = parseInt(c.sip_number, 10); if (!isNaN(n) && n > base) base = n; });
      try { (await db.listActiveBlockedSips(cleanMac)).forEach(s => { const n = parseInt(s, 10); if (!isNaN(n) && n > base) base = n; }); } catch (e) {}
      sip = String(base + 1); reassigned = true;
    }
    const contact = {
      name: snap.name || blk.name || '',
      sip_account_id: snap.sip_account_id != null ? snap.sip_account_id : 2,
      call_number: snap.call_number != null ? snap.call_number : (blk.apartment || ''),
      sip_number: sip,
      contact_group_id: snap.contact_group_id != null ? snap.contact_group_id : 1,
      top: 'false', allow_unlock: 'true'
    };
    const out = await panelCreateContactCurl(host, port, contact);
    if (!out.ok) return res.status(502).json({ success: false, error: 'החזרת הדייר לפנל נכשלה', raw: out.raw });
    await db.setResidentBlockStatus(id, 'returned', { restoredAt: new Date(), restoredSip: sip, reassigned, restoredBy: username });
    try { await db.addResidentHistory(cleanMac, { event: 'return', by: username, panelLabel: blk.panelLabel || '', residents: [(contact.name || '(ללא שם)') + ' (' + sip + ')'], reassigned, count: 1 }); } catch (e) {}
    try { await logActivity({ phoneNumber: username, action: 'resident_return', mac: cleanMac, details: { sip, reassigned }, success: true }); } catch (e) {}
    res.json({ success: true, sip, reassigned, name: contact.name });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Installer portal: approved resident-update (swap) notifications this installer submitted.
app.get('/api/installer/swaps', async (req, res) => {
  try {
    const phone = String(req.query.phone || '').trim();
    if (!phone) return res.status(400).json({ success: false, error: 'phone required' });
    const swaps = await db.listResidentSwapsByPhone(phone, 'approved');
    res.json({
      success: true, swaps: (swaps || []).map(s => ({
        _id: String(s._id), apartment: s.apartment, panelLabel: s.panelLabel || '', mac: s.mac,
        approvedAt: s.approvedAt, assignments: (s.applyReport && s.applyReport.assignments) || []
      }))
    });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ==================== TEMPORARY RESIDENT BLOCK ("חסימה זמנית מרשימת הדיירים") ====================
// Removes selected residents from the panel contact list WITHOUT deleting their data: a full
// snapshot is stored here, their SIP stays reserved, and בטל חסימה recreates them exactly.
// Scope: contact/dialing list only — it does NOT touch face recognition or personal PIN codes.

// Installer: list the residents currently blocked on a panel.
app.get('/api/installer/resident-block/list', async (req, res) => {
  try {
    const cleanMac = prCleanMac(req.query.mac);
    const phoneNumber = (req.query.phone || '').trim();
    if (!cleanMac) return res.status(400).json({ success: false, error: 'mac required' });
    if (phoneNumber && !(await prInstallerOwnsMac(phoneNumber, cleanMac))) return res.status(403).json({ success: false, error: 'not your panel' });
    const rows = await db.listResidentBlocks(cleanMac, 'blocked');
    res.json({
      success: true, blocks: (rows || []).map(b => ({
        id: String(b._id), name: b.name || '', sip: b.sip || '', apartment: b.apartment || '', blockedAt: b.blockedAt
      }))
    });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Installer: block (remove+snapshot) the selected contacts.  body {phoneNumber, mac, panelLabel, ids:[contactId,...]}
app.post('/api/installer/resident-block/block', async (req, res) => {
  try {
    const phoneNumber = (req.body.phoneNumber || '').trim();
    const cleanMac = prCleanMac(req.body.mac);
    const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).map(x => String(x)).filter(Boolean);
    if (!phoneNumber || !cleanMac) return res.status(400).json({ success: false, error: 'phoneNumber and mac required' });
    if (!(await prInstallerOwnsMac(phoneNumber, cleanMac))) return res.status(403).json({ success: false, error: 'not your panel' });
    if (!ids.length) return res.status(400).json({ success: false, error: 'לא נבחרו דיירים' });

    const panelAddress = await resolvePanelAddress(cleanMac);
    if (!panelAddress) return res.status(502).json({ success: false, error: 'הפנל אינו מחובר או לא נמצא' });
    const [host, portStr] = panelAddress.split(':');
    const port = parseInt(portStr) || 80;
    const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
    const token = loginRes && loginRes.data && loginRes.data.token;
    if (!token) return res.status(502).json({ success: false, error: 'כניסה לפנל נכשלה' });

    const contacts = await getAllPanelContacts(host, port, token);
    const byId = {}; contacts.forEach(c => { byId[String(c.id)] = c; });
    const chosen = ids.map(id => byId[id]).filter(c => c && !isBlockSip(c.sip_number));
    if (!chosen.length) return res.status(404).json({ success: false, error: 'הדיירים שנבחרו לא נמצאו בפנל' });

    // Block = keep the contact (same name) but switch its SIP to 7777, so dialing reaches no one.
    // Only residents whose panel edit succeeded get a block record (with the original SIP to restore).
    const blocked = [];
    let failed = 0;
    for (const c of chosen) {
      const patch = { name: c.name || '', sip_account_id: c.sip_account_id != null ? c.sip_account_id : 2, call_number: c.call_number,
        sip_number: BLOCK_SIP, contact_group_id: c.contact_group_id != null ? c.contact_group_id : 1, top: 'false', email: c.email || '' };
      const out = await panelPatchContactCurl(host, port, c.id, patch);
      if (!out.ok) { failed++; continue; }
      try {
        const rec = await db.saveResidentBlock({
          mac: cleanMac, phoneNumber, panelLabel: req.body.panelLabel,
          name: c.name || '', sip: c.sip_number, apartment: c.call_number, contact: c, blockedBy: phoneNumber
        });
        blocked.push({ id: String(rec._id), name: rec.name, sip: rec.sip, apartment: rec.apartment });
      } catch (e) {}
    }
    try {
      await db.addResidentHistory(cleanMac, {
        event: 'block', by: phoneNumber, panelLabel: req.body.panelLabel || '',
        residents: blocked.map(b => (b.name || '(ללא שם)') + (b.sip ? ' (' + b.sip + ')' : '')), count: blocked.length
      });
    } catch (e) {}
    try { await logActivity({ phoneNumber, action: 'resident_block', mac: cleanMac, details: { count: blocked.length, failed }, success: true }); } catch (e) {}
    if (!blocked.length) return res.status(502).json({ success: false, error: 'החסימה בפנל נכשלה' });
    res.json({ success: true, blocked, count: blocked.length, failed });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Installer: unblock (restore) one blocked resident.  body {phoneNumber, mac, id}
app.post('/api/installer/resident-block/unblock', async (req, res) => {
  try {
    const phoneNumber = (req.body.phoneNumber || '').trim();
    const cleanMac = prCleanMac(req.body.mac);
    const id = String(req.body.id || '');
    if (!phoneNumber || !cleanMac || !id) return res.status(400).json({ success: false, error: 'phoneNumber, mac and id required' });
    if (!(await prInstallerOwnsMac(phoneNumber, cleanMac))) return res.status(403).json({ success: false, error: 'not your panel' });
    const blk = await db.getResidentBlock(id);
    if (!blk || String(blk.mac) !== cleanMac) return res.status(404).json({ success: false, error: 'חסימה לא נמצאה' });
    if (blk.status !== 'blocked') return res.json({ success: true, alreadyRestored: true });

    const panelAddress = await resolvePanelAddress(cleanMac);
    if (!panelAddress) return res.status(502).json({ success: false, error: 'הפנל אינו מחובר או לא נמצא' });
    const [host, portStr] = panelAddress.split(':');
    const port = parseInt(portStr) || 80;
    const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
    const token = loginRes && loginRes.data && loginRes.data.token;
    if (!token) return res.status(502).json({ success: false, error: 'כניסה לפנל נכשלה' });

    // Check the resident's original SIP is still free; if it was taken meanwhile, assign the next free one.
    const contacts = await getAllPanelContacts(host, port, token);
    const snap = blk.contact || {};
    const onPanel = snap.id != null ? contacts.find(c => String(c.id) === String(snap.id) && isBlockSip(c.sip_number)) : null;
    const usedSips = new Set(contacts.filter(c => !isBlockSip(c.sip_number)).map(c => String(c.sip_number)));
    let sip = String(blk.sip || snap.sip_number || '').trim();
    let reassigned = false;
    if (!sip || isBlockSip(sip) || usedSips.has(sip)) {
      let base = 1000;
      contacts.forEach(c => { if (isBlockSip(c.sip_number)) return; const n = parseInt(c.sip_number, 10); if (!isNaN(n) && n > base) base = n; });
      try { (await db.listActiveBlockedSips(cleanMac)).forEach(s => { const n = parseInt(s, 10); if (!isNaN(n) && n > base) base = n; }); } catch (e) {}
      sip = String(base + 1);
      reassigned = true;
    }
    const contact = {
      name: snap.name || blk.name || '',
      sip_account_id: snap.sip_account_id != null ? snap.sip_account_id : 2,
      call_number: snap.call_number != null ? snap.call_number : (blk.apartment || ''),
      sip_number: sip,
      contact_group_id: snap.contact_group_id != null ? snap.contact_group_id : 1,
      top: 'false', allow_unlock: 'true'
    };
    let out;
    if (onPanel) {
      // Still on the panel with 7777 → just put the original SIP (and name) back.
      out = await panelPatchContactCurl(host, port, onPanel.id, { name: contact.name || onPanel.name || '', sip_account_id: contact.sip_account_id,
        call_number: onPanel.call_number, sip_number: sip, contact_group_id: onPanel.contact_group_id != null ? onPanel.contact_group_id : contact.contact_group_id,
        top: 'false', email: onPanel.email || '' });
    } else {
      // Older blocks deleted the contact → recreate it from the snapshot.
      out = await panelCreateContactCurl(host, port, contact);
    }
    if (!out.ok) return res.status(502).json({ success: false, error: 'שחזור הדייר בפנל נכשל', raw: out.raw });

    await db.setResidentBlockStatus(id, 'restored', { restoredSip: sip, reassigned, restoredBy: phoneNumber });
    try {
      await db.addResidentHistory(cleanMac, {
        event: 'unblock', by: phoneNumber, panelLabel: blk.panelLabel || '',
        residents: [(contact.name || '(ללא שם)') + ' (' + sip + ')'], reassigned, count: 1
      });
    } catch (e) {}
    try { await logActivity({ phoneNumber, action: 'resident_unblock', mac: cleanMac, details: { sip, reassigned }, success: true }); } catch (e) {}
    res.json({ success: true, sip, reassigned });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Committee portal: approved resident-update (swap) notifications for this building.
app.get('/api/committee/swaps', async (req, res) => {
  try {
    const code = String(req.query.code || '').trim().toUpperCase();
    const password = String(req.query.password || '');
    if (!code) return res.status(400).json({ success: false, error: 'code required' });
    const database = await require('./db').connectDB();
    const b = await database.collection('buildings').findOne({ buildingCode: code, password });
    if (!b) return res.status(401).json({ success: false, error: 'Unauthorized' });
    const swaps = await db.listResidentSwapsByBuilding(code, 'approved');
    res.json({
      success: true, swaps: (swaps || []).map(s => ({
        _id: String(s._id), apartment: s.apartment, panelLabel: s.panelLabel || '', mac: s.mac,
        approvedAt: s.approvedAt,
        assignments: (s.applyReport && s.applyReport.assignments) || []
      }))
    });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Public (swap id is the token): data for the "new residents" printable form of one swap.
app.get('/api/swap-form', async (req, res) => {
  try {
    const swap = await db.getResidentSwap(req.query.id);
    if (!swap) return res.status(404).json({ success: false, error: 'not found' });
    // Prefer the real assigned numbers from the apply report; fall back to the submitted preview.
    let residents = (swap.applyReport && swap.applyReport.assignments) || null;
    if (!residents) {
      residents = (swap.entering || []).map(e => ({
        name: ((e.firstName || '') + ' ' + (e.lastName || '')).trim(),
        apartment: swap.apartment, sip: e.sip || '', phone: e.phone || ''
      }));
    }
    // Resolve this panel's VoIPBell account (for the building scan QR on the form).
    let voipbellAccount = '';
    try {
      const database = await require('./db').connectDB();
      const inst = await database.collection('installers').findOne({ 'macAddresses.mac': swap.mac });
      const m = inst && (inst.macAddresses || []).find(x => x.mac === swap.mac);
      if (m && m.voipbellAccount) voipbellAccount = String(m.voipbellAccount).trim();
    } catch (e) {}
    res.json({
      success: true, apartment: swap.apartment, panelLabel: swap.panelLabel || '',
      status: swap.status, residents, voipbellAccount,
      leaving: (swap.leaving || []).map(l => ({ name: l.name || '', sip: l.sip || '' }))
    });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Manager: generate (or fetch) the committee code for a panel's resident list
app.post('/api/manager/resident-submissions/link', async (req, res) => {
  const { mac, username, password } = req.body || {};
  const adminUser = process.env.ADMIN_USER || 'admin';
  if (username !== adminUser || password !== process.env.ADMIN_PASS) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }
  const cleanMac = prCleanMac(mac);
  if (!cleanMac) return res.status(400).json({ success: false, error: 'mac required' });
  try {
    const code = await db.setResidentListCode(cleanMac);
    res.json({ success: true, code });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ── Resident self-registration (הרשמת דיירים) ──
// Manager issues the per-panel signup link.
app.post('/api/manager/resident-submissions/signup-link', async (req, res) => {
  const { mac, username, password } = req.body || {};
  const adminUser = process.env.ADMIN_USER || 'admin';
  if (username !== adminUser || password !== process.env.ADMIN_PASS) return res.status(401).json({ success: false, error: 'Unauthorized' });
  const cleanMac = prCleanMac(mac);
  if (!cleanMac) return res.status(400).json({ success: false, error: 'mac required' });
  try { res.json({ success: true, code: await db.setResidentSignupCode(cleanMac) }); }
  catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
// Public: is the signup code valid (+ building address to show on the form)?
app.get('/api/residents/signup-info', async (req, res) => {
  try {
    const doc = await db.getPanelResidentsBySignupCode(req.query.code);
    if (!doc) return res.status(404).json({ success: false, error: 'קישור לא תקין' });
    res.json({ success: true, address: doc.buildingAddress || '' });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
// Public: a resident submits his details → pending in the committee's resident list.
const signupLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 15, standardHeaders: true, legacyHeaders: false,
  message: { success: false, error: 'יותר מדי ניסיונות — נסו שוב בעוד כמה דקות' } });
app.post('/api/residents/signup', signupLimiter, async (req, res) => {
  try {
    const doc = await db.getPanelResidentsBySignupCode(req.body.code);
    if (!doc) return res.status(404).json({ success: false, error: 'קישור לא תקין' });
    const apartment = String(req.body.apartment || '').trim().slice(0, 20);
    const firstName = String(req.body.firstName || '').trim().slice(0, 60);
    const lastName  = String(req.body.lastName  || '').trim().slice(0, 60);
    const phone     = String(req.body.phone     || '').replace(/[^\d+]/g, '').slice(0, 15);
    if (!apartment || !firstName || !lastName || !phone) return res.status(400).json({ success: false, error: 'נא למלא את כל השדות' });
    if (phone.replace(/\D/g, '').length < 9) return res.status(400).json({ success: false, error: 'מספר טלפון לא תקין' });
    const digits = p => String(p || '').replace(/\D/g, '');
    if ((doc.signups || []).some(x => x.status === 'pending' && digits(x.phone) === digits(phone)))
      return res.status(409).json({ success: false, error: 'כבר נשלחה בקשה ממספר הטלפון הזה — היא ממתינה לאישור הוועד' });
    if ((doc.residents || []).some(r => digits(r.phone) && digits(r.phone) === digits(phone)))
      return res.status(409).json({ success: false, error: 'מספר הטלפון הזה כבר רשום ברשימת הדיירים' });
    if ((doc.signups || []).filter(x => x.status === 'pending').length >= 300)
      return res.status(429).json({ success: false, error: 'יותר מדי בקשות ממתינות — פנו לוועד הבית' });
    await db.addResidentSignup(doc.mac, { apartment, firstName, lastName, phone });
    try { await logActivity({ phoneNumber: 'resident', action: 'resident_signup', mac: doc.mac, details: { apartment }, success: true }); } catch (e) {}
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
// Committee (code) or installer (phone + own MAC): approve/reject a pending signup.
// Approving only marks it — the page adds the row to the list and saves it as a draft first.
app.post('/api/residents/signups/resolve', async (req, res) => {
  try {
    const { code, phoneNumber, mac, id, status } = req.body || {};
    if (!['approved', 'rejected'].includes(status) || !id) return res.status(400).json({ success: false, error: 'id and status required' });
    let doc = null, by = '';
    if (code) { doc = await db.getPanelResidentsByCode(code); by = 'committee'; }
    else if (phoneNumber && mac) {
      const cleanMac = prCleanMac(mac);
      if (!(await prInstallerOwnsMac(String(phoneNumber).trim(), cleanMac))) return res.status(403).json({ success: false, error: 'not your panel' });
      doc = await db.getPanelResidents(cleanMac); by = String(phoneNumber).trim();
    }
    if (!doc) return res.status(404).json({ success: false, error: 'הרשימה לא נמצאה' });
    const ok = await db.resolveResidentSignup(doc.mac, id, status, by);
    if (!ok) return res.status(404).json({ success: false, error: 'הבקשה לא נמצאה או כבר טופלה' });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Manager: toggle a per-MAC boolean flag (e.g. qrShowBuilding — whether the installer's
// QR print includes the committee + resident-registration building barcodes).
app.post('/api/manager/mac-flag', async (req, res) => {
  const { phoneNumber, mac, field, value, username, password } = req.body || {};
  const adminUser = process.env.ADMIN_USER || 'admin';
  if (username !== adminUser || password !== process.env.ADMIN_PASS) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }
  const allowed = ['qrShowBuilding'];
  if (!phoneNumber || !mac || !allowed.includes(field)) {
    return res.status(400).json({ success: false, error: 'phoneNumber, mac and valid field required' });
  }
  try {
    await db.updateMacField(phoneNumber, String(mac).replace(/[:\s-]/g, '').toUpperCase(), field, !!value);
    res.json({ success: true, value: !!value });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Manager: set an installer account's default portal language ('he' | 'en')
app.post('/api/manager/installer-lang', async (req, res) => {
  const { phoneNumber, lang, username, password } = req.body || {};
  const adminUser = process.env.ADMIN_USER || 'admin';
  if (username !== adminUser || password !== process.env.ADMIN_PASS) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }
  if (!phoneNumber) return res.status(400).json({ success: false, error: 'phoneNumber required' });
  try {
    const value = await db.setInstallerDefaultLang(phoneNumber, lang);
    res.json({ success: true, defaultLang: value });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Manager: set/change/clear the technician (installer) a committee (ועד) account belongs to.
app.post('/api/manager/committee-owner', async (req, res) => {
  const { committeePhone, ownerPhone, username, password } = req.body || {};
  const adminUser = process.env.ADMIN_USER || 'admin';
  if (username !== adminUser || password !== process.env.ADMIN_PASS) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }
  if (!committeePhone) return res.status(400).json({ success: false, error: 'committeePhone required' });
  try {
    const out = await db.setCommitteeOwner(committeePhone, ownerPhone);
    res.json({ success: true, ...out });
  } catch (e) { res.status(400).json({ success: false, error: e.message }); }
});

// Manager: toggle a per-installer module permission (הרשאות page). Default-on: a module
// is enabled unless explicitly set false. Hide-only for now (client hides the card).
app.post('/api/manager/installer-module', async (req, res) => {
  const { phoneNumber, module, enabled, username, password } = req.body || {};
  const adminUser = process.env.ADMIN_USER || 'admin';
  if (username !== adminUser || password !== process.env.ADMIN_PASS) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }
  if (!phoneNumber || !module) return res.status(400).json({ success: false, error: 'phoneNumber and module required' });
  try {
    const value = await db.setInstallerModule(phoneNumber, module, !!enabled);
    res.json({ success: true, module, enabled: value });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Bulk: set ALL modules for one installer account (show-all / hide-all).
app.post('/api/manager/installer-modules-all', async (req, res) => {
  const { phoneNumber, enabled, username, password } = req.body || {};
  const adminUser = process.env.ADMIN_USER || 'admin';
  if (username !== adminUser || password !== process.env.ADMIN_PASS) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (!phoneNumber) return res.status(400).json({ success: false, error: 'phoneNumber required' });
  try { const value = await db.setAllInstallerModules(phoneNumber, !!enabled); res.json({ success: true, enabled: value }); }
  catch (e) { res.status(400).json({ success: false, error: e.message }); }
});

// Global (account-type-wide) module permissions. Read is open (no secrets); set is admin.
app.get('/api/manager/global-modules', async (req, res) => {
  try { res.json({ success: true, globalModules: await db.getGlobalModules() }); }
  catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
app.post('/api/manager/global-module', async (req, res) => {
  const { accountType, module, enabled, username, password } = req.body || {};
  const adminUser = process.env.ADMIN_USER || 'admin';
  if (username !== adminUser || password !== process.env.ADMIN_PASS) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }
  if (!accountType || !module) return res.status(400).json({ success: false, error: 'accountType and module required' });
  try {
    const value = await db.setGlobalModule(accountType, module, !!enabled);
    res.json({ success: true, accountType, module, enabled: value });
  } catch (e) { res.status(400).json({ success: false, error: e.message }); }
});
// Bulk: set ALL modules in a global account-type set.
app.post('/api/manager/global-modules-all', async (req, res) => {
  const { accountType, enabled, username, password } = req.body || {};
  const adminUser = process.env.ADMIN_USER || 'admin';
  if (username !== adminUser || password !== process.env.ADMIN_PASS) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (!accountType) return res.status(400).json({ success: false, error: 'accountType required' });
  try { const value = await db.setAllGlobalModules(accountType, !!enabled); res.json({ success: true, accountType, enabled: value }); }
  catch (e) { res.status(400).json({ success: false, error: e.message }); }
});

// Installer: attach another panel to a committee account he created.
// body {phoneNumber(installer), committeePhone, mac}
app.post('/api/installer/committee-add-panel', async (req, res) => {
  try {
    const phoneNumber = (req.body.phoneNumber || '').trim();
    const committeePhone = String(req.body.committeePhone || '').trim();
    const cleanMac = prCleanMac(req.body.mac);
    if (!phoneNumber || !committeePhone || !cleanMac) return res.status(400).json({ success: false, error: 'phoneNumber, committeePhone and mac required' });
    if (!(await prInstallerOwnsMac(phoneNumber, cleanMac))) return res.status(403).json({ success: false, error: 'not your panel' });

    // Copy the installer's panel subdoc (address, panelType, voipbell) onto the committee account.
    const database = await require('./db').connectDB();
    const inst = await database.collection('installers').findOne({ phoneNumber });
    const e = inst && (inst.macAddresses || []).find(m => prCleanMac(m.mac) === cleanMac);
    const macData = {
      mac: (e && e.mac) || cleanMac,
      address: (e && e.address) || '',
      panelType: (e && e.panelType) || (inst && inst.panelType) || 'genesis7',
      voipbellAccount: (e && e.voipbellAccount) || '',
    };
    let out;
    try { out = await db.addPanelToCommitteeAccount(committeePhone, macData, phoneNumber); }
    catch (e2) { return res.status(400).json({ success: false, error: e2.message }); }
    try { await logActivity({ phoneNumber, action: 'committee_add_panel', mac: cleanMac, details: { committeePhone }, success: true }); } catch (e3) {}
    res.json({ success: true, added: out.added, already: out.already });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// Installer: the committee (ועד) accounts this installer created.
app.get('/api/installer/my-committees', async (req, res) => {
  try {
    const phone = String(req.query.phone || '').trim();
    if (!phone) return res.status(400).json({ success: false, error: 'phone required' });
    const accounts = await db.listCommitteesByCreator(phone);
    res.json({ success: true, accounts });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Committee (public, code-protected): load the resident list by code
// ── Residenter example images (how the panel shows residents "לפי שם משפחה") — editable from manager-v2.
// settings key 'residenterTexts'; empty value → default. Images: https URL (uploaded via notes/image) or a /public path.
const RESIDENTER_TEXT_DEFAULTS = {
  famSingleImg: '/panel-family-example.jpg',
  famSingleCapHe: 'כך ייראו הדיירים במסך הפנל: שם פרטי ושם משפחה של כל דייר. התצוגה הזו מתאימה כשמעלים דייר אחד בכל דירה.',
  famSingleCapEn: 'This is how residents appear on the panel screen: first and last name of each resident. This view fits when you upload one resident per apartment.',
  famMultiImg: '',
  famMultiCapHe: 'כשמעלים כמה דיירים באותה דירה, הפנל מציג אותם כך.',
  famMultiCapEn: 'When you upload several residents in the same apartment, the panel shows them like this.',
};
async function residenterTexts() {
  const d = await db.connectDB();
  const doc = await d.collection('settings').findOne({ key: 'residenterTexts' });
  const saved = (doc && doc.value) || {};
  const out = {};
  Object.keys(RESIDENTER_TEXT_DEFAULTS).forEach(k => { out[k] = (typeof saved[k] === 'string' && saved[k].trim()) ? saved[k] : RESIDENTER_TEXT_DEFAULTS[k]; });
  return out;
}
app.get('/api/residenter/texts', async (req, res) => {
  try { res.json({ success: true, texts: await residenterTexts() }); }
  catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
app.post('/api/manager/residenter-texts', async (req, res) => {
  const { username, password, texts } = req.body || {};
  const adminUser = process.env.ADMIN_USER || 'admin';
  if (username !== adminUser || password !== process.env.ADMIN_PASS) return res.status(401).json({ success: false, error: 'Unauthorized' });
  try {
    const clean = {};
    Object.keys(RESIDENTER_TEXT_DEFAULTS).forEach(k => {
      if (!texts || typeof texts[k] !== 'string') return;
      let v = texts[k].trim().slice(0, 600);
      if (/Img$/.test(k) && v && !/^https:\/\/[^\s"'<>]+$/.test(v) && !/^\/[\w\-./]+$/.test(v)) return;   // only https URLs or /public paths
      clean[k] = v;
    });
    const d = await db.connectDB();
    await d.collection('settings').updateOne({ key: 'residenterTexts' }, { $set: { value: clean, updatedAt: new Date() } }, { upsert: true });
    res.json({ success: true, texts: await residenterTexts() });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.get('/api/residents/by-code', async (req, res) => {
  try {
    const doc = await db.getPanelResidentsByCode(req.query.code);
    if (!doc) {
      // A draft form (not linked to a panel yet) — same page, no panel actions, no resident signups.
      const dr = await db.getResidentDraftByCode(req.query.code);
      if (!dr) return res.status(404).json({ success: false, error: 'קוד שגוי' });
      return res.json({ success: true, draft: true, draftName: dr.name || '', residents: dr.residents || [], status: dr.status || 'draft',
        groupNameBy: dr.groupNameBy || 'apartment', buildingAddress: dr.buildingAddress || '', groupNames: dr.groupNames || {},
        entryCode: dr.entryCode || '', signups: [] });
    }
    res.json({ success: true, residents: doc.residents || [], status: doc.status || 'draft', groupNameBy: doc.groupNameBy || 'apartment',
      buildingAddress: doc.buildingAddress || '', groupNames: doc.groupNames || {}, entryCode: doc.entryCode || '',
      signups: (doc.signups || []).filter(x => x.status === 'pending') });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Committee (public, code-protected): save/submit the resident list by code
app.post('/api/residents/by-code/save', async (req, res) => {
  try {
    const doc = await db.getPanelResidentsByCode(req.body.code);
    if (!doc) {
      const dr = await db.getResidentDraftByCode(req.body.code);
      if (!dr) return res.status(404).json({ success: false, error: 'קוד שגוי' });
      const residents = prSanitizeResidents(req.body.residents);
      const status = req.body.submit ? 'pending' : 'draft';
      // Label only (the code is the auth): the installer who created it / the manager, else the committee.
      const by = String(req.body.by || '');
      const savedBy = (by && (by === dr.createdBy || by === 'manager')) ? by : 'committee';
      const saved = await db.saveResidentDraft(dr._id, residents, status, { groupNameBy: req.body.groupNameBy, savedBy, ...prSanitizeListExtras(req.body) });
      try { await logActivity({ phoneNumber: savedBy, action: req.body.submit ? 'residents_draft_submit' : 'residents_draft_save', mac: null, details: { draftId: String(dr._id), count: residents.length }, success: true }); } catch (e) {}
      return res.json({ success: true, draft: true, residents: saved.residents, status: saved.status });
    }
    const residents = prSanitizeResidents(req.body.residents);
    const status = req.body.submit ? 'pending' : 'draft';
    const saved = await db.savePanelResidents(doc.mac, undefined, residents, status, { groupNameBy: req.body.groupNameBy, savedBy: 'committee', ...prSanitizeListExtras(req.body) });
    try { await db.addResidentHistory(doc.mac, { event: req.body.submit ? 'submit' : 'save', by: 'committee', count: residents.length }); } catch (e) {}
    try { await logActivity({ phoneNumber: 'committee', action: req.body.submit ? 'residents_submit_committee' : 'residents_save_committee', mac: doc.mac, details: { count: residents.length }, success: true }); } catch (e) {}
    res.json({ success: true, residents: saved.residents, status: saved.status });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Check whether a panel is reachable (online + registered to the server) via the NexHome tunnel.
async function checkPanelOnline(cleanMac) {
  try {
    const addr = await resolvePanelAddress(cleanMac);
    if (!addr) return false;
    const [host, portStr] = addr.split(':');
    const port = parseInt(portStr) || 80;
    const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
    return !!(loginRes && loginRes.data && loginRes.data.token);
  } catch (e) { return false; }
}
app.get('/api/installer/panel-check', async (req, res) => {
  try {
    const cleanMac = prCleanMac(req.query.mac);
    if (!cleanMac) return res.status(400).json({ success: false, error: 'mac required' });
    res.json({ success: true, online: await checkPanelOnline(cleanMac) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
app.get('/api/residents/by-code/panel-check', async (req, res) => {
  try {
    const doc = await db.getPanelResidentsByCode(req.query.code);
    if (!doc) return res.status(404).json({ success: false, error: 'קוד שגוי' });
    res.json({ success: true, online: await checkPanelOnline(doc.mac) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ==================== DRAFT RESIDENT FORMS (no panel yet) ====================
// Build a residents form before the building/panel exists in the system, then assign it to a panel.
// Before assignment: editable via its committee link, no panel actions, no resident self-signup link.
function mgrOk(b) {
  const adminUser = process.env.ADMIN_USER || 'admin';
  return !!(b && b.username === adminUser && b.password === process.env.ADMIN_PASS);
}
function draftView(d) {
  return { id: String(d._id), name: d.name || '', status: d.status || 'draft', residentsCount: (d.residents || []).length,
    apartmentsCount: d.apartmentsCount || 0, createdBy: d.createdBy || '', createdByName: d.createdByName || '',
    code: d.committeeCode || '', assignedMac: d.assignedMac || '', assignedAt: d.assignedAt || null,
    lastSavedBy: d.lastSavedBy || '', lastSavedAt: d.lastSavedAt || null, buildingAddress: d.buildingAddress || '',
    createdAt: d.createdAt, updatedAt: d.updatedAt };
}
function draftAssignError(res, r) {
  return res.status(r.conflict ? 409 : 400).json({ success: false, error: r.error || 'שגיאה' });
}
// Manager
app.post('/api/manager/resident-drafts/list', async (req, res) => {
  if (!mgrOk(req.body)) return res.status(401).json({ success: false, error: 'Unauthorized' });
  try { res.json({ success: true, drafts: (await db.listResidentDrafts()).map(draftView) }); }
  catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
app.post('/api/manager/resident-drafts/create', async (req, res) => {
  if (!mgrOk(req.body)) return res.status(401).json({ success: false, error: 'Unauthorized' });
  try {
    const d = await db.createResidentDraft({ name: req.body.name, createdBy: 'manager' });
    try { await logActivity({ phoneNumber: 'manager', action: 'residents_draft_create', mac: null, details: { draftId: String(d._id), name: d.name }, success: true }); } catch (e) {}
    res.json({ success: true, draft: draftView(d) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
// Reuse as a template: a new unassigned copy (residents, grouping, address, code wish) with a new committee code.
app.post('/api/manager/resident-drafts/duplicate', async (req, res) => {
  if (!mgrOk(req.body)) return res.status(401).json({ success: false, error: 'Unauthorized' });
  try {
    const src = await db.getResidentDraft(req.body.id);
    if (!src) return res.status(404).json({ success: false, error: 'טופס לא נמצא' });
    const d = await db.createResidentDraft({ name: String(req.body.name || ((src.name || 'טופס') + ' (עותק)')), createdBy: 'manager',
      residents: src.residents, groupNameBy: src.groupNameBy, groupNames: src.groupNames, buildingAddress: src.buildingAddress, entryCode: src.entryCode });
    res.json({ success: true, draft: draftView(d) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
app.post('/api/manager/resident-drafts/rename', async (req, res) => {
  if (!mgrOk(req.body)) return res.status(401).json({ success: false, error: 'Unauthorized' });
  try {
    const d = await db.renameResidentDraft(req.body.id, req.body.name);
    if (!d) return res.status(404).json({ success: false, error: 'טופס לא נמצא' });
    res.json({ success: true, draft: draftView(d) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
app.post('/api/manager/resident-drafts/assign', async (req, res) => {
  if (!mgrOk(req.body)) return res.status(401).json({ success: false, error: 'Unauthorized' });
  const cleanMac = prCleanMac(req.body.mac).replace(/[^0-9A-F]/g, '');
  if (cleanMac.length !== 12) return res.status(400).json({ success: false, error: 'MAC לא תקין' });
  try {
    const r = await db.assignResidentDraft(req.body.id, cleanMac, 'manager');
    if (!r.ok) return draftAssignError(res, r);
    try { await logActivity({ phoneNumber: 'manager', action: 'residents_draft_assign', mac: cleanMac, details: { draftId: String(req.body.id) }, success: true }); } catch (e) {}
    res.json({ success: true, mac: cleanMac, status: r.doc.status, code: r.doc.committeeCode, replacedCode: r.replacedCode || '' });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
app.post('/api/manager/resident-drafts/delete', async (req, res) => {
  if (!mgrOk(req.body)) return res.status(401).json({ success: false, error: 'Unauthorized' });
  try { res.json({ success: await db.deleteResidentDraft(req.body.id) }); }
  catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
// Installer (same phone-based pattern as the other installer resident routes; only his own drafts/panels)
async function installerDraft(phone, id) {
  const d = await db.getResidentDraft(id);
  return (d && d.createdBy === phone) ? d : null;
}
app.get('/api/installer/resident-drafts', async (req, res) => {
  try {
    const phone = String(req.query.phone || '').trim();
    if (!phone) return res.status(400).json({ success: false, error: 'phone required' });
    res.json({ success: true, drafts: (await db.listResidentDrafts(phone)).map(draftView) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
app.post('/api/installer/resident-drafts/create', async (req, res) => {
  try {
    const phone = String(req.body.phoneNumber || '').trim();
    const inst = phone ? await db.getInstallerDetails(phone) : null;
    if (!inst) return res.status(403).json({ success: false, error: 'unknown installer' });
    const d = await db.createResidentDraft({ name: req.body.name, createdBy: phone, createdByName: inst.installerName || '' });
    try { await logActivity({ phoneNumber: phone, action: 'residents_draft_create', mac: null, details: { draftId: String(d._id), name: d.name }, success: true }); } catch (e) {}
    res.json({ success: true, draft: draftView(d) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
app.post('/api/installer/resident-drafts/assign', async (req, res) => {
  try {
    const phone = String(req.body.phoneNumber || '').trim();
    const cleanMac = prCleanMac(req.body.mac);
    if (!phone || !cleanMac) return res.status(400).json({ success: false, error: 'phoneNumber and mac required' });
    if (!(await installerDraft(phone, req.body.id))) return res.status(404).json({ success: false, error: 'טופס לא נמצא' });
    if (!(await prInstallerOwnsMac(phone, cleanMac))) return res.status(403).json({ success: false, error: 'not your panel' });
    const r = await db.assignResidentDraft(req.body.id, cleanMac, phone, phone);
    if (!r.ok) return draftAssignError(res, r);
    try { await logActivity({ phoneNumber: phone, action: 'residents_draft_assign', mac: cleanMac, details: { draftId: String(req.body.id) }, success: true }); } catch (e) {}
    res.json({ success: true, mac: cleanMac, status: r.doc.status, code: r.doc.committeeCode });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
app.post('/api/installer/resident-drafts/delete', async (req, res) => {
  try {
    const phone = String(req.body.phoneNumber || '').trim();
    const d = await installerDraft(phone, req.body.id);
    if (!d) return res.status(404).json({ success: false, error: 'טופס לא נמצא' });
    if (d.assignedMac) return res.status(400).json({ success: false, error: 'טופס ששויך לפנל לא נמחק מכאן' });
    res.json({ success: await db.deleteResidentDraft(req.body.id) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ==================== SALESPEOPLE (sales.html) — create draft residents forms + send the committee link ====================
// Own login (phone + password from the manager), token per session (12h). A salesperson sees ONLY his own forms
// and cannot assign them to a panel — the manager does that from רשימות דיירים.
async function salesAuth(req, res) {
  const s = await db.getSalesSession(req.headers['x-sales-token']);
  if (!s) { res.status(401).json({ success: false, error: 'יש להתחבר מחדש' }); return null; }
  return s;
}
const salesKey = phone => 'sales:' + phone;
async function salesDraft(sess, id) {
  const d = await db.getResidentDraft(id);
  return (d && d.createdBy === salesKey(sess.phone)) ? d : null;
}
app.post('/api/sales/login', loginLimiter, async (req, res) => {
  try {
    const ip = req.headers['x-forwarded-for']?.split(',')[0] || req.ip;
    const r = await db.loginSalesUser(req.body.phone, req.body.password);
    await logActivity({ phoneNumber: String(req.body.phone || 'unknown'), action: r ? 'login' : 'login_failed', mac: null, details: { ip, role: 'sales' }, success: !!r });
    if (!r) return res.status(401).json({ success: false, error: 'טלפון או סיסמה שגויים' });
    res.json({ success: true, token: r.token, name: r.name, phone: r.phone });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
app.post('/api/sales/logout', async (req, res) => {
  try { await db.logoutSales(req.headers['x-sales-token']); res.json({ success: true }); }
  catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
app.get('/api/sales/drafts', async (req, res) => {
  try {
    const s = await salesAuth(req, res); if (!s) return;
    res.json({ success: true, name: s.name, phone: s.phone, drafts: (await db.listResidentDrafts(salesKey(s.phone))).map(draftView) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
app.post('/api/sales/drafts/create', async (req, res) => {
  try {
    const s = await salesAuth(req, res); if (!s) return;
    const d = await db.createResidentDraft({ name: req.body.name, createdBy: salesKey(s.phone), createdByName: s.name });
    try { await logActivity({ phoneNumber: salesKey(s.phone), action: 'residents_draft_create', mac: null, details: { draftId: String(d._id), name: d.name }, success: true }); } catch (e) {}
    res.json({ success: true, draft: draftView(d) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
app.post('/api/sales/drafts/rename', async (req, res) => {
  try {
    const s = await salesAuth(req, res); if (!s) return;
    const d = await salesDraft(s, req.body.id);
    if (!d) return res.status(404).json({ success: false, error: 'טופס לא נמצא' });
    if (d.assignedMac || !String(req.body.name || '').trim()) return res.status(400).json({ success: false, error: 'לא ניתן לשנות שם' });
    res.json({ success: true, draft: draftView(await db.renameResidentDraft(req.body.id, req.body.name)) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
app.post('/api/sales/drafts/delete', async (req, res) => {
  try {
    const s = await salesAuth(req, res); if (!s) return;
    const d = await salesDraft(s, req.body.id);
    if (!d) return res.status(404).json({ success: false, error: 'טופס לא נמצא' });
    if (d.assignedMac) return res.status(400).json({ success: false, error: 'טופס ששויך לפנל לא נמחק מכאן' });
    res.json({ success: await db.deleteResidentDraft(req.body.id) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
// Manager: salespeople accounts
app.post('/api/manager/sales-users/list', async (req, res) => {
  if (!mgrOk(req.body)) return res.status(401).json({ success: false, error: 'Unauthorized' });
  try {
    const users = await db.listSalesUsers();
    const drafts = await db.listResidentDrafts();
    res.json({ success: true, users: users.map(u => ({ phone: u.phone, name: u.name || '', password: u.plainPassword || '', createdAt: u.createdAt, lastLogin: u.lastLogin || null,
      forms: drafts.filter(d => d.createdBy === salesKey(u.phone)).length })) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
app.post('/api/manager/sales-users/create', async (req, res) => {
  if (!mgrOk(req.body)) return res.status(401).json({ success: false, error: 'Unauthorized' });
  try {
    const r = await db.createSalesUser(req.body.name, req.body.phone);
    if (!r.success) return res.status(400).json(r);
    try { await logActivity({ phoneNumber: 'manager', action: 'sales_user_create', mac: null, details: { phone: r.phone }, success: true }); } catch (e) {}
    res.json(r);
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
app.post('/api/manager/sales-users/reset', async (req, res) => {
  if (!mgrOk(req.body)) return res.status(401).json({ success: false, error: 'Unauthorized' });
  try { const r = await db.resetSalesPassword(req.body.phone); res.status(r.success ? 200 : 404).json(r); }
  catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
app.post('/api/manager/sales-users/delete', async (req, res) => {
  if (!mgrOk(req.body)) return res.status(401).json({ success: false, error: 'Unauthorized' });
  try { res.json({ success: await db.deleteSalesUser(req.body.phone) }); }   // his forms stay (manager still sees them)
  catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Keep-alive ping endpoint
app.get('/api/ping', (req, res) => res.json({ ok: true, version: require('./package.json').version, time: new Date().toISOString() }));

// ==================== REBOOT ENDPOINT ====================
app.post('/api/manager/reboot', async (req, res) => {
  const { mac } = req.body;
  if (!mac) return res.status(400).json({ success: false, error: 'MAC required' });

  const cleanMac = mac.replace(/[:\-\s]/g, '').toUpperCase();

  try {
    const auth = await getAuthToken('manager-reboot');

    // Step 1: Find communityId from MAC library
    const macData = await searchMac(auth, cleanMac);
    const macList = macData?.result?.elements || macData?.result?.list || [];
    const macEntry = macList[0] || null;

    if (!macEntry) {
      return res.json({ success: false, error: 'Device not found in MAC library' });
    }

    const communityId = macEntry.usedCommunityId || macEntry.communityId;

    // Step 2: Get device internal ID
    const deviceData = await getDeviceByMac(auth, cleanMac, communityId);
    const deviceList = deviceData?.result?.elements || deviceData?.result?.list || [];
    const deviceEntry = deviceList[0] || null;

    if (!deviceEntry) {
      return res.json({ success: false, error: 'Device not found in device list' });
    }

    const deviceId = deviceEntry.id;

    // Step 3: Send reboot command
    const headers = {
      Authorization: auth.token,
      AppId: APP_ID,
      Version: '1.0',
      Apiversion: '1.0',
      Language: 'en',
      'Community-Id': communityId,
      'Customer-Id': auth.customerId,
      EmployeeAccountId: auth.employeeAccountId,
      RequestId: crypto.randomUUID(),
      'User-Agent': 'Mozilla/5.0',
      Accept: 'application/json',
      'Content-Type': 'application/json; charset=UTF-8',
    };

    const rebootRes = await axios.post(
      `${NEXHOME_BASE}/api/employees/publics/devices/${deviceId}:reboot`,
      {},
      { headers, timeout: 15000 }
    );

    const code = rebootRes.data?.code;
    if (code === '0' || code === 0) {
      await logActivity({ phoneNumber: 'manager', action: 'reboot', mac: cleanMac, details: { source: 'manager' }, success: true });
      return res.json({ success: true, message: 'Reboot command sent successfully' });
    } else {
      return res.json({ success: false, error: rebootRes.data?.message || `Unexpected response code: ${code}` });
    }

  } catch (err) {
    console.error('Reboot error:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Change installer phone number
app.post('/api/manager/installers/:phoneNumber/change-phone', async (req, res) => {
  try {
    const { newPhoneNumber } = req.body;
    const oldPhoneNumber = req.params.phoneNumber;
    
    if (!newPhoneNumber) {
      return res.status(400).json({ success: false, error: 'New phone number required' });
    }
    
    await db.changeInstallerPhone(oldPhoneNumber, newPhoneNumber);
    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ==================== AUTO REBOOT SCHEDULER ====================

// In-memory schedules: { mac: { intervalDays, hour, lastReboot, enabled } }
let autoRebootSchedules = {};

// Load schedules from DB on startup
async function loadSchedules() {
  try {
    const db = require('./db');
    await db.connectDB();
    const saved = await db.getAutoRebootSchedules();
    if (saved) autoRebootSchedules = saved;
    console.log(`✅ Auto-reboot schedules loaded (${Object.keys(autoRebootSchedules).length})`);
  } catch (err) {
    console.error('Failed to load schedules:', err.message);
  }
}

// Check and run due reboots every minute
setInterval(async () => {
  const now = new Date();

  // חישוב שעון ישראל אמין — UTC + offset
  const israelOffset = 2; // UTC+2 חורף, נשנה לקיץ בהמשך
  // בדיקת שעון קיץ ישראל: אחרון שישי מרץ עד אחרון ראשון באוקטובר
  function getIsraelOffset(d) {
    const year = d.getUTCFullYear();
    // אחרון שישי במרץ
    const marchEnd = new Date(Date.UTC(year, 2, 31));
    while (marchEnd.getUTCDay() !== 5) marchEnd.setUTCDate(marchEnd.getUTCDate() - 1);
    // אחרון ראשון באוקטובר
    const octEnd = new Date(Date.UTC(year, 9, 31));
    while (octEnd.getUTCDay() !== 0) octEnd.setUTCDate(octEnd.getUTCDate() - 1);
    return (d >= marchEnd && d < octEnd) ? 3 : 2;
  }

  const offset = getIsraelOffset(now);
  const israelMs = now.getTime() + offset * 60 * 60 * 1000;
  const il = new Date(israelMs);

  const ilYear  = il.getUTCFullYear();
  const ilMonth = String(il.getUTCMonth() + 1).padStart(2, '0');
  const ilDay   = String(il.getUTCDate()).padStart(2, '0');
  const ilHour  = il.getUTCHours();
  const ilMin   = il.getUTCMinutes();
  const israelDateTimeStr = `${ilYear}-${ilMonth}-${ilDay}T${String(ilHour).padStart(2,'0')}:${String(ilMin).padStart(2,'0')}`;

  console.log(`⏱️ Scheduler tick — Israel time: ${israelDateTimeStr}`);

  for (const [mac, sched] of Object.entries(autoRebootSchedules)) {
    if (!sched.enabled) continue;

    let shouldReboot = false;

    if (sched.type === 'once') {
      const schedDT = (sched.onceDateTime || '').slice(0, 16);
      console.log(`🔍 Once check: sched=${schedDT} now=${israelDateTimeStr}`);
      if (schedDT && israelDateTimeStr === schedDT) shouldReboot = true;
    } else {
      const [schedH, schedM] = (sched.israelTime || `${sched.israelHour || 3}:00`).split(':').map(Number);
      if (schedH === ilHour && schedM === ilMin) {
        const days = Array.isArray(sched.days) ? sched.days : [];
        const todayDOW = il.getUTCDay(); // 0=Sun
        if (days.length === 0 || days.includes(todayDOW)) shouldReboot = true;
      }
    }

    if (!shouldReboot) continue;

    try {
      console.log(`🔄 Auto-reboot: ${mac}`);
      const auth = await getAuthToken('auto-reboot:' + mac);
      const macData = await searchMac(auth, mac);
      const macList = macData?.result?.elements || macData?.result?.list || [];
      const macEntry = macList[0];
      if (!macEntry) { console.log(`⚠️ Auto-reboot: ${mac} not found`); continue; }

      const communityId = macEntry.usedCommunityId || macEntry.communityId;
      const deviceData = await getDeviceByMac(auth, mac, communityId);
      const deviceList = deviceData?.result?.elements || deviceData?.result?.list || [];
      const deviceEntry = deviceList[0];
      if (!deviceEntry) { console.log(`⚠️ Auto-reboot: device not found for ${mac}`); continue; }

      const headers = {
        Authorization: auth.token, AppId: APP_ID, Version: '1.0', Apiversion: '1.0',
        Language: 'en', 'Community-Id': communityId, 'Customer-Id': auth.customerId,
        EmployeeAccountId: auth.employeeAccountId, RequestId: crypto.randomUUID(),
        'User-Agent': 'Mozilla/5.0', Accept: 'application/json',
        'Content-Type': 'application/json; charset=UTF-8',
      };
      await axios.post(`${NEXHOME_BASE}/api/employees/publics/devices/${deviceEntry.id}:reboot`, {}, { headers, timeout: 15000 });

      autoRebootSchedules[mac].lastReboot = now.toISOString();
      if (sched.type === 'once') autoRebootSchedules[mac].enabled = false;
      await require('./db').saveAutoRebootSchedules(autoRebootSchedules);
      console.log(`✅ Auto-reboot success: ${mac}`);
    } catch (err) {
      console.error(`❌ Auto-reboot failed for ${mac}:`, err.message);
    }
  }
}, 60 * 1000);

// GET all schedules
app.get('/api/manager/auto-reboot', async (req, res) => {
  res.json({ success: true, schedules: autoRebootSchedules });
});

// SET schedule for a MAC
app.post('/api/manager/auto-reboot', async (req, res) => {
  const { mac, type, intervalDays, hour, minute, israelTime, enabled, onceDateTime } = req.body;
  if (!mac) return res.status(400).json({ success: false, error: 'MAC required' });

  const cleanMac = mac.replace(/[:\-\s]/g, '').toUpperCase();

  if (type === 'once') {
    autoRebootSchedules[cleanMac] = {
      type: 'once',
      onceDateTime,
      hour: parseInt(hour) || 0,
      enabled: true,
      lastReboot: autoRebootSchedules[cleanMac]?.lastReboot || null,
    };
  } else {
    const { days } = req.body;
    autoRebootSchedules[cleanMac] = {
      type: 'recurring',
      days: Array.isArray(days) ? days : [],
      hour: parseInt(hour) || 3,
      minute: parseInt(minute) || 0,
      israelTime: israelTime || '03:00',
      enabled: enabled !== false,
      lastReboot: autoRebootSchedules[cleanMac]?.lastReboot || null,
    };
  }

  try {
    await require('./db').saveAutoRebootSchedules(autoRebootSchedules);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// DELETE schedule for a MAC
app.delete('/api/manager/auto-reboot/:mac', async (req, res) => {
  const cleanMac = req.params.mac.replace(/[:\-\s]/g, '').toUpperCase();
  delete autoRebootSchedules[cleanMac];
  try {
    await require('./db').saveAutoRebootSchedules(autoRebootSchedules);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Installer login
app.post('/api/installer/login', loginLimiter, async (req, res) => {
  const { phoneNumber, password, isManagerAccess } = req.body;
  const ip = req.headers['x-forwarded-for']?.split(',')[0] || req.ip;
  const result = await db.loginInstaller(phoneNumber, password, isManagerAccess === true);
  if (result.success) {
    result.data.ip = req.ip;
    await logActivity({ phoneNumber, action: 'login', mac: null, details: { ip, isManagerAccess: !!isManagerAccess }, success: true });
  } else {
    await logActivity({ phoneNumber: phoneNumber || 'unknown', action: 'login_failed', mac: null, details: { ip, isManagerAccess: !!isManagerAccess }, success: false });
  }
  res.status(result.success ? 200 : 401).json(result); // 401 so the rate limiter counts failed attempts
});

// ==================== INSTALLER REBOOT ====================
app.post('/api/installer/reboot', async (req, res) => {
  const { mac } = req.body;
  if (!mac) return res.status(400).json({ success: false, error: 'MAC required' });
  const cleanMac = mac.replace(/[:\-\s]/g, '').toUpperCase();
  try {
    const auth = await getAuthToken('installer-reboot');
    const macData = await searchMac(auth, cleanMac);
    const macList = macData?.result?.elements || macData?.result?.list || [];
    const macEntry = macList[0];
    if (!macEntry) return res.json({ success: false, error: 'MAC not found in NEXhome' });
    const communityId = macEntry.usedCommunityId || macEntry.communityId;
    const deviceData = await getDeviceByMac(auth, cleanMac, communityId);
    const deviceList = deviceData?.result?.elements || deviceData?.result?.list || [];
    const deviceEntry = deviceList[0];
    if (!deviceEntry) return res.json({ success: false, error: 'Device not found' });
    const headers = {
      Authorization: auth.token, AppId: APP_ID, Version: '1.0', Apiversion: '1.0',
      Language: 'en', 'Community-Id': communityId, 'Customer-Id': auth.customerId,
      EmployeeAccountId: auth.employeeAccountId, RequestId: crypto.randomUUID(),
      'User-Agent': 'Mozilla/5.0', Accept: 'application/json',
      'Content-Type': 'application/json; charset=UTF-8',
    };
    await axios.post(`${NEXHOME_BASE}/api/employees/publics/devices/${deviceEntry.id}:reboot`, {}, { headers, timeout: 15000 });
    await logActivity({ phoneNumber: req.body.installerPhone || 'unknown', action: 'reboot', mac: cleanMac, details: { source: 'installer' }, success: true });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});






// Update account type (installer / committee)
app.post('/api/manager/installers/:phoneNumber/account-type', async (req, res) => {
  try {
    const { phoneNumber } = req.params;
    const { accountType } = req.body;
    if (!['installer', 'committee'].includes(accountType))
      return res.status(400).json({ success: false, error: 'Invalid type' });
    await db.updateAccountType(phoneNumber, accountType);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


// ==================== MERGE ACCOUNTS ====================
app.post('/api/manager/installers/merge', async (req, res) => {
  try {
    const { primaryPhone, secondaryPhone } = req.body;
    if (!primaryPhone || !secondaryPhone)
      return res.status(400).json({ success: false, error: 'Both phone numbers required' });
    if (primaryPhone === secondaryPhone)
      return res.status(400).json({ success: false, error: 'Cannot merge same account' });
    const result = await db.mergeInstallers(primaryPhone, secondaryPhone);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Update installer name / voipbell account
app.post('/api/manager/installers/:phoneNumber/info', async (req, res) => {
  try {
    const { phoneNumber } = req.params;
    const { installerName, voipbellAccount } = req.body;
    await db.updateInstallerInfo(phoneNumber, { installerName, voipbellAccount });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== RELAY TOGGLE (Always On) ====================
const http = require('http');
const { exec } = require('child_process');

function curlPost(host, port, path, body) {
  return new Promise((resolve, reject) => {
    const bodyStr = JSON.stringify(body);
    // Escape single quotes in body for shell safety
    const safeBody = bodyStr.replace(/'/g, "'\''");
    const url = `http://${host}:${port}${path}`;
    const cmd = [
      'curl', '-s', '--max-time', '12',
      '-X', 'POST',
      '-H', `'Accept: application/json, text/plain, */*'`,
      '-H', `'Content-Type: application/json;charset=UTF-8'`,
      '-H', `'Origin: http://${host}:${port}'`,
      '-H', `'Referer: http://${host}:${port}/'`,
      '-H', `'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36'`,
      '-H', `'Connection: keep-alive'`,
      `--data '${safeBody}'`,
      `'${url}'`
    ].join(' ');

    exec(cmd, { timeout: 15000 }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(error.message || stderr));
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch(e) {
        resolve({ status: 'OK' }); // panel may return non-JSON on success
      }
    });
  });
}

function panelHttpGet(host, port, path) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: host,
      port: port,
      path: path,
      method: 'GET',
      agent: new http.Agent({ keepAlive: false }),
      headers: {
        'Accept': 'application/json, text/plain, */*',
        'Accept-Encoding': 'gzip, deflate',
        'Host': `${host}:${port}`,
        'Referer': `http://${host}:${port}/`,
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36',
        'Connection': 'keep-alive',
      },
    };
    const req = http.request(options, (panelRes) => {
      let data = '';
      panelRes.on('data', chunk => data += chunk);
      panelRes.on('end', () => {
        try { resolve(JSON.parse(data)); } catch(e) { reject(new Error('Invalid JSON: ' + data.slice(0,100))); }
      });
    });
    req.on('error', reject);
    req.setTimeout(10000, () => { req.destroy(new Error('timeout')); });
    req.end();
  });
}

function panelHttpPost(host, port, path, body) {
  return new Promise((resolve, reject) => {
    const bodyStr = JSON.stringify(body);
    const bodyBuf = Buffer.from(bodyStr, 'utf8');
    const options = {
      hostname: host,
      port: port,
      path: path,
      method: 'POST',
      agent: new http.Agent({ keepAlive: false }),
      headers: {
        'Accept': 'application/json, text/plain, */*',
        'Accept-Encoding': 'gzip, deflate',
        'Accept-Language': 'he-IL,he;q=0.9,en-US;q=0.8,en;q=0.7',
        'Content-Type': 'application/json;charset=UTF-8',
        'Content-Length': bodyBuf.length,
        'Host': `${host}:${port}`,
        'Origin': `http://${host}:${port}`,
        'Referer': `http://${host}:${port}/`,
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36',
        'Connection': 'keep-alive',
      },
    };
    const req = http.request(options, (panelRes) => {
      // Handle gzip if needed
      let chunks = [];
      panelRes.on('data', chunk => chunks.push(chunk));
      panelRes.on('end', () => {
        const data = Buffer.concat(chunks).toString('utf8');
        try { resolve(JSON.parse(data)); } catch(e) { resolve({ status: 'OK' }); }
      });
    });
    req.on('error', reject);
    req.setTimeout(12000, () => { req.destroy(new Error('timeout')); });
    req.write(bodyBuf);
    req.end();
  });
}

// Helper: make panel HTTP request with shared agent
function panelReq(agent, host, port, method, path, body, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const panelOrigin = `http://${host}:${port}`;
    const bodyStr = body ? JSON.stringify(body) : null;
    const bodyBuf = bodyStr ? Buffer.from(bodyStr, 'utf8') : null;
    const options = {
      hostname: host, port, path, method,
      agent,
      headers: {
        'Accept': 'application/json, text/plain, */*',
        'Content-Type': 'application/json;charset=UTF-8',
        'Connection': 'keep-alive',
        'Origin': panelOrigin,
        'Referer': `${panelOrigin}/`,
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        ...(bodyBuf ? { 'Content-Length': bodyBuf.length } : {}),
        ...extraHeaders,
      },
    };
    const req = http.request(options, (panelRes) => {
      let chunks = [];
      panelRes.on('data', chunk => chunks.push(chunk));
      panelRes.on('end', () => {
        const data = Buffer.concat(chunks).toString('utf8');
        try { resolve(JSON.parse(data)); } catch(e) { resolve({ raw: data, status: 'OK' }); }
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => { req.destroy(new Error('timeout')); });
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

// Helper: relay POST via curl with body in temp file (bypasses Node HTTP issues with NexHome tunnel)
function relayPostViaCurl(host, port, path, body, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const fs = require('fs');
    const os = require('os');
    const tmpFile = require('path').join(os.tmpdir(), `relay_${Date.now()}.json`);
    fs.writeFileSync(tmpFile, JSON.stringify(body));

    const panelOrigin = `http://${host}:${port}`;
    const headerArgs = [
      `-H "Accept: application/json, text/plain, */*"`,
      `-H "Accept-Encoding: gzip, deflate"`,
      `-H "Accept-Language: he-IL,he;q=0.9,en-US;q=0.8,en;q=0.7"`,
      `-H "Content-Type: application/json;charset=UTF-8"`,
      `-H "Connection: keep-alive"`,
      `-H "Origin: ${panelOrigin}"`,
      `-H "Referer: ${panelOrigin}/"`,
      `-H "User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36"`,
    ];
    if (extraHeaders.Authorization) {
      headerArgs.push(`-H "Authorization: ${extraHeaders.Authorization}"`);
    }

    const cmd = `curl -s --max-time 15 -X POST ${headerArgs.join(' ')} --data @${tmpFile} "http://${host}:${port}${path}"`;
    console.log(`🌀 curl relay POST to ${host}:${port}${path}`);

    require('child_process').exec(cmd, { maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      fs.unlink(tmpFile, () => {});
      if (err) { reject(new Error(err.message || stderr)); return; }
      try { resolve(JSON.parse(stdout)); } catch(e) { resolve({ status: 'OK', raw: stdout }); }
    });
  });
}

app.post('/api/installer/relay-toggle', async (req, res) => {
  const { panelAddress, relayList: clientRelayList, relayCount: clientRelayCount } = req.body;
  if (!panelAddress) return res.status(400).json({ success: false, error: 'panelAddress required' });

  try {
    const [host, portStr] = panelAddress.split(':');
    const port = parseInt(portStr) || 80;
    console.log(`🔄 relay-toggle START host=${host} port=${port} hasCache=${!!(clientRelayList?.length)}`);

    // Shared keepAlive agent — all requests reuse the same TCP connection
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });

    // Step 1: Login with shared agent
    let token = null;
    try {
      console.log('🔑 Logging in to panel...');
      const loginRes = await panelReq(agent, host, port, 'POST', '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
      token = loginRes?.data?.token || null;
      console.log(`🔑 Login result: ${token ? 'got token ✅' : 'no token'}`);
    } catch(loginErr) {
      console.log('🔑 Login failed (continuing):', loginErr.message);
    }

    const authHeaders = token ? { Authorization: `Bearer ${token}` } : {};

    // Step 2: Get relay config (use cache if available)
    let relayList, relayCount;
    if (clientRelayList && clientRelayList.length > 0) {
      relayList = clientRelayList;
      relayCount = clientRelayCount || clientRelayList.length;
      console.log(`📋 Using cached relay config (${relayList.length} relays) — skipping GET`);
    } else {
      console.log('📡 Fetching relay config...');
      const getData = await panelReq(agent, host, port, 'GET', '/api/v1/configurations/relayfunction/relay1', null, authHeaders);
      const relayData = getData?.data;
      if (!relayData) return res.json({ success: false, error: `Could not read relay config` });
      relayList = relayData.relay_list || [];
      relayCount = relayData.relay_count;
    }

    const relay1 = relayList.find(r => r.relay_id === 'relay1');
    if (!relay1) return res.json({ success: false, error: 'relay1 not found' });

    const currentMode = relay1.relay_mode;
    const newMode     = currentMode === 'alwayson' ? 'normal' : 'alwayson';

    const updatedRelayList = relayList.map(r =>
      r.relay_id === 'relay1' ? { ...r, relay_mode: newMode } : r
    );
    const postBody = { relay_count: relayCount, relay_list: updatedRelayList, relay_changed_pub: 'disable' };

    // Small delay after login before POST
    await new Promise(resolve => setTimeout(resolve, 300));

    // Do NOT send Authorization header with relay POST — NexHome tunnel intercepts and rejects panel JWT
    // Browser succeeds without it — tunnel handles session auth internally
    console.log(`📤 POSTing relay via curl: ${currentMode} → ${newMode}, ${updatedRelayList.length} relays (no auth header)`);
    const postData = await relayPostViaCurl(host, port, '/api/v1/configurations/relayfunction', postBody, {});
    console.log(`📥 POST result:`, JSON.stringify(postData).slice(0, 200));

    if (postData?.status && postData.status !== 'OK') {
      return res.json({ success: false, error: `Panel rejected: ${postData.status}` });
    }

    agent.destroy();
    await logActivity({ phoneNumber: req.body.installerPhone || 'unknown', action: 'relay_toggle', mac: req.body.mac || null, details: { previousMode: currentMode, newMode }, success: true });
    res.json({ success: true, previousMode: currentMode, newMode });
  } catch (err) {
    console.error('Relay toggle error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/installer/relay-status', async (req, res) => {
  const { panelAddress, installerPhone } = req.query;
  if (!panelAddress) return res.status(400).json({ success: false, error: 'panelAddress required' });
  try {
    const [host, portStr] = panelAddress.split(':');
    const port = parseInt(portStr) || 80;
    let token = null;
    try {
      const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
      token = loginRes?.data?.token || null;
    } catch(e) {}
    const authHeaders = token ? { Authorization: `Bearer ${token}` } : {};
    const getData = await panelHttpGetWithHeaders(host, port, '/api/v1/configurations/relayfunction/relay1', authHeaders);
    const relayData = getData?.data;
    const relay1 = (relayData?.relay_list || []).find(r => r.relay_id === 'relay1');
    // Return full config so toggle can skip the GET step
    if (installerPhone) {
      await logActivity({ phoneNumber: installerPhone, action: 'relay_status', mac: panelAddress?.split(':')[0] || null, details: { mode: relay1?.relay_mode }, success: true });
    }
    res.json({
      success: true,
      mode: relay1?.relay_mode || 'unknown',
      relayCount: relayData?.relay_count,
      relayList: relayData?.relay_list || [],
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== MAC MAINTENANCE (browser-run tools) ====================
// Same MAC can live on several accounts, each with its OWN copy of the details.
// These two routes replace the standalone maintenance scripts so they can be run
// from the browser against the live deployment.

const MAC_DETAIL_FIELDS = [
  'address', 'city', 'notes', 'purchaseDate', 'startDate',
  'technicianName', 'technicianPhone', 'supplierName',
  'committeeName', 'committeePhone',
  'annualFee', 'licensesPurchased', 'panelType', 'voipbellAccount',
];
// NOTE: description / descriptionInstaller / descriptionCommittee are deliberately
// NOT synced across accounts — each account keeps its own (installer vs committee).

const macFieldEmpty = v => v === undefined || v === null || String(v).trim() === '';
const macRichness = m => MAC_DETAIL_FIELDS.filter(f => !macFieldEmpty(m[f])).length;

// READ-ONLY: list MACs that are clearly in use but have no description
app.get('/api/manager/audit-macs', async (req, res) => {
  try {
    const database = await require('./db').connectDB();
    const adminUser = process.env.ADMIN_USER || 'admin';
    const all = await database.collection('installers')
      .find({ phoneNumber: { $ne: adminUser } }).sort({ createdAt: 1 }).toArray();

    const contentFields = MAC_DETAIL_FIELDS.filter(f => f !== 'description' && f !== 'panelType');
    const missing = [];
    let totalMacs = 0, withDescription = 0;

    for (const inst of all) {
      for (const m of (inst.macAddresses || [])) {
        totalMacs++;
        if (!macFieldEmpty(m.description)) { withDescription++; continue; }
        const filled = contentFields.filter(f => !macFieldEmpty(m[f]));
        if (filled.length >= 2) {
          missing.push({
            phoneNumber: inst.phoneNumber,
            name: inst.installerName || '',
            accountType: inst.accountType || 'installer',
            mac: m.mac,
            address: m.address || '',
            city: m.city || '',
            notes: m.notes || '',
          });
        }
      }
    }

    res.json({
      success: true,
      summary: { accounts: all.length, totalMacs, withDescription, missingDescription: missing.length },
      missing,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Fill EMPTY fields on a MAC copy from the richest copy of the same MAC on another
// account. Never overwrites a field that has content, never deletes.
// Dry run by default — add &apply=1 to actually write.
app.get('/api/manager/sync-mac-details', async (req, res) => {
  try {
    const { username, password, apply, phone } = req.query;
    if (username !== process.env.ADMIN_USER || password !== process.env.ADMIN_PASS) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }
    const doWrite = apply === '1' || apply === 'true';

    const database = await require('./db').connectDB();
    const col = database.collection('installers');
    const adminUser = process.env.ADMIN_USER || 'admin';
    const all = await col.find({ phoneNumber: { $ne: adminUser } }).toArray();

    // Best-known copy of each MAC across all accounts
    const best = new Map();
    for (const inst of all) {
      for (const m of (inst.macAddresses || [])) {
        if (!m.mac) continue;
        const cur = best.get(m.mac);
        if (!cur || macRichness(m) > macRichness(cur.entry)) {
          best.set(m.mac, { entry: m, phoneNumber: inst.phoneNumber });
        }
      }
    }

    const plan = [];
    let fieldsFilled = 0, accountsChanged = 0;

    for (const inst of all) {
      if (phone && inst.phoneNumber !== phone) continue;
      const macs = inst.macAddresses || [];
      let changed = false;

      for (const m of macs) {
        const src = best.get(m.mac);
        if (!src || src.phoneNumber === inst.phoneNumber) continue;

        const filled = {};
        for (const f of MAC_DETAIL_FIELDS) {
          if (macFieldEmpty(m[f]) && !macFieldEmpty(src.entry[f])) {
            filled[f] = src.entry[f];
            if (doWrite) m[f] = src.entry[f];
            fieldsFilled++;
          }
        }
        if (Object.keys(filled).length) {
          changed = true;
          plan.push({ account: inst.phoneNumber, name: inst.installerName || '', mac: m.mac, from: src.phoneNumber, fields: filled });
        }
      }

      if (changed) {
        accountsChanged++;
        if (doWrite) {
          await db.snapshotMacs(inst.phoneNumber, macs, 'sync-mac-details');
          await col.updateOne({ phoneNumber: inst.phoneNumber }, { $set: { macAddresses: macs } });
        }
      }
    }

    console.log(`🔗 sync-mac-details (${doWrite ? 'APPLIED' : 'dry run'}): ${accountsChanged} accounts, ${plan.length} MACs, ${fieldsFilled} fields`);
    res.json({
      success: true,
      applied: doWrite,
      summary: { accountsChanged, macsChanged: plan.length, fieldsFilled },
      plan,
      hint: doWrite ? 'Changes written. Previous state saved in mac_history.' : 'Dry run only — add &apply=1 to write.',
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== MAC HISTORY (safety net) ====================
// Every write to macAddresses is snapshotted first. These routes let the manager
// see the previous versions and roll back if something got wiped.

app.get('/api/manager/mac-history/:phoneNumber', async (req, res) => {
  try {
    const history = await db.getMacHistory(req.params.phoneNumber, 30);
    res.json({
      success: true,
      history: history.map(h => ({
        id: h._id,
        at: h.at,
        reason: h.reason,
        macCount: (h.macAddresses || []).length,
        macAddresses: h.macAddresses,
      })),
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/manager/mac-history/:phoneNumber/restore', async (req, res) => {
  try {
    const { username, password, snapshotId } = req.body;
    if (username !== process.env.ADMIN_USER || password !== process.env.ADMIN_PASS) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }
    if (!snapshotId) return res.status(400).json({ success: false, error: 'snapshotId required' });

    const { ObjectId } = require('mongodb');
    const database = await require('./db').connectDB();
    const snap = await database.collection('mac_history').findOne({ _id: new ObjectId(snapshotId) });
    if (!snap) return res.json({ success: false, error: 'Snapshot not found' });
    if (snap.phoneNumber !== req.params.phoneNumber) {
      return res.json({ success: false, error: 'Snapshot belongs to a different account' });
    }

    // Snapshot the CURRENT state before rolling back, so a restore is itself undoable
    const current = await database.collection('installers').findOne({ phoneNumber: req.params.phoneNumber });
    await db.snapshotMacs(req.params.phoneNumber, current?.macAddresses || [], 'before-restore');

    await database.collection('installers').updateOne(
      { phoneNumber: req.params.phoneNumber },
      { $set: { macAddresses: snap.macAddresses } }
    );

    console.log(`♻️ MAC restore: ${req.params.phoneNumber} ← snapshot ${snapshotId} (${snap.at})`);
    res.json({ success: true, restored: (snap.macAddresses || []).length, at: snap.at });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== PANEL HISTORY (unlock records) ====================
app.post('/api/installer/panel-history', async (req, res) => {
  const { panelAddress, pageNum = 1, pageSize = 20, installerPhone } = req.body;
  if (!panelAddress) return res.status(400).json({ success: false, error: 'panelAddress required' });
  try {
    const [host, portStr] = panelAddress.split(':');
    const port = parseInt(portStr) || 80;

    let token = null;
    try {
      const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
      token = loginRes?.data?.token || null;
    } catch(e) {}
    if (!token) return res.json({ success: false, error: 'Panel login failed' });

    const data = await panelHttpGetWithHeaders(host, port,
      `/api/v1/records/unlock?page_num=${parseInt(pageNum)}&page_size=${parseInt(pageSize)}&type=&label=`,
      { Authorization: 'Bearer ' + token });

    const list = (data?.data?.list || []).map(r => ({
      id: r.id,
      name: (r.access_label || '').trim(),
      type: r.access_type,        // face | card | password
      door: r.relay || '',        // '1' / ''
      time: r.unlock_time,        // ms timestamp
      status: r.status,           // success | failure
      content: r.access_content || '',
    }));

    if (parseInt(pageNum) === 1 && installerPhone) {
      await logActivity({ phoneNumber: installerPhone, action: 'panel_history', mac: panelAddress, details: { total: data?.data?.total }, success: true });
    }

    res.json({ success: true, records: list, total: data?.data?.total || 0, pageNum: parseInt(pageNum) });
  } catch (err) {
    console.error('Panel history error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Search panel history for a specific day (panel API has no date filter — we page until past the day)
app.post('/api/installer/panel-history-date', async (req, res) => {
  const { panelAddress, date, installerPhone } = req.body; // date = 'YYYY-MM-DD' (Israel local day)
  if (!panelAddress || !date) return res.status(400).json({ success: false, error: 'panelAddress and date required' });
  try {
    const [host, portStr] = panelAddress.split(':');
    const port = parseInt(portStr) || 80;

    let token = null;
    try {
      const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
      token = loginRes?.data?.token || null;
    } catch(e) {}
    if (!token) return res.json({ success: false, error: 'Panel login failed' });

    // Israel-day boundaries in UTC ms (DST-aware, same logic as temp-code)
    const [y, m, d] = date.split('-').map(Number);
    const probe = new Date(Date.UTC(y, m - 1, d, 12));
    const year = probe.getUTCFullYear();
    const marchEnd = new Date(Date.UTC(year, 2, 31));
    while (marchEnd.getUTCDay() !== 5) marchEnd.setUTCDate(marchEnd.getUTCDate() - 1);
    const octEnd = new Date(Date.UTC(year, 9, 31));
    while (octEnd.getUTCDay() !== 0) octEnd.setUTCDate(octEnd.getUTCDate() - 1);
    const offsetHours = (probe >= marchEnd && probe < octEnd) ? 3 : 2;
    const dayStart = Date.UTC(y, m - 1, d) - offsetHours * 3600000;
    const dayEnd = dayStart + 86400000;

    const matches = [];
    let pageNum = 1;
    const pageSize = 100;
    while (pageNum <= 30) { // safety cap: 3,000 records
      const data = await panelHttpGetWithHeaders(host, port,
        `/api/v1/records/unlock?page_num=${pageNum}&page_size=${pageSize}&type=&label=`,
        { Authorization: 'Bearer ' + token });
      const list = data?.data?.list || [];
      if (!list.length) break;

      for (const r of list) {
        if (r.unlock_time >= dayStart && r.unlock_time < dayEnd) {
          matches.push({
            id: r.id,
            name: (r.access_label || '').trim(),
            type: r.access_type,
            door: r.relay || '',
            time: r.unlock_time,
            status: r.status,
            content: r.access_content || '',
          });
        }
      }

      // Records are newest-first: if the oldest record on this page is before dayStart, stop
      const oldest = list[list.length - 1]?.unlock_time || 0;
      if (oldest < dayStart) break;
      if (list.length < pageSize) break;
      pageNum++;
    }

    await logActivity({ phoneNumber: installerPhone || 'unknown', action: 'panel_history', mac: panelAddress, details: { date, found: matches.length }, success: true });
    res.json({ success: true, records: matches, total: matches.length, date });
  } catch (err) {
    console.error('Panel history date error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== BLOCK USER (temporarily remove a face from the panel) ====================
// Flow: search face by name on the panel → save its photo to Cloudinary → delete from panel.
// Unblock: re-upload the saved photo back to the panel and remove the block record.

// Search faces on the panel by name (for the block picker)
app.post('/api/installer/block-user/search', async (req, res) => {
  const { panelAddress, name } = req.body;
  if (!panelAddress || !name) return res.status(400).json({ success: false, error: 'panelAddress and name required' });
  try {
    const [host, portStr] = panelAddress.split(':');
    const port = parseInt(portStr) || 80;

    let token = null;
    try {
      const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
      token = loginRes?.data?.token || null;
    } catch(e) {}
    if (!token) return res.json({ success: false, error: 'Panel login failed' });

    const all = await getAllPanelFaces(host, port, token);
    const q = name.trim().toLowerCase();
    const matches = all
      .filter(f => (f.label || '').toLowerCase().includes(q))
      .map(f => ({
        id: f.id,
        name: f.label || '',
        photoUrl: `http://${host}:${port}/api/v1/access/image/${f.id}.jpg?id=${f.id}`,
      }));

    res.json({ success: true, matches, total: matches.length });
  } catch (err) {
    console.error('block-user search error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Block a specific face: save photo to Cloudinary, then delete from panel
app.post('/api/installer/block-user', async (req, res) => {
  const { panelAddress, faceId, name, installerPhone, mac } = req.body;
  if (!panelAddress || !faceId) return res.status(400).json({ success: false, error: 'panelAddress and faceId required' });
  const macKey = (mac || '').replace(/[:\-\s]/g, '').toUpperCase();
  try {
    const [host, portStr] = panelAddress.split(':');
    const port = parseInt(portStr) || 80;

    let token = null;
    try {
      const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
      token = loginRes?.data?.token || null;
    } catch(e) {}
    if (!token) return res.json({ success: false, error: 'Panel login failed' });

    // 1) Download the face image from the panel to a temp file
    const fs = require('fs'); const os = require('os'); const path = require('path');
    const tmpImg = path.join(os.tmpdir(), `block_${Date.now()}.jpg`);
    const imgUrl = `http://${host}:${port}/api/v1/access/image/${faceId}.jpg?id=${faceId}`;
    const dlCmd = `curl -s --max-time 20 -H "Authorization: Bearer ${token}" "${imgUrl}" -o "${tmpImg}"`;
    await new Promise((resolve, reject) => {
      exec(dlCmd, { maxBuffer: 8 * 1024 * 1024 }, (err) => err ? reject(new Error('image download failed')) : resolve());
    });
    if (!fs.existsSync(tmpImg) || fs.statSync(tmpImg).size < 500) {
      try { fs.unlinkSync(tmpImg); } catch(e) {}
      return res.json({ success: false, error: 'Could not fetch face image from panel' });
    }

    // 2) Upload that image to Cloudinary (so unblock can restore it later)
    const uploadRes = await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        { folder: 'genesistracer-blocked', resource_type: 'image' },
        (error, result) => error ? reject(error) : resolve(result)
      );
      fs.createReadStream(tmpImg).pipe(stream);
    });
    fs.unlink(tmpImg, () => {});

    // 3) Record the block FIRST — so the info is saved no matter what the panel does
    const database = await require('./db').connectDB();
    const blockDoc = await database.collection('blocked_users').insertOne({
      panelAddress,
      mac: macKey,
      name: name || '',
      photoUrl: uploadRes.secure_url,
      blockedAt: new Date(),
      blockedBy: installerPhone || 'unknown',
      panelDeleteOk: false, // updated below once we confirm the panel removed it
    });
    await database.collection('block_history').insertOne({
      panelAddress, mac: macKey,
      name: name || '', action: 'block', at: new Date(), by: installerPhone || 'unknown',
    });
    await logActivity({ phoneNumber: installerPhone || 'unknown', action: 'block_user', mac: panelAddress, details: { name }, success: true });
    console.log(`🚫 Block recorded: ${name} on ${panelAddress}`);

    // 4) Delete the face from the panel + verify
    let panelDeleteOk = false;
    let panelWarning = null;
    try {
      await deleteFaceFromPanel(host, port, token, faceId);
      const afterDelete = await getAllPanelFaces(host, port, token);
      panelDeleteOk = !afterDelete.some(f => String(f.id) === String(faceId));
      if (!panelDeleteOk) panelWarning = 'הפנים נשמרו ברשימה אך הפנל עדיין לא מחק אותם — נסה שוב או בצע ריסט';
    } catch (delErr) {
      panelWarning = 'הפנים נשמרו ברשימה אך המחיקה מהפנל נכשלה: ' + delErr.message;
      console.error('block delete failed:', delErr.message);
    }
    if (panelDeleteOk) {
      await database.collection('blocked_users').updateOne({ _id: blockDoc.insertedId }, { $set: { panelDeleteOk: true } });
    }

    // Optional: reboot the panel so the recognition engine reloads immediately
    if (req.body.reboot) {
      try {
        const cleanMac = panelAddress.split(':')[0].replace(/[:\-\s]/g, '').toUpperCase();
        const auth = await getAuthToken('block-reboot');
        const macData = await searchMac(auth, cleanMac);
        const macList = macData?.result?.elements || macData?.result?.list || [];
        const macEntry = macList[0];
        if (macEntry) {
          const communityId = macEntry.usedCommunityId || macEntry.communityId;
          const deviceData = await getDeviceByMac(auth, cleanMac, communityId);
          const deviceEntry = (deviceData?.result?.elements || deviceData?.result?.list || [])[0];
          if (deviceEntry) {
            const headers = {
              Authorization: auth.token, AppId: APP_ID, Version: '1.0', Apiversion: '1.0',
              Language: 'en', 'Community-Id': communityId, 'Customer-Id': auth.customerId,
              EmployeeAccountId: auth.employeeAccountId, RequestId: crypto.randomUUID(),
              'User-Agent': 'Mozilla/5.0', Accept: 'application/json',
              'Content-Type': 'application/json; charset=UTF-8',
            };
            await axios.post(`${NEXHOME_BASE}/api/employees/publics/devices/${deviceEntry.id}:reboot`, {}, { headers, timeout: 15000 });
            console.log(`🔄 Panel rebooted after block: ${cleanMac}`);
          }
        }
      } catch (rebootErr) {
        console.error('post-block reboot failed (non-fatal):', rebootErr.message);
      }
    }
    res.json({ success: true, name, panelDeleteOk, warning: panelWarning });
  } catch (err) {
    console.error('block-user error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// List blocked users for a panel
app.get('/api/installer/block-user', async (req, res) => {
  const { panelAddress, mac } = req.query;
  const macKey = (mac || '').replace(/[:\-\s]/g, '').toUpperCase();
  const ip = (panelAddress || '').split(':')[0];
  if (!macKey && !ip) return res.status(400).json({ success: false, error: 'mac or panelAddress required' });
  try {
    const database = await require('./db').connectDB();
    // Match new records (stored by MAC) and legacy records (stored by IP) for the same panel
    const orKeys = [macKey, ip].filter(Boolean);
    const list = await database.collection('blocked_users')
      .find({ mac: { $in: orKeys } }).sort({ blockedAt: -1 }).toArray();
    res.json({
      success: true,
      blocked: list.map(b => ({ id: b._id, name: b.name, photoUrl: b.photoUrl, blockedAt: b.blockedAt, panelDeleteOk: b.panelDeleteOk !== false })),
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Unblock: re-upload the saved face back to the panel, then remove the block record
app.post('/api/installer/block-user/:blockId/unblock', async (req, res) => {
  const { panelAddress, installerPhone } = req.body;
  const { blockId } = req.params;
  if (!panelAddress) return res.status(400).json({ success: false, error: 'panelAddress required' });
  try {
    const { ObjectId } = require('mongodb');
    const database = await require('./db').connectDB();
    const rec = await database.collection('blocked_users').findOne({ _id: new ObjectId(blockId) });
    if (!rec) return res.json({ success: false, error: 'Block record not found' });

    const [host, portStr] = panelAddress.split(':');
    const port = parseInt(portStr) || 80;

    let token = null;
    try {
      const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
      token = loginRes?.data?.token || null;
    } catch(e) {}
    if (!token) return res.json({ success: false, error: 'Panel login failed' });

    // Re-upload the saved photo to the panel (reuses the face upload helper)
    await uploadFaceToPanel(host, port, token, rec.name, rec.photoUrl);

    // Remove the block record
    await database.collection('blocked_users').deleteOne({ _id: new ObjectId(blockId) });

    console.log(`✅ Unblocked: ${rec.name} on ${panelAddress}`);
    await database.collection('block_history').insertOne({
      panelAddress, mac: rec.mac || (panelAddress.split(':')[0]),
      name: rec.name || '', action: 'unblock', at: new Date(), by: installerPhone || 'unknown',
    });
    await logActivity({ phoneNumber: installerPhone || 'unknown', action: 'unblock_user', mac: rec.mac || panelAddress, details: { name: rec.name }, success: true });
    res.json({ success: true, name: rec.name });
  } catch (err) {
    console.error('unblock error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Delete a block record entirely (cleanup — does NOT re-upload to panel)
app.delete('/api/installer/block-user/:blockId', async (req, res) => {
  const { blockId } = req.params;
  try {
    const { ObjectId } = require('mongodb');
    const database = await require('./db').connectDB();
    const rec = await database.collection('blocked_users').findOne({ _id: new ObjectId(blockId) });
    if (rec && rec.photoUrl) {
      // best-effort remove the saved photo from Cloudinary
      try {
        const m = rec.photoUrl.match(/genesistracer-blocked\/([^./]+)/);
        if (m) await cloudinary.uploader.destroy('genesistracer-blocked/' + m[1]);
      } catch(e) {}
    }
    await database.collection('blocked_users').deleteOne({ _id: new ObjectId(blockId) });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Block/unblock history for a panel (newest first)
app.get('/api/installer/block-history', async (req, res) => {
  const { panelAddress, mac } = req.query;
  const macKey = (mac || '').replace(/[:\-\s]/g, '').toUpperCase();
  const ip = (panelAddress || '').split(':')[0];
  if (!macKey && !ip) return res.status(400).json({ success: false, error: 'mac or panelAddress required' });
  try {
    const database = await require('./db').connectDB();
    const orKeys = [macKey, ip].filter(Boolean);
    const list = await database.collection('block_history')
      .find({ mac: { $in: orKeys } }).sort({ at: -1 }).limit(100).toArray();
    res.json({
      success: true,
      history: list.map(h => ({ name: h.name, action: h.action, at: h.at })),
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== PERMANENT CODES ====================
const PERM_CODE_PREFIX = 'קוד קבוע ';
const TEMP_CODE_PREFIX = 'Temporary code';

// Name shown for a code: collapses the doubled prefix older versions wrote ("קוד קבוע קוד קבוע 1")
function permCodeDisplayName(label) {
  let name = (label || '').trim();
  while (name.startsWith(PERM_CODE_PREFIX + PERM_CODE_PREFIX)) name = name.slice(PERM_CODE_PREFIX.length);
  return name;
}

// All PIN codes on the panel except temporary codes — includes codes added manually on the panel.
// PIN records are whatever is left after removing faces and cards.
async function listPanelPermCodes(host, port, authHeaders) {
  const get = (type) => panelHttpGetWithHeaders(host, port,
    `/api/v1/access?page_num=1&page_size=500&type=${type}&label=`, authHeaders).then(r => r?.data?.list || []);
  const [all, faces, cards] = await Promise.all([get(''), get('face'), get('card')]);
  const nonPin = new Set([...faces, ...cards].map(i => String(i.id)));
  return all.filter(i => !nonPin.has(String(i.id)) && !(i.label || '').startsWith(TEMP_CODE_PREFIX));
}

// CREATE permanent code
// ==================== SHABBAT MODE (fill light auto <-> alwaysOff) ====================
// One toggle: reads current fill-light state, flips auto <-> alwaysOff (both led + ir).
app.post('/api/installer/shabbat-mode', async (req, res) => {
  const { panelAddress, installerPhone } = req.body;
  if (!panelAddress) return res.status(400).json({ success: false, error: 'panelAddress required' });
  try {
    const [host, portStr] = panelAddress.split(':');
    const port = parseInt(portStr) || 80;

    let token = null;
    try {
      const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
      token = loginRes?.data?.token || null;
    } catch(e) {}
    if (!token) return res.json({ success: false, error: 'Panel login failed' });
    const authHeaders = { Authorization: `Bearer ${token}` };

    // 1) Read current fill-light config
    const cur = await panelHttpGetWithHeaders(host, port, '/api/v1/configurations/filllight', authHeaders);
    const d = cur?.data;
    if (!d) return res.json({ success: false, error: 'Could not read fill light config' });

    // 2) Decide target: if currently auto → turn OFF (shabbat on); else → back to auto
    const isCurrentlyAuto = (d.ledType === 'auto');
    const target = isCurrentlyAuto ? 'alwaysOff' : 'auto';

    // 3) Post back, preserving the other fields the panel returned
    const body = {
      ledType: target,
      ledThreshold: d.ledThreshold || 'middle',
      irSensitive: d.irSensitive || 'middle',
      irType: target,
    };
    const postRes = await panelHttpPostWithHeaders(host, port, '/api/v1/configurations/filllight', body, authHeaders);
    if (postRes?.status && postRes.status !== 'OK') {
      return res.json({ success: false, error: 'Panel rejected: ' + postRes.status });
    }

    const shabbatOn = (target === 'alwaysOff');
    await logActivity({ phoneNumber: installerPhone || 'unknown', action: 'shabbat_mode', mac: panelAddress, details: { shabbatOn }, success: true });
    res.json({ success: true, shabbatOn });
  } catch (err) {
    console.error('Shabbat mode error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET current shabbat state (for the button label on open)
app.get('/api/installer/shabbat-mode', async (req, res) => {
  const { panelAddress } = req.query;
  if (!panelAddress) return res.status(400).json({ success: false, error: 'panelAddress required' });
  try {
    const [host, portStr] = panelAddress.split(':');
    const port = parseInt(portStr) || 80;
    let token = null;
    try {
      const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
      token = loginRes?.data?.token || null;
    } catch(e) {}
    if (!token) return res.json({ success: false, error: 'Panel login failed' });
    const cur = await panelHttpGetWithHeaders(host, port, '/api/v1/configurations/filllight', { Authorization: `Bearer ${token}` });
    const ledType = cur?.data?.ledType || 'auto';
    res.json({ success: true, shabbatOn: (ledType === 'alwaysOff') });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/installer/permanent-codes', async (req, res) => {
  const { panelAddress, name, code, installerPhone } = req.body;
  if (!panelAddress || !name || !code) {
    return res.status(400).json({ success: false, error: 'panelAddress, name, code required' });
  }
  if (!/^\d{1,5}$/.test(code)) {
    return res.json({ success: false, error: 'קוד חייב להיות עד 5 ספרות' });
  }

  try {
    const [host, portStr] = panelAddress.split(':');
    const port = parseInt(portStr) || 80;

    let token = null;
    try {
      const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
      token = loginRes?.data?.token || null;
    } catch(e) { console.log('perm-code panel login failed:', e.message); }
    const authHeaders = token ? { Authorization: `Bearer ${token}` } : {};

    const listRes = await panelHttpGetWithHeaders(host, port, '/api/v1/access?page_num=1&page_size=500', authHeaders);
    const existingList = listRes?.data?.list || [];

    const permanentCodes = await listPanelPermCodes(host, port, authHeaders);
    if (permanentCodes.length >= 5) {
      return res.json({ success: false, error: 'מקסימום 5 קודים קבועים' });
    }

    const existingPasswords = new Set(existingList.map(i => i.content || i.password || ''));
    if (existingPasswords.has(code)) {
      return res.json({ success: false, error: 'קוד זה כבר קיים במערכת' });
    }

    const label = name.trim().startsWith(PERM_CODE_PREFIX) ? name.trim() : PERM_CODE_PREFIX + name.trim();
    const body = {
      label,
      password: code,
      effective_date: Date.now(),
      expired_date: 7258175999000,
      valid_weekdays: [0, 1, 2, 3, 4, 5, 6],
      valid_count: -1,
      valid_periods: JSON.stringify([{ begin: '00:00:00', end: '23:59:59' }]),
      valid_door: '1',
    };

    const createRes = await panelHttpPostWithHeaders(host, port, '/api/v1/access', body, authHeaders);
    if (createRes?.status === 'OK') {
      console.log(`✅ Permanent code created: ${name} CODE:${code}`);
      await logActivity({ phoneNumber: installerPhone || 'unknown', action: 'permanent_code_create', mac: panelAddress, details: { name }, success: true });
      return res.json({ success: true, name, code });
    }
    const errMsg = createRes?.error?.message || createRes?.error || createRes?.status || 'Unknown error';
    return res.json({ success: false, error: String(errMsg) });
  } catch (err) {
    console.error('Permanent code error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// LIST permanent codes
app.get('/api/installer/permanent-codes', async (req, res) => {
  const { panelAddress } = req.query;
  if (!panelAddress) return res.status(400).json({ success: false, error: 'panelAddress required' });
  try {
    const [host, portStr] = panelAddress.split(':');
    const port = parseInt(portStr) || 80;

    let token = null;
    try {
      const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
      token = loginRes?.data?.token || null;
    } catch(e) {}
    const authHeaders = token ? { Authorization: `Bearer ${token}` } : {};

    const codes = (await listPanelPermCodes(host, port, authHeaders))
      .map(i => ({
        id: i.id,
        name: permCodeDisplayName(i.label),
        code: i.content || i.password || '',
      }));

    res.json({ success: true, codes, total: codes.length });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// UPDATE permanent code (delete old + create new)
app.put('/api/installer/permanent-codes/:codeId', async (req, res) => {
  const { panelAddress, name, code, installerPhone } = req.body;
  const { codeId } = req.params;
  if (!panelAddress || !name || !code) {
    return res.status(400).json({ success: false, error: 'panelAddress, name, code required' });
  }
  if (!/^\d{1,5}$/.test(code)) {
    return res.json({ success: false, error: 'קוד חייב להיות עד 5 ספרות' });
  }
  try {
    const [host, portStr] = panelAddress.split(':');
    const port = parseInt(portStr) || 80;

    let token = null;
    try {
      const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
      token = loginRes?.data?.token || null;
    } catch(e) {}
    if (!token) return res.json({ success: false, error: 'Panel login failed' });
    const authHeaders = { Authorization: `Bearer ${token}` };

    // Delete old record via batchdelete (same as faces)
    await new Promise((resolve, reject) => {
      const fs = require('fs');
      const os = require('os');
      const tmpJson = require('path').join(os.tmpdir(), `permdel_${Date.now()}.json`);
      const _cid=Number(codeId); fs.writeFileSync(tmpJson, JSON.stringify({ list: [Number.isFinite(_cid)?_cid:codeId] }));
      const cmd = `curl -s --max-time 15 -X POST ` +
        `-H "Authorization: Bearer ${token}" ` +
        `-H "Content-Type: application/json;charset=UTF-8" ` +
        `--data @${tmpJson} ` +
        `"http://${host}:${port}/api/v1/access/batchdelete"`;
      exec(cmd, { maxBuffer: 1024 * 1024 }, (err, stdout) => {
        fs.unlink(tmpJson, () => {});
        if (err) reject(new Error('delete failed: ' + err.message));
        else resolve(stdout);
      });
    });

    // Create new record
    const body = {
      label: name.trim(),
      password: code,
      effective_date: Date.now(),
      expired_date: 7258175999000,
      valid_weekdays: [0, 1, 2, 3, 4, 5, 6],
      valid_count: -1,
      valid_periods: JSON.stringify([{ begin: '00:00:00', end: '23:59:59' }]),
      valid_door: '1',
    };
    const createRes = await panelHttpPostWithHeaders(host, port, '/api/v1/access', body, authHeaders);
    if (createRes?.status === 'OK') {
      console.log(`✅ Permanent code updated: ${name} CODE:${code}`);
      await logActivity({ phoneNumber: installerPhone || 'unknown', action: 'permanent_code_update', mac: panelAddress, details: { name }, success: true });
      return res.json({ success: true, name, code });
    }
    const errMsg = createRes?.error?.message || createRes?.error || createRes?.status || 'Unknown error';
    return res.json({ success: false, error: String(errMsg) });
  } catch (err) {
    console.error('Permanent code update error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// DELETE permanent code
app.delete('/api/installer/permanent-codes/:codeId', async (req, res) => {
  const { panelAddress, installerPhone } = req.query;
  const { codeId } = req.params;
  if (!panelAddress || !codeId) {
    return res.status(400).json({ success: false, error: 'panelAddress and codeId required' });
  }
  try {
    const [host, portStr] = panelAddress.split(':');
    const port = parseInt(portStr) || 80;

    let token = null;
    try {
      const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
      token = loginRes?.data?.token || null;
    } catch(e) {}
    if (!token) return res.json({ success: false, error: 'Panel login failed' });

    await new Promise((resolve, reject) => {
      const fs = require('fs');
      const os = require('os');
      const tmpJson = require('path').join(os.tmpdir(), `permdel_${Date.now()}.json`);
      const _cid=Number(codeId); fs.writeFileSync(tmpJson, JSON.stringify({ list: [Number.isFinite(_cid)?_cid:codeId] }));
      const cmd = `curl -s --max-time 15 -X POST ` +
        `-H "Authorization: Bearer ${token}" ` +
        `-H "Content-Type: application/json;charset=UTF-8" ` +
        `--data @${tmpJson} ` +
        `"http://${host}:${port}/api/v1/access/batchdelete"`;
      exec(cmd, { maxBuffer: 1024 * 1024 }, (err, stdout) => {
        fs.unlink(tmpJson, () => {});
        if (err) reject(new Error('delete failed: ' + err.message));
        else resolve(stdout);
      });
    });

    console.log(`✅ Permanent code deleted: ${codeId}`);
    await logActivity({ phoneNumber: installerPhone || 'unknown', action: 'permanent_code_delete', mac: panelAddress, details: { codeId }, success: true });
    res.json({ success: true });
  } catch (err) {
    console.error('Permanent code delete error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== TEMPORARY CODE ====================
app.post('/api/installer/temp-code', async (req, res) => {
  const { panelAddress, validWeekdays, validHourStart, validHourEnd } = req.body;
  if (!panelAddress) return res.status(400).json({ success: false, error: 'panelAddress required' });
  if (!Array.isArray(validWeekdays) || validWeekdays.length === 0)
    return res.status(400).json({ success: false, error: 'validWeekdays required' });

  try {
    const [host, portStr] = panelAddress.split(':');
    const port = parseInt(portStr) || 80;

    // Step 1: Login to panel
    let token = null;
    try {
      const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens',
        { username: 'admin', password: '123456' });
      token = loginRes?.data?.token || null;
    } catch(e) {
      console.log('Panel login failed:', e.message);
    }

    const authHeaders = token ? { Authorization: `Bearer ${token}` } : {};

    // Step 2: Get existing access list to find next Temporary code number
    const listRes = await panelHttpGetWithHeaders(host, port,
      '/api/v1/access?page_num=1&page_size=100', authHeaders);
    const existingList = listRes?.data?.list || [];

    // Find highest Temporary code number
    let maxNum = 0;
    for (const item of existingList) {
      const match = (item.label || '').match(/^Temporary code (\d+)$/i);
      if (match) maxNum = Math.max(maxNum, parseInt(match[1]));
    }
    const nextNum = maxNum + 1;
    const label = `Temporary code ${String(nextNum).padStart(2, '0')}`;

    // Collect existing passwords to avoid duplicates
    const existingPasswords = new Set(existingList.map(i => i.content || i.password || ''));

    // Step 3: Generate unique 4-digit PIN
    let pin = null;
    for (let attempt = 0; attempt < 20; attempt++) {
      const candidate = String(Math.floor(1000 + Math.random() * 9000));
      if (!existingPasswords.has(candidate)) { pin = candidate; break; }
    }
    if (!pin) return res.status(500).json({ success: false, error: 'Could not generate unique PIN after 20 attempts' });

    // Step 4: Create the temporary code
    const { expiryType, installerPhone } = req.body; // 'unlimited' | 'daily'

    // Calculate Israel timezone — find next occurrence of selected weekday(s)
    function getTargetDayTimestamps(weekdays) {
      const now = new Date();
      const year = now.getUTCFullYear();
      const marchEnd = new Date(Date.UTC(year, 2, 31));
      while (marchEnd.getUTCDay() !== 5) marchEnd.setUTCDate(marchEnd.getUTCDate() - 1);
      const octEnd = new Date(Date.UTC(year, 9, 31));
      while (octEnd.getUTCDay() !== 0) octEnd.setUTCDate(octEnd.getUTCDate() - 1);
      const offsetHours = (now >= marchEnd && now < octEnd) ? 3 : 2;

      const ilMs = now.getTime() + offsetHours * 3600000;
      const il = new Date(ilMs);
      const todayDOW = il.getUTCDay(); // 0=Sun

      // Find the nearest selected weekday from today (0 = today itself)
      let minOffset = 7;
      for (const targetDOW of weekdays) {
        const offset = (targetDOW - todayDOW + 7) % 7;
        minOffset = Math.min(minOffset, offset);
      }

      // Build start/end timestamps for that target date in Israel time
      const startMs = Date.UTC(il.getUTCFullYear(), il.getUTCMonth(), il.getUTCDate() + minOffset) - offsetHours * 3600000;
      const endMs = startMs + 86400000 - 1000; // 23:59:59

      const targetDate = new Date(startMs + offsetHours * 3600000);
      console.log(`📅 Daily target: +${minOffset} days → ${targetDate.toISOString().slice(0,10)}`);
      return { start: startMs, end: endMs };
    }

    const timestamps = getTargetDayTimestamps(validWeekdays);
    const effective_date = timestamps.start;
    const expired_date = expiryType === 'daily' ? timestamps.end : 7258175999000; // 2199-12-31

    const body = {
      label,
      password: pin,
      effective_date,
      expired_date,
      valid_weekdays: validWeekdays,
      valid_count: -1,
      valid_periods: JSON.stringify([{ begin: (validHourStart || '00:00') + ':00', end: (validHourEnd || '23:59') + ':59' }]),
      valid_door: '1',
    };

    const createRes = await panelHttpPostWithHeaders(host, port, '/api/v1/access', body, authHeaders);

    if (createRes?.status === 'OK') {
      console.log(`✅ Temp code created: ${label} PIN:${pin} days:${validWeekdays} expiry:${expiryType}`);
      await logActivity({ phoneNumber: req.body.installerPhone || 'unknown', action: 'temp_code', mac: panelAddress, details: { label, pin, validWeekdays, expiryType }, success: true });
      return res.json({ success: true, label, pin, validWeekdays, expiryType });
    } else {
      const errCode = createRes?.error?.code;
      const errMsg = createRes?.error?.message || createRes?.status || 'Unknown error';
      if (errCode === 409012) {
        return res.json({ success: false, error: 'קוד כבר קיים במערכת, נסה שוב' });
      }
      return res.json({ success: false, error: errMsg });
    }

  } catch (err) {
    console.error('Temp code error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Helper: panelHttpGet with custom headers
function panelHttpGetWithHeaders(host, port, path, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: host, port, path, method: 'GET',
      agent: new http.Agent({ keepAlive: false }),
      headers: {
        Accept: 'application/json, text/plain, */*',
        'User-Agent': 'Mozilla/5.0',
        Connection: 'keep-alive',
        ...extraHeaders,
      },
    };
    const req = http.request(options, (panelRes) => {
      let data = '';
      panelRes.on('data', chunk => data += chunk);
      panelRes.on('end', () => {
        try { resolve(JSON.parse(data)); } catch(e) { resolve({}); }
      });
    });
    req.on('error', reject);
    req.setTimeout(10000, () => { req.destroy(new Error('timeout')); });
    req.end();
  });
}

// Fetch ALL face access records from a panel, paging past the 500-per-page limit.
// Returns the full combined list (same shape as a single page's data.list).
async function getAllPanelFaces(host, port, token, pageSize = 500) {
  const all = [];
  let pageNum = 1;
  let total = Infinity;
  while (all.length < total) {
    const pageData = await panelHttpGetWithHeaders(
      host, port,
      `/api/v1/access?page_num=${pageNum}&page_size=${pageSize}&type=face&label=`,
      { Authorization: 'Bearer ' + token }
    );
    const list = pageData?.data?.list || [];
    total = pageData?.data?.total ?? list.length;
    if (!list.length) break; // safety: stop if panel returns an empty page
    all.push(...list);
    if (list.length < pageSize) break; // last page was partial — no more pages
    pageNum++;
    if (pageNum > 50) break; // safety cap (50 * 500 = 25,000 records)
  }
  return all;
}

// Helper: panelHttpPost with custom headers
function panelHttpPostWithHeaders(host, port, path, body, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const bodyStr = JSON.stringify(body);
    const bodyBuf = Buffer.from(bodyStr, 'utf8');
    const options = {
      hostname: host, port, path, method: 'POST',
      agent: new http.Agent({ keepAlive: false }),
      headers: {
        'Content-Type': 'application/json;charset=UTF-8',
        'Content-Length': bodyBuf.length,
        Accept: 'application/json, text/plain, */*',
        'User-Agent': 'Mozilla/5.0',
        Connection: 'keep-alive',
        ...extraHeaders,
      },
    };
    const req = http.request(options, (panelRes) => {
      let chunks = [];
      panelRes.on('data', chunk => chunks.push(chunk));
      panelRes.on('end', () => {
        const data = Buffer.concat(chunks).toString('utf8');
        try { resolve(JSON.parse(data)); } catch(e) { resolve({ status: 'OK' }); }
      });
    });
    req.on('error', reject);
    req.setTimeout(12000, () => { req.destroy(new Error('timeout')); });
    req.write(bodyBuf);
    req.end();
  });
}

// ==================== ACTIVITY LOG ROUTES ====================

// GET all activity logs (manager only)
app.get('/api/manager/activity-logs', async (req, res) => {
  try {
    const db_module = require('./db');
    const database = await db_module.connectDB();
    const col = database.collection('activity_logs');
    const { phoneNumber, action, limit = 100 } = req.query;
    const filter = {};
    if (phoneNumber) filter.phoneNumber = phoneNumber;
    if (action) filter.action = action;
    const logs = await col
      .find(filter)
      .sort({ timestamp: -1 })
      .limit(parseInt(limit))
      .toArray();
    res.json({ success: true, logs });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET activity logs for a specific installer
app.get('/api/manager/activity-logs/:phoneNumber', async (req, res) => {
  try {
    const db_module = require('./db');
    const database = await db_module.connectDB();
    const col = database.collection('activity_logs');
    const logs = await col
      .find({ phoneNumber: req.params.phoneNumber })
      .sort({ timestamp: -1 })
      .limit(50)
      .toArray();
    res.json({ success: true, logs });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== SECURITY OVERVIEW ====================
// Login-related events from the last 7 days: failed/blocked attempts, successful
// logins, and IPs that look like brute-force (many attempts or many accounts).
app.get('/api/manager/security-overview', async (req, res) => {
  try {
    const database = await require('./db').connectDB();
    const col = database.collection('activity_logs');
    const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const events = await col
      .find({ action: { $in: ['login', 'login_failed', 'login_blocked'] }, timestamp: { $gte: since } })
      .sort({ timestamp: -1 })
      .limit(1000)
      .toArray();

    const failed = events.filter(e => e.action === 'login_failed' || e.action === 'login_blocked');
    const success = events.filter(e => e.action === 'login');

    const byIp = {};
    for (const e of failed) {
      const ip = e.details?.ip || 'unknown';
      if (!byIp[ip]) byIp[ip] = { ip, attempts: 0, accounts: new Set(), last: e.timestamp };
      byIp[ip].attempts++;
      byIp[ip].accounts.add(e.phoneNumber || 'unknown');
    }
    const suspicious = Object.values(byIp)
      .map(x => ({ ip: x.ip, attempts: x.attempts, accounts: x.accounts.size, last: x.last }))
      .filter(x => x.attempts >= 5 || x.accounts >= 3)
      .sort((a, b) => b.attempts - a.attempts);

    res.json({
      success: true,
      summary: { failed7d: failed.length, success7d: success.length, suspiciousIps: suspicious.length },
      suspicious,
      failed: failed.slice(0, 150),
      recent: success.slice(0, 60),
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// IPs that are blocked RIGHT NOW (live limiter state, not history).
app.get('/api/manager/security/blocked', async (req, res) => {
  const now = Date.now();
  for (const [ip, until] of blockedIps) if (until <= now) blockedIps.delete(ip); // drop expired
  const blocked = Array.from(blockedIps.entries())
    .map(([ip, until]) => ({ ip, until, remainingMin: Math.max(0, Math.ceil((until - now) / 60000)) }))
    .sort((a, b) => b.until - a.until);
  res.json({ success: true, blocked });
});

// Manually clear the rate-limit block for an IP (unblock a mistaken lockout).
// Requires the manager username+password since it relaxes a security control.
app.post('/api/manager/security/unblock', async (req, res) => {
  const { ip, username, password } = req.body || {};
  const adminUser = process.env.ADMIN_USER || 'admin';
  if (username !== adminUser || password !== process.env.ADMIN_PASS) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }
  if (!ip) return res.status(400).json({ success: false, error: 'ip required' });
  try {
    if (typeof loginLimiter.resetKey === 'function') loginLimiter.resetKey(ip);
    blockedIps.delete(ip);
    await logActivity({ phoneNumber: username, action: 'login_unblock', mac: null, details: { ip }, success: true });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Permanently-banned IPs (manual, until a manager lifts them)
app.get('/api/manager/security/banned', async (req, res) => {
  try {
    const banned = await db.listBannedIps();
    res.json({ success: true, banned });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/manager/security/ban', async (req, res) => {
  const { ip, username, password } = req.body || {};
  const adminUser = process.env.ADMIN_USER || 'admin';
  if (username !== adminUser || password !== process.env.ADMIN_PASS) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }
  if (!ip) return res.status(400).json({ success: false, error: 'ip required' });
  try {
    await db.banIp(ip, username);
    bannedIpSet.add(ip);
    blockedIps.delete(ip); // it's now permanently banned, drop the temp entry
    await logActivity({ phoneNumber: username, action: 'ip_banned', mac: null, details: { ip }, success: true });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/manager/security/unban', async (req, res) => {
  const { ip, username, password } = req.body || {};
  const adminUser = process.env.ADMIN_USER || 'admin';
  if (username !== adminUser || password !== process.env.ADMIN_PASS) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }
  if (!ip) return res.status(400).json({ success: false, error: 'ip required' });
  try {
    await db.unbanIp(ip);
    bannedIpSet.delete(ip);
    await logActivity({ phoneNumber: username, action: 'ip_unbanned', mac: null, details: { ip }, success: true });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== GENERIC ACTION LOG ====================
app.post('/api/installer/log-action', async (req, res) => {
  const { action, installerPhone, details = {} } = req.body;
  if (!action) return res.status(400).json({ success: false });
  await logActivity({ phoneNumber: installerPhone || 'unknown', action, mac: null, details, success: true });
  res.json({ success: true });
});

// ==================== ANNOUNCEMENTS ====================

// Manager: send announcement
app.post('/api/manager/announcements', async (req, res) => {
  try {
    const { text, audience, specificPhone, imageUrl } = req.body;
    if (!text && !imageUrl) return res.status(400).json({ success: false, error: 'Text or image required' });
    const db_module = require('./db');
    const database = await db_module.connectDB();
    const col = database.collection('announcements');
    const result = await col.insertOne({
      text: (text || '').trim(),
      audience: audience || 'all',
      specificPhone: specificPhone || null,
      imageUrl: imageUrl || null,
      createdAt: new Date(),
      readBy: [],
    });
    res.json({ success: true, id: result.insertedId });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Manager: get all announcements
app.get('/api/manager/announcements', async (req, res) => {
  try {
    const db_module = require('./db');
    const database = await db_module.connectDB();
    const col = database.collection('announcements');
    const announcements = await col.find({}).sort({ createdAt: -1 }).limit(50).toArray();
    res.json({ success: true, announcements });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Manager: delete announcement
app.delete('/api/manager/announcements/:id', async (req, res) => {
  try {
    const { ObjectId } = require('mongodb');
    const db_module = require('./db');
    const database = await db_module.connectDB();
    const col = database.collection('announcements');
    await col.deleteOne({ _id: new ObjectId(req.params.id) });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Installer: get announcements for me
app.get('/api/installer/announcements', async (req, res) => {
  try {
    const { phoneNumber, accountType } = req.query;
    const db_module = require('./db');
    const database = await db_module.connectDB();
    const col = database.collection('announcements');
    const type = accountType || 'installer';
    const query = {
      $or: [
        { audience: { $in: ['all', type === 'committee' ? 'committees' : 'installers'] } },
        { audience: 'specific', specificPhone: phoneNumber }
      ]
    };
    const announcements = await col.find(query).sort({ createdAt: -1 }).limit(20).toArray();
    // Count unread
    const unread = announcements.filter(a => !a.readBy.includes(phoneNumber)).length;
    res.json({ success: true, announcements, unread });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Installer: mark announcements as read
app.post('/api/installer/announcements/read', async (req, res) => {
  try {
    const { phoneNumber } = req.body;
    const db_module = require('./db');
    const database = await db_module.connectDB();
    const col = database.collection('announcements');
    await col.updateMany(
      { readBy: { $ne: phoneNumber } },
      { $addToSet: { readBy: phoneNumber } }
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== PANEL INFO ====================
app.post('/api/manager/panel-info', async (req, res) => {
  const { panelAddress } = req.body;
  if (!panelAddress) return res.status(400).json({ success: false, error: 'panelAddress required' });
  try {
    const [host, portStr] = panelAddress.split(':');
    const port = parseInt(portStr) || 80;

    // Login
    const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
    const token = loginRes?.data?.token;
    if (!token) return res.status(500).json({ success: false, error: 'Panel login failed' });
    const auth = { Authorization: `Bearer ${token}` };

    // Fetch all 3 endpoints in parallel
    const [basic, network, sip2] = await Promise.all([
      panelHttpGetWithHeaders(host, port, '/api/v1/information/basic', auth),
      panelHttpGetWithHeaders(host, port, '/api/v1/configurations/networks', auth),
      panelHttpGetWithHeaders(host, port, '/api/v1/intercoms/sips/2', auth),
    ]);

    res.json({
      success: true,
      info: {
        softwareVersion: basic?.data?.software_version || '—',
        model:           basic?.data?.model || '—',
        mac:             basic?.data?.mac || '—',
        networkType:     network?.data?.type || '—',
        ip:              network?.data?.ip || '—',
        account2Name:    sip2?.data?.username || sip2?.data?.register || '—',
        account2Server:  sip2?.data?.server_endpoint || '—',
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


// ==================== PANEL SIP ACCOUNT 2 (VoIPBell) ====================
// Step 3 of "חשבונות": write the VoIPBell login into the panel's SIP account 2.
// Body = ResidentEnroll panel_config_sip_account2 (HAR-confirmed save field names).
const sip2Debug = [];
function sip2Dbg(event, data) { sip2Debug.push({ at: new Date().toISOString(), event, ...(data || {}) }); while (sip2Debug.length > 60) sip2Debug.shift(); }
app.get('/api/manager/panel/sip2-debug', (req, res) => res.json({ success: true, log: sip2Debug.slice(-40) }));

app.post('/api/manager/panel/sip2', async (req, res) => {
  const { mac, account, username, password } = req.body || {};
  const adminUser = process.env.ADMIN_USER || 'admin';
  if (username !== adminUser || password !== process.env.ADMIN_PASS) return res.status(401).json({ success: false, error: 'Unauthorized' });
  const cleanMac = String(mac || '').replace(/[^0-9a-zA-Z]/g, '').toUpperCase();
  const acct = String(account || '').trim();
  if (!/^[0-9A-F]{12}$/.test(cleanMac)) return res.status(400).json({ success: false, error: 'MAC לא תקין (12 תווים)' });
  if (!acct) return res.status(400).json({ success: false, error: 'חסר שם חשבון VoIPBell' });
  const steps = [];
  try {
    const panelAddress = await resolvePanelAddress(cleanMac);
    if (!panelAddress) { steps.push({ step: 'התחברות לפנל', ok: false, detail: 'הפנל אינו מחובר או לא נמצא ב-NexHome' }); return res.json({ success: false, error: 'הפנל אינו מחובר', steps }); }
    const [host, portStr] = panelAddress.split(':');
    const port = parseInt(portStr) || 80;
    const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
    const token = loginRes && loginRes.data && loginRes.data.token;
    if (!token) { steps.push({ step: 'התחברות לפנל', ok: false, detail: 'כניסה לפנל נכשלה' }); return res.json({ success: false, error: 'כניסה לפנל נכשלה', steps }); }
    steps.push({ step: 'התחברות לפנל', ok: true, detail: panelAddress });

    const body = {
      displayName: acct, password: 'Tador@032', username: acct, expires: 180,
      server: 'eu1.voipbell.net', port: 5071, enable: 'true', as_default: 'true',
      proxy_server_endpoint: '', proxy_server_port: 5060, proxy_enable: 'false', transport: 'UDP',
    };
    const out = await panelPostJsonCurl(host, port, '/api/v1/intercoms/sips/2', body);
    sip2Dbg('save', { mac: cleanMac, account: acct, ok: out.ok, raw: out.raw, error: out.error });
    steps.push({ step: 'שמירת חשבון 2', ok: out.ok, detail: out.ok ? 'נשמר' : ((out.json && out.json.error && (out.json.error.message || JSON.stringify(out.json.error))) || out.raw || out.error || 'נכשל') });
    if (!out.ok) return res.json({ success: false, error: 'שמירת חשבון 2 בפנל נכשלה', steps });

    // Read back to confirm what the panel holds now.
    let sip2 = null;
    try { sip2 = await panelHttpGetWithHeaders(host, port, '/api/v1/intercoms/sips/2', { Authorization: 'Bearer ' + token }); } catch (e) {}
    const d = (sip2 && sip2.data) || {};
    sip2Dbg('readback', { mac: cleanMac, data: JSON.stringify(d).slice(0, 400) });
    const gotUser = d.username || d.register || '';
    const gotServer = d.server_endpoint || d.server || '';
    const match = String(gotUser) === acct && /voipbell/i.test(gotServer);
    steps.push({ step: 'אימות', ok: match, detail: `חשבון: ${gotUser || '—'} · שרת: ${gotServer || '—'}` + (d.status != null ? ` · סטטוס: ${d.status == 1 ? 'מחובר' : 'עדיין לא נרשם (תקין מיד אחרי שמירה)'}` : '') });
    try { await logActivity({ phoneNumber: username, action: 'panel_sip2', mac: cleanMac, details: { account: acct, ok: match }, success: match }); } catch (e) {}
    res.json({ success: match, error: match ? null : 'הפנל לא מציג את החשבון החדש — ראה יומן', steps });
  } catch (e) {
    sip2Dbg('error', { mac: cleanMac, error: e.message });
    res.status(500).json({ success: false, error: e.message, steps });
  }
});

// ==================== CATALOG ====================
app.get('/api/catalog', async (req, res) => {
  try {
    const url = await db.getCatalogUrl();
    res.json({ success: true, url });
  } catch (e) { res.status(500).json({ success: false }); }
});

app.post('/api/manager/catalog', async (req, res) => {
  try {
    const { url } = req.body;
    await db.setCatalogUrl(url || null);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false }); }
});

// ==================== MAILING LIST ====================
app.get('/api/manager/mailing-list', async (req, res) => {
  try {
    const list = await db.getMailingList();
    res.json({ success: true, list });
  } catch (e) { res.status(500).json({ success: false }); }
});

app.post('/api/mailing-list/subscribe', async (req, res) => {
  try {
    const { name, email } = req.body;
    if (!name || !email) return res.status(400).json({ success: false, error: 'שם ומייל חובה' });
    const result = await db.subscribeToMailingList(name, email);
    res.json(result);
  } catch (e) { res.status(500).json({ success: false }); }
});

app.delete('/api/manager/mailing-list/:email', async (req, res) => {
  try {
    await db.removeFromMailingList(decodeURIComponent(req.params.email));
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false }); }
});



// ==================== PORTFOLIO ====================
const cloudinary = require('cloudinary').v2;
const multer = require('multer');

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key:    process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB max
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) cb(null, true);
    else cb(new Error('Only images allowed'));
  }
});

// Accepts ANY file type (for per-MAC reference files: PDF, Excel, etc.)
const anyFileUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 }, // 25MB max
});

// Open a NexHome project + add a panel, online (ported from ResidentEnroll). Uses account[0] (ort_tadorcom).
const nexhomeProvision = require('./nexhome-provision')(app, {
  axios, searchMac, logActivity,
  getProvisionAccount: async () => {
    const a = NEXHOME_ACCOUNTS[0];
    if (!a.token || Date.now() >= a.expiresAt) {
      if (!(await loginAccount(a))) throw new Error('NexHome login failed (' + a.username + ')');
    }
    return a;
  },
});

// Genesis Gym portal (public/gym.html) — isolated module, own collections + /api/gym/* routes.
require('./gym')(app, {
  db, resolvePanelAddress, panelHttpPost, panelHttpGetWithHeaders, getAllPanelFaces,
  deleteFaceFromPanel, relayPostViaCurl, panelHttpPostWithHeaders, exec, axios, upload, cloudinary, loginLimiter, logActivity,
  openInNexhome: nexhomeProvision.openInNexhome,
});

// Upload image (installer)
app.post('/api/installer/portfolio/upload', upload.single('image'), async (req, res) => {
  try {
    const { phoneNumber, description } = req.body;
    if (!phoneNumber || !req.file) return res.status(400).json({ success: false, error: 'Missing data' });

    const result = await new Promise((resolve, reject) => {
      cloudinary.uploader.upload_stream(
        {
          folder: `tador/portfolios/${phoneNumber}`,
          resource_type: 'image',
          transformation: [{ quality: 'auto', fetch_format: 'auto', width: 1200, crop: 'limit' }]
        },
        (error, result) => error ? reject(error) : resolve(result)
      ).end(req.file.buffer);
    });

    const image = await db.addPortfolioImage(phoneNumber, result.secure_url, result.public_id, description || '');
    res.json({ success: true, image });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Get portfolio (installer sees own, manager sees by phoneNumber param)
app.get('/api/installer/portfolio', async (req, res) => {
  try {
    const { phoneNumber } = req.query;
    if (!phoneNumber) return res.status(400).json({ success: false, error: 'phoneNumber required' });
    const images = await db.getPortfolio(phoneNumber);
    res.json({ success: true, images });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Delete image (installer only — must own the image)
app.delete('/api/installer/portfolio/:imageId', async (req, res) => {
  try {
    const { phoneNumber, publicId } = req.body;
    if (!phoneNumber) return res.status(400).json({ success: false, error: 'phoneNumber required' });
    // Delete from Cloudinary
    if (publicId) {
      try { await cloudinary.uploader.destroy(publicId); } catch(e) { /* ignore */ }
    }
    await db.deletePortfolioImage(phoneNumber, req.params.imageId);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Manager: get any installer's portfolio
app.get('/api/manager/installers/:phoneNumber/portfolio', async (req, res) => {
  try {
    const images = await db.getPortfolio(req.params.phoneNumber);
    res.json({ success: true, images });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== TUTORIALS ====================
app.get('/api/tutorials', async (req, res) => {
  try {
    const tutorials = await db.getTutorials();
    res.json({ success: true, tutorials });
  } catch (e) { res.status(500).json({ success: false }); }
});

app.post('/api/manager/tutorials', async (req, res) => {
  try {
    const { tutorials } = req.body;
    if (!Array.isArray(tutorials)) return res.status(400).json({ success: false, error: 'tutorials must be array' });
    await db.saveTutorials(tutorials);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false }); }
});

// ==================== INSTALL DOCS (installation instructions files) ====================
app.get('/api/install-docs', async (req, res) => {
  try {
    const docs = await db.getInstallDocs();
    res.json({ success: true, docs });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Clean Cloudinary id: timestamp + the Latin part of the file name (Hebrew letters dropped,
// not turned into a row of underscores). The original name is kept separately for display.
function installDocPublicId(origName, resourceType) {
  const ext = (origName.match(/\.[a-zA-Z0-9]{1,6}$/) || [''])[0].toLowerCase();
  const base = origName.slice(0, origName.length - ext.length)
    .replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  // raw files keep their extension in the id (that's what makes the URL end in .pdf); images get it from Cloudinary
  return `${Date.now()}${base ? '-' + base : ''}${resourceType === 'raw' ? ext : ''}`;
}

app.post('/api/manager/install-docs/upload', anyFileUpload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, error: 'No file provided' });
    // Fix Hebrew (and other UTF-8) filenames that multer decodes as latin1
    const origName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
    const title = (req.body.title || '').trim() || origName.replace(/\.[^.]+$/, '');
    const isImage = /^image\//.test(req.file.mimetype);
    const resourceType = isImage ? 'image' : 'raw';
    const result = await new Promise((resolve, reject) => {
      cloudinary.uploader.upload_stream(
        {
          folder: 'tador/install-docs',
          resource_type: resourceType,
          public_id: installDocPublicId(origName, resourceType),
        },
        (error, result) => error ? reject(error) : resolve(result)
      ).end(req.file.buffer);
    });
    const doc = { title, name: origName, url: result.secure_url, publicId: result.public_id,
                  resourceType, size: req.file.size, uploadedAt: new Date() };
    const docs = await db.getInstallDocs();
    docs.push(doc);
    await db.saveInstallDocs(docs);
    res.json({ success: true, doc });
  } catch (err) {
    console.error('Install doc upload error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Add an external link (file hosted elsewhere, e.g. Google Drive / Dropbox)
app.post('/api/manager/install-docs/link', async (req, res) => {
  try {
    const title = (req.body.title || '').trim();
    const url = (req.body.url || '').trim();
    if (!title || !/^https?:\/\/\S+$/i.test(url)) {
      return res.status(400).json({ success: false, error: 'נדרש שם וקישור תקין (https://...)' });
    }
    const doc = { id: 'link-' + Date.now(), title, name: url, url, isLink: true, uploadedAt: new Date() };
    const docs = await db.getInstallDocs();
    docs.push(doc);
    await db.saveInstallDocs(docs);
    res.json({ success: true, doc });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.delete('/api/manager/install-docs', async (req, res) => {
  try {
    const key = req.query.publicId || req.query.id;
    if (!key) return res.status(400).json({ success: false, error: 'id required' });
    const docs = await db.getInstallDocs();
    const docKey = d => d.publicId || d.id;
    const doc = docs.find(d => docKey(d) === key);
    if (!doc) return res.status(404).json({ success: false, error: 'not found' });
    await db.saveInstallDocs(docs.filter(d => docKey(d) !== key));
    if (doc.publicId) {
      try { await cloudinary.uploader.destroy(doc.publicId, { resource_type: doc.resourceType || 'raw' }); }
      catch (e) { console.log('Install doc cloudinary delete failed:', e.message); }
    }
    res.json({ success: true });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});


// ==================== MANAGER FILE STORAGE (XLSX) ====================
const xlsxUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 }, // 20MB max
  fileFilter: (req, file, cb) => {
    const allowed = [
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.ms-excel',
    ];
    if (allowed.includes(file.mimetype) || file.originalname.endsWith('.xlsx') || file.originalname.endsWith('.xls')) {
      cb(null, true);
    } else {
      cb(new Error('Only Excel files (.xlsx, .xls) allowed'));
    }
  }
});

// Upload Excel file (manager only)
app.post('/api/manager/files/upload', xlsxUpload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, error: 'No file provided' });

    const result = await new Promise((resolve, reject) => {
      cloudinary.uploader.upload_stream(
        {
          folder: 'tador/manager-files',
          resource_type: 'raw',
          public_id: `${Date.now()}_${req.file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_')}`,
          use_filename: false,
        },
        (error, result) => error ? reject(error) : resolve(result)
      ).end(req.file.buffer);
    });

    await db.addManagerFile({
      name: req.file.originalname,
      url: result.secure_url,
      publicId: result.public_id,
      size: req.file.size,
      uploadedAt: new Date(),
    });

    res.json({ success: true, file: { name: req.file.originalname, url: result.secure_url, publicId: result.public_id } });
  } catch (err) {
    console.error('File upload error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Get all manager files
app.get('/api/manager/files', async (req, res) => {
  try {
    const files = await db.getManagerFiles();
    res.json({ success: true, files });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


// Update file title
app.post('/api/manager/files/title', async (req, res) => {
  try {
    const { publicId, title } = req.body;
    if (!publicId) return res.status(400).json({ success: false, error: 'publicId required' });
    await db.updateManagerFileTitle(publicId, title);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Delete a manager file
app.delete('/api/manager/files/:publicId(*)', async (req, res) => {
  try {
    const publicId = req.params.publicId;
    try { await cloudinary.uploader.destroy(publicId, { resource_type: 'raw' }); } catch(e) {}
    await db.deleteManagerFile(publicId);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


// ==================== MANAGER IMAGES (personal PNG/JPG reference storage) ====================
app.post('/api/manager/images/upload', anyFileUpload.single('image'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, error: 'No file provided' });
    // Fix Hebrew (and other UTF-8) filenames that multer decodes as latin1
    const origName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
    const isPdf = (req.file.mimetype === 'application/pdf') || /\.pdf$/i.test(origName || '');
    const result = await new Promise((resolve, reject) => {
      cloudinary.uploader.upload_stream(
        {
          folder: 'tador/manager-images',
          resource_type: isPdf ? 'raw' : 'image',
          public_id: `${Date.now()}_${origName.replace(/[^a-zA-Z0-9._-]/g, '_')}`,
        },
        (error, result) => error ? reject(error) : resolve(result)
      ).end(req.file.buffer);
    });
    await db.addManagerImage({
      name: origName,
      url: result.secure_url,
      publicId: result.public_id,
      size: req.file.size,
      isPdf: isPdf,
      uploadedAt: new Date(),
    });
    res.json({ success: true, image: { name: origName, url: result.secure_url, publicId: result.public_id } });
  } catch (err) {
    console.error('Image upload error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/manager/images', async (req, res) => {
  try {
    const images = await db.getManagerImages();
    res.json({ success: true, images });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/manager/images/title', async (req, res) => {
  try {
    const { publicId, title } = req.body;
    if (!publicId) return res.status(400).json({ success: false, error: 'publicId required' });
    await db.updateManagerImageTitle(publicId, title);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/manager/images/:publicId(*)', async (req, res) => {
  try {
    const publicId = req.params.publicId;
    // Could be an image or a raw pdf — try both resource types
    try { await cloudinary.uploader.destroy(publicId, { resource_type: 'image' }); } catch(e) {}
    try { await cloudinary.uploader.destroy(publicId, { resource_type: 'raw' }); } catch(e) {}
    await db.deleteManagerImage(publicId);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


// ==================== STATS ====================
app.get('/api/stats', async (req, res) => {
  try {
    const installers = await db.getAllInstallersWithMacs();
    const adminUser = process.env.ADMIN_USER || 'admin';
    // Order matters: MACs are de-duplicated globally below (first occurrence wins).
    // A MAC can legitimately sit on both an installer and a committee account —
    // the installer record holds the real data, so it must be processed first.
    const filtered = installers
      .filter(i => i.phoneNumber !== adminUser)
      .sort((a, b) => {
        const rank = x => ((x.accountType || 'installer') === 'installer' ? 0 : 1);
        return rank(a) - rank(b);
      });

    // Deduplicate MACs globally across all installers
    const seenMacs = new Set();
    const now = new Date();
    const oneYearMs  = 365 * 24 * 60 * 60 * 1000;
    const twoYearsMs = 2 * oneYearMs;

    const alerts1Year  = []; // passed 1 year, not paid
    const alerts2Years = []; // passed 2 years, not paid

    const installerList = filtered.map(inst => {
      const uniqueMacs = [];
      for (const m of (inst.macAddresses || [])) {
        if (!m.mac || seenMacs.has(m.mac)) continue;
        seenMacs.add(m.mac);
        uniqueMacs.push(m);

        // Check overdue licenses
        if (!m.licensePaid && m.startDate) {
          const start = new Date(m.startDate);
          if (!isNaN(start)) {
            const elapsed = now - start;
            if (elapsed >= twoYearsMs) {
              alerts2Years.push({
                installerName: inst.installerName || inst.phoneNumber,
                phoneNumber: inst.phoneNumber,
                mac: m.mac,
                address: m.address || '',
                city: m.city || '',
                committeeName: m.committeeName || '',
                startDate: m.startDate,
                yearsElapsed: (elapsed / oneYearMs).toFixed(1),
              });
            } else if (elapsed >= oneYearMs) {
              alerts1Year.push({
                installerName: inst.installerName || inst.phoneNumber,
                phoneNumber: inst.phoneNumber,
                mac: m.mac,
                address: m.address || '',
                city: m.city || '',
                committeeName: m.committeeName || '',
                startDate: m.startDate,
                yearsElapsed: (elapsed / oneYearMs).toFixed(1),
              });
            }
          }
        }
      }
      return {
        phoneNumber: inst.phoneNumber,
        installerName: inst.installerName || '',
        accountType: inst.accountType || 'installer',
        createdAt: inst.createdAt,
        lastLogin: inst.lastLogin,
        macAddresses: uniqueMacs.map(m => ({
          mac: m.mac,
          address: m.address || '',
          city: m.city || '',
          panelType: m.panelType || 'genesis7',
          licensePaid: m.licensePaid || false,
          annualFee: m.annualFee || '',
          committeeName: m.committeeName || '',
          startDate: m.startDate || '',
          purchaseDate: m.purchaseDate || '',
        }))
      };
    });

    const allUniqueMacs = [...seenMacs];
    const totalMacs        = allUniqueMacs.length;
    const totalInstallers  = filtered.filter(i => (i.accountType || 'installer') === 'installer').length;
    const totalLicensesPaid = installerList.reduce((sum, i) =>
      sum + i.macAddresses.filter(m => m.licensePaid).length, 0);
    const genesis7Count = installerList.reduce((sum, i) =>
      sum + i.macAddresses.filter(m => (m.panelType || 'genesis7') === 'genesis7').length, 0);
    const genesis5Count = installerList.reduce((sum, i) =>
      sum + i.macAddresses.filter(m => m.panelType === 'genesis5').length, 0);

    // Build monthly sales data from purchaseDate
    const salesByMonth = {};
    for (const inst of installerList) {
      for (const m of inst.macAddresses) {
        if (!m.purchaseDate) continue;
        let d = new Date(m.purchaseDate);
        // Handle DD/MM/YYYY format
        if (isNaN(d) && m.purchaseDate.includes('/')) {
          const parts = m.purchaseDate.split('/');
          if (parts.length === 3) d = new Date(`${parts[2]}-${parts[1]}-${parts[0]}`);
        }
        if (isNaN(d)) continue;
        const key = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`;
        salesByMonth[key] = (salesByMonth[key] || 0) + 1;
      }
    }
    // Sort by date
    const salesData = Object.entries(salesByMonth)
      .sort(([a],[b]) => a.localeCompare(b))
      .map(([month, count]) => ({ month, count }));
    console.log('salesData:', JSON.stringify(salesData));
    // Debug: sample purchaseDates
    const sampleDates = installerList.flatMap(i => i.macAddresses.map(m => m.purchaseDate)).filter(Boolean).slice(0,5);
    console.log('sample purchaseDates:', sampleDates);

    res.json({
      success: true,
      summary: { totalInstallers, totalMacs, totalLicensesPaid, genesis7Count, genesis5Count },
      installers: installerList,
      alerts: { oneYear: alerts1Year, twoYears: alerts2Years },
      salesData,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


// ==================== ADMIN NOTES ====================
app.get('/api/manager/notes', async (req, res) => {
  try {
    const notes = await db.getAdminNotes();
    res.json({ success: true, notes });
  } catch(e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/manager/notes', async (req, res) => {
  try {
    const { notes } = req.body;
    await db.saveAdminNotes(notes);
    res.json({ success: true });
  } catch(e) { res.status(500).json({ success: false, error: e.message }); }
});

// Upload image for notes (paste from clipboard)
app.post('/api/manager/notes/image', upload.single('image'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, error: 'No image' });
    const result = await new Promise((resolve, reject) => {
      cloudinary.uploader.upload_stream(
        { folder: 'tador/notes', resource_type: 'image',
          transformation: [{ quality: 'auto', fetch_format: 'auto', width: 1600, crop: 'limit' }] },
        (error, result) => error ? reject(error) : resolve(result)
      ).end(req.file.buffer);
    });
    res.json({ success: true, url: result.secure_url });
  } catch(e) { res.status(500).json({ success: false, error: e.message }); }
});

// ==================== CHAT IMAGE (paste screenshot) ====================
app.post('/api/chat/:phoneNumber/image', upload.single('image'), async (req, res) => {
  try {
    const { from, text } = req.body;
    if (!req.file || !from) return res.status(400).json({ success: false, error: 'missing fields' });
    const result = await new Promise((resolve, reject) => {
      cloudinary.uploader.upload_stream(
        { folder: 'tador/chat', resource_type: 'image',
          transformation: [{ quality: 'auto', fetch_format: 'auto', width: 1600, crop: 'limit' }] },
        (error, result) => error ? reject(error) : resolve(result)
      ).end(req.file.buffer);
    });
    const caption = (text || '').trim() || '📷 תמונה';
    const msg = await db.sendChatMessage(req.params.phoneNumber, from, caption, undefined, result.secure_url);
    res.json({ success: true, message: msg });
  } catch(e) {
    console.error(`❌ Chat image error:`, e.message);
    res.status(500).json({ success: false, error: e.message });
  }
});

// ==================== VOIPBELL ACCOUNTS NOTES ====================
app.get('/api/manager/voipbell-notes', async (req, res) => {
  try {
    const notes = await db.getVoipbellNotes();
    res.json({ success: true, notes });
  } catch(e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/manager/voipbell-notes', async (req, res) => {
  try {
    const { notes } = req.body;
    await db.saveVoipbellNotes(notes);
    res.json({ success: true });
  } catch(e) { res.status(500).json({ success: false, error: e.message }); }
});

// Debug log of the last VoIPBell portal operations (for diagnosing QR issues).
app.get('/api/manager/voipbell-debug', (req, res) => {
  res.json({ success: true, log: voipbell.getDebug() });
});

// Fetch a panel's VoIPBell softphone QR by voipbellAccount name (logs into the portal).
// Manager: open a new VoIPBell intercom account (eu1.voipbell.net) — same as ResidentEnroll.
app.post('/api/manager/voipbell/create', async (req, res) => {
  const { name, client, username, password } = req.body || {};
  const adminUser = process.env.ADMIN_USER || 'admin';
  if (username !== adminUser || password !== process.env.ADMIN_PASS) return res.status(401).json({ success: false, error: 'Unauthorized' });
  const acct = String(name || '').trim();
  if (!acct) return res.status(400).json({ success: false, error: 'חסר שם חשבון' });
  try {
    const out = await voipbell.createAccount(acct, client);
    try { await logActivity({ phoneNumber: username, action: 'voipbell_create', mac: null, details: { name: acct, already: !!out.already }, success: true }); } catch (e) {}
    res.json({ success: true, name: acct, ...out });
  } catch (e) {
    try { await logActivity({ phoneNumber: username, action: 'voipbell_create', mac: null, details: { name: acct, error: e.message }, success: false }); } catch (e2) {}
    res.status(502).json({ success: false, error: e.message, code: e.code || null });
  }
});

// Manager: diagnostics of the last VoIPBell create attempt (form fields the portal expects + messages it returned).
app.get('/api/manager/voipbell/create-debug', (req, res) => {
  res.json({ success: true, lastCreate: voipbell.getCreateDebug() });
});

// Manager: last existing VoIPBell account for a prefix (t98 / g510) + suggested next name.
app.get('/api/manager/voipbell/last', async (req, res) => {
  const prefix = String(req.query.prefix || '').trim();
  if (!['t98_5_', 'g510-'].includes(prefix.toLowerCase())) return res.status(400).json({ success: false, error: 'prefix לא תקין' });
  try { res.json({ success: true, ...(await voipbell.lastByPrefix(prefix)) }); }
  catch (e) { res.status(502).json({ success: false, error: e.message }); }
});

app.get('/api/manager/voipbell-qr', async (req, res) => {
  const account = req.query.account;
  if (!account) return res.status(400).json({ success: false, error: 'account required' });
  try {
    const r = await voipbell.getQrForAccount(account);
    res.json({ success: true, ...r });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

const PORT = process.env.PORT || 3000;
// ==================== RESIDENTS SYSTEM ====================

function generateBuildingCode() {
  return Math.floor(100000 + Math.random() * 900000).toString();
}

function generateBuildingPassword() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let pass = '';
  for (let i = 0; i < 6; i++) pass += chars[Math.floor(Math.random() * chars.length)];
  return pass;
}

// Manager: create building
app.post('/api/buildings/create', async (req, res) => {
  try {
    const { mac, address } = req.body;
    if (!mac || !address) return res.status(400).json({ success: false, error: 'mac and address required' });
    const cleanMac = mac.replace(/[:\-\s]/g, '').toUpperCase();
    const database = await require('./db').connectDB();
    const col = database.collection('buildings');
    // Check if MAC already exists
    const existing = await col.findOne({ mac: cleanMac });
    if (existing) return res.json({ success: false, error: 'Building with this MAC already exists' });
    const buildingCode = generateBuildingCode();
    const password = generateBuildingPassword();
    await col.insertOne({
      mac: cleanMac,
      address,
      buildingCode,
      password,
      createdAt: new Date(),
    });
    res.json({ success: true, buildingCode, password, mac: cleanMac, address });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Manager page: building (residents system) for a MAC — as main MAC or as an extra entrance
function findBuildingByMac(col, cleanMac) {
  return col.findOne({ $or: [{ mac: cleanMac }, { 'panels.mac': cleanMac }] });
}
function buildingAccess(b) {
  return {
    address: b.address,
    buildingCode: b.buildingCode,
    password: b.password,
    panels: b.panels || [{ mac: b.mac, label: 'כניסה ראשית' }],
    registrationMode: b.registrationMode || (b.openRegistration ? 'committee' : 'whitelist'),
    openRegistration: !!b.openRegistration,
  };
}

// Installer: open a committee (ועד) MANAGEMENT ACCOUNT for one of his own panels.
// Creates an installers-collection account (accountType 'committee') that logs in
// with the phone the installer supplies, carrying this panel (MAC + address +
// panelType). Stamped with the creating installer so the manager sees it under him.
app.post('/api/installer/create-committee', async (req, res) => {
  try {
    const phoneNumber = (req.body.phoneNumber || '').trim();          // creating installer
    const committeePhone = String(req.body.committeePhone || '').trim(); // the ועד login phone
    // Accept one or many panels: macs[] (preferred) or a single mac (back-compat).
    let macsIn = Array.isArray(req.body.macs) ? req.body.macs : (req.body.mac ? [req.body.mac] : []);
    const cleanMacs = [...new Set(macsIn.map(prCleanMac).filter(Boolean))];
    if (!phoneNumber || !cleanMacs.length) return res.status(400).json({ success: false, error: 'phoneNumber and at least one panel required' });
    if (!committeePhone) return res.status(400).json({ success: false, error: 'חובה להזין מספר טלפון לחשבון הועד' });
    for (const cm of cleanMacs) {
      if (!(await prInstallerOwnsMac(phoneNumber, cm))) return res.status(403).json({ success: false, error: 'not your panel' });
    }

    // Pull each chosen panel subdoc (address, panelType, voipbell, …) to copy onto the new account.
    const database = await require('./db').connectDB();
    const inst = await database.collection('installers').findOne({ phoneNumber });
    const macData = cleanMacs.map(cm => {
      const e = inst && (inst.macAddresses || []).find(m => prCleanMac(m.mac) === cm);
      return {
        mac: (e && e.mac) || cm,
        address: (e && e.address) || '',
        panelType: (e && e.panelType) || (inst && inst.panelType) || 'genesis7',
        voipbellAccount: (e && e.voipbellAccount) || '',
      };
    });
    const createdByName = (inst && inst.installerName) || '';

    let out;
    try {
      out = await db.createCommitteeAccount(committeePhone, macData, {
        createdByInstaller: phoneNumber, createdByName, panelType: macData[0] && macData[0].panelType
      });
    } catch (e) {
      // Duplicate phone or other validation → 409 with the message
      return res.status(409).json({ success: false, error: e.message });
    }
    try { await logActivity({ phoneNumber, action: 'committee_account_create', mac: cleanMacs.join(','), details: { committeePhone, panels: cleanMacs.length }, success: true }); } catch (e) {}
    res.json({ success: true, created: true, account: { phoneNumber: out.phoneNumber, password: out.password, panels: macData.map(m => ({ mac: m.mac, address: m.address })) } });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.get('/api/manager/building-by-mac/:mac', async (req, res) => {
  try {
    const cleanMac = req.params.mac.replace(/[:\-\s]/g, '').toUpperCase();
    const col = (await require('./db').connectDB()).collection('buildings');
    const b = await findBuildingByMac(col, cleanMac);
    res.json({ success: true, found: !!b, building: b ? buildingAccess(b) : null });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// Create a building for this MAC, or add the MAC as an entrance of an existing building (joinCode)
app.post('/api/manager/building-for-mac', async (req, res) => {
  try {
    const { mac, address, joinCode, label } = req.body;
    if (!mac) return res.status(400).json({ success: false, error: 'mac required' });
    const cleanMac = mac.replace(/[:\-\s]/g, '').toUpperCase();
    const col = (await require('./db').connectDB()).collection('buildings');

    const existing = await findBuildingByMac(col, cleanMac);
    if (existing) return res.json({ success: true, existed: true, building: buildingAccess(existing) });

    if (joinCode) {
      const b = await col.findOne({ buildingCode: joinCode });
      if (!b) return res.json({ success: false, error: 'הבניין לא נמצא' });
      const panels = b.panels || [{ mac: b.mac, label: 'כניסה ראשית' }];
      panels.push({ mac: cleanMac, label: (label || '').trim() || ('כניסה ' + (panels.length + 1)) });
      await col.updateOne({ buildingCode: joinCode }, { $set: { panels } });
      return res.json({ success: true, joined: true, building: buildingAccess({ ...b, panels }) });
    }

    if (!address || !address.trim()) return res.json({ success: false, error: 'נדרשת כתובת בניין' });
    let buildingCode;
    do { buildingCode = generateBuildingCode(); } while (await col.findOne({ buildingCode }));
    const doc = {
      mac: cleanMac,
      address: address.trim(),
      buildingCode,
      password: generateBuildingPassword(),
      panels: [{ mac: cleanMac, label: 'כניסה ראשית' }],
      createdAt: new Date(),
    };
    await col.insertOne(doc);
    res.json({ success: true, created: true, building: buildingAccess(doc) });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// Manager: list all buildings
app.get('/api/buildings', async (req, res) => {
  try {
    const database = await require('./db').connectDB();
    const buildings = await database.collection('buildings').find({}).sort({ createdAt: -1 }).toArray();
    // Normalize: ensure panels array exists on all buildings
    buildings.forEach(b => { if (!b.panels) b.panels = [{ mac: b.mac, label: 'כניסה ראשית' }]; });
    res.json({ success: true, buildings });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Manager: delete building
app.delete('/api/buildings/:code', async (req, res) => {
  try {
    const database = await require('./db').connectDB();
    await database.collection('buildings').deleteOne({ buildingCode: req.params.code });
    await database.collection('residents').deleteMany({ buildingCode: req.params.code });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Public: get building info by code (for registration page)
app.get('/api/buildings/info/:code', async (req, res) => {
  try {
    const database = await require('./db').connectDB();
    const building = await database.collection('buildings').findOne({ buildingCode: req.params.code });
    if (!building) return res.json({ success: false, error: 'Building not found' });
    res.json({ success: true, address: building.address, buildingCode: building.buildingCode });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Resident: self-register (multipart with photo)
// 'list' mode: a resident whose phone is on the list adds a family member (e.g. a child without a phone).
// Face only — no dialing contact, no app, no extra license. Up to 5 per resident. Uploaded straight to the panel.
const FAMILY_MAX = 5;
app.post('/api/residents/register-family', signupLimiter, upload.single('photo'), async (req, res) => {
  try {
    const { buildingCode, phone } = req.body || {};
    const firstName = String((req.body && req.body.firstName) || '').trim().slice(0, 40);
    if (!buildingCode || !phone || !firstName) return res.json({ success: false, error: 'חסרים פרטים' });
    if (!req.file) return res.json({ success: false, error: 'נא לצלם תמונה' });
    const database = await require('./db').connectDB();
    const building = await database.collection('buildings').findOne({ buildingCode });
    if (!building || building.registrationMode !== 'list') return res.json({ success: false, error: 'not_allowed' });
    const hit = await findPhoneInResidentLists(building, phone);
    if (!hit) return res.json({ success: false, error: 'not_found' });
    const parentPhone = String(phone).replace(/[-\s]/g, '');
    const col = database.collection('residents');
    const existing = await col.find({ buildingCode, familyMember: true, leftAt: { $exists: false } }).toArray();
    const mine = existing.filter(r => regNormPhone(r.parentPhone) === regNormPhone(parentPhone));
    if (mine.length >= FAMILY_MAX) return res.json({ success: false, error: 'max_family', max: FAMILY_MAX });
    const lastName = hit.lastName || '';
    const fullName = (firstName + ' ' + lastName).trim().toLowerCase();
    if (mine.some(r => ((r.firstName || '') + ' ' + (r.lastName || '')).trim().toLowerCase() === fullName))
      return res.json({ success: false, error: 'duplicate_name' });
    const result = await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream({ folder: 'genesistracer-residents', resource_type: 'image' },
        (error, result) => error ? reject(error) : resolve(result));
      stream.end(req.file.buffer);
    });
    const ins = await col.insertOne({
      buildingCode, mac: building.mac, firstName, lastName, apartment: hit.apartment, phone: '',
      parentPhone, familyMember: true, photoUrl: result.secure_url, status: 'approved', uploadedToPanel: false,
      selfRegistered: true, fromResidentList: true, createdAt: new Date(), registeredAt: new Date(),
    });
    const uploaded = await autoUploadResidentToPanel(ins.insertedId, building);
    regLog({ step: 'register_family', buildingCode, parentPhone, name: firstName + ' ' + lastName, residentId: String(ins.insertedId), reachedPanel: uploaded });
    res.json({ success: true, name: (firstName + ' ' + lastName).trim(), reachedPanel: uploaded, count: mine.length + 1, max: FAMILY_MAX });
  } catch (e) {
    console.error('register-family:', e.message);
    res.status(500).json({ success: false, error: 'שגיאה בשליחה' });
  }
});

app.post('/api/residents/register', upload.single('photo'), async (req, res) => {
  try {
    const { buildingCode, phone, residentId } = req.body;
    if (!buildingCode || !phone) {
      return res.status(400).json({ success: false, error: 'buildingCode and phone required' });
    }
    const cleanPhone = phone.replace(/[\-\s]/g, '');
    const database = await require('./db').connectDB();
    const building = await database.collection('buildings').findOne({ buildingCode });
    if (!building) return res.json({ success: false, error: 'Building code not found' });

    // Find the approved resident by phone
    const { ObjectId } = require('mongodb');
    let resident;
    if (residentId) {
      resident = await database.collection('residents').findOne({ _id: new ObjectId(residentId), buildingCode });
    }
    if (!resident) {
      resident = await database.collection('residents').findOne({ buildingCode, phone: cleanPhone });
    }

    regLog({ step: 'register', buildingCode, phone: cleanPhone, residentIdSent: residentId || null, mode: building.registrationMode || (building.openRegistration ? 'committee' : 'whitelist'),
      existingResident: regResSummary(resident), hasFile: !!req.file, path: building.registrationMode === 'list' ? 'list_mode' : (resident ? (resident.status === 'registered' ? 'already_registered' : 'existing_record → save only, NO panel upload') : 'no_record → mode branch') });
    if (building.registrationMode === 'list') {
      // Phone must be on the list; name + apartment from the list; reuse any old record of this phone; face goes straight to the panel.
      const hit = await findPhoneInResidentLists(building, phone);
      if (!hit) return res.json({ success: false, error: 'not_found' });
      let photoUrl = null;
      if (req.file) {
        const result = await new Promise((resolve, reject) => {
          const stream = cloudinary.uploader.upload_stream(
            { folder: 'genesistracer-residents', resource_type: 'image' },
            (error, result) => error ? reject(error) : resolve(result)
          );
          stream.end(req.file.buffer);
        });
        photoUrl = result.secure_url;
      }
      const col = database.collection('residents');
      const old = await col.findOne({ buildingCode, phone: cleanPhone });
      const fields = { mac: building.mac, firstName: hit.firstName, lastName: hit.lastName, apartment: hit.apartment, phone: cleanPhone,
        photoUrl, status: 'approved', uploadedToPanel: false, selfRegistered: true, fromResidentList: true, registeredAt: new Date() };
      let rid;
      if (old) {
        const om = String(old.photoUrl || '').match(/\/(genesistracer-residents\/[^./?]+)/);
        if (om) { try { await cloudinary.uploader.destroy(om[1], { resource_type: 'image' }); } catch (e) {} }
        await col.updateOne({ _id: old._id }, { $set: fields, $unset: { leftAt: '', photoDeletedAt: '' } });
        rid = old._id;
      } else {
        rid = (await col.insertOne({ buildingCode, ...fields, createdAt: new Date() })).insertedId;
      }
      const uploaded = await autoUploadResidentToPanel(rid, building);
      regLog({ step: 'register_list_upload', buildingCode, phone: cleanPhone, name: hit.firstName + ' ' + hit.lastName, residentId: String(rid), reusedOldRecord: !!old, reachedPanel: uploaded });
      return res.json({ success: true, autoUploaded: true, reachedPanel: uploaded });
    }
    if (!resident) {
      // Self-registration modes for unknown phones:
      //   'committee' → create as pending (committee approves before panel)
      //   'open'      → create as approved AND auto-upload face to panel immediately
      // (mode is derived from registrationMode, falling back to the legacy openRegistration flag)
      const mode = building.registrationMode || (building.openRegistration ? 'committee' : 'whitelist');
      if (mode === 'committee' || mode === 'open') {
        const { firstName, lastName, apartment } = req.body;
        let photoUrl = null;
        if (req.file) {
          const result = await new Promise((resolve, reject) => {
            const stream = cloudinary.uploader.upload_stream(
              { folder: 'genesistracer-residents', resource_type: 'image' },
              (error, result) => error ? reject(error) : resolve(result)
            );
            stream.end(req.file.buffer);
          });
          photoUrl = result.secure_url;
        }
        const isOpen = (mode === 'open');
        const insertResult = await database.collection('residents').insertOne({
          buildingCode,
          mac: building.mac,
          firstName: (firstName || '').trim(),
          lastName: (lastName || '').trim(),
          phone: cleanPhone,
          apartment: (apartment || '').trim(),
          photoUrl,
          status: isOpen ? 'approved' : 'pending',
          uploadedToPanel: false,
          selfRegistered: true,
          createdAt: new Date(),
          registeredAt: new Date(),
        });
        if (isOpen) {
          // Wait for the panel upload to finish BEFORE responding, so it isn't
          // killed mid-flight on Render. Reports back whether it reached the panel.
          const uploaded = await autoUploadResidentToPanel(insertResult.insertedId, building);
          return res.json({ success: true, autoUploaded: true, reachedPanel: uploaded });
        }
        return res.json({ success: true, pending: true });
      }
      if (mode === 'list') {
        // Name + apartment come from the resident list, never from the form.
        const hit = await findPhoneInResidentLists(building, phone);
        if (!hit) return res.json({ success: false, error: 'not_found' });
        let photoUrl = null;
        if (req.file) {
          const result = await new Promise((resolve, reject) => {
            const stream = cloudinary.uploader.upload_stream(
              { folder: 'genesistracer-residents', resource_type: 'image' },
              (error, result) => error ? reject(error) : resolve(result)
            );
            stream.end(req.file.buffer);
          });
          photoUrl = result.secure_url;
        }
        const insertResult = await database.collection('residents').insertOne({
          buildingCode, mac: building.mac,
          firstName: hit.firstName, lastName: hit.lastName, phone: cleanPhone, apartment: hit.apartment,
          photoUrl, status: 'approved', uploadedToPanel: false, selfRegistered: true, fromResidentList: true,
          createdAt: new Date(), registeredAt: new Date(),
        });
        // The list was already approved by the manager → upload the face right away (like 'open').
        const uploaded = await autoUploadResidentToPanel(insertResult.insertedId, building);
        regLog({ step: 'register_list_upload', buildingCode, phone: cleanPhone, name: hit.firstName + ' ' + hit.lastName, residentId: String(insertResult.insertedId), reachedPanel: uploaded });
        return res.json({ success: true, autoUploaded: true, reachedPanel: uploaded });
      }
      return res.json({ success: false, error: 'not_found' });
    }
    if (resident.status === 'registered') return res.json({ success: false, error: 'already_registered' });

    // Upload photo to Cloudinary
    let photoUrl = null;
    if (req.file) {
      const result = await new Promise((resolve, reject) => {
        const stream = cloudinary.uploader.upload_stream(
          { folder: 'genesistracer-residents', resource_type: 'image' },
          (error, result) => error ? reject(error) : resolve(result)
        );
        stream.end(req.file.buffer);
      });
      photoUrl = result.secure_url;
    }

    // Update the approved record to registered
    await database.collection('residents').updateOne(
      { _id: resident._id },
      { $set: { status: 'registered', photoUrl, registeredAt: new Date() } }
    );

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Committee: login + get residents
app.post('/api/committee/login', async (req, res) => {
  try {
    const { buildingCode, password } = req.body;
    const database = await require('./db').connectDB();
    const building = await database.collection('buildings').findOne({ buildingCode, password });
    if (!building) return res.json({ success: false, error: 'Invalid building code or password' });
    res.json({ success: true, address: building.address, buildingCode: building.buildingCode });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Toggle hiding the "פנים בפנל Genesis" section from the committee for a building
app.post('/api/buildings/:code/hide-panel-faces', async (req, res) => {
  try {
    const { username, password, hide } = req.body;
    if (username !== process.env.ADMIN_USER || password !== process.env.ADMIN_PASS) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }
    const database = await require('./db').connectDB();
    const r = await database.collection('buildings').updateOne(
      { buildingCode: req.params.code },
      { $set: { hidePanelFaces: !!hide } }
    );
    if (!r.matchedCount) return res.json({ success: false, error: 'Building not found' });
    res.json({ success: true, hidePanelFaces: !!hide });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Toggle open registration (committee-approval mode) for a building — LEGACY (kept for compatibility)
app.post('/api/buildings/:code/open-registration', async (req, res) => {
  try {
    const { username, password, open } = req.body;
    if (username !== process.env.ADMIN_USER || password !== process.env.ADMIN_PASS) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }
    const database = await require('./db').connectDB();
    const r = await database.collection('buildings').updateOne(
      { buildingCode: req.params.code },
      { $set: { openRegistration: !!open, registrationMode: open ? 'committee' : 'whitelist' } }
    );
    if (!r.matchedCount) return res.json({ success: false, error: 'Building not found' });
    res.json({ success: true, openRegistration: !!open });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Set registration mode: 'whitelist' | 'committee' | 'open'
app.post('/api/buildings/:code/registration-mode', async (req, res) => {
  try {
    const { username, password, mode } = req.body;
    if (username !== process.env.ADMIN_USER || password !== process.env.ADMIN_PASS) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }
    if (!['whitelist', 'committee', 'open', 'list'].includes(mode)) {
      return res.json({ success: false, error: 'Invalid mode' });
    }
    const database = await require('./db').connectDB();
    const r = await database.collection('buildings').updateOne(
      { buildingCode: req.params.code },
      { $set: { registrationMode: mode, openRegistration: (mode === 'committee') } }
    );
    if (!r.matchedCount) return res.json({ success: false, error: 'Building not found' });
    res.json({ success: true, registrationMode: mode });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Committee: manually mark a pending resident as approved (dismiss the pending badge)
app.post('/api/committee/approve-resident', async (req, res) => {
  try {
    const { buildingCode, password, residentId } = req.body;
    const database = await require('./db').connectDB();
    const building = await database.collection('buildings').findOne({ buildingCode, password });
    if (!building) return res.status(401).json({ success: false, error: 'Unauthorized' });
    const { ObjectId } = require('mongodb');
    await database.collection('residents').updateOne(
      { _id: new ObjectId(residentId), buildingCode },
      { $set: { status: 'approved', approvedAt: new Date() } }
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/committee/residents/:code', async (req, res) => {
  try {
    const { password, username, managerPass } = req.query;
    const database = await require('./db').connectDB();
    let building;
    // Manager bypass (from building-admin drawer)
    if (username && managerPass && username === process.env.ADMIN_USER && managerPass === process.env.ADMIN_PASS) {
      building = await database.collection('buildings').findOne({ buildingCode: req.params.code });
    } else {
      building = await database.collection('buildings').findOne({ buildingCode: req.params.code, password });
    }
    if (!building) return res.status(401).json({ success: false, error: 'Unauthorized' });
    const residents = await database.collection('residents')
      .find({ buildingCode: req.params.code })
      .sort({ apartment: 1 })
      .toArray();
    res.json({ success: true, residents, address: building.address });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Committee: delete resident
app.delete('/api/committee/residents/:id', async (req, res) => {
  try {
    const { password, buildingCode, username } = req.query;
    const { ObjectId } = require('mongodb');
    const database = await require('./db').connectDB();
    let building;
    if (username && username === process.env.ADMIN_USER) {
      building = await database.collection('buildings').findOne({ buildingCode });
    } else {
      building = await database.collection('buildings').findOne({ buildingCode, password });
    }
    if (!building) return res.status(401).json({ success: false, error: 'Unauthorized' });
    await database.collection('residents').deleteOne({ _id: new ObjectId(req.params.id), buildingCode });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});



// Committee: upload resident face(s) to the panel
// In-memory store for running committee face-upload jobs (progress polling)
const uploadFacesJobs = {};

app.post('/api/committee/upload-faces', async (req, res) => {
  try {
    const { buildingCode, password, residentIds } = req.body;
    console.log(`📤 [upload-faces] request: building=${buildingCode} residents=${(residentIds||[]).length} panelMac=${req.body.panelMac || '(building default)'}`);
    if (!buildingCode || !password || !Array.isArray(residentIds) || !residentIds.length) {
      console.log('📤 [upload-faces] ❌ missing required fields');
      return res.status(400).json({ success: false, error: 'buildingCode, password and residentIds required' });
    }
    const database = await require('./db').connectDB();

    // Verify committee credentials
    const building = await database.collection('buildings').findOne({ buildingCode, password });
    if (!building) {
      console.log(`📤 [upload-faces] ❌ unauthorized for building=${buildingCode}`);
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }

    const jobId = 'upl_' + Date.now() + '_' + Math.random().toString(36).slice(2);
    uploadFacesJobs[jobId] = {
      status: 'starting',   // starting | running | done | error
      stage: 'מתחבר לפנל...',
      done: 0,
      total: 0,
      uploaded: 0,
      skipped: 0,
      failed: 0,
      currentName: null,
      results: [],
      error: null,
      startedAt: Date.now(),
    };
    res.json({ success: true, jobId });

    runUploadFacesJob(jobId, buildingCode, building, residentIds, req.body.panelMac).catch(e => {
      console.log(`📤 [upload-faces] ❌ UNHANDLED ERROR: ${e.message}\n${e.stack}`);
      if (uploadFacesJobs[jobId]) {
        uploadFacesJobs[jobId].status = 'error';
        uploadFacesJobs[jobId].error = e.message;
        uploadFacesJobs[jobId].finishedAt = Date.now();
      }
    });
  } catch (err) {
    console.log(`📤 [upload-faces] ❌ UNHANDLED ERROR: ${err.message}\n${err.stack}`);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Poll upload-faces job progress
app.get('/api/committee/upload-faces/status/:jobId', (req, res) => {
  const job = uploadFacesJobs[req.params.jobId];
  if (!job) return res.status(404).json({ success: false, error: 'Job not found' });
  res.json({ success: true, job });
  if ((job.status === 'done' || job.status === 'error') && Date.now() - (job.finishedAt || 0) > 5 * 60 * 1000) {
    delete uploadFacesJobs[req.params.jobId];
  }
});

async function runUploadFacesJob(jobId, buildingCode, building, residentIds, panelMac) {
  const job = uploadFacesJobs[jobId];
  job.status = 'running';
  const { ObjectId } = require('mongodb');
  const database = await require('./db').connectDB();

  // Resolve panel address via NexHome lookup (same flow as /api/lookup)
  // Use selected panel MAC if provided, otherwise fall back to building's primary MAC
  const rawMac = panelMac || building.mac;
  const cleanMac = rawMac.replace(/[:\-\s]/g, '').toUpperCase();
  console.log(`📤 [upload-faces] resolving panel mac=${cleanMac}`);
  job.stage = 'מאתר את הפנל...';
  let panelAddress;
  try {
    panelAddress = await resolvePanelAddress(cleanMac);
  } catch (e) {
    console.log(`📤 [upload-faces] ❌ resolvePanelAddress threw: ${e.message}`);
    job.status = 'error'; job.error = 'Could not reach panel: ' + e.message; job.finishedAt = Date.now();
    return;
  }
  if (!panelAddress) {
    console.log(`📤 [upload-faces] ❌ panel not found/offline mac=${cleanMac}`);
    job.status = 'error'; job.error = 'Panel not found / offline'; job.finishedAt = Date.now();
    return;
  }
  console.log(`📤 [upload-faces] panel resolved → ${panelAddress}`);

  const [host, portStr] = panelAddress.split(':');
  const port = parseInt(portStr) || 80;

  // Login to panel
  job.stage = 'מתחבר לפנל...';
  const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
  const token = loginRes?.data?.token;
  if (!token) {
    console.log(`📤 [upload-faces] ❌ panel login failed at ${host}:${port} — response: ${JSON.stringify(loginRes).slice(0,200)}`);
    job.status = 'error'; job.error = 'Panel login failed'; job.finishedAt = Date.now();
    return;
  }
  console.log(`📤 [upload-faces] ✅ panel login OK at ${host}:${port}`);

  // Get existing faces on panel to prevent duplicates (paged — panel may have 500+ faces)
  job.stage = 'בודק פנים קיימים בפנל...';
  const existingFaces = await getAllPanelFaces(host, port, token);
  const existingNames = new Set(existingFaces.map(p => (p.label || '').trim().toLowerCase()));
  console.log(`📤 [upload-faces] existing faces on panel: ${existingFaces.length}`);

  // Fetch the residents
  job.stage = 'שולף דיירים מהמערכת...';
  const residents = await database.collection('residents')
    .find({ _id: { $in: residentIds.map(id => new ObjectId(id)) }, buildingCode })
    .toArray();
  console.log(`📤 [upload-faces] matched ${residents.length}/${residentIds.length} residents in DB`);

  job.total = residents.length;
  job.stage = 'מעלה פנים...';

  for (const r of residents) {
    const name = (r.firstName + ' ' + r.lastName).trim();
    job.currentName = name;
    try {
      if (!r.photoUrl) {
        console.log(`📤 [upload-faces]   ⏭️ ${name}: no photoUrl`);
        job.results.push({ id: r._id, name, success: false, error: 'No photo' });
        job.failed++; job.done++;
        continue;
      }
      // Skip if name already exists on panel
      if (existingNames.has(name.toLowerCase())) {
        console.log(`📤 [upload-faces]   ⏭️ ${name}: already on panel`);
        job.results.push({ id: r._id, name, success: false, error: 'Already on panel' });
        job.skipped++; job.done++;
        // Still mark as uploaded since they're already there
        await database.collection('residents').updateOne({ _id: r._id }, { $set: { uploadedToPanel: true, uploadedAt: new Date(), status: 'approved' } });
        await purgeResidentPhotoAfterUpload(database, r);
        continue;
      }
      await uploadFaceToPanel(host, port, token, name, r.photoUrl);
      console.log(`📤 [upload-faces]   ✅ ${name}: uploaded`);
      // Mark as uploaded in DB
      await database.collection('residents').updateOne({ _id: r._id }, { $set: { uploadedToPanel: true, uploadedAt: new Date(), status: 'approved' } });
      await purgeResidentPhotoAfterUpload(database, r);
      job.results.push({ id: r._id, name, success: true });
      job.uploaded++;
    } catch (e) {
      console.log(`📤 [upload-faces]   ❌ ${name}: ${e.message}`);
      job.results.push({ id: r._id, name, success: false, error: e.message });
      job.failed++;
    }
    job.done++;
  }

  console.log(`📤 [upload-faces] done: uploaded=${job.uploaded} skipped=${job.skipped} failed=${job.failed} total=${job.results.length}`);
  job.currentName = null;
  job.stage = 'הושלם';
  job.status = 'done';
  job.finishedAt = Date.now();
}

// Resolve a MAC to panel host:port via NexHome (reuses lookup logic)
// Auto-upload a single resident's face to the building's panel immediately (open mode 3).
// Runs in the background — errors are logged but never block the resident's registration.
async function autoUploadResidentToPanel(residentId, building) {
  const regUp = (msg) => { console.log(msg); try { regLog({ step: 'auto_upload', residentId: String(residentId), msg }); } catch (e) {} };
  try {
    const { ObjectId } = require('mongodb');
    const database = await require('./db').connectDB();
    const resident = await database.collection('residents').findOne({ _id: new ObjectId(residentId) });
    if (!resident || !resident.photoUrl) { regUp('🔓 auto-upload: no resident/photo'); return false; }

    const cleanMac = (building.mac || '').replace(/[:\-\s]/g, '').toUpperCase();
    regUp(`🔓 auto-upload: START resident=${resident.firstName} ${resident.lastName} mac=${cleanMac}`);
    let r1 = await resolvePanelAddressDetailed(cleanMac, false);
    let panelAddress = r1.addr;
    if (!panelAddress) {
      regUp('🔓 auto-upload: ⚠ panel lookup failed (try 1): ' + JSON.stringify(r1.d));
      await new Promise(r => setTimeout(r, 1500));
      const r2 = await resolvePanelAddressDetailed(cleanMac, true);   // retry with a fresh NexHome login
      panelAddress = r2.addr;
      regUp('🔓 auto-upload: ' + (panelAddress ? '✓' : '❌') + ' panel lookup (try 2, fresh login): ' + JSON.stringify(r2.d));
    }
    if (!panelAddress) { regUp(`🔓 auto-upload: ❌ panel ${cleanMac} not found/offline`); return false; }
    regUp(`🔓 auto-upload: panel resolved → ${panelAddress}`);

    const [host, portStr] = panelAddress.split(':');
    const port = parseInt(portStr) || 80;
    const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
    const token = loginRes?.data?.token;
    if (!token) { regUp('🔓 auto-upload: ❌ panel login failed'); return false; }

    const name = (resident.firstName + ' ' + resident.lastName).trim();
    // Skip if a face with this name already exists on the panel
    const existing = await getAllPanelFaces(host, port, token);
    if (existing.some(f => (f.label || '').trim().toLowerCase() === name.toLowerCase())) {
      regUp(`🔓 auto-upload: ${name} already on panel`);
      await database.collection('residents').updateOne({ _id: resident._id },
        { $set: { uploadedToPanel: true, uploadedAt: new Date(), status: 'approved' } });
      await purgeResidentPhotoAfterUpload(database, resident);
      return true;
    }

    await uploadFaceToPanel(host, port, token, name, resident.photoUrl);
    await database.collection('residents').updateOne({ _id: resident._id },
      { $set: { uploadedToPanel: true, uploadedAt: new Date(), status: 'approved' } });
    regUp(`🔓 auto-upload: ✅ ${name} uploaded to panel ${host}:${port}`);
    regUp('🔓 auto-upload: photo removed from server: ' + await purgeResidentPhotoAfterUpload(database, resident));
    return true;
  } catch (e) {
    regUp(`🔓 auto-upload: ❌ ${e.message}`);
    return false;
  }
}

async function resolvePanelAddress(cleanMac) {
  const auth = await getAuthToken('face-upload');
  const macData = await searchMac(auth, cleanMac);
  const macEntry = (macData?.result?.elements || macData?.result?.list || [])[0];
  if (!macEntry) return null;
  const communityId = macEntry.usedCommunityId || macEntry.communityId;
  const deviceData = await getDeviceByMac(auth, cleanMac, communityId);
  const deviceEntry = (deviceData?.result?.elements || deviceData?.result?.list || [])[0];
  if (!deviceEntry) return null;
  const reverseLoginData = await getReverseLoginInfo(auth, deviceEntry.id, communityId);
  const ip = reverseLoginData?.result?.targetHost || null;
  const port = reverseLoginData?.result?.targetPort || null;
  return ip && port ? `${ip}:${port}` : null;
}

// Retry job (hourly): automatic-mode residents with a photo that never reached the panel.
// Main panel only (building.mac), same as the first attempt. Gives up 7 days after registration
// (then upload is manual from the committee portal). Max 30 per run; each try is in register-debug.
let FACE_RETRY_RUNNING = false;
async function retryPendingFaceUploads() {
  if (FACE_RETRY_RUNNING) return;
  FACE_RETRY_RUNNING = true;
  try {
    const database = await require('./db').connectDB();
    const pending = await database.collection('residents').find({
      status: 'approved', uploadedToPanel: { $ne: true }, photoUrl: { $exists: true, $ne: null }, selfRegistered: true,
      registeredAt: { $gte: new Date(Date.now() - 7 * 24 * 3600 * 1000) },
    }).sort({ registeredAt: 1 }).limit(30).toArray();
    if (!pending.length) return;
    const buildings = {};
    for (const r of pending) {
      if (!(r.buildingCode in buildings)) buildings[r.buildingCode] = await database.collection('buildings').findOne({ buildingCode: r.buildingCode });
      const b = buildings[r.buildingCode];
      const mode = b ? (b.registrationMode || (b.openRegistration ? 'committee' : 'whitelist')) : null;
      if (!b || !['list', 'open'].includes(mode)) continue;   // only automatic modes
      if (b._offline) continue;                              // panel already failed this run → skip its other residents
      await database.collection('residents').updateOne({ _id: r._id }, { $inc: { uploadRetries: 1 }, $set: { lastUploadRetryAt: new Date() } });
      const ok = await autoUploadResidentToPanel(r._id, b);
      regLog({ step: 'retry_upload', buildingCode: r.buildingCode, residentId: String(r._id), name: ((r.firstName || '') + ' ' + (r.lastName || '')).trim(), retries: (r.uploadRetries || 0) + 1, reachedPanel: ok });
      if (!ok) b._offline = true;
    }
  } catch (e) { console.error('retryPendingFaceUploads:', e.message); }
  finally { FACE_RETRY_RUNNING = false; }
}

// Same as resolvePanelAddress but reports which step failed (used by face auto-upload + register-debug).
// forceRelogin: drop the cached NexHome token of the chosen account first (stale/kicked session).
async function resolvePanelAddressDetailed(cleanMac, forceRelogin) {
  const d = { mac: cleanMac };
  try {
    if (forceRelogin) { const acc = NEXHOME_ACCOUNTS[roundRobinIndex % NEXHOME_ACCOUNTS.length]; if (acc) acc.expiresAt = 0; }
    const auth = await getAuthToken('face-upload');
    d.account = auth && auth.username;
    const macData = await searchMac(auth, cleanMac);
    const macEntry = (macData?.result?.elements || macData?.result?.list || [])[0];
    if (!macEntry) { d.failedAt = 'searchMac'; d.resp = JSON.stringify(macData || null).slice(0, 300); return { addr: null, d }; }
    const communityId = macEntry.usedCommunityId || macEntry.communityId;
    const deviceData = await getDeviceByMac(auth, cleanMac, communityId);
    const deviceEntry = (deviceData?.result?.elements || deviceData?.result?.list || [])[0];
    if (!deviceEntry) { d.failedAt = 'getDeviceByMac'; d.resp = JSON.stringify(deviceData || null).slice(0, 300); return { addr: null, d }; }
    const rl = await getReverseLoginInfo(auth, deviceEntry.id, communityId);
    const ip = rl?.result?.targetHost || null, port = rl?.result?.targetPort || null;
    if (!(ip && port)) { d.failedAt = 'reverseLogin'; d.resp = JSON.stringify(rl || null).slice(0, 300); return { addr: null, d }; }
    return { addr: `${ip}:${port}`, d };
  } catch (e) { d.failedAt = 'exception'; d.error = e.message; return { addr: null, d }; }
}

// Upload a single face: download from Cloudinary, then panel 2-step (image + access record) via curl
function uploadFaceToPanel(host, port, token, name, photoUrl) {
  return new Promise((resolve, reject) => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const tmpImg = path.join(os.tmpdir(), `face_${Date.now()}.jpg`);

    // Step A: download image from Cloudinary to temp file
    axios.get(photoUrl, { responseType: 'arraybuffer', timeout: 20000 })
      .then(imgRes => {
        fs.writeFileSync(tmpImg, Buffer.from(imgRes.data));

        // Step B: upload image to panel (multipart) via curl
        const uploadCmd = `curl -s --max-time 20 -X POST ` +
          `-H "Authorization: Bearer ${token}" ` +
          `-F "file=@${tmpImg};type=image/jpeg" ` +
          `"http://${host}:${port}/api/v1/access/image/jpg"`;

        exec(uploadCmd, { maxBuffer: 1024 * 1024 }, (err, stdout) => {
          console.log('📤 Image upload response:', (stdout || '').slice(0, 300));
          if (err) { fs.unlink(tmpImg, () => {}); return reject(new Error('image upload failed: ' + err.message)); }
          let serverFile;
          try {
            const parsed = JSON.parse(stdout);
            serverFile = parsed?.data?.name || parsed?.data?.filename || parsed?.name || parsed?.data?.face_picture_name || parsed?.data;
          } catch(e) {
            fs.unlink(tmpImg, () => {});
            return reject(new Error('bad image response: ' + (stdout || '').slice(0,100)));
          }
          if (!serverFile) { fs.unlink(tmpImg, () => {}); return reject(new Error('no filename in: ' + (stdout || '').slice(0,100))); }
          console.log('📁 Server filename:', serverFile);

          // Step C: create the access record with the face (exact body from panel HAR)
          const accessBody = JSON.stringify({
            label: name,
            effective_date: Date.now(),
            expired_date: 7258175999000,
            valid_weekdays: [0, 1, 2, 3, 4, 5, 6],
            valid_count: -1,
            facePictureName: serverFile,
            content: serverFile,
            valid_periods: JSON.stringify([{ begin: '00:00:00', end: '23:59:59' }]),
            valid_door: '1',
          });
          const tmpJson = path.join(os.tmpdir(), `access_${Date.now()}.json`);
          fs.writeFileSync(tmpJson, accessBody);

          const accessCmd = `curl -s --max-time 15 -X POST ` +
            `-H "Authorization: Bearer ${token}" ` +
            `-H "Content-Type: application/json;charset=UTF-8" ` +
            `--data @${tmpJson} ` +
            `"http://${host}:${port}/api/v1/access"`;

          exec(accessCmd, { maxBuffer: 1024 * 1024 }, (err2, stdout2) => {
            console.log('📥 Access record response:', (stdout2 || '').slice(0, 300));
            fs.unlink(tmpImg, () => {});
            fs.unlink(tmpJson, () => {});
            if (err2) return reject(new Error('access record failed: ' + err2.message));
            try {
              const parsed2 = JSON.parse(stdout2);
              if (parsed2?.status && parsed2.status !== 'OK' && parsed2.status !== 0 && parsed2.status !== '0') {
                return reject(new Error('panel: ' + (parsed2.error || parsed2.status || JSON.stringify(parsed2).slice(0,80))));
              }
              if (parsed2?.error) {
                return reject(new Error('panel: ' + parsed2.error));
              }
            } catch(e) { /* non-JSON, assume ok */ }
            resolve(true);
          });
        });
      })
      .catch(e => reject(new Error('photo download failed')));
  });
}



// Committee: delete resident face(s) from the panel
app.post('/api/committee/delete-faces', async (req, res) => {
  try {
    const { buildingCode, password, residentIds } = req.body;
    if (!buildingCode || !password || !Array.isArray(residentIds) || !residentIds.length) {
      return res.status(400).json({ success: false, error: 'buildingCode, password and residentIds required' });
    }
    const { ObjectId } = require('mongodb');
    const database = await require('./db').connectDB();

    const building = await database.collection('buildings').findOne({ buildingCode, password });
    if (!building) return res.status(401).json({ success: false, error: 'Unauthorized' });

    // Use selected panel MAC if provided, otherwise fall back to building's primary MAC
    const rawMac = req.body.panelMac || building.mac;
    const cleanMac = rawMac.replace(/[:\-\s]/g, '').toUpperCase();
    let panelAddress;
    try {
      panelAddress = await resolvePanelAddress(cleanMac);
    } catch (e) {
      return res.json({ success: false, error: 'Could not reach panel: ' + e.message });
    }
    if (!panelAddress) return res.json({ success: false, error: 'Panel not found / offline' });

    const [host, portStr] = panelAddress.split(':');
    const port = parseInt(portStr) || 80;

    const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
    const token = loginRes?.data?.token;
    if (!token) return res.json({ success: false, error: 'Panel login failed' });

    // Get the full access list from the panel (to map name → id) — paged
    const panelList = await getAllPanelFaces(host, port, token);

    const residents = await database.collection('residents')
      .find({ _id: { $in: residentIds.map(id => new ObjectId(id)) }, buildingCode })
      .toArray();

    const results = [];
    for (const r of residents) {
      const name = (r.firstName + ' ' + r.lastName).trim();
      try {
        // Find matching access record(s) by label
        const matches = panelList.filter(p => (p.label || '').trim() === name);
        if (!matches.length) {
          results.push({ id: r._id, name, success: false, error: 'Not found on panel' });
          continue;
        }
        // Delete all matching records (in case of duplicates)
        for (const m of matches) {
          await deleteFaceFromPanel(host, port, token, m.id);
        }
        results.push({ id: r._id, name, success: true, deleted: matches.length });
      } catch (e) {
        results.push({ id: r._id, name, success: false, error: e.message });
      }
    }

    const ok = results.filter(x => x.success).length;
    const fail = results.length - ok;
    res.json({ success: true, deleted: ok, failed: fail, results });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Delete access record(s) from the panel via batchdelete (via curl)
function deleteFaceFromPanel(host, port, token, accessId) {
  return new Promise((resolve, reject) => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    // The panel returns ids as NUMBERS and only matches numbers in batchdelete.
    // A string id ("49") is silently ignored — it returns OK but deletes nothing.
    const numId = Number(accessId);
    const idForDelete = Number.isFinite(numId) ? numId : accessId;
    const tmpJson = path.join(os.tmpdir(), `del_${Date.now()}.json`);
    fs.writeFileSync(tmpJson, JSON.stringify({ list: [idForDelete] }));

    const cmd = `curl -s --max-time 15 -X POST ` +
      `-H "Authorization: Bearer ${token}" ` +
      `-H "Content-Type: application/json;charset=UTF-8" ` +
      `--data @${tmpJson} ` +
      `"http://${host}:${port}/api/v1/access/batchdelete"`;
    console.log(`🗑 Deleting face id=${accessId} from ${host}:${port}`);
    exec(cmd, { maxBuffer: 1024 * 1024 }, (err, stdout) => {
      fs.unlink(tmpJson, () => {});
      console.log('Delete response:', (stdout || '').slice(0, 200));
      if (err) return reject(new Error('delete failed: ' + err.message));
      try {
        const parsed = JSON.parse(stdout);
        if (parsed?.status && parsed.status !== 'OK' && parsed?.error) {
          return reject(new Error(parsed.error.message || parsed.error));
        }
      } catch(e) { /* assume ok */ }
      resolve(true);
    });
  });
}



// Committee: list all faces currently on the panel
app.post('/api/committee/panel-faces', async (req, res) => {
  try {
    const { buildingCode, password } = req.body;
    const database = await require('./db').connectDB();
    const building = await database.collection('buildings').findOne({ buildingCode, password });
    if (!building) return res.status(401).json({ success: false, error: 'Unauthorized' });

    // Use selected panel MAC if provided, otherwise fall back to building's primary MAC
    const rawMac = req.body.panelMac || building.mac;
    const cleanMac = rawMac.replace(/[:\-\s]/g, '').toUpperCase();
    let panelAddress;
    try {
      panelAddress = await resolvePanelAddress(cleanMac);
    } catch (e) {
      return res.json({ success: false, error: 'Could not reach panel: ' + e.message });
    }
    if (!panelAddress) return res.json({ success: false, error: 'Panel not found / offline' });

    const [host, portStr] = panelAddress.split(':');
    const port = parseInt(portStr) || 80;

    const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
    const token = loginRes?.data?.token;
    if (!token) return res.json({ success: false, error: 'Panel login failed' });

    const rawList = await getAllPanelFaces(host, port, token);

    // Fetch each face image as base64 (panel serves them at /api/v1/access/image/{file})
    // noPhotos: the committee list shows names only — skip the image downloads (private + much faster)
    const noPhotos = !!req.body.noPhotos;
    const list = [];
    for (const p of rawList) {
      let photoBase64 = null;
      if (!noPhotos) try {
        // Image URL uses the record id (e.g. 31.jpg) with ?id= query — no auth header needed
        const imgUrl = `http://${host}:${port}/api/v1/access/image/${p.id}.jpg?id=${p.id}`;
        const imgRes = await axios.get(imgUrl, {
          responseType: 'arraybuffer',
          timeout: 15000,
          headers: { 'Referer': `http://${host}:${port}/`, 'Accept': 'application/json, text/plain, */*' },
        });
        const buf = Buffer.from(imgRes.data);
        if (buf.length > 100) {
          photoBase64 = 'data:image/jpeg;base64,' + buf.toString('base64');
        }
        console.log(`📷 Face ${p.id} (${p.label}): ${buf.length} bytes`);
      } catch (e) {
        console.log(`📷 Face ${p.id} image failed: ${e.message}`);
      }
      list.push({
        id: p.id,
        name: p.label,
        type: p.type,
        validFloor: p.valid_floor,
        createdTime: p.created_time,
        photo: photoBase64,
      });
    }

    res.json({ success: true, faces: list, total: list.length });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


// Committee: delete a face from the panel by its panel ID directly
app.post('/api/committee/delete-panel-id', async (req, res) => {
  try {
    const { buildingCode, password, panelId, panelMac } = req.body;
    if (!buildingCode || !password || panelId === undefined) {
      return res.status(400).json({ success: false, error: 'buildingCode, password, panelId required' });
    }
    const database = await require('./db').connectDB();
    const building = await database.collection('buildings').findOne({ buildingCode, password });
    if (!building) return res.status(401).json({ success: false, error: 'Unauthorized' });

    const rawMac = panelMac || building.mac;
    const cleanMac = rawMac.replace(/[:\-\s]/g, '').toUpperCase();
    console.log(`🗑 delete-panel-id: id=${panelId} mac=${cleanMac} (requested panelMac=${panelMac||'none'})`);
    const panelAddress = await resolvePanelAddress(cleanMac);
    if (!panelAddress) return res.json({ success: false, error: 'Panel not found / offline' });

    const [host, portStr] = panelAddress.split(':');
    const port = parseInt(portStr) || 80;
    const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
    const token = loginRes?.data?.token;
    if (!token) return res.json({ success: false, error: 'Panel login failed' });

    await deleteFaceFromPanel(host, port, token, panelId);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


// Committee: import panel faces into residents collection (save permanently)
app.post('/api/committee/import-faces', async (req, res) => {
  try {
    const { buildingCode, password, panelMac } = req.body;
    const database = await require('./db').connectDB();
    const building = await database.collection('buildings').findOne({ buildingCode, password });
    if (!building) return res.status(401).json({ success: false, error: 'Unauthorized' });

    const rawMac = panelMac || building.mac;
    const cleanMac = rawMac.replace(/[:\-\s]/g, '').toUpperCase();
    console.log(`💾 import-faces: mac=${cleanMac}`);
    const panelAddress = await resolvePanelAddress(cleanMac);
    if (!panelAddress) return res.json({ success: false, error: 'Panel not found / offline' });

    const [host, portStr] = panelAddress.split(':');
    const port = parseInt(portStr) || 80;
    const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
    const token = loginRes?.data?.token;
    if (!token) return res.json({ success: false, error: 'Panel login failed' });

    const rawList = await getAllPanelFaces(host, port, token);

    // Existing residents for this building (avoid duplicates by name)
    const existing = await database.collection('residents').find({ buildingCode }).toArray();
    const existingNames = new Set(existing.map(r => (r.firstName + ' ' + r.lastName).trim()));

    let imported = 0, skipped = 0, failed = 0;
    for (const p of rawList) {
      const fullName = (p.label || '').trim();
      if (!fullName) { failed++; continue; }
      if (existingNames.has(fullName)) { skipped++; continue; }

      // Download face image from panel
      let photoUrl = null;
      try {
        const imgUrl = `http://${host}:${port}/api/v1/access/image/${p.id}.jpg?id=${p.id}`;
        const imgRes = await axios.get(imgUrl, {
          responseType: 'arraybuffer',
          timeout: 15000,
          headers: { 'Referer': `http://${host}:${port}/`, 'Accept': 'application/json, text/plain, */*' },
        });
        const buf = Buffer.from(imgRes.data);
        if (buf.length > 100) {
          // Upload to Cloudinary so it persists
          const uploadResult = await new Promise((resolve, reject) => {
            const stream = cloudinary.uploader.upload_stream(
              { folder: 'genesistracer-residents', resource_type: 'image' },
              (error, result) => error ? reject(error) : resolve(result)
            );
            stream.end(buf);
          });
          photoUrl = uploadResult.secure_url;
        }
      } catch (e) { /* no photo */ }

      // Split name into first + last (first word = first name, rest = last)
      const parts = fullName.split(/\s+/);
      const firstName = parts[0] || fullName;
      const lastName = parts.slice(1).join(' ') || '';

      await database.collection('residents').insertOne({
        buildingCode,
        mac: building.mac,
        firstName,
        lastName,
        phone: '',
        apartment: '',
        photoUrl,
        importedFromPanel: true,
        panelFaceId: p.id,
        createdAt: new Date(),
      });
      imported++;
    }

    res.json({ success: true, imported, skipped, failed });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


// Committee: edit a resident's apartment / phone / name
app.post('/api/committee/edit-resident', async (req, res) => {
  try {
    const { buildingCode, password, residentId, firstName, lastName, apartment, phone, notes } = req.body;
    const { ObjectId } = require('mongodb');
    const database = await require('./db').connectDB();
    const building = await database.collection('buildings').findOne({ buildingCode, password });
    if (!building) return res.status(401).json({ success: false, error: 'Unauthorized' });

    const update = {};
    if (firstName !== undefined) update.firstName = firstName.trim();
    if (lastName !== undefined) update.lastName = lastName.trim();
    if (apartment !== undefined) update.apartment = apartment.trim();
    if (phone !== undefined) update.phone = phone.trim();
    if (notes !== undefined) update.notes = notes.trim();

    await database.collection('residents').updateOne(
      { _id: new ObjectId(residentId), buildingCode },
      { $set: update }
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


// ==================== APPROVED RESIDENTS (Excel/CSV whitelist) ====================

// Manager: upload CSV of approved residents for a building
// Expects: name, phone, apartment (Hebrew or English headers)
app.post('/api/buildings/:code/upload-residents', upload.single('file'), async (req, res) => {
  try {
    const { code } = req.params;
    const database = await require('./db').connectDB();
    const building = await database.collection('buildings').findOne({ buildingCode: code });
    if (!building) return res.json({ success: false, error: 'Building not found' });

    if (!req.file) return res.json({ success: false, error: 'No file uploaded' });

    // Parse CSV (handles both comma and tab separated, UTF-8 + BOM)
    let text = req.file.buffer.toString('utf8');
    // Remove BOM
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);

    const lines = text.split(/\r?\n/).filter(l => l.trim());
    if (lines.length < 2) return res.json({ success: false, error: 'File must have header + at least 1 row' });

    // Detect separator (comma or tab)
    const sep = lines[0].includes('\t') ? '\t' : ',';
    const header = lines[0].split(sep).map(h => h.trim().replace(/^"|"$/g, '').trim().toLowerCase());

    // Map Hebrew/English headers to fields
    const nameIdx = header.findIndex(h => h === 'name' || h === 'שם' || h === 'שם מלא' || h === 'שם פרטי');
    const phoneIdx = header.findIndex(h => h === 'phone' || h === 'טלפון' || h === 'מספר טלפון' || h === 'נייד');
    const aptIdx = header.findIndex(h => h === 'apartment' || h === 'דירה' || h === 'מספר דירה' || h === 'apt');

    if (nameIdx === -1 || phoneIdx === -1) {
      return res.json({ success: false, error: 'Headers must include name/שם and phone/טלפון. Found: ' + header.join(', ') });
    }

    const col = database.collection('residents');
    let added = 0, skipped = 0;

    for (let i = 1; i < lines.length; i++) {
      const cols = lines[i].split(sep).map(c => c.trim().replace(/^"|"$/g, '').trim());
      const fullName = cols[nameIdx] || '';
      const phone = cols[phoneIdx] || '';
      const apartment = aptIdx !== -1 ? (cols[aptIdx] || '') : '';

      if (!fullName || !phone) continue;

      // Clean phone — remove dashes, spaces
      const cleanPhone = phone.replace(/[\-\s]/g, '');

      // Check if already exists
      const existing = await col.findOne({ buildingCode: code, phone: cleanPhone });
      if (existing) { skipped++; continue; }

      const parts = fullName.split(/\s+/);
      const firstName = parts[0] || fullName;
      const lastName = parts.slice(1).join(' ') || '';

      await col.insertOne({
        buildingCode: code,
        mac: building.mac,
        firstName,
        lastName,
        phone: cleanPhone,
        apartment,
        photoUrl: null,
        status: 'approved',
        createdAt: new Date(),
      });
      added++;
    }

    res.json({ success: true, added, skipped, total: added + skipped });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 'list' registration mode: the phone must appear in a resident list (רשימת דיירים) that was
// already approved AND uploaded to one of the building's panels, updated by approved עדכוני דייר. Returns the list row (name/apartment) or null.
// Registration debug log (resident-register.html): every verify/register step with the path taken.
const REG_DEBUG_LOG = [];
function regLog(e) { REG_DEBUG_LOG.unshift({ at: new Date().toISOString(), ...e }); if (REG_DEBUG_LOG.length > 200) REG_DEBUG_LOG.length = 200; }
app.get('/api/manager/register-debug', (req, res) => res.json({ success: true, log: REG_DEBUG_LOG }));
function regResSummary(r) { return r ? { id: String(r._id), name: ((r.firstName || '') + ' ' + (r.lastName || '')).trim(), status: r.status, hasPhoto: !!r.photoUrl, uploadedToPanel: !!r.uploadedToPanel, leftAt: r.leftAt || null, fromResidentList: !!r.fromResidentList } : null; }

function regNormPhone(p) {
  let d = String(p || '').replace(/\D/g, '');
  if (d.startsWith('972')) d = '0' + d.slice(3);
  return d;
}
// The resident list as of its LAST upload already includes every update made before it (the committee
// re-saves the list, and SIPs are renumbered 1001… on each save). So only updates approved AFTER the last
// upload are replayed on top of it — replaying older ones removes the wrong people (diagnosed 05.12.2026:
// an old departure of SIP 1001 deleted the re-added אור טוינה, who now has 1001 again).
function listBaselineTime(doc) {
  let t = 0;
  ((doc && doc.history) || []).forEach(h => { if (h && h.event === 'uploaded') { const x = new Date(h.at || 0).getTime(); if (x > t) t = x; } });
  return t;
}
const swapTime = sw => new Date(sw.approvedAt || sw.createdAt || 0).getTime();

// Current allow-list rows for one panel: the uploaded resident list, updated by approved עדכוני דייר.
async function residentListRowsForMac(mac) {
  const doc = await db.getPanelResidents(mac);
  let rows = (doc && doc.status === 'approved' && (doc.history || []).some(h => h && h.event === 'uploaded'))
    ? (doc.residents || []).map(r => ({ firstName: r.firstName || '', lastName: r.lastName || '', apartment: r.apartment || '', phone: r.phone || '', sip: String(r.sip || '') }))
    : [];
  let swaps = [];
  try { swaps = await db.listApprovedSwapsForMac(mac); } catch (e) {}
  const base = listBaselineTime(doc);
  swaps = swaps.filter(sw => swapTime(sw) > base);
  for (const sw of swaps) {
    const outSips = new Set((sw.leaving || []).map(l => String(l.sip || '')).filter(Boolean));
    if (outSips.size) rows = rows.filter(r => !outSips.has(r.sip));
    if (sw.rename) {   // renamed residents keep their row; the name shown changes
      (sw.renames || []).forEach(rn => rows.forEach(r => { if (r.sip && r.sip === String(rn.sip)) { r.firstName = rn.newName; r.lastName = ''; } }));
      continue;
    }
    if (sw.move) {   // moved residents keep their row (and phone), only the apartment changes
      const mv = new Set((sw.moving || []).map(m => String(m.sip || '')).filter(Boolean));
      rows.forEach(r => { if (mv.has(r.sip)) r.apartment = sw.toApartment; });
      continue;
    }
    const asg = (sw.applyReport && sw.applyReport.assignments) || [];
    (sw.entering || []).forEach((e, i) => {
      const a = asg.find(x => x && e.phone && regNormPhone(x.phone) === regNormPhone(e.phone)) || asg[i] || {};
      rows.push({ firstName: e.firstName || '', lastName: e.lastName || '', apartment: a.apartment || sw.apartment || '', phone: e.phone || '', sip: String(a.sip || e.sip || '') });
    });
  }
  return rows;
}
function buildingPanelMacs(building) {
  return [...new Set([building && building.mac, ...(((building && building.panels) || []).map(p => p && p.mac))]
    .filter(Boolean).map(m => String(m).replace(/[:\-\s]/g, '').toUpperCase()))];
}
// Move within the building: update the registration records of the residents who moved (matched by phone via
// their SIP in the list, else by full name in the old apartment) + family members they added.
async function moveResidentRecords(buildingCode, swap) {
  const col = (await require('./db').connectDB()).collection('residents');
  const all = await col.find({ buildingCode }).toArray();
  const aptN = a => String(a == null ? '' : a).trim().replace(/^0+(?=\d)/, '');
  const norm = x => String(x || '').replace(/\s+/g, ' ').trim().toLowerCase();
  let rows = []; try { rows = await residentListRowsForMac(swap.mac); } catch (e) {}
  const to = String(swap.toApartment || '').trim();
  const ids = new Set(), phones = new Set();
  for (const m of (swap.moving || [])) {
    const row = rows.find(r => r.sip && String(r.sip) === String(m.sip));
    const ph = row && regNormPhone(row.phone);
    let hits = ph && ph.length >= 7 ? all.filter(r => regNormPhone(r.phone) === ph) : [];
    if (!hits.length) hits = all.filter(r => !r.familyMember && norm((r.firstName || '') + ' ' + (r.lastName || '')) === norm(m.name) && (!r.apartment || aptN(r.apartment) === aptN(swap.apartment)));
    hits.forEach(r => { ids.add(String(r._id)); if (r.phone) phones.add(regNormPhone(r.phone)); });
  }
  all.filter(r => r.familyMember && phones.has(regNormPhone(r.parentPhone))).forEach(r => ids.add(String(r._id)));
  const targets = all.filter(r => ids.has(String(r._id)));
  for (const r of targets) await col.updateOne({ _id: r._id }, { $set: { apartment: to, movedAt: new Date(), movedFrom: r.apartment || '' } });
  return targets.length;
}

// Debug (read-only): why a phone is / isn't allowed in 'list' mode. Shows, per panel of the building, the list
// status, each list row, and what every approved עדכון דייר removed/added. Phones are masked (last 4 digits).
app.get('/api/manager/list-debug', async (req, res) => {
  try {
    const code = String(req.query.code || ''), want = regNormPhone(req.query.phone);
    const mask = p => { const d = regNormPhone(p); return d ? '…' + d.slice(-4) : ''; };
    const database = await require('./db').connectDB();
    const building = await database.collection('buildings').findOne({ buildingCode: code });
    if (!building) return res.json({ success: false, error: 'building not found' });
    const out = { buildingCode: code, mode: building.registrationMode || null, phone: mask(want), panels: [] };
    for (const mac of buildingPanelMacs(building)) {
      const doc = await db.getPanelResidents(mac);
      const uploaded = !!(doc && (doc.history || []).some(h => h && h.event === 'uploaded'));
      const p = { mac, listStatus: doc ? doc.status : null, uploaded, usedAsBase: !!(doc && doc.status === 'approved' && uploaded), listRows: [], swaps: [] };
      ((doc && doc.residents) || []).forEach(r => p.listRows.push({ name: ((r.firstName || '') + ' ' + (r.lastName || '')).trim(), apt: r.apartment, sip: r.sip, phone: mask(r.phone), match: !!want && regNormPhone(r.phone) === want }));
      let rows = p.usedAsBase ? (doc.residents || []).map(r => ({ name: ((r.firstName || '') + ' ' + (r.lastName || '')).trim(), sip: String(r.sip || ''), phone: r.phone || '' })) : [];
      const base = listBaselineTime(doc);
      p.listUploadedAt = base ? new Date(base).toISOString() : null;
      for (const sw of (await db.listApprovedSwapsForMac(mac))) {
        if (swapTime(sw) <= base) { p.swaps.push({ at: sw.approvedAt || sw.createdAt, apartment: sw.apartment, skipped: 'before the last list upload — already in the list' }); continue; }
        const outSips = new Set((sw.leaving || []).map(l => String(l.sip || '')).filter(Boolean));
        const removed = rows.filter(r => outSips.has(r.sip)).map(r => r.name + ' (' + r.sip + ')');
        rows = rows.filter(r => !outSips.has(r.sip));
        const asg = (sw.applyReport && sw.applyReport.assignments) || [];
        const added = (sw.entering || []).map((e, i) => { const a = asg.find(x => x && e.phone && regNormPhone(x.phone) === regNormPhone(e.phone)) || asg[i] || {};
          const r = { name: ((e.firstName || '') + ' ' + (e.lastName || '')).trim(), sip: String(a.sip || e.sip || ''), phone: e.phone || '' }; rows.push(r); return r.name + ' (' + r.sip + ') ' + mask(r.phone); });
        p.swaps.push({ at: sw.approvedAt || sw.createdAt, apartment: sw.apartment, leavingSips: [...outSips], removedFromList: removed, added });
      }
      p.finalMatch = !!want && rows.some(r => regNormPhone(r.phone) === want);
      out.panels.push(p);
    }
    out.allowed = out.panels.some(p => p.finalMatch);
    res.json({ success: true, ...out });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

async function findPhoneInResidentLists(building, phone) {
  const want = regNormPhone(phone);
  if (!building || want.length < 7) return null;
  for (const mac of buildingPanelMacs(building)) {
    const r = (await residentListRowsForMac(mac)).find(x => regNormPhone(x.phone) === want);
    if (r) return { firstName: r.firstName, lastName: r.lastName, apartment: r.apartment, mac };
  }
  return null;
}

// Public: verify phone for registration
app.post('/api/residents/verify-phone', async (req, res) => {
  try {
    const { buildingCode, phone } = req.body;
    if (!buildingCode || !phone) return res.json({ success: false, error: 'Missing fields' });

    const cleanPhone = phone.replace(/[\-\s]/g, '');
    const database = await require('./db').connectDB();

    const resident = await database.collection('residents').findOne({ buildingCode, phone: cleanPhone });
    try {
      const b0 = await database.collection('buildings').findOne({ buildingCode });
      const m0 = b0 ? (b0.registrationMode || (b0.openRegistration ? 'committee' : 'whitelist')) : 'whitelist';
      const hit0 = (m0 === 'list') ? await findPhoneInResidentLists(b0, phone) : undefined;
      regLog({ step: 'verify', buildingCode, phone: cleanPhone, mode: m0, existingResident: regResSummary(resident), listHit: hit0 === undefined ? '(not list mode)' : hit0,
        path: resident ? (resident.status === 'registered' ? 'already_registered' : 'existing_record') : 'no_record' });
    } catch (e) { regLog({ step: 'verify', buildingCode, phone: cleanPhone, logError: e.message }); }
    // 'list' mode: the resident list is the only authority — an old record (left / renamed / already registered) doesn't matter.
    {
      const bL = await database.collection('buildings').findOne({ buildingCode });
      if (bL && bL.registrationMode === 'list') {
        const hit = await findPhoneInResidentLists(bL, phone);
        if (!hit) return res.json({ success: false, error: 'not_found' });
        return res.json({ success: true, listMode: true, mode: 'list', firstName: hit.firstName, lastName: hit.lastName, apartment: hit.apartment, residentId: null });
      }
    }
    if (!resident) {
      // committee + open modes both let unknown phones self-register (resident types name/apt)
      const building = await database.collection('buildings').findOne({ buildingCode });
      const mode = building ? (building.registrationMode || (building.openRegistration ? 'committee' : 'whitelist')) : 'whitelist';
      if (mode === 'committee' || mode === 'open') {
        return res.json({ success: true, openMode: true, mode, firstName: '', lastName: '', apartment: '', residentId: null });
      }
      if (mode === 'list') {
        const hit = await findPhoneInResidentLists(building, phone);
        if (hit) return res.json({ success: true, listMode: true, mode, firstName: hit.firstName, lastName: hit.lastName, apartment: hit.apartment, residentId: null });
      }
      return res.json({ success: false, error: 'not_found' });
    }
    if (resident.status === 'registered') return res.json({ success: false, error: 'already_registered' });

    res.json({
      success: true,
      firstName: resident.firstName,
      lastName: resident.lastName,
      apartment: resident.apartment,
      residentId: resident._id,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


// Manager: add a single resident directly (from building-admin drawer)
app.post('/api/residents/add', async (req, res) => {
  try {
    const { buildingCode, firstName, lastName, phone, apartment, username, password } = req.body;
    if (!buildingCode || !firstName || !phone) {
      return res.status(400).json({ success: false, error: 'buildingCode, firstName and phone required' });
    }
    // Verify manager credentials
    if (username !== process.env.ADMIN_USER || password !== process.env.ADMIN_PASS) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }
    const database = await require('./db').connectDB();
    const building = await database.collection('buildings').findOne({ buildingCode });
    if (!building) return res.json({ success: false, error: 'Building not found' });

    const cleanPhone = (phone || '').replace(/[\-\s]/g, '');

    // Check duplicate phone
    const existing = await database.collection('residents').findOne({ buildingCode, phone: cleanPhone });
    if (existing) return res.json({ success: false, error: 'duplicate_phone' });

    await database.collection('residents').insertOne({
      buildingCode,
      mac: building.mac,
      firstName: firstName.trim(),
      lastName: (lastName || '').trim(),
      phone: cleanPhone,
      apartment: (apartment || '').trim(),
      photoUrl: null,
      status: 'approved',
      createdAt: new Date(),
    });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


// Manager: add a panel (entrance) to an existing building
app.post('/api/buildings/:code/add-panel', async (req, res) => {
  try {
    const { mac, label, username, password } = req.body;
    if (username !== process.env.ADMIN_USER || password !== process.env.ADMIN_PASS) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }
    if (!mac) return res.json({ success: false, error: 'MAC required' });
    const database = await require('./db').connectDB();
    const cleanMac = mac.replace(/[:\-\s]/g,'').toUpperCase();
    const building = await database.collection('buildings').findOne({ buildingCode: req.params.code });
    if (!building) return res.json({ success: false, error: 'Building not found' });
    // Check duplicate MAC
    const panels = building.panels || [{ mac: building.mac, label: 'כניסה ראשית' }];
    if (panels.find(p => p.mac === cleanMac)) return res.json({ success: false, error: 'MAC already exists' });
    panels.push({ mac: cleanMac, label: label || ('כניסה ' + (panels.length + 1)) });
    await database.collection('buildings').updateOne(
      { buildingCode: req.params.code },
      { $set: { panels } }
    );
    res.json({ success: true, panels });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Manager: remove a panel from a building
app.delete('/api/buildings/:code/panel/:mac', async (req, res) => {
  try {
    const { username, password } = req.query;
    if (username !== process.env.ADMIN_USER || password !== process.env.ADMIN_PASS) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }
    const database = await require('./db').connectDB();
    const building = await database.collection('buildings').findOne({ buildingCode: req.params.code });
    if (!building) return res.json({ success: false, error: 'Building not found' });
    const panels = (building.panels || [{ mac: building.mac, label: 'כניסה ראשית' }])
      .filter(p => p.mac !== req.params.mac.toUpperCase());
    if (!panels.length) return res.json({ success: false, error: 'חייב להיות לפחות פנל אחד' });
    await database.collection('buildings').updateOne(
      { buildingCode: req.params.code },
      { $set: { panels } }
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


// Committee: get panels for a building
app.get('/api/committee/building-panels/:code', async (req, res) => {
  try {
    const { password } = req.query;
    const database = await require('./db').connectDB();
    const building = await database.collection('buildings').findOne({ buildingCode: req.params.code, password });
    if (!building) return res.status(401).json({ success: false, error: 'Unauthorized' });
    const panels = building.panels || [{ mac: building.mac, label: 'כניסה ראשית' }];
    res.json({ success: true, panels, hidePanelFaces: !!building.hidePanelFaces });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


// Manager: upload an arbitrary reference file (PDF/Excel/any) for a specific MAC
app.post('/api/manager/mac-file', anyFileUpload.single('file'), async (req, res) => {
  try {
    const { phoneNumber, mac } = req.body;
    if (!req.file || !phoneNumber || !mac) {
      return res.status(400).json({ success: false, error: 'file, phoneNumber, mac required' });
    }
    const cleanMac = mac.replace(/[:\-\s]/g, '').toUpperCase();
    // Upload as raw so any file type (pdf, xlsx, docx...) is stored/served intact
    const safeName = (req.file.originalname || 'file').replace(/[^\w.\-]/g, '_');
    const uploadRes = await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        { folder: 'genesistracer-macfiles', resource_type: 'raw', public_id: `${cleanMac}_${Date.now()}_${safeName}`, use_filename: true, unique_filename: false },
        (error, result) => error ? reject(error) : resolve(result)
      );
      stream.end(req.file.buffer);
    });

    // Save fileUrl + fileName on the matching MAC entry (match by normalized mac)
    const database = await require('./db').connectDB();
    const installer = await database.collection('installers').findOne({ phoneNumber });
    if (!installer) return res.json({ success: false, error: 'Installer not found' });
    const macs = (installer.macAddresses || []).map(m => {
      const mNorm = (m.mac || '').replace(/[:\-\s]/g, '').toUpperCase();
      if (mNorm === cleanMac) {
        return { ...m, fileUrl: uploadRes.secure_url, fileName: req.file.originalname };
      }
      return m;
    });
    await database.collection('installers').updateOne(
      { phoneNumber }, { $set: { macAddresses: macs } }
    );
    res.json({ success: true, fileUrl: uploadRes.secure_url, fileName: req.file.originalname });
  } catch (err) {
    console.error('mac-file upload error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Manager: rename a panel label
app.post('/api/buildings/:code/rename-panel', async (req, res) => {
  try {
    const { mac, label, username, password } = req.body;
    if (username !== process.env.ADMIN_USER || password !== process.env.ADMIN_PASS) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }
    if (!mac || !label) return res.json({ success: false, error: 'mac and label required' });
    const database = await require('./db').connectDB();
    const building = await database.collection('buildings').findOne({ buildingCode: req.params.code });
    if (!building) return res.json({ success: false, error: 'Building not found' });
    const cleanMac = mac.replace(/[:\-\s]/g,'').toUpperCase();
    const panels = (building.panels || [{ mac: building.mac, label: 'כניסה ראשית' }])
      .map(p => p.mac === cleanMac ? { ...p, label: label.trim() } : p);
    await database.collection('buildings').updateOne(
      { buildingCode: req.params.code },
      { $set: { panels } }
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


// Manager: edit a building's address (e.g. fix a typo)
app.post('/api/buildings/:code/address', async (req, res) => {
  try {
    const { address, username, password } = req.body;
    if (username !== process.env.ADMIN_USER || password !== process.env.ADMIN_PASS) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }
    if (!address || !address.trim()) return res.json({ success: false, error: 'address required' });
    const database = await require('./db').connectDB();
    const r = await database.collection('buildings').updateOne(
      { buildingCode: req.params.code }, { $set: { address: address.trim() } }
    );
    if (!r.matchedCount) return res.json({ success: false, error: 'Building not found' });
    res.json({ success: true, address: address.trim() });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// Committee: delete multiple faces from panel in ONE connection (resolve + login once)
app.post('/api/committee/delete-panel-ids', async (req, res) => {
  try {
    const { buildingCode, password, panelIds, panelMac } = req.body;
    if (!buildingCode || !password || !Array.isArray(panelIds) || !panelIds.length) {
      return res.status(400).json({ success: false, error: 'buildingCode, password, panelIds[] required' });
    }
    const database = await require('./db').connectDB();
    const building = await database.collection('buildings').findOne({ buildingCode, password });
    if (!building) return res.status(401).json({ success: false, error: 'Unauthorized' });

    // Resolve panel address ONCE
    const rawMac = panelMac || building.mac;
    const cleanMac = rawMac.replace(/[:\-\s]/g,'').toUpperCase();
    console.log(`🗑 batch-delete: ${panelIds.length} faces, mac=${cleanMac}`);

    const panelAddress = await resolvePanelAddress(cleanMac);
    if (!panelAddress) return res.json({ success: false, error: 'פנל לא נמצא / לא מקוון' });

    const [host, portStr] = panelAddress.split(':');
    const port = parseInt(portStr) || 80;

    // Login ONCE
    const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
    const token = loginRes?.data?.token;
    if (!token) return res.json({ success: false, error: 'התחברות לפנל נכשלה' });

    console.log(`✅ batch-delete: logged into ${host}:${port}, deleting ${panelIds.length} faces`);

    // Delete all faces using the SAME connection
    const results = [];
    for (const id of panelIds) {
      try {
        await deleteFaceFromPanel(host, port, token, id);
        results.push({ id, success: true });
      } catch(e) {
        console.log(`❌ batch-delete: id=${id} failed: ${e.message}`);
        results.push({ id, success: false, error: e.message });
      }
    }

    const ok = results.filter(r => r.success).length;
    const fail = results.length - ok;
    console.log(`✅ batch-delete: done — ${ok} ok, ${fail} failed`);
    res.json({ success: true, deleted: ok, failed: fail, results });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


// Delete a resident's face from ALL panels of the building (used when resident leaves)
app.post('/api/committee/delete-resident-all-panels', async (req, res) => {
  try {
    const { buildingCode, password, residentIds } = req.body;
    if (!buildingCode || !password || !Array.isArray(residentIds) || !residentIds.length) {
      return res.status(400).json({ success: false, error: 'buildingCode, password, residentIds required' });
    }
    const { ObjectId } = require('mongodb');
    const database = await require('./db').connectDB();
    const building = await database.collection('buildings').findOne({ buildingCode, password });
    if (!building) return res.status(401).json({ success: false, error: 'Unauthorized' });

    const panels = building.panels || [{ mac: building.mac, label: 'כניסה ראשית' }];

    // Get resident names to delete
    const residents = await database.collection('residents')
      .find({ _id: { $in: residentIds.map(id => new ObjectId(id)) }, buildingCode })
      .toArray();
    const namesToDelete = residents.map(r => (r.firstName + ' ' + r.lastName).trim().toLowerCase());

    const panelResults = [];

    // Loop through every panel in the building
    for (const panel of panels) {
      const cleanMac = panel.mac.replace(/[:\-\s]/g, '').toUpperCase();
      try {
        const panelAddress = await resolvePanelAddress(cleanMac);
        if (!panelAddress) {
          panelResults.push({ panel: panel.label, mac: cleanMac, success: false, error: 'not found/offline' });
          continue;
        }
        const [host, portStr] = panelAddress.split(':');
        const port = parseInt(portStr) || 80;

        const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
        const token = loginRes?.data?.token;
        if (!token) {
          panelResults.push({ panel: panel.label, mac: cleanMac, success: false, error: 'login failed' });
          continue;
        }

        // Get face list from this panel
        const faceList = await getAllPanelFaces(host, port, token);

        // Find matching faces by name
        const toDelete = faceList.filter(f => namesToDelete.includes((f.label || '').trim().toLowerCase()));
        let deleted = 0;
        for (const face of toDelete) {
          try {
            await deleteFaceFromPanel(host, port, token, face.id);
            deleted++;
          } catch(e) { /* continue */ }
        }
        console.log(`🗑 delete-all-panels: panel=${panel.label} mac=${cleanMac} deleted=${deleted}/${toDelete.length}`);
        panelResults.push({ panel: panel.label, mac: cleanMac, success: true, deleted, notFound: toDelete.length === 0 });
      } catch(e) {
        panelResults.push({ panel: panel.label, mac: cleanMac, success: false, error: e.message });
      }
    }

    const totalDeleted = panelResults.reduce((sum, p) => sum + (p.deleted || 0), 0);
    res.json({ success: true, panelResults, totalDeleted });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


// Committee: save a single panel face to the residents collection
app.post('/api/committee/save-panel-face', async (req, res) => {
  try {
    const { buildingCode, password, name, photoBase64, panelFaceId } = req.body;
    if (!buildingCode || !password || !name) {
      return res.status(400).json({ success: false, error: 'buildingCode, password, name required' });
    }
    const database = await require('./db').connectDB();
    const building = await database.collection('buildings').findOne({ buildingCode, password });
    if (!building) return res.status(401).json({ success: false, error: 'Unauthorized' });

    // Check duplicate by name
    const parts = name.trim().split(/\s+/);
    const firstName = parts[0] || name;
    const lastName = parts.slice(1).join(' ') || '';
    const existing = await database.collection('residents').findOne({
      buildingCode,
      firstName: firstName.trim(),
      lastName: lastName.trim()
    });
    if (existing) return res.json({ success: false, error: 'already_exists', residentId: existing._id });

    // Upload base64 photo to Cloudinary
    let photoUrl = null;
    if (photoBase64) {
      try {
        const base64Data = photoBase64.replace(/^data:image\/\w+;base64,/, '');
        const buf = Buffer.from(base64Data, 'base64');
        const uploadResult = await new Promise((resolve, reject) => {
          const stream = cloudinary.uploader.upload_stream(
            { folder: 'genesistracer-residents', resource_type: 'image' },
            (error, result) => error ? reject(error) : resolve(result)
          );
          stream.end(buf);
        });
        photoUrl = uploadResult.secure_url;
      } catch(e) { console.log('Cloudinary upload failed:', e.message); }
    }

    const result = await database.collection('residents').insertOne({
      buildingCode,
      mac: building.mac,
      firstName: firstName.trim(),
      lastName: lastName.trim(),
      phone: '',
      apartment: '',
      photoUrl,
      importedFromPanel: true,
      panelFaceId: panelFaceId || null,
      createdAt: new Date(),
    });

    res.json({ success: true, residentId: result.insertedId });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


// Manager: get face count for each panel in a building
app.post('/api/buildings/:code/panel-stats', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (username !== process.env.ADMIN_USER || password !== process.env.ADMIN_PASS) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }
    const database = await require('./db').connectDB();
    const building = await database.collection('buildings').findOne({ buildingCode: req.params.code });
    if (!building) return res.json({ success: false, error: 'Building not found' });

    const panels = building.panels || [{ mac: building.mac, label: 'כניסה ראשית' }];
    const stats = [];

    for (const panel of panels) {
      const cleanMac = panel.mac.replace(/[:\-\s]/g, '').toUpperCase();
      try {
        const panelAddress = await resolvePanelAddress(cleanMac);
        if (!panelAddress) {
          stats.push({ mac: cleanMac, label: panel.label, faceCount: null, error: 'offline' });
          continue;
        }
        const [host, portStr] = panelAddress.split(':');
        const port = parseInt(portStr) || 80;
        const loginRes = await panelHttpPost(host, port, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
        const token = loginRes?.data?.token;
        if (!token) { stats.push({ mac: cleanMac, label: panel.label, faceCount: null, error: 'login failed' }); continue; }
        const listData = await panelHttpGetWithHeaders(host, port, '/api/v1/access?page_num=1&page_size=500&type=face&label=', { Authorization: 'Bearer ' + token });
        const count = listData?.data?.total ?? (listData?.data?.list || []).length;
        stats.push({ mac: cleanMac, label: panel.label, faceCount: count });
      } catch(e) {
        stats.push({ mac: cleanMac, label: panel.label, faceCount: null, error: e.message });
      }
    }
    res.json({ success: true, stats });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


// In-memory store for running face-transfer jobs (progress polling)
const faceTransferJobs = {};

// Start a face transfer job — returns jobId immediately, runs in background
app.post('/api/buildings/:code/transfer-faces', async (req, res) => {
  try {
    const { username, password, sourceMac, targetMac } = req.body;
    if (username !== process.env.ADMIN_USER || password !== process.env.ADMIN_PASS) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }
    if (!sourceMac || !targetMac) {
      return res.status(400).json({ success: false, error: 'sourceMac and targetMac required' });
    }
    const cleanSource = sourceMac.replace(/[:\-\s]/g, '').toUpperCase();
    const cleanTarget = targetMac.replace(/[:\-\s]/g, '').toUpperCase();
    if (cleanSource === cleanTarget) {
      return res.json({ success: false, error: 'Source and target panels are the same' });
    }

    const database = await require('./db').connectDB();
    const building = await database.collection('buildings').findOne({ buildingCode: req.params.code });
    if (!building) return res.json({ success: false, error: 'Building not found' });

    const jobId = 'xfer_' + Date.now() + '_' + Math.random().toString(36).slice(2);
    faceTransferJobs[jobId] = {
      status: 'starting',   // starting | running | done | error
      stage: 'מתחבר לפנלים...',
      done: 0,
      total: 0,
      transferred: 0,
      skipped: 0,
      failed: 0,
      currentName: null,
      results: [],
      error: null,
      startedAt: Date.now(),
    };
    res.json({ success: true, jobId });

    // Run the actual transfer in the background (not awaited by the response above)
    runFaceTransferJob(jobId, cleanSource, cleanTarget).catch(e => {
      if (faceTransferJobs[jobId]) {
        faceTransferJobs[jobId].status = 'error';
        faceTransferJobs[jobId].error = e.message;
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Poll job progress
app.get('/api/buildings/:code/transfer-faces/status/:jobId', (req, res) => {
  const job = faceTransferJobs[req.params.jobId];
  if (!job) return res.status(404).json({ success: false, error: 'Job not found' });
  res.json({ success: true, job });
  // Clean up finished jobs after they've been read a while after completion
  if ((job.status === 'done' || job.status === 'error') && Date.now() - (job.finishedAt || 0) > 5 * 60 * 1000) {
    delete faceTransferJobs[req.params.jobId];
  }
});

async function runFaceTransferJob(jobId, cleanSource, cleanTarget) {
  const job = faceTransferJobs[jobId];
  job.status = 'running';

  job.stage = 'מאתר את הפנל המקור...';
  const sourceAddr = await resolvePanelAddress(cleanSource);
  if (!sourceAddr) { job.status = 'error'; job.error = 'Source panel not found / offline'; job.finishedAt = Date.now(); return; }

  job.stage = 'מאתר את פנל היעד...';
  const targetAddr = await resolvePanelAddress(cleanTarget);
  if (!targetAddr) { job.status = 'error'; job.error = 'Target panel not found / offline'; job.finishedAt = Date.now(); return; }

  const [srcHost, srcPortStr] = sourceAddr.split(':');
  const srcPort = parseInt(srcPortStr) || 80;
  const [tgtHost, tgtPortStr] = targetAddr.split(':');
  const tgtPort = parseInt(tgtPortStr) || 80;

  job.stage = 'מתחבר לפנל המקור...';
  const srcLogin = await panelHttpPost(srcHost, srcPort, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
  const srcToken = srcLogin?.data?.token;
  if (!srcToken) { job.status = 'error'; job.error = 'Source panel login failed'; job.finishedAt = Date.now(); return; }

  job.stage = 'מתחבר לפנל היעד...';
  const tgtLogin = await panelHttpPost(tgtHost, tgtPort, '/api/v1/accounts/tokens', { username: 'admin', password: '123456' });
  const tgtToken = tgtLogin?.data?.token;
  if (!tgtToken) { job.status = 'error'; job.error = 'Target panel login failed'; job.finishedAt = Date.now(); return; }

  job.stage = 'שולף רשימת פנים מהמקור...';
  const srcFaces = await getAllPanelFaces(srcHost, srcPort, srcToken);

  job.stage = 'שולף רשימת פנים מהיעד...';
  const tgtFaces = await getAllPanelFaces(tgtHost, tgtPort, tgtToken);
  const existingTargetNames = new Set(tgtFaces.map(p => (p.label || '').trim().toLowerCase()));

  job.total = srcFaces.length;
  job.stage = 'מעביר פנים...';

  for (const f of srcFaces) {
    const name = (f.label || '').trim();
    job.currentName = name || '(ללא שם)';
    if (!name) {
      job.results.push({ name: '(ללא שם)', success: false, error: 'No label' });
      job.failed++; job.done++;
      continue;
    }
    if (existingTargetNames.has(name.toLowerCase())) {
      job.results.push({ name, success: false, error: 'Already on target' });
      job.skipped++; job.done++;
      continue;
    }
    try {
      const imgUrl = `http://${srcHost}:${srcPort}/api/v1/access/image/${f.id}.jpg?id=${f.id}`;
      const imgRes = await axios.get(imgUrl, {
        responseType: 'arraybuffer',
        timeout: 15000,
        headers: { 'Referer': `http://${srcHost}:${srcPort}/`, 'Accept': 'application/json, text/plain, */*' },
      });
      const buf = Buffer.from(imgRes.data);
      if (buf.length < 100) throw new Error('empty image from source');

      await uploadFaceBufferToPanel(tgtHost, tgtPort, tgtToken, name, buf);
      job.results.push({ name, success: true });
      job.transferred++;
    } catch (e) {
      job.results.push({ name, success: false, error: e.message });
      job.failed++;
    }
    job.done++;
  }

  job.currentName = null;
  job.stage = 'הושלם';
  job.status = 'done';
  job.finishedAt = Date.now();
}

// Upload a face to a panel from an in-memory image buffer (used for panel-to-panel transfer)
function uploadFaceBufferToPanel(host, port, token, name, imgBuffer) {
  return new Promise((resolve, reject) => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const tmpImg = path.join(os.tmpdir(), `xferface_${Date.now()}_${Math.random().toString(36).slice(2)}.jpg`);
    fs.writeFileSync(tmpImg, imgBuffer);

    const uploadCmd = `curl -s --max-time 20 -X POST ` +
      `-H "Authorization: Bearer ${token}" ` +
      `-F "file=@${tmpImg};type=image/jpeg" ` +
      `"http://${host}:${port}/api/v1/access/image/jpg"`;

    exec(uploadCmd, { maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err) { fs.unlink(tmpImg, () => {}); return reject(new Error('image upload failed: ' + err.message)); }
      let serverFile;
      try {
        const parsed = JSON.parse(stdout);
        serverFile = parsed?.data?.name || parsed?.data?.filename || parsed?.name || parsed?.data?.face_picture_name || parsed?.data;
      } catch(e) {
        fs.unlink(tmpImg, () => {});
        return reject(new Error('bad image response: ' + (stdout || '').slice(0,100)));
      }
      if (!serverFile) { fs.unlink(tmpImg, () => {}); return reject(new Error('no filename in: ' + (stdout || '').slice(0,100))); }

      const accessBody = JSON.stringify({
        label: name,
        effective_date: Date.now(),
        expired_date: 7258175999000,
        valid_weekdays: [0, 1, 2, 3, 4, 5, 6],
        valid_count: -1,
        facePictureName: serverFile,
        content: serverFile,
        valid_periods: JSON.stringify([{ begin: '00:00:00', end: '23:59:59' }]),
        valid_door: '1',
      });
      const tmpJson = path.join(os.tmpdir(), `xferaccess_${Date.now()}_${Math.random().toString(36).slice(2)}.json`);
      fs.writeFileSync(tmpJson, accessBody);

      const accessCmd = `curl -s --max-time 15 -X POST ` +
        `-H "Authorization: Bearer ${token}" ` +
        `-H "Content-Type: application/json;charset=UTF-8" ` +
        `--data @${tmpJson} ` +
        `"http://${host}:${port}/api/v1/access"`;

      exec(accessCmd, { maxBuffer: 1024 * 1024 }, (err2, stdout2) => {
        fs.unlink(tmpImg, () => {});
        fs.unlink(tmpJson, () => {});
        if (err2) return reject(new Error('access record failed: ' + err2.message));
        try {
          const parsed2 = JSON.parse(stdout2);
          if (parsed2?.status && parsed2.status !== 'OK' && parsed2.status !== 0 && parsed2.status !== '0') {
            return reject(new Error('panel: ' + (parsed2.error || parsed2.status || JSON.stringify(parsed2).slice(0,80))));
          }
          if (parsed2?.error) {
            return reject(new Error('panel: ' + parsed2.error));
          }
        } catch(e) { /* non-JSON, assume ok */ }
        resolve(true);
      });
    });
  });
}


// ==================== RFID CARD MANAGEMENT ====================

// RFID: Login to panel directly (by IP — NOT via NexHome tunnel)
app.post('/api/rfid/login', async (req, res) => {
  try {
    const { panelIp, username, password } = req.body;
    if (!panelIp || !username || !password)
      return res.status(400).json({ success: false, error: 'panelIp, username, password required' });
    const resp = await axios.post(`http://${panelIp}/api/v1/accounts/tokens`,
      { username, password },
      { headers: { 'Content-Type': 'application/json;charset=UTF-8' }, timeout: 8000 }
    );
    if (resp.data?.status !== 'OK') return res.json({ success: false, error: resp.data?.error || 'Login failed' });
    res.json({ success: true, token: resp.data.data.token });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// RFID: Poll unlock records for new card swipes since a timestamp
app.post('/api/rfid/poll', async (req, res) => {
  try {
    const { panelIp, token, sinceMs } = req.body;
    const resp = await axios.get(
      `http://${panelIp}/api/v1/records/unlock?page_num=1&page_size=50&type=card&label=`,
      { headers: { Authorization: `Bearer ${token}` }, timeout: 6000 }
    );
    const records = resp.data?.data?.list || [];
    const newCards = records.filter(r =>
      r.access_type?.toLowerCase() === 'card' && r.unlock_time >= sinceMs
    );
    res.json({ success: true, records: newCards });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// RFID: Get all saved cards from MongoDB
app.get('/api/rfid/cards', async (req, res) => {
  try {
    const database = await require('./db').connectDB();
    const cards = await database.collection('rfid_cards').find({}).sort({ createdAt: -1 }).toArray();
    res.json({ success: true, cards });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// RFID: Save a card to MongoDB
app.post('/api/rfid/cards', async (req, res) => {
  try {
    const { cardNumber, firstName, lastName } = req.body;
    if (!cardNumber) return res.status(400).json({ success: false, error: 'cardNumber required' });
    const database = await require('./db').connectDB();
    const existing = await database.collection('rfid_cards').findOne({ cardNumber: cardNumber.toUpperCase() });
    if (existing) return res.json({ success: false, error: 'duplicate', card: existing });
    const result = await database.collection('rfid_cards').insertOne({
      cardNumber: cardNumber.toUpperCase(),
      firstName: (firstName || '').trim(),
      lastName: (lastName || '').trim(),
      createdAt: new Date()
    });
    res.json({ success: true, id: result.insertedId });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// RFID: Update card name
app.patch('/api/rfid/cards/:id', async (req, res) => {
  try {
    const { firstName, lastName } = req.body;
    const { ObjectId } = require('mongodb');
    const database = await require('./db').connectDB();
    await database.collection('rfid_cards').updateOne(
      { _id: new ObjectId(req.params.id) },
      { $set: { firstName: firstName || '', lastName: lastName || '' } }
    );
    res.json({ success: true });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// RFID: Delete card from MongoDB
app.delete('/api/rfid/cards/:id', async (req, res) => {
  try {
    const { ObjectId } = require('mongodb');
    const database = await require('./db').connectDB();
    await database.collection('rfid_cards').deleteOne({ _id: new ObjectId(req.params.id) });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// RFID: Upload single card to panel
app.post('/api/rfid/upload-card', async (req, res) => {
  try {
    const { panelIp, token, cardNumber, firstName, lastName } = req.body;
    const label = `${firstName || ''} ${lastName || ''}`.trim() || cardNumber;
    const now = Date.now();
    const body = {
      label,
      effective_date: now,
      expired_date: 7258175999000,
      valid_weekdays: [0,1,2,3,4,5,6],
      valid_count: -1,
      cardNum: cardNumber.toUpperCase(),
      valid_periods: JSON.stringify([{ begin: '00:00:00', end: '23:59:59' }]),
      valid_door: '',      // empty for cards (not '1' — that's for face/relay)
    };
    const resp = await axios.post(`http://${panelIp}/api/v1/access`, body,
      { headers: { 'Content-Type': 'application/json;charset=UTF-8', Authorization: `Bearer ${token}` }, timeout: 8000 }
    );
    if (resp.data?.status !== 'OK') return res.json({ success: false, error: resp.data?.error || 'Upload failed' });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// RFID: Upload all cards from DB to panel
app.post('/api/rfid/upload-all', async (req, res) => {
  try {
    const { panelIp, token } = req.body;
    const database = await require('./db').connectDB();
    const cards = await database.collection('rfid_cards').find({}).toArray();
    let ok = 0, fail = 0, skipped = 0;

    // Get existing cards on panel to skip duplicates
    const listResp = await axios.get(
      `http://${panelIp}/api/v1/access?page_num=1&page_size=500&type=card&label=`,
      { headers: { Authorization: `Bearer ${token}` }, timeout: 10000 }
    );
    const existingNums = new Set((listResp.data?.data?.list || []).map(r => (r.card_number || r.content || '').toUpperCase()));

    for (const card of cards) {
      if (existingNums.has(card.cardNumber)) { skipped++; continue; }
      const label = `${card.firstName || ''} ${card.lastName || ''}`.trim() || card.cardNumber;
      try {
        const body = {
          label,
          effective_date: Date.now(),
          expired_date: 7258175999000,
          valid_weekdays: [0,1,2,3,4,5,6],
          valid_count: -1,
          cardNum: card.cardNumber,
          valid_periods: JSON.stringify([{ begin: '00:00:00', end: '23:59:59' }]),
          valid_door: '',
        };
        const resp = await axios.post(`http://${panelIp}/api/v1/access`, body,
          { headers: { 'Content-Type': 'application/json;charset=UTF-8', Authorization: `Bearer ${token}` }, timeout: 8000 }
        );
        if (resp.data?.status === 'OK') ok++; else fail++;
      } catch(e) { fail++; }
    }
    res.json({ success: true, ok, fail, skipped, total: cards.length });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// RFID: Search panel access list and delete cards by name
app.post('/api/rfid/delete-panel-card', async (req, res) => {
  try {
    const { panelIp, token, query } = req.body;
    // Get full access list
    const listResp = await axios.get(
      `http://${panelIp}/api/v1/access?page_num=1&page_size=500&type=card&label=`,
      { headers: { Authorization: `Bearer ${token}` }, timeout: 10000 }
    );
    const list = listResp.data?.data?.list || [];
    const matches = list.filter(r => (r.label || '').toLowerCase().includes((query || '').toLowerCase()));
    let deleted = 0, failed = 0;
    for (const m of matches) {
      try {
        await axios.delete(`http://${panelIp}/api/v1/access/${m.id}`,
          { headers: { Authorization: `Bearer ${token}` }, timeout: 8000 }
        );
        deleted++;
      } catch(e) { failed++; }
    }
    res.json({ success: true, found: matches.length, deleted, failed });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// RFID: List all cards on the panel
app.post('/api/rfid/panel-cards', async (req, res) => {
  try {
    const { panelIp, token } = req.body;
    const resp = await axios.get(
      `http://${panelIp}/api/v1/access?page_num=1&page_size=500&type=card&label=`,
      { headers: { Authorization: `Bearer ${token}` }, timeout: 10000 }
    );
    const list = resp.data?.data?.list || [];
    res.json({ success: true, cards: list, total: list.length });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// ============================================================
// PRICELIST ROUTES
// ============================================================

const plUpload = multer({ storage: multer.memoryStorage() });

function requireManagerAuth(req, res, next) {
  const username = req.body?.username || req.headers['x-manager-user'];
  const password = req.body?.password || req.headers['x-manager-pass'];
  if (username === process.env.ADMIN_USER && password === process.env.ADMIN_PASS) return next();
  res.status(401).json({ error: 'Unauthorized' });
}

// GET /api/pricelist — ציבורי
app.get('/api/pricelist', async (req, res) => {
  try {
    const database = await require('./db').connectDB();
    const doc = await database.collection('pricelist').findOne({ _id: 'active' });
    res.json(doc || { meta: {}, categories: [], notes: [], logoUrl: null, cols: 4 });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/pricelist/verify — בדיקת credentials בלבד
app.post('/api/pricelist/verify', requireManagerAuth, async (req, res) => {
  res.json({ ok: true });
});

// POST /api/pricelist/meta
app.post('/api/pricelist/meta', requireManagerAuth, async (req, res) => {
  try {
    const database = await require('./db').connectDB();
    const { meta, notes, cols, categories } = req.body;
    await database.collection('pricelist').updateOne(
      { _id: 'active' },
      { $set: { meta, notes, cols, categories, updatedAt: new Date() } },
      { upsert: true }
    );
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/pricelist/logo
app.post('/api/pricelist/logo', plUpload.single('logo'), async (req, res) => {
  if(req.body?.username !== process.env.ADMIN_USER || req.body?.password !== process.env.ADMIN_PASS) return res.status(401).json({error:'Unauthorized'});
  try {
    if (!req.file) return res.status(400).json({ error: 'No file' });
    const { Readable } = require('stream');
    const result = await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        { folder: 'tador/pricelist', public_id: 'logo', overwrite: true, resource_type: 'image', transformation: [{width:400, crop:'limit', quality:'auto:good', fetch_format:'auto'}] },
        (err, r) => err ? reject(err) : resolve(r)
      );
      Readable.from(req.file.buffer).pipe(stream);
    });
    const database = await require('./db').connectDB();
    await database.collection('pricelist').updateOne(
      { _id: 'active' },
      { $set: { logoUrl: result.secure_url, updatedAt: new Date() } },
      { upsert: true }
    );
    res.json({ logoUrl: result.secure_url });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /api/pricelist/logo
app.delete('/api/pricelist/logo', requireManagerAuth, async (req, res) => {
  try {
    await cloudinary.uploader.destroy('tador/pricelist/logo');
    const database = await require('./db').connectDB();
    await database.collection('pricelist').updateOne({ _id: 'active' }, { $set: { logoUrl: null } });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/pricelist/product-image/:productId
app.post('/api/pricelist/product-image/:productId', plUpload.single('image'), async (req, res) => {
  if(req.body?.username !== process.env.ADMIN_USER || req.body?.password !== process.env.ADMIN_PASS) return res.status(401).json({error:'Unauthorized'});
  try {
    if (!req.file) return res.status(400).json({ error: 'No file' });
    const { productId } = req.params;
    const { Readable } = require('stream');
    const result = await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        { folder: 'tador/pricelist/products', public_id: `product_${productId}`, overwrite: true, resource_type: 'image', transformation: [{width:800, height:800, crop:'limit', quality:'auto:good', fetch_format:'auto'}] },
        (err, r) => err ? reject(err) : resolve(r)
      );
      Readable.from(req.file.buffer).pipe(stream);
    });
    const database = await require('./db').connectDB();
    const doc = await database.collection('pricelist').findOne({ _id: 'active' });
    if (doc && doc.categories) {
      doc.categories.forEach(cat => {
        const p = (cat.products || []).find(p => p.id === productId);
        if (p) p.imgUrl = result.secure_url;
      });
      await database.collection('pricelist').updateOne({ _id: 'active' }, { $set: { categories: doc.categories } });
    }
    res.json({ imgUrl: result.secure_url });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /api/pricelist/product-image/:productId
app.delete('/api/pricelist/product-image/:productId', requireManagerAuth, async (req, res) => {
  try {
    const { productId } = req.params;
    await cloudinary.uploader.destroy(`tador/pricelist/products/product_${productId}`);
    const database = await require('./db').connectDB();
    const doc = await database.collection('pricelist').findOne({ _id: 'active' });
    if (doc && doc.categories) {
      doc.categories.forEach(cat => {
        const p = (cat.products || []).find(p => p.id === productId);
        if (p) p.imgUrl = null;
      });
      await database.collection('pricelist').updateOne({ _id: 'active' }, { $set: { categories: doc.categories } });
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/pricelist/product-gallery/:productId — add an EXTRA image (unique id, appended to images[])
app.post('/api/pricelist/product-gallery/:productId', plUpload.single('image'), async (req, res) => {
  if(req.body?.username !== process.env.ADMIN_USER || req.body?.password !== process.env.ADMIN_PASS) return res.status(401).json({error:'Unauthorized'});
  try {
    if (!req.file) return res.status(400).json({ error: 'No file' });
    const { productId } = req.params;
    const { Readable } = require('stream');
    const uid = `${productId}_${Date.now()}`;
    const result = await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        { folder: 'tador/pricelist/gallery', public_id: uid, overwrite: true, resource_type: 'image', transformation: [{width:800, height:800, crop:'limit', quality:'auto:good', fetch_format:'auto'}] },
        (err, r) => err ? reject(err) : resolve(r)
      );
      Readable.from(req.file.buffer).pipe(stream);
    });
    const database = await require('./db').connectDB();
    const doc = await database.collection('pricelist').findOne({ _id: 'active' });
    if (doc && doc.categories) {
      doc.categories.forEach(cat => {
        const p = (cat.products || []).find(p => p.id === productId);
        if (p) { p.images = p.images || []; p.images.push({ url: result.secure_url, pid: `tador/pricelist/gallery/${uid}` }); }
      });
      await database.collection('pricelist').updateOne({ _id: 'active' }, { $set: { categories: doc.categories } });
    }
    res.json({ url: result.secure_url, pid: `tador/pricelist/gallery/${uid}` });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /api/pricelist/product-gallery/:productId — remove one extra image by pid
app.delete('/api/pricelist/product-gallery/:productId', requireManagerAuth, async (req, res) => {
  try {
    const { productId } = req.params;
    const { pid } = req.body;
    if (pid) { try { await cloudinary.uploader.destroy(pid); } catch(e) {} }
    const database = await require('./db').connectDB();
    const doc = await database.collection('pricelist').findOne({ _id: 'active' });
    if (doc && doc.categories) {
      doc.categories.forEach(cat => {
        const p = (cat.products || []).find(p => p.id === productId);
        if (p && p.images) p.images = p.images.filter(im => im.pid !== pid);
      });
      await database.collection('pricelist').updateOne({ _id: 'active' }, { $set: { categories: doc.categories } });
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ============================================================

app.listen(PORT, () => {
  // Departed residents: free SIPs whose 6-month keep window has passed.
  try {
    const purgeDeps = () => db.purgeExpiredDepartures().then(n => { if (n) console.log('🧹 purged ' + n + ' expired departed residents'); }).catch(() => {});
    setTimeout(purgeDeps, 90 * 1000); setInterval(purgeDeps, 6 * 3600 * 1000);
  } catch (e) {}
  console.log('✅ GenesisTracer Server Running');
  console.log(`🌐 Main: http://localhost:${PORT}`);
  console.log(`👨‍💼 Manager: http://localhost:${PORT}/manager.html`);
  console.log(`🔧 Installer: http://localhost:${PORT}/installer.html`);
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  if (process.env.RESTRICT_TO_ISRAEL === 'true') {
    console.log('🔒 IP Restriction: Israel only');
  }
  console.log('Powered by Tador Technologies LTD');
  loadSchedules();
  initNexHomeAccounts();
  loadBannedIps();

  // Daily DB backup: check hourly, run once per calendar day (survives restarts).
  async function backupTick() {
    try {
      const recs = await db.listBackupRecords();
      const today = new Date().toISOString().split('T')[0];
      const hasToday = recs.some(r => new Date(r.createdAt).toISOString().split('T')[0] === today);
      if (!hasToday) { console.log('⏰ No backup yet today — running daily backup...'); await runDailyBackup(); }
    } catch (e) { console.error('⚠️ backupTick failed:', e.message); }
  }
  setTimeout(backupTick, 60 * 1000);            // first check ~1 min after boot
  setInterval(backupTick, 60 * 60 * 1000);      // then hourly

  // Face auto-upload retry: residents who registered in an automatic mode ('list' / 'open') while the panel
  // was offline (photo saved, not on the panel yet) are retried every hour, for up to 7 days.
  setTimeout(retryPendingFaceUploads, 3 * 60 * 1000);
  setInterval(retryPendingFaceUploads, 60 * 60 * 1000);

  // Keep-alive: ping עצמי כל 10 דקות כדי למנוע שינה ב-Render Free
  const APP_URL = process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`;
  setInterval(async () => {
    try {
      await axios.get(`${APP_URL}/api/ping`, { timeout: 10000 });
      console.log('💓 Keep-alive ping sent');
    } catch (err) {
      // שקט — לא קריטי
    }
  }, 10 * 60 * 1000); // כל 10 דקות
});

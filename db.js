const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const { MongoClient, ObjectId } = require("mongodb");
const dns = require("dns");

// ==================== PASSWORD HASHING ====================
// bcrypt for new/updated passwords; legacy MD5 still verified and transparently
// upgraded to bcrypt on the next successful login (no password resets needed).
const BCRYPT_ROUNDS = 10;
function md5(str) { return crypto.createHash("md5").update(str).digest("hex"); }
function hashPassword(plain) { return bcrypt.hashSync(plain, BCRYPT_ROUNDS); }
function isLegacyHash(stored) { return !!stored && !stored.startsWith("$2"); }
function verifyPassword(plain, stored) {
  if (!stored) return false;
  if (stored.startsWith("$2")) {                 // bcrypt
    try { return bcrypt.compareSync(plain, stored); } catch (e) { return false; }
  }
  return md5(plain) === stored;                  // legacy MD5
}
dns.setDefaultResultOrder("ipv4first");

const uri = process.env.MONGODB_URI;
if (!uri) {
  throw new Error("❌ Missing MONGODB_URI env var (set it in Render Environment Variables)");
}

const client = new MongoClient(uri, { family: 4 });
let db;

async function connectDB() {
  if (db) return db;

  try {
    await client.connect();
    db = client.db(process.env.MONGODB_DB_NAME || "genesistracer");
    console.log("✅ MongoDB Connected");
    await initDatabase();
    return db;
  } catch (err) {
    console.error("❌ MongoDB Connection Error:", err.message);
    throw err;
  }
}

async function initDatabase() {
  try {
    const installersCollection = db.collection("installers");

    await installersCollection.createIndex({ phoneNumber: 1 }, { unique: true });

    const adminUser = process.env.ADMIN_USER || "admin";
    const adminPass = process.env.ADMIN_PASS || "admin123";

    const adminExists = await installersCollection.findOne({ phoneNumber: adminUser });

    if (!adminExists) {
      const adminPasswordHash = hashPassword(adminPass);
      await installersCollection.insertOne({
        phoneNumber: adminUser,
        password: adminPasswordHash,
        plainPassword: adminPass,
        macAddresses: [],
        createdAt: new Date(),
        lastLogin: null,
      });
      console.log("✅ Admin user created");
    } else if (!verifyPassword(adminPass, adminExists.password)) {
      // Keep the admin login password in sync with the ADMIN_PASS env var,
      // so rotating ADMIN_PASS in Render actually changes the manager login.
      await installersCollection.updateOne(
        { phoneNumber: adminUser },
        { $set: { password: hashPassword(adminPass), plainPassword: adminPass } }
      );
      console.log("🔄 Admin password synced from ADMIN_PASS");
    }

    console.log("✅ Database initialized");
  } catch (err) {
    console.error("❌ Database init error:", err.message);
  }
}

async function createInstaller(phoneNumber, macAddresses = [], panelType = "genesis7") {
  await connectDB();

  const password = Math.random().toString(36).slice(-8);
  const hashedPassword = hashPassword(password);

  const macDocs = macAddresses.map((mac) => {
    const macData = typeof mac === "string" ? { mac } : mac;
    return {
      mac: macData.mac,
      address: macData.address || "",
      notes: macData.notes || "",
      purchaseDate: macData.purchaseDate || "",
      startDate: macData.startDate || "",
      technicianName: macData.technicianName || "",
      technicianPhone: macData.technicianPhone || "",
      supplierName: macData.supplierName || "",
      committeeName: macData.committeeName || "",
      committeePhone: macData.committeePhone || "",
      description: macData.description || "",
      licensesPurchased: macData.licensesPurchased || "",
    };
  });

  await db.collection("installers").insertOne({
    phoneNumber,
    password: hashedPassword,
    plainPassword: password,
    macAddresses: macDocs,
    panelType: panelType || "genesis7",
    createdAt: new Date(),
    lastLogin: null,
  });

  return password;
}

/**
 * Safety net: snapshot an installer's macAddresses BEFORE any write that
 * replaces the array. Cheap (one small doc), and makes accidental data loss
 * recoverable without depending on external backups.
 * Keeps the last 30 snapshots per account.
 */
async function snapshotMacs(phoneNumber, macAddresses, reason) {
  try {
    await connectDB();
    const col = db.collection('mac_history');
    await col.insertOne({
      phoneNumber,
      macAddresses: JSON.parse(JSON.stringify(macAddresses || [])),
      reason: reason || 'unknown',
      at: new Date(),
    });
    // Trim to last 30 per account
    const old = await col.find({ phoneNumber })
      .sort({ at: -1 })
      .skip(30)
      .project({ _id: 1 })
      .toArray();
    if (old.length) {
      await col.deleteMany({ _id: { $in: old.map(d => d._id) } });
    }
  } catch (err) {
    // Never let snapshotting break the actual operation
    console.error('⚠️ snapshotMacs failed:', err.message);
  }
}

async function getMacHistory(phoneNumber, limit = 30) {
  await connectDB();
  return db.collection('mac_history')
    .find({ phoneNumber })
    .sort({ at: -1 })
    .limit(limit)
    .toArray();
}

async function assignMacToInstaller(
  phoneNumber,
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
  voipbellAccount
) {
  await connectDB();

  const installer = await db.collection("installers").findOne({ phoneNumber });
  if (!installer) throw new Error("Installer not found");

  // Snapshot the state BEFORE we touch anything
  const before = JSON.parse(JSON.stringify(installer.macAddresses || []));

  const existingMacIndex = (installer.macAddresses || []).findIndex((m) => m.mac === macAddress);

  // A MAC can legitimately live on more than one account (installer + committee
  // for the same building). Each account keeps its OWN copy of the details, so a
  // freshly assigned MAC would otherwise start completely blank.
  // When adding a MAC that already exists elsewhere, inherit its details as the
  // baseline — anything explicitly sent in this call still overrides.
  let base = existingMacIndex >= 0 ? installer.macAddresses[existingMacIndex] : null;
  let inheritedFrom = null;

  if (!base) {
    const other = await db.collection("installers").findOne({
      phoneNumber: { $ne: phoneNumber },
      "macAddresses.mac": macAddress,
    });
    if (other) {
      const src = (other.macAddresses || []).find((m) => m.mac === macAddress);
      if (src) {
        base = src;
        inheritedFrom = other.phoneNumber;
        console.log(`📋 MAC ${macAddress} → ${phoneNumber}: inherited details from ${other.phoneNumber}`);
      }
    }
  }

  const existing = base || {};

  // MERGE — undefined means "keep whatever is already stored".
  // Never rebuild the object from scratch: fields the manager form doesn't send
  // (e.g. description, which the installer edits himself) must survive a save.
  const keep = (incoming, current, fallback) =>
    incoming === undefined || incoming === null ? (current !== undefined ? current : fallback) : incoming;

  const updatedMac = {
    mac: macAddress,
    address:            keep(address,            existing.address,            ""),
    city:               keep(city,               existing.city,               ""),
    notes:              keep(notes,              existing.notes,              ""),
    purchaseDate:       keep(purchaseDate,       existing.purchaseDate,       ""),
    startDate:          keep(startDate,          existing.startDate,          ""),
    technicianName:     keep(technicianName,     existing.technicianName,     ""),
    technicianPhone:    keep(technicianPhone,    existing.technicianPhone,    ""),
    supplierName:       keep(supplierName,       existing.supplierName,       ""),
    committeeName:      keep(committeeName,      existing.committeeName,      ""),
    committeePhone:     keep(committeePhone,     existing.committeePhone,     ""),
    // `description` is owned by the INSTALLER (edited from the installer portal
    // via updateMacField). On an existing entry the stored value always wins, so
    // a manager save can never wipe it. On a brand-new entry we take what was
    // sent, falling back to an inherited value from another account.
    description:        existingMacIndex >= 0
                          ? (existing.description || "")
                          : (description || existing.description || ""),
    annualFee:          keep(annualFee,          existing.annualFee,          ""),
    licensesPurchased:  keep(licensesPurchased,  existing.licensesPurchased,  ""),
    licensePaid:        keep(licensePaid,        existing.licensePaid,        false),
    panelType:          keep(panelType,          existing.panelType,          "genesis7"),
    voipbellAccount:    keep(voipbellAccount,    existing.voipbellAccount,    ""),
    // Manager reference file (PDF/Excel/any) — not in any form, must always survive a save
    ...(existing.fileUrl  !== undefined ? { fileUrl:  existing.fileUrl }  : {}),
    ...(existing.fileName !== undefined ? { fileName: existing.fileName } : {}),
    // Role-specific descriptions (installer vs committee) — edited from the portals,
    // never from a form here, so the stored value must always survive a save.
    ...(existing.descriptionInstaller !== undefined ? { descriptionInstaller: existing.descriptionInstaller } : {}),
    ...(existing.descriptionCommittee !== undefined ? { descriptionCommittee: existing.descriptionCommittee } : {}),
  };

  if (existingMacIndex >= 0) installer.macAddresses[existingMacIndex] = updatedMac;
  else installer.macAddresses = [...(installer.macAddresses || []), updatedMac];

  await snapshotMacs(phoneNumber, before, 'assignMacToInstaller:' + macAddress);

  await db.collection("installers").updateOne({ phoneNumber }, { $set: { macAddresses: installer.macAddresses } });
}

async function updateMacField(phoneNumber, macAddress, field, value) {
  await connectDB();
  const allowedFields = ['description', 'descriptionInstaller', 'descriptionCommittee', 'notes', 'address', 'city', 'purchaseDate',
    'startDate', 'annualFee', 'licensesPurchased', 'licensePaid', 'panelType', 'voipbellAccount',
    'technicianName', 'technicianPhone', 'supplierName', 'committeeName', 'committeePhone', 'qrShowBuilding'];
  if (!allowedFields.includes(field)) throw new Error('Field not allowed: ' + field);

  await db.collection('installers').updateOne(
    { phoneNumber, 'macAddresses.mac': macAddress },
    { $set: { [`macAddresses.$.${field}`]: value } }
  );
}


// Per-installer default UI language ('he' | 'en') for the installer portal.
async function setInstallerDefaultLang(phoneNumber, lang) {
  await connectDB();
  const value = (lang === 'en') ? 'en' : 'he';
  const r = await db.collection('installers').updateOne(
    { phoneNumber },
    { $set: { defaultLang: value } }
  );
  if (!r.matchedCount) throw new Error('Installer not found');
  return value;
}

// Per-account module permissions (manager "הרשאות" page). installers.modules is a
// map {moduleId: boolean}. A MISSING key means ENABLED (default-on) — so existing
// accounts keep every feature; only an explicit false hides a module.
const INSTALLER_MODULE_IDS = [
  'emergency', 'tempCode', 'permCode', 'shabbat', 'reboot', 'history', 'residentsList',
  'faceManagement', 'residentUpdate', 'blockUser', 'residentBlock', 'createCommittee',
  'tutorials', 'docs', 'catalog', 'portfolio'
];
async function setInstallerModule(phoneNumber, moduleId, enabled) {
  await connectDB();
  if (!INSTALLER_MODULE_IDS.includes(moduleId)) throw new Error('Unknown module');
  const r = await db.collection('installers').updateOne(
    { phoneNumber },
    { $set: { ['modules.' + moduleId]: !!enabled } }
  );
  if (!r.matchedCount) throw new Error('Installer not found');
  return !!enabled;
}
// Bulk: set EVERY module for one installer account to the same state (show-all / hide-all).
async function setAllInstallerModules(phoneNumber, enabled) {
  await connectDB();
  const modules = {};
  INSTALLER_MODULE_IDS.forEach(id => { modules[id] = !!enabled; });
  const r = await db.collection('installers').updateOne({ phoneNumber }, { $set: { modules } });
  if (!r.matchedCount) throw new Error('Installer not found');
  return !!enabled;
}

async function removeMacFromInstaller(phoneNumber, macAddress) {
  await connectDB();
  const current = await db.collection("installers").findOne({ phoneNumber });
  await snapshotMacs(phoneNumber, current?.macAddresses || [], 'removeMac:' + macAddress);
  await db.collection("installers").updateOne({ phoneNumber }, { $pull: { macAddresses: { mac: macAddress } } });
}

async function loginInstaller(phoneNumber, password, isManagerAccess = false) {
  await connectDB();

  const installer = await db.collection("installers").findOne({ phoneNumber });
  if (!installer) return { success: false, error: "Installer not found" };

  if (!verifyPassword(password, installer.password)) return { success: false, error: "Invalid password" };

  // Transparently upgrade a legacy MD5 hash to bcrypt on successful login
  if (isLegacyHash(installer.password)) {
    try { await db.collection("installers").updateOne({ phoneNumber }, { $set: { password: hashPassword(password) } }); } catch (e) {}
  }

  // Only update lastLogin and log if it is a real technician login (not manager remote access)
  if (!isManagerAccess) {
    await db.collection("installers").updateOne({ phoneNumber }, { $set: { lastLogin: new Date() } });
    await db.collection("loginLogs").insertOne({
      phoneNumber,
      timestamp: new Date(),
      ip: null,
    });
  }

  return {
    success: true,
    data: {
      phoneNumber: installer.phoneNumber,
      macAddresses: installer.macAddresses || [],
      defaultLang: (installer.defaultLang === 'en' ? 'en' : 'he'),
      accountType: installer.accountType || 'installer',
      modules: installer.modules || {},
      globalModules: ((await getGlobalModules())[(installer.accountType === 'committee') ? 'committee' : 'installer']) || {},
    },
  };
}

async function loginManager(username, password) {
  const adminUser = process.env.ADMIN_USER || "admin";
  if (username !== adminUser) return { success: false, error: "Invalid credentials" };

  await connectDB();
  const admin = await db.collection("installers").findOne({ phoneNumber: adminUser });
  if (!admin) return { success: false, error: "Admin not found" };

  if (!verifyPassword(password, admin.password)) return { success: false, error: "Invalid credentials" };

  // Transparently upgrade a legacy MD5 hash to bcrypt on successful login
  if (isLegacyHash(admin.password)) {
    try { await db.collection("installers").updateOne({ phoneNumber: adminUser }, { $set: { password: hashPassword(password) } }); } catch (e) {}
  }
  return { success: true };
}

async function getInstallers() {
  await connectDB();

  const adminUser = process.env.ADMIN_USER || "admin";

  const installers = await db
    .collection("installers")
    .find({ phoneNumber: { $ne: adminUser } })
    .sort({ createdAt: -1 })
    .toArray();

  return installers.map((inst) => ({
    phoneNumber: inst.phoneNumber,
    macCount: (inst.macAddresses || []).length,
    createdAt: inst.createdAt,
    lastLogin: inst.lastLogin,
    installerName: inst.installerName || '',
    accountType: inst.accountType || 'installer',
  }));
}

async function getInstallerDetails(phoneNumber) {
  await connectDB();

  const installer = await db.collection("installers").findOne({ phoneNumber });
  if (!installer) return null;

  return {
    phoneNumber: installer.phoneNumber,
    password: installer.plainPassword,
    macAddresses: installer.macAddresses || [],
    accountType: installer.accountType || 'installer',
    installerName: installer.installerName || '',
    createdAt: installer.createdAt,
    lastLogin: installer.lastLogin,
    managerNote: installer.managerNote || '',
    defaultLang: (installer.defaultLang === 'en' ? 'en' : 'he'),
    modules: installer.modules || {},
    createdByInstaller: installer.createdByInstaller || '',
    createdByName: installer.createdByName || '',
    createdVia: installer.createdVia || '',
    ownerInstaller: installer.ownerInstaller || '',
    ownerName: installer.ownerName || '',
  };
}

async function getLoginLogs() {
  await connectDB();

  const logs = await db.collection("loginLogs").find().sort({ timestamp: -1 }).limit(100).toArray();

  return logs.map((log) => ({
    phoneNumber: log.phoneNumber,
    timestamp: log.timestamp,
    ip: log.ip,
  }));
}

async function deleteInstaller(phoneNumber) {
  await connectDB();
  await db.collection("installers").deleteOne({ phoneNumber });
}

async function resetPassword(phoneNumber) {
  await connectDB();

  const newPassword = Math.random().toString(36).slice(-8);
  const hashedPassword = hashPassword(newPassword);

  await db.collection("installers").updateOne(
    { phoneNumber },
    { $set: { password: hashedPassword, plainPassword: newPassword } }
  );

  return newPassword;
}

// ==================== DATABASE BACKUP FUNCTION ====================
async function getFullDatabaseBackup() {
  await connectDB();

  const installers = await db.collection("installers").find({}).toArray();
  const loginLogs = await db.collection("loginLogs").find({}).sort({ timestamp: -1 }).limit(1000).toArray();

  return {
    exportDate: new Date().toISOString(),
    version: "2.0",
    database: "genesistracer",
    collections: {
      installers,
      loginLogs
    },
    stats: {
      totalInstallers: installers.length,
      totalLogs: loginLogs.length
    }
  };
}


async function changeInstallerPhone(oldPhoneNumber, newPhoneNumber) {
  await connectDB();

  // Check if new phone number already exists
  const existing = await db.collection("installers").findOne({ phoneNumber: newPhoneNumber });
  if (existing) {
    throw new Error("Phone number already exists");
  }

  // Get the installer
  const installer = await db.collection("installers").findOne({ phoneNumber: oldPhoneNumber });
  if (!installer) {
    throw new Error("Installer not found");
  }

  // Update phone number
  await db.collection("installers").updateOne(
    { phoneNumber: oldPhoneNumber },
    { $set: { phoneNumber: newPhoneNumber } }
  );

  return newPhoneNumber;
}

async function getAutoRebootSchedules() {
  await connectDB();
  const doc = await db.collection("settings").findOne({ key: "autoRebootSchedules" });
  return doc ? doc.value : {};
}

async function saveAutoRebootSchedules(schedules) {
  await connectDB();
  await db.collection("settings").updateOne(
    { key: "autoRebootSchedules" },
    { $set: { key: "autoRebootSchedules", value: schedules, updatedAt: new Date() } },
    { upsert: true }
  );
}

async function updateInstallerPanelType(phoneNumber, panelType) {
  await connectDB();
  await db.collection('installers').updateOne({ phoneNumber }, { $set: { panelType } });
}

// ==================== CATALOG ====================
async function updateInstallerInfo(phoneNumber, fields) {
  await connectDB();
  const allowed = ['installerName', 'voipbellAccount'];
  const update = {};
  for (const key of allowed) {
    if (fields[key] !== undefined) update[key] = fields[key];
  }
  if (Object.keys(update).length === 0) return;
  await db.collection('installers').updateOne({ phoneNumber }, { $set: update });
}


async function updateAccountType(phoneNumber, accountType) {
  await connectDB();
  await db.collection('installers').updateOne(
    { phoneNumber },
    { $set: { accountType } }
  );
}

// ── Global (account-type-wide) module permissions ──
// settings {key:'globalModules', value:{installer:{moduleId:bool}, committee:{...}}}
// Default-ON like per-account: a module is allowed unless explicitly set false.
// Effective visibility on the portal = globalModules[type][id] !== false AND the
// account's own modules[id] !== false.
async function getGlobalModules() {
  await connectDB();
  const doc = await db.collection('settings').findOne({ key: 'globalModules' });
  const v = (doc && doc.value) || {};
  return { installer: v.installer || {}, committee: v.committee || {} };
}
async function setGlobalModule(accountType, moduleId, enabled) {
  await connectDB();
  if (!['installer', 'committee'].includes(accountType)) throw new Error('bad accountType');
  if (!INSTALLER_MODULE_IDS.includes(moduleId)) throw new Error('Unknown module');
  await db.collection('settings').updateOne(
    { key: 'globalModules' },
    { $set: { ['value.' + accountType + '.' + moduleId]: !!enabled } },
    { upsert: true }
  );
  return !!enabled;
}
// Bulk: set EVERY module in a global account-type set to the same state.
async function setAllGlobalModules(accountType, enabled) {
  await connectDB();
  if (!['installer', 'committee'].includes(accountType)) throw new Error('bad accountType');
  const set = {};
  INSTALLER_MODULE_IDS.forEach(id => { set[id] = !!enabled; });
  await db.collection('settings').updateOne(
    { key: 'globalModules' },
    { $set: { ['value.' + accountType]: set } },
    { upsert: true }
  );
  return !!enabled;
}
// All committee accounts a given installer created (for his "accounts I created" view).
// Effective owner technician = ownerInstaller (manager-assigned) if set, else createdByInstaller.
async function listCommitteesByCreator(phoneNumber) {
  await connectDB();
  const phone = String(phoneNumber || '').trim();
  const rows = await db.collection('installers')
    .find({ accountType: 'committee', $or: [
      { ownerInstaller: phone },
      { createdByInstaller: phone, ownerInstaller: { $in: [null, ''] } },
    ] })
    .sort({ createdAt: -1 }).toArray();
  return rows.map(r => ({
    phoneNumber: r.phoneNumber,
    password: r.plainPassword || '',
    panels: (r.macAddresses || []).map(m => ({ mac: m.mac, address: m.address || '' })),
    createdAt: r.createdAt,
    // Only committees the installer opened himself can get panels from him; manager-assigned ones are manager-only.
    canAddPanel: r.createdByInstaller === phone && (!r.ownerInstaller || r.ownerInstaller === phone),
    assignedByManager: !!r.ownerInstaller && r.createdByInstaller !== phone,
  }));
}

// Manager: set (or clear with empty ownerPhone) the technician a committee account belongs to.
async function setCommitteeOwner(committeePhone, ownerPhone) {
  await connectDB();
  committeePhone = String(committeePhone || '').trim();
  ownerPhone = String(ownerPhone || '').trim();
  const acct = await db.collection('installers').findOne({ phoneNumber: committeePhone });
  if (!acct) throw new Error('חשבון הועד לא נמצא');
  if ((acct.accountType || 'installer') !== 'committee') throw new Error('זהו אינו חשבון ועד');
  if (!ownerPhone) {
    await db.collection('installers').updateOne({ phoneNumber: committeePhone }, { $unset: { ownerInstaller: '', ownerName: '', ownerAssignedAt: '' } });
    return { ownerInstaller: '', ownerName: '' };
  }
  const owner = await db.collection('installers').findOne({ phoneNumber: ownerPhone });
  if (!owner) throw new Error('המתקין לא נמצא');
  if ((owner.accountType || 'installer') === 'committee') throw new Error('לא ניתן לשייך לחשבון ועד');
  const ownerName = owner.installerName || '';
  await db.collection('installers').updateOne({ phoneNumber: committeePhone },
    { $set: { ownerInstaller: ownerPhone, ownerName, ownerAssignedAt: new Date() } });
  const filled = await fillCommitteePanelsFromOwner(acct, owner);
  return { ownerInstaller: ownerPhone, ownerName, filled };
}

// Copy panel details (address, city, VoipBell account, model, dates, license info...) from the
// owner installer's matching MAC onto the committee's panel — ONLY into fields that are empty,
// so nothing the manager typed is overwritten. Returns how many panels got data.
async function fillCommitteePanelsFromOwner(acct, owner) {
  const norm = m => String(m || '').replace(/[:\s-]/g, '').toUpperCase();
  const ownerMacs = {};
  (owner.macAddresses || []).forEach(m => { ownerMacs[norm(m.mac)] = m; });
  let filled = 0;
  const macs = (acct.macAddresses || []).map(m => {
    const src = ownerMacs[norm(m.mac)];
    if (!src) return m;
    const out = { ...m };
    let changed = false;
    for (const k of Object.keys(src)) {
      if (k === 'mac') continue;
      const cur = out[k];
      const empty = cur === undefined || cur === null || cur === '';
      if (empty && src[k] !== undefined && src[k] !== null && src[k] !== '') { out[k] = src[k]; changed = true; }
    }
    if (changed) filled++;
    return out;
  });
  if (filled) {
    await db.collection('installers').updateOne({ phoneNumber: acct.phoneNumber }, { $set: { macAddresses: macs } });
  }
  return filled;
}

// Installer-created committee (ועד) management account. Same shape as an installer
// account (installers collection) but accountType 'committee', carrying ONE panel
// (mac + address + panelType), and stamped with the creating installer so the
// manager sees it as belonging under that installer. Login = the given phone.
async function createCommitteeAccount(phoneNumber, macData, opts = {}) {
  await connectDB();
  phoneNumber = String(phoneNumber || '').trim();
  if (!phoneNumber) throw new Error('phoneNumber required');
  const existing = await db.collection('installers').findOne({ phoneNumber });
  if (existing) throw new Error('מספר הטלפון כבר קיים במערכת');

  const arr = Array.isArray(macData) ? macData : [macData];
  const macDocs = arr.filter(Boolean).map(mm => {
    const md = (typeof mm === 'string') ? { mac: mm } : mm;
    return {
      mac: md.mac,
      address: md.address || '',
      notes: md.notes || '',
      purchaseDate: md.purchaseDate || '',
      startDate: md.startDate || '',
      technicianName: md.technicianName || '',
      technicianPhone: md.technicianPhone || '',
      supplierName: md.supplierName || '',
      committeeName: md.committeeName || '',
      committeePhone: md.committeePhone || '',
      description: md.description || '',
      licensesPurchased: md.licensesPurchased || '',
      voipbellAccount: md.voipbellAccount || '',
      panelType: md.panelType || '',
    };
  });
  const password = Math.random().toString(36).slice(-8);
  await db.collection('installers').insertOne({
    phoneNumber,
    password: hashPassword(password),
    plainPassword: password,
    macAddresses: macDocs,
    panelType: opts.panelType || (macDocs[0] && macDocs[0].panelType) || 'genesis7',
    accountType: 'committee',
    createdByInstaller: opts.createdByInstaller || '',
    createdByName: opts.createdByName || '',
    createdVia: 'installer',
    createdAt: new Date(),
    lastLogin: null,
  });
  return { phoneNumber, password };
}

// Attach another panel to an existing committee account (installer adds a panel the
// ועד installed later). Only adds if the account is a committee and the MAC isn't on it.
async function addPanelToCommitteeAccount(committeePhone, macData, createdByInstaller) {
  await connectDB();
  committeePhone = String(committeePhone || '').trim();
  const acct = await db.collection('installers').findOne({ phoneNumber: committeePhone });
  if (!acct) throw new Error('חשבון הועד לא נמצא');
  if ((acct.accountType || 'installer') !== 'committee') throw new Error('זהו אינו חשבון ועד');
  if (createdByInstaller && acct.createdByInstaller !== createdByInstaller) throw new Error('החשבון לא נוצר על ידך');
  if (createdByInstaller && acct.ownerInstaller && acct.ownerInstaller !== createdByInstaller) throw new Error('החשבון שויך למתקין אחר');
  const md = (typeof macData === 'string') ? { mac: macData } : (macData || {});
  const clean = String(md.mac || '').replace(/[:\s-]/g, '').toUpperCase();
  const exists = (acct.macAddresses || []).some(m => String(m.mac || '').replace(/[:\s-]/g, '').toUpperCase() === clean);
  if (exists) return { added: false, already: true };
  const macDoc = {
    mac: md.mac, address: md.address || '', notes: '', purchaseDate: '', startDate: '',
    technicianName: '', technicianPhone: '', supplierName: '', committeeName: '', committeePhone: '',
    description: '', licensesPurchased: '', voipbellAccount: md.voipbellAccount || '', panelType: md.panelType || '',
  };
  await db.collection('installers').updateOne({ phoneNumber: committeePhone }, { $push: { macAddresses: macDoc } });
  return { added: true };
}


async function getCatalogUrl() {
  await connectDB();
  const doc = await db.collection("settings").findOne({ key: "catalogUrl" });
  return doc ? doc.value : null;
}

async function setCatalogUrl(url) {
  await connectDB();
  await db.collection("settings").updateOne(
    { key: "catalogUrl" },
    { $set: { key: "catalogUrl", value: url, updatedAt: new Date() } },
    { upsert: true }
  );
}

// ==================== MAILING LIST ====================
async function subscribeToMailingList(name, email) {
  await connectDB();
  const existing = await db.collection("mailingList").findOne({ email });
  if (existing) return { success: false, error: "כבר רשום" };
  await db.collection("mailingList").insertOne({ name, email, subscribedAt: new Date() });
  return { success: true };
}

async function getMailingList() {
  await connectDB();
  return await db.collection("mailingList").find().sort({ subscribedAt: -1 }).toArray();
}

async function removeFromMailingList(email) {
  await connectDB();
  await db.collection("mailingList").deleteOne({ email });
}

// ==================== CHAT ====================
async function getChatMessages(phoneNumber) {
  await connectDB();
  return await db.collection('chat')
    .find({ phoneNumber })
    .sort({ timestamp: 1 })
    .limit(100)
    .toArray();
}

async function sendChatMessage(phoneNumber, from, text, type, imageUrl, linkUrl) {
  await connectDB();
  const msg = { phoneNumber, from, text: text.trim(), timestamp: new Date(), read: false };
  if (type) msg.type = type;
  if (imageUrl) msg.imageUrl = imageUrl;
  if (linkUrl) msg.linkUrl = linkUrl;
  await db.collection('chat').insertOne(msg);
  return msg;
}

async function deleteChatMessage(id) {
  await connectDB();
  if (!ObjectId.isValid(id)) return false;
  const r = await db.collection('chat').deleteOne({ _id: new ObjectId(id) });
  return r.deletedCount === 1;
}

async function markMessagesRead(phoneNumber, from) {
  await connectDB();
  // mark messages NOT from this sender as read
  await db.collection('chat').updateMany(
    { phoneNumber, from: { $ne: from }, read: false },
    { $set: { read: true } }
  );
}

async function getUnreadCount(phoneNumber, from) {
  await connectDB();
  return await db.collection('chat').countDocuments({ phoneNumber, from: { $ne: from }, read: false });
}

async function getAllUnreadCounts() {
  await connectDB();
  const adminUser = process.env.ADMIN_USER || 'admin';
  // count unread messages FROM installer (not read by manager)
  const pipeline = [
    { $match: { from: 'installer', read: false } },
    { $group: { _id: '$phoneNumber', count: { $sum: 1 } } }
  ];
  const results = await db.collection('chat').aggregate(pipeline).toArray();
  const map = {};
  results.forEach(r => { map[r._id] = r.count; });
  return map;
}

async function getUnreadResidentUpdateCount() {
  await connectDB();
  return db.collection('chat').countDocuments({ from: 'installer', read: false, type: 'resident-update' });
}

async function getUnreadServiceRequestCount() {
  await connectDB();
  return db.collection('chat').countDocuments({ from: 'installer', read: false, type: 'service-request' });
}

async function getAllInstallersWithMacs() {
  await connectDB();
  const adminUser = process.env.ADMIN_USER || 'admin';
  return await db.collection('installers').find({ phoneNumber: { $ne: adminUser } }).sort({ createdAt: -1 }).toArray();
}

async function setManagerNote(phoneNumber, note) {
  await connectDB();
  await db.collection('installers').updateOne({ phoneNumber }, { $set: { managerNote: note } });
}

async function getManagerNote(phoneNumber) {
  await connectDB();
  const inst = await db.collection('installers').findOne({ phoneNumber });
  return inst ? (inst.managerNote || '') : '';
}


// ==================== INSTALL DOCS (installation instructions files) ====================
async function getInstallDocs() {
  await connectDB();
  const doc = await db.collection("settings").findOne({ key: "installDocs" });
  return doc ? (doc.value || []) : [];
}

async function saveInstallDocs(docs) {
  await connectDB();
  await db.collection("settings").updateOne(
    { key: "installDocs" },
    { $set: { key: "installDocs", value: docs, updatedAt: new Date() } },
    { upsert: true }
  );
}

// ==================== TUTORIALS ====================
async function getTutorials() {
  await connectDB();
  const doc = await db.collection("settings").findOne({ key: "tutorials" });
  return doc ? (doc.value || []) : [];
}

async function saveTutorials(tutorials) {
  await connectDB();
  await db.collection("settings").updateOne(
    { key: "tutorials" },
    { $set: { key: "tutorials", value: tutorials, updatedAt: new Date() } },
    { upsert: true }
  );
}


// ==================== PORTFOLIO ====================
async function addPortfolioImage(phoneNumber, imageUrl, publicId, description) {
  await connectDB();
  const image = {
    id: crypto.randomUUID ? crypto.randomUUID() : require('crypto').randomUUID(),
    imageUrl,
    publicId,
    description: description || '',
    createdAt: new Date(),
  };
  await db.collection('installers').updateOne(
    { phoneNumber },
    { $push: { portfolio: image } }
  );
  return image;
}

async function getPortfolio(phoneNumber) {
  await connectDB();
  const installer = await db.collection('installers').findOne({ phoneNumber });
  return installer?.portfolio || [];
}

async function deletePortfolioImage(phoneNumber, imageId) {
  await connectDB();
  await db.collection('installers').updateOne(
    { phoneNumber },
    { $pull: { portfolio: { id: imageId } } }
  );
}


// ==================== MANAGER FILE STORAGE ====================
async function addManagerFile(fileObj) {
  await connectDB();
  await db.collection("managerFiles").insertOne(fileObj);
}

async function getManagerFiles() {
  await connectDB();
  return await db.collection("managerFiles").find({}).sort({ uploadedAt: -1 }).toArray();
}

async function updateManagerFileTitle(publicId, title) {
  await connectDB();
  await db.collection("managerFiles").updateOne({ publicId }, { $set: { title } });
}


async function deleteManagerFile(publicId) {
  await connectDB();
  await db.collection("managerFiles").deleteOne({ publicId });
}

// ==================== MANAGER IMAGES (personal reference PNG/JPG) ====================
async function addManagerImage(imgObj) {
  await connectDB();
  await db.collection("managerImages").insertOne(imgObj);
}

async function getManagerImages() {
  await connectDB();
  return await db.collection("managerImages").find({}).sort({ uploadedAt: -1 }).toArray();
}

async function updateManagerImageTitle(publicId, title) {
  await connectDB();
  await db.collection("managerImages").updateOne({ publicId }, { $set: { title } });
}

async function deleteManagerImage(publicId) {
  await connectDB();
  await db.collection("managerImages").deleteOne({ publicId });
}


// ==================== MERGE ACCOUNTS ====================
async function mergeInstallers(primaryPhone, secondaryPhone) {
  await connectDB();

  const primary   = await db.collection('installers').findOne({ phoneNumber: primaryPhone });
  const secondary = await db.collection('installers').findOne({ phoneNumber: secondaryPhone });

  if (!primary)   throw new Error('Primary account not found');
  if (!secondary) throw new Error('Secondary account not found');

  const primaryMacs   = primary.macAddresses   || [];
  const secondaryMacs = secondary.macAddresses || [];

  // Merge deletes the secondary account — snapshot both sides first
  await snapshotMacs(primaryPhone, primaryMacs, 'mergeInstallers:primary<-' + secondaryPhone);
  await snapshotMacs(secondaryPhone, secondaryMacs, 'mergeInstallers:secondary->' + primaryPhone);

  // Merge MACs — skip duplicates
  const existingMacSet = new Set(primaryMacs.map(m => m.mac));
  const newMacs = secondaryMacs.filter(m => !existingMacSet.has(m.mac));
  const mergedMacs = [...primaryMacs, ...newMacs];

  // Update primary with merged MACs
  await db.collection('installers').updateOne(
    { phoneNumber: primaryPhone },
    { $set: { macAddresses: mergedMacs } }
  );

  // Transfer chat messages
  await db.collection('chat').updateMany(
    { phoneNumber: secondaryPhone },
    { $set: { phoneNumber: primaryPhone } }
  );

  // Transfer login logs
  await db.collection('loginLogs').updateMany(
    { phoneNumber: secondaryPhone },
    { $set: { phoneNumber: primaryPhone } }
  );

  // Delete secondary account
  await db.collection('installers').deleteOne({ phoneNumber: secondaryPhone });

  return { mergedMacs: newMacs.length, total: mergedMacs.length };
}


// ==================== ADMIN NOTES ====================
async function getAdminNotes() {
  await connectDB();
  const doc = await db.collection('settings').findOne({ key: 'adminNotes' });
  return doc ? (doc.value || []) : [];
}

async function saveAdminNotes(notes) {
  await connectDB();
  await db.collection('settings').updateOne(
    { key: 'adminNotes' },
    { $set: { key: 'adminNotes', value: notes, updatedAt: new Date() } },
    { upsert: true }
  );
}

async function getVoipbellNotes() {
  await connectDB();
  const doc = await db.collection('settings').findOne({ key: 'voipbellNotes' });
  return doc ? (doc.value || '') : '';
}

async function saveVoipbellNotes(notes) {
  await connectDB();
  await db.collection('settings').updateOne(
    { key: 'voipbellNotes' },
    { $set: { key: 'voipbellNotes', value: notes, updatedAt: new Date() } },
    { upsert: true }
  );
}

// ==================== FULL BACKUP (all collections) ====================
async function getFullBackup() {
  await connectDB();
  const colls = await db.listCollections().toArray();
  const data = {};
  for (const c of colls) {
    if (c.type && c.type !== 'collection') continue;
    data[c.name] = await db.collection(c.name).find({}).toArray();
  }
  return {
    exportDate: new Date().toISOString(),
    version: '3.0',
    database: db.databaseName,
    collections: data,
  };
}

// Backup catalog (metadata of uploaded backups)
async function addBackupRecord(rec) {
  await connectDB();
  await db.collection('backups').insertOne(rec);
}
async function listBackupRecords() {
  await connectDB();
  return db.collection('backups').find({}).sort({ createdAt: -1 }).toArray();
}
async function removeBackupRecordsOlderThan(date) {
  await connectDB();
  const old = await db.collection('backups').find({ createdAt: { $lt: date } }).toArray();
  if (old.length) await db.collection('backups').deleteMany({ createdAt: { $lt: date } });
  return old;
}

// ==================== MANUAL IP BAN LIST (persistent) ====================
async function listBannedIps() {
  await connectDB();
  return db.collection('banned_ips').find({}).sort({ bannedAt: -1 }).toArray();
}

async function banIp(ip, by) {
  await connectDB();
  await db.collection('banned_ips').updateOne(
    { ip },
    { $set: { ip, bannedBy: by || 'manager', bannedAt: new Date() } },
    { upsert: true }
  );
}

async function unbanIp(ip) {
  await connectDB();
  await db.collection('banned_ips').deleteOne({ ip });
}

// ==================== PANEL RESIDENTS (installer "residenter" tool) ====================
// One document per panel MAC holding the installer-entered resident/contact list + status.
// Self-contained (its own collection, panel_residents); push-to-panel is a separate step.
async function getPanelResidents(mac) {
  await connectDB();
  return db.collection('panel_residents').findOne({ mac });
}
async function savePanelResidents(mac, phoneNumber, residents, status, extra) {
  await connectDB();
  const now = new Date();
  const set = { mac, residents: Array.isArray(residents) ? residents : [], updatedAt: now };
  // Licenses are counted per apartment (one VoIPBell license per distinct apartment).
  set.apartmentsCount = new Set((set.residents || []).map(r => String((r && r.apartment) || '').trim()).filter(Boolean)).size;
  // How apartment groups are named on the panel: 'apartment' (דירה NN) or 'family' (surname).
  if (extra && ['apartment', 'family', 'office'].includes(extra.groupNameBy)) set.groupNameBy = extra.groupNameBy;
  if (phoneNumber) set.phoneNumber = phoneNumber;
  if (status) set.status = status;
  if (status === 'pending') set.submittedAt = now;
  // Who saved last and when — so the manager can see the committee is working on the list.
  if (extra && extra.savedBy) { set.lastSavedBy = extra.savedBy; set.lastSavedAt = now; }
  // Building address (shown on the panel home screen) + chosen names for apartment groups.
  if (extra && typeof extra.buildingAddress === 'string') set.buildingAddress = extra.buildingAddress;
  if (extra && extra.groupNames && typeof extra.groupNames === 'object') set.groupNames = extra.groupNames;
  if (extra && typeof extra.entryCode === 'string') set.entryCode = extra.entryCode;   // desired building entry code
  await db.collection('panel_residents').updateOne(
    { mac }, { $set: set, $setOnInsert: { createdAt: now } }, { upsert: true }
  );
  return db.collection('panel_residents').findOne({ mac });
}
async function listPanelResidentSubmissions(status) {
  await connectDB();
  const q = status ? { status } : {};
  return db.collection('panel_residents').find(q)
    .sort({ submittedAt: -1, updatedAt: -1 }).limit(500).toArray();
}
async function setPanelResidentsStatus(mac, status, by) {
  await connectDB();
  const set = { status, updatedAt: new Date() };
  if (status === 'approved') { set.approvedAt = new Date(); set.approvedBy = by || 'manager'; }
  await db.collection('panel_residents').updateOne({ mac }, { $set: set });
  return db.collection('panel_residents').findOne({ mac });
}
// Committee self-service: a code the building committee uses to open the list page.
function genResidentCode() {
  const alpha = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I ambiguity
  let c = ''; for (let i = 0; i < 6; i++) c += alpha[Math.floor(Math.random() * alpha.length)];
  return c;
}
async function setResidentListCode(mac) {
  await connectDB();
  const existing = await db.collection('panel_residents').findOne({ mac });
  if (existing && existing.committeeCode) return existing.committeeCode;   // reuse if already issued
  let code;
  for (let i = 0; i < 8; i++) { code = genResidentCode(); if (!(await residentCodeTaken(code))) break; }
  const now = new Date();
  await db.collection('panel_residents').updateOne(
    { mac },
    { $set: { committeeCode: code, updatedAt: now }, $setOnInsert: { residents: [], status: 'draft', apartmentsCount: 0, createdAt: now } },
    { upsert: true }
  );
  return code;
}
// ── Resident self-registration link ("הרשמת דיירים") ──
// The manager issues a SEPARATE code per panel (residents must not get the committee's code).
// Residents' entries land in panel_residents.signups as 'pending'; the committee approves them into the list.
async function setResidentSignupCode(mac) {
  await connectDB();
  const existing = await db.collection('panel_residents').findOne({ mac });
  if (existing && existing.signupCode) return existing.signupCode;
  let code;
  for (let i = 0; i < 8; i++) {
    code = genResidentCode();
    if (!(await residentCodeTaken(code))) break;
  }
  const now = new Date();
  await db.collection('panel_residents').updateOne(
    { mac },
    { $set: { signupCode: code, updatedAt: now }, $setOnInsert: { residents: [], status: 'draft', apartmentsCount: 0, createdAt: now } },
    { upsert: true }
  );
  return code;
}
async function getPanelResidentsBySignupCode(code) {
  await connectDB();
  if (!code) return null;
  return db.collection('panel_residents').findOne({ signupCode: String(code).trim().toUpperCase() });
}
async function addResidentSignup(mac, entry) {
  await connectDB();
  const rec = Object.assign({ id: require('crypto').randomBytes(6).toString('hex'), status: 'pending', createdAt: new Date() }, entry);
  await db.collection('panel_residents').updateOne({ mac }, { $push: { signups: rec }, $set: { updatedAt: new Date() } });
  return rec;
}
async function resolveResidentSignup(mac, id, status, by) {
  await connectDB();
  const r = await db.collection('panel_residents').updateOne(
    { mac, signups: { $elemMatch: { id: String(id), status: 'pending' } } },
    { $set: { 'signups.$.status': status, 'signups.$.resolvedAt': new Date(), 'signups.$.resolvedBy': by || '' } }
  );
  return r.modifiedCount === 1;
}

// ── Draft resident lists ("טופס ללא פנל") ──
// A residents form built BEFORE it is linked to a panel/building. Kept in its own collection so none of the
// per-MAC panel_residents paths can ever touch it. It gets its own committee code (the committee can fill it);
// the residents' self-signup link stays off until it is assigned. Assigning copies it into panel_residents for
// that MAC and MOVES the committee code there, so the committee's link keeps working.
async function residentCodeTaken(code) {
  if (await db.collection('panel_residents').findOne({ $or: [{ signupCode: code }, { committeeCode: code }] })) return true;
  if (await db.collection('resident_list_drafts').findOne({ committeeCode: code })) return true;
  return false;
}
async function genFreeResidentCode() {
  let code;
  for (let i = 0; i < 12; i++) { code = genResidentCode(); if (!(await residentCodeTaken(code))) return code; }
  return code;
}
async function createResidentDraft(fields) {
  await connectDB();
  const now = new Date();
  const f = fields || {};
  const rec = {
    name: String(f.name || '').trim().slice(0, 80) || 'טופס דיירים',
    residents: Array.isArray(f.residents) ? f.residents : [],
    groupNameBy: ['apartment', 'family', 'office'].includes(f.groupNameBy) ? f.groupNameBy : 'apartment',
    groupNames: (f.groupNames && typeof f.groupNames === 'object') ? f.groupNames : {},
    buildingAddress: String(f.buildingAddress || '').slice(0, 120),
    entryCode: String(f.entryCode || '').replace(/\D/g, '').slice(0, 5),
    status: 'draft',
    createdBy: String(f.createdBy || 'manager'),          // 'manager' or the installer's phone
    createdByName: String(f.createdByName || ''),
    committeeCode: await genFreeResidentCode(),
    history: [{ at: now, event: 'created', by: String(f.createdBy || 'manager') }],
    createdAt: now, updatedAt: now,
  };
  rec.apartmentsCount = new Set(rec.residents.map(r => String((r && r.apartment) || '').trim()).filter(Boolean)).size;
  const r = await db.collection('resident_list_drafts').insertOne(rec);
  rec._id = r.insertedId;
  return rec;
}
function draftIdQuery(id) {
  try { return { _id: new ObjectId(String(id)) }; } catch (e) { return null; }
}
async function getResidentDraft(id) {
  await connectDB();
  const q = draftIdQuery(id); if (!q) return null;
  return db.collection('resident_list_drafts').findOne(q);
}
async function getResidentDraftByCode(code) {
  await connectDB();
  if (!code) return null;
  return db.collection('resident_list_drafts').findOne({ committeeCode: String(code).trim().toUpperCase() });
}
async function listResidentDrafts(createdBy) {
  await connectDB();
  const q = createdBy ? { createdBy: String(createdBy) } : {};
  return db.collection('resident_list_drafts').find(q).sort({ updatedAt: -1 }).limit(500).toArray();
}
async function saveResidentDraft(id, residents, status, extra) {
  await connectDB();
  const q = draftIdQuery(id); if (!q) return null;
  const now = new Date();
  const set = { residents: Array.isArray(residents) ? residents : [], updatedAt: now };
  set.apartmentsCount = new Set(set.residents.map(r => String((r && r.apartment) || '').trim()).filter(Boolean)).size;
  if (status) set.status = status;
  if (status === 'pending') set.submittedAt = now;
  if (extra && ['apartment', 'family', 'office'].includes(extra.groupNameBy)) set.groupNameBy = extra.groupNameBy;
  if (extra && typeof extra.buildingAddress === 'string') set.buildingAddress = extra.buildingAddress;
  if (extra && extra.groupNames && typeof extra.groupNames === 'object') set.groupNames = extra.groupNames;
  if (extra && typeof extra.entryCode === 'string') set.entryCode = extra.entryCode;
  if (extra && extra.savedBy) { set.lastSavedBy = extra.savedBy; set.lastSavedAt = now; }
  if (extra && typeof extra.name === 'string' && extra.name.trim()) set.name = extra.name.trim().slice(0, 80);
  const push = { history: { at: now, event: status === 'pending' ? 'submit' : 'save', by: (extra && extra.savedBy) || '', count: set.residents.length } };
  // Only unassigned drafts can still be edited.
  await db.collection('resident_list_drafts').updateOne(Object.assign({}, q, { assignedMac: { $exists: false } }), { $set: set, $push: push });
  return db.collection('resident_list_drafts').findOne(q);
}
async function renameResidentDraft(id, name) {
  await connectDB();
  const q = draftIdQuery(id); if (!q) return null;
  await db.collection('resident_list_drafts').updateOne(q, { $set: { name: String(name || '').trim().slice(0, 80), updatedAt: new Date() } });
  return db.collection('resident_list_drafts').findOne(q);
}
async function deleteResidentDraft(id) {
  await connectDB();
  const q = draftIdQuery(id); if (!q) return false;
  const r = await db.collection('resident_list_drafts').deleteOne(q);
  return r.deletedCount === 1;
}
// Copy a draft into the panel's resident list. Refuses when the panel already has residents or a list
// waiting/approved — an existing list is never overwritten. Returns { ok, error?, doc?, replacedCode? }.
async function assignResidentDraft(id, mac, by, phoneNumber) {
  await connectDB();
  const q = draftIdQuery(id); if (!q) return { ok: false, error: 'טופס לא נמצא' };
  const draft = await db.collection('resident_list_drafts').findOne(q);
  if (!draft) return { ok: false, error: 'טופס לא נמצא' };
  if (draft.assignedMac) return { ok: false, error: 'הטופס כבר שויך לפנל ' + draft.assignedMac };
  const existing = await db.collection('panel_residents').findOne({ mac });
  if (existing && (((existing.residents || []).length) || ['pending', 'approved'].includes(existing.status))) {
    return { ok: false, conflict: true, error: 'לפנל הזה כבר יש רשימת דיירים — לא דורסים רשימה קיימת' };
  }
  const now = new Date();
  const set = {
    mac, residents: draft.residents || [], apartmentsCount: draft.apartmentsCount || 0,
    status: draft.status === 'pending' ? 'pending' : 'draft',
    groupNameBy: draft.groupNameBy || 'apartment', groupNames: draft.groupNames || {},
    buildingAddress: draft.buildingAddress || '', entryCode: draft.entryCode || '',
    committeeCode: draft.committeeCode, fromDraftId: String(draft._id), fromDraftName: draft.name || '',
    updatedAt: now,
  };
  if (draft.submittedAt) set.submittedAt = draft.submittedAt;
  if (draft.lastSavedBy) { set.lastSavedBy = draft.lastSavedBy; set.lastSavedAt = draft.lastSavedAt || now; }
  const owner = phoneNumber || (/^\d/.test(String(draft.createdBy || '')) ? draft.createdBy : '');
  if (owner) set.phoneNumber = owner;
  const replacedCode = (existing && existing.committeeCode && existing.committeeCode !== draft.committeeCode) ? existing.committeeCode : '';
  await db.collection('panel_residents').updateOne(
    { mac },
    { $set: set, $setOnInsert: { createdAt: now },
      $push: { history: { at: now, event: 'from_draft', by: by || '', draftName: draft.name || '', count: (draft.residents || []).length } } },
    { upsert: true }
  );
  await db.collection('resident_list_drafts').updateOne(q, {
    $set: { assignedMac: mac, assignedAt: now, assignedBy: by || '', status: 'assigned', oldCommitteeCode: draft.committeeCode, updatedAt: now },
    $unset: { committeeCode: '' },
    $push: { history: { at: now, event: 'assigned', by: by || '', mac } },
  });
  return { ok: true, doc: await db.collection('panel_residents').findOne({ mac }), replacedCode };
}

// ── Salespeople ("אנשי מכירות") — their own login page (sales.html) to create draft residents forms and send
// the committee link. They see only their own forms; the manager assigns forms to panels.
function genSalesPassword() {
  const alpha = 'abcdefghjkmnpqrstuvwxyz23456789';
  let p = ''; for (let i = 0; i < 8; i++) p += alpha[Math.floor(Math.random() * alpha.length)];
  return p;
}
function cleanSalesPhone(p) { return String(p || '').replace(/\D/g, ''); }
async function createSalesUser(name, phone) {
  await connectDB();
  const ph = cleanSalesPhone(phone);
  if (!/^05\d{8}$/.test(ph)) return { success: false, error: 'מספר טלפון לא תקין (05XXXXXXXX)' };
  if (await db.collection('sales_users').findOne({ phone: ph })) return { success: false, error: 'איש מכירות עם הטלפון הזה כבר קיים' };
  const plain = genSalesPassword();
  await db.collection('sales_users').insertOne({ phone: ph, name: String(name || '').trim().slice(0, 60), password: hashPassword(plain), plainPassword: plain, createdAt: new Date() });
  return { success: true, phone: ph, password: plain };
}
async function listSalesUsers() {
  await connectDB();
  return db.collection('sales_users').find({}).sort({ createdAt: -1 }).toArray();
}
async function resetSalesPassword(phone) {
  await connectDB();
  const ph = cleanSalesPhone(phone);
  const plain = genSalesPassword();
  const r = await db.collection('sales_users').updateOne({ phone: ph }, { $set: { password: hashPassword(plain), plainPassword: plain } });
  if (!r.matchedCount && !r.modifiedCount) return { success: false, error: 'לא נמצא' };
  await db.collection('sales_sessions').deleteMany({ phone: ph });
  return { success: true, password: plain };
}
async function deleteSalesUser(phone) {
  await connectDB();
  const ph = cleanSalesPhone(phone);
  const r = await db.collection('sales_users').deleteOne({ phone: ph });
  await db.collection('sales_sessions').deleteMany({ phone: ph });
  return r.deletedCount === 1;
}
async function loginSalesUser(phone, password) {
  await connectDB();
  const u = await db.collection('sales_users').findOne({ phone: cleanSalesPhone(phone) });
  if (!u || !password || !verifyPassword(String(password), u.password)) return null;
  const token = require('crypto').randomBytes(24).toString('hex');
  const now = new Date();
  await db.collection('sales_sessions').insertOne({ token, phone: u.phone, createdAt: now, expiresAt: new Date(now.getTime() + 12 * 3600 * 1000) });
  await db.collection('sales_users').updateOne({ phone: u.phone }, { $set: { lastLogin: now } });
  return { token, phone: u.phone, name: u.name || '' };
}
async function getSalesSession(token) {
  await connectDB();
  if (!token) return null;
  const s = await db.collection('sales_sessions').findOne({ token: String(token) });
  if (!s) return null;
  if (new Date(s.expiresAt) < new Date()) { await db.collection('sales_sessions').deleteOne({ token: String(token) }); return null; }
  const u = await db.collection('sales_users').findOne({ phone: s.phone });   // deleted salesperson → session dead
  return u ? { phone: u.phone, name: u.name || '' } : null;
}
async function logoutSales(token) {
  await connectDB();
  await db.collection('sales_sessions').deleteOne({ token: String(token || '') });
}

async function getPanelResidentsByCode(code) {
  await connectDB();
  if (!code) return null;
  return db.collection('panel_residents').findOne({ committeeCode: String(code).trim().toUpperCase() });
}
// Append a dated history entry (sent to manager / uploaded to panel / approved / rejected).
async function addResidentHistory(mac, entry) {
  await connectDB();
  await db.collection('panel_residents').updateOne(
    { mac },
    { $push: { history: Object.assign({ at: new Date() }, entry || {}) },
      $setOnInsert: { createdAt: new Date(), residents: [], status: 'draft', apartmentsCount: 0 } },
    { upsert: true }
  );
}

// ── Resident swaps ("עדכון דייר גרסא 2" beta) — one apartment at a time ──
// collection resident_swaps: { mac, phoneNumber, panelLabel, apartment,
//   leaving:[{name,sip,contactId}], entering:[{firstName,lastName}],
//   status(pending|approved|rejected), by, createdAt, approvedAt, applyReport }
async function saveResidentSwap(doc) {
  await connectDB();
  const now = new Date();
  const rec = {
    mac: doc.mac,
    phoneNumber: doc.phoneNumber || '',
    panelLabel: doc.panelLabel || '',
    apartment: String(doc.apartment || '').trim(),
    leaving: Array.isArray(doc.leaving) ? doc.leaving : [],
    entering: Array.isArray(doc.entering) ? doc.entering : [],
    leaveOnly: !!doc.leaveOnly,
    // 🔁 move within the building: `moving` change apartment (keep SIP + face); `leaving` = residents of the
    // target apartment deleted (only when deleteExisting).
    move: !!doc.move,
    toApartment: doc.move ? String(doc.toApartment || '').trim() : undefined,
    moving: doc.move && Array.isArray(doc.moving) ? doc.moving : undefined,
    deleteExisting: doc.move ? !!doc.deleteExisting : undefined,
    // ✏️ rename: renames [{contactId, sip, oldName, newName}] — only the contact's name changes on the panel.
    rename: !!doc.rename,
    renames: doc.rename && Array.isArray(doc.renames) ? doc.renames : undefined,
    status: 'pending',
    by: doc.by || '',
    createdAt: now,
    updatedAt: now,
  };
  const r = await db.collection('resident_swaps').insertOne(rec);
  rec._id = r.insertedId;
  return rec;
}
// Approved resident updates for one panel, oldest first (used to keep the face-registration allow-list current).
async function listApprovedSwapsForMac(mac) {
  await connectDB();
  return db.collection('resident_swaps').find({ mac, status: 'approved' }).sort({ approvedAt: 1, createdAt: 1 }).toArray();
}
async function listResidentSwaps(status) {
  await connectDB();
  const q = status ? { status } : {};
  return db.collection('resident_swaps').find(q).sort({ createdAt: -1 }).limit(500).toArray();
}
async function listResidentSwapsForMac(mac) {
  await connectDB();
  return db.collection('resident_swaps').find({ mac }).sort({ createdAt: 1 }).limit(1000).toArray();
}
async function getResidentSwap(id) {
  await connectDB();
  const { ObjectId } = require('mongodb');
  let _id; try { _id = new ObjectId(String(id)); } catch (e) { return null; }
  return db.collection('resident_swaps').findOne({ _id });
}
async function setResidentSwapStatus(id, status, by, applyReport, extra) {
  await connectDB();
  const { ObjectId } = require('mongodb');
  let _id; try { _id = new ObjectId(String(id)); } catch (e) { throw new Error('bad id'); }
  const set = { status, updatedAt: new Date() };
  if (by) set.by = by;
  if (status === 'approved') set.approvedAt = new Date();
  if (applyReport) set.applyReport = applyReport;
  if (extra && typeof extra === 'object') Object.assign(set, extra);
  await db.collection('resident_swaps').updateOne({ _id }, { $set: set });
  return db.collection('resident_swaps').findOne({ _id });
}
// Pending swaps for one panel+apartment (duplicate guard / auto-clean).
async function listPendingSwapsFor(mac, apartment) {
  await connectDB();
  return db.collection('resident_swaps').find({ mac, apartment: String(apartment || '').trim(), status: 'pending' }).toArray();
}
// Two swaps are the SAME request when panel, apartment, leaving SIPs and entering names all match.
function swapSignature(s) {
  const n = v => String(v || '').trim().replace(/\s+/g, ' ');
  const leaving = (s.leaving || []).map(l => n(l.sip) || n(l.name)).sort().join('|');
  const entering = (s.entering || []).map(e => n((e.firstName || '') + ' ' + (e.lastName || ''))).sort().join('|');
  const moving = s.move ? 'move>' + n(s.toApartment) + ':' + (s.moving || []).map(m => n(m.sip) || n(m.name)).sort().join('|') : '';
  const renames = s.rename ? 'rename:' + (s.renames || []).map(r => n(r.sip) + '>' + n(r.newName)).sort().join('|') : '';
  return [n(s.mac).toUpperCase(), n(s.apartment), leaving, entering, moving, renames].join('#');
}
async function listResidentSwapsByBuilding(buildingCode, status) {
  await connectDB();
  const q = { buildingCode: String(buildingCode || '').trim().toUpperCase() };
  if (status) q.status = status;
  return db.collection('resident_swaps').find(q).sort({ approvedAt: -1, createdAt: -1 }).limit(200).toArray();
}
async function listResidentSwapsByPhone(phoneNumber, status) {
  await connectDB();
  const q = { phoneNumber: String(phoneNumber || '').trim() };
  if (status) q.status = status;
  return db.collection('resident_swaps').find(q).sort({ approvedAt: -1, createdAt: -1 }).limit(100).toArray();
}

// ── Temporary resident block ("חסימה זמנית מרשימת הדיירים") ──
// collection resident_blocks: one doc per blocked contact.
//   { mac, phoneNumber, panelLabel, name, sip, apartment,
//     contact:{...full panel contact snapshot used to restore},
//     status('blocked'|'restored'), blockedBy, blockedAt, restoredAt, restoreReport }
async function saveResidentBlock(doc) {
  await connectDB();
  const now = new Date();
  const rec = {
    mac: doc.mac,
    phoneNumber: doc.phoneNumber || '',
    panelLabel: doc.panelLabel || '',
    name: String(doc.name || '').slice(0, 120),
    sip: String(doc.sip == null ? '' : doc.sip).trim(),
    apartment: String(doc.apartment == null ? '' : doc.apartment).trim(),
    contact: (doc.contact && typeof doc.contact === 'object') ? doc.contact : {},
    status: 'blocked',
    blockedBy: doc.blockedBy || '',
    blockedAt: now,
    updatedAt: now,
  };
  const r = await db.collection('resident_blocks').insertOne(rec);
  rec._id = r.insertedId;
  return rec;
}
async function listResidentBlocks(mac, status) {
  await connectDB();
  const q = { mac: String(mac || '').trim().toUpperCase() };
  if (status) q.status = status;
  return db.collection('resident_blocks').find(q).sort({ blockedAt: -1 }).limit(500).toArray();
}
async function getResidentBlock(id) {
  await connectDB();
  const { ObjectId } = require('mongodb');
  let _id; try { _id = new ObjectId(String(id)); } catch (e) { return null; }
  return db.collection('resident_blocks').findOne({ _id });
}
async function setResidentBlockStatus(id, status, extra) {
  await connectDB();
  const { ObjectId } = require('mongodb');
  let _id; try { _id = new ObjectId(String(id)); } catch (e) { throw new Error('bad id'); }
  const set = { status, updatedAt: new Date() };
  if (status === 'restored') set.restoredAt = new Date();
  if (extra && typeof extra === 'object') Object.assign(set, extra);
  await db.collection('resident_blocks').updateOne({ _id }, { $set: set });
  return db.collection('resident_blocks').findOne({ _id });
}
// ── Departed residents ("עזיבה בלבד") — same collection as blocks, status 'left'.
// The SIP stays reserved for DEPARTED_KEEP_DAYS so the resident can return with the same
// number; after that the record is deleted and the number is free again.
const DEPARTED_KEEP_DAYS = 183; // ~6 months
async function saveResidentDeparture(doc) {
  await connectDB();
  const now = new Date();
  const rec = {
    mac: doc.mac, phoneNumber: doc.phoneNumber || '', panelLabel: doc.panelLabel || '',
    name: String(doc.name || '').slice(0, 120),
    sip: String(doc.sip == null ? '' : doc.sip).trim(),
    apartment: String(doc.apartment == null ? '' : doc.apartment).trim(),
    contact: (doc.contact && typeof doc.contact === 'object') ? doc.contact : {},
    status: 'left', kind: 'departure', swapId: doc.swapId || '',
    blockedBy: doc.by || '', blockedAt: now, updatedAt: now,
    expiresAt: new Date(now.getTime() + DEPARTED_KEEP_DAYS * 86400000),
  };
  const r = await db.collection('resident_blocks').insertOne(rec);
  rec._id = r.insertedId;
  return rec;
}
// Delete departed records whose 6-month window has passed (frees their SIPs).
async function purgeExpiredDepartures() {
  await connectDB();
  const r = await db.collection('resident_blocks').deleteMany({ status: 'left', expiresAt: { $lt: new Date() } });
  return r.deletedCount || 0;
}
async function listDepartedResidents() {
  await connectDB();
  try { await purgeExpiredDepartures(); } catch (e) {}
  return db.collection('resident_blocks').find({ status: 'left' }).sort({ blockedAt: -1 }).limit(1000).toArray();
}

// SIP numbers currently held by blocked residents on this panel — so new contacts
// never reuse a blocked number while it's away (keeps its slot reserved).
// Also includes departed residents still inside their 6-month window.
async function listActiveBlockedSips(mac) {
  await connectDB();
  const rows = await db.collection('resident_blocks')
    .find({ mac: String(mac || '').trim().toUpperCase(), $or: [
      { status: 'blocked' },
      { status: 'left', expiresAt: { $gt: new Date() } },
    ] })
    .project({ sip: 1 }).toArray();
  return rows.map(r => String(r.sip == null ? '' : r.sip).trim()).filter(Boolean);
}

module.exports = {
  listResidentSwapsForMac,
  listApprovedSwapsForMac,
  connectDB,
  getPanelResidents,
  savePanelResidents,
  listPanelResidentSubmissions,
  saveResidentSwap,
  listResidentSwaps,
  listPendingSwapsFor,
  saveResidentDeparture,
  purgeExpiredDepartures,
  listDepartedResidents,
  DEPARTED_KEEP_DAYS,
  swapSignature,
  getResidentSwap,
  setResidentSwapStatus,
  listResidentSwapsByBuilding,
  listResidentSwapsByPhone,
  saveResidentBlock,
  listResidentBlocks,
  getResidentBlock,
  setResidentBlockStatus,
  listActiveBlockedSips,
  setPanelResidentsStatus,
  setResidentListCode,
  createResidentDraft, getResidentDraft, getResidentDraftByCode, listResidentDrafts, saveResidentDraft,
  renameResidentDraft, deleteResidentDraft, assignResidentDraft,
  createSalesUser, listSalesUsers, resetSalesPassword, deleteSalesUser, loginSalesUser, getSalesSession, logoutSales,
  setResidentSignupCode,
  getPanelResidentsBySignupCode,
  addResidentSignup,
  resolveResidentSignup,
  getPanelResidentsByCode,
  addResidentHistory,
  createInstaller,
  assignMacToInstaller,
  removeMacFromInstaller,
  snapshotMacs,
  getMacHistory,
  loginInstaller,
  setInstallerDefaultLang,
  setInstallerModule,
  setAllInstallerModules,
  getGlobalModules,
  setGlobalModule,
  setAllGlobalModules,
  listCommitteesByCreator,
  setCommitteeOwner,
  createCommitteeAccount,
  addPanelToCommitteeAccount,
  loginManager,
  getInstallers,
  getInstallerDetails,
  getLoginLogs,
  deleteInstaller,
  resetPassword,
  getFullDatabaseBackup,
  changeInstallerPhone,
  updateMacField,
  mergeInstallers,
  getAutoRebootSchedules,
  saveAutoRebootSchedules,
  updateInstallerPanelType,
  updateInstallerInfo,
  updateAccountType,
  getCatalogUrl,
  getAdminNotes,
  saveAdminNotes,
  getVoipbellNotes,
  saveVoipbellNotes,
  listBannedIps,
  banIp,
  unbanIp,
  getFullBackup,
  addBackupRecord,
  listBackupRecords,
  removeBackupRecordsOlderThan,
  setCatalogUrl,
  getTutorials,
  getInstallDocs,
  saveInstallDocs,
  addPortfolioImage,
  getPortfolio,
  deletePortfolioImage,
  saveTutorials,
  addManagerFile,
  getManagerFiles,
  deleteManagerFile,
  updateManagerFileTitle,
  addManagerImage,
  getManagerImages,
  updateManagerImageTitle,
  deleteManagerImage,
  subscribeToMailingList,
  getMailingList,
  removeFromMailingList,
  getAllInstallersWithMacs,
  setManagerNote,
  getManagerNote,
  getChatMessages,
  sendChatMessage,
  deleteChatMessage,
  markMessagesRead,
  getUnreadCount,
  getAllUnreadCounts,
  getUnreadResidentUpdateCount,
  getUnreadServiceRequestCount,
};

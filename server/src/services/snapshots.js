// Standalone helpers: recovery must not open or migrate the live database.
const sqlite = require('sqlite3');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { createReadStream } = require('node:fs');

async function digest(file) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest('hex');
}

// Compare persisted login records and proxy bindings without using credentials
// for a real session or starting any application code.
async function inventoryDigest(file) {
  return withDatabase(file, async query => {
    // The detached updater can also snapshot databases predating proxy routes.
    const tables = new Set((await query("SELECT name FROM sqlite_master WHERE type='table'")).map(t => t.name));
    const rows = [
      tables.has('users') ? await query('SELECT id,username,password_hash FROM users ORDER BY id') : [],
      tables.has('apps') ? await query('SELECT id,name,deploy_type FROM apps ORDER BY id') : [],
      tables.has('proxy_routes') ? await query('SELECT host,target_type,target_port,target_app_id FROM proxy_routes ORDER BY host') : []
    ];
    return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
  });
}

async function verifyImage(file, expected) {
  const info = await fs.lstat(file);
  if (!info.isFile() || !expected || info.size !== expected.bytes || await digest(file) !== expected.sha256) {
    throw Error('Snapshot content mismatch');
  }
  await verifyDatabase(file);
}

async function withDatabase(file, action, writable = false) {
  const db = await new Promise((resolve, reject) => {
    const handle = new sqlite.Database(file, writable ? sqlite.OPEN_READWRITE : sqlite.OPEN_READONLY,
      err => err ? reject(err) : resolve(handle));
  });
  db.configure('busyTimeout', 5000);
  const query = (sql, values = []) => new Promise((resolve, reject) =>
    db.all(sql, values, (err, rows) => err ? reject(err) : resolve(rows)));
  try { return await action(query); }
  finally { await new Promise((resolve, reject) => db.close(err => err ? reject(err) : resolve())); }
}

async function verifyDatabase(file) {
  await withDatabase(file, async query => {
    const rows = await query('PRAGMA quick_check');
    if (rows.length !== 1 || rows[0].quick_check !== 'ok') throw new Error('SQLite integrity check failed');
  });
}

// Prune only timestamped snapshots owned by this updater. Never count or
// remove operator files, links, staging directories or application archives.
const stamp = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z\.sqlite$/;
async function listSnapshots(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return entries.filter(item => item.isFile() && stamp.test(item.name)).map(item => item.name).sort().reverse();
}

async function prune(dir, keep, current) {
  if (!Number.isInteger(keep) || keep < 1 || !stamp.test(current)) throw new Error('Invalid retention policy');
  const files = await listSnapshots(dir);
  if (!files.includes(current)) throw new Error('New snapshot missing');
  await verifyDatabase(path.join(dir, current));
  // Always keep the new file even after a backwards clock change.
  for (const name of files.filter(file => file !== current).slice(keep - 1)) {
    await fs.unlink(path.join(dir, name));
  }
}

async function mirrorTarget(file, destination, options = {}) {
  // Refuse to silently create a local directory for an unmounted volume.
  const dir = await fs.realpath(destination);
  const { isPathSafe, getAppsDir } = require('../utils/path-helper');
  const apps = await fs.realpath(getAppsDir()).catch(error => {
    if (error.code === 'ENOENT') return path.resolve(getAppsDir());
    throw error;
  });
  if (isPathSafe(dir, apps) || dir === await fs.realpath(path.dirname(file))) {
    throw new Error('Use a private mirror outside application and local snapshot storage');
  }
  const volume = await fs.stat(dir);
  const sameDevice = volume.dev === (await fs.stat(path.dirname(file))).dev;
  if (options.requireSeparateVolume && sameDevice) throw new Error('Expected a separate snapshot volume');
  if (options.snapshotMirrorId) {
    const marker = path.join(dir, '.microverse-volume');
    const info = await fs.lstat(marker);
    if (!info.isFile() || info.size > 256 || (await fs.readFile(marker, 'utf8')).trim() !== options.snapshotMirrorId) {
      throw new Error('Snapshot volume identity mismatch');
    }
  }
  return { dir, sameDevice, device: volume.dev };
}

async function mirror(file, destination, options, expected) {
  const { dir, device, sameDevice } = await mirrorTarget(file, destination, options);
  const temp = path.join(dir, '.' + randomUUID() + '.part');
  try {
    await fs.copyFile(file, temp, fs.constants.COPYFILE_EXCL);
    await fs.chmod(temp, 0o600);
    if (expected) await verifyImage(temp, expected);
    else await verifyDatabase(temp);
    const checked = await mirrorTarget(file, destination, options);
    if (checked.dir !== dir || checked.device !== device) throw new Error('Snapshot volume changed');
    await fs.rename(temp, path.join(dir, path.basename(file)));
    return { sameDevice };
  } finally {
    await fs.rm(temp, { force: true });
  }
}

module.exports = { digest, inventoryDigest, verifyImage, withDatabase, verifyDatabase, listSnapshots, prune, mirror, mirrorTarget };

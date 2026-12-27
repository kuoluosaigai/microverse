const fs = require('node:fs');
const path = require('node:path');
const integrity = require('./archive-integrity');
const { Transform } = require('node:stream');
const { createHash, randomUUID } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { deployment } = require('../config');
const { queries } = require('../db');
const BackupManager = require('./backup-manager');
const { storageDir } = require('./app-storage');

async function snapshot(target, now = Date.now()) {
  const id = typeof target === 'object' ? target.id : target;
  if (!deployment.backupDir) return;
  let result;
  try {
    result = await saveArchive(id, now);
  } catch (error) {
    const reason = error.code === 'BACKUP_CAPACITY' ? 'capacity' : 'failed';
    await queries.recordBackup(id, now, reason);
    throw error;
  }
  if (result) await queries.recordBackup(id, now, result.outcome, result.bytes, result.revision);
}

async function saveArchive(id, now) {
  // Never use metadata from the queue. Read directory, commit and generation
  // in one SQLite statement, and reject even a round trip to the same slot.
  const app = await queries.getBackupGuard(id);
  if (!app) return;
  const { backupDir, backupHours, backupKeep, restoreLimit, extractLimit } = deployment;
  const dir = await storageDir(backupDir, app);
  const names = (await fs.promises.readdir(dir))
    .filter(name => /^microverse-\d{13}\.zip$/.test(name)).sort().reverse();
  const { verified, damaged } = await integrity.inspect(id, dir, now);
  if (app.busy || app.pending_restart) return { outcome: damaged ? 'integrity' : 'deferred' };
  if (verified && now - verified < backupHours * 3600000) return;

  const temp = path.join(dir, randomUUID() + '.part');
  try {
    const { stream, stats } = await BackupManager.createBackup(app, { includeEnv: false, savedAt: now });
    const output = fs.createWriteStream(temp, { flags: 'wx', mode: 0o600 });
    const hash = createHash('sha256');
    await pipeline(stream, new Transform({
      transform(chunk, _, done) { hash.update(chunk); done(null, chunk); }
    }), output);
    if (output.bytesWritten >= restoreLimit || stats.extracted > extractLimit) {
      const error = new Error('Archive exceeds restore capacity');
      error.code = 'BACKUP_CAPACITY';
      throw error;
    }
    const after = await queries.getBackupGuard(app.id);
    if (!after || after.busy || after.pending_restart || after.generation !== app.generation ||
        after.path !== app.path || after.revision !== app.revision) return { outcome: 'deferred' };
    // Rotate only after a complete new archive has been published.
    const published = path.join(dir, 'microverse-' + now + '.zip');
    await fs.promises.rename(temp, published);
    await integrity.remember(app, now, published, hash.digest('hex'), !!damaged);
    if (app.revision) await queries.saveArchiveRevision(id, now, app.revision);
    const result = { outcome: 'success', bytes: output.bytesWritten, revision: app.revision };
    const rotate = names.filter(n => n !== damaged && n !== path.basename(published)).slice(backupKeep - 1);
    if (damaged && damaged !== path.basename(published)) rotate.push(damaged);
    for (const name of rotate) {
      try { await fs.promises.unlink(path.join(dir, name)); }
      catch (error) {
        if (error.code !== 'ENOENT') result.outcome = 'rotation';
      }
    }
    const retained = (await fs.promises.readdir(dir)).filter(name => /^microverse-\d{13}\.zip$/.test(name))
      .map(name => Number(name.slice('microverse-'.length, -4)));
    await queries.reconcileArchives(id, retained);
    await integrity.retain(id, retained);
    return result;
  } finally {
    await fs.promises.rm(temp, { force: true });
  }
}

let timer;
let busy = false;
async function run() {
  if (busy) return;
  busy = true;
  try {
    for (const { id } of await queries.listBackupIds()) {
      if (!timer) break;
      try { await snapshot(id); }
      catch (error) { console.warn('Scheduled backup failed for app ' + id, error.message); }
    }
  } catch (error) {
    console.warn('Could not list applications for backup', error.message);
  } finally {
    busy = false;
  }
}

function start() {
  if (!deployment.backupDir || timer) return;
  timer = setInterval(run, 15 * 60 * 1000);
  timer.unref();
  run();
}

function stop() {
  clearInterval(timer);
  timer = null;
}

module.exports = { start, stop, snapshot };

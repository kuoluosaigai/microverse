const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { deployment } = require('../config');
const AppManager = require('./app-manager');
const BackupManager = require('./backup-manager');
const { storageDir } = require('./app-storage');

async function snapshot(app, now = Date.now()) {
  const { backupDir, backupHours, backupKeep, restoreLimit, extractLimit } = deployment;
  if (!backupDir || app.deploy?.live || app.git?.last_status === 'updating') return;
  const dir = await storageDir(backupDir, app);
  const names = (await fs.promises.readdir(dir))
    .filter(name => /^microverse-\d{13}\.zip$/.test(name)).sort().reverse();
  if (names.length && now - Number(names[0].slice('microverse-'.length, -4)) < backupHours * 3600000) return;

  const temp = path.join(dir, randomUUID() + '.part');
  try {
    const { stream, stats } = await BackupManager.createBackup(app, { includeEnv: false });
    const output = fs.createWriteStream(temp, { flags: 'wx', mode: 0o600 });
    await pipeline(stream, output);
    if (output.bytesWritten >= restoreLimit || stats.extracted > extractLimit) {
      throw new Error('Archive exceeds restore capacity');
    }
    // Rotate only after a complete new archive has been published.
    await fs.promises.rename(temp, path.join(dir, 'microverse-' + now + '.zip'));
    for (const name of names.slice(backupKeep - 1)) await fs.promises.unlink(path.join(dir, name));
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
    for (const app of await AppManager.getAllApps()) {
      if (!timer) break;
      try { await snapshot(app); }
      catch (error) { console.warn('Scheduled backup failed for ' + app.name, error.message); }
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

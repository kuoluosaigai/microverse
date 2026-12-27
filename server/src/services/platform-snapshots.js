// Kept independent of src/db: the detached updater must never migrate the
// platform's live database when it loads backup helpers.
const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { deployment, database } = require('../config');
const { publish, read } = require('../utils/atomic-json');
const { digest, inventoryDigest: inventory, verifyImage, withDatabase, verifyDatabase, listSnapshots, prune, mirror, mirrorTarget } = require('./snapshots');

const statusFile = dir => path.join(path.dirname(dir), 'snapshot-status.json');
const copyDatabase = (source, dest) => withDatabase(source, query => query('VACUUM INTO ?', [dest]));
const filename = time => new Date(time).toISOString().replace(/[:.]/g, '-') + '.sqlite';
const month = time => new Date(time).toISOString().slice(0, 7);

// One publisher across scheduled snapshots and the detached updater.
// Exclusive creation prevents a concurrent rotation touching a pending copy.
async function lock(dir) {
  const file = path.join(dir, '.publishing');
  for (let count = 0; count < 80; count++) {
    try {
      await fs.writeFile(file, String(process.pid), { flag: 'wx', mode: 0o600 });
      return async () => fs.rm(file, { force: true });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const pid = Number(await fs.readFile(file, 'utf8').catch(() => ''));
      if (pid > 0) {
        try { process.kill(pid, 0); }
        catch (err) { if (err.code === 'ESRCH') await fs.rm(file, { force: true }); }
      }
      await sleep(250);
    }
  }
  throw new Error('Snapshot publication in progress');
}

async function replicate(dir, name, status, now, options) {
  if (options.snapshotMirror) {
    const result = await mirror(path.join(dir, name), options.snapshotMirror, options, status.image);
    status.sameDevice = result.sameDevice;
    status.mirroredAt = now;
    status.mirrorCheckedAt = now;
    status.mirrorBytes = status.image.bytes;
    status.mirrorFile = name;
    status.mirrorError = false;
  }
  status.outcome = 'success';
  try { await prune(dir, options.snapshotKeep, name); }
  catch { status.outcome = 'rotation'; }
}

async function create(dir, source, { now = Date.now(), copy = copyDatabase, options = deployment } = {}) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const release = await lock(dir);
  let staging;
  try {
    const status = (await read(statusFile(dir))) || {};
    status.attemptedAt = now;
    status.outcome = 'failed';
    try {
      const name = filename(now);
      const file = path.join(dir, name);
      staging = await fs.mkdtemp(path.join(dir, '.snapshot-'));
      const temp = path.join(staging, 'platform.sqlite');
      await copy(source, temp);
      await fs.chmod(temp, 0o600);
      if (!(await fs.stat(temp)).size) throw new Error('Empty snapshot');
      await verifyDatabase(temp);
      // Save an independent reference before publishing either copy. A
      // same-sized older SQLite file can pass quick_check and restore cleanly.
      const image = { name, savedAt: now, bytes: (await fs.stat(temp)).size,
        sha256: await digest(temp), inventory: await inventory(temp) };
      await fs.rename(temp, file);
      status.savedAt = now;
      status.image = image;
      await replicate(dir, name, status, now, options);
      return { file, rotationFailed: status.outcome === 'rotation' };
    } finally { await publish(statusFile(dir), status); }
  } finally {
    try { if (staging) await fs.rm(staging, { recursive: true, force: true }); }
    finally { await release(); }
  }
}

// Run the same restore as the operator CLI. A supplied migration bundle
// also verifies the app and runtime files against its manifest.
async function rehearse(dir, source, databaseOnly = true, expected) {
  const scratch = await fs.mkdtemp(path.join(dir, '.restore-'));
  const target = path.join(scratch, 'instance');
  try {
    const count = await require('../../../scripts/recovery').restore(source, target, databaseOnly);
    const before = databaseOnly ? source : path.join(source, 'platform.sqlite');
    const restored = path.join(target, 'platform.sqlite');
    if (expected && await digest(source) !== expected.sha256) throw Error('Snapshot changed during recovery');
    const reference = expected ? expected.inventory : await inventory(before);
    if (reference !== await inventory(restored)) throw new Error('Restored metadata mismatch');
    await withDatabase(restored, async query => {
      const rows = await query("SELECT count(*) AS n FROM apps WHERE status='stopped' AND port IS NULL");
      if (rows[0].n !== count || (await query('SELECT 1 FROM app_git_source WHERE auto_update=1')).length) {
        throw new Error('Restored application state mismatch');
      }
    });
  } finally { await fs.rm(scratch, { recursive: true, force: true }); }
}

// Check the actual image each tick, even after this month's drill passed.
// A missing or damaged replica can be repaired without rotating the source.
async function inspectMirror(dir, status, options, deep = false) {
  const name = filename(status.savedAt);
  const source = path.join(dir, name);
  const target = await mirrorTarget(source, options.snapshotMirror, options);
  const file = path.join(target.dir, name);
  const image = await fs.lstat(file);
  if (!image.isFile() || name !== status.mirrorFile || image.size !== status.mirrorBytes) {
    throw new Error('Missing or changed snapshot image');
  }
  if (!status.image || status.image.name !== name || status.image.savedAt !== status.savedAt) {
    throw Error('Missing snapshot reference');
  }
  if (deep) await verifyImage(file, status.image);
  return target;
}

async function checkReplica(dir, status, options, now, drill) {
  const latest = filename(status.savedAt);
  const deep = drill || status.mirrorError || !status.mirrorCheckedAt || now - status.mirrorCheckedAt >= 6 * 3600000;
  try {
    await inspectMirror(dir, status, options, deep);
    if (deep) status.mirrorCheckedAt = now;
    if (!deep && !status.mirrorError) return;
    status.mirrorError = false;
  } catch {
    status.mirrorError = true;
    status.mirrorFaultAt = now;
    try {
      // A later repair must not overwrite a good copy with damaged local data.
      const local = path.join(dir, latest);
      if (status.image?.name !== latest || status.image.savedAt !== status.savedAt) throw Error('Wrong snapshot reference');
      await verifyImage(local, status.image);
      await replicate(dir, latest, status, now, options);
      status.repairedAt = now;
      status.repairCount = (status.repairCount || 0) + 1;
    } finally { await publish(statusFile(dir), status); }
    return;
  }
  await publish(statusFile(dir), status);
}

async function run(dir, source = database.path, now = Date.now(), options = deployment) {
  const previous = await read(statusFile(dir));
  if (!previous?.savedAt || !previous.image || now - previous.savedAt >= options.snapshotHours * 3600000 ||
      !(await listSnapshots(dir)).includes(filename(previous.savedAt))) {
    await create(dir, source, { now, options });
  }
  const release = await lock(dir);
  try {
    const status = await read(statusFile(dir));
    const latest = filename(status.savedAt);
    const drill = !status.verifiedAt || month(status.verifiedAt) !== month(now) ||
      (options.recoveryBundle && (!status.bundleAt || month(status.bundleAt) !== month(now)));
    if (options.snapshotMirror) await checkReplica(dir, status, options, now, drill);
    if (!drill) return;
    const local = path.join(dir, latest);
    try {
      const image = options.snapshotMirror ?
        path.join((await mirrorTarget(local, options.snapshotMirror, options)).dir, latest) : local;
      if (!options.snapshotMirror) await verifyImage(image, status.image);
      await rehearse(dir, image, true, status.image);
      if (options.recoveryBundle) {
        const bundle = await fs.realpath(options.recoveryBundle);
        if (options.recoveryKey) {
          await require('../../../scripts/recovery-archive').unseal(bundle, options.recoveryKey, dir,
            source => rehearse(dir, source, false));
        } else await rehearse(dir, bundle, false);
        status.bundleAt = now;
      }
      status.verifiedAt = now;
      status.verifiedSavedAt = status.savedAt;
      status.restoreFailed = false;
      status.restoreCount = (status.restoreCount || 0) + 1;
    } catch (error) {
      status.restoreFailed = true;
      status.restoreFailures = (status.restoreFailures || 0) + 1;
      throw error;
    } finally { await publish(statusFile(dir), status); }
  } finally { await release(); }
}

let timer, running;
function start() {
  if (timer) return;
  const tick = async () => {
    const update = require('./update-manager');
    if (running || update.isUpdateRunning()) return;
    running = true;
    try { await run(update.getPaths().backupsDir); }
    catch (error) { console.warn('[snapshots] Scheduled backup or recovery failed:', error.message); }
    finally { running = false; }
  };
  timer = setInterval(tick, 15 * 60000);
  timer.unref();
  tick();
}
function stop() { clearInterval(timer); timer = null; }

module.exports = { create, run, start, stop, rehearse, copyDatabase, statusFile, inspectMirror };

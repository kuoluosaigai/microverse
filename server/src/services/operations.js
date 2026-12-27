const fs = require('node:fs/promises');
const path = require('node:path');
const { dbAll } = require('../db');
const { database, deployment } = require('../config');
const { getAppsDir } = require('../utils/path-helper');
const Update = require('./update-manager');
const { listSnapshots, mirrorTarget } = require('./snapshots');
const { read } = require('../utils/atomic-json');
const { statusFile, inspectMirror } = require('./platform-snapshots');
const notifications = require('./notifications');
const policy = require('./update-policy');

function locations() {
  return {
    database: path.dirname(database.path), apps: getAppsDir(), snapshots: Update.getPaths().backupsDir,
    archives: deployment.backupDir, runtime: deployment.runtimeDir, mirror: deployment.snapshotMirror
  };
}

// New installations may not have created the apps/backup directories yet.
// The mirror, when configured, must exist independently of this process.
async function inspectDisks(paths = locations(), thresholdMb = deployment.diskWarnMb) {
  const devices = new Map();
  const disks = [];
  for (const [volume, dir] of Object.entries(paths)) {
    if (!dir) continue;
    let target = path.resolve(dir);
    try {
      for (;;) {
        try {
          const stat = await fs.stat(target);
          if (!stat.isDirectory()) throw new Error('Expected directory');
          if (devices.has(stat.dev)) {
            devices.get(stat.dev).locations.push(volume);
            break;
          }
          const info = await fs.statfs(target);
          const freeMb = Math.floor(info.bavail * info.bsize / 1024 ** 2);
          const disk = { volume, locations: [volume], freeMb, thresholdMb, status: freeMb < thresholdMb ? 'disk_low' : 'ok' };
          disks.push(disk);
          devices.set(stat.dev, disk);
          break;
        } catch (error) {
          if (volume === 'mirror' || error.code !== 'ENOENT' || path.dirname(target) === target) throw error;
          target = path.dirname(target);
        }
      }
    } catch {
      disks.push({ volume, freeMb: null, thresholdMb, status: 'disk_unavailable' });
    }
  }
  return disks;
}

// Keep reads side-effect free. Only the cluster leader sends transitions.
function monitor() {
  const previous = new Map();
  return async function check(disks, notify = policy.notifyDisk) {
    const persistent = notify === policy.notifyDisk && require('../config').automation.notifyUrl;
    if (persistent) {
      const saved = await notifications.diskState().catch(() => null);
      if (saved) {
        previous.clear();
        for (const { volume, observed } of saved) previous.set(volume, observed);
      }
    }
    const recover = async (volume, freeMb, thresholdMb) => {
      if (persistent && await notifications.cancelUnsent(volume)) return 'superseded';
      return notify('disk_recovered', volume, freeMb, thresholdMb);
    };
    for (const { volume, locations = [], status, freeMb, thresholdMb } of disks) {
      // A previously unavailable path can rejoin a device already counted.
      for (const alias of locations) {
        if (alias !== volume && previous.get(alias) && status === 'ok') {
          await recover(alias, freeMb, thresholdMb);
          previous.delete(alias);
        }
      }
      const old = previous.get(volume) || 'ok';
      if (old === status) continue;
      const delivery = status === 'ok' ? await recover(volume, freeMb, thresholdMb)
        : await notify(status, volume, freeMb, thresholdMb);
      if (delivery === 'failed') continue;
      if (status === 'ok') previous.delete(volume);
      else previous.set(volume, status);
    }
  };
}

let timer;
const check = monitor();
let checking;
function refreshDisks() {
  checking ??= inspectDisks().then(disks => check(disks)).finally(() => { checking = null; });
  return checking;
}
function start() {
  if (timer) return;
  const tick = () => refreshDisks()
    .catch(() => console.warn('[storage] Disk check failed'));
  timer = setInterval(tick, 300000);
  timer.unref();
  tick();
}

function stop() {
  clearInterval(timer);
  timer = null;
}

const problems = new Set(['ci_failed', 'ci_unavailable', 'unsupported', 'unreachable', 'blocked', 'paused', 'quarantined']);
async function report(now = Date.now()) {
  const items = [];
  const disks = await inspectDisks();
  for (const disk of disks) {
    if (disk.status !== 'ok') items.push({ code: disk.status, volume: disk.volume, action: 'storage' });
  }
  const dir = Update.getPaths().backupsDir;
  const [snapshots, last, deliveries, releases] = await Promise.all([
    listSnapshots(dir).catch(() => null), read(statusFile(dir)).catch(() => null),
    notifications.history().catch(() => null), require('./release-progress').summary()
  ]);
  for (const row of releases) {
    if (row.cleanupAttempts) items.push({ appId: row.id, name: row.name, code: 'cleanup_pending', action: 'history' });
  }
  if (!deliveries || deliveries.some(row => row.state === 'failed')) {
    items.push({ code: 'delivery_error', action: 'storage' });
  }
  if (last?.localError || last?.outcome === 'failed' || last?.outcome === 'rotation' || last?.restoreFailed ||
      (last?.savedAt && (!snapshots?.length || now - last.savedAt > deployment.snapshotHours * 3600000 + 1800000))) {
    items.push({ code: 'snapshot_failed', action: 'storage' });
  }
  if (deployment.snapshotMirror) {
    try {
      const volume = last?.savedAt ? await inspectMirror(dir, last, deployment)
        : await mirrorTarget(path.join(dir, 'snapshot'), deployment.snapshotMirror, deployment);
      if (last?.mirrorError) items.push({ code: 'mirror_error', action: 'storage' });
      if (volume.sameDevice) items.push({ code: 'mirror_local', action: 'storage' });
    } catch { items.push({ code: 'mirror_error', action: 'storage' }); }
  }
  if (!snapshots) items.push({ code: 'snapshot_error', action: 'storage' });
  const platform = Update.automationInfo();
  if (platform.enabled && problems.has(platform.outcome)) {
    items.push({ code: platform.outcome, action: 'update' });
  }
  // Select only classifications and timestamps. Do not return logs, paths,
  // Git URLs, webhook secrets or raw error messages in the dashboard feed.
  const rows = await dbAll(`SELECT a.id, a.name, a.status, unixepoch(a.created_at)*1000 AS created,
    g.last_status, g.pending_restart, u.outcome, j.status AS job, b.saved_at, b.outcome AS backup, z.damaged,
    p.ts, p.misses, h.checked_at, h.ok
    FROM apps a LEFT JOIN app_git_source g ON a.id=g.app_id
    LEFT JOIN app_update_status u ON a.id=u.app_id
    LEFT JOIN app_deploy_job j ON a.id=j.app_id
    LEFT JOIN scheduled_backup_status b ON a.id=b.app_id
    LEFT JOIN archive_checks z ON z.app_id=b.app_id AND z.saved_at=b.saved_at
    LEFT JOIN process_observation p ON a.id=p.app_id
    LEFT JOIN http_observation h ON a.id=h.app_id ORDER BY a.name`);
  const cutoff = now - deployment.metricsIntervalMs * 3;
  for (const row of rows) {
    const add = (code, action) => items.push({ appId: row.id, name: row.name, code, action });
    if (row.status === 'running' && row.job !== 'running') {
      if (row.ts >= cutoff && row.misses >= 2) add('missing', 'history');
      else if (row.checked_at >= cutoff && row.ok === 0) add('unhealthy', 'health');
    }
    if (problems.has(row.outcome)) add(row.outcome, 'git');
    else if (row.pending_restart && row.last_status !== 'updating') add('restart', 'git');
    else if (row.last_status === 'failed' || row.job === 'failed') add('deploy_failed', 'history');
    if (deployment.backupDir) {
      if (row.damaged || row.backup === 'integrity') add('backup_integrity', 'backup');
      else if (['failed', 'capacity', 'rotation'].includes(row.backup)) add('backup_' + row.backup, 'backup');
      else if (now - (row.saved_at ?? row.created) > deployment.backupHours * 3600000 + 1800000) {
        add('backup_overdue', 'backup');
      }
    }
  }
  return { items, disks, releases, deliveries: deliveries || [], snapshots: {
    count: snapshots?.length ?? null, keep: deployment.snapshotKeep, hours: deployment.snapshotHours,
    localCheckedAt: last?.localCheckedAt, localRepairedAt: last?.localRepairedAt,
    localRepairs: last?.localRepairs || 0,
    savedAt: last?.savedAt, mirroredAt: deployment.snapshotMirror ? last?.mirroredAt : undefined,
    mirrorCheckedAt: deployment.snapshotMirror ? last?.mirrorCheckedAt : undefined,
    repairedAt: deployment.snapshotMirror ? last?.repairedAt : undefined, repairs: last?.repairCount || 0,
    restores: last?.restoreCount || 0, restoreFailures: last?.restoreFailures || 0,
    verifiedAt: last?.verifiedAt, verifiedSavedAt: last?.verifiedSavedAt, bundleAt: deployment.recoveryBundle ? last?.bundleAt : undefined,
    mirror: !!deployment.snapshotMirror
  }, checkedAt: now };
}

module.exports = { report, inspectDisks, monitor, start, stop, refreshDisks };

const { dbRun, dbAll } = require('../db');
const config = require('../config');
const gateway = require('./gateway-state');

const reset = id => dbRun('DELETE FROM release_progress WHERE app_id=?', [id]);
const begin = (app, source, target) => dbRun(
  `INSERT OR REPLACE INTO release_progress(app_id,base_dir,base_sha,target_dir,phase,started,release_id,job_token)
    VALUES(?,?,?,?,'building',?,?,(SELECT job_token FROM app_deploy_job WHERE app_id=? AND status='running'))`,
  [app.id, app.path, source.deployed_commit, target, Date.now(), source.release_id || null, app.id]);
const phase = (id, name, { sha = null, deadline = null, final = false } = {}) => dbRun(
  `UPDATE release_progress SET phase=?,target_sha=COALESCE(?,target_sha),deadline=?,finished=?
    WHERE app_id=?`, [name, sha, deadline, final ? Date.now() : null, id]);
const current = async id => (await dbAll('SELECT * FROM release_progress WHERE app_id=?', [id]))[0];
async function peaks(samples) {
  if (!samples.length) return;
  await dbRun(`WITH sample AS (
    SELECT a.id AS app_id, json_extract(s.value,'$.cpu') AS cpu, json_extract(s.value,'$.memory') AS memory
    FROM json_each(?) s JOIN apps a ON a.name=json_extract(s.value,'$.name'))
    UPDATE release_progress AS p SET peak_cpu=MAX(COALESCE(peak_cpu,0),sample.cpu),
      peak_memory=MAX(COALESCE(peak_memory,0),sample.memory)
    FROM sample WHERE p.app_id=sample.app_id AND p.finished IS NULL`,
  [JSON.stringify(samples.map(({ name, cpu, memory }) => ({ name, cpu, memory })))]);
}

// Temporary traffic is visible through apps.path. The Git claim and last
// confirmed SHA stay untouched until the observation window actually passes.
async function preview(app, dir, sha) {
  await gateway.switchRoute(config.database.path, app.id, async () => {
    const result = await dbRun(`UPDATE app_git_source SET promote_path=?,pending_restart=?
      WHERE app_id=? AND last_status='updating' AND EXISTS (
        SELECT 1 FROM apps WHERE id=? AND path=? AND status='running' AND blue_green=1)`,
    [dir, sha, app.id, app.id, app.path]);
    if (!result.changes) throw new Error('Active release changed before cutover');
  });
}

async function summary() {
  const rows = await dbAll(`SELECT a.id, a.name, a.path, a.status, g.deployed_commit AS confirmed, g.staged_commit AS staged,
    r.release_id AS releaseId, r.base_sha AS previous, r.target_sha AS candidate, r.phase, r.started, r.deadline, r.finished,
    CASE WHEN IFNULL(z.damaged,0)=0 THEN b.revision END AS archiveRevision,
    z.checked_at AS archiveCheckedAt, b.saved_at AS archiveAt, r.peak_cpu AS peakCpu, r.peak_memory AS peakMemory, s.port, r.trace, c.attempts AS cleanupAttempts, c.retry_at AS retryAt
    FROM apps a JOIN app_git_source g ON g.app_id=a.id
    LEFT JOIN scheduled_backup_status b ON b.app_id=a.id
    LEFT JOIN archive_checks z ON z.app_id=b.app_id AND z.saved_at=b.saved_at
    LEFT JOIN release_progress r ON r.app_id=a.id
    LEFT JOIN release_cleanup c ON c.app_id=a.id
    LEFT JOIN release_slots s ON s.app_id=a.id AND s.path=a.path WHERE a.blue_green=1 ORDER BY a.name`);
  return Promise.all(rows.map(async ({ port, path, ...row }) => {
    if (row.trace) row.trace = JSON.parse(row.trace);
    row.color = require('node:path').basename(path) === '.mv-' + row.id + '-' + row.name + '-green'
      ? 'green' : 'blue';
    if (row.status !== 'running' || !port) return row;
    const files = gateway.files(config.database.path, row.id);
    const [stats, marker] = await Promise.all([files.stats, files.control].map(file => gateway.read(file).catch(() => null)));
    if (stats && marker && stats.epoch === marker.epoch && Date.now() - stats.ts < 5000) {
      row.connections = stats.counts[port] || 0;
      row.remaining = Object.entries(stats.counts).reduce((n, [key, count]) => Number(key) === port ? n : n + count, 0);
      const { lookups, cached, failures, busy, maxLookupMs, maxConnectMs } = stats;
      row.gateway = { lookups, cached, failures, busy, maxLookupMs, maxConnectMs };
    }
    return row;
  }));
}

module.exports = { reset, begin, phase, current, peaks, preview, summary };

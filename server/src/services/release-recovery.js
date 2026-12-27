// A terminal Git result can precede the end of the PM2 job. Only reclaim
// that job. Never claim Git again or overwrite its attempted revision.
const { dbRun, dbAll, queries } = require('../db');
const progress = require('./release-progress');
const cleanup = require('./release-cleanup');
const { healthy } = require('./release-observer');
const { notifyFailure } = require('./update-policy');

async function recoverSettled(id, pid) {
  const [release] = await dbAll(`SELECT r.*,a.name,a.path,a.port,a.health_path,a.health_codes,g.last_status,g.deployed_commit,g.pending_restart,
      g.automatic,g.last_error,h.status AS outcome,h.message
    FROM release_progress r JOIN app_deploy_job j ON j.app_id=r.app_id
    JOIN apps a ON a.id=r.app_id JOIN app_git_source g ON g.app_id=r.app_id
    LEFT JOIN deployment_history h ON h.release_id=r.release_id AND h.app_id=r.app_id
    WHERE r.app_id=? AND j.kind='pull' AND j.status='failed' AND j.pid=?
      AND a.blue_green=1 AND a.status='running'
      AND ((r.job_token=j.job_token AND r.release_id=g.release_id)
        OR (r.job_token IS NULL AND j.job_token IS NULL AND r.started>=unixepoch(j.started_at)*1000))`, [id, pid]);
  if (!release) return false;
  const { phase, target_sha: sha, release_id: releaseId } = release;
  const committed = ['observing', 'draining', 'healthy', 'current'].includes(phase) &&
    sha && release.deployed_commit === sha && !release.pending_restart &&
    (release.path === release.target_dir || phase === 'current') &&
    ['success', 'update_available'].includes(release.last_status);
  const failed = release.outcome === 'failed' ||
    (!releaseId && release.last_status === 'failed' && ['reverted', 'blocked', 'failed'].includes(phase));
  if (!committed && !failed) return false;
  const resumed = await dbRun(`UPDATE app_deploy_job SET status='running',pid=?,finished_at=NULL,message=NULL,recovery_pid=NULL
    WHERE app_id=? AND kind='pull' AND pid=? AND status='failed' AND job_token IS ? AND (recovery_pid IS NULL OR recovery_pid=?)
    AND EXISTS(SELECT 1 FROM release_progress WHERE app_id=? AND started=? AND release_id IS ?)`,
  [process.pid, id, pid, release.job_token, process.pid, id, release.started, releaseId]);
  if (!resumed.changes) return true;

  const app = { ...release, id };
  let ok = false;
  const message = failed ? release.message || release.last_error : 'Confirmed release needs inspection';
  try {
    if (failed) {
      // A crash between the route transaction and the next phase write
      // can leave "observing" even though the rollback is already durable.
      const observed = ['observing', 'reverted', 'blocked'].includes(phase);
      const outcome = !observed ? 'failed' : app.path === release.base_dir ? 'reverted' : 'blocked';
      await progress.phase(id, outcome, { final: true });
      await queries.setGitAutoUpdate(id, false);
      await queries.recordUpdateCheck(id, 'paused');
      if (outcome === 'reverted') await cleanup.resume(app, release.target_dir);
      if (observed || release.automatic) {
        await notifyFailure({ app: app.name, sha: sha || undefined, status: 'failed',
          step: observed ? 'observation' : 'git', deliveryId: releaseId || undefined });
      }
      return true;
    }
    const slot = (await queries.releaseSlots(id)).find(s => s.path === app.path);
    if (!await healthy(app, slot?.port) || !await healthy(app, app.port)) return true;
    if (phase !== 'current') {
      await cleanup.resume(app, release.base_dir);
      await progress.phase(id, 'healthy', { final: true });
    }
    const binding = await queries.getAppGitSource(id);
    const pending = !!(binding?.auto_update && binding.remote_commit && binding.remote_commit !== sha);
    await queries.recordUpdateCheck(id, pending ? 'queued' : 'current', pending);
    ok = true;
    return true;
  } finally {
    await queries.finishDeployJob(id, { pid: process.pid, status: ok ? 'succeeded' : 'failed',
      step: ok ? 'done' : undefined, message: ok ? null : message });
    if (!ok && !failed) {
      await queries.setGitAutoUpdate(id, false);
      await queries.recordUpdateCheck(id, 'paused');
      await progress.phase(id, 'interrupted', { final: true });
      await notifyFailure({ app: app.name, sha, status: 'failed', step: 'recovery', deliveryId: releaseId || undefined });
    }
  }
}

module.exports = { recoverSettled };

const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const config = require('../config');
const { queries, dbRun } = require('../db');
const cleanup = require('./release-cleanup');
const { getAppDir, getAppsDir, getProjectRoot } = require('../utils/path-helper');
const Git = require('./git-lifecycle');
const gateway = require('./gateway-state');
const progress = require('./release-progress');
const { observe, healthy } = require('./release-observer');
const { notifyFailure } = require('./update-policy');
const PM = require('./process-manager');
const Npm = require('./npm-lifecycle');
const Nginx = require('./nginx-lifecycle');
const { storageDir } = require('./app-storage');
const { DEPLOY_STEP } = require('../utils/deploy-steps');

// User app names cannot contain dots. The original directory remains blue.
// An inactive checkout can be reused only by this app ID.
function directories(app) {
  const blue = path.resolve(getAppDir(app.name));
  const green = path.resolve(getAppsDir(), '.mv-' + app.id + '-' + app.name + '-green');
  if (![blue, green].includes(path.resolve(app.path))) throw new Error('Unknown release directory');
  return { blue, green };
}

function workerName(app, dir = app.path) {
  return app.name + (path.resolve(dir) === directories(app).blue ? '.blue' : '.green');
}

async function allocate(app, dir) {
  const { portRangeMin, portRangeMax } = config.deployment;
  const existing = (await queries.releaseSlots(app.id)).find(row => row.path === dir);
  if (existing) return existing.port;
  const exclude = new Set((await queries.getAllClaimedPorts()).map(row => row.port));
  for (;;) {
    const port = await PM.findAvailablePort(portRangeMin, portRangeMax, { exclude });
    if ((await queries.reserveSlot(app.id, dir, port)).changes) return port;
    const winner = (await queries.releaseSlots(app.id)).find(row => row.path === dir);
    if (winner) return winner.port;
    exclude.add(port);
  }
}

async function removeProcesses(names) {
  const all = await PM.getAllProcessStatus();
  for (const name of names) {
    if (all.some(p => p.name === name)) await PM.deleteProcess(name);
  }
}

async function stop(app) {
  await removeProcesses([app.name, app.name + '.blue', app.name + '.green']);
  await gateway.remove(config.database.path, app.id);
  await queries.freeSlots(app.id);
  await cleanup.clear(app.id);
}

// The database transaction decides which worker survived an interrupted
// promotion. Never infer the live color from PM2 process order or uptime.
async function recoverInterrupted({ app_id: id, pid }) {
  // Once Git has committed the target, taking a second Git claim would
  // append a false failure to history. Reclaim only the interrupted job.
  const release = await progress.current(id);
  if (release && ['observing', 'draining', 'healthy'].includes(release.phase) && release.target_sha) {
    const resumed = await dbRun(`UPDATE app_deploy_job SET status='running',pid=?,
      finished_at=NULL,message=NULL WHERE app_id=? AND kind='pull' AND pid=? AND status='failed'
      AND EXISTS (SELECT 1 FROM apps a JOIN app_git_source g ON g.app_id=a.id
        JOIN release_progress r ON r.app_id=a.id WHERE a.id=? AND a.path=r.target_dir AND r.started=?
        AND a.blue_green=1 AND a.status='running' AND g.deployed_commit=r.target_sha
        AND g.pending_restart IS NULL AND g.last_status IN ('success','update_available')
        AND r.started>=unixepoch(app_deploy_job.started_at)*1000)`,
    [process.pid, id, pid, id, release.started]);
    if (resumed.changes) {
      const app = await queries.getAppById(id);
      let ok = false;
      try {
        const slot = (await queries.releaseSlots(id)).find(s => s.path === app.path);
        if (!await healthy(app, slot?.port) || !await healthy(app, app.port)) return;
        await cleanup.retire(app, release.base_dir, 800);
        await progress.phase(id, 'healthy', { final: true });
        const binding = await queries.getAppGitSource(id);
        const pending = !!(binding?.auto_update && binding.remote_commit && binding.remote_commit !== release.target_sha);
        await queries.recordUpdateCheck(id, pending ? 'queued' : 'current', pending);
        ok = true;
      } finally {
        await queries.finishDeployJob(id, { pid: process.pid, status: ok ? 'succeeded' : 'failed',
          step: ok ? 'done' : undefined, message: ok ? null : 'Confirmed release needs inspection' });
        if (!ok) {
          await queries.setGitAutoUpdate(id, false);
          await queries.recordUpdateCheck(id, 'paused');
          await progress.phase(id, 'interrupted', { final: true });
          await notifyFailure({ app: app.name, sha: release.target_sha, status: 'failed', step: 'recovery' });
        }
      }
      return;
    }
  }
  if (!(await queries.claimInterruptedRelease(id, pid)).changes) return;
  try {
    const app = await queries.getAppById(id);
    const pending = await progress.current(id);
    const binding = await queries.getAppGitSource(id);
    if (pending?.phase === 'observing' && binding?.pending_restart && app.path === pending.target_dir) {
      await rejectTraffic({ ...app, path: pending.base_dir }, pending.target_dir,
        pending.target_sha, 'Interrupted during observation', {});
      return;
    }
    if (app.status === 'stopped') await stop(app);
    else {
      const dirs = directories(app);
      const inactive = path.resolve(app.path) === dirs.blue ? dirs.green : dirs.blue;
      await removeProcesses([workerName(app, inactive)]);
    }
  } finally {
    if ((await queries.getAppGitSource(id))?.last_status === 'updating') {
      await queries.finishGitSync(id, { status: 'failed', error: 'Interrupted release. Verify the active revision.', pauseUpdates: true });
      await queries.recordUpdateCheck(id, 'paused');
      await progress.phase(id, 'interrupted', { final: true });
    }
  }
}

async function launch(app, dir, ctx) {
  if (!app.health_path || !config.deployment.readyTimeoutMs) throw new Error('HTTP readiness required');
  const name = workerName(app, dir);
  const port = await allocate(app, dir);
  const options = {};
  if (app.deploy_type === 'npm') {
    // Fingerprints of an unconfirmed candidate must never poison a later
    // start of the live checkout.
    await Npm.ensureBuilt(app.id, dir, { ...ctx, force: true, isolated: true });
    const env = await Npm.resolveEnv(app.id, port);
    env.HOST = '127.0.0.1';
    if (config.deployment.runtimeDir) env.MICROVERSE_DATA_DIR = await storageDir(config.deployment.runtimeDir, app);
    options.env = env;
  } else if (app.deploy_type === 'nginx') {
    ctx.onStep?.(DEPLOY_STEP.NGINX);
    options.nginxConf = Nginx.generateConfig(dir, name, port, true);
    const result = await Nginx.testConfig(options.nginxConf);
    if (!result.ok) throw new Error(result.message);
  }
  if (!await PM.isPortAvailable(port)) throw new Error('Release port unavailable');
  ctx.onStep?.(DEPLOY_STEP.LAUNCH);
  await PM.startProcess({ ...app, name, path: dir, port }, options);
}

async function start(app, ctx) {
  directories(app);
  await stop(app);
  if (!await PM.isPortAvailable(app.port)) throw new Error('Gateway port unavailable');
  try {
    await launch(app, app.path, ctx);
    const epoch = await gateway.create(config.database.path, app.id);
    const settings = {
      name: app.name, script: path.join(getProjectRoot(), 'scripts', 'release-gateway.js'),
      args: [path.resolve(config.database.path), String(app.id), String(app.port), epoch],
      cwd: getProjectRoot(), interpreter: process.execPath, exec_mode: 'fork', force: true,
      autorestart: true, max_restarts: 5
    };
    await PM.startEcosystem(app, settings);
    await PM.waitUntilReady(app.name, app.port, undefined, app);
    await progress.reset(app.id);
  } catch (error) {
    await stop(app).catch(() => {});
    throw error;
  }
}

// Fetch a local, shallow revision before overwriting the inactive branch.
// Keep the old release reachable even after the next candidate fails.
async function prepare(app, source, dir, ctx) {
  const run = args => Git.gitExec(args, { cwd: dir });
  const activeDir = path.resolve(app.path);
  const rollback = ctx.rollbackCommit;
  if (rollback && Git.rollbackTarget(source) !== rollback) throw new Error('Rollback target changed');
  const owner = await queries.greenDirectory(app.id);
  if (!owner) {
    if (dir !== directories(app).green) throw new Error('Unknown inactive directory');
    // Exclusive mkdir also refuses an existing symlink or another Git tree.
    await fs.mkdir(dir, { mode: 0o700 });
    await queries.registerGreen(app.id, dir);
  } else {
    if (owner.path !== directories(app).green) throw new Error('Release directory moved');
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  }
  const realRoot = await fs.realpath(getAppsDir());
  if (await fs.realpath(dir) !== path.join(realRoot, path.basename(dir)) ||
      await fs.realpath(app.path) === await fs.realpath(dir)) throw new Error('Unsafe release path');
  if (!Git.hasRepo(dir)) {
    if ((await fs.readdir(dir)).length) throw new Error('Candidate directory is not empty');
    await run(['init', '-q']);
  }
  await Git.setRemote(dir, source.url);
  let sha;
  if (rollback) {
    // The original deploy may predate blue/green. The previous commit
    // is retained in the active repo even if the remote branch has moved.
    await run(['fetch', '--depth', '1', activeDir, rollback]);
    sha = rollback;
  } else {
    sha = await Git.fetchHead(dir, source.branch);
    if (ctx.expectedSha && sha !== ctx.expectedSha) return { superseded: sha };
  }
  const previous = source.deployed_commit;
  if (previous && previous !== sha) {
    await run(['fetch', '--depth', '1', activeDir, previous]);
    await run(['update-ref', 'refs/microverse/previous', previous]);
  }
  await run(['checkout', '-f', '-B', source.branch, sha]);
  await run(Git.cleanArgs({ ...app, name: workerName(app, dir) }));
  return { sha };
}

async function deploy(app, source, ctx = {}) {
  ctx.onStep?.(DEPLOY_STEP.GIT);
  const dirs = directories(app);
  const dir = path.resolve(app.path) === dirs.blue ? dirs.green : dirs.blue;
  const candidate = workerName(app, dir);
  if (!app.health_path || (source.pending_restart && !ctx.rollbackCommit)) throw new Error('Resolve pending activation before blue/green');
  const current = await queries.getAppById(app.id);
  if (app.path !== current.path || !current.blue_green || current.status !== 'running') {
    throw new Error('Active release changed. Refresh and retry.');
  }
  if (!await cleanup.ready(app.id)) {
    const error = 'Previous worker cleanup needs inspection';
    await queries.finishGitSync(app.id, { status: 'failed', error });
    return { status: 'failed', step: 'cleanup', error };
  }
  await progress.begin(app, source, dir);
  let sha;
  let switched = false;
  const trace = require('./release-capacity').track(app.id);
  const { onStep } = ctx;
  ctx = { ...ctx, onStep: step => { trace.mark(step); onStep?.(step); } };
  try {
    await trace.check(app);
    await removeProcesses([candidate]);
    const prepared = await prepare(app, source, dir, ctx);
    if (prepared.superseded) {
      await queries.finishGitSync(app.id, { status: 'update_available', remoteCommit: prepared.superseded });
      await progress.phase(app.id, 'superseded', { final: true });
      await trace.finish();
      return { status: 'superseded', deployedCommit: source.deployed_commit };
    }
    sha = prepared.sha;
    if (sha === source.deployed_commit && !ctx.rollbackCommit) {
      await queries.finishGitSync(app.id, { status: 'success', deployedCommit: sha });
      await progress.phase(app.id, 'current', { sha, final: true });
      await trace.finish();
      return { status: 'up-to-date', deployedCommit: sha, error: null };
    }
    await progress.phase(app.id, 'building', { sha });
    ctx.onStep?.(DEPLOY_STEP.VALIDATE);
    const validation = require('./app-manager').validateCheckout({ ...app, path: dir });
    if (!validation.valid) throw new Error(validation.message);
    await launch(app, dir, ctx);
    ctx.onStep?.(DEPLOY_STEP.PROXY);
    if ((await PM.getProcessStatus(app.name)).status !== 'online') throw new Error('Gateway offline');
    const deadline = Date.now() + config.deployment.observeMs;
    trace.mark('observing');
    await progress.phase(app.id, 'observing', { sha, deadline });
    await progress.preview(app, dir, sha);
    switched = true;
    const slots = await queries.releaseSlots(app.id);
    const port = slots.find(slot => slot.path === dir)?.port;
    const check = async () => {
      // Probe the candidate as well so a cached response from the old
      // backend alone cannot approve the deployment.
      if (!await healthy(app, app.port) || !await healthy(app, port)) return false;
      const files = gateway.files(config.database.path, app.id);
      const marker = await gateway.read(files.control);
      if (!marker) return true;
      const stats = await gateway.read(files.stats);
      return !!stats && stats.epoch === marker.epoch && stats.current === port && Date.now() - stats.ts < 5000;
    };
    // Allow one gateway heartbeat after the switch before counting failures.
    await sleep(450);
    if (!await observe(check, deadline)) throw new Error('HTTP readiness failed after cutover');
    const result = await queries.finishGitSync(app.id, {
      status: 'success', deployedCommit: sha, promotePath: dir, pauseUpdates: !!ctx.rollbackCommit
    });
    if (!result.changes) throw new Error('Release binding disappeared');
  } catch (error) {
    await trace.finish();
    if (switched) return rejectTraffic(app, dir, sha, error.message, ctx);
    if (error.code === 'CAPACITY') {
      await progress.phase(app.id, 'failed', { final: true });
      await queries.finishGitSync(app.id, { status: 'failed', error: error.message });
      return { status: 'failed', step: 'capacity', error: error.message };
    }
    await cleanup.retire(app, dir);
    await progress.phase(app.id, 'failed', { sha, final: true }).catch(() => {});
    if (sha) {
      if (!source.pending_restart) await queries.setPendingRestart(app.id, sha);
      await queries.finishGitSync(app.id, { status: 'failed', error: error.message, recovered: !source.pending_restart });
      return { status: 'failed', deployedCommit: source.deployed_commit, error: error.message };
    }
    throw error;
  }

  // After confirmation no cleanup exception may undo a successful cutover.
  const ms = config.deployment.drainMs;
  await progress.phase(app.id, 'draining', { deadline: Date.now() + ms }).catch(() => {});
  trace.mark('draining');
  try { await cleanup.retire(app, app.path, ms); }
  catch (error) { console.warn('[release] Cleanup scheduling failed', app.id, error.message); }
  finally { await trace.finish(); }
  await progress.phase(app.id, 'healthy', { final: true }).catch(() => {});
  return { status: 'success', deployedCommit: sha, error: null };
}

// Only redirect back to a known, presently healthy backend. If both versions
// are down leave the route unchanged and pause for an operator, never oscillate.
async function rejectTraffic(app, dir, sha, reason, ctx) {
  const old = (await queries.releaseSlots(app.id)).find(s => s.path === app.path);
  const restored = !!old && await healthy(app, old.port) && await healthy(app, old.port);
  const error = reason + (restored ? ' | Restored previous release' : ' | Previous release unavailable') +
    ' | Auto-updates paused';
  await gateway.switchRoute(config.database.path, app.id, () => queries.finishGitSync(app.id, {
    status: 'failed', error, recovered: restored, pauseUpdates: true,
    promotePath: restored ? app.path : null
  }));
  await queries.recordUpdateCheck(app.id, 'paused');
  await progress.phase(app.id, restored ? 'reverted' : 'blocked', { sha, final: true });
  if (restored) await cleanup.retire(app, dir, 800);
  if (ctx.reason !== 'webhook') {
    await notifyFailure({ app: app.name, sha, status: 'failed', step: 'observation' });
  }
  return { status: 'failed', error, deployedCommit: (await queries.getAppGitSource(app.id))?.deployed_commit, step: 'observation' };
}

module.exports = { start, stop, deploy, directories, workerName, recoverInterrupted };

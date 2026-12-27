const config = require('../config');
const { queries } = require('../db');
const Update = require('./update-manager');
const Git = require('./git-lifecycle');
const Jobs = require('./deploy-jobs');
const policy = require('./update-policy');

const settings = config.automation;

// Automatic pulls participate in the same cross-worker exclusion as manual
// deploys. Check Actions outside the lock, then revalidate the binding and
// pin the exact approved commit before touching the checkout.
async function syncApp(id, webhook = false) {
  const app = await queries.getAppById(id);
  const source = await queries.getAppGitSource(id);
  if (!app || !source?.auto_update) return;
  const record = (outcome, pending = false) => queries.recordUpdateCheck(id, outcome, pending);
  if (!policy.inWindow()) return record('outside_window', true);
  if (Update.isUpdateRunning()) return record('busy', true);

  let sha;
  const rejected = await queries.rejectedRevision(id);
  if (!webhook || settings.appCI || rejected) {
    try { sha = await Git.remoteHead(source); }
    catch { return record('unreachable', true); }
    if (!sha) return record('unreachable', true);
    if (rejected?.revision === sha) return record('quarantined');
    if (sha === source.deployed_commit && !source.pending_restart) return record('current');
    if (settings.appCI) {
      const result = await policy.checkActions(source.url, source.branch, sha);
      if (result !== 'passed') return record(result, true);
    }
  }
  const claim = await Jobs.claim(app, Jobs.KINDS.PULL);
  if (!claim.ok) return record('busy', true);
  let terminal = { ok: true };
  try {
    const current = await queries.getAppGitSource(id);
    if (!current?.auto_update || current.url !== source.url || current.branch !== source.branch) return;
    if (Update.isUpdateRunning() || !policy.inWindow()) return await record('busy', true);
    // For polled updates keep remote_commit in sync even without a webhook.
    if (sha && current.remote_commit === source.remote_commit) await queries.setGitRemoteCommit(id, sha);
    const result = await Git.sync(app, {
      reason: 'webhook', expectedSha: sha, logFile: claim.job.log_path,
      onStep: step => Jobs.advance(id, step).catch(() => {})
    });
    if (result.status === 'busy' || result.status === 'superseded') return await record('busy', true);
    if (result.status === 'failed') {
      terminal = { ok: false, message: result.error };
      await queries.setGitAutoUpdate(id, false);
      // A webhook names the event, not necessarily the fetched commit. The
      // outcome transaction records and quarantines the actual attempt.
      const binding = await queries.getAppGitSource(id);
      await record('paused');
      await policy.notifyFailure({ app: app.name, sha: result.attemptedCommit || undefined,
        status: 'failed', step: result.step || 'git', deliveryId: binding?.release_id });
      return;
    }
    const latest = await queries.getAppGitSource(id);
    const pending = !!latest?.remote_commit && latest.remote_commit !== result.deployedCommit;
    await record(pending ? 'queued' : 'current', pending);
  } catch (error) {
    terminal = { ok: false, message: error.message };
    throw error;
  } finally {
    await Jobs.finish(id, terminal);
    await Jobs.pruneLogs(app.name);
  }
}

async function checkPlatform() {
  if (!config.selfUpdate.enabled || !settings.platform || Update.isUpdateRunning()) return;
  const paths = Update.getPaths();
  const record = (outcome, sha) => Update.writeState(paths.automationPath, {
    outcome, sha, checkedAt: Date.now()
  });
  const state = Update.readState(paths.statePath);
  if (Update.automationPaused(state)) {
    if (state.status === 'running' && Update.readState(paths.automationPath)?.outcome !== 'interrupted') {
      record('interrupted', state.toSha);
      await policy.notifyFailure({ sha: state.toSha, step: state.step, status: 'interrupted' });
    }
    return;
  }
  if (!policy.inWindow()) return record('outside_window');
  const latest = await Update.getLatestVersion({ force: true });
  if (!latest) return record('unreachable');
  const current = await Update.getCurrentVersion();
  if (current?.sha === latest.sha) return record('current', latest.sha);
  if (!current || current.dirty) return record('blocked', latest.sha);
  if (settings.platformCI) {
    const { stdout } = await Update.execFileAsync('git', ['remote', 'get-url', config.selfUpdate.remote], {
      cwd: paths.repoRoot
    });
    const result = await policy.checkActions(stdout.trim(), config.selfUpdate.ref, latest.sha);
    if (result !== 'passed') return record(result, latest.sha);
  }
  const pre = await Update.preflight({ latest });
  if (!pre.ok) return record(pre.httpStatus === 409 ? 'busy' : 'blocked', latest.sha);
  if (pre.fromSha !== current.sha || !policy.inWindow()) return record('busy', latest.sha);
  const started = await Update.startUpdate({ fromSha: pre.fromSha, toSha: latest.sha, automatic: true });
  if (started.ok) record('queued', latest.sha);
  else if (started.httpStatus === 409) record('busy', latest.sha);
  else {
    record('paused', latest.sha);
    await policy.notifyFailure({ sha: latest.sha, step: 'queued', status: 'failed' });
  }
}

let timer;
let busy = false;
let nextCheck = 0;
async function tick() {
  if (busy || Date.now() < nextCheck) return;
  busy = true;
  try {
    // A short nightly window must not be skipped by a long polling interval.
    if (!policy.inWindow() || Update.isUpdateRunning()) return;
    nextCheck = Date.now() + settings.interval * 60000;
    try { await checkPlatform(); }
    catch { console.warn('[update] Could not check the platform version'); }
    if (Update.isUpdateRunning()) return;
    for (const { app_id: id } of await queries.automaticTargets(settings.pollApps)) {
      if (!policy.inWindow() || Update.isUpdateRunning()) break;
      try { await syncApp(id); }
      catch { console.warn('[update] Could not check app', id); }
    }
  } catch (error) {
    console.warn('[update] Scheduler failed:', error.message);
  } finally {
    busy = false;
  }
}

function start() {
  if (timer) return;
  timer = setInterval(tick, 60000);
  timer.unref();
  tick();
}

function stop() {
  clearInterval(timer);
  timer = null;
}

module.exports = { start, stop, tick, syncApp, checkPlatform };

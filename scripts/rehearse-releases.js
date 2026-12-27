#!/usr/bin/env node
// Real cross-repository release test. All writes go to an isolated clone,
// fresh databases and a private PM2 daemon. Never deploy to a live server.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { chromium } = require('playwright');
const checkout = path.resolve(process.argv[2] || '../kuoluosaigai');
if (!fs.existsSync(path.join(checkout, '.git'))) throw new Error('Pass the path to a kuoluosaigai Git checkout');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mv-rehearse-'));
const repo = path.join(root, 'origin');
Object.assign(process.env, {
  NODE_ENV: 'test', SESSION_DB_PATH: path.join(root, 'sessions.sqlite'),
  SESSION_SECRET: require('node:crypto').randomBytes(32).toString('hex'),
  PM2_HOME: path.join(root, 'pm2'), DB_PATH: path.join(root, 'main.sqlite'),
  APPS_DIR: path.join(root, 'apps'), PROXY_ENABLED: 'false', APP_PORT_MIN: '42101',
  APP_PORT_MAX: '42130', APP_READY_TIMEOUT_MS: '12000', BLUE_GREEN_DRAIN_MS: '1500', BLUE_GREEN_OBSERVE_MS: '2500',
  GIT_REQUIRE_CI: 'false', GIT_POLL_ENABLED: 'true', UPDATE_WINDOW: '', UPDATE_NOTIFY_URL: '',
  UPDATE_GITHUB_TOKEN: '', SELF_UPDATE_ENABLED: 'false', APP_RUNTIME_ROOT: '', BACKUP_DIR: '',
  npm_config_fund: 'false', npm_config_audit: 'false', VUE_APP_WS_URL: ''
});
fs.mkdirSync(process.env.APPS_DIR);
const { dbReady, queries, db } = require('../server/src/db');
const Apps = require('../server/src/services/app-manager');
const Deploy = require('../server/src/services/deploy-manager');
const Git = require('../server/src/services/git-lifecycle');
const PM = require('../server/src/services/process-manager');
const Jobs = require('../server/src/services/deploy-jobs');
const scheduler = require('../server/src/services/update-scheduler');
Jobs.logDir = () => path.join(root, 'logs');

function git(...args) {
  return execFileSync('git', ['-c', 'user.name=Rehearsal', '-c', 'user.email=test@example.org', ...args],
    { cwd: repo, encoding: 'utf8' }).trim();
}

async function chat(url, switchRelease) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  try {
    async function join() {
      const page = await browser.newPage({ reducedMotion: 'reduce' });
      await page.addInitScript(() => {
        window.closedCodes = [];
        window.WebSocket = class extends window.WebSocket {
          constructor(...args) {
            super(...args);
            this.addEventListener('close', event => window.closedCodes.push(event.code));
          }
        };
      });
      await page.goto(url + '/#room=nebula');
      await page.locator('.boot__hint').click();
      await page.locator('.gate').click();
      await page.locator('.chat__field:enabled').waitFor({ timeout: 15000 });
      return page;
    }
    const a = await join();
    const b = await join();
    await a.locator('.chat__field').fill('rehearsal message');
    await a.locator('.chat__field').press('Enter');
    await b.locator('.chat__body').filter({ hasText: 'rehearsal message' }).waitFor();
    console.log('Two independent browsers exchanged chat messages');
    await switchRelease();
    for (const page of [a, b]) {
      await page.waitForFunction(() => window.closedCodes.length > 0, null, { timeout: 12000 });
      assert.equal(await page.evaluate(() => window.closedCodes[0]), 1012);
      await page.locator('.chat__field:enabled').waitFor({ timeout: 15000 });
    }
    await a.locator('.chat__field').fill('after reconnection');
    await a.locator('.chat__field').press('Enter');
    await b.locator('.chat__body').filter({ hasText: 'after reconnection' }).waitFor({ timeout: 15000 });
    console.log('Both WebSockets closed with 1012, rejoined and exchanged messages');
  } finally { await browser.close(); }
}

const notifications = [];
const receiver = require('node:http').createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  notifications.push(JSON.parse(body));
  res.writeHead(204).end();
});

async function interruptRelease(id, phaseName) {
  const child = require('node:child_process').spawn(process.execPath, ['-e', `
    const progress = require('./server/src/services/release-progress');
    if (['reverted', 'preview'].includes(process.env.STOP_PHASE)) {
      const preview = progress.preview;
      progress.preview = async (...args) => {
        await preview(...args);
        require('node:fs').unlinkSync(require('node:path').join(args[1], 'ready.txt'));
        if (process.env.STOP_PHASE === 'preview') process.exit(45);
      };
    }
    const phase = progress.phase;
    progress.phase = async (...args) => {
      await phase(...args);
      if (args[1] === process.env.STOP_PHASE) process.exit(45);
    };
    require('./server/src/services/deploy-jobs').logDir = () => process.env.REHEARSAL_LOGS;
    require('./server/src/db').dbReady.then(() =>
      require('./server/src/services/update-scheduler').syncApp(Number(process.env.REHEARSAL_ID))
    ).then(() => process.exit(1));
  `], {
    cwd: path.join(__dirname, '..'), stdio: 'inherit',
    env: { ...process.env, REHEARSAL_LOGS: Jobs.logDir(), REHEARSAL_ID: String(id), STOP_PHASE: phaseName }
  });
  const [code] = await require('node:events').once(child, 'exit');
  assert.equal(code, 45, 'release did not reach ' + phaseName);
  const bg = require('../server/src/services/blue-green');
  // The first recovery worker dies after claiming the job but before
  // switching traffic back. A different worker must reclaim its lease.
  if (phaseName === 'preview') {
    const recovery = require('node:child_process').spawn(process.execPath, ['-e', `
      const { dbReady, queries } = require('./server/src/db');
      const claim = queries.claimInterruptedRelease;
      queries.claimInterruptedRelease = async (...args) => {
        if ((await claim(...args)).changes) process.exit(46);
        throw Error('Recovery claim failed');
      };
      dbReady.then(() => require('./server/src/services/deploy-jobs').reconcileOnBoot({
        onInterrupted: require('./server/src/services/blue-green').recoverInterrupted
      })).then(() => process.exit(1));
    `], { cwd: path.join(__dirname, '..'), stdio: 'inherit' });
    assert.equal((await require('node:events').once(recovery, 'exit'))[0], 46);
    const oldJob = await queries.getDeployJob(id);
    assert.equal(oldJob.recovery_pid, recovery.pid);
    assert.equal(await queries.claimDeployJob({ appId: id, kind: 'pull', staleMs: 1, pid: process.pid }), false);
  }
  const result = await Jobs.reconcileOnBoot({ onInterrupted: bg.recoverInterrupted, periodic: phaseName === 'preview' });
  assert.equal(result.converged, phaseName === 'preview' ? 0 : 1);
  if (phaseName === 'reverted' || phaseName === 'preview') {
    assert.equal((await queries.getDeployJob(id)).recovery_pid, null);
    assert.equal((await Jobs.reconcileOnBoot({ onInterrupted: bg.recoverInterrupted })).converged, 0);
    const history = await queries.getDeploymentHistory(id);
    const binding = await queries.getAppGitSource(id);
    assert.equal(history[0].releaseId, binding.release_id);
    assert.equal(history[0].phase, 'reverted');
    assert.equal(history[0].revision, (await queries.rejectedRevision(id)).revision);
    assert.match(binding.last_error, /Restored previous release/);
    assert.equal(notifications.filter(item => item.sha === history[0].revision).length, 1);
    console.log('Recovered interrupted rollback without duplicating history or the notification');
    return;
  }
  assert.equal((await queries.getDeployJob(id)).status, 'succeeded');
  assert.equal((await queries.getAppGitSource(id)).auto_update, 1);
  assert.ok((await queries.getDeploymentHistory(id)).every(item => item.status === 'succeeded'));
  console.log('Recovered a confirmed release after process exit during drain');
}

async function checkStaticRecovery() {
  const fixture = path.join(root, 'static');
  fs.mkdirSync(fixture);
  const commit = (...args) => execFileSync('git', ['-c', 'user.name=Rehearsal', '-c',
    'user.email=test@example.org', ...args], { cwd: fixture, encoding: 'utf8' }).trim();
  commit('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(fixture, 'index.html'), '<p>Static rehearsal</p>');
  fs.writeFileSync(path.join(fixture, 'ready.txt'), 'ready');
  commit('add', '.');
  commit('commit', '-qm', 'Working static site');
  const app = await Apps.createApp('static-check', 'http-server');
  await queries.upsertAppGitSource({ appId: app.id, url: require('node:url').pathToFileURL(fixture).href,
    branch: 'main', autoUpdate: true, webhookSecret: 'rehearsal' });
  await queries.setHealth(app.id, '/ready.txt', '200', true, 1);
  const started = await Deploy.deployApp(app.id);
  const url = 'http://127.0.0.1:' + started.port + '/ready.txt';
  // fetch may reuse an idle socket from the previous release even with
  // Connection: close. Test new traffic with the same fresh probe as production.
  const read = () => require('../server/src/services/readiness').probe(started.port, '/ready.txt', 2000);
  // Exercise both static blue/green and the in-place recovery fallback.
  fs.writeFileSync(path.join(fixture, 'ready.txt'), 'green');
  commit('commit', '-qam', 'New static release');
  const good = commit('rev-parse', 'HEAD');
  await interruptRelease(app.id, 'draining');
  assert.equal((await queries.getAppGitSource(app.id)).deployed_commit, good);
  assert.equal(await (await fetch(url)).text(), 'green');
  const before = await queries.getAppById(app.id);
  const config = require('../server/src/config').deployment;
  config.backupDir = path.join(root, 'archives');
  const stamp = Date.now();
  await require('../server/src/services/scheduled-backups').snapshot(started, stamp);
  const zip = new (require('adm-zip'))(path.join(config.backupDir, app.id + '-' + app.name, 'microverse-' + stamp + '.zip'));
  assert.equal(zip.readAsText('files/ready.txt'), 'green');
  assert.equal(JSON.parse(zip.readAsText('microverse-manifest.json')).revision, good);
  console.log('Queued archive contains the current release and SHA');
  fs.writeFileSync(path.join(fixture, 'ready.txt'), 'candidate');
  commit('commit', '-qam', 'Lose readiness after receiving traffic');
  const candidate = commit('rev-parse', 'HEAD');
  const original = PM.deleteProcess;
  let failed = false;
  PM.deleteProcess = async function (name) {
    if (!failed && name === app.name + '.blue') {
      failed = true;
      throw new Error('Simulated retirement failure');
    }
    return original.call(this, name);
  };
  // The delivery for the previous push reached us after HEAD had advanced.
  await queries.setGitRemoteCommit(app.id, good);
  const job = scheduler.syncApp(app.id, true).finally(() => { PM.deleteProcess = original; });
  const deadline = Date.now() + 30000;
  let live;
  do {
    await new Promise(resolve => setTimeout(resolve, 50));
    live = await queries.getAppById(app.id);
  } while (live.path === before.path && Date.now() < deadline);
  try {
    assert.notEqual(live.path, before.path);
    assert.equal((await queries.getAppGitSource(app.id)).deployed_commit, good);
    fs.unlinkSync(path.join(live.path, 'ready.txt'));
    assert.equal(await read(), 404);
  } finally { await job; }
  assert.ok(failed);
  const hasIssue = async () => (await require('../server/src/services/operations').report()).items
    .some(item => item.appId === app.id && item.code === 'cleanup_pending');
  assert.ok(await hasIssue());
  await require('../server/src/services/release-cleanup').retry(Date.now() + 30000);
  assert.ok(!await hasIssue());
  assert.ok(!(await PM.getAllProcessStatus()).some(item => item.name === app.name + '.blue'));
  console.log('Retried old-worker cleanup without touching the serving version');
  const recovered = await queries.getAppGitSource(app.id);
  assert.equal(recovered.auto_update, 0);
  assert.equal(recovered.deployed_commit, good);
  assert.equal(recovered.pending_restart, null);
  assert.equal((await queries.getDeployJob(app.id)).status, 'failed');
  assert.equal((await queries.getDeploymentHistory(app.id))[0].revision, candidate);
  assert.equal((await queries.getAppById(app.id)).path, before.path);
  assert.equal(await (await fetch(url)).text(), 'green');
  console.log('Reverted post-cutover failure and kept the confirmed SHA');
  assert.equal((await queries.rejectedRevision(app.id)).revision, candidate);
  assert.equal(notifications.filter(n => n.sha === candidate).length, 1);
  await queries.setGitAutoUpdate(app.id, true);
  const count = (await queries.getDeploymentHistory(app.id)).length;
  await scheduler.syncApp(app.id);
  assert.equal((await queries.getUpdateDiagnostics(app.id)).outcome, 'quarantined');
  assert.equal((await queries.getDeploymentHistory(app.id)).length, count);
  console.log('Verified delayed webhook quarantined only the failed checkout');
  fs.writeFileSync(path.join(fixture, 'ready.txt'), 'crash-test');
  commit('commit', '-qam', 'Crash immediately after rollback');
  await interruptRelease(app.id, 'reverted');
  assert.equal((await queries.getDeploymentHistory(app.id)).length, count + 1);
  assert.equal(await (await fetch(url)).text(), 'green');
  await queries.setGitAutoUpdate(app.id, true);
  fs.writeFileSync(path.join(fixture, 'ready.txt'), 'double-crash');
  commit('commit', '-qam', 'Crash while reclaiming preview');
  await interruptRelease(app.id, 'preview');
  assert.equal((await queries.getDeploymentHistory(app.id)).length, count + 2);
  assert.equal(await read(), 200);
  assert.equal((await queries.getAppGitSource(app.id)).auto_update, 0);
  console.log('Reclaimed interrupted recovery and restored the old healthy route');
  await Deploy.stopApp(app.id);
  // A stopped app may download multiple revisions, but neither of them
  // may consume the rollback target before it has actually served.
  await queries.setGitAutoUpdate(app.id, true);
  for (const body of ['staged-1', 'staged-2']) {
    fs.writeFileSync(path.join(fixture, 'ready.txt'), body);
    commit('commit', '-qam', body);
    await scheduler.syncApp(app.id);
    const state = await queries.getAppGitSource(app.id);
    assert.equal(state.deployed_commit, good);
    assert.equal(state.staged_commit, commit('rev-parse', 'HEAD'));
    assert.equal(Git.rollbackTarget(state), good);
  }
  const rolled = await Git.sync(await queries.getAppById(app.id), { rollbackCommit: good });
  assert.equal(rolled.status, 'success');
  assert.equal((await queries.getAppGitSource(app.id)).staged_commit, null);
  assert.equal((await queries.getAppById(app.id)).status, 'stopped');
  console.log('Preserved the healthy revision across two offline updates and a rollback');
  assert.equal((await queries.setHealth(app.id, '/ready.txt', '200', true, 0)).changes, 1);
  const next = await Deploy.deployApp(app.id);
  assert.equal(next.port, started.port);
  await queries.setGitAutoUpdate(app.id, true);
  commit('rm', '-q', 'ready.txt');
  commit('commit', '-qm', 'Missing readiness file');
  require('../server/src/config').deployment.readyTimeoutMs = 3500;
  let firstFailure;
  let restored;
  let running = true;
  const loop = (async () => {
    while (running) {
      const status = await read().catch(() => 0);
      if (status !== 200) firstFailure ??= Date.now();
      else if (firstFailure) restored ??= Date.now();
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  })();
  try {
    await scheduler.syncApp(app.id);
    assert.equal(await read(), 200);
    restored ??= Date.now();
  } finally {
    running = false;
    await loop;
  }
  const result = await queries.getAppGitSource(app.id);
  assert.match(result.last_error, /Recovered/);
  assert.equal(result.auto_update, 0);
  assert.equal(result.deployed_commit, good);
  assert.ok(firstFailure);
  console.log('Static recovery from first failure to HTTP 200 (ms)', restored - firstFailure);
  await Deploy.stopApp(app.id);
  await PM.deleteProcess(app.name);
}

async function run() {
  await new Promise(resolve => receiver.listen(0, '127.0.0.1', resolve));
  require('../server/src/config').automation.notifyUrl = 'http://127.0.0.1:' + receiver.address().port;
  await dbReady;
  execFileSync('git', ['clone', '-q', '--no-local', checkout, repo]);
  git('checkout', '-q', '-B', 'main');
  const base = git('rev-parse', 'HEAD');
  const { id } = await Apps.createApp('cross-chat', 'npm');
  await queries.upsertAppGitSource({ appId: id, url: require('node:url').pathToFileURL(repo).href,
    branch: 'main', autoUpdate: true, webhookSecret: 'rehearsal' });
  await queries.setHealth(id, '/readyz', '204', true, 1);
  const initial = await Deploy.deployApp(id);
  const url = 'http://127.0.0.1:' + initial.port;
  const get = route => fetch(url + route, { headers: { Connection: 'close' }, signal: AbortSignal.timeout(5000) });
  const probe = async () => {
    const response = await get('/readyz');
    await response.body?.cancel();
    return response.status;
  };
  assert.equal(await probe(), 204);
  assert.equal(initial.git.deployed_commit, base);
  console.log('Blue ready', base, initial.port);
  const codes = [];
  let probing = true;
  const loop = (async () => {
    while (probing) {
      codes.push(await probe().catch(() => 0));
      await new Promise(resolve => setTimeout(resolve, 150));
    }
  })();
  try {
    const entry = path.join(repo, 'index.html');
    fs.appendFileSync(entry, '\n<!-- release-marker -->\n');
    git('commit', '-qam', 'Healthy candidate');
    const stable = git('rev-parse', 'HEAD');
    await chat(url, () => scheduler.syncApp(id));
    const green = await queries.getAppById(id);
    const promoted = await queries.getAppGitSource(id);
    assert.equal(promoted.deployed_commit, stable, promoted.last_error);
    assert.notEqual(green.path, initial.path);
    assert.equal(green.port, initial.port);
    assert.match(await (await get('/')).text(), /release-marker/);
    const release = (await require('../server/src/services/release-progress').summary()).find(r => r.id === id);
    const timeline = release.trace.stages.map(s => s.name);
    for (const step of ['preflight','install','build','launch','observing','draining']) assert.ok(timeline.includes(step));
    assert.ok(release.trace.stages.every(s => s.end >= s.at));
    const archived = (await queries.getDeploymentHistory(id))[0];
    assert.equal(archived.releaseId, release.releaseId);
    assert.equal(archived.phase, 'healthy');
    assert.ok(archived.trace.stages.find(s => s.name === 'install').freeDiskMb > 0);
    assert.ok(archived.trace.stages.find(s => s.name === 'build').freeMemoryMb > 0);
    console.log('Promoted green', stable, timeline.join('/'));
    // Break only the temporary clone. This build completes but cannot serve.
    fs.appendFileSync(path.join(repo, 'scripts/precompress.mjs'),
      "\nawait (await import('node:fs/promises')).unlink(new URL('../dist/index.html', import.meta.url))\n");
    git('commit', '-qam', 'Simulate a broken release');
    const rejectedAt = Date.now();
    await scheduler.syncApp(id);
    console.log('Unhealthy candidate build, probe and cleanup (ms)', Date.now() - rejectedAt);
    const failed = await queries.getAppGitSource(id);
    assert.equal(failed.deployed_commit, stable);
    assert.equal(failed.auto_update, 0);
    assert.match(failed.last_error, /503/);
    assert.equal((await queries.getAppById(id)).path, green.path);
    assert.match(await (await get('/')).text(), /release-marker/);
    console.log('Rejected unhealthy blue, retained green and paused automatic releases');
    const result = await Git.sync(green, { rollbackCommit: base });
    assert.equal(result.status, 'success', result.error);
    assert.equal((await queries.getAppById(id)).path, initial.path);
    assert.doesNotMatch(await (await get('/')).text(), /release-marker/);
    assert.equal(await probe(), 204);
    console.log('Confirmed local rollback');
  } finally {
    probing = false;
    await loop;
    console.log('Public checks', codes.length, 'failures', codes.filter(code => code !== 204).length);
  }
  assert.ok(codes.length && codes.every(code => code === 204));
  await Deploy.stopApp(id);
  assert.equal((await queries.releaseSlots(id)).length, 0);
  await checkStaticRecovery();
  assert.equal(notifications.filter(n => n.step === 'cleanup').length, 1);
  assert.deepEqual(notifications.filter(n => n.step !== 'cleanup').map(n => [n.event, n.app, n.status]), [
    ['update_failed', 'cross-chat', 'failed'], ['update_failed', 'static-check', 'failed'],
    ['update_failed', 'static-check', 'failed'], ['update_failed', 'static-check', 'failed'],
    ['update_failed', 'static-check', 'failed']
  ]);
  console.log('Verified pause and failure notification for each rejected release');
  assert.equal((await PM.getAllProcessStatus()).length, 0);
}

run().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  receiver.close();
  try { await PM.pm2Exec(['kill']); }
  finally { db.close(() => fs.rmSync(root, { recursive: true, force: true })); }
});

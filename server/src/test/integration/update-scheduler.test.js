const { test, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { queries, dbReady } = require('../helpers/setup');
const Update = require('../../services/update-manager');
const Apps = require('../../services/app-manager');
const Git = require('../../services/git-lifecycle');
const Jobs = require('../../services/deploy-jobs');
const scheduler = require('../../services/update-scheduler');
const policy = require('../../services/update-policy');
const config = require('../../config');
const { automation, selfUpdate } = config;
const fromSha = 'a'.repeat(40);
const toSha = 'b'.repeat(40);
const url = 'https://github.com/owner/project.git';

before(() => dbReady);
beforeEach(t => {
  const old = { ...automation };
  const oldEnabled = selfUpdate.enabled;
  t.after(() => {
    Object.assign(automation, old);
    selfUpdate.enabled = oldEnabled;
  });
  automation.platform = true;
  automation.window = '';
  automation.platformCI = true;
  automation.appCI = true;
  selfUpdate.enabled = true;
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'scheduler-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const paths = Update.getPaths(dir);
  t.mock.method(Update, 'getPaths', () => paths);
  t.mock.method(Jobs, 'logDir', () => dir);
});

test('unattended updates require both opt-ins, a permitted time and the exact green revision', async t => {
  const latest = { sha: toSha };
  const remote = t.mock.method(Update, 'getLatestVersion', async () => latest);
  t.mock.method(Update, 'getCurrentVersion', async () => ({ sha: fromSha, dirty: false }));
  t.mock.method(Update, 'execFileAsync', async () => ({ stdout: url }));
  const preflight = t.mock.method(Update, 'preflight', async () => ({ ok: true, fromSha, toSha }));
  const launch = t.mock.method(Update, 'startUpdate', async () => ({ ok: true }));
  const clock = t.mock.method(policy, 'inWindow', () => false);
  const ci = t.mock.method(policy, 'checkActions', async () => 'ci_failed');
  await scheduler.checkPlatform();
  clock.mock.mockImplementation(() => true);
  automation.platform = false;
  await scheduler.checkPlatform();
  automation.platform = true;
  selfUpdate.enabled = false;
  await scheduler.checkPlatform();
  assert.equal(remote.mock.callCount(), 0);
  selfUpdate.enabled = true;
  await scheduler.checkPlatform();
  assert.equal(Update.automationInfo().outcome, 'ci_failed');
  assert.equal(preflight.mock.callCount(), 0);
  ci.mock.mockImplementation(async () => 'passed');
  await scheduler.checkPlatform();
  assert.deepEqual(ci.mock.calls[1].arguments, [url, selfUpdate.ref, toSha]);
  assert.deepEqual(preflight.mock.calls[0].arguments[0].latest, latest);
  assert.deepEqual(launch.mock.calls[0].arguments[0], { fromSha, toSha, automatic: true });
  for (const status of ['failed', 'rolled_back']) {
    Update.writeState(Update.getPaths().statePath, { status, toSha, automatic: true });
    await scheduler.checkPlatform();
    assert.equal(Update.automationInfo().paused, true);
  }
  assert.equal(launch.mock.callCount(), 1);
});

test('a queued webhook retries after CI, pauses on failure and sends one notification', async t => {
  const app = await Apps.createApp('ci-webhook', 'npm', { url, branch: 'main' });
  t.mock.method(Git, 'remoteHead', async () => toSha);
  const ci = t.mock.method(policy, 'checkActions', async () => 'ci_pending');
  const sync = t.mock.method(Git, 'sync', async () => ({ status: 'failed', error: 'failed activation' }));
  const notify = t.mock.method(policy, 'notifyFailure', async () => {});
  await queries.noteWebhook(app.id, 'push', true);
  await scheduler.syncApp(app.id, true);
  assert.equal(sync.mock.callCount(), 0);
  assert.equal((await queries.getUpdateDiagnostics(app.id)).outcome, 'ci_pending');
  assert.ok((await queries.automaticTargets(false)).some(row => row.app_id === app.id));
  ci.mock.mockImplementation(async () => 'passed');
  await scheduler.syncApp(app.id);
  assert.equal(sync.mock.calls[0].arguments[1].expectedSha, toSha);
  assert.equal((await queries.getAppGitSource(app.id)).auto_update, 0);
  assert.equal((await queries.getUpdateDiagnostics(app.id)).outcome, 'paused');
  assert.equal((await queries.getDeployJob(app.id)).status, 'failed');
  await scheduler.syncApp(app.id);
  assert.equal(sync.mock.callCount(), 1);
  assert.equal(notify.mock.callCount(), 1);
  await queries.setGitAutoUpdate(app.id, true);
  const resumed = await queries.getUpdateDiagnostics(app.id);
  assert.equal(resumed.outcome, null);
  assert.equal(resumed.pending, 0);
  assert.ok(resumed.verified_at);
  await queries.setGitAutoUpdate(app.id, false);
});

test('polling discovers a missed push and skips disabled bindings and unchanged commits', async t => {
  const app = await Apps.createApp('polled', 'npm', { url, branch: 'main' });
  const disabled = await Apps.createApp('disabled', 'npm', { url, autoUpdate: false });
  const remote = t.mock.method(Git, 'remoteHead', async () => toSha);
  t.mock.method(policy, 'checkActions', async () => 'passed');
  const sync = t.mock.method(Git, 'sync', async () => {
    await queries.finishGitSync(app.id, { status: 'success', deployedCommit: toSha });
    return { status: 'success', deployedCommit: toSha };
  });
  assert.deepEqual((await queries.automaticTargets(true)).map(row => row.app_id), [app.id]);
  await scheduler.syncApp(disabled.id);
  assert.equal(remote.mock.callCount(), 0);
  await scheduler.syncApp(app.id);
  await scheduler.syncApp(app.id);
  assert.equal(sync.mock.callCount(), 1);
  assert.equal((await queries.getUpdateDiagnostics(app.id)).outcome, 'current');
});

test('a live platform lock defers automatic pulls before network or file operations', async t => {
  const app = await Apps.createApp('blocked', 'npm', { url });
  const remote = t.mock.method(Git, 'remoteHead', async () => toSha);
  Update.writeState(Update.getPaths().lockPath, { pid: process.pid, startedAt: new Date().toISOString() });
  await scheduler.syncApp(app.id);
  assert.equal(remote.mock.callCount(), 0);
  assert.equal((await queries.getUpdateDiagnostics(app.id)).outcome, 'busy');
});

test('startup and missed-push polling read a real branch and deploy only its approved SHA', async t => {
  const repo = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'poll-source-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const remoteUrl = require('node:url').pathToFileURL(repo).href;
  const git = (...args) => Git.gitExec(['-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args], { cwd: repo });
  await git('init', '-q', '-b', 'release');
  const commit = async value => {
    fs.writeFileSync(path.join(repo, 'index.html'), value);
    await git('add', 'index.html');
    await git('commit', '-qm', value);
    return Git.currentHead(repo);
  };
  const first = await commit('first');
  const app = await Apps.createApp('real-poll', 'http-server');
  await queries.upsertAppGitSource({
    appId: app.id, url: remoteUrl, branch: 'release', autoUpdate: true, webhookSecret: 'test'
  });
  const ci = t.mock.method(policy, 'checkActions', async () => 'passed');
  const initial = await Git.prepareForStart(app, await queries.getAppGitSource(app.id));
  assert.equal(initial.commit, first);
  assert.deepEqual(ci.mock.calls[0].arguments, [remoteUrl, 'release', first]);
  await queries.finishGitSync(app.id, { status: 'success', deployedCommit: first });
  const second = await commit('second');
  ci.mock.mockImplementation(async () => 'ci_pending');
  await scheduler.syncApp(app.id);
  assert.equal(await Git.currentHead(app.path), first);
  assert.equal((await queries.getUpdateDiagnostics(app.id)).outcome, 'ci_pending');
  ci.mock.mockImplementation(async () => 'passed');
  await scheduler.syncApp(app.id);
  assert.deepEqual(ci.mock.calls[2].arguments, [remoteUrl, 'release', second]);
  const staged = await queries.getAppGitSource(app.id);
  assert.equal(staged.deployed_commit, first);
  assert.equal(staged.staged_commit, second);
  assert.equal(Git.rollbackTarget(staged), first);
  assert.equal(fs.readFileSync(path.join(app.path, 'index.html'), 'utf8'), 'second');
  assert.equal((await queries.getUpdateDiagnostics(app.id)).outcome, 'staged');
});

test('a rejected SHA stays quarantined across re-enabling automation until a manual success', async t => {
  const app = await Apps.createApp('quarantine', 'npm', { url });
  t.mock.method(Git, 'remoteHead', async () => toSha);
  t.mock.method(policy, 'checkActions', async () => 'passed');
  const sync = t.mock.method(Git, 'runClaimedSync', async () => {
    const failure = { status: 'failed', error: 'bad release', attemptedCommit: toSha };
    await queries.finishGitSync(app.id, failure);
    return failure;
  });
  await scheduler.syncApp(app.id);
  await queries.setGitAutoUpdate(app.id, true);
  await scheduler.syncApp(app.id, true);
  assert.equal((await queries.getUpdateDiagnostics(app.id)).outcome, 'quarantined');
  assert.equal(sync.mock.callCount(), 1);
  await queries.finishGitSync(app.id, { status: 'success', deployedCommit: toSha });
  assert.equal(await queries.rejectedRevision(app.id), undefined);
  assert.equal((await queries.getUpdateDiagnostics(app.id)).outcome, null);
});

test('quarantine still permits an offline start of the last confirmed checkout', async t => {
  const app = await Apps.createApp('offline-quarantine', 'npm', { url });
  const local = 'a'.repeat(40);
  await queries.finishGitSync(app.id, { status: 'success', deployedCommit: local });
  await queries.rejectRevision(app.id, toSha);
  const source = await queries.getAppGitSource(app.id);
  t.mock.method(Git, 'hasRepo', () => true);
  t.mock.method(Git, 'currentHead', async () => local);
  t.mock.method(Git, 'remoteHead', async () => { throw Error('offline'); });
  assert.equal((await Git.prepareForStart(app, source)).commit, local);
  await assert.rejects(Git.prepareForStart(app, { ...source, deployed_commit: null }), /Cannot verify/);
});

test('a late webhook quarantines, records and reports the actual failed checkout only once', async t => {
  automation.appCI = false;
  const repo = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'late-push-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => Git.gitExec(['-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args], { cwd: repo });
  await git('init', '-q', '-b', 'main');
  const commit = async value => {
    fs.writeFileSync(path.join(repo, 'index.html'), value);
    await git('add', '.');
    await git('commit', '-qm', value);
    return Git.currentHead(repo);
  };
  const stable = await commit('stable');
  const app = await Apps.createApp('late-hook', 'http-server');
  const id = app.id;
  await queries.upsertAppGitSource({ appId: id, url: require('node:url').pathToFileURL(repo).href,
    branch: 'main', autoUpdate: true, webhookSecret: 'test' });
  await Git.prepareForStart(app, await queries.getAppGitSource(id));
  await queries.finishGitSync(id, { status: 'success', deployedCommit: stable });
  await queries.setHealth(id, '/', '200', true, 0);
  const event = await commit('earlier');
  const actual = await commit('latest');
  await queries.setGitRemoteCommit(id, event);
  const notify = t.mock.method(policy, 'notifyFailure', async () => {});
  t.mock.method(Git, 'isProcessRunning', async () => true);
  t.mock.method(require('../../services/process-manager'), 'waitUntilReady', async () => { throw Error('unhealthy'); });
  await scheduler.syncApp(id, true);
  const [history] = await queries.getDeploymentHistory(id);
  assert.equal(history.revision, actual);
  assert.equal((await queries.rejectedRevision(id)).revision, actual);
  assert.equal(notify.mock.calls[0].arguments[0].sha, actual);
  assert.equal(notify.mock.calls[0].arguments[0].deliveryId, history.releaseId);
  await queries.setGitAutoUpdate(id, true);
  await scheduler.syncApp(id);
  assert.equal((await queries.getUpdateDiagnostics(id)).outcome, 'quarantined');
  assert.equal((await queries.getDeploymentHistory(id)).length, 1);
  assert.equal(notify.mock.callCount(), 1);
});

test('a transport failure before checkout does not quarantine the advertised revision', async t => {
  const app = await Apps.createApp('fetch-error', 'http-server', { url });
  t.mock.method(Git, 'remoteHead', async () => toSha);
  t.mock.method(policy, 'checkActions', async () => 'passed');
  t.mock.method(Git, 'ensureRepo', async () => { throw Error('offline'); });
  t.mock.method(Git, 'isProcessRunning', async () => false);
  const notify = t.mock.method(policy, 'notifyFailure', async () => {});
  await scheduler.syncApp(app.id);
  assert.equal(await queries.rejectedRevision(app.id), undefined);
  assert.equal(notify.mock.calls[0].arguments[0].sha, undefined);
  assert.equal((await queries.getDeploymentHistory(app.id))[0].revision, null);
});

test('a delayed successful push and redelivery converge once, keeping the true remote tip', async t => {
  automation.appCI = false;
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'success-hook-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => Git.gitExec(['-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args], { cwd: dir });
  await git('init', '-q', '-b', 'main');
  const commit = async value => {
    fs.writeFileSync(path.join(dir, 'index.html'), value);
    await git('add', '.');
    await git('commit', '-qm', value);
    return Git.currentHead(dir);
  };
  const first = await commit('stable');
  const app = await Apps.createApp('success-hook', 'http-server');
  const id = app.id;
  await queries.upsertAppGitSource({ appId: id, url: require('node:url').pathToFileURL(dir).href,
    branch: 'main', autoUpdate: true, webhookSecret: 'test' });
  await Git.prepareForStart(app, await queries.getAppGitSource(id));
  await queries.finishGitSync(id, { status: 'success', deployedCommit: first });
  const event = await commit('earlier');
  const latest = await commit('current');
  t.mock.method(Git, 'isProcessRunning', async () => true);
  await queries.setGitRemoteCommit(id, event);
  await scheduler.syncApp(id, true);
  await queries.setGitRemoteCommit(id, event);
  await scheduler.syncApp(id, true);
  await scheduler.syncApp(id);
  const source = await queries.getAppGitSource(id);
  assert.equal(source.remote_commit, latest);
  assert.equal(source.deployed_commit, latest);
  assert.equal((await queries.getDeploymentHistory(id)).length, 1);
  assert.equal((await queries.getUpdateDiagnostics(id)).pending, 0);
});

test('an event arriving during a remote lookup remains queued', async t => {
  const { id } = await Apps.createApp('newer-push', 'http-server', { url });
  t.mock.method(Git, 'remoteHead', async () => {
    await queries.setGitRemoteCommit(id, toSha);
    return fromSha;
  });
  const sync = t.mock.method(Git, 'sync', async () => assert.fail('must recheck the newer event'));
  await scheduler.syncApp(id, true);
  assert.equal(sync.mock.callCount(), 0);
  assert.equal((await queries.getAppGitSource(id)).remote_commit, toSha);
  assert.equal((await queries.getUpdateDiagnostics(id)).pending, 1);
});

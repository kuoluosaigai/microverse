const { test, before, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
// setup must load first (no assertions change): preflight()'s deploy-job
// guard (Task 10) reaches src/db at RUNTIME through deploy-jobs, so without
// this helper the preflight tests below would fall back to the repo's real
// data/microverse.sqlite. The temp DB holds no deploy jobs, so the guard
// passes every existing preflight case through to its original verdict.
const { dbReady } = require('../helpers/setup');
const UpdateManager = require('../../services/update-manager');

before(async () => { await dbReady; });
const ProcessManager = require('../../services/process-manager');
const config = require('../../config');

const SHA = 'a'.repeat(40);
const NEW_SHA = 'b'.repeat(40);

function tmpPaths() {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mv-update-'));
  return UpdateManager.getPaths(repoRoot);
}

function makeChild(pid) {
  return { pid };
}

function stubGit(overrides = {}) {
  return mock.method(UpdateManager, 'execFileAsync', async (file, args) => {
    const cmd = args.join(' ');
    if (overrides[cmd]) return overrides[cmd];
    switch (cmd) {
      case 'rev-parse --is-inside-work-tree': return { stdout: 'true\n', stderr: '' };
      case 'rev-parse HEAD': return { stdout: SHA + '\n', stderr: '' };
      case 'log -1 --format=%cI': return { stdout: '2026-11-01T00:00:00+00:00\n', stderr: '' };
      case 'status --porcelain --untracked-files=no': return { stdout: '', stderr: '' };
      case 'rev-parse --is-shallow-repository': return { stdout: 'false\n', stderr: '' };
      default: return { stdout: '', stderr: '' };
    }
  });
}

test('current version is null for a non-git directory', async () => {
  mock.method(UpdateManager, 'execFileAsync', async () => {
    throw new Error('not a git repository');
  });
  try {
    assert.equal(await UpdateManager.getCurrentVersion(), null);
  } finally { mock.reset(); }
});

test('current version reports dirty status', async () => {
  stubGit({ 'status --porcelain --untracked-files=no': { stdout: ' M package.json\n', stderr: '' } });
  try {
    const v = await UpdateManager.getCurrentVersion();
    assert.equal(v.sha, SHA);
    assert.equal(v.shortSha, SHA.slice(0, 7));
    assert.equal(v.dirty, true);
  } finally { mock.reset(); }
});

test('latest version is cached for 10 minutes', async () => {
  const paths = tmpPaths();
  const calls = [];
  mock.method(UpdateManager, 'execFileAsync', async (file, args) => {
    calls.push(args.join(' '));
    return { stdout: `${NEW_SHA}\trefs/heads/main\n`, stderr: '' };
  });
  try {
    const t0 = Date.parse('2026-11-05T00:00:00Z');
    const first = await UpdateManager.getLatestVersion({ now: t0, paths });
    assert.equal(first.sha, NEW_SHA);
    assert.equal(calls.length, 1);
    const second = await UpdateManager.getLatestVersion({ now: t0 + 60_000, paths });
    assert.equal(second.sha, NEW_SHA);
    assert.equal(calls.length, 1);
    await UpdateManager.getLatestVersion({ now: t0 + 11 * 60_000, paths });
    assert.equal(calls.length, 2);
  } finally { mock.reset(); }
});

test('pm2 online requires the configured process to be online', async () => {
  mock.method(ProcessManager, 'pm2Exec', async () => ({
    stdout: JSON.stringify([{ name: config.pm2.instanceName, pm2_env: { status: 'online' } }]),
    stderr: ''
  }));
  try { assert.equal(await UpdateManager.isPm2Online(), true); } finally { mock.reset(); }

  mock.method(ProcessManager, 'pm2Exec', async () => ({
    stdout: JSON.stringify([{ name: config.pm2.instanceName, pm2_env: { status: 'stopped' } }]),
    stderr: ''
  }));
  try { assert.equal(await UpdateManager.isPm2Online(), false); } finally { mock.reset(); }
});

test('preflight rejects a shallow repository', async () => {
  stubGit({
    'rev-parse --is-shallow-repository': { stdout: 'true\n', stderr: '' },
  });
  const orig = config.selfUpdate.enabled;
  config.selfUpdate.enabled = true;
  // The suite must pass on Windows too; the platform gate is covered separately.
  mock.method(UpdateManager, 'isPlatformSupported', () => true);
  mock.method(UpdateManager, 'isPm2Online', async () => true);
  mock.method(UpdateManager, 'isUpdateRunning', () => false);
  mock.method(UpdateManager, 'getLatestVersion', async () => ({ sha: NEW_SHA, shortSha: NEW_SHA.slice(0, 7), checkedAt: new Date().toISOString() }));
  try {
    const r = await UpdateManager.preflight();
    assert.equal(r.ok, false);
    assert.match(r.message, /shallow/);
  } finally { mock.reset(); config.selfUpdate.enabled = orig; }
});

test('preflight returns from/to shas when all checks pass', async () => {
  stubGit();
  const orig = config.selfUpdate.enabled;
  config.selfUpdate.enabled = true;
  // The suite must pass on Windows too; the platform gate is covered separately.
  mock.method(UpdateManager, 'isPlatformSupported', () => true);
  mock.method(UpdateManager, 'isPm2Online', async () => true);
  mock.method(UpdateManager, 'isUpdateRunning', () => false);
  mock.method(UpdateManager, 'getLatestVersion', async () => ({ sha: NEW_SHA, shortSha: NEW_SHA.slice(0, 7), checkedAt: new Date().toISOString() }));
  try {
    const r = await UpdateManager.preflight();
    assert.deepEqual(r, { ok: true, fromSha: SHA, toSha: NEW_SHA });
  } finally { mock.reset(); config.selfUpdate.enabled = orig; }
});

test('startUpdate claims the lock and spawns the runner with from/to shas', async () => {
  const paths = tmpPaths();
  const child = makeChild(4242);
  const calls = [];
  mock.method(UpdateManager, 'spawnDetached', (file, args, options) => {
    calls.push({ file, args, options });
    return child;
  });
  try {
    const r = await UpdateManager.startUpdate({ fromSha: SHA, toSha: NEW_SHA, paths });
    assert.deepEqual(r, { ok: true, pid: 4242 });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, process.execPath);
    assert.deepEqual(calls[0].args.slice(-4), ['--from', SHA, '--to', NEW_SHA]);
    assert.equal(calls[0].options.cwd, paths.repoRoot);
    assert.equal(path.basename(calls[0].args[0]), 'launch-update.js');

    const lock = JSON.parse(fs.readFileSync(paths.lockPath, 'utf8'));
    assert.equal(lock.pid, 4242);
    const state = UpdateManager.readState(paths.statePath);
    assert.equal(state.status, 'running');
    assert.equal(state.pid, 4242);
    assert.equal(state.fromSha, SHA);
    assert.equal(state.toSha, NEW_SHA);
  } finally { mock.reset(); }
});

test('startUpdate rejects an invalid sha without locking or spawning', async () => {
  const paths = tmpPaths();
  let spawns = 0;
  mock.method(UpdateManager, 'spawnDetached', () => { spawns += 1; return makeChild(1); });
  try {
    const r = await UpdateManager.startUpdate({ fromSha: 'not-a-sha', toSha: NEW_SHA, paths });
    assert.deepEqual(r, { ok: false, httpStatus: 400, message: 'Invalid SHA' });
    assert.equal(spawns, 0);
    assert.equal(fs.existsSync(paths.lockPath), false);
    assert.equal(fs.existsSync(paths.statePath), false);
  } finally { mock.reset(); }
});

test('startUpdate returns 409 when a live run holds the lock', async () => {
  const paths = tmpPaths();
  fs.writeFileSync(paths.lockPath, JSON.stringify({
    pid: process.pid, startedAt: new Date().toISOString()
  }));
  let spawns = 0;
  mock.method(UpdateManager, 'isPidAlive', () => true);
  mock.method(UpdateManager, 'spawnDetached', () => { spawns += 1; return makeChild(1); });
  try {
    const r = await UpdateManager.startUpdate({ fromSha: SHA, toSha: NEW_SHA, paths });
    assert.deepEqual(r, { ok: false, httpStatus: 409, message: '已有更新正在进行' });
    assert.equal(spawns, 0);
    assert.equal(fs.existsSync(paths.statePath), false);
    assert.equal(JSON.parse(fs.readFileSync(paths.lockPath, 'utf8')).pid, process.pid);
  } finally { mock.reset(); }
});

test('startUpdate preempts a stale lock once', async () => {
  const paths = tmpPaths();
  fs.writeFileSync(paths.lockPath, JSON.stringify({
    pid: 999999, startedAt: new Date().toISOString()
  }));
  mock.method(UpdateManager, 'isPidAlive', () => false);
  mock.method(UpdateManager, 'spawnDetached', () => makeChild(5151));
  try {
    const r = await UpdateManager.startUpdate({ fromSha: SHA, toSha: NEW_SHA, paths });
    assert.deepEqual(r, { ok: true, pid: 5151 });
    assert.equal(JSON.parse(fs.readFileSync(paths.lockPath, 'utf8')).pid, 5151);
  } finally { mock.reset(); }
});

test('startUpdate records a failed state and drops the lock when the spawn errors', async () => {
  const paths = tmpPaths();
  mock.method(UpdateManager, 'spawnDetached', async () => { throw new Error('boom'); });
  try {
    const r = await UpdateManager.startUpdate({ fromSha: SHA, toSha: NEW_SHA, paths });
    assert.equal(r.ok, false);
    assert.equal(r.httpStatus, 500);

    const state = UpdateManager.readState(paths.statePath);
    assert.equal(state.status, 'failed');
    assert.equal(state.step, 'queued');
    assert.equal(state.error, 'boom');
    assert.ok(state.finishedAt);
    assert.equal(fs.existsSync(paths.lockPath), false);
  } finally { mock.reset(); }
});

test('startUpdate fails cleanly when the spawned child has no pid', async () => {
  const paths = tmpPaths();
  mock.method(UpdateManager, 'spawnDetached', () => makeChild(undefined));
  try {
    const r = await UpdateManager.startUpdate({ fromSha: SHA, toSha: NEW_SHA, paths });
    assert.deepEqual(r, { ok: false, httpStatus: 500, message: '无法启动更新进程' });

    const state = UpdateManager.readState(paths.statePath);
    assert.equal(state.status, 'failed');
    assert.equal(state.error, '无法启动更新进程');
    assert.ok(state.finishedAt);
    assert.equal(fs.existsSync(paths.lockPath), false);
  } finally { mock.reset(); }
});

test('version info disables updates when the checkout is not a git repo', async () => {
  const orig = config.selfUpdate.enabled;
  config.selfUpdate.enabled = true;
  mock.method(UpdateManager, 'getCurrentVersion', async () => null);
  mock.method(UpdateManager, 'getLatestVersion', async () => ({
    sha: NEW_SHA, shortSha: NEW_SHA.slice(0, 7), checkedAt: new Date().toISOString()
  }));
  mock.method(UpdateManager, 'isPlatformSupported', () => true);
  mock.method(UpdateManager, 'isPm2Online', async () => true);
  mock.method(UpdateManager, 'getIncompleteUpdate', () => null);
  try {
    const info = await UpdateManager.getVersionInfo();
    assert.equal(info.current, null);
    assert.equal(info.updateEnabled, false);
    assert.equal(info.incomplete, null);
  } finally { mock.reset(); config.selfUpdate.enabled = orig; }
});

test('getIncompleteUpdate returns null when there is no state', () => {
  assert.equal(UpdateManager.getIncompleteUpdate({ paths: tmpPaths() }), null);
});

test('getIncompleteUpdate returns null for a terminal state', () => {
  const paths = tmpPaths();
  UpdateManager.writeState(paths.statePath, {
    status: 'success', step: 'cleanup', pid: 999999,
    startedAt: '2026-11-05T00:00:00.000Z', fromSha: SHA, toSha: NEW_SHA
  });
  assert.equal(UpdateManager.getIncompleteUpdate({ paths }), null);
});

test('getIncompleteUpdate returns null when the running pid is alive', () => {
  const paths = tmpPaths();
  UpdateManager.writeState(paths.statePath, {
    status: 'running', step: 'build', pid: process.pid,
    startedAt: '2026-11-05T00:00:00.000Z', fromSha: SHA, toSha: NEW_SHA
  });
  assert.equal(UpdateManager.getIncompleteUpdate({ paths }), null);
});

test('getIncompleteUpdate reports the step of a dead-pid running state', () => {
  const paths = tmpPaths();
  UpdateManager.writeState(paths.statePath, {
    status: 'running', step: 'build', pid: 999999,
    startedAt: '2026-11-05T00:00:00.000Z', fromSha: SHA, toSha: NEW_SHA
  });
  mock.method(UpdateManager, 'isPidAlive', () => false);
  try {
    assert.deepEqual(UpdateManager.getIncompleteUpdate({ paths }), {
      step: 'build',
      startedAt: '2026-11-05T00:00:00.000Z',
      fromSha: SHA,
      toSha: NEW_SHA
    });
  } finally { mock.reset(); }
});

test('isUpdateRunning detects a live running state without a lock file', () => {
  const paths = tmpPaths();
  UpdateManager.writeState(paths.statePath, {
    status: 'running', step: 'install', pid: 4242,
    startedAt: new Date().toISOString(), fromSha: SHA, toSha: NEW_SHA
  });
  mock.method(UpdateManager, 'getPaths', () => paths);
  mock.method(UpdateManager, 'isPidAlive', () => true);
  try {
    assert.equal(fs.existsSync(paths.lockPath), false);
    assert.equal(UpdateManager.isUpdateRunning(), true);
  } finally { mock.reset(); }
});

test('preflight allows a repair run when an interrupted update left the same sha', async () => {
  stubGit();
  const orig = config.selfUpdate.enabled;
  config.selfUpdate.enabled = true;
  mock.method(UpdateManager, 'isPlatformSupported', () => true);
  mock.method(UpdateManager, 'isPm2Online', async () => true);
  mock.method(UpdateManager, 'isUpdateRunning', () => false);
  mock.method(UpdateManager, 'getLatestVersion', async () => ({
    sha: SHA, shortSha: SHA.slice(0, 7), checkedAt: new Date().toISOString()
  }));
  mock.method(UpdateManager, 'getIncompleteUpdate', () => ({
    step: 'build', startedAt: '2026-11-05T00:00:00.000Z', fromSha: SHA, toSha: SHA
  }));
  try {
    const r = await UpdateManager.preflight();
    assert.deepEqual(r, { ok: true, fromSha: SHA, toSha: SHA });
  } finally { mock.reset(); config.selfUpdate.enabled = orig; }
});

test('preflight rejects an up-to-date checkout that was not interrupted', async () => {
  stubGit();
  const orig = config.selfUpdate.enabled;
  config.selfUpdate.enabled = true;
  mock.method(UpdateManager, 'isPlatformSupported', () => true);
  mock.method(UpdateManager, 'isPm2Online', async () => true);
  mock.method(UpdateManager, 'isUpdateRunning', () => false);
  mock.method(UpdateManager, 'getLatestVersion', async () => ({
    sha: SHA, shortSha: SHA.slice(0, 7), checkedAt: new Date().toISOString()
  }));
  mock.method(UpdateManager, 'getIncompleteUpdate', () => null);
  try {
    const r = await UpdateManager.preflight();
    assert.deepEqual(r, { ok: false, httpStatus: 400, message: '已经是最新版本' });
  } finally { mock.reset(); config.selfUpdate.enabled = orig; }
});

test('claimLock refuses a fresh unparsable lock', () => {
  const paths = tmpPaths();
  fs.writeFileSync(paths.lockPath, '');
  const r = UpdateManager.claimLock(paths, new Date().toISOString());
  assert.deepEqual(r, { ok: false, httpStatus: 409, message: '已有更新正在进行' });
  assert.equal(fs.readFileSync(paths.lockPath, 'utf8'), '');
});

test('claimLock preempts an unparsable lock older than two hours', () => {
  const paths = tmpPaths();
  fs.writeFileSync(paths.lockPath, '');
  const old = new Date(Date.now() - 3 * 60 * 60 * 1000);
  fs.utimesSync(paths.lockPath, old, old);
  const r = UpdateManager.claimLock(paths, new Date().toISOString());
  assert.deepEqual(r, { ok: true });
  const lock = JSON.parse(fs.readFileSync(paths.lockPath, 'utf8'));
  assert.equal(lock.pid, process.pid);
});

test('a Linux zombie cannot keep the update lock live or hide interrupted work', { skip: process.platform !== 'linux' }, async t => {
  const paths = tmpPaths();
  const record = { pid: process.pid, step: 'reload', status: 'running', startedAt: new Date().toISOString() };
  UpdateManager.writeState(paths.statePath, record);
  UpdateManager.writeState(paths.lockPath, record);
  t.mock.method(UpdateManager, 'getPaths', () => paths);
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => file === '/proc/' + process.pid + '/stat'
    ? process.pid + ' (worker ) detached) Z 1 1' : read(file, ...args));
  assert.equal(UpdateManager.isUpdateRunning(), false);
  assert.equal(UpdateManager.getIncompleteUpdate().step, 'reload');
  assert.equal((await UpdateManager.getUpdateStatus()).state.status, 'failed');
  assert.equal(UpdateManager.claimLock(paths, new Date().toISOString()).ok, true);
});

test('launcher exits before the final PID takes ownership and is outside the worker tree', { skip: process.platform === 'win32' }, async () => {
  const paths = tmpPaths();
  const dir = path.join(paths.repoRoot, 'scripts');
  const report = path.join(paths.repoRoot, 'report.json');
  fs.mkdirSync(dir);
  fs.copyFileSync(path.resolve(__dirname, '../../../../scripts/launch-update.js'), path.join(dir, 'launch-update.js'));
  fs.writeFileSync(path.join(dir, 'self-update.js'), `
    const fs = require('node:fs');
    let attempts = 0;
    const timer = setInterval(() => {
      if (++attempts > 200) process.exit(1);
      const lock = JSON.parse(fs.readFileSync('data/update.lock'));
      if (lock.pid !== process.pid) return;
      clearInterval(timer);
      // The parent polls for existence. Publish the completed JSON atomically
      // so a busy machine cannot expose the empty file between open and write.
      fs.writeFileSync('report.tmp', JSON.stringify([process.pid, process.ppid, process.argv.slice(2)]));
      fs.renameSync('report.tmp', 'report.json');
    }, 25);
  `);
  const started = await UpdateManager.startUpdate({ fromSha: SHA, toSha: NEW_SHA, paths, automatic: true });
  assert.equal(started.ok, true);
  for (let i = 0; i < 200 && !fs.existsSync(report); i++) await new Promise(resolve => setTimeout(resolve, 25));
  const [pid, parent, argv] = JSON.parse(fs.readFileSync(report));
  assert.equal(pid, started.pid);
  assert.notEqual(parent, process.pid);
  assert.deepEqual(argv, ['--handoff', '--automatic', '--from', SHA, '--to', NEW_SHA]);
});

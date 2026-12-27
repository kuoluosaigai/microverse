const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { init, queries } = require('../helpers/setup');
const { dbRun } = require('../../db');
const config = require('../../config');
const Apps = require('../../services/app-manager');
const BG = require('../../services/blue-green');
const progress = require('../../services/release-progress');
const state = require('../../services/gateway-state');
const PM = require('../../services/process-manager');
const { observe } = require('../../services/release-observer');
const { start } = require('../../../../scripts/release-gateway');
const { FrameBoundary } = require('../../../../scripts/gateway-sockets');
const { snapshot } = require('../../services/scheduled-backups');
const { storageDir } = require('../../services/app-storage');

before(async () => { await init(); });

async function fixture(t, name) {
  const app = await Apps.createApp(name, 'http-server', { url: 'https://github.com/test/' + name });
  const dirs = BG.directories(app);
  await fs.mkdir(dirs.green);
  const ports = [];
  const codes = [200, 204];
  for (const i of [0, 1, 2]) {
    const server = http.createServer((req, res) => res.writeHead(codes[i]).end()).listen(0, '127.0.0.1');
    await once(server, 'listening');
    ports.push(server.address().port);
    if (i === 2) await new Promise(resolve => server.close(resolve));
    else t.after(() => server.close());
  }
  const id = app.id;
  await queries.setHealth(id, '/', '200,204', true, 1);
  await queries.reservePort(id, ports[2]);
  await queries.reserveSlot(id, dirs.blue, ports[0]);
  await queries.reserveSlot(id, dirs.green, ports[1]);
  await queries.updateAppStatus('running', id);
  await queries.finishGitSync(id, { status: 'success', deployedCommit: 'a'.repeat(40) });
  const fresh = await queries.getAppById(id);
  const epoch = await state.create(config.database.path, id);
  const gateway = start(config.database.path, id, fresh.port, epoch);
  await once(gateway, 'listening');
  t.after(() => gateway.close());
  const read = async () => (await fetch('http://127.0.0.1:' + fresh.port, {
    headers: { Connection: 'close' }, signal: AbortSignal.timeout(4000)
  })).status;
  return { id, app: fresh, dirs, read, codes };
}

test('a cached route survives contention but not a switch, stop or later port reuse', async t => {
  const { id, dirs, read, app } = await fixture(t, 'cache');
  assert.equal(await read(), 200);
  await dbRun('BEGIN EXCLUSIVE');
  try {
    assert.equal(await read(), 200);
    // Outlive the normal cache lifetime under a real exclusive lock.
    await new Promise(resolve => setTimeout(resolve, 2200));
    assert.equal(await read(), 200);
  } finally { await dbRun('ROLLBACK'); }
  await queries.claimGitSync(id);
  await progress.preview(app, dirs.green, 'b'.repeat(40));
  assert.equal(await read(), 204);
  assert.equal((await queries.getAppGitSource(id)).deployed_commit[0], 'a');
  await state.remove(config.database.path, id);
  await assert.rejects(read());
  await state.create(config.database.path, id);
  await assert.rejects(read());
});

test('isolated probe errors do not trigger rollback, sustained ones do', async () => {
  for (const [values, expected] of [[[true, false, true, true], true], [[false, false, false], false]]) {
    const result = await observe(async () => values.shift(), Date.now(), 3, async () => {});
    assert.equal(result, expected);
    assert.equal(values.length, 0);
  }
});

for (const oldHealthy of [true, false]) {
  test('reconcile an interrupted observation with previous release healthy=' + oldHealthy, async t => {
    const { app, id, dirs, read, codes } = await fixture(t, oldHealthy ? 'alive' : 'offline');
    const job = { app_id: id, pid: 777777 };
    await queries.claimDeployJob({ appId: id, kind: 'pull', pid: job.pid, staleMs: 50000 });
    await queries.claimGitSync(id);
    await progress.begin(app, await queries.getAppGitSource(id), dirs.green);
    const sha = 'b'.repeat(40);
    await progress.phase(id, 'observing', { sha, deadline: Date.now() + 1000 });
    await progress.preview(app, dirs.green, sha);
    assert.equal(await read(), 204);
    codes[1] = 503;
    if (!oldHealthy) codes[0] = 503;
    await queries.finishDeployJob(id, { pid: job.pid, status: 'failed' });
    const deleted = [];
    t.mock.method(PM, 'getAllProcessStatus', async () => [{ name: app.name + '.green' }, { name: app.name + '.blue' }]);
    t.mock.method(PM, 'deleteProcess', async name => deleted.push(name));
    // A stale task may share a worker PID with a newer release. It must
    // not change the route or retire either process.
    const { job_token } = await progress.current(id);
    await dbRun("UPDATE release_progress SET job_token='different' WHERE app_id=?", [id]);
    await BG.recoverInterrupted(job);
    assert.equal((await progress.current(id)).phase, 'observing');
    assert.deepEqual(deleted, []);
    assert.equal((await queries.getAppGitSource(id)).pending_restart, sha);
    await dbRun('UPDATE release_progress SET job_token=? WHERE app_id=?', [job_token, id]);
    await BG.recoverInterrupted(job);
    const binding = await queries.getAppGitSource(id);
    assert.equal(binding.auto_update, 0);
    assert.equal(binding.last_status, 'failed');
    assert.equal(binding.deployed_commit, 'a'.repeat(40));
    assert.equal(await read(), oldHealthy ? 200 : 503);
    assert.deepEqual(deleted, oldHealthy ? [app.name + '.green'] : []);
    assert.equal((await progress.current(id)).phase, oldHealthy ? 'reverted' : 'blocked');
    assert.equal((await queries.getDeploymentHistory(id))[0].revision, sha);
  });
}

test('a queued backup resolves the current checkout and links measured release history to the actual ZIP', async t => {
  const { id, app, dirs } = await fixture(t, 'archives');
  const old = { ...config.deployment };
  t.after(() => Object.assign(config.deployment, old));
  const root = path.join(path.dirname(config.database.path), 'archive-store');
  Object.assign(config.deployment, { backupDir: root, backupKeep: 1, backupHours: 1 });
  await fs.writeFile(path.join(dirs.blue, 'index.html'), 'old');
  await fs.writeFile(path.join(dirs.green, 'index.html'), 'live');
  const sha = 'e'.repeat(40);
  await queries.claimDeployJob({ appId: id, kind: 'pull', pid: process.pid, staleMs: 50000 });
  await queries.claimGitSync(id);
  await queries.insertMetrics([{ name: app.name, cpu: 12, memory: 65536, ts: Date.now() + 1, uptimeMs: 100 }]);
  await queries.finishGitSync(id, { status: 'success', deployedCommit: sha, promotePath: dirs.green });
  await queries.finishDeployJob(id, { status: 'succeeded', pid: process.pid });
  const now = Date.now();
  await snapshot(app, now);
  const dir = await storageDir(root, app);
  const zip = new (require('adm-zip'))(path.join(dir, 'microverse-' + now + '.zip'));
  assert.equal(zip.readAsText('files/index.html'), 'live');
  assert.equal(JSON.parse(zip.readAsText('microverse-manifest.json')).revision, sha);
  const [entry] = await queries.getDeploymentHistory(id);
  assert.equal(entry.backupAt, now);
  assert.equal(entry.peakCpu, 12);
  assert.equal(entry.peakMemory, 65536);
  assert.ok(entry.durationMs >= 0);
  await queries.finishGitSync(id, { status: 'success', deployedCommit: 'c'.repeat(40), promotePath: dirs.blue });
  await snapshot(id, now + 3600000);
  assert.equal((await queries.getDeploymentHistory(id))[0].backupAt, null);
});

test('only send WebSocket restart frames at a complete frame boundary', () => {
  const reader = new FrameBoundary();
  const header = Buffer.from('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\n');
  reader.accept(header.subarray(0, 5));
  reader.accept(header.subarray(5));
  assert.ok(reader.safe);
  reader.accept(Buffer.from([0x81, 126, 0]));
  assert.ok(!reader.safe);
  reader.accept(Buffer.concat([Buffer.from([130]), Buffer.alloc(129)]));
  assert.ok(!reader.safe);
  reader.accept(Buffer.alloc(1));
  assert.ok(reader.safe);
  reader.accept(Buffer.from([0x88, 0]));
  assert.ok(!reader.safe);
});

for (const phase of ['observing', 'draining']) {
  test('recover a committed release after exit during ' + phase + ' without false history', async t => {
    const { app, id, dirs, read } = await fixture(t, 'committed-' + phase);
    await queries.claimDeployJob({ appId: id, kind: 'pull', pid: 777777, staleMs: 60000 });
    await queries.claimGitSync(id);
    await progress.begin(app, await queries.getAppGitSource(id), dirs.green);
    const sha = 'd'.repeat(40);
    await progress.phase(id, 'observing', { sha });
    await progress.preview(app, dirs.green, sha);
    await queries.finishGitSync(id, { status: 'success', deployedCommit: sha, promotePath: dirs.green });
    if (phase === 'draining') {
      await progress.phase(id, phase);
      await queries.setGitRemoteCommit(id, 'e'.repeat(40));
      await queries.markGitUpdateAvailable(id);
    }
    const removed = [];
    t.mock.method(PM, 'getAllProcessStatus', async () => [{ name: app.name + '.blue', pid: 123 }]);
    t.mock.method(PM, 'deleteProcess', async name => removed.push(name));
    const jobs = require('../../services/deploy-jobs');
    await jobs.reconcileOnBoot({ isPidAlive: () => false, onInterrupted: BG.recoverInterrupted });
    assert.equal(await read(), 204);
    assert.deepEqual(removed, [app.name + '.blue']);
    assert.equal((await queries.getAppGitSource(id)).auto_update, 1);
    assert.equal((await queries.getDeployJob(id)).status, 'succeeded');
    if (phase === 'draining') assert.equal((await queries.getUpdateDiagnostics(id)).pending, 1);
    assert.equal((await progress.current(id)).phase, 'healthy');
    assert.deepEqual((await queries.getDeploymentHistory(id)).map(r => r.status), ['succeeded']);
  });
}

test('retirement failures are visible, survive a restart and never delete a reused slot', async t => {
  const { app, id, dirs } = await fixture(t, 'retire');
  const cleanup = require('../../services/release-cleanup');
  const ops = require('../../services/operations');
  const pending = async () => (await ops.report()).items.some(x => x.code === 'cleanup_pending' && x.appId === id);
  await progress.begin(app, await queries.getAppGitSource(id), dirs.green);
  const removed = [];
  let pid = 701, fail = true;
  t.mock.method(PM, 'getAllProcessStatus', async () => [{ name: app.name + '.green', pid }]);
  t.mock.method(PM, 'deleteProcess', async name => {
    if (fail) throw Error('Simulated deletion failure');
    assert.equal(await queries.claimGitSync(id, 1000), false);
    assert.equal(await queries.claimDeployJob({ appId: id, kind: 'pull', pid: 2, staleMs: 60000 }), false);
    removed.push(name);
  });
  await cleanup.retire(app, dirs.green);
  assert.ok(await pending());
  fail = false;
  await dbRun('UPDATE release_cleanup SET owner=878787 WHERE app_id=?', [id]);
  const retry = () => cleanup.retry(Date.now() + 1000000);
  await Promise.all([retry(), retry()]);
  assert.deepEqual(removed, ['retire.green']);
  assert.ok(!await pending());
  fail = true;
  await cleanup.retire(app, dirs.green);
  fail = false;
  pid++;
  await retry();
  assert.ok(await pending());
  const generation = (await progress.current(id)).started;
  assert.ok(await queries.claimGitSync(id, 60000));
  const blocked = await BG.deploy(app, await queries.getAppGitSource(id));
  assert.equal(blocked.step, 'cleanup');
  assert.equal((await progress.current(id)).started, generation);
  assert.ok(await pending());
  await queries.finishGitSync(id, { status: 'success', deployedCommit: 'b'.repeat(40), promotePath: dirs.green });
  await retry();
  assert.ok(!await pending());
  assert.deepEqual(removed, ['retire.green']);
});

test('configured capacity reserve prevents launch and captures preflight data', async t => {
  const { app, id } = await fixture(t, 'reserve');
  const old = config.deployment.reserveDisk;
  t.after(() => { config.deployment.reserveDisk = old; });
  config.deployment.reserveDisk = Number.MAX_SAFE_INTEGER;
  await queries.claimGitSync(id);
  const binding = await queries.getAppGitSource(id);
  const result = await BG.deploy(app, binding);
  assert.equal(result.step, 'capacity');
  const row = (await progress.summary()).find(entry => entry.id === id);
  assert.equal(row.trace.capacity.blocked, true);
  assert.ok(row.trace.stages[0].end);
  assert.equal((await queries.getAppById(id)).path, app.path);
});

for (const phase of ['observing', 'reverted', 'blocked']) {
  test('a committed failure followed by a crash at ' + phase + ' keeps one outcome', async t => {
    const { app, id, dirs, read } = await fixture(t, 'failure-' + phase);
    await queries.claimDeployJob({ appId: id, kind: 'pull', pid: 733331, staleMs: 60000 });
    await queries.claimGitSync(id, 60000, true);
    const source = await queries.getAppGitSource(id);
    await progress.begin(app, source, dirs.green);
    const sha = 'e'.repeat(40);
    await progress.phase(id, 'observing', { sha });
    await progress.preview(app, dirs.green, sha);
    const restored = phase !== 'blocked';
    await queries.finishGitSync(id, { status: 'failed', error: 'Candidate failed', attemptedCommit: sha,
      recovered: restored, pauseUpdates: true, promotePath: restored ? app.path : null });
    if (phase !== 'observing') await progress.phase(id, phase, { final: true });
    const removed = [];
    t.mock.method(PM, 'getAllProcessStatus', async () => [{ name: app.name + '.green', pid: 7 }]);
    t.mock.method(PM, 'deleteProcess', async name => removed.push(name));
    const jobs = require('../../services/deploy-jobs');
    const boot = () => jobs.reconcileOnBoot({ isPidAlive: () => false, onInterrupted: BG.recoverInterrupted });
    await boot();
    assert.equal((await boot()).converged, 0);
    assert.equal(await read(), restored ? 200 : 204);
    assert.deepEqual(removed, restored ? [app.name + '.green'] : []);
    const history = await queries.getDeploymentHistory(id);
    assert.equal(history.length, 1);
    assert.equal(history[0].releaseId, source.release_id);
    assert.equal(history[0].phase, restored ? 'reverted' : 'blocked');
    assert.equal(history[0].revision, sha);
    assert.equal((await queries.getDeployJob(id)).message, 'Candidate failed');
    assert.equal((await queries.getAppGitSource(id)).last_error, 'Candidate failed');
    assert.equal((await queries.rejectedRevision(id)).revision, sha);
  });
}

test('incomplete capacity samples warn by default and cannot satisfy a disk reserve', async t => {
  const { app } = await fixture(t, 'partial-estimate');
  const { capacity, footprint } = require('../../services/release-capacity');
  const old = config.deployment.reserveDisk;
  t.after(() => { config.deployment.reserveDisk = old; });
  await fs.writeFile(path.join(app.path, 'one'), '1');
  await fs.writeFile(path.join(app.path, 'two'), '2');
  assert.equal((await footprint(app.path, 1)).partial, true);
  t.mock.method(fs, 'opendir', async () => { throw new Error('cannot read directory'); });
  config.deployment.reserveDisk = 0;
  const estimate = await capacity(app);
  assert.equal(estimate.partial, true);
  assert.equal(estimate.warning, true);
  assert.equal(estimate.blocked, false);
  config.deployment.reserveDisk = 1;
  assert.equal((await capacity(app)).blocked, true);
});

test('install and build headroom is checked again and stored with the right release', async t => {
  const { app, id, dirs } = await fixture(t, 'headroom');
  const { capacity, track } = require('../../services/release-capacity');
  const old = config.deployment.reserveDisk;
  t.after(() => { config.deployment.reserveDisk = old; });
  config.deployment.reserveDisk = 128;
  let free = 500;
  t.mock.method(fs, 'statfs', async () => ({ bavail: free, bsize: 1024 ** 2 }));
  const begin = async () => {
    assert.ok(await queries.claimGitSync(id, 60000, true));
    const source = await queries.getAppGitSource(id);
    await progress.begin(app, source, dirs.green);
    const trace = track(id, source.release_id);
    await trace.check(app);
    return trace;
  };
  const first = await begin();
  first.mark('install');
  free = 300;
  await first.checkpoint('install');
  await first.finish();
  await queries.finishGitSync(id, { status: 'success', deployedCommit: 'd'.repeat(40) });
  await progress.phase(id, 'healthy', { final: true });
  const estimate = await capacity(app);
  assert.equal(estimate.recentMb, 200);
  assert.equal(estimate.blocked, true);
  free = 500;
  const second = await begin();
  second.mark('build');
  free = 100;
  await assert.rejects(second.checkpoint('build'), { code: 'CAPACITY' });
  await second.finish();
  await progress.phase(id, 'failed', { final: true });
  await queries.finishGitSync(id, { status: 'failed', error: 'low space' });
  const [latest, earlier] = await queries.getDeploymentHistory(id);
  assert.notEqual(latest.releaseId, earlier.releaseId);
  assert.equal(earlier.trace.diskDropMb, 200);
  assert.equal(latest.trace.capacity.stoppedAfter, 'build');
  assert.equal(latest.trace.stages.at(-1).freeDiskMb, 100);
  assert.equal(await queries.rejectedRevision(id), undefined);
});

test('a failed recovery callback is retried once under a durable job lease', async t => {
  const jobs = require('../../services/deploy-jobs');
  const { id } = await fixture(t, 'recovery-lease');
  const claim = () => queries.claimDeployJob({ appId: id, kind: 'pull', pid: 777777, staleMs: 30000 });
  await claim();
  let attempts = 0;
  const tick = () => jobs.reconcileOnBoot({ periodic: true, isPidAlive: pid => pid === process.pid,
    onInterrupted: async () => {
      attempts++;
      assert.equal(await claim(), false);
      if (attempts === 1) throw Error('temporary outage');
    } });
  await tick();
  assert.equal((await queries.getDeployJob(id)).recovery_pid, 0);
  await Promise.all([tick(), tick()]);
  await tick();
  assert.equal(attempts, 2);
  assert.equal((await queries.getDeployJob(id)).recovery_pid, null);
  assert.equal(await claim(), true);
  await queries.finishDeployJob(id, { pid: 777777, status: 'failed' });
});

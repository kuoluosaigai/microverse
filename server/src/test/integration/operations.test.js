const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
process.env.MAX_FILE_SIZE = '1048576';
process.env.MAX_RESTORE_SIZE = '2097152';
const { adminAgent, queries } = require('../helpers/setup');
const AppManager = require('../../services/app-manager');
const sampler = require('../../services/metrics-sampler');
const { deployment } = require('../../config');
const { storageDir } = require('../../services/app-storage');
const { snapshot } = require('../../services/scheduled-backups');

let agent;
before(async () => { agent = await adminAgent(); });

test('an archive larger than ordinary uploads fits the dedicated restore limit', async () => {
  const app = await AppManager.createApp('large-backup', 'npm');
  const content = randomBytes(768 * 1024);
  for (const name of ['a.bin', 'b.bin']) fs.writeFileSync(path.join(app.path, name), content);
  const url = '/api/apps/' + app.id;
  const { body: { data } } = await agent.get(url + '/backup-size').expect(200);
  const bk = await agent.get(url + '/backup').responseType('blob').expect(200);
  assert.equal(data.compressed, bk.body.length);
  assert.ok(data.fits && data.compressed > deployment.maxFileSize);
  assert.ok(data.extracted > content.length * 2);
  await agent.delete(url + '?deleteFiles=true').expect(200);
  const response = await agent.post('/api/apps/restore').attach('file', bk.body, 'backup.zip').expect(201);
  const restored = await queries.getAppById(response.body.data.id);
  for (const name of ['a.bin', 'b.bin']) assert.deepEqual(fs.readFileSync(path.join(restored.path, name)), content);
  const oversized = await agent.post('/api/apps/restore')
    .attach('file', Buffer.alloc(deployment.restoreLimit), 'too-big.zip').expect(400);
  assert.match(oversized.body.error.message, /MAX_RESTORE_SIZE/);
});

test('private scheduled backups rotate after success only, excluding environment files', async t => {
  const app = await AppManager.createApp('scheduled', 'npm');
  const original = { ...deployment };
  t.after(() => Object.assign(deployment, original));
  const base = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'scheduled-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  deployment.backupDir = path.join(base, 'backups');
  deployment.backupKeep = 1;
  const dir = await storageDir(deployment.backupDir, app);
  await assert.rejects(storageDir(app.path, app), /outside/);
  const runtime = await storageDir(path.join(base, 'runtime'), app);
  assert.notEqual(dir, runtime);
  fs.writeFileSync(path.join(app.path, '.env'), 'SECRET=secret');
  fs.writeFileSync(path.join(dir, 'manual.zip'), 'untouched');
  const now = Date.now();
  const tomorrow = now + 86400000;
  await snapshot(app, now);
  await snapshot(app, now + 1000);
  const first = 'microverse-' + now + '.zip';
  assert.deepEqual(fs.readdirSync(dir).sort(), ['manual.zip', first]);
  const zip = new (require('adm-zip'))(path.join(dir, first));
  assert.ok(!zip.getEntry('files/.env'));
  deployment.extractLimit = 1;
  await assert.rejects(snapshot(app, tomorrow), /capacity/);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['manual.zip', first]);
  deployment.extractLimit = original.extractLimit;
  await snapshot(app, tomorrow);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['manual.zip', 'microverse-' + tomorrow + '.zip']);
});

test('ongoing checks expose failure and recovery without changing lifecycle intent', async t => {
  let code = 503;
  const server = http.createServer((req, res) => res.writeHead(code).end()).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const { id, name } = await AppManager.createApp('monitored', 'npm');
  await queries.updateApp({ id, port: server.address().port, status: 'running' });
  await queries.setHealth(id, '/readyz', '204');
  await queries.observeProcesses(Date.now(), [name]);
  const url = '/api/apps/' + id;
  for (code of [503, 204]) {
    await sampler.checkHealth(new Set([name]));
    const { body: { data } } = await agent.get(url).expect(200);
    assert.equal(data.status, 'running');
    assert.equal(data.httpHealth.ok, code === 204);
    assert.equal(data.httpHealth.detail, String(code));
  }
  await queries.setHealth(id, null, null);
  assert.equal((await queries.getObservation(id)).checked_at, null);
});

test('deployment history returns only the thirty most recent launches', async () => {
  const { id } = await AppManager.createApp('history', 'npm');
  const pid = process.pid;
  for (let i = 0; i < 32; i++) {
    await queries.claimDeployJob({ appId: id, kind: 'start', pid, staleMs: 60000 });
    await queries.finishDeployJob(id, { pid, status: 'failed', message: 'error ' + i });
  }
  const { body: { data } } = await agent.get('/api/apps/' + id + '/history').expect(200);
  assert.equal(data.length, 30);
  assert.equal(data[0].message, 'error 31');
  assert.equal(data[29].message, 'error 2');
  await queries.deleteApp(id);
  assert.equal((await queries.getDeploymentHistory(id)).length, 0);
});

test('a deployment finishing during compression cannot replace the last scheduled archive', async t => {
  const app = await AppManager.createApp('backup-race', 'http-server');
  const original = { ...deployment };
  const base = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'scheduled-race-'));
  t.after(() => {
    Object.assign(deployment, original);
    fs.rmSync(base, { recursive: true, force: true });
  });
  deployment.backupDir = base;
  deployment.backupKeep = 1;
  deployment.backupHours = 1;
  const dir = await storageDir(base, app);
  const now = Date.now();
  const url = '/api/apps/' + app.id + '/backup-status';
  fs.writeFileSync(path.join(app.path, 'index.html'), 'original');
  await snapshot(app, now);
  const first = 'microverse-' + now + '.zip';
  const backup = require('../../services/backup-manager');
  const create = backup.createBackup.bind(backup);
  const interleaved = t.mock.method(backup, 'createBackup', async (...args) => {
    const pid = process.pid;
    await queries.claimDeployJob({ appId: app.id, kind: 'start', pid, staleMs: 60000 });
    fs.writeFileSync(path.join(app.path, 'index.html'), 'changed');
    await queries.finishDeployJob(app.id, { pid, status: 'succeeded' });
    return create(...args);
  });
  await snapshot(app, now + 3600000);
  assert.deepEqual(fs.readdirSync(dir), [first]);
  const check = async () => (await agent.get(url).expect(200)).body.data;
  const deferred = await check();
  assert.equal(deferred.outcome, 'deferred');
  assert.equal(deferred.lastSuccess, now);
  assert.equal(deferred.bytes, fs.statSync(path.join(dir, first)).size);
  assert.ok(!JSON.stringify(deferred).includes(base));
  interleaved.mock.restore();
  deployment.extractLimit = 1;
  await assert.rejects(snapshot(app, now + 3700000), /capacity/);
  assert.equal((await check()).outcome, 'capacity');
  assert.equal((await check()).lastSuccess, now);
  deployment.extractLimit = original.extractLimit;
  await snapshot(app, now + 3800000);
  assert.equal((await check()).outcome, 'success');
  assert.equal((await check()).lastSuccess, now + 3800000);
  assert.deepEqual(fs.readdirSync(dir), ['microverse-' + (now + 3800000) + '.zip']);
  await queries.deleteApp(app.id);
  await agent.get(url).expect(404);
  assert.equal(await queries.getBackupStatus(app.id), undefined);
});

test('manual archives wait for a confirmed working tree', async () => {
  const app = await AppManager.createApp('manual-backup', 'npm', { url: 'https://github.com/o/r' });
  const url = '/api/apps/' + app.id;
  await queries.claimGitSync(app.id);
  await agent.get(url + '/backup').expect(409);
  await queries.setPendingRestart(app.id, 'a'.repeat(40));
  await queries.finishGitSync(app.id, { status: 'failed' });
  await agent.get(url + '/backup-size').expect(409);
  await queries.finishGitSync(app.id, { status: 'success', deployedCommit: 'a'.repeat(40) });
  await agent.get(url + '/backup-size').expect(200);
});

test('scheduled ZIPs are verified before rotation, after damage and on import even after app deletion', async t => {
  const original = { ...deployment };
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'archive-check-'));
  t.after(() => {
    Object.assign(deployment, original);
    fs.rmSync(root, { recursive: true, force: true });
  });
  Object.assign(deployment, { backupDir: root, backupKeep: 3, backupHours: 24 });
  const app = await AppManager.createApp('trusted-zip', 'http-server', { url: 'https://github.com/example/site' });
  const dir = await storageDir(root, app);
  const at = Date.now() - 90000000;
  const pack = async (version, now) => {
    await queries.finishGitSync(app.id, { status: 'success', deployedCommit: version.repeat(40) });
    fs.writeFileSync(path.join(app.path, 'index.html'), version);
    await snapshot(app, now);
    return path.join(dir, 'microverse-' + now + '.zip');
  };
  const old = await pack('a', at);
  const latest = await pack('b', at + 86400000);
  const bytes = fs.readFileSync(old);
  fs.truncateSync(latest, 0);
  await snapshot(app.id, at + 87300000);
  const status = () => queries.getBackupStatus(app.id);
  assert.equal((await status()).repairedAt, at + 87300000);
  const active = path.join(dir, 'microverse-' + (at + 87300000) + '.zip');
  assert.equal(new (require('adm-zip'))(active).readAsText('files/index.html'), 'b');
  fs.copyFileSync(old, active);
  await queries.claimGitSync(app.id, 60000);
  await snapshot(app.id, at + 88200000);
  assert.equal((await status()).damaged, 1);
  assert.equal((await status()).outcome, 'integrity');
  const report = await require('../../services/operations').report();
  assert.ok(report.items.some(i => i.appId === app.id && i.code === 'backup_integrity'));
  await queries.finishGitSync(app.id, { status: 'success', deployedCommit: 'b'.repeat(40) });
  await snapshot(app.id, at + 89100000);
  const file = 'microverse-' + (at + 89100000) + '.zip';
  const good = fs.readFileSync(path.join(dir, file));
  const upload = (data, name) => agent.post('/api/apps/restore?preview=true').attach('file', data, name);
  await upload(bytes, file).expect(400);
  const renamed = new (require('adm-zip'))(good);
  renamed.updateFile('files/index.html', Buffer.from('other'));
  await upload(renamed.toBuffer(), 'renamed.zip').expect(400);
  assert.equal((await upload(good, 'renamed.zip').expect(200)).body.data.verified, true);
  const { body: { data } } = await upload(good, file).expect(200);
  assert.ok(data.verified);
  assert.equal(data.revision, 'b'.repeat(40));
  assert.equal(data.savedAt, at + 89100000);
  assert.ok(fs.existsSync(old));
  await agent.delete('/api/apps/' + app.id + '?deleteFiles=true').expect(200);
  await agent.post('/api/apps/restore').field('sha256', data.sha256).attach('file', bytes, path.basename(old)).expect(400);
  await agent.post('/api/apps/restore').attach('file', bytes, file).expect(400);
  assert.equal((await queries.getAppByName(app.name)) || null, null);
  const restored = await agent.post('/api/apps/restore').field('sha256', data.sha256).attach('file', good, file).expect(201);
  assert.equal(restored.body.data.archive.verified, true);
  assert.equal(fs.readFileSync(path.join(restored.body.data.path, 'index.html'), 'utf8'), 'b');
});

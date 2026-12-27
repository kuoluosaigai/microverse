const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
const { init, queries } = require('../helpers/setup');
const Apps = require('../../services/app-manager');
const config = require('../../config');
const { exportBundle, verifyBundle, restore } = require('../../../../scripts/recovery');
const { mirror, prune, listSnapshots, withDatabase } = require('../../services/snapshots');

before(async () => { await init(); });

async function temp(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mv-recovery-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test('portable restore verifies the bundle and maps app data to a fresh, stopped instance', async t => {
  const root = await temp(t);
  const app = await Apps.createApp('portable', 'npm', { url: 'https://github.com/example/app' });
  await queries.updateApp({ id: app.id, status: 'running', port: 3100 });
  await queries.setAppEnv(app.id, [{ key: 'TITLE', value: 'project' }]);
  await queries.reserveSlot(app.id, app.path, 3101);
  await queries.createProxyRoute({ host: 'demo.example.org', target_type: 'app', target_app_id: app.id });
  await fs.writeFile(path.join(app.path, 'index.js'), 'test data');
  await fs.mkdir(path.join(app.path, 'node_modules'));
  const runtimeDir = path.join(root, 'runtime');
  const runtimeFile = path.join(app.id + '-' + app.name, 'changes.json');
  await fs.mkdir(path.join(runtimeDir, path.dirname(runtimeFile)), { recursive: true });
  await fs.writeFile(path.join(runtimeDir, runtimeFile), '{}');
  const dir = path.join(root, 'bundle');
  const output = path.join(root, 'new');
  const options = { ...config, deployment: { ...config.deployment, runtimeDir } };
  assert.equal(await exportBundle(dir, options), 1);
  assert.equal(await verifyBundle(dir), 1);
  assert.equal(await restore(dir, output), 1);
  const target = path.join(output, 'apps', app.name);
  assert.equal(await fs.readFile(path.join(target, 'index.js'), 'utf8'), 'test data');
  assert.equal(await fs.readFile(path.join(output, 'runtime', runtimeFile), 'utf8'), '{}');
  await assert.rejects(fs.stat(path.join(target, 'node_modules')), /ENOENT/);
  await withDatabase(path.join(output, 'platform.sqlite'), async query => {
    assert.deepEqual(await query('SELECT path,status,port FROM apps'), [{ path: target, status: 'stopped', port: null }]);
    assert.equal((await query('SELECT auto_update FROM app_git_source'))[0].auto_update, 0);
    assert.equal((await query('SELECT * FROM release_slots')).length, 0);
    assert.equal((await query('SELECT value FROM app_env'))[0].value, 'project');
    assert.equal((await query('SELECT id FROM users')).length, 1);
  });
  // Start with a fresh module cache and the new paths. Never seed a new
  // administrator: the login and app route must come from the export.
  const script = `
    const { dbReady, queries } = require('./db');
    const { createApp } = require('./app');
    const request = require('supertest');
    const assert = require('node:assert/strict');
    dbReady.then(async () => {
      const agent = request.agent(createApp());
      await agent.post('/api/auth/login').send({ username: 'admin', password: 'test-pass' }).expect(200);
      const response = await agent.get('/api/apps').expect(200);
      assert.equal(response.body.data[0].name, 'portable');
      const [route] = await queries.listProxyRoutes();
      assert.equal(route.host, 'demo.example.org');
      assert.equal(route.target_app_id, response.body.data[0].id);
    }).then(() => process.exit(0), err => { console.error(err); process.exit(1); });
  `;
  const env = require('dotenv').parse(await fs.readFile(path.join(output, 'paths.env')));
  await require('node:util').promisify(require('node:child_process').execFile)(process.execPath, ['-e', script], {
    cwd: path.resolve(__dirname, '../..'), env: { ...process.env, ...env }, timeout: 20000
  });
  assert.equal((await queries.getAppById(app.id)).status, 'running');
  await assert.rejects(restore(dir, output), /EEXIST/);
  await restore(path.join(dir, 'platform.sqlite'), path.join(root, 'db-only'), true);
  assert.deepEqual(await fs.readdir(path.join(root, 'db-only', 'apps', app.name)), []);
  await fs.writeFile(path.join(dir, 'apps', app.name, 'index.js'), 'edit data');
  await assert.rejects(restore(dir, path.join(root, 'bad')), /integrity/);
  await assert.rejects(fs.stat(path.join(root, 'bad')), /ENOENT/);
});

test('snapshot retention ignores operator files and verifies the new image before deleting anything', async t => {
  const dir = await temp(t);
  const mirrorDir = path.join(dir, 'mirror');
  await fs.mkdir(mirrorDir);
  const stamp = day => '2026-12-0' + day + 'T12-34-56-000Z.sqlite';
  for (const name of [stamp(1), stamp(2), 'manual.sqlite', 'notes.txt', stamp(3)]) {
    await fs.writeFile(path.join(dir, name), 'bad snapshot');
  }
  await assert.rejects(prune(dir, 2, stamp(3)));
  assert.equal((await listSnapshots(dir)).length, 3);
  const current = path.join(dir, stamp(3));
  await fs.unlink(current);
  await withDatabase(config.database.path, query => query('VACUUM INTO ?', [current]));
  await mirror(current, mirrorDir);
  await prune(dir, 2, stamp(3));
  assert.deepEqual(await listSnapshots(dir), [stamp(3), stamp(2)]);
  assert.equal(await fs.readFile(path.join(dir, 'manual.sqlite'), 'utf8'), 'bad snapshot');
  assert.deepEqual(await listSnapshots(mirrorDir), [stamp(3)]);
  await assert.rejects(mirror(current, path.join(dir, 'unmounted')), /ENOENT/);
});

test('an unattended upgrade keeps all prior snapshots if the mirror is unavailable', async t => {
  const { SelfUpdater } = require('../../services/self-updater');
  const root = await temp(t);
  const { snapshotMirror, snapshotKeep } = config.deployment;
  t.after(() => Object.assign(config.deployment, { snapshotMirror, snapshotKeep }));
  config.deployment.snapshotKeep = 1;
  const updater = new SelfUpdater({ repoRoot: root, automatic: true, now: () => Date.UTC(2026, 0, 1) });
  config.deployment.snapshotMirror = '';
  await updater.backupStep();
  config.deployment.snapshotMirror = path.join(root, 'mirror');
  updater.now = () => Date.UTC(2026, 0, 2);
  await assert.rejects(updater.backupStep(), /数据库备份失败/);
  assert.equal((await listSnapshots(updater.paths.backupsDir)).length, 2);
  await fs.mkdir(config.deployment.snapshotMirror);
  updater.now = () => Date.UTC(2026, 0, 3);
  await updater.backupStep();
  assert.equal((await listSnapshots(updater.paths.backupsDir)).length, 1);
  assert.deepEqual(await listSnapshots(updater.paths.backupsDir), await listSnapshots(config.deployment.snapshotMirror));
});

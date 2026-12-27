const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { adminAgent, dbReady } = require('../helpers/setup');

let agent;
before(async () => { await dbReady; agent = await adminAgent(); });

test('backup -> delete -> restore roundtrip', async () => {
  const created = await agent.post('/api/apps').send({ name: 'bk-app', deploy_type: 'http-server' });
  const id = created.body.data.id;

  // .responseType('blob') forces superagent to buffer the binary body as a
  // Buffer (res.body). Without it, supertest's default text parser runs for
  // application/zip and res.body comes back as {} — see superagent isBinary().
  const bk = await agent.get(`/api/apps/${id}/backup`).responseType('blob');
  assert.equal(bk.status, 200);
  assert.equal(bk.headers['content-type'], 'application/zip');
  assert.ok(Buffer.isBuffer(bk.body), 'backup body must be a Buffer');
  const zipBuffer = bk.body;

  await agent.delete(`/api/apps/${id}`).expect(200);

  const restore = await agent.post('/api/apps/restore')
    .attach('file', zipBuffer, 'bk-app-backup.zip');
  assert.equal(restore.status, 201);
  assert.equal(restore.body.data.name, 'bk-app');
  assert.equal(restore.body.data.deploy_type, 'http-server');

  await agent.delete(`/api/apps/${restore.body.data.id}`).expect(200);
});

test('restore a name that already exists -> 400', async () => {
  const created = await agent.post('/api/apps').send({ name: 'bk-conflict', deploy_type: 'http-server' });
  const bk = await agent.get(`/api/apps/${created.body.data.id}/backup`).responseType('blob').expect(200);
  assert.ok(Buffer.isBuffer(bk.body), 'backup body must be a Buffer');
  const restore = await agent.post('/api/apps/restore')
    .attach('file', bk.body, 'bk-conflict-backup.zip');
  assert.equal(restore.status, 400);
  assert.match(restore.body.error.message, /already exists/);
  await agent.delete(`/api/apps/${created.body.data.id}`).expect(200);
});

test('restore non-zip -> 400', async () => {
  const restore = await agent.post('/api/apps/restore')
    .attach('file', Buffer.from('not a zip'), 'x.zip');
  assert.equal(restore.status, 400);
});

test('restore a backup with an invalid manifest name -> 400', async () => {
  const AdmZip = require('adm-zip');
  const zip = new AdmZip();
  zip.addFile(
    'microverse-manifest.json',
    JSON.stringify({ name: '../bad', deploy_type: 'http-server', env: [] })
  );
  const restore = await agent.post('/api/apps/restore')
    .attach('file', zip.toBuffer(), 'bad.zip');
  assert.equal(restore.status, 400);
  assert.match(restore.body.error.message, /Invalid app name/);
});

test('backup can omit managed variables and nested .env files', async () => {
  const { queries } = require('../helpers/setup');
  const fs = require('node:fs');
  const path = require('node:path');
  const AdmZip = require('adm-zip');
  const created = await agent.post('/api/apps').send({ name: 'bk-env', deploy_type: 'npm' }).expect(201);
  const app = await queries.getAppById(created.body.data.id);
  await require('../../services/app-manager').setAppEnv(app.id, [{ key: 'TOKEN', value: 'demo' }]);
  fs.mkdirSync(path.join(app.path, 'sub'));
  for (const name of ['.env', 'sub/.env.local', 'pm2.bk-env.config.cjs', 'app.js']) fs.writeFileSync(path.join(app.path, name), 'sample');
  for (const include of [true, false]) {
    const response = await agent.get('/api/apps/' + app.id + '/backup' + (include ? '' : '?includeEnv=false'))
      .responseType('blob').expect(200);
    const zip = new AdmZip(response.body);
    assert.ok(zip.getEntry('files/app.js'));
    assert.equal(Boolean(zip.getEntry('files/.env')), include);
    assert.equal(Boolean(zip.getEntry('files/pm2.bk-env.config.cjs')), include);
    assert.equal(Boolean(zip.getEntry('files/sub/.env.local')), include);
    assert.equal(JSON.parse(zip.readAsText('microverse-manifest.json')).env.length, include ? 1 : 0);
  }
  await agent.delete('/api/apps/' + app.id).expect(200);
});

test('streamed restore preserves nested content, checks and a non-secret reconfiguration list', async () => {
  const { queries } = require('../helpers/setup');
  const fs = require('node:fs');
  const path = require('node:path');
  const AppManager = require('../../services/app-manager');
  const app = await AppManager.createApp('moving', 'npm', { url: 'https://github.com/demo/repo' });
  const source = await queries.getAppGitSource(app.id);
  await AppManager.setAppEnv(app.id, [{ key: 'TOKEN', value: 'do-not-export' }]);
  await queries.setHealth(app.id, '/ready', '204');
  await queries.createProxyRoute({ host: 'demo.example.com', target_type: 'app', target_app_id: app.id });
  const payload = require('node:crypto').randomBytes(1024 * 1024);
  fs.mkdirSync(path.join(app.path, 'sub'));
  fs.writeFileSync(path.join(app.path, 'sub', 'sample'), payload);
  const bk = await agent.get('/api/apps/' + app.id + '/backup?includeEnv=false').responseType('blob').expect(200);
  const AdmZip = require('adm-zip');
  const text = new AdmZip(bk.body).readAsText('microverse-manifest.json');
  assert.ok(!text.includes(source.webhook_secret) && !text.includes('do-not-export'));
  await AppManager.deleteApp(app.id);
  fs.rmSync(app.path, { recursive: true, force: true });
  const restored = await agent.post('/api/apps/restore').attach('file', bk.body, 'backup.zip').expect(201);
  const data = restored.body.data;
  assert.equal(data.health_path, '/ready');
  assert.equal(data.health_codes, '204');
  assert.equal(data.checklist.git.url, source.url);
  assert.deepEqual(data.checklist.domains, ['demo.example.com']);
  assert.deepEqual(data.checklist.missingEnv, ['TOKEN']);
  assert.deepEqual(fs.readFileSync(path.join(data.path, 'sub', 'sample')), payload);
  assert.equal(await queries.getAppGitSource(data.id), undefined);
});

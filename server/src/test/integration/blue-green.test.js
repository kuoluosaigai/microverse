const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const net = require('node:net');
const { init, queries, adminAgent } = require('../helpers/setup');
const Apps = require('../../services/app-manager');
const { directories } = require('../../services/blue-green');
const { start } = require('../../../../scripts/release-gateway');
const { database } = require('../../config');

before(async () => { await init(); });

test('release strategy needs Git, an HTTP readiness check and a stopped app', async () => {
  const agent = await adminAgent();
  const app = await Apps.createApp('switch', 'http-server', { url: 'https://github.com/test/switch' });
  const manual = await Apps.createApp('manual', 'http-server');
  const health = (id, overrides = {}) => agent.put('/api/apps/' + id + '/health')
    .send({ path: '/ready', codes: '200,204', blueGreen: true, ...overrides });
  await health(manual.id).expect(400);
  await health(app.id, { path: '' }).expect(400);
  await health(app.id, { codes: '200,503' }).expect(400);
  await health(app.id).expect(200);
  await agent.delete('/api/apps/' + app.id + '/git').expect(409);
  await queries.updateAppStatus('running', app.id);
  await health(app.id, { blueGreen: false }).expect(409);
  assert.equal((await queries.getAppById(app.id)).blue_green, 1);
  await queries.updateAppStatus('stopped', app.id);
  await health(app.id, { blueGreen: false }).expect(200);
  await agent.delete('/api/apps/' + app.id + '/git').expect(200);
});

test('atomic promotion pins open connections and routes only new ones to the new port', { timeout: 12000 }, async t => {
  async function backend(name) {
    const server = net.createServer(socket => {
      socket.on('error', () => socket.destroy());
      socket.on('data', () => socket.write(name));
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    return server;
  }
  const blue = await backend('blue');
  const green = await backend('green');
  const edge = await backend('');
  const port = edge.address().port;
  await new Promise(resolve => edge.close(resolve));
  const app = await Apps.createApp('release', 'npm', { url: 'https://github.com/test/release' });
  const other = await Apps.createApp('other', 'npm');
  const dirs = directories(app);
  await queries.setHealth(app.id, '/', '200', false, 1);
  assert.ok(await queries.reservePort(app.id, port));
  assert.equal((await queries.reserveSlot(other.id, other.path, port)).changes, 0);
  await queries.reserveSlot(app.id, dirs.blue, blue.address().port);
  await queries.reserveSlot(app.id, dirs.green, green.address().port);
  assert.equal(await queries.reservePort(other.id, blue.address().port), false);
  await queries.updateAppStatus('running', app.id);
  await queries.finishGitSync(app.id, { status: 'success', deployedCommit: 'a' });
  const gateway = start(database.path, app.id, port);
  await once(gateway, 'listening');
  t.after(() => gateway.close());
  const connect = () => {
    const client = net.connect(port, '127.0.0.1');
    t.after(() => client.destroy());
    return client;
  };
  async function reply(client) {
    client.write('hello');
    return (await once(client, 'data'))[0].toString();
  }
  const existing = connect();
  assert.equal(await reply(existing), 'blue');
  const promote = promotePath => queries.finishGitSync(app.id, { status: 'success', deployedCommit: 'b', promotePath });
  await assert.rejects(promote(other.path), /Release slot unavailable/);
  assert.equal((await queries.getAppGitSource(app.id)).deployed_commit, 'a');
  assert.equal((await queries.getAppById(app.id)).path, dirs.blue);
  await promote(dirs.green);
  assert.equal(await reply(connect()), 'green');
  assert.equal(await reply(existing), 'blue');
  assert.equal((await queries.getAppGitSource(app.id)).previous_commit, 'a');
});

test('boot cleanup after a crash during drain retires only the inactive worker', async t => {
  const jobs = require('../../services/deploy-jobs');
  const PM = require('../../services/process-manager');
  const { recoverInterrupted } = require('../../services/blue-green');
  const app = await Apps.createApp('interrupted', 'npm', { url: 'https://github.com/test/interrupt' });
  await queries.setHealth(app.id, '/', '200', false, 1);
  await queries.updateAppStatus('running', app.id);
  const { green } = directories(app);
  await queries.reserveSlot(app.id, green, 3109);
  await queries.claimDeployJob({ appId: app.id, kind: 'pull', pid: 888888, staleMs: 100000 });
  await queries.finishGitSync(app.id, { status: 'success', deployedCommit: 'green', promotePath: green });
  const removed = [];
  t.mock.method(PM, 'getAllProcessStatus', async () => [app.name, app.name + '.blue', app.name + '.green'].map(name => ({ name })));
  t.mock.method(PM, 'deleteProcess', async name => removed.push(name));
  const check = () => jobs.reconcileOnBoot({ isPidAlive: () => false, onInterrupted: recoverInterrupted });
  assert.equal((await check()).converged, 1);
  assert.equal((await check()).converged, 0);
  assert.deepEqual(removed, ['interrupted.blue']);
  const source = await queries.getAppGitSource(app.id);
  assert.equal(source.auto_update, 0);
  assert.equal(source.deployed_commit, 'green');
  assert.equal((await queries.getAppById(app.id)).path, green);
});

test('deleting a never-deployed app does not remove unowned directories', async t => {
  const PM = require('../../services/process-manager');
  const fs = require('node:fs/promises');
  const app = await Apps.createApp('unowned', 'npm', { url: 'https://github.com/test/unowned' });
  const dir = directories(app).green;
  await fs.mkdir(dir);
  t.mock.method(PM, 'getAllProcessStatus', async () => []);
  t.mock.method(PM, 'deleteProcess', async () => {});
  await queries.setHealth(app.id, '/', '200', false, 1);
  await Apps.deleteApp(app.id, { deleteFiles: true });
  assert.ok((await fs.stat(dir)).isDirectory());
});

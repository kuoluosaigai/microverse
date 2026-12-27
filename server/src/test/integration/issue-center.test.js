const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { init, adminAgent, queries, request } = require('../helpers/setup');
const { dbRun } = require('../../db');
const Apps = require('../../services/app-manager');
const ops = require('../../services/operations');
const Update = require('../../services/update-manager');
const { deployment } = require('../../config');

before(async () => { await init(); });

test('disk alerts deduplicate volumes and emit once per transition with no absolute paths', async () => {
  const paths = { database: process.env.APPS_DIR, apps: process.env.APPS_DIR, mirror: process.env.APPS_DIR + '/absent' };
  const disks = await ops.inspectDisks(paths, Number.MAX_SAFE_INTEGER);
  assert.deepEqual(disks.map(d => d.status), ['disk_low', 'disk_unavailable']);
  assert.ok(!JSON.stringify(disks).includes(process.env.APPS_DIR));
  const events = [];
  const check = ops.monitor();
  const notify = (event, volume) => events.push([event, volume]);
  await check(disks, notify);
  await check(disks, notify);
  await check(disks.map(d => ({ ...d, status: 'ok' })), notify);
  assert.deepEqual(events, [['disk_low', 'database'], ['disk_unavailable', 'mirror'],
    ['disk_recovered', 'database'], ['disk_recovered', 'mirror']]);
});

test('authenticated feed includes overdue backups and paused releases without exposing errors', async t => {
  const old = deployment.backupDir;
  deployment.backupDir = process.env.APPS_DIR;
  t.after(() => { deployment.backupDir = old; });
  t.mock.method(Update, 'automationInfo', () => ({ enabled: true, outcome: 'ci_failed' }));
  await request().get('/api/system/issues').expect(401);
  const agent = await adminAgent();
  const app = await Apps.createApp('stale', 'npm', { url: 'https://github.com/test/private' });
  await dbRun("UPDATE apps SET created_at='2020-01-01' WHERE id=?", [app.id]);
  await queries.finishGitSync(app.id, { status: 'failed', error: 'private error' });
  await queries.recordUpdateCheck(app.id, 'paused');
  const get = async () => (await agent.get('/api/system/issues').expect(200)).body.data.items;
  const items = await get();
  assert.ok(items.some(i => i.action === 'update' && i.code === 'ci_failed'));
  assert.ok(items.some(i => i.appId === app.id && i.action === 'backup' && i.code === 'backup_overdue'));
  assert.ok(items.some(i => i.appId === app.id && i.action === 'git' && i.code === 'paused'));
  assert.doesNotMatch(JSON.stringify(items), /private|github|secret|sqlite/i);
  await queries.recordBackup(app.id, Date.now(), 'success', 42);
  await queries.finishGitSync(app.id, { status: 'success' });
  await queries.recordUpdateCheck(app.id, 'current');
  assert.ok(!(await get()).some(i => i.appId === app.id));
});

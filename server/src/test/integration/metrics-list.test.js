const { test } = require('node:test');
const assert = require('node:assert/strict');
const { adminAgent, queries } = require('../helpers/setup');

test('dashboard batches metrics and matches detail, including ties and missing samples', async (t) => {
  const agent = await adminAgent();
  for (const name of ['alpha', 'beta', 'empty']) {
    await agent.post('/api/apps').send({ name, deploy_type: 'npm' }).expect(201);
  }
  const first = { ts: 2000, cpu: 0, memory: 123, uptimeMs: 0 };
  const winner = { ...first, cpu: 2.5, uptimeMs: null };
  await queries.insertMetrics([
    { name: 'alpha', ...first },
    { name: 'alpha', ...winner },
    { name: 'alpha', ...first, ts: 1000 },
    { name: 'beta', ...first }
  ]);

  const single = t.mock.method(queries, 'getLatestMetric');
  const batch = t.mock.method(queries, 'getLatestMetricsByAppId');
  const list = await agent.get('/api/apps').expect(200);
  assert.equal(single.mock.callCount(), 0);
  assert.equal(batch.mock.callCount(), 1);
  const expected = { alpha: winner, beta: first, empty: null };
  assert.equal(list.body.data.length, 3);
  for (const app of list.body.data) {
    const detail = await agent.get(`/api/apps/${app.id}`).expect(200);
    assert.deepEqual(app.metrics, expected[app.name]);
    assert.deepEqual(app.metrics, detail.body.data.metrics);
  }
});

test('two misses, PM2 failure, recovery and stale telemetry stay distinct', async t => {
  const agent = await adminAgent();
  const pm = require('../../services/process-manager');
  const sampler = require('../../services/metrics-sampler');
  const { dbRun } = require('../../db');
  const { id, name } = (await agent.post('/api/apps').send({ name: 'gone', deploy_type: 'npm' }).expect(201)).body.data;
  await queries.updateAppStatus('running', id);
  const read = async () => (await agent.get('/api/apps').expect(200)).body.data.find(a => a.id === id);
  const process = { name, status: 'online', memory: 1234, cpu: 12 };
  let result = [process];
  t.mock.method(pm, 'getAllProcessStatus', async () => {
    if (!result) throw new Error('simulated sampler outage');
    return result;
  });
  await sampler._tick();
  assert.equal((await read()).metrics.cpu, 12);
  result = [];
  await sampler._tick();
  assert.equal((await read()).status, 'running');
  await dbRun('UPDATE metrics SET ts = ts - 3600000 WHERE app_name = ?', [name]);
  await sampler._tick();
  const missing = await read();
  assert.equal(missing.status, 'missing');
  assert.ok(missing.lastSampleAt);
  assert.equal(missing.metrics, null);
  assert.equal((await agent.get('/api/apps/' + id)).body.data.status, 'missing');
  result = null;
  await sampler._tick();
  assert.equal((await read()).status, 'unknown');
  result = [process];
  await sampler._tick();
  assert.equal((await read()).status, 'running');
  await dbRun('UPDATE process_observation SET ts = 1 WHERE app_id = ?', [id]);
  assert.equal((await read()).status, 'unknown');
  await queries.updateAppStatus('stopped', id);
  await sampler._tick();
  assert.equal((await read()).status, 'stopped');
});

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

const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { queries, dbReady } = require('../helpers/setup');
const metricsSampler = require('../../services/metrics-sampler');
const AppManager = require('../../services/app-manager');

before(async () => { await dbReady; });

// metrics.app_name has an FK to apps(name) with ON DELETE CASCADE — samples
// must belong to a real app row (that is the point of the FK: no orphans, no
// stale inheritance when a name is reused).
async function makeApp(name) {
  return AppManager.createApp(name, 'http-server');
}

test('metrics store: latest, ordered history, and ring-buffer pruning', async () => {
  const app = await makeApp('metrics-test-app');
  try {
    // Three samples, ascending ts.
    await queries.insertMetrics([
      { name: app.name, ts: 1000, cpu: 1, memory: 100, uptimeMs: 10 },
      { name: app.name, ts: 2000, cpu: 2, memory: 200, uptimeMs: 20 },
      { name: app.name, ts: 3000, cpu: 3, memory: 300, uptimeMs: null },
    ]);

    const latest = await metricsSampler.getLatest(app.name);
    assert.deepEqual(latest, { ts: 3000, cpu: 3, memory: 300, uptimeMs: null });

    const history = await metricsSampler.getHistory(app.name);
    assert.deepEqual(history.map(h => h.ts), [1000, 2000, 3000]); // oldest first

    // Prune to 2: oldest goes, newest survive.
    await queries.pruneMetrics(app.name, 2);
    const after = await metricsSampler.getHistory(app.name);
    assert.deepEqual(after.map(h => h.ts), [2000, 3000]);
  } finally {
    await AppManager.deleteApp(app.id);
  }

  // Unknown app -> null / [] (shape the routes serialize).
  assert.equal(await metricsSampler.getLatest('never-sampled'), null);
  assert.deepEqual(await metricsSampler.getHistory('never-sampled'), []);
});

test('tie on identical ts resolves deterministically (last insert wins)', async () => {
  const app = await makeApp('metrics-tie-app');
  try {
    await queries.insertMetrics([
      { name: app.name, ts: 5000, cpu: 10, memory: 1, uptimeMs: 0 },
      { name: app.name, ts: 5000, cpu: 20, memory: 2, uptimeMs: 0 },
    ]);
    const latest = await metricsSampler.getLatest(app.name);
    assert.equal(latest.cpu, 20); // ORDER BY ts DESC, id DESC
  } finally {
    await AppManager.deleteApp(app.id);
  }
});

test('deleting an app removes its metrics (no stale inheritance for a reused name)', async () => {
  const app = await makeApp('metrics-cascade-app');
  await queries.insertMetrics([{ name: app.name, ts: 9000, cpu: 5, memory: 50, uptimeMs: 1 }]);
  assert.ok(await metricsSampler.getLatest(app.name));

  await AppManager.deleteApp(app.id);
  assert.equal(await metricsSampler.getLatest(app.name), null);
  assert.deepEqual(await metricsSampler.getHistory(app.name), []);
});

test('a PM2 process outside Microverse does not interrupt sampling other apps', async (t) => {
  const ProcessManager = require('../../services/process-manager');
  const app = await makeApp('metrics-online');
  const stopped = await makeApp('metrics-stopped');
  t.after(async () => {
    await AppManager.deleteApp(app.id);
    await AppManager.deleteApp(stopped.id);
  });
  const online = { status: 'online', cpu: 4, memory: 100, uptime: 0 };
  t.mock.method(ProcessManager, 'getAllProcessStatus', async () => [
    { ...online, name: 'microverse-server' },
    { ...online, name: app.name },
    { ...online, name: stopped.name, status: 'stopped' }
  ]);

  await metricsSampler._tick();
  assert.equal((await metricsSampler.getLatest(app.name))?.cpu, 4);
  assert.equal(await metricsSampler.getLatest('microverse-server'), null);
  assert.equal(await metricsSampler.getLatest(stopped.name), null);
});

test('a slow PM2 poll skips overlapping ticks and releases the guard after failure', async (t) => {
  const ProcessManager = require('../../services/process-manager');
  let rejectPoll;
  const first = new Promise((_, reject) => { rejectPoll = reject; });
  const poll = t.mock.method(ProcessManager, 'getAllProcessStatus', async () => []);
  poll.mock.mockImplementationOnce(() => first);
  t.mock.method(console, 'warn', () => {});
  const pending = metricsSampler._tick();
  await metricsSampler._tick();
  rejectPoll(new Error('PM2 unavailable'));
  await pending;
  await metricsSampler._tick();
  assert.equal(poll.mock.callCount(), 2);
});

test('a batch spanning multiple statements stores each sample once', async (t) => {
  const app = await makeApp('metrics-large');
  t.after(() => AppManager.deleteApp(app.id));
  const samples = Array.from({ length: 305 }, (_, ts) => ({
    name: app.name, ts, cpu: 1, memory: 50, uptimeMs: ts
  }));
  const names = await queries.insertMetrics(samples);
  assert.equal(names.length, samples.length);
  const history = await metricsSampler.getHistory(app.name);
  assert.deepEqual(history.map(r => r.ts), samples.map(r => r.ts));
});

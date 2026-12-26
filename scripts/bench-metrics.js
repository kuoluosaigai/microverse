// Compare just the dashboard's latest-sample reads against identical data.
// Use a private in-memory database even if the caller has DB_PATH set.
process.env.DB_PATH = ':memory:';
process.env.NODE_ENV = 'test';
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { db, dbReady, dbRun, queries } = require('../server/src/db');
const metrics = require('../server/src/services/metrics-sampler');

async function benchmark() {
  await dbReady;
  await dbRun(`WITH RECURSIVE ids(n) AS (
      SELECT 1 UNION ALL SELECT n + 1 FROM ids WHERE n < 100
    )
    INSERT INTO apps(name, path, deploy_type)
    SELECT 'app' || n, '/app' || n, 'npm' FROM ids`);
  await dbRun(`WITH RECURSIVE ticks(n) AS (
      SELECT 1 UNION ALL SELECT n + 1 FROM ticks WHERE n < 180
    )
    INSERT INTO metrics(app_name, ts, cpu, memory, uptime_ms)
    SELECT name, n, n % 100, n * 1024, n * 10000 FROM apps, ticks`);

  const apps = await queries.getAllApps();
  const individual = () => Promise.all(apps.map(app => metrics.getLatest(app.name)));
  const batched = async () => {
    const latest = await metrics.getLatestByAppId();
    return apps.map(app => latest.get(app.id) ?? null);
  };
  assert.deepEqual(await batched(), await individual());

  console.log(`Node ${process.version}, SQLite in memory, 100 apps × 180 samples, times in ms`);
  const results = { individual: [], batched: [] };
  for (let i = 0; i < 40; i++) {
    for (const read of [individual, batched]) {
      const start = performance.now();
      await read();
      if (i >= 5) results[read.name].push(performance.now() - start);
    }
  }
  for (const [name, times] of Object.entries(results)) {
    times.sort((a, b) => a - b);
    const percentile = p => times[Math.ceil(times.length * p) - 1].toFixed(2);
    console.log(`${name} p50=${percentile(0.5)} p95=${percentile(0.95)}`);
  }
}

benchmark().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => db.close());

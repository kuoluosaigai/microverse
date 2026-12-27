const config = require('./config');
const { createApp } = require('./app');
const { dbReady } = require('./db');
const NginxLifecycle = require('./services/nginx-lifecycle');
const ProcessManager = require('./services/process-manager');
const updateScheduler = require('./services/update-scheduler');
const scheduledBackups = require('./services/scheduled-backups');
const metricsSampler = require('./services/metrics-sampler');
const AuthManager = require('./services/auth-manager');
const ProxyManager = require('./services/proxy-manager');
const DeployJobs = require('./services/deploy-jobs');

const operations = require('./services/operations');
const cleanup = require('./services/release-cleanup');
const snapshots = require('./services/platform-snapshots');
const notifications = require('./services/notifications');
const app = createApp();
// Keep the boot revision immutable. Another worker can see a newer on-disk
// HEAD during an upgrade while it is still serving the previous code.
const bootVersion = require('./services/update-manager').getCurrentVersion();
app.locals.bootReady = false;

const server = app.listen(config.server.port, config.server.host, () => {
  console.log('');
  console.log('╔════════════════════════════════════════╗');
  console.log('║   Microverse Server                    ║');
  console.log('╚════════════════════════════════════════╝');
  console.log('');
  console.log(`✓ Server running on http://${config.server.host}:${config.server.port}`);
  console.log(`✓ Environment: ${config.server.nodeEnv}`);
  console.log(`✓ API available at http://${config.server.host}:${config.server.port}/api`);
  console.log(`✓ API docs (Swagger UI): http://${config.server.host}:${config.server.port}/api-docs`);
  console.log('');
  console.log('Press Ctrl+C to stop');
  console.log('');

  NginxLifecycle.probe().then(({ ok, message }) => {
    if (!ok) console.warn('⚠ ' + message);
  });

  // Resolve the npm global prefix off the request path (see warmNpmGlobalRoot).
  ProcessManager.warmNpmGlobalRoot().catch(() => { /* sync fallback remains */ });

  // Single-writer metrics sampling: under PM2 cluster only instance 0 polls
  // PM2 and writes to the shared SQLite metrics table; every worker serves
  // reads from that same table (routes -> metricsSampler.getLatest/getHistory).
  const instanceId = process.env.NODE_APP_INSTANCE;
  if (instanceId === undefined || instanceId === '0') {
    metricsSampler.start();
  }

  dbReady.then(async () => {
    await AuthManager.ensureAdmin();
    app.locals.bootRevision = (await bootVersion)?.sha;
    app.locals.bootReady = true;
    if (instanceId === undefined || instanceId === '0') {
      scheduledBackups.start();
      snapshots.start();
      notifications.start(operations.refreshDisks);
      operations.start();
    }
    // A worker that died mid-deploy (crash, platform self-reload) leaves its
    // deploy-job row 'running' forever — converge those orphans to failed.
    // Its own .catch, and awaited after it: boot must never die on
    // convergence failure, and a failure here must not skip the proxy
    // regeneration below. Idempotent, so every cluster worker running this
    // is safe; live sibling-worker jobs are left alone.
    await DeployJobs.reconcileOnBoot({ onInterrupted: require('./services/blue-green').recoverInterrupted })
      .then(({ converged }) => {
        if (converged > 0) console.log(`✓ Converged ${converged} interrupted deploy job(s)`);
      })
      .catch((err) => console.warn(`⚠ deploy job boot convergence failed: ${err.message}`));
    if (instanceId === undefined || instanceId === '0') {
      cleanup.start();
      updateScheduler.start();
    }
    // Sync the reverse-proxy conf with currently-running apps on every boot.
    // Otherwise toggling PROXY_ENABLED (or a platform restart) leaves the conf
    // stale/empty until the next app start/stop — and subdomains fall through to
    // nginx's default server. No-op + warning when disabled or nginx is absent.
    const r = await ProxyManager.regenerate();
    if (config.deployment.proxyEnabled && r.ok && !r.skipped) {
      console.log('✓ Reverse-proxy config regenerated');
    } else if (config.deployment.proxyEnabled && !r.ok) {
      console.warn('⚠ Reverse-proxy not active: ' + (r.message || r.reason));
    }
  }).catch(err => console.warn(`boot init failed: ${err.message}`));
});

// Uploads stream at the link's speed, not the server's: a large zip on a slow
// uplink can take minutes. Node's default requestTimeout (300s, measured over
// the whole request including the body) would abort such an upload mid-stream.
// Match the client's 10-minute upload cap.
server.requestTimeout = 10 * 60 * 1000;

function shutdown() {
  app.locals.bootReady = false;
  metricsSampler.stop();
  scheduledBackups.stop();
  snapshots.stop();
  notifications.stop();
  operations.stop();
  cleanup.stop();
  updateScheduler.stop();
  console.log('\nShutdown signal received: closing HTTP server');
  server.close(() => { console.log('HTTP server closed'); process.exit(0); });
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

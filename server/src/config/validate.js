/**
 * Startup configuration validation — pure function over a config-shaped object
 * so it is unit-testable without env gymnastics. Throws on the FIRST invalid
 * value with an actionable message (config/index.js calls this at load time;
 * an invalid config must crash the boot immediately, not fail at request time).
 */
function validateConfig(config) {
  const path = require('node:path');
  if (config.automation) {
    const { interval, window, workflow, notifyUrl } = config.automation;
    if (!Number.isInteger(interval) || interval < 1 || interval > 1440) {
      throw new Error('UPDATE_INTERVAL_MINUTES must be between 1 and 1440');
    }
    const time = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
    const parts = window.split('-');
    if (window && (parts.length !== 2 || !parts.every(s => time.test(s)) || parts[0] === parts[1])) {
      throw new Error('UPDATE_WINDOW must use HH:MM-HH:MM with different start and end times');
    }
    if (!/^[\w.-]+\.ya?ml$/.test(workflow)) throw new Error('UPDATE_WORKFLOW must be a workflow filename');
    if (notifyUrl) {
      let url;
      try { url = new URL(notifyUrl); } catch { /* reject below without logging credentials */ }
      if (!url || url.username || url.password ||
          (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1'))) {
        throw new Error('UPDATE_NOTIFY_URL must be HTTPS or local HTTP on 127.0.0.1');
      }
    }
  }
  const { runtimeDir, backupDir } = config.deployment;
  for (const dir of [runtimeDir, backupDir]) {
    if (dir && !path.isAbsolute(dir)) throw new Error('APP_RUNTIME_ROOT and BACKUP_DIR must use absolute paths');
  }
  if (runtimeDir && backupDir && path.resolve(runtimeDir) === path.resolve(backupDir)) {
    throw new Error('APP_RUNTIME_ROOT and BACKUP_DIR must be different');
  }

  const { portRangeMin, portRangeMax } = config.deployment;

  if (!Number.isInteger(portRangeMin) || !Number.isInteger(portRangeMax)
    || portRangeMin < 1 || portRangeMax > 65535) {
    throw new Error(`Invalid app port range: APP_PORT_MIN/APP_PORT_MAX must be integers within 1..65535 (got ${portRangeMin}..${portRangeMax})`);
  }
  for (const key of ['restoreLimit', 'extractLimit', 'backupHours', 'backupKeep']) {
    const n = config.deployment[key];
    if (n !== undefined && (!Number.isSafeInteger(n) || n < 1)) throw new Error(key + ' must be a positive integer');
  }
  const { drainMs, snapshotKeep, diskWarnMb, snapshotMirror, snapshotHours,
    snapshotMirrorId, requireSeparateVolume, observeMs, failureThreshold } = config.deployment;
  if ((snapshotMirrorId || requireSeparateVolume) && !snapshotMirror) throw new Error('SNAPSHOT_MIRROR_DIR required for volume checks');
  if (snapshotMirrorId && !/^[a-zA-Z0-9_.-]{1,80}$/.test(snapshotMirrorId)) throw new Error('Invalid SNAPSHOT_MIRROR_ID');
  if (config.deployment.recoveryKey && (!config.deployment.recoveryBundle || !path.isAbsolute(config.deployment.recoveryKey))) {
    throw new Error('SNAPSHOT_RECOVERY_KEY_FILE requires an absolute key path and SNAPSHOT_RECOVERY_BUNDLE');
  }
  if (config.deployment.recoveryBundle && !path.isAbsolute(config.deployment.recoveryBundle)) {
    throw new Error('SNAPSHOT_RECOVERY_BUNDLE must be absolute');
  }
  if (snapshotMirror && !path.isAbsolute(snapshotMirror)) throw new Error('SNAPSHOT_MIRROR_DIR must be absolute');
  for (const [key, value, min, max] of [['BLUE_GREEN_DRAIN_MS', drainMs, 0, 300000],
    ['BLUE_GREEN_RESERVE_DISK_MB', config.deployment.reserveDisk, 0, 100000000],
    ['BLUE_GREEN_RESERVE_MEMORY_MB', config.deployment.reserveMemory, 0, 100000000],
    ['BLUE_GREEN_OBSERVE_MS', observeMs, 1000, 300000], ['BLUE_GREEN_FAILURES', failureThreshold, 2, 10],
    ['SNAPSHOT_INTERVAL_HOURS', snapshotHours, 1, 720], ['SNAPSHOT_KEEP', snapshotKeep, 1, 10000], ['DISK_WARN_MB', diskWarnMb, 1, 100000000]]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < min || value > max)) {
      throw new Error(key + ' must be between ' + min + ' and ' + max);
    }
  }
  const timeout = config.deployment.readyTimeoutMs;
  if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 0 || timeout > 120000)) {
    throw new Error('APP_READY_TIMEOUT_MS must be an integer between 0 and 120000');
  }
  if (portRangeMin >= portRangeMax) {
    throw new Error('APP_PORT_MIN must be less than APP_PORT_MAX');
  }

  if (!Number.isInteger(config.server.port) || config.server.port < 1 || config.server.port > 65535) {
    throw new Error(`Invalid PORT: must be an integer between 1 and 65535 (got ${config.server.port})`);
  }

  // Production hard requirements.
  if (config.server.nodeEnv === 'production') {
    if (!config.auth.sessionSecret) {
      throw new Error('SESSION_SECRET is required when NODE_ENV=production: without it each PM2 cluster worker signs cookies with a different ephemeral key, causing intermittent 401s, and sessions die on every restart. Set SESSION_SECRET in .env (e.g. `openssl rand -hex 32`).');
    }
  }

  // Public URL template: optional, but when set it must be usable — the UI
  // builds "open app" links from it.
  const tpl = config.deployment.appPublicUrlTemplate;
  if (tpl) {
    if (!tpl.includes('{name}')) {
      throw new Error(`APP_PUBLIC_URL_TEMPLATE must contain the {name} placeholder (got "${tpl}")`);
    }
    if (!/^https?:\/\//i.test(tpl)) {
      throw new Error(`APP_PUBLIC_URL_TEMPLATE must start with http:// or https:// (got "${tpl}")`);
    }
  }

  // Reverse-proxy SSL: enabled means both cert paths must be present — the
  // emitted nginx server block references them verbatim and `nginx -t` would
  // fail at reload time otherwise (a much more confusing failure).
  if (config.deployment.proxySslEnabled) {
    if (!config.deployment.proxySslCert || !config.deployment.proxySslCertKey) {
      throw new Error('PROXY_SSL_ENABLED=true requires PROXY_SSL_CERT and PROXY_SSL_CERT_KEY to be set (v1 does not issue certificates — point these at your certbot/fullchain.pem and privkey.pem).');
    }
  }

  // Metrics sampler sanity: a non-positive interval/retention would spin or
  // store nothing.
  if (!(config.deployment.metricsIntervalMs > 0)) {
    throw new Error(`METRICS_INTERVAL_MS must be > 0 (got ${config.deployment.metricsIntervalMs})`);
  }
  if (!(config.deployment.metricsMaxSamples > 0)) {
    throw new Error(`METRICS_MAX_SAMPLES must be > 0 (got ${config.deployment.metricsMaxSamples})`);
  }
}

module.exports = { validateConfig };

const { probe, validateHealth } = require('./readiness');
const config = require('../config');
const ProcessManager = require('./process-manager');
const { queries } = require('../db');

/**
 * MetricsSampler — boot-started background sampler. Polls PM2 once per tick for
 * ALL processes and appends resource samples to the shared SQLite `metrics`
 * table, pruned to the newest METRICS_MAX_SAMPLES rows per app (ring-buffer
 * semantics).
 *
 * Under PM2 cluster only ONE worker runs the sampler (server.js gates start()
 * on NODE_APP_INSTANCE), while every worker serves reads from the same table —
 * the old in-memory buffer made GET /api/apps return whichever worker's view
 * the load balancer happened to hit.
 *
 * Sample = { ts:number(epoch ms), cpu:number(%), memory:number(bytes), uptimeMs:number }
 */
// Prune every Nth tick instead of every tick: retention overshoots the cap by
// at most (N-1) ticks of samples between prunes, while cutting the per-tick
// DELETE...NOT IN(SELECT) bookkeeping on the shared DB connection by N.
const PRUNE_EVERY_TICKS = 6;

function toSample(row) {
  return { ts: row.ts, cpu: row.cpu, memory: row.memory, uptimeMs: row.uptime_ms };
}

class MetricsSampler {
  constructor() {
    this.timer = null;
    this.tickCount = 0;
    this.sampling = false;
  }

  start() {
    if (this.timer) return;
    // Tick immediately so data appears without waiting a full interval.
    this._tick();
    this.timer = setInterval(() => this._tick(), config.deployment.metricsIntervalMs);
    if (this.timer.unref) this.timer.unref(); // don't keep the process alive solely for sampling
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async _tick() {
    if (this.sampling) return;
    this.sampling = true;
    const cap = config.deployment.metricsMaxSamples;
    this.tickCount += 1;
    const prune = this.tickCount % PRUNE_EVERY_TICKS === 1; // first tick + every 6th
    try {
      const all = await ProcessManager.getAllProcessStatus();
      const ts = Date.now();
      // Only sample online processes: `pm2 stop` leaves a process in jlist with
      // monit:{cpu:0,memory:0}, so sampling stopped apps would push misleading
      // zero-samples + a growing uptime. Absence of new rows freezes an app's
      // history at its last good sample.
      const samples = all
        .filter(p => p.status === 'online' && Number.isFinite(p.cpu) && Number.isFinite(p.memory))
        .map(p => ({
          name: p.name,
          ts,
          cpu: p.cpu,
          memory: p.memory,
          uptimeMs: p.uptime ? ts - p.uptime : 0,
        }));
      // App names cannot contain dots. Include both workers during drain so
      // the graph reflects the actual resource cost of a release.
      const byName = new Map(samples.map(sample => [sample.name, sample]));
      for (const sample of samples) {
        const match = /^([A-Za-z0-9_-]+)\.(blue|green)$/.exec(sample.name);
        const gateway = match && byName.get(match[1]);
        if (!gateway) continue;
        gateway.memory += sample.memory;
        gateway.cpu += sample.cpu;
      }
      const names = await queries.insertMetrics(samples);
      if (samples.some(s => /\.(blue|green)$/.test(s.name))) {
        await require('./release-progress').peaks(samples).catch(err => console.warn('Release metrics:', err.message));
      }
      const online = all.filter(p => p.status === 'online').map(p => p.name);
      await queries.observeProcesses(ts, online);
      // A slow endpoint must not stall resource sampling.
      this.checkHealth(new Set(online)).catch(error => console.warn('HTTP monitoring failed:', error.message));
      if (prune) {
        for (const name of new Set(names)) await queries.pruneMetrics(name, cap);
      }
    } catch (err) {
      // PM2 unavailable or jlist failed — warn and skip; never crash the loop.
      await queries.observeProcesses(Date.now(), null).catch(() => {});
      console.warn(`MetricsSampler tick failed: ${err.message}`);
    } finally {
      this.sampling = false;
    }
  }

  async checkHealth(online) {
    if (this.probing) return;
    this.probing = true;
    try {
      const targets = (await queries.getHealthTargets()).filter(app => online.has(app.name));
      const worker = async () => {
        while (targets.length) {
          const app = targets.pop();
          try {
            const { path, codes } = validateHealth(app.health_path, app.health_codes);
            const result = await probe(app.port, path, 2000);
            await queries.recordHealth(app, codes.split(',').map(Number).includes(result), result);
          } catch (error) {
            console.warn('HTTP check failed for ' + app.name, error.message);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, targets.length) }, worker));
    } finally {
      this.probing = false;
    }
  }

  // Read-only projection. Never change proxy routes or stop processes on
  // missing telemetry. Lifecycle operations reconcile directly with PM2.
  describe(app, metrics, observation) {
    const maxAge = config.deployment.metricsIntervalMs * 3;
    const result = { ...app, metrics, metricsMaxAge: maxAge };
    if (app.status !== 'running' || app.deploy?.live) return result;
    const cutoff = Date.now() - maxAge;
    if (observation && (observation.ts < cutoff || observation.misses < 0)) {
      result.status = 'unknown';
    } else if (observation?.misses >= 2) {
      result.status = 'missing';
    } else if (!observation && metrics && metrics.ts < cutoff) {
      result.status = 'unknown';
    }
    if (result.status !== 'running' || (metrics && metrics.ts < cutoff)) {
      result.lastSampleAt = metrics?.ts ?? null;
      result.metrics = null;
    }
    if (result.status === 'running' && app.health_path && observation?.checked_at) {
      result.httpHealth = {
        ok: observation.checked_at < cutoff ? null : !!observation.ok,
        ts: observation.checked_at, detail: observation.detail
      };
    }
    return result;
  }

  /** Latest sample for an app, or null (stopped/never seen). */
  async getLatest(name) {
    const row = await queries.getLatestMetric(name);
    return row ? toSample(row) : null;
  }

  async getLatestByAppId() {
    const rows = await queries.getLatestMetricsByAppId();
    return new Map(rows.map(row => [row.app_id, toSample(row)]));
  }

  /** Sample history for an app, oldest first (empty array if none). */
  async getHistory(name) {
    const rows = await queries.getMetricHistory(name);
    return rows.map(toSample);
  }
}

module.exports = new MetricsSampler();

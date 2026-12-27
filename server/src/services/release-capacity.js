const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { dbRun, dbAll } = require('../db');
const { deployment } = require('../config');
const MB = 1024 ** 2;

// Estimate another checkout without following symlinks. Bound metadata work
// on large dependency trees and label partial estimates as lower bounds.
async function footprint(root, limit = 12000) {
  const dirs = [root];
  let bytes = 0, entries = 0;
  // Walk a bounded set of sibling directories concurrently. Share the
  // entry budget across readers and drain pending stats before returning.
  async function scan(dir) {
    const files = [];
    async function flush() {
      const stats = await Promise.all(files.splice(0).map(file => fs.lstat(file)));
      for (const stat of stats) if (stat.isFile()) bytes += stat.size;
    }
    const stream = await fs.opendir(dir, { bufferSize: 64 });
    for await (const entry of stream) {
      if (++entries > limit) break;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) dirs.push(file);
      else if (entry.isFile()) files.push(file);
      if (files.length === 32) await flush();
    }
    if (files.length) await flush();
  }
  while (dirs.length && entries <= limit) {
    await Promise.all(dirs.splice(-4).map(scan));
  }
  return { bytes, partial: entries > limit };
}

const freeMemory = () => Math.floor((process.availableMemory?.() ?? os.freemem()) / MB);
async function freeDisk(root) {
  const disk = await fs.statfs(root);
  return Math.floor(disk.bavail * disk.bsize / MB);
}

async function capacity(app) {
  // Strict mode spends more time verifying large checkouts, but never treats
  // an incomplete lower bound as proof that the configured reserve will hold.
  const [size, [processSample], recent] = await Promise.all([
    footprint(app.path, deployment.reserveDisk ? 120000 : 12000).catch(() => ({ bytes: 0, partial: true })),
    dbAll('SELECT memory FROM metrics WHERE app_name=? AND ts>=? ORDER BY ts DESC LIMIT 1',
      [app.name, Date.now() - deployment.metricsIntervalMs * 3]),
    dbAll(`SELECT json_extract(trace,'$.diskDropMb') AS used FROM deployment_history
      WHERE app_id=? AND trace IS NOT NULL AND status='succeeded' ORDER BY id DESC LIMIT 5`, [app.id])
  ]);
  const diskMb = await freeDisk(app.path);
  const memoryMb = freeMemory();
  const checkoutMb = Math.ceil(size.bytes / MB);
  const recentMb = Math.max(0, ...recent.map(row => row.used || 0));
  const workerMb = processSample ? Math.ceil(processSample.memory / MB) : null;
  const diskLeft = diskMb - Math.max(checkoutMb, recentMb);
  const memoryLeft = memoryMb - (workerMb || 0);
  const blocked = !!((deployment.reserveDisk && (size.partial || diskLeft < deployment.reserveDisk)) ||
    (deployment.reserveMemory && memoryLeft < deployment.reserveMemory));
  return { diskMb, memoryMb, checkoutMb, recentMb, workerMb, partial: size.partial,
    warning: size.partial || blocked || diskLeft < deployment.diskWarnMb || memoryLeft < 128, blocked };
}

function insufficient(reason) {
  return Object.assign(new Error('Insufficient release capacity (' + reason + ')'), { code: 'CAPACITY' });
}

function cpu() {
  let total = 0, idle = 0;
  for (const core of os.cpus()) {
    total += Object.values(core.times).reduce((a, b) => a + b, 0);
    idle += core.times.idle;
  }
  return { total, idle };
}

// These are host samples during the release, including unrelated processes.
// Keep them separate from PM2 application peaks. Phase changes are immediate.
function track(id, releaseId = null) {
  let root;
  const trace = { stages: [] };
  let previous = cpu(), timer, pending = Promise.resolve();
  function sample() {
    const stage = trace.stages.at(-1);
    const next = cpu();
    if (stage) {
      const total = next.total - previous.total;
      if (total > 0) stage.cpu = Math.max(stage.cpu || 0, Math.round(100 * (1 - (next.idle - previous.idle) / total)));
      stage.memoryMb = Math.max(stage.memoryMb || 0, Math.round((os.totalmem() - os.freemem()) / MB));
    }
    previous = next;
  }
  function persist() {
    const data = JSON.stringify(trace);
    pending = pending.then(() => dbRun(
      'UPDATE release_progress SET trace=? WHERE app_id=? AND release_id IS ?', [data, id, releaseId]))
      .catch(error => console.warn('[release] Cannot record capacity', error.message));
  }
  function mark(name) {
    const last = trace.stages.at(-1);
    if (name === last?.name) return;
    sample();
    const at = Date.now();
    if (last) last.end = at;
    if (name) trace.stages.push({ name, at });
    persist();
  }
  async function checkpoint(name, launched = false) {
    const stage = trace.stages.at(-1);
    const cap = trace.capacity;
    const disk = await freeDisk(root).catch(() => null);
    const memory = freeMemory();
    if (disk !== null) {
      stage.freeDiskMb = disk;
      trace.diskDropMb = Math.max(trace.diskDropMb || 0, cap.diskMb - disk);
    }
    stage.freeMemoryMb = memory;
    if ((deployment.reserveDisk && (disk === null || disk < deployment.reserveDisk)) ||
        (deployment.reserveMemory && memory - (launched ? 0 : cap.workerMb || 0) < deployment.reserveMemory)) {
      cap.blocked = cap.warning = true;
      cap.stoppedAfter = name;
      throw insufficient(name);
    }
  }
  return {
    mark, checkpoint,
    async check(app) {
      mark('preflight');
      root = app.path;
      trace.capacity = await capacity(app);
      if (trace.capacity.blocked) throw insufficient(trace.capacity.partial ? 'incomplete disk estimate' : 'preflight');
      mark('git');
      timer = setInterval(() => { sample(); persist(); }, 1500);
      timer.unref();
    },
    async finish() { clearInterval(timer); mark(null); await pending; }
  };
}

module.exports = { capacity, track, footprint };

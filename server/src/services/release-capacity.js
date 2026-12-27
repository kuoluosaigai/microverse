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
  while (dirs.length) {
    const dir = dirs.pop();
    const stream = await fs.opendir(dir);
    for await (const entry of stream) {
      if (++entries > limit) return { bytes, partial: true };
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) dirs.push(file);
      else if (entry.isFile()) bytes += (await fs.lstat(file)).size;
    }
  }
  return { bytes, partial: false };
}

async function capacity(app) {
  const [disk, size, [processSample]] = await Promise.all([
    fs.statfs(app.path), footprint(app.path).catch(() => ({ bytes: 0, partial: true })),
    dbAll('SELECT memory FROM metrics WHERE app_name=? ORDER BY ts DESC LIMIT 1', [app.name])
  ]);
  const diskMb = Math.floor(disk.bavail * disk.bsize / MB);
  const memoryMb = Math.floor((process.availableMemory?.() ?? os.freemem()) / MB);
  const checkoutMb = Math.ceil(size.bytes / MB);
  const workerMb = processSample ? Math.ceil(processSample.memory / MB) : null;
  const diskLeft = diskMb - checkoutMb;
  const memoryLeft = memoryMb - (workerMb || 0);
  const blocked = !!((deployment.reserveDisk && diskLeft < deployment.reserveDisk) ||
    (deployment.reserveMemory && memoryLeft < deployment.reserveMemory));
  return { diskMb, memoryMb, checkoutMb, workerMb, partial: size.partial,
    warning: blocked || diskLeft < deployment.diskWarnMb || memoryLeft < 128, blocked };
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
function track(id) {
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
    pending = pending.then(() => dbRun('UPDATE release_progress SET trace=? WHERE app_id=?', [data, id]))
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
  return {
    mark,
    async check(app) {
      mark('preflight');
      trace.capacity = await capacity(app);
      if (trace.capacity.blocked) throw Object.assign(new Error('Insufficient release capacity'), { code: 'CAPACITY' });
      mark('git');
      timer = setInterval(() => { sample(); persist(); }, 1500);
      timer.unref();
    },
    async finish() { clearInterval(timer); mark(null); await pending; }
  };
}

module.exports = { capacity, track, footprint };

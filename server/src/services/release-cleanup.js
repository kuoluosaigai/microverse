// Retiring an old worker must never undo a confirmed cutover. A short,
// durable lease excludes both automatic and manual starts while PM2 runs.
const { randomUUID } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const { dbAll, dbRun, queries } = require('../db');
const { database } = require('../config');
const PM = require('./process-manager');
const gateway = require('./gateway-state');
const { notifyFailure } = require('./update-policy');

const clear = id => dbRun('DELETE FROM release_cleanup WHERE app_id=?', [id]);
const discard = token => dbRun('DELETE FROM release_cleanup WHERE token=?', [token]);
const load = async token => (await dbAll(`SELECT c.*,a.id,a.name,a.path,a.status,a.blue_green,r.started
  FROM release_cleanup c JOIN apps a ON c.app_id=a.id
  LEFT JOIN release_progress r ON r.app_id=a.id WHERE c.token=?`, [token]))[0];

async function attempt(token, grace = 0) {
  const task = await load(token);
  if (!task) return;
  const id = task.app_id;
  try {
    if (!task.blue_green || task.status !== 'running' || task.path !== task.active_dir ||
        task.path === task.retired_dir || task.generation !== task.started) return await discard(token);
    const bg = require('./blue-green');
    if (!Object.values(bg.directories(task)).includes(task.retired_dir)) throw Error('Unknown worker directory');
    const name = bg.workerName(task, task.retired_dir);
    const worker = (await PM.getAllProcessStatus()).find(p => p.name === name);
    if (!worker) return await discard(token);
    if (task.worker_pid && task.worker_pid !== worker.pid) throw Error('Worker identity changed');
    if (!task.worker_pid && worker.pid) await dbRun('UPDATE release_cleanup SET worker_pid=? WHERE token=?', [worker.pid, token]);
    if (grace) {
      const slot = (await queries.releaseSlots(id)).find(s => s.path === task.retired_dir);
      if (slot) {
        await gateway.signal(database.path, id, { retire: slot.port }).catch(() => {});
        await sleep(grace);
        const after = (await PM.getAllProcessStatus()).find(p => p.name === name);
        if (!after) return await discard(token);
        if (worker.pid && worker.pid !== after.pid) throw Error('Worker identity changed during drain');
      }
    }
    const current = await load(token);
    if (!current || current.path !== task.active_dir || current.generation !== task.generation ||
        current.started !== task.generation || current.owner !== process.pid) return await discard(token);
    await PM.deleteProcess(name);
    await discard(token);
  } catch (error) {
    const retry = Date.now() + Math.min(900000, 15000 * 2 ** Math.min(task.attempts, 6));
    const result = await dbRun(`UPDATE release_cleanup SET attempts=attempts+1,owner=NULL,retry_at=? WHERE token=?`, [retry, token]);
    console.warn('[release] Could not retire worker', id, error.message);
    if (result.changes && !task.attempts) await notifyFailure({ app: task.name, status: 'failed', step: 'cleanup' });
  }
}

// Called under the deployment claim. Save intent before waiting for drain.
async function retire(app, dir, drain = 0) {
  const token = randomUUID();
  await dbRun(`INSERT OR REPLACE INTO release_cleanup(app_id,token,active_dir,retired_dir,generation,owner,retry_at)
    SELECT a.id,?,a.path,?,r.started,?,? FROM apps a JOIN release_progress r ON r.app_id=a.id
    WHERE a.id=? AND a.path<>? AND a.status='running'`,
  [token, dir, process.pid, Date.now(), app.id, dir]);
  await sleep(Math.max(0, drain - 800));
  await attempt(token, Math.min(800, drain));
}

// A crash after a failed removal must not reset the worker PID or its retry
// counter. Reclaim only the interrupted owner's lease under the deploy claim.
async function resume(app, dir) {
  const [row] = await dbAll('SELECT token,owner FROM release_cleanup WHERE app_id=?', [app.id]);
  if (!row) return retire(app, dir, 800);
  if (row.owner && require('./deploy-jobs').isPidAlive(row.owner)) return;
  const lease = await dbRun('UPDATE release_cleanup SET owner=? WHERE token=? AND owner IS ?',
    [process.pid, row.token, row.owner]);
  if (lease.changes) await attempt(row.token);
}

// A new pull may arrive before the next retry. Resolve any outstanding
// retirement under its existing generation before replacing the progress row.
// A changed PID needs inspection, even when the next candidate wants that slot.
async function ready(id) {
  const [prior] = await dbAll('SELECT token FROM release_cleanup WHERE app_id=?', [id]);
  if (!prior) return true;
  const lease = await dbRun('UPDATE release_cleanup SET owner=? WHERE token=? AND owner IS NULL',
    [process.pid, prior.token]);
  if (!lease.changes) return false;
  await attempt(prior.token);
  return !(await load(prior.token));
}

async function retry(now = Date.now()) {
  const jobs = require('./deploy-jobs');
  for (const row of await dbAll('SELECT * FROM release_cleanup WHERE retry_at<=?', [now])) {
    if (row.owner && jobs.isPidAlive(row.owner)) continue;
    const lease = await dbRun(`UPDATE release_cleanup SET owner=? WHERE token=? AND owner IS ?
      AND NOT EXISTS (SELECT 1 FROM app_deploy_job WHERE app_id=? AND status='running')
      AND NOT EXISTS (SELECT 1 FROM app_git_source WHERE app_id=? AND last_status='updating')`,
    [process.pid, row.token, row.owner, row.app_id, row.app_id]);
    if (lease.changes) await attempt(row.token);
  }
}
let timer;
function start() {
  if (timer) return;
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      await require('./deploy-jobs').reconcileOnBoot({
        periodic: true, onInterrupted: require('./blue-green').recoverInterrupted
      });
      await retry();
    } catch (e) { console.warn('[release] Cleanup retry failed', e.message); }
    finally { busy = false; }
  };
  timer = setInterval(tick, 15000);
  timer.unref();
  tick();
}
function stop() { clearInterval(timer); timer = null; }

module.exports = { retire, resume, ready, retry, start, stop, clear };

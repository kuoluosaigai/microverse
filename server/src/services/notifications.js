// An independent journal works in the detached updater too, without opening
// or migrating the live platform database. Persist only allow-listed fields.
const sqlite = require('sqlite3');
const fs = require('node:fs/promises');
const { randomUUID, createHash } = require('node:crypto');
const config = require('../config');

const delays = [15000, 60000, 300000, 900000];
const journal = () => config.database.path + '.notifications.sqlite';
const destination = () => createHash('sha256').update(config.automation.notifyUrl).digest('hex');

async function withQueue(work) {
  const file = journal();
  const fd = await fs.open(file, 'a', 0o600);
  await fd.close();
  const db = await new Promise((resolve, reject) => {
    const handle = new sqlite.Database(file, err => err ? reject(err) : resolve(handle));
  });
  db.configure('busyTimeout', 5000);
  const query = (sql, params = []) => new Promise((resolve, reject) =>
    db.all(sql, params, (err, rows) => err ? reject(err) : resolve(rows)));
  try {
    await query(`CREATE TABLE IF NOT EXISTS delivery(
      id TEXT PRIMARY KEY, destination TEXT NOT NULL, payload TEXT NOT NULL,
      state TEXT NOT NULL, attempts INTEGER DEFAULT 0, created INTEGER, updated INTEGER, due INTEGER)`);
    // Preserve observations even after the bounded event log rotates.
    await query(`CREATE TABLE IF NOT EXISTS disk_state(
      destination TEXT, volume TEXT, observed TEXT, acknowledged INTEGER DEFAULT 0,
      PRIMARY KEY(destination,volume))`);
    await query(`CREATE TRIGGER IF NOT EXISTS disk_observed AFTER INSERT ON delivery
      WHEN json_extract(NEW.payload,'$.volume') IS NOT NULL BEGIN
        INSERT INTO disk_state(destination,volume,observed)
          VALUES(NEW.destination,json_extract(NEW.payload,'$.volume'),json_extract(NEW.payload,'$.event'))
          ON CONFLICT(destination,volume) DO UPDATE SET observed=excluded.observed;
      END`);
    await query(`CREATE TRIGGER IF NOT EXISTS disk_delivered AFTER UPDATE OF state ON delivery
      WHEN NEW.state='delivered' AND json_extract(NEW.payload,'$.volume') IS NOT NULL BEGIN
        UPDATE disk_state SET acknowledged=json_extract(NEW.payload,'$.event')!='disk_recovered'
        WHERE destination=NEW.destination AND volume=json_extract(NEW.payload,'$.volume');
      END`);
    // Import outstanding events from journals created before disk_state.
    await query(`INSERT OR IGNORE INTO disk_state(destination,volume,observed,acknowledged)
      SELECT destination,json_extract(payload,'$.volume'),json_extract(payload,'$.event'),state='delivered'
      FROM delivery WHERE json_extract(payload,'$.volume') IS NOT NULL AND state!='superseded'
      ORDER BY rowid DESC`);
    return await work(query);
  } finally { await new Promise(resolve => db.close(resolve)); }
}
async function deliver(payload, id, request = fetch) {
  try {
    const res = await request(config.automation.notifyUrl, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': id },
      body: JSON.stringify(payload)
    });
    await res.body?.cancel();
    if (res.ok) return true;
  } catch { /* Never log credentials or response bodies. */ }
  console.warn('[notify] Delivery failed', id);
  return false;
}

async function attempt(query, id, now, request) {
  // A crashed process loses its lease after one minute. The receiver can
  // deduplicate ambiguous timeouts using the same Idempotency-Key.
  const [row] = await query(`UPDATE delivery SET due=?, attempts=attempts+1, updated=?
    WHERE id=? AND destination=? AND state='pending' AND due<=? RETURNING payload,attempts`,
  [now + 60000, now, id, destination(), now]);
  if (!row) return;
  const success = await deliver(JSON.parse(row.payload), id, request);
  const delay = delays[row.attempts - 1];
  const state = success ? 'delivered' : delay ? 'pending' : 'failed';
  await query("UPDATE delivery SET state=?,due=? WHERE id=? AND state='pending' AND attempts=?",
    [state, state === 'pending' ? now + delay : null, id, row.attempts]);
  return state;
}

async function enqueue(payload, now = Date.now(), request = fetch, id = randomUUID()) {
  if (!config.automation.notifyUrl) return 'disabled';
  try {
    return await withQueue(async query => {
      // A recovery supersedes any queued low-space alert for that volume.
      if (payload.volume) {
        await query(`UPDATE delivery SET state='superseded',due=NULL WHERE destination=?
          AND state='pending' AND json_extract(payload,'$.volume')=?`, [destination(), payload.volume]);
      }
      await query(`INSERT INTO delivery(id,destination,payload,state,created,updated,due)
        VALUES (?,?,?,'pending',?,?,?) ON CONFLICT(id) DO NOTHING`, [id, destination(), JSON.stringify(payload), now, now, now]);
      await query(`DELETE FROM delivery WHERE id IN (SELECT id FROM delivery
        WHERE state!='pending' ORDER BY created DESC LIMIT -1 OFFSET 50)`);
      return attempt(query, id, now, request);
    });
  } catch {
    // Disk pressure can itself be the reason for the alert.
    console.warn('[notify] Queue unavailable. Attempting direct delivery.');
    return await deliver(payload, id, request) ? 'delivered' : 'failed';
  }
}

// If nobody received the alarm, suppress it and its unnecessary recovery
// together. An acknowledged incident gets exactly one recovery notification.
async function diskState() {
  if (!config.automation.notifyUrl) return [];
  return withQueue(query => query(`SELECT volume,observed FROM disk_state
    WHERE destination=? AND observed!='disk_recovered'`, [destination()]));
}

async function cancelUnsent(volume) {
  if (!config.automation.notifyUrl) return false;
  return withQueue(async query => {
    await query('BEGIN IMMEDIATE');
    const rows = await query(`UPDATE disk_state SET observed='disk_recovered'
      WHERE destination=? AND volume=? AND acknowledged=0 RETURNING volume`, [destination(), volume]);
    if (rows.length) await query(`UPDATE delivery SET state='superseded',due=NULL
      WHERE state='pending' AND destination=? AND json_extract(payload,'$.volume')=?`, [destination(), volume]);
    await query('COMMIT');
    return !!rows.length;
  });
}

async function retry(now = Date.now(), request = fetch, recheck) {
  if (!config.automation.notifyUrl) return;
  await withQueue(async query => {
    await query("UPDATE delivery SET state='superseded',due=NULL WHERE state='pending' AND destination<>?", [destination()]);
    // A crash on the final send must not grant a sixth attempt.
    await query("UPDATE delivery SET state='failed',due=NULL WHERE state='pending' AND due<=? AND attempts>=?",
      [now, delays.length + 1]);
    if (recheck && (await query(`SELECT 1 FROM delivery WHERE state='pending' AND due<=?
      AND json_extract(payload,'$.volume') IS NOT NULL LIMIT 1`, [now])).length) await recheck();
    const rows = await query("SELECT id FROM delivery WHERE state='pending' AND due<=? ORDER BY due LIMIT 10", [now]);
    for (const row of rows) await attempt(query, row.id, now, request);
  });
}
async function history() {
  if (!config.automation.notifyUrl) return [];
  return withQueue(query => query(`SELECT json_extract(payload,'$.event') AS event,
    json_extract(payload,'$.app') AS app, json_extract(payload,'$.volume') AS volume,
    state, attempts, updated, due FROM delivery WHERE destination=? ORDER BY created DESC,rowid DESC LIMIT 10`,
  [destination()]));
}
let timer;
function start(recheck) {
  if (!config.automation.notifyUrl || timer) return;
  const tick = () => retry(Date.now(), fetch, recheck).catch(() => console.warn('[notify] Cannot process notifications'));
  timer = setInterval(tick, 15000);
  timer.unref();
  tick();
}
function stop() { clearInterval(timer); timer = null; }
module.exports = { deliver, enqueue, retry, history, start, stop, diskState, cancelUnsent };

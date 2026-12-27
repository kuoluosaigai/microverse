const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');

// Get database path from environment or use default
const DB_PATH = process.env.DB_PATH || path.join(__dirname, '../../..', 'data', 'microverse.sqlite');

// Ensure data directory exists
const dbDir = path.dirname(DB_PATH);
if (!fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}

// Initialize database connection
const db = new sqlite3.Database(DB_PATH, (err) => {
  if (err) {
    console.error('✗ Database connection failed:', err.message);
    throw err;
  }

  if (process.env.NODE_ENV === 'development') {
    console.log('✓ Database connected');
  }
});

// Enable foreign keys
db.run('PRAGMA foreign_keys = ON');

// Contended writers must wait, not throw. The platform runs under PM2 cluster
// and async deploy jobs deliberately raise cross-worker write contention on
// app_deploy_job. node-sqlite3 ships an implicit 1000ms busy handler; we raise
// it explicitly to 5000ms so a claim racing an in-flight write gets a clean
// changes=0 instead of an SQLITE_BUSY rejection. This is platform-wide: it
// relaxes the driver's wait-up-to-1s-then-fail window into
// wait-up-to-5s-then-still-fail — no new failure mode is introduced.
db.run('PRAGMA busy_timeout = 5000');

// Promise wrapper for database operations
const dbRun = (sql, params = []) => {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function(err) {
      if (err) reject(err);
      else resolve({ lastID: this.lastID, changes: this.changes });
    });
  });
};

const dbGet = (sql, params = []) => {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) reject(err);
      else resolve(row);
    });
  });
};

const dbAll = (sql, params = []) => {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) reject(err);
      else resolve(rows);
    });
  });
};

const dbExec = (sql) => {
  return new Promise((resolve, reject) => {
    db.exec(sql, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
};

// Initialize database schema
async function initDatabase() {
  try {
    const schemaPath = path.join(__dirname, 'schema.sql');
    const schema = fs.readFileSync(schemaPath, 'utf-8');
    await dbExec(schema);
    await applyMigrations();

    // Boot chatter is for real boots only. Every test child that loads this
    // module used to print 2+ stdout lines, which the repo itself flags as a
    // threat to the node --test IPC stream (see services/git-lifecycle.js
    // header comment). helpers/setup sets NODE_ENV=test before requiring db,
    // so test runs stay silent while development/production keep their
    // expected boot lines. The DB-isolation fence (test/unit/test-db-
    // isolation.test.js) spawns its probe children with NODE_ENV=development
    // on purpose, so a child that still opens the real DB is observable here.
    if (process.env.NODE_ENV !== 'test') {
      console.log('✓ Database initialized successfully');
      console.log(`✓ Database path: ${DB_PATH}`);
    }
  } catch (error) {
    console.error('✗ Database initialization failed:', error.message);
    throw error;
  }
}

// Additive column migrations. CREATE TABLE IF NOT EXISTS will not add columns
// to an existing table, so each new column needs an ALTER guarded by presence.
// Idempotent: safe on fresh DBs (column already in schema) and existing DBs.
async function applyMigrations() {
  for (const [table, column, type = 'TEXT'] of [
    ['app_deploy_job', 'job_token'], ['app_deploy_job', 'recovery_pid', 'INTEGER'],
    ['app_git_source', 'staged_commit'], ['app_git_source', 'release_id'], ['app_git_source', 'attempted_sha'],
    ['app_git_source', 'automatic', 'INTEGER NOT NULL DEFAULT 0'],
    ['deployment_history', 'release_id'], ['deployment_history', 'phase'], ['deployment_history', 'trace'],
    ['release_progress', 'release_id'], ['release_progress', 'job_token'],
    ['release_progress', 'trace'],
    ['scheduled_backup_status', 'revision'],
    ['apps', 'blue_green', 'INTEGER NOT NULL DEFAULT 0'],
    ['app_git_source', 'promote_path'],
    ['apps', 'auto_rollback', 'INTEGER NOT NULL DEFAULT 0'],
    ['apps', 'health_path'], ['apps', 'health_codes'], ['app_git_source', 'previous_commit']
  ]) {
    const columns = await dbAll(`PRAGMA table_info(${table})`);
    if (columns.some(c => c.name === column)) continue;
    try {
      await dbExec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    } catch (error) {
      if (!/duplicate column name/i.test(error.message)) throw error;
    }
  }
  // Recover a pre-upgrade observation whose old boot worker died after
  // recording failure. A completed rollback must never be picked up again.
  await dbRun(`UPDATE app_deploy_job AS j SET recovery_pid=0
    WHERE j.kind='pull' AND j.status='failed' AND j.recovery_pid IS NULL AND EXISTS (
      SELECT 1 FROM release_progress r JOIN app_git_source g ON g.app_id=r.app_id
      JOIN apps a ON a.id=r.app_id WHERE r.app_id=j.app_id AND a.blue_green=1
      AND r.job_token=j.job_token AND r.release_id=g.release_id AND r.phase='observing'
      AND r.finished IS NULL AND a.path=r.target_dir AND g.last_status='updating')`);
  const gitCols = await dbAll('PRAGMA table_info(app_git_source)');
  if (!gitCols.some(c => c.name === 'pending_restart')) {
    try {
      await dbExec('ALTER TABLE app_git_source ADD COLUMN pending_restart TEXT');
    } catch (error) {
      // Another PM2 worker may have completed the same migration.
      if (!/duplicate column name/i.test(error.message)) throw error;
    }
    // Only pre-migration rows store the rejected checkout as deployed.
    // A failed release can now have a successfully recovered deployment.
    await dbRun(`UPDATE app_git_source SET pending_restart = deployed_commit, deployed_commit = NULL
      WHERE pending_restart IS NULL AND last_error LIKE 'Restart failed:%'
        AND deployed_commit IS NOT NULL`);
  }
  // Both history triggers are installed in one transaction. An upgrade
  // can race another PM2 worker, so the SQL is safe to apply twice.
  const history = await dbGet("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='record_git' AND instr(sql,'staged')>0");
  if (!history) {
    await dbExec(fs.readFileSync(path.join(__dirname, 'release-history.sql'), 'utf8'));
  }
  // A preview updates the served checkout and pending SHA atomically.
  // Only a successful observation confirms the deployed SHA.
  await dbExec(`CREATE TRIGGER IF NOT EXISTS promote_checkout AFTER UPDATE OF promote_path ON app_git_source
    WHEN NEW.promote_path IS NOT NULL
    BEGIN
      SELECT CASE WHEN NOT EXISTS (
        SELECT 1 FROM release_slots s JOIN apps a ON a.id=s.app_id WHERE s.app_id=NEW.app_id
        AND s.path=NEW.promote_path AND a.blue_green=1 AND a.status='running'
      ) THEN RAISE(ABORT, 'Release slot unavailable') END;
      UPDATE apps SET path=NEW.promote_path WHERE id=NEW.app_id;
      DELETE FROM app_deploy_state WHERE app_id=NEW.app_id;
    END`);
  const conflicts = await dbAll(`SELECT port FROM apps WHERE port IS NOT NULL
    GROUP BY port HAVING count(*) > 1`);
  if (!conflicts.length) {
    await dbExec('CREATE UNIQUE INDEX IF NOT EXISTS idx_apps_port ON apps(port) WHERE port IS NOT NULL');
  } else {
    // Never renumber a live app on upgrade. reservePort is atomic even on a legacy DB.
    console.warn('Duplicate app ports, resolve before enabling the unique index:', conflicts);
  }
  const cols = await dbAll(`PRAGMA table_info(apps)`);
  if (!cols.some(c => c.name === 'is_default')) {
    await dbExec(`ALTER TABLE apps ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0`);
    if (process.env.NODE_ENV !== 'test') {
      console.log('✓ Migration: added apps.is_default column');
    }
  }
}

// Initialize on module load; expose the promise so callers (e.g. AuthManager
// seeding at boot) can await schema readiness before querying.
const dbReady = initDatabase().catch(err => {
  console.error('Failed to initialize database:', err);
  process.exit(1);
});

const observations = `SELECT p.*, h.checked_at, h.ok, h.detail FROM process_observation p
  LEFT JOIN http_observation h ON p.app_id = h.app_id`;

// Query functions
const queries = {
  // Apps queries
  setHealth: (id, path, codes, rollback, blueGreen) => dbRun(
    `UPDATE apps SET health_path=?, health_codes=?, auto_rollback=COALESCE(?,auto_rollback),
       blue_green=COALESCE(?,blue_green) WHERE id=? AND (? IS NULL OR blue_green=? OR
         (status='stopped' AND NOT EXISTS (SELECT 1 FROM release_slots WHERE app_id=apps.id)
          AND NOT EXISTS (SELECT 1 FROM app_deploy_job WHERE app_id=apps.id AND status='running')
          AND NOT EXISTS (SELECT 1 FROM app_git_source WHERE app_id=apps.id AND last_status='updating')))`,
    [path, codes, rollback == null ? null : Number(rollback), blueGreen, id, blueGreen, blueGreen]
  ),
  // Reclaim an interrupted blue/green sync only while the same dead job
  // is still terminal. A new start/pull takes precedence over cleanup.
  claimInterruptedRelease: (id, pid) => dbRun(
    `UPDATE app_git_source SET last_status='updating', sync_started_at=CURRENT_TIMESTAMP
       WHERE app_id=? AND EXISTS (SELECT 1 FROM apps a JOIN app_deploy_job j ON j.app_id=a.id
         WHERE a.id=app_git_source.app_id AND a.blue_green=1 AND j.status='failed' AND j.pid=?
         AND NOT EXISTS (SELECT 1 FROM release_progress r WHERE r.app_id=a.id
           AND (r.job_token=j.job_token OR (r.phase='observing' AND r.finished IS NULL))
           AND (r.job_token IS NOT j.job_token OR r.release_id IS NOT app_git_source.release_id
                OR a.path NOT IN (r.base_dir,r.target_dir))))`, [id, pid]),
  greenDirectory: id => dbGet('SELECT path FROM release_directories WHERE app_id=?', [id]),
  registerGreen: (id, dir) => dbRun('INSERT INTO release_directories(app_id,path) VALUES (?,?)', [id, dir]),
  releaseSlots: id => dbAll('SELECT * FROM release_slots WHERE app_id=?', [id]),
  reserveSlot: (id, dir, port) => dbRun(
    `INSERT OR IGNORE INTO release_slots(app_id,path,port)
     SELECT ?,?,? WHERE NOT EXISTS (SELECT 1 FROM apps WHERE port=?)`, [id, dir, port, port]),
  freeSlots: id => dbRun('DELETE FROM release_slots WHERE app_id=?', [id]),

  // A failed jlist (-1) is not evidence of disappearance. Require two
  // consecutive successful observations before declaring a process missing.
  observeProcesses: (ts, online) => dbRun(
    `INSERT INTO process_observation(app_id, ts, misses)
     SELECT id, ?, CASE WHEN ? THEN -1
       WHEN name IN (SELECT value FROM json_each(?)) THEN 0 ELSE 1 END
     FROM apps WHERE status = 'running'
     ON CONFLICT(app_id) DO UPDATE SET ts = excluded.ts,
       misses = CASE WHEN excluded.misses = 1 AND misses > 0 THEN 2 ELSE excluded.misses END`,
    [ts, online === null ? 1 : 0, JSON.stringify(online || [])]
  ),
  getObservations: () => dbAll(observations),
  getObservation: id => dbGet(observations + ' WHERE p.app_id = ?', [id]),
  getHealthTargets: () => dbAll(
    `SELECT a.id, a.name, a.port, a.health_path, a.health_codes FROM apps a
     WHERE a.status = 'running' AND a.health_path IS NOT NULL AND a.port IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM app_deploy_job WHERE app_id = a.id AND status = 'running')
       AND NOT EXISTS (SELECT 1 FROM app_git_source WHERE app_id = a.id AND last_status = 'updating')`),
  recordHealth: (app, ok, detail) => dbRun(
    `INSERT OR REPLACE INTO http_observation(app_id, checked_at, ok, detail)
     SELECT id, ?, ?, ? FROM apps WHERE id = ? AND status = 'running'
       AND port = ? AND health_path = ? AND health_codes = ?`,
    [Date.now(), Number(ok), String(detail), app.id, app.port, app.health_path, app.health_codes]),
  getDeploymentHistory: async id => (await dbAll(
    `SELECT h.*, d.duration_ms AS durationMs, d.peak_cpu AS peakCpu, d.peak_memory AS peakMemory,
      (SELECT MAX(b.saved_at) FROM archive_revisions b WHERE b.app_id=h.app_id AND b.revision=h.revision) AS backupAt
      FROM deployment_history h LEFT JOIN deployment_stats d ON h.id=d.history_id
      WHERE h.app_id=? ORDER BY h.id DESC LIMIT 30`, [id])).map(
      ({ release_id, trace, phase, ...row }) => ({ ...row, ...(release_id && { releaseId: release_id }),
        ...(phase && { phase }), ...(trace && { trace: JSON.parse(trace) }) })),
  saveArchiveRevision: (id, at, revision) => dbRun(
    'INSERT OR REPLACE INTO archive_revisions(app_id,saved_at,revision) VALUES(?,?,?)', [id, at, revision]),
  reconcileArchives: (id, times) => dbRun(
    'DELETE FROM archive_revisions WHERE app_id=? AND saved_at NOT IN (SELECT value FROM json_each(?))',
    [id, JSON.stringify(times)]),

  getAllApps: () => dbAll('SELECT * FROM apps ORDER BY created_at DESC'),

  // SQLite serializes this conditional write across workers, including on
  // legacy databases which still have conflicting assignments.
  reservePort: async (appId, port) => {
    const result = await dbRun(`UPDATE apps SET port = ? WHERE id = ? AND port IS NULL
      AND NOT EXISTS (SELECT 1 FROM apps WHERE port = ?)
      AND NOT EXISTS (SELECT 1 FROM release_slots WHERE port = ?)`, [port, appId, port, port]);
    return result.changes === 1;
  },

  getAllClaimedPorts: () => dbAll('SELECT port FROM apps WHERE port IS NOT NULL UNION SELECT port FROM release_slots'),

  getAppById: (id) => dbGet('SELECT * FROM apps WHERE id = ?', [id]),

  getAppByName: (name) => dbGet('SELECT * FROM apps WHERE name = ?', [name]),

  createApp: async (params) => {
    const result = await dbRun(
      'INSERT INTO apps (name, path, deploy_type, port, status) VALUES (?, ?, ?, ?, ?)',
      [params.name, params.path, params.deploy_type, params.port, params.status]
    );
    return result;
  },

  updateApp: async (params) => {
    const result = await dbRun(
      `UPDATE apps SET
        path = COALESCE(?, path),
        deploy_type = COALESCE(?, deploy_type),
        port = COALESCE(?, port),
        status = COALESCE(?, status),
        is_default = COALESCE(?, is_default)
      WHERE id = ?`,
      [params.path, params.deploy_type, params.port, params.status, params.is_default, params.id]
    );
    return result;
  },

  // Clear every app's default flag (used inside setDefaultApp's transaction).
  clearDefaultApp: () => dbRun('UPDATE apps SET is_default = 0 WHERE is_default = 1'),

  // Single-default: atomically clear all, then set one. Returns the updated row.
  setDefaultApp: async (id) => {
    await dbRun('BEGIN TRANSACTION');
    try {
      await dbRun('UPDATE apps SET is_default = 0 WHERE is_default = 1');
      await dbRun('UPDATE apps SET is_default = 1 WHERE id = ?', [id]);
      await dbRun('COMMIT');
    } catch (err) {
      await dbRun('ROLLBACK').catch(() => { /* ignore rollback failure */ });
      throw err;
    }
    return dbGet('SELECT * FROM apps WHERE id = ?', [id]);
  },

  updateAppStatus: (status, id) => dbRun('UPDATE apps SET status = ? WHERE id = ?', [status, id]),

  deleteApp: (id) => dbRun('DELETE FROM apps WHERE id = ?', [id]),

  getAppEnv: (appId) => dbAll(
    'SELECT key, value FROM app_env WHERE app_id = ? ORDER BY id',
    [appId]
  ),

  setAppEnv: async (appId, entries) => {
    // Atomic replace: delete all, then insert. sqlite3 runs statements in
    // order on a single connection, so awaited dbRun calls serialize.
    await dbRun('BEGIN TRANSACTION');
    try {
      await dbRun('DELETE FROM app_env WHERE app_id = ?', [appId]);
      for (const entry of entries) {
        await dbRun(
          'INSERT INTO app_env (app_id, key, value) VALUES (?, ?, ?)',
          [appId, entry.key, entry.value === undefined ? null : entry.value]
        );
      }
      await dbRun('COMMIT');
    } catch (err) {
      await dbRun('ROLLBACK').catch(() => { /* ignore rollback failure */ });
      throw err;
    }
    return dbAll('SELECT key, value FROM app_env WHERE app_id = ? ORDER BY id', [appId]);
  },

  // Deploy-job queries (see app_deploy_job in schema.sql)
  // Single-flight claim for async deploys (start / git pull). One statement,
  // atomic under SQLite's single writer, so only one cluster worker can win:
  // no row yet -> INSERT a running job; a terminal (succeeded/failed) or
  // started_at-older-than-staleMs row -> DO UPDATE takes it over (crashed
  // worker recovery); a live fresh row -> the WHERE skips the update and
  // changes=0 reports the loss. This is INSERT..ON CONFLICT, NOT the
  // plain-UPDATE polarity of claimGitSync below — app_git_source already has
  // a row when it claims, but app_deploy_job has none before an app's first
  // deploy, and a pure UPDATE could never create it.
  claimDeployJob: async ({ appId, kind, pid, logPath, staleMs }) => {
    const modifier = `-${Math.max(1, Math.floor(staleMs / 1000))} seconds`;
    const result = await dbRun(
      `INSERT INTO app_deploy_job (app_id, kind, status, step, pid, started_at, log_path, job_token)
            SELECT ?, ?, 'running', 'queued', ?, CURRENT_TIMESTAMP, ?, lower(hex(randomblob(16)))
            WHERE NOT EXISTS (SELECT 1 FROM release_cleanup WHERE app_id=? AND owner IS NOT NULL)
       ON CONFLICT(app_id) DO UPDATE
          SET kind = excluded.kind,
              status = 'running',
              step = 'queued',
              message = NULL,
              pid = excluded.pid,
              started_at = CURRENT_TIMESTAMP,
              job_token = excluded.job_token,
              log_path = excluded.log_path,
              finished_at = NULL
        WHERE app_deploy_job.recovery_pid IS NULL AND (app_deploy_job.status IN ('succeeded', 'failed')
           OR app_deploy_job.started_at < datetime('now', ?))`,
      [appId, kind, pid, logPath, appId, modifier]
    );
    return result.changes > 0;
  },

  // Current/most-recent job for an app, or null. Normalised to null (dbGet
  // yields undefined) because the API summary contract is `deploy: null`.
  getDeployJob: async (appId) => {
    const row = await dbGet('SELECT * FROM app_deploy_job WHERE app_id = ?', [appId]);
    return row ?? null;
  },

  // Advance the in-flight job's progress step. Returns the dbRun result so
  // callers/tests can observe a no-op (changes=0 on a missing row).
  // Owner-fenced (`AND pid = ?`): a job stolen through the stale window must
  // not be steppable by the original owner still running with its old handle —
  // DeployJobs passes process.pid so only the current pid-owner's writes land.
  // Terminal-fenced (`AND status = 'running'`): runner step reports are
  // fire-and-forget and node-sqlite3 runs statements in parallel absent
  // serialize(), so a slow advance can land AFTER finish() terminated the
  // row — without this guard it would rewrite the terminal step (a succeeded
  // job back off 'done', a failed one off its death step) on a row whose
  // outcome is already final.
  updateDeployJobStep: (appId, step, pid) => dbRun(
    "UPDATE app_deploy_job SET step = ? WHERE app_id = ? AND pid = ? AND status = 'running'",
    [step, appId, pid]
  ),

  // Fenced write of the job's log path (same ownership rule as step/finish).
  // DeployJobs.claim passes null to retract a path whose file could not be
  // created — a missing log file must never masquerade as a readable one.
  setDeployJobLogPath: (appId, logPath, pid) => dbRun(
    'UPDATE app_deploy_job SET log_path = ? WHERE app_id = ? AND pid = ?',
    [logPath ?? null, appId, pid]
  ),

  // Record the terminal outcome and release the lock. message defaults to
  // null, so finish({status:'succeeded'}) also wipes any stale failure text.
  // A plain UPDATE — a row already gone (app deleted mid-job) is a silent
  // no-op, never a throw, because fire-and-forget jobs must not crash on
  // losing the finish race against deleteApp's cascade.
  // Owner-fenced (`AND pid = ?`): without it, the previous owner of a stolen
  // stale job could terminate the NEW owner's in-flight run on its way out.
  // `step` is optional: passing it lands the terminal step in the SAME UPDATE
  // as status/finished_at (DeployJobs.finish passes 'done' only for ok:true —
  // there is no finish-then-advance window a late report could slip into);
  // omitting it (COALESCE keeps the old value) is what boot convergence and
  // failure paths do, so an interrupted or failed job keeps pointing at the
  // step it actually died on and never claims 'done'.
  finishDeployJob: (appId, { status, message, step, pid } = {}) => dbRun(
    `UPDATE app_deploy_job SET
       status = ?,
       message = ?,
       step = COALESCE(?, step),
       finished_at = CURRENT_TIMESTAMP
     WHERE app_id = ? AND pid = ?`,
    [status, message ?? null, step ?? null, appId, pid]
  ),

  // Record the unfinished recovery in the very same write that terminates
  // the old job. 0 means waiting, a positive PID owns the retry.
  interruptJob: (row, message, recover) => dbRun(
    `UPDATE app_deploy_job SET status='failed',message=?,finished_at=CURRENT_TIMESTAMP,
      recovery_pid=CASE WHEN ? AND kind='pull' AND EXISTS
        (SELECT 1 FROM apps WHERE id=app_id AND blue_green=1) THEN 0 END
      WHERE app_id=? AND pid=? AND job_token IS ? AND status='running'`,
    [message, Number(recover), row.app_id, row.pid, row.job_token]),
  pendingRecoveries: () => dbAll(
    `SELECT j.* FROM app_deploy_job j WHERE j.status='failed' AND j.recovery_pid IS NOT NULL`),
  ownRecovery: (row, owner) => dbRun(
    `UPDATE app_deploy_job SET recovery_pid=? WHERE app_id=? AND pid=? AND job_token IS ?
      AND status='failed' AND recovery_pid IS ?`, [owner, row.app_id, row.pid, row.job_token, row.recovery_pid]),
  // Jobs still 'running' — boot-time convergence input (crashed worker left
  // claims behind; reconcileOnBoot turns them terminal).
  listNonTerminalDeployJobs: () => dbAll(
    "SELECT * FROM app_deploy_job WHERE status NOT IN ('succeeded', 'failed')"
  ),

  // Batch read for the app-list summary (one query, never per-app N+1).
  // Empty input short-circuits: `WHERE app_id IN ()` is a syntax error.
  getDeployJobsByAppIds: async (appIds) => {
    if (!appIds.length) return [];
    const placeholders = appIds.map(() => '?').join(', ');
    return dbAll(`SELECT * FROM app_deploy_job WHERE app_id IN (${placeholders})`, appIds);
  },

  // Git-source queries (see app_git_source in schema.sql)
  getAppGitSource: (appId) => dbGet('SELECT * FROM app_git_source WHERE app_id = ?', [appId]),

  // The latest history ID also changes when an entire deploy starts and
  // finishes between two observations of the application.
  listBackupIds: () => dbAll('SELECT id FROM apps ORDER BY id'),
  getBackupGuard: id => dbGet(
    `SELECT a.*, g.deployed_commit AS revision, COALESCE(g.pending_restart,g.staged_commit) AS pending_restart,
      (SELECT MAX(id) FROM deployment_history WHERE app_id=a.id) AS generation,
      (EXISTS(SELECT 1 FROM app_deploy_job WHERE app_id=a.id AND status='running')
       OR EXISTS(SELECT 1 FROM app_git_source WHERE app_id=a.id AND last_status='updating')) AS busy
      FROM apps a LEFT JOIN app_git_source g ON g.app_id=a.id WHERE a.id=?`, [id]),
  getBackupStatus: id => dbGet(
    `SELECT b.attempted_at AS attemptedAt, b.outcome, b.saved_at AS lastSuccess, b.bytes, b.revision,
      c.checked_at AS checkedAt, c.repaired_at AS repairedAt, c.damaged
      FROM scheduled_backup_status b LEFT JOIN archive_checks c USING(app_id,saved_at) WHERE b.app_id=?`, [id]),
  recordBackup: (id, time, outcome, bytes = null, revision = null) => dbRun(
    `INSERT INTO scheduled_backup_status(app_id,attempted_at,outcome,saved_at,bytes,revision)
     SELECT id,?,?,?,?,? FROM apps WHERE id=?
     ON CONFLICT(app_id) DO UPDATE SET attempted_at=excluded.attempted_at, outcome=excluded.outcome,
       revision=CASE WHEN excluded.saved_at IS NULL THEN revision ELSE excluded.revision END,
       saved_at=COALESCE(excluded.saved_at,saved_at), bytes=COALESCE(excluded.bytes,bytes)
     WHERE excluded.attempted_at >= attempted_at`, [time, outcome, bytes === null ? null : time, bytes, revision, id]),

  rejectRevision: (id, sha) => dbRun(
    'INSERT OR REPLACE INTO rejected_revisions VALUES(?,?,?)', [id, sha, Date.now()]),
  rejectedRevision: id => dbGet('SELECT revision FROM rejected_revisions WHERE app_id=?', [id]),
  getUpdateDiagnostics: id => dbGet('SELECT * FROM app_update_status WHERE app_id = ?', [id]),
  noteWebhook: (id, result, verified = false) => dbRun(
    `INSERT INTO app_update_status(app_id, webhook_at, webhook_result, verified_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(app_id) DO UPDATE SET webhook_at = excluded.webhook_at, webhook_result = excluded.webhook_result,
       verified_at = COALESCE(excluded.verified_at, verified_at)`,
    [id, Date.now(), result, verified ? Date.now() : null]),
  // Do not let the completion of an older pull erase a newer webhook.
  recordHeadCheck: (id, sha, outcome) => dbRun(
    `INSERT INTO app_update_status(app_id, checked_at, outcome, pending)
     SELECT app_id, ?, CASE WHEN remote_commit IS ? THEN ? ELSE 'queued' END,
       remote_commit IS NOT ? FROM app_git_source WHERE app_id=? AND auto_update=1
     ON CONFLICT(app_id) DO UPDATE SET checked_at=excluded.checked_at,
       outcome=excluded.outcome,pending=excluded.pending`, [Date.now(), sha, outcome, sha, id]),
  recordUpdateCheck: (id, outcome, pending = false) => dbRun(
    `INSERT INTO app_update_status(app_id, checked_at, outcome, pending) VALUES (?, ?, ?, ?)
     ON CONFLICT(app_id) DO UPDATE SET checked_at = excluded.checked_at,
       outcome = excluded.outcome, pending = excluded.pending`,
    [id, Date.now(), outcome, Number(pending)]),
  automaticTargets: pollAll => dbAll(
    `SELECT g.app_id FROM app_git_source g LEFT JOIN app_update_status d ON g.app_id = d.app_id
      WHERE g.auto_update = 1 AND (? OR d.pending = 1) ORDER BY g.app_id`, [Number(pollAll)]),

  getAllAppGitSources: () => dbAll(`SELECT g.*,r.phase AS releasePhase,c.attempts AS cleanupAttempts
    FROM app_git_source g LEFT JOIN release_progress r ON r.app_id=g.app_id
    LEFT JOIN release_cleanup c ON c.app_id=g.app_id`),

  // Bind (or re-bind) the app's source. Re-binding is an UPDATE first, so every
  // omitted field keeps the stored value — a URL-only re-bind must not silently
  // re-enable auto-deploy, reset the branch, or rotate the webhook secret. Only
  // a first bind INSERTs, where omitted branch/auto_update take their defaults
  // ('main' / 1); a first bind still requires webhook_secret (NOT NULL).
  // UPDATE-then-INSERT (rather than INSERT ... ON CONFLICT) because SQLite
  // evaluates the INSERT row's NOT NULL constraints BEFORE conflict resolution.
  upsertAppGitSource: async ({ appId, url, branch, autoUpdate, webhookSecret }) => {
    const autoUpdateValue = autoUpdate === undefined || autoUpdate === null
      ? null
      : (autoUpdate ? 1 : 0);

    const updated = await dbRun(
      `UPDATE app_git_source SET
         url = ?,
         branch = COALESCE(?, branch),
         auto_update = COALESCE(?, auto_update),
         webhook_secret = COALESCE(?, webhook_secret),
         updated_at = CURRENT_TIMESTAMP
       WHERE app_id = ?`,
      [url, branch || null, autoUpdateValue, webhookSecret ?? null, appId]
    );
    if (updated.changes > 0) return updated;

    return dbRun(
      'INSERT INTO app_git_source (app_id, url, branch, auto_update, webhook_secret) VALUES (?, ?, ?, ?, ?)',
      [appId, url, branch || 'main', autoUpdateValue === null ? 1 : autoUpdateValue, webhookSecret ?? null]
    );
  },

  // Never replace a webhook which arrived while ls-remote was in flight.
  observeHead: (id, source, sha) => dbRun(
    `UPDATE app_git_source SET remote_commit=? WHERE app_id=? AND url=? AND branch=?
      AND remote_commit IS ? AND auto_update=1`, [sha, id, source.url, source.branch, source.remote_commit]),
  setGitRemoteCommit: (appId, sha) => dbRun(
    'UPDATE app_git_source SET remote_commit = ?, updated_at = CURRENT_TIMESTAMP WHERE app_id = ?',
    [sha, appId]
  ),

  setGitAutoUpdate: (appId, enabled) => dbRun(
    'UPDATE app_git_source SET auto_update = ?, updated_at = CURRENT_TIMESTAMP WHERE app_id = ?',
    [enabled ? 1 : 0, appId]
  ),

  // Drop deployment progress (new repo/branch binding) but keep the binding.
  resetGitSourceProgress: (appId) => dbRun(
    `UPDATE app_git_source SET
       deployed_commit = NULL, staged_commit = NULL,
       previous_commit = NULL,
       pending_restart = NULL,
       remote_commit = NULL,
       synced_at = NULL,
       last_status = 'idle',
       last_error = NULL,
       sync_started_at = NULL,
       updated_at = CURRENT_TIMESTAMP
     WHERE app_id = ?`,
    [appId]
  ),

  // Exclusive cross-worker sync claim: succeeds only when no other sync holds
  // a fresh claim. A claim older than staleMs is considered abandoned (crashed
  // worker) and may be stolen.
  claimGitSync: async (appId, staleMs, automatic = false) => {
    const modifier = `-${Math.max(1, Math.floor(staleMs / 1000))} seconds`;
    const result = await dbRun(
      `UPDATE app_git_source
          SET last_status = 'updating', sync_started_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP,
              release_id=lower(hex(randomblob(16))), attempted_sha=NULL, automatic=?
        WHERE app_id = ?
          AND NOT EXISTS (SELECT 1 FROM app_deploy_job WHERE app_id=app_git_source.app_id AND recovery_pid IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM release_cleanup WHERE app_id=app_git_source.app_id AND owner IS NOT NULL)
          AND (last_status != 'updating'
               OR sync_started_at IS NULL
               OR sync_started_at < datetime('now', ?))`,
      [Number(automatic), appId, modifier]
    );
    return result.changes > 0;
  },

  stageCheckout: (id, sha) => dbRun(
    `UPDATE app_git_source SET staged_commit=CASE WHEN deployed_commit IS NOT ? THEN ? END
       WHERE app_id=? AND last_status='updating'`, [sha, sha, id]),
  setPendingRestart: (appId, commit) => dbRun(
    'UPDATE app_git_source SET pending_restart = ? WHERE app_id = ?', [commit, appId]
  ),

  // Record the outcome of a claimed sync and release the claim. Omitted commit
  // values keep their stored value; synced_at only advances on success.
  finishGitSync: (appId, { status, error, deployedCommit, remoteCommit, pauseUpdates = false, recovered = false, promotePath = null, attemptedCommit = null } = {}) => dbRun(
    `UPDATE app_git_source SET
       last_status = ?, promote_path = ?, attempted_sha = ?,
       staged_commit = CASE WHEN ?='success' THEN NULL WHEN ?='staged' THEN ? ELSE staged_commit END,
       pending_restart = CASE WHEN ? THEN NULL ELSE pending_restart END,
       last_error = ?,
       previous_commit = CASE WHEN ? IS NOT NULL AND ? != deployed_commit THEN deployed_commit ELSE previous_commit END,
       auto_update = CASE WHEN ? OR (last_status='updating' AND automatic=1 AND ?='failed')
                          THEN 0 ELSE auto_update END,
       deployed_commit = COALESCE(?, deployed_commit),
       remote_commit = COALESCE(?, remote_commit),
       synced_at = CASE WHEN ? IS NOT NULL THEN CURRENT_TIMESTAMP ELSE synced_at END,
       sync_started_at = NULL,
       updated_at = CURRENT_TIMESTAMP
     WHERE app_id = ?`,
    [status, promotePath, attemptedCommit, status, status, attemptedCommit, status === 'success' || status === 'staged' || recovered ? 1 : 0, error ?? null, deployedCommit ?? null, deployedCommit ?? null, pauseUpdates ? 1 : 0, status,
      deployedCommit ?? null, remoteCommit ?? null, deployedCommit ?? null, appId]
  ),

  // Advertise a new remote commit without clobbering a fresh in-flight sync.
  // staleMs is config.git.staleSyncMs when called from the webhook handler.
  markGitUpdateAvailable: (appId, staleMs = 30 * 60 * 1000) => {
    const modifier = `-${Math.max(1, Math.floor(staleMs / 1000))} seconds`;
    return dbRun(
      `UPDATE app_git_source
          SET last_status = 'update_available', updated_at = CURRENT_TIMESTAMP
        WHERE app_id = ?
          AND (last_status != 'updating'
               OR sync_started_at IS NULL
               OR sync_started_at < datetime('now', ?))`,
      [appId, modifier]
    );
  },

  deleteAppGitSource: (appId) => dbRun('DELETE FROM app_git_source WHERE app_id = ?', [appId]),

  // npm install/build fingerprint state (see app_deploy_state in schema.sql)
  getAppDeployState: (appId) => dbGet(
    'SELECT install_fp, build_fp FROM app_deploy_state WHERE app_id = ?',
    [appId]
  ),

  // Upsert either or both fingerprints; passing null/undefined for a column
  // keeps the stored value (COALESCE), so install-success can persist before
  // build-success does. NULL build_fp cannot be re-set to null this way — fine,
  // build_fp only moves forward once a build runs.
  setUpDeployState: async (appId, { installFp, buildFp }) => dbRun(
    `INSERT INTO app_deploy_state (app_id, install_fp, build_fp) VALUES (?, ?, ?)
     ON CONFLICT(app_id) DO UPDATE SET
       install_fp = COALESCE(excluded.install_fp, app_deploy_state.install_fp),
       build_fp   = COALESCE(excluded.build_fp, app_deploy_state.build_fp),
       updated_at = CURRENT_TIMESTAMP`,
    [appId, installFp ?? null, buildFp ?? null]
  ),

  // Metrics queries (shared store for the cluster — see metrics table in schema.sql)
  // PM2 also lists the dashboard itself and unrelated processes. Match names
  // inside the write so an app deleted during a poll cannot break the batch.
  // 150 rows x 5 parameters stays under SQLite's older 999-variable limit.
  insertMetrics: async (samples) => {
    const inserted = [];
    for (let i = 0; i < samples.length; i += 150) {
      const batch = samples.slice(i, i + 150);
      const rows = await dbAll(
        `WITH samples(name, ts, cpu, memory, uptime_ms) AS (
           VALUES ${batch.map(() => '(?, ?, ?, ?, ?)').join(', ')}
         )
         INSERT INTO metrics (app_name, ts, cpu, memory, uptime_ms)
         SELECT s.name, s.ts, s.cpu, s.memory, s.uptime_ms
         FROM samples s JOIN apps a ON a.name = s.name
         RETURNING app_name`,
        batch.flatMap(s => [s.name, s.ts, s.cpu, s.memory, s.uptimeMs ?? null])
      );
      inserted.push(...rows.map(r => r.app_name));
    }
    return inserted;
  },

  getLatestMetric: (appName) => dbGet(
    'SELECT ts, cpu, memory, uptime_ms FROM metrics WHERE app_name = ? ORDER BY ts DESC, id DESC LIMIT 1',
    [appName]
  ),

  // One index seek per app via idx_metrics_app_ts (id is the rowid
  // tie-breaker), without loading or ranking the whole history.
  getLatestMetricsByAppId: () => dbAll(
    `SELECT a.id AS app_id, m.ts, m.cpu, m.memory, m.uptime_ms
     FROM apps a JOIN metrics m ON m.id = (
       SELECT id FROM metrics WHERE app_name = a.name
       ORDER BY ts DESC, id DESC LIMIT 1
     )`
  ),

  getMetricHistory: (appName) => dbAll(
    'SELECT ts, cpu, memory, uptime_ms FROM metrics WHERE app_name = ? ORDER BY ts ASC, id ASC',
    [appName]
  ),

  // Remove every sample for an app. The FK cascade covers databases created
  // with the current schema; this explicit delete also covers DBs whose metrics
  // table predates the FK (CREATE TABLE IF NOT EXISTS never rebuilds it).
  deleteMetricsForApp: (appName) => dbRun('DELETE FROM metrics WHERE app_name = ?', [appName]),

  // Keep only the newest `keep` samples for an app (ring-buffer semantics).
  pruneMetrics: (appName, keep) => dbRun(
    `DELETE FROM metrics WHERE app_name = ? AND id NOT IN (
       SELECT id FROM metrics WHERE app_name = ? ORDER BY ts DESC, id DESC LIMIT ?
     )`,
    [appName, appName, keep]
  ),

  // Proxy route queries (custom domain -> port/app mappings)
  listProxyRoutes: () => dbAll('SELECT * FROM proxy_routes ORDER BY id'),

  getProxyRouteById: (id) => dbGet('SELECT * FROM proxy_routes WHERE id = ?', [id]),

  createProxyRoute: (params) => dbRun(
    'INSERT INTO proxy_routes (host, target_type, target_port, target_app_id) VALUES (?, ?, ?, ?)',
    [params.host, params.target_type, params.target_port ?? null, params.target_app_id ?? null]
  ),

  updateProxyRoute: (id, params) => dbRun(
    'UPDATE proxy_routes SET host = ?, target_type = ?, target_port = ?, target_app_id = ? WHERE id = ?',
    [params.host, params.target_type, params.target_port ?? null, params.target_app_id ?? null, id]
  ),

  deleteProxyRoute: (id) => dbRun('DELETE FROM proxy_routes WHERE id = ?', [id]),

  // Proxy domain queries (pre-registered domain pool for custom-domain mapping)
  listProxyDomains: () => dbAll('SELECT * FROM proxy_domains ORDER BY id'),

  createProxyDomain: (params) => dbRun(
    'INSERT INTO proxy_domains (host) VALUES (?)',
    [params.host]
  ),

  deleteProxyDomain: (id) => dbRun('DELETE FROM proxy_domains WHERE id = ?', [id]),

  // User queries (admin auth)
  getUserCount: () => dbGet('SELECT COUNT(*) AS count FROM users'),

  getUserByUsername: (username) => dbGet('SELECT * FROM users WHERE username = ?', [username]),

  // Idempotent seed: under PM2 cluster several workers call ensureAdmin at boot
  // and all may pass the count check before any insert lands. ON CONFLICT makes
  // the duplicate inserts no-ops (changes=0) instead of UNIQUE-constraint errors.
  createUser: (username, passwordHash) => dbRun(
    'INSERT INTO users (username, password_hash) VALUES (?, ?) ON CONFLICT(username) DO NOTHING',
    [username, passwordHash]
  )
};

module.exports = {
  db,
  queries,
  dbReady,
  dbAll,
  dbRun,
  applyMigrations
};

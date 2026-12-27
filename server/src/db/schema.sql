-- Microverse Apps Table
-- Stores information about deployed applications

CREATE TABLE IF NOT EXISTS apps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  path TEXT NOT NULL,
  deploy_type TEXT CHECK(deploy_type IN ('npm', 'http-server', 'nginx')),
  port INTEGER,
  health_path TEXT,
  health_codes TEXT,
  auto_rollback INTEGER NOT NULL DEFAULT 0,
  is_default INTEGER NOT NULL DEFAULT 0,
  status TEXT CHECK(status IN ('running', 'stopped')) DEFAULT 'stopped',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Index for faster lookups
CREATE INDEX IF NOT EXISTS idx_apps_name ON apps(name);
CREATE INDEX IF NOT EXISTS idx_apps_status ON apps(status);

-- Trigger to update updated_at timestamp
CREATE TRIGGER IF NOT EXISTS update_apps_timestamp
AFTER UPDATE ON apps
FOR EACH ROW
BEGIN
  UPDATE apps SET updated_at = CURRENT_TIMESTAMP WHERE id = NEW.id;
END;

-- Per-app environment variables (injected into PM2 at start)
CREATE TABLE IF NOT EXISTS app_env (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id INTEGER NOT NULL,
  key TEXT NOT NULL,
  value TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (app_id) REFERENCES apps(id) ON DELETE CASCADE,
  UNIQUE(app_id, key)
);

CREATE INDEX IF NOT EXISTS idx_app_env_app_id ON app_env(app_id);

-- Admin user(s) for the admin login (single-admin in v1)
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Custom domain -> port/app reverse-proxy mappings (edge proxy, opt-in via PROXY_ENABLED)
CREATE TABLE IF NOT EXISTS proxy_routes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  host TEXT NOT NULL UNIQUE,
  target_type TEXT NOT NULL CHECK(target_type IN ('port','app')),
  target_port INTEGER,
  target_app_id INTEGER,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (target_app_id) REFERENCES apps(id) ON DELETE CASCADE,
  CHECK (
    (target_type='port' AND target_port IS NOT NULL AND target_app_id IS NULL) OR
    (target_type='app'  AND target_app_id IS NOT NULL AND target_port IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_proxy_routes_host ON proxy_routes(host);

-- Domain pool: pre-registered custom domains the admin can pick from when
-- creating a proxy_routes mapping. Purely a candidate list — only proxy_routes
-- (not this table) affects the rendered nginx config.
CREATE TABLE IF NOT EXISTS proxy_domains (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  host TEXT NOT NULL UNIQUE,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_proxy_domains_host ON proxy_domains(host);

-- npm deploy fingerprint state: lets Start skip `npm install` / `npm run build`
-- when package.json/lockfile (install) and the app tree (build) are unchanged
-- since the last successful run. Kept in the DB (not marker files in the app
-- dir) so zip-replacement cleanup never touches it. Cascades with the app row.
CREATE TABLE IF NOT EXISTS app_deploy_state (
  app_id INTEGER PRIMARY KEY,
  install_fp TEXT,
  build_fp TEXT,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (app_id) REFERENCES apps(id) ON DELETE CASCADE
);

-- Latest observation, separate from lifecycle intent. Shared by all dashboard workers.
CREATE TABLE IF NOT EXISTS process_observation (
  app_id INTEGER PRIMARY KEY REFERENCES apps(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,
  misses INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS reset_observation AFTER UPDATE OF status ON apps
WHEN NEW.status <> OLD.status
BEGIN
  DELETE FROM process_observation WHERE app_id = NEW.id;
END;

-- Resource-metric samples (CPU/memory). Written by ONE cluster worker's
-- MetricsSampler every METRICS_INTERVAL_MS and read by every worker — an
-- in-memory ring buffer was per-process, so under PM2 cluster GET /api/apps
-- returned whichever worker's view the load balancer hit. Bounded: the
-- sampler prunes each app to the newest METRICS_MAX_SAMPLES rows per tick.
CREATE TABLE IF NOT EXISTS metrics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  app_name TEXT NOT NULL,
  ts INTEGER NOT NULL,
  cpu REAL NOT NULL,
  memory INTEGER NOT NULL,
  uptime_ms INTEGER,
  -- Cascade with the app row (apps.name is UNIQUE): deleting an app removes its
  -- samples, so a later app reusing the name never inherits stale metrics.
  FOREIGN KEY (app_name) REFERENCES apps(name) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_metrics_app_ts ON metrics(app_name, ts);

-- Git-backed source bindings: one optional source per app. Kept separate from
-- apps so the binding (and its webhook secret) is additive and cascades with
-- the app row. `last_status` doubles as the cross-worker sync lock: a row in
-- 'updating' with a fresh sync_started_at is claimed; see queries.claimGitSync.
CREATE TABLE IF NOT EXISTS app_git_source (
  app_id INTEGER PRIMARY KEY,
  url TEXT NOT NULL,
  branch TEXT NOT NULL DEFAULT 'main',
  auto_update INTEGER NOT NULL DEFAULT 1,
  webhook_secret TEXT NOT NULL,
  deployed_commit TEXT,
  pending_restart TEXT,
  previous_commit TEXT,
  remote_commit TEXT,
  synced_at DATETIME,
  last_status TEXT NOT NULL DEFAULT 'idle',
  last_error TEXT,
  sync_started_at DATETIME,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (app_id) REFERENCES apps(id) ON DELETE CASCADE
);

-- Async deploy jobs (start / git pull): ONE row per app holding the current
-- or most recent job — same shape as app_deploy_state/app_git_source, so the
-- UI summary and the single-flight claim stay trivial. Terminal events are
-- kept separately in deployment_history.
--
-- `status` doubles as the cross-worker lock: 'running' with a fresh
-- started_at means an in-flight job holds the app; 'succeeded'/'failed' are
-- terminal and re-claimable. There is NO 'queued' status — winning a claim
-- means the job is running; the queue-wait is expressed by step='queued'.
--
-- The claim (queries.claimDeployJob) must NOT copy claimGitSync's plain-UPDATE
-- polarity: app_git_source already has a row by the time it claims, but
-- app_deploy_job does not exist for an app until its first deploy — a pure
-- UPDATE could never win that first claim. Hence INSERT ... ON CONFLICT DO
-- UPDATE ... WHERE (terminal OR stale), whose skipped update (changes=0) is
-- itself the single-flight signal. Cascades with the app row.
CREATE TABLE IF NOT EXISTS app_deploy_job (
  app_id      INTEGER PRIMARY KEY,   -- an app has at most one job: current or most recent
  kind        TEXT NOT NULL,         -- 'start' | 'pull'
  status      TEXT NOT NULL,         -- 'running' | 'succeeded' | 'failed' (terminal values free the lock)
  step        TEXT,                  -- 'queued' | git | validate | install | build | nginx | launch | proxy | done (utils/deploy-steps.js; array order IS execution order; gated steps only when that work runs)
  message     TEXT,                  -- failure summary for inline UI display at terminal status
  log_path    TEXT,                  -- data/deploy-logs/<app>-<epoch>.log
  pid         INTEGER,               -- process that owns the job; used for liveness checks
  started_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
  finished_at DATETIME,
  FOREIGN KEY (app_id) REFERENCES apps(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS http_observation (
  app_id INTEGER PRIMARY KEY REFERENCES apps(id) ON DELETE CASCADE,
  checked_at INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  detail TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS reset_http AFTER UPDATE OF status, port, health_path, health_codes ON apps
BEGIN
  DELETE FROM http_observation WHERE app_id = NEW.id;
END;

CREATE TABLE IF NOT EXISTS deployment_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  finished_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  revision TEXT,
  message TEXT
);
CREATE INDEX IF NOT EXISTS idx_history_app ON deployment_history(app_id, id);
CREATE TRIGGER IF NOT EXISTS prune_history AFTER INSERT ON deployment_history
BEGIN
  DELETE FROM deployment_history WHERE app_id = NEW.app_id AND id IN (
    SELECT id FROM deployment_history WHERE app_id = NEW.app_id ORDER BY id DESC LIMIT -1 OFFSET 30
  );
END;

-- A pull and its webhook equivalent are both recorded on Git claim release.
-- Record launches separately, including applications with no Git binding.
CREATE TRIGGER IF NOT EXISTS record_launch AFTER UPDATE OF status ON app_deploy_job
WHEN OLD.status = 'running' AND NEW.status IN ('succeeded','failed') AND NEW.kind = 'start'
BEGIN
  INSERT INTO deployment_history(app_id, kind, status, revision, message)
  VALUES (NEW.app_id, NEW.kind, NEW.status,
    (SELECT deployed_commit FROM app_git_source WHERE app_id = NEW.app_id), substr(NEW.message, 1, 2000));
END;

-- At most one diagnostic record per binding. A new repository or secret
-- must not inherit proof of delivery from a previous webhook.
CREATE TABLE IF NOT EXISTS app_update_status (
  app_id INTEGER PRIMARY KEY REFERENCES app_git_source(app_id) ON DELETE CASCADE,
  webhook_at INTEGER,
  webhook_result TEXT,
  verified_at INTEGER,
  checked_at INTEGER,
  outcome TEXT,
  pending INTEGER NOT NULL DEFAULT 0
);
CREATE TRIGGER IF NOT EXISTS clear_update_status AFTER UPDATE OF url, branch, webhook_secret ON app_git_source
WHEN OLD.url IS NOT NEW.url OR OLD.branch IS NOT NEW.branch OR OLD.webhook_secret IS NOT NEW.webhook_secret
BEGIN
  DELETE FROM app_update_status WHERE app_id = NEW.app_id;
END;

-- Keep delivery history when an operator pauses or resumes a binding. An
-- old queue item or failure badge no longer represents the new setting.
CREATE TRIGGER IF NOT EXISTS reset_update_schedule AFTER UPDATE OF auto_update ON app_git_source
WHEN OLD.auto_update IS NOT NEW.auto_update
BEGIN
  UPDATE app_update_status SET outcome = NULL, checked_at = NULL, pending = 0
  WHERE app_id = NEW.app_id;
END;

-- One bounded record per app. Failed attempts must preserve the last
-- successful archive time and size, without storing paths or raw errors.
CREATE TABLE IF NOT EXISTS scheduled_backup_status (
  app_id INTEGER PRIMARY KEY REFERENCES apps(id) ON DELETE CASCADE,
  attempted_at INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  saved_at INTEGER,
  bytes INTEGER
);

-- The public port remains on apps. Each isolated checkout owns a different
-- internal port. Joining on apps.path selects the active backend atomically.
CREATE TABLE IF NOT EXISTS release_slots (
  app_id INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  path TEXT NOT NULL UNIQUE,
  port INTEGER NOT NULL UNIQUE CHECK(port BETWEEN 1 AND 65535),
  PRIMARY KEY(app_id, path)
);

-- Durable ownership outlives port leases, including when the strategy is
-- later disabled. Never adopt or delete a pre-existing hidden directory.
CREATE TABLE IF NOT EXISTS release_directories (
  app_id INTEGER PRIMARY KEY REFERENCES apps(id) ON DELETE CASCADE,
  path TEXT NOT NULL UNIQUE
);

-- Kept independently of PM2 so a replacement worker can distinguish
-- unconfirmed traffic from an already committed release during drain.
CREATE TABLE IF NOT EXISTS release_progress (
  app_id INTEGER PRIMARY KEY REFERENCES apps(id) ON DELETE CASCADE,
  base_dir TEXT NOT NULL, base_sha TEXT, target_dir TEXT NOT NULL, target_sha TEXT,
  phase TEXT NOT NULL, started INTEGER NOT NULL, deadline INTEGER, finished INTEGER,
  peak_cpu REAL, peak_memory INTEGER
);

-- Only archive identifiers are retained, never filesystem paths.
CREATE TABLE IF NOT EXISTS archive_revisions (
  app_id INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  saved_at INTEGER NOT NULL, revision TEXT NOT NULL, PRIMARY KEY(app_id, saved_at)
);
CREATE INDEX IF NOT EXISTS archive_revision_lookup ON archive_revisions(app_id,revision,saved_at);

-- Track per-job samples as they arrive. Keep peaks with the bounded history
-- even when the metrics sampler rotates individual readings.
CREATE TABLE IF NOT EXISTS job_samples (
  app_id INTEGER PRIMARY KEY REFERENCES app_deploy_job(app_id) ON DELETE CASCADE,
  started INTEGER NOT NULL, peak_cpu REAL, peak_memory INTEGER, history_id INTEGER
);
CREATE TABLE IF NOT EXISTS deployment_stats (
  history_id INTEGER PRIMARY KEY REFERENCES deployment_history(id) ON DELETE CASCADE,
  duration_ms INTEGER, peak_cpu REAL, peak_memory INTEGER
);
CREATE TRIGGER IF NOT EXISTS measure_new_job AFTER INSERT ON app_deploy_job
WHEN NEW.status='running' BEGIN
  DELETE FROM job_samples WHERE app_id=NEW.app_id;
  INSERT INTO job_samples(app_id,started) VALUES(NEW.app_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER));
END;
CREATE TRIGGER IF NOT EXISTS measure_next_job AFTER UPDATE OF started_at ON app_deploy_job
WHEN NEW.status='running' BEGIN
  DELETE FROM job_samples WHERE app_id=NEW.app_id;
  INSERT INTO job_samples(app_id,started) VALUES(NEW.app_id,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER));
END;
CREATE TRIGGER IF NOT EXISTS track_job_sample AFTER INSERT ON metrics
BEGIN
  UPDATE job_samples SET peak_cpu=MAX(COALESCE(peak_cpu,0),NEW.cpu), peak_memory=MAX(COALESCE(peak_memory,0),NEW.memory)
   WHERE app_id=(SELECT a.id FROM apps a JOIN app_deploy_job j ON a.id=j.app_id
                 WHERE a.name=NEW.app_name AND j.status='running') AND NEW.ts>=started;
END;
CREATE TRIGGER IF NOT EXISTS attach_job_metrics AFTER INSERT ON deployment_history
BEGIN
  UPDATE job_samples SET history_id=NEW.id WHERE app_id=NEW.app_id AND EXISTS
    (SELECT 1 FROM app_deploy_job WHERE app_id=NEW.app_id AND
      ((NEW.kind='git' AND kind='pull' AND status='running') OR (NEW.kind='start' AND kind='start')));
  INSERT OR REPLACE INTO deployment_stats(history_id,duration_ms,peak_cpu,peak_memory)
    SELECT NEW.id, MAX(0,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)-started),peak_cpu,peak_memory
    FROM job_samples WHERE app_id=NEW.app_id AND history_id=NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS finalize_pull_metrics AFTER UPDATE OF status ON app_deploy_job
WHEN NEW.kind='pull' AND OLD.status='running' AND NEW.status IN ('failed','succeeded')
BEGIN
  UPDATE deployment_stats SET (duration_ms,peak_cpu,peak_memory)=(
    SELECT MAX(0,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)-started),peak_cpu,peak_memory
    FROM job_samples WHERE app_id=NEW.app_id)
    WHERE history_id=(SELECT history_id FROM job_samples WHERE app_id=NEW.app_id);
END;

-- A retirement is independent of the release outcome. The owner fences a
-- short PM2 operation against deployment claims on other cluster workers.
CREATE TABLE IF NOT EXISTS release_cleanup (
  app_id INTEGER PRIMARY KEY REFERENCES apps(id) ON DELETE CASCADE,
  token TEXT NOT NULL, active_dir TEXT NOT NULL, retired_dir TEXT NOT NULL,
  generation INTEGER NOT NULL, worker_pid INTEGER, owner INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS rejected_revisions (
  app_id INTEGER PRIMARY KEY REFERENCES app_git_source(app_id) ON DELETE CASCADE,
  revision TEXT NOT NULL, rejected_at INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS clear_rejected_revision AFTER UPDATE OF deployed_commit ON app_git_source
WHEN NEW.last_status='success' BEGIN
  DELETE FROM rejected_revisions WHERE app_id=NEW.app_id AND revision=NEW.deployed_commit;
  UPDATE app_update_status SET outcome=NULL, checked_at=NULL
    WHERE app_id=NEW.app_id AND outcome='quarantined';
END;
CREATE TRIGGER IF NOT EXISTS clear_rebound_revision AFTER UPDATE OF url,branch ON app_git_source
WHEN OLD.url<>NEW.url OR OLD.branch<>NEW.branch BEGIN
  DELETE FROM rejected_revisions WHERE app_id=NEW.app_id;
END;

-- A deleted app can still be restored from its ZIP. Keep the expected
-- contents independently of both the file and the active app row.
CREATE TABLE IF NOT EXISTS archive_checks (
  app_id INTEGER NOT NULL, name TEXT NOT NULL, saved_at INTEGER NOT NULL,
  revision TEXT, bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, checked_at INTEGER,
  changed REAL, damaged INTEGER DEFAULT 0, repaired_at INTEGER,
  PRIMARY KEY(app_id,saved_at)
);
CREATE INDEX IF NOT EXISTS archive_time ON archive_checks(saved_at);
CREATE INDEX IF NOT EXISTS archive_digest ON archive_checks(sha256);

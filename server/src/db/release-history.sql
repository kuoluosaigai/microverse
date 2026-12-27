-- Install only after the additive column migrations. A recovery worker
-- can settle a job repeatedly without recording another Git outcome.
BEGIN IMMEDIATE;
CREATE UNIQUE INDEX IF NOT EXISTS unique_release ON deployment_history(release_id);
DROP TRIGGER IF EXISTS record_git;
CREATE TRIGGER record_git AFTER UPDATE OF last_status ON app_git_source
WHEN OLD.last_status='updating' AND NEW.last_status IN ('success','failed','staged')
BEGIN
  INSERT INTO deployment_history(app_id, kind, status, revision, message, release_id, phase, trace)
  VALUES (NEW.app_id, 'git', CASE NEW.last_status WHEN 'success' THEN 'succeeded' WHEN 'staged' THEN 'staged' ELSE 'failed' END,
    CASE WHEN NEW.last_status='success' THEN NEW.deployed_commit
         WHEN NEW.automatic=1 THEN NEW.attempted_sha ELSE COALESCE(NEW.attempted_sha,OLD.pending_restart) END,
    substr(NEW.last_error,1,2000), NEW.release_id,
    CASE WHEN NEW.last_status='staged' THEN 'staged' ELSE (SELECT phase FROM release_progress WHERE app_id=NEW.app_id AND release_id=NEW.release_id) END,
    (SELECT trace FROM release_progress WHERE app_id=NEW.app_id AND release_id=NEW.release_id))
    ON CONFLICT(release_id) DO NOTHING;
  INSERT INTO rejected_revisions(app_id,revision,rejected_at)
    SELECT NEW.app_id,NEW.attempted_sha,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
    WHERE NEW.automatic=1 AND NEW.last_status='failed' AND length(NEW.attempted_sha)=40
      AND NEW.attempted_sha NOT GLOB '*[^0-9a-f]*' AND NEW.attempted_sha IS NOT NEW.deployed_commit
    ON CONFLICT(app_id) DO UPDATE SET revision=excluded.revision,rejected_at=excluded.rejected_at;
END;

CREATE TRIGGER IF NOT EXISTS finalize_release AFTER UPDATE OF phase,trace ON release_progress
WHEN NEW.release_id IS NOT NULL BEGIN
  UPDATE deployment_history SET phase=NEW.phase, trace=NEW.trace
    WHERE release_id=NEW.release_id AND app_id=NEW.app_id;
END;
COMMIT;

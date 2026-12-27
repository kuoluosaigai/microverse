const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { dbAll, dbRun, queries } = require('../db');
const { digest } = require('./snapshots');

const timestamp = name => Number(/^microverse-(\d{13})\.zip$/.exec(name)?.[1]) || null;

async function remember(app, now, file, sha, repaired) {
  const info = await fs.lstat(file);
  if (!info.isFile() || await digest(file) !== sha) throw Error('Archive verification failed');
  await dbRun(`INSERT OR REPLACE INTO archive_checks
    (app_id,name,saved_at,revision,bytes,sha256,checked_at,changed,repaired_at)
    VALUES(?,?,?,?,?,?,?,?,?)`,
  [app.id, app.name, now, app.revision, info.size, sha, now, info.ctimeMs, repaired ? now : null]);
}

// Never trust a timestamp in a directory listing as proof of publication.
async function inspect(id, dir, now) {
  const last = await queries.getBackupStatus(id);
  if (!last?.lastSuccess) return {};
  const at = last.lastSuccess;
  const [row] = await dbAll('SELECT * FROM archive_checks WHERE app_id=? AND saved_at=?', [id, at]);
  if (!row) return {}; // Generate a fresh reference for legacy backups.
  const name = 'microverse-' + at + '.zip';
  const file = path.join(dir, name);
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size !== row.bytes) throw Error('Archive size changed');
    if (row.damaged || stat.ctimeMs !== row.changed || now - row.checked_at >= 6 * 3600000) {
      if (await digest(file) !== row.sha256) throw Error('Archive content changed');
      await dbRun('UPDATE archive_checks SET checked_at=?,changed=?,damaged=0 WHERE app_id=? AND saved_at=?',
        [now, stat.ctimeMs, id, at]);
    }
    return { verified: at };
  } catch {
    await dbRun('UPDATE archive_checks SET damaged=1 WHERE app_id=? AND saved_at=?', [id, at]);
    await dbRun('DELETE FROM archive_revisions WHERE app_id=? AND saved_at=?', [id, at]);
    return { damaged: name };
  }
}

async function identify(input, originalName, manifest, expected) {
  const sha = Buffer.isBuffer(input) ? createHash('sha256').update(input).digest('hex') : await digest(input);
  if (expected && expected !== sha) throw Error('Invalid backup file: changed after inspection');
  const stamp = timestamp(path.basename(originalName || (typeof input === 'string' ? input : '')));
  // Renaming a known ZIP must not silently downgrade a mismatch to an
  // unverified import. The embedded timestamp identifies the scheduled copy.
  const savedAt = Number.isSafeInteger(manifest.savedAt) ? manifest.savedAt : null;
  if (savedAt && stamp && stamp !== savedAt) throw Error('Invalid backup file: scheduled archive mismatch');
  const rows = await dbAll('SELECT * FROM archive_checks WHERE saved_at=? OR sha256=?', [stamp ?? savedAt, sha]);
  const dated = rows.filter(r => r.saved_at === (stamp ?? savedAt) && (stamp || r.name === manifest.name));
  const match = (dated.length ? dated : rows).find(r => r.sha256 === sha && r.name === manifest.name &&
    r.revision === (manifest.revision ?? null));
  if (dated.length && !match) throw Error('Invalid backup file: scheduled archive mismatch');
  return { name: manifest.name, revision: /^[0-9a-f]{40}$/.test(manifest.revision) ? manifest.revision : null,
    savedAt: match?.saved_at ?? savedAt, verified: !!match, sha256: sha };
}

async function retain(id, times) {
  await dbRun('DELETE FROM archive_checks WHERE app_id=? AND saved_at NOT IN (SELECT value FROM json_each(?))',
    [id, JSON.stringify(times)]);
}

module.exports = { inspect, identify, remember, retain };

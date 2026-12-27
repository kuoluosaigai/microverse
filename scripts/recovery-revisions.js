// Keep the offline CLI independent of the live database singleton. Never
// resolve HEAD against the enclosing repository or a metadata-supplied path.
const fs = require('node:fs/promises');
const path = require('node:path');
const execFile = require('node:util').promisify(require('node:child_process').execFile);
const { withDatabase } = require('../server/src/services/snapshots');

async function checkoutHead(dir, name) {
  const git = await fs.lstat(path.join(dir, '.git')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!git) return null;
  if (!git.isDirectory()) throw Error('Expected a self-contained Git checkout for ' + name);
  try {
    const { stdout } = await execFile('git', ['--git-dir=.git', 'rev-parse', '--verify', 'HEAD^{commit}'], {
      cwd: dir, timeout: 10000, env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: require('node:os').devNull, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' }
    });
    const head = stdout.trim();
    if (/^[0-9a-f]{40}$/.test(head)) return head;
  } catch { /* Do not expose Git configuration or paths. */ }
  throw Error('Cannot verify Git HEAD for ' + name);
}

// Older bundles have no revision manifest. Check their SQLite record against
// the actual checkout too. Uninitialized bindings may have neither revision.
async function revisions(db, apps, root) {
  const rows = await withDatabase(db, async query => {
    const tables = new Set((await query("SELECT name FROM sqlite_master WHERE type='table'")).map(t => t.name));
    if (tables.has('app_deploy_job') && (await query("SELECT 1 FROM app_deploy_job WHERE status='running' LIMIT 1")).length) {
      throw Error('A deployment is running. Wait for completion before migration.');
    }
    if (!tables.has('app_git_source')) return [];
    const rejected = tables.has('rejected_revisions')
      ? '(SELECT revision FROM rejected_revisions WHERE app_id=g.app_id)' : 'NULL';
    return query('SELECT g.*, ' + rejected + ' AS rejected FROM app_git_source g ORDER BY app_id');
  });
  const byId = new Map(apps.map(a => [a.id, a]));
  const records = [];
  for (const row of rows) {
    const app = byId.get(row.app_id);
    if (!app) throw Error('Missing application for Git binding');
    if (row.staged_commit || row.pending_restart || row.last_status === 'updating') {
      throw Error('Unconfirmed revision for ' + app.name + '. Finish or roll back the deployment before migration.');
    }
    const head = await checkoutHead(root ? path.join(root, app.name) : app.path, app.name);
    const confirmed = row.deployed_commit || null;
    if (head !== confirmed || (head && head === row.rejected)) {
      throw Error('Git HEAD does not match a confirmed release for ' + app.name + '. Verify the checkout or roll back before migration.');
    }
    records.push({ id: app.id, confirmed, head, rejected: row.rejected || null });
  }
  return records;
}

module.exports = { revisions };

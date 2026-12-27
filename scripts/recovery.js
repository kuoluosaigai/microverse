#!/usr/bin/env node
// Offline only. Never attach an imported database to the running platform.
// Paths inside a bundle are computed locally, never taken from its inventory.
const fs = require('node:fs/promises');
const path = require('node:path');
const { digest, inventoryDigest, verifyImage, withDatabase, verifyDatabase } = require('../server/src/services/snapshots');
const { revisions } = require('./recovery-revisions');
const { isValidAppName } = require('../server/src/utils/validate-app-name');
const { isPathSafe, getAppsDir } = require('../server/src/utils/path-helper');

async function walk(dir, visit, prefix = '', exporting = false) {
  for (const name of (await fs.readdir(dir)).sort()) {
    if (exporting && (name === 'node_modules' || /^pm2\..*\.config\.cjs$/.test(name))) continue;
    const file = path.join(dir, name);
    const relative = prefix + name;
    const stat = await fs.lstat(file);
    if (stat.isDirectory()) {
      await visit(file, relative, stat);
      await walk(file, visit, relative + '/', exporting);
    } else if (stat.isFile()) {
      await visit(file, relative, stat);
    } else {
      throw new Error('Move links and special files outside the bundle before export: ' + relative);
    }
  }
}

async function copyTree(source, dest, exporting = false) {
  if (!(await fs.lstat(source)).isDirectory()) throw new Error('Expected a data directory');
  if (isPathSafe(await fs.realpath(path.dirname(dest)), await fs.realpath(source))) {
    throw new Error('Destination must be outside the source');
  }
  await fs.mkdir(dest, { mode: 0o700 });
  await walk(source, async (file, relative, stat) => {
    const target = path.join(dest, relative);
    if (stat.isDirectory()) return fs.mkdir(target, { mode: 0o700 });
    await fs.copyFile(file, target, fs.constants.COPYFILE_EXCL);
    await fs.chmod(target, stat.mode & 0o111 ? 0o700 : 0o600);
  }, '', exporting);
}

async function inventory(dir) {
  const files = [];
  await walk(dir, async (file, relative, stat) => {
    if (relative !== 'manifest.json') files.push([relative, stat.isFile() ? await digest(file) : null]);
  });
  return files;
}

async function inspect(db) {
  await verifyDatabase(db);
  return withDatabase(db, async query => {
    if ((await query('PRAGMA foreign_key_check')).length) throw new Error('Broken database references');
    if (!(await query('SELECT id FROM users LIMIT 1')).length) throw new Error('Missing administrator');
    const apps = await query('SELECT id, name, path, deploy_type FROM apps ORDER BY id');
    if (apps.some(a => !isValidAppName(a.name) || !Number.isSafeInteger(a.id))) throw new Error('Invalid app record');
    return apps;
  });
}

async function fresh(dir, work) {
  // mkdir is exclusive. Never overwrite, merge into or clean an existing tree.
  await fs.mkdir(dir, { mode: 0o700 });
  try { return await work(); }
  catch (error) {
    await fs.rm(dir, { recursive: true, force: true });
    throw error;
  }
}

async function exportBundle(dest, config) {
  const appsRoot = await fs.realpath(getAppsDir());
  const runtime = config.deployment.runtimeDir;
  return fresh(dest, async () => {
    const db = path.join(dest, 'platform.sqlite');
    await withDatabase(config.database.path, query => query('VACUUM INTO ?', [db]));
    await fs.chmod(db, 0o600);
    const apps = await inspect(db);
    const records = await revisions(db, apps);
    if (runtime && apps.some(a => a.deploy_type === 'npm') && !(await fs.stat(runtime)).isDirectory()) {
      throw Error('Managed runtime root is unavailable');
    }
    await fs.mkdir(path.join(dest, 'apps'));
    await fs.mkdir(path.join(dest, 'runtime'));
    for (const app of apps) {
      const real = await fs.realpath(app.path);
      if (path.dirname(real) !== appsRoot) throw new Error('Check app directory for ' + app.name);
      await copyTree(app.path, path.join(dest, 'apps', app.name), true);
      if (runtime) {
        const key = app.id + '-' + app.name;
        const source = path.join(runtime, key);
        const present = await fs.lstat(source).catch(err => { if (err.code !== 'ENOENT') throw err; });
        if (present) await copyTree(source, path.join(dest, 'runtime', key));
      }
    }
    const manifest = { version: 2, revisions: records, files: await inventory(dest) };
    await fs.writeFile(path.join(dest, 'manifest.json'), JSON.stringify(manifest), { mode: 0o600, flag: 'wx' });
    // Refuse to publish if a checkout changed while it was being copied.
    return verifyBundle(dest);
  });
}

async function verifyBundle(source) {
  const files = await inventory(source);
  const manifest = JSON.parse(await fs.readFile(path.join(source, 'manifest.json'), 'utf8'));
  if (![1, 2].includes(manifest.version) || JSON.stringify(files) !== JSON.stringify(manifest.files)) {
    throw new Error('Bundle integrity check failed');
  }
  const apps = await inspect(path.join(source, 'platform.sqlite'));
  for (const app of apps) {
    if (!(await fs.stat(path.join(source, 'apps', app.name))).isDirectory()) throw new Error('Missing app directory');
  }
  const records = await revisions(path.join(source, 'platform.sqlite'), apps, path.join(source, 'apps'));
  if (manifest.version === 2 && JSON.stringify(records) !== JSON.stringify(manifest.revisions)) {
    throw Error('Bundle revision inventory mismatch');
  }
  return apps.length;
}

async function restore(source, dest, databaseOnly = false, expected) {
  if (databaseOnly && expected) await verifyImage(source, expected);
  if (databaseOnly) await inspect(source);
  else await verifyBundle(source);
  if (isPathSafe(dest, source)) throw new Error('Destination must be outside the source');
  return fresh(dest, async () => {
    const db = path.join(dest, 'platform.sqlite');
    const appsDir = path.join(dest, 'apps');
    const runtime = path.join(dest, 'runtime');
    if (databaseOnly) {
      await withDatabase(source, query => query('VACUUM INTO ?', [db]));
      await fs.mkdir(appsDir);
      await fs.mkdir(runtime);
    } else {
      for (const name of ['apps', 'runtime']) await copyTree(path.join(source, name), path.join(dest, name));
      for (const name of ['platform.sqlite', 'manifest.json']) await fs.copyFile(path.join(source, name), path.join(dest, name));
      await verifyBundle(dest);
      await fs.unlink(path.join(dest, 'manifest.json'));
    }
    await fs.chmod(db, 0o600);
    const apps = await inspect(db);
    await withDatabase(db, async query => {
      await query('BEGIN IMMEDIATE');
      const tables = new Set((await query("SELECT name FROM sqlite_master WHERE type='table'")).map(row => row.name));
      for (const name of ['release_cleanup', ...(databaseOnly ? ['rejected_revisions'] : []), 'job_samples', 'archive_revisions', 'release_progress', 'release_slots', 'release_directories', 'app_deploy_job', 'app_deploy_state', 'process_observation',
        'http_observation', 'metrics', 'app_update_status', 'scheduled_backup_status']) {
        if (tables.has(name)) await query('DELETE FROM ' + name);
      }
      for (const app of apps) {
        const dir = path.join(appsDir, app.name);
        if (databaseOnly) await fs.mkdir(dir);
        await query("UPDATE apps SET path=?,status='stopped',port=NULL WHERE id=?", [dir, app.id]);
      }
      const columns = (await query('PRAGMA table_info(app_git_source)')).map(c => c.name);
      const clear = ['promote_path', 'pending_restart', ...(databaseOnly ? ['previous_commit', 'deployed_commit', 'staged_commit'] : [])]
        .filter(c => columns.includes(c)).map(c => ', ' + c + '=NULL').join('');
      await query("UPDATE app_git_source SET auto_update=0,last_status='idle',sync_started_at=NULL,last_error=NULL" + clear);
      await query('COMMIT');
    }, true);
    if (databaseOnly && expected &&
        (await inventoryDigest(db) !== expected.inventory || await digest(source) !== expected.sha256)) {
      throw Error('Restored snapshot does not match its recorded inventory');
    }
    const verified = await inspect(db);
    if (!databaseOnly) await revisions(db, verified, appsDir);
    const settings = { DB_PATH: db, APPS_DIR: appsDir, APP_RUNTIME_ROOT: runtime,
      SESSION_DB_PATH: path.join(dest, 'sessions.sqlite'), SELF_UPDATE_AUTO: 'false', GIT_POLL_ENABLED: 'false' };
    await fs.writeFile(path.join(dest, 'paths.env'),
      Object.entries(settings).map(([key, value]) => key + '=' + JSON.stringify(value)).join('\n') + '\n', { mode: 0o600 });
    return apps.length;
  });
}

async function main([command, source, dest, key]) {
  process.umask(0o077);
  const archive = require('./recovery-archive');
  if (command === 'keygen' && source) return archive.generateKey(path.resolve(source));
  if (command === 'seal' && source && dest && key) {
    return archive.seal(path.resolve(source), path.resolve(dest), path.resolve(key));
  }
  if (command === 'verify-sealed' && source && dest) {
    const count = await archive.unseal(path.resolve(source), path.resolve(dest), require('node:os').tmpdir(), verifyBundle);
    console.log('Verified apps:', count);
    return;
  }
  if (command === 'restore-sealed' && source && dest && key) {
    const count = await archive.unseal(path.resolve(source), path.resolve(key), path.dirname(path.resolve(dest)),
      bundle => restore(bundle, path.resolve(dest)));
    console.log('Restored stopped apps:', count, 'Review paths.env before use.');
    return;
  }
  if (!source || !['export', 'verify', 'restore', 'restore-db'].includes(command) ||
      (command.startsWith('restore') && !dest)) {
    throw new Error('Usage: npm run recovery -- export <new-dir> | verify <bundle> | restore <bundle> <new-dir> | restore-db <snapshot.sqlite> <new-dir> [snapshot-status.json] | keygen <new-key> | seal <bundle> <new-file> <key> | verify-sealed <file> <key> | restore-sealed <file> <new-dir> <key>');
  }
  const src = path.resolve(source);
  if (command === 'export') {
    console.log('Exported apps:', await exportBundle(src, require('../server/src/config')));
    console.log('Sensitive files. Encrypt before transporting off host.');
  } else if (command === 'verify') {
    console.log('Verified apps:', await verifyBundle(src));
  } else {
    let expected;
    if (command === 'restore-db') {
      if (key) {
        const status = JSON.parse(await fs.readFile(path.resolve(key), 'utf8'));
        expected = status.image;
        if (!expected || expected.savedAt !== status.savedAt) throw Error('Invalid snapshot reference');
      } else {
        console.warn('No snapshot reference supplied. Snapshot freshness cannot be verified.');
      }
    }
    const count = await restore(src, path.resolve(dest), command === 'restore-db', expected);
    console.log('Restored stopped apps:', count, 'Review paths.env, credentials, external storage and port mappings before use.');
    if (command === 'restore-db') console.log('Metadata only. Restore application files and runtime data separately.');
  }
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
module.exports = { walk, verifyBundle, exportBundle, restore };

const fs = require('node:fs/promises');
const path = require('node:path');
const { getAppsDir, isPathSafe } = require('../utils/path-helper');

// Managed checkouts are replaceable. Keep runtime files and archives outside
// them and never follow a per-app symlink into another application's storage.
async function storageDir(root, app) {
  if (!path.isAbsolute(root)) throw new Error('Storage root must be absolute');
  if (!Number.isSafeInteger(app.id) || !/^[a-zA-Z0-9_-]+$/.test(app.name)) throw new Error('Invalid storage key');
  const apps = await fs.realpath(getAppsDir());
  if (isPathSafe(root, apps)) throw new Error('Storage must be outside APPS_DIR');
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const base = await fs.realpath(root);
  if (isPathSafe(base, apps)) throw new Error('Storage must be outside APPS_DIR');
  const dir = path.join(base, app.id + '-' + app.name);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (await fs.realpath(dir) !== dir) throw new Error('Storage directory cannot be a symlink');
  return dir;
}

module.exports = { storageDir };

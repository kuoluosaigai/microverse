const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');
const crc32 = require('node:zlib').crc32 || require('buffer-crc32').unsigned;
const yazl = require('yazl');
const yauzl = require('yauzl');
const { queries } = require('../db');
const AppManager = require('./app-manager');
const pathHelper = require('../utils/path-helper');
const { validateManifest } = require('../utils/validate-manifest');
const { isSafeEntry } = require('../utils/validate-zip');
const { validateGitUrl, validateGitBranch } = require('../utils/validate-git-source');
const { validateHealth } = require('./readiness');
const config = require('../config');

const MANIFEST_NAME = 'microverse-manifest.json';
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MANIFEST_LIMIT = 4 * 1024 * 1024;

// Only declarative hints. Never include webhook secrets or make network or
// proxy changes based on a user-supplied archive.
function checklist(data) {
  const git = data?.git;
  return {
    git: git && !validateGitUrl(git.url) && !validateGitBranch(git.branch)
      ? { url: git.url, branch: git.branch } : null,
    domains: Array.isArray(data?.domains)
      ? data.domains.filter(host => typeof host === 'string' && /^[a-z0-9.-]{1,253}$/i.test(host)) : [],
    wasDefault: data?.wasDefault === true,
    missingEnv: Array.isArray(data?.missingEnv)
      ? data.missingEnv.filter(key => typeof key === 'string' && ENV_KEY_RE.test(key)) : []
  };
}

async function addTree(zip, dir, relative, includeEnv, stats) {
  for await (const file of await fs.promises.opendir(dir)) {
    if (zip.outputStream.destroyed) return;
    const name = file.name;
    if (name === '.git' || file.isSymbolicLink()) continue;
    if (!includeEnv && (/^\.env(?:\.|$)/i.test(name) || /^pm2\..*\.config\.cjs$/i.test(name))) continue;
    const full = path.join(dir, name);
    const entry = relative + '/' + name;
    if (file.isDirectory()) {
      zip.addEmptyDirectory(entry);
      await addTree(zip, full, entry, includeEnv, stats);
    } else if (file.isFile()) {
      // The archive opens one file at a time, respecting HTTP backpressure.
      const { mode, mtime } = await fs.promises.lstat(full);
      zip.addReadStreamLazy(entry, { mode, mtime }, callback => {
        if (zip.outputStream.destroyed) return callback(new Error('Download cancelled'));
        const input = fs.createReadStream(full, { flags: fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) });
        input.on('data', chunk => { stats.extracted += chunk.length; });
        const cancel = () => input.destroy();
        zip.outputStream.once('close', cancel);
        input.once('close', () => zip.outputStream.off('close', cancel));
        input.once('error', error => zip.outputStream.destroy(error));
        callback(null, input);
      });
    }
  }
}

function checkIntegrity(entry) {
  let crc = 0;
  return new Transform({
    transform(chunk, _, done) {
      crc = crc32(chunk, crc);
      done(null, chunk);
    },
    flush(done) {
      done(crc === entry.crc32 ? null : new Error('ZIP checksum mismatch'));
    }
  });
}

// Extract into a private directory before creating an app. A broken stream
// must leave neither a half-restored application nor an open file descriptor.
async function unpack(input, dir) {
  let zip;
  try {
    zip = Buffer.isBuffer(input) ? await yauzl.fromBufferPromise(input) : await yauzl.openPromise(input);
    let total = 0;
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName;
      if (!isSafeEntry(dir, name)) throw new Error('Unsafe zip entry path');
      if (name !== MANIFEST_NAME && !name.startsWith('files/')) continue;
      if (name === MANIFEST_NAME && entry.uncompressedSize > MANIFEST_LIMIT) throw new Error('Manifest too large');
      total += entry.uncompressedSize;
      if (total > config.deployment.extractLimit) throw new Error('Uncompressed backup too large');
      const target = path.join(dir, name);
      if (name.endsWith('/')) {
        await fs.promises.mkdir(target, { recursive: true });
        continue;
      }
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      const stream = await zip.openReadStreamPromise(entry);
      const mode = (entry.externalFileAttributes >>> 16) & 0o111 ? 0o700 : 0o600;
      await pipeline(stream, checkIntegrity(entry), fs.createWriteStream(target, { flags: 'wx', mode }));
    }
    return JSON.parse(await fs.promises.readFile(path.join(dir, MANIFEST_NAME), 'utf8'));
  } catch (error) {
    throw new Error('Invalid backup file: ' + error.message);
  } finally {
    zip?.close();
  }
}

class BackupManager {
  static async createBackup(app, { includeEnv = true, savedAt } = {}) {
    const [env, git, routes] = await Promise.all([
      queries.getAppEnv(app.id), queries.getAppGitSource(app.id), queries.listProxyRoutes()
    ]);
    const manifest = {
      version: 1, savedAt,
      revision: app.revision ?? git?.deployed_commit ?? null,
      name: app.name,
      deploy_type: app.deploy_type,
      env: includeEnv ? env : [],
      health: { path: app.health_path, codes: app.health_codes },
      checklist: checklist({
        git,
        domains: routes.filter(route => route.target_app_id === app.id).map(route => route.host),
        wasDefault: !!app.is_default,
        missingEnv: includeEnv ? [] : env.map(e => e.key)
      })
    };
    const json = Buffer.from(JSON.stringify(manifest, null, 2));
    if (json.length > MANIFEST_LIMIT) throw new Error('Backup manifest exceeds 4 MiB');
    const zip = new yazl.ZipFile();
    zip.on('error', error => zip.outputStream.destroy(error));
    zip.addBuffer(json, MANIFEST_NAME);
    const stats = { extracted: json.length };
    addTree(zip, app.path, 'files', includeEnv, stats)
      .then(() => zip.end())
      .catch(error => zip.outputStream.destroy(error));
    return { stats, stream: zip.outputStream, filename: app.name + '-backup.zip' };
  }

  // Count the actual compressed output, including ZIP headers. Never buffer
  // the archive in memory. This is opt-in because compression costs CPU.
  static async measure(app, options) {
    const { stream, stats } = await this.createBackup(app, options);
    let compressed = 0;
    for await (const chunk of stream) compressed += chunk.length;
    const { restoreLimit, extractLimit } = config.deployment;
    return { compressed, extracted: stats.extracted, restoreLimit, extractLimit,
      fits: compressed < restoreLimit && stats.extracted <= extractLimit };
  }

  static async restoreBackup(input, { preview = false, originalName, expected } = {}) {
    const root = pathHelper.getAppsDir();
    await fs.promises.mkdir(root, { recursive: true });
    const tmp = await fs.promises.mkdtemp(path.join(root, '.restore-'));
    try {
      const manifest = await unpack(input, tmp);
      const error = validateManifest(manifest);
      if (error) throw new Error(error);
      let health;
      try {
        health = validateHealth(manifest.health?.path, manifest.health?.codes);
      } catch (err) {
        throw new Error('Invalid backup file: ' + err.message);
      }
      const archive = await require('./archive-integrity').identify(input, originalName, manifest, expected);
      if (preview) return archive;
      const target = pathHelper.getAppDir(manifest.name);
      if (fs.existsSync(target) && (fs.lstatSync(target).isSymbolicLink() || (await fs.promises.readdir(target)).length)) {
        throw new Error('App directory already exists and is not empty');
      }
      const app = await AppManager.createApp(manifest.name, manifest.deploy_type);
      const moved = [];
      try {
        const filesRoot = path.join(tmp, 'files');
        if (fs.existsSync(filesRoot)) {
          for (const name of await fs.promises.readdir(filesRoot)) {
            const destination = path.join(app.path, name);
            await fs.promises.rename(path.join(filesRoot, name), destination);
            moved.push(destination);
          }
        }
        if (Array.isArray(manifest.env) && manifest.env.length) {
          const entries = manifest.env
            .filter(e => e && typeof e.key === 'string' && ENV_KEY_RE.test(e.key))
            .map(e => ({ key: e.key, value: e.value ?? null }));
          await AppManager.setAppEnv(app.id, entries);
        }
        if (health.path) await queries.setHealth(app.id, health.path, health.codes);
        return { ...await queries.getAppById(app.id), archive, checklist: checklist(manifest.checklist) };
      } catch (err) {
        for (const file of moved) await fs.promises.rm(file, { recursive: true, force: true }).catch(() => {});
        await queries.deleteApp(app.id);
        throw err;
      }
    } finally {
      await fs.promises.rm(tmp, { recursive: true, force: true });
    }
  }
}

module.exports = BackupManager;

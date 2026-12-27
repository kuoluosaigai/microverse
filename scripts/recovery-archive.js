// Offline migration only. ZIP contents are never parsed before GCM
// authentication succeeds. Keep keys out of the bundle and command output.
const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');
const { createReadStream, createWriteStream } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { isPathSafe } = require('../server/src/utils/path-helper');
const { isSafeEntry } = require('../server/src/utils/validate-zip');
const yazl = require('yazl');
const yauzl = require('yauzl');
const magic = Buffer.from('MVZIP01\n');
const privateFile = { mode: 0o600, flags: 'wx' };

async function generateKey(file) {
  await fs.writeFile(file, randomBytes(32), { mode: 0o600, flag: 'wx' });
}
async function readKey(file) {
  const info = await fs.lstat(file);
  if (!info.isFile() || info.size !== 32 || (process.platform !== 'win32' && (info.mode & 0o077))) {
    throw new Error('Expected a private 32-byte recovery key file (chmod 600)');
  }
  return fs.readFile(file);
}

async function seal(source, dest, keyFile) {
  const root = await fs.realpath(source);
  if (isPathSafe(await fs.realpath(keyFile), root) || isPathSafe(await fs.realpath(path.dirname(dest)), root)) {
    throw new Error('Store the archive and key outside the migration bundle');
  }
  const { verifyBundle, walk } = require('./recovery');
  await verifyBundle(root);
  const key = await readKey(keyFile);
  const dir = await fs.mkdtemp(path.join(path.dirname(dest), '.seal-'));
  const tmp = path.join(dir, 'bundle');
  try {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(magic);
    await fs.writeFile(tmp, Buffer.concat([magic, iv]), { mode: 0o600, flag: 'wx' });
    const zip = new yazl.ZipFile();
    zip.on('error', err => zip.outputStream.destroy(err));
    const write = pipeline(zip.outputStream, cipher, createWriteStream(tmp, { flags: 'a' }));
    const pack = walk(root, async (file, relative, stat) => {
      if (stat.isDirectory()) zip.addEmptyDirectory(relative);
      else zip.addFile(file, relative);
    }).then(() => zip.end()).catch(err => zip.outputStream.destroy(err));
    await Promise.all([write, pack]);
    await fs.appendFile(tmp, cipher.getAuthTag());
    await fs.link(tmp, dest); // Atomic, never replace an existing archive.
  } finally {
    key.fill(0);
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function unseal(source, keyFile, parent, work) {
  const key = await readKey(keyFile);
  const dir = await fs.mkdtemp(path.join(parent, '.unseal-'));
  try {
    const input = await fs.open(source, 'r');
    const archive = path.join(dir, 'bundle.zip');
    try {
      const { size } = await input.stat();
      const header = Buffer.alloc(magic.length + 12);
      const tag = Buffer.alloc(16);
      if (size <= header.length + tag.length) throw new Error('Invalid encrypted bundle');
      await input.read(header, 0, header.length, 0);
      if (!header.subarray(0, magic.length).equals(magic)) throw new Error('Unknown bundle format');
      await input.read(tag, 0, tag.length, size - tag.length);
      const cipher = createDecipheriv('aes-256-gcm', key, header.subarray(magic.length));
      cipher.setAAD(magic);
      cipher.setAuthTag(tag);
      await pipeline(createReadStream(source, { fd: input.fd, autoClose: false,
        start: header.length, end: size - tag.length - 1 }), cipher, createWriteStream(archive, privateFile));
    } finally { await input.close(); }
    const root = path.join(dir, 'contents');
    await fs.mkdir(root, { mode: 0o700 });
    const zip = await yauzl.openPromise(archive);
    try {
      for await (const entry of zip.eachEntry()) {
        if (!isSafeEntry(root, entry.fileName)) throw new Error('Invalid archive entry');
        const target = path.join(root, entry.fileName);
        if (entry.fileName.endsWith('/')) await fs.mkdir(target, { recursive: true, mode: 0o700 });
        else {
          await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
          const mode = (entry.externalFileAttributes >>> 16) & 0o111 ? 0o700 : 0o600;
          await pipeline(await zip.openReadStreamPromise(entry), createWriteStream(target, { ...privateFile, mode }));
        }
      }
    } finally { zip.close(); }
    return await work(root);
  } finally {
    key.fill(0);
    await fs.rm(dir, { recursive: true, force: true });
  }
}

module.exports = { generateKey, seal, unseal };

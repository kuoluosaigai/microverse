const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
const exec = require('node:util').promisify(require('node:child_process').execFile);
const { init, queries } = require('../helpers/setup');
const { dbRun } = require('../../db');
const Apps = require('../../services/app-manager');
const config = require('../../config');
const recovery = require('../../../../scripts/recovery');
const archive = require('../../../../scripts/recovery-archive');
const { digest, withDatabase, listSnapshots } = require('../../services/snapshots');
const snapshots = require('../../services/platform-snapshots');
const { read } = require('../../utils/atomic-json');

before(async () => { await init(); });
async function temp(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'revision-check-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test('a full migration refuses unconfirmed and mismatched checkouts, including old manifests', async t => {
  const dir = await temp(t);
  const app = await Apps.createApp('revisions', 'http-server', { url: 'https://github.com/test/demo' });
  const git = async (...args) => (await exec('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args],
    { cwd: app.path })).stdout.trim();
  await git('init', '-q');
  const commit = async body => {
    await fs.writeFile(path.join(app.path, 'index.html'), body);
    await git('add', '.');
    await git('commit', '-qm', body);
    return git('rev-parse', 'HEAD');
  };
  const v1 = await commit('stable');
  await queries.finishGitSync(app.id, { status: 'success', deployedCommit: v1 });
  const v2 = await commit('trial');
  await queries.setPendingRestart(app.id, v2);
  await queries.rejectRevision(app.id, v2);
  const bundle = path.join(dir, 'bundle');
  const exportFiles = () => recovery.exportBundle(bundle, config);
  await assert.rejects(exportFiles(), /Unconfirmed revision/);
  await queries.setPendingRestart(app.id, null);
  await assert.rejects(exportFiles(), /Git HEAD/);
  await git('reset', '--hard', v1);
  await exportFiles();
  const manifestFile = path.join(bundle, 'manifest.json');
  const manifest = await read(manifestFile);
  assert.deepEqual(manifest.revisions, [{ id: app.id, confirmed: v1, head: v1, rejected: v2 }]);
  const key = path.join(dir, 'key'), sealed = path.join(dir, 'sealed');
  await archive.generateKey(key);
  await archive.seal(bundle, sealed, key);
  const target = path.join(dir, 'restored');
  await archive.unseal(sealed, key, dir, source => recovery.restore(source, target));
  await withDatabase(path.join(target, 'platform.sqlite'), async query => {
    assert.equal((await query('SELECT revision FROM rejected_revisions'))[0].revision, v2);
    assert.equal((await query('SELECT deployed_commit FROM app_git_source'))[0].deployed_commit, v1);
  });
  // A legacy export with valid per-file checksums but inconsistent Git metadata.
  const db = path.join(bundle, 'platform.sqlite');
  await withDatabase(db, query => query('UPDATE app_git_source SET deployed_commit=?', [v2]), true);
  manifest.files.find(([name]) => name === 'platform.sqlite')[1] = await digest(db);
  await fs.writeFile(manifestFile, JSON.stringify({ version: 1, files: manifest.files }));
  await assert.rejects(recovery.restore(bundle, path.join(dir, 'legacy')), /Git HEAD/);
  await assert.rejects(archive.seal(bundle, path.join(dir, 'bad'), key), /Git HEAD/);
});

test('same-size stale SQLite replicas are repaired before a monthly drill and untrusted sources fail closed', async t => {
  const root = await temp(t);
  const store = path.join(root, 'store'), mirror = path.join(root, 'mirror');
  await fs.mkdir(mirror);
  const options = { snapshotHours: 24, snapshotKeep: 2, snapshotMirror: mirror };
  const tick = hours => snapshots.run(store, config.database.path, Date.UTC(2026, 9, 30, 15) + hours * 3600000, options);
  const status = () => read(snapshots.statusFile(store));
  await Apps.createApp('snapshot1', 'http-server');
  await tick(0);
  const old = path.join(mirror, (await listSnapshots(mirror))[0]);
  await dbRun("UPDATE apps SET name='different' WHERE name='snapshot1'");
  await tick(24);
  const name = (await listSnapshots(store))[0];
  const local = path.join(store, name), replica = path.join(mirror, name);
  assert.equal((await fs.stat(old)).size, (await fs.stat(local)).size);
  assert.notEqual(await digest(old), await digest(local));
  await fs.copyFile(old, replica);
  const reference = (await status()).image;
  const target = path.join(root, 'restored');
  await assert.rejects(recovery.restore(replica, target, true, reference), /content mismatch/);
  await tick(34);
  await recovery.restore(replica, target, true, reference);
  const latest = await status();
  assert.equal(await digest(replica), await digest(local));
  assert.equal(latest.image.sha256, await digest(local));
  assert.equal(latest.repairCount, 1);
  assert.equal(latest.restoreCount, 2);
  await fs.copyFile(old, local);
  await fs.copyFile(old, replica);
  await assert.rejects(tick(41), /content mismatch/);
  assert.equal((await status()).mirrorError, true);
  assert.equal((await status()).verifiedAt, latest.verifiedAt);
  assert.equal((await status()).repairCount, 1);
});

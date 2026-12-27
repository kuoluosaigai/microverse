const { test } = require('node:test');
const assert = require('node:assert/strict');
const { request } = require('../helpers/setup');

test('GET /api/health returns ok', async () => {
  const res = await request().get('/api/health');
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.status, 'ok');
});

test('GET /api/config exposes upload limits', async () => {
  const res = await request().get('/api/config');
  assert.equal(res.status, 200);
  assert.ok(res.body.data.upload.maxFileSize > 0);
  assert.ok(res.body.data.upload.maxFiles > 0);
});

test('GET /api/config exposes appPublicUrlTemplate field', async () => {
  const res = await request().get('/api/config');
  assert.equal(res.status, 200);
  assert.ok('appPublicUrlTemplate' in res.body.data, 'appPublicUrlTemplate present');
  // unset in tests -> null
  assert.equal(res.body.data.appPublicUrlTemplate, null);
});

test('GET / returns server info JSON (non-production)', async () => {
  const res = await request().get('/');
  assert.equal(res.status, 200);
  assert.equal(res.body.name, 'Microverse Server');
  assert.equal(res.body.status, 'running');
});

test('readiness needs completed boot, the requested running revision and a readable admin table', async t => {
  const { init, queries } = require('../helpers/setup');
  const locals = (await init()).locals;
  const sha = 'b'.repeat(40);
  const probe = (revision = sha) => request().get('/api/ready').set('X-Microverse-Revision', revision);
  t.after(() => {
    delete locals.bootReady;
    delete locals.bootRevision;
  });
  locals.bootRevision = sha;
  locals.bootReady = false;
  const users = t.mock.method(queries, 'getUserCount', async () => ({ count: 1 }));
  await probe().expect(503);
  await request().get('/api/health').expect(200);
  locals.bootReady = true;
  await probe('a'.repeat(40)).expect(503);
  assert.equal(users.mock.callCount(), 0);
  await probe().expect(204).expect('cache-control', 'no-store');
  users.mock.mockImplementation(async () => ({ count: 0 }));
  await probe().expect(503);
  users.mock.mockImplementation(async () => { throw new Error('private db details'); });
  const res = await probe().expect(503);
  assert.doesNotMatch(res.text, /private db details/);
});

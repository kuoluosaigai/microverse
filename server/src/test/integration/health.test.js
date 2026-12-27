const { test } = require('node:test');
const http = require('node:http');
const assert = require('node:assert/strict');
const { adminAgent, queries } = require('../helpers/setup');
const ProcessManager = require('../../services/process-manager');

test('HTTP health settings are local, editable and opt-in', async () => {
  const agent = await adminAgent();
  const { id } = (await agent.post('/api/apps').send({ name: 'web', deploy_type: 'npm' }).expect(201)).body.data;
  const url = '/api/apps/' + id + '/health';
  for (const path of ['//outside', 'https://outside', '/bad\nheader', '/path?token=1']) {
    await agent.put(url).send({ path, codes: '200' }).expect(400);
  }
  await agent.put(url).send({ path: '/health', codes: 'OK' }).expect(400);
  await agent.put(url).send({ path: '/health', codes: '200, 204' }).expect(200);
  assert.equal((await queries.getAppById(id)).health_codes, '200,204');
  await agent.put(url).send({ path: '' }).expect(200);
  assert.equal((await queries.getAppById(id)).health_path, null);
});

test('readiness rejects 503, redirects and stalled responses, retries cold starts', async t => {
  t.mock.method(ProcessManager, 'getProcessStatus', async () => ({ exists: true, status: 'online' }));
  let code = 503;
  const server = http.createServer((req, res) => {
    if (req.url !== '/ready') return res.writeHead(200).end();
    if (!code) return;
    res.writeHead(code, { Location: '/' }).end();
    if (code === 502) code = 204;
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;
  const app = { health_path: '/ready', health_codes: '200,204' };
  const probe = timeout => ProcessManager.waitUntilReady('web', port, timeout, app);
  await assert.rejects(probe(450), /503/);
  code = 302;
  await assert.rejects(probe(400), /302/);
  code = 0;
  await assert.rejects(probe(200), /timeout/);
  code = 502;
  await probe(3000);
  assert.equal(code, 204);
});

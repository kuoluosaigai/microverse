const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const ProcessManager = require('../../services/process-manager');

test('isPortAvailable: free port -> true', async () => {
  const srv = net.createServer();
  const port = await new Promise((resolve) => {
    srv.listen(0, '0.0.0.0', () => resolve(srv.address().port));
  });
  await new Promise((r) => srv.close(r));
  assert.equal(await ProcessManager.isPortAvailable(port), true);
});

test('isPortAvailable: occupied port -> false', async () => {
  const srv = net.createServer();
  await new Promise((r) => srv.listen(0, '0.0.0.0', r));
  const port = srv.address().port;
  try {
    assert.equal(await ProcessManager.isPortAvailable(port), false);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('findAvailablePort returns a free port within range', async () => {
  const port = await ProcessManager.findAvailablePort(40000, 40100);
  assert.ok(port >= 40000 && port <= 40100);
  assert.equal(await ProcessManager.isPortAvailable(port), true);
});

test('findAvailablePort: fully-excluded range -> throws', async () => {
  const all = new Set();
  for (let p = 40000; p <= 40005; p++) all.add(p);
  await assert.rejects(
    () => ProcessManager.findAvailablePort(40000, 40005, { exclude: all }),
    /No available ports/
  );
});

test('readiness requires a listening port and online process, with a bounded timeout', async t => {
  const server = net.createServer(socket => socket.end());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  let online = true;
  t.mock.method(ProcessManager, 'getProcessStatus', async () => ({
    exists: true, status: online ? 'online' : 'errored'
  }));
  try {
    await ProcessManager.waitUntilReady('demo', port, 1000);
    online = false;
    await assert.rejects(ProcessManager.waitUntilReady('demo', port, 1000), /PM2/);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
  online = true;
  await assert.rejects(ProcessManager.waitUntilReady('demo', port, 30), /not ready/);
  await ProcessManager.waitUntilReady('demo', port, 0);
});

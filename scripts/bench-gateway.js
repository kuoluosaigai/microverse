#!/usr/bin/env node
// Run exclusively against two local fixtures and a disposable SQLite DB.
// Use a fixed-size latency histogram even for hour-long stability runs.
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');
const { performance } = require('node:perf_hooks');
const seconds = Number(process.argv[2] || 30);
const clients = Number(process.argv[3] || 8);
if (!Number.isInteger(seconds) || seconds < 5 || seconds > 3600 ||
    !Number.isInteger(clients) || clients < 1 || clients > 64) {
  throw Error('Usage: npm run bench:gateway -- [5-3600 seconds] [1-64 clients]');
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-soak-'));
const file = path.join(root, 'local.sqlite');
Object.assign(process.env, { NODE_ENV: 'test', DB_PATH: file });
const { db, dbReady, dbRun, queries } = require('../server/src/db');
const state = require('../server/src/services/gateway-state');
const { start } = require('./release-gateway');
const host = '127.0.0.1';
const servers = [];
const histogram = new Uint32Array(5002);
let failures = 0, requests = 0, generation = 0, switching = false;

async function local(code) {
  const server = http.createServer((req, res) => res.writeHead(code).end()).listen(0, host);
  servers.push(server);
  await once(server, 'listening');
  return server;
}
async function sample(port) {
  const from = performance.now();
  const version = generation;
  const stable = !switching;
  const code = await new Promise(resolve => {
    const req = http.get({ host, port, agent: false, signal: AbortSignal.timeout(5000) }, res => {
      res.resume();
      res.once('end', () => resolve(res.statusCode));
      res.once('error', () => resolve(0));
    });
    req.once('error', () => resolve(0));
  });
  if (![200, 204].includes(code) || (stable && !switching && version === generation &&
      code !== (version % 2 ? 204 : 200))) failures++;
  requests++;
  histogram[Math.min(5001, Math.ceil(performance.now() - from))]++;
}
function percentile(p) {
  let total = 0;
  return histogram.findIndex(n => (total += n) >= p * requests);
}
async function run() {
  await dbReady;
  const a = await local(200), b = await local(204), reservation = await local(200);
  const port = reservation.address().port;
  await dbRun("INSERT INTO apps(id,name,path,deploy_type,blue_green,port,status) VALUES(1,'fixture','a','http-server',1,?,'running')", [port]);
  await queries.reserveSlot(1, 'a', a.address().port);
  await queries.reserveSlot(1, 'b', b.address().port);
  const epoch = await state.create(file, 1);
  await new Promise(resolve => reservation.close(resolve));
  const gateway = start(file, 1, port, epoch, host);
  servers.push(gateway);
  await once(gateway, 'listening');
  const deadline = performance.now() + seconds * 1000;
  const work = Array.from({ length: clients }, async () => {
    while (performance.now() < deadline) { await sample(port); await wait(50); }
  });
  while (performance.now() + 2000 < deadline) {
    await wait(2000);
    switching = true;
    await state.switchRoute(file, 1, () => dbRun('UPDATE apps SET path=? WHERE id=1', [generation % 2 ? 'a' : 'b']));
    generation++;
    switching = false;
  }
  await Promise.all(work);
  console.log({ seconds, clients, requests, switches: generation, failures, p50ms: percentile(0.5), p95ms: percentile(0.95) });
  if (!generation || !requests || failures) process.exitCode = 1;
}
run().catch(e => { console.error(e); process.exitCode = 1; }).finally(async () => {
  for (const server of servers.reverse()) if (server.listening) await new Promise(resolve => server.close(resolve));
  db.close(() => fs.rmSync(root, { recursive: true, force: true }));
});

#!/usr/bin/env node
// Existing sockets stay bound to their original worker. A managed gateway
// shares an in-memory, versioned route across new connections.
const net = require('node:net');
const sqlite = require('sqlite3');
const state = require('../server/src/services/gateway-state');
const { connect } = require('./gateway-sockets');

function start(database, id, port, epoch, host) {
  const db = new sqlite.Database(database, sqlite.OPEN_READONLY);
  db.configure('busyTimeout', 150);
  const files = state.files(database, id);
  const sockets = new Set();
  const counters = { lookups: 0, failures: 0, cached: 0, busy: 0, maxLookupMs: 0, maxConnectMs: 0 };
  let cache, pending, timer, writing = false, stopped = false;
  let lastBeat = 0, lastGeneration;
  const control = async () => {
    if (!epoch) return {};
    const marker = await state.read(files.control);
    if (marker?.epoch !== epoch) throw new Error('Gateway retired');
    return marker;
  };
  function lookup(marker) {
    if (pending && pending.generation === marker.generation && !marker.changing && epoch) return pending.promise;
    const started = Date.now();
    counters.lookups++;
    const promise = new Promise((resolve, reject) => {
      db.get(`SELECT s.port FROM apps a JOIN release_slots s ON a.id=s.app_id AND a.path=s.path
        WHERE a.id=? AND a.blue_green=1 AND a.port=?`, [id, port], (error, row) => {
        counters.maxLookupMs = Math.max(counters.maxLookupMs, Date.now() - started);
        if (error) {
          // Only bridge brief write contention. A missing binding, a new
          // generation, explicit teardown or any other error fails closed.
          if (['SQLITE_BUSY', 'SQLITE_LOCKED'].includes(error.code) && !marker.changing &&
              cache && cache.generation === marker.generation && Date.now() - cache.at < 10000) {
            counters.busy++;
            return resolve(cache.port);
          }
          return reject(error);
        }
        if (!row || row.port === port) {
          cache = null;
          return reject(new Error('Missing release'));
        }
        if (!marker.changing) cache = { port: row.port, generation: marker.generation, at: Date.now() };
        resolve(row.port);
      });
    }).finally(() => { if (pending?.promise === promise) pending = null; });
    pending = { promise, generation: marker.generation };
    return promise;
  }
  async function route() {
    const marker = await control();
    if (epoch && !marker.changing && marker.generation === cache?.generation && Date.now() - cache.at < 2000) {
      counters.cached++;
      return cache.port;
    }
    return lookup(marker);
  }
  const server = net.createServer({ pauseOnConnect: true }, async client => {
    client.on('error', () => client.destroy());
    try {
      const since = Date.now();
      const destination = await route();
      if (!client.destroyed) connect(client, destination, sockets, () => {
        counters.maxConnectMs = Math.max(counters.maxConnectMs, Date.now() - since);
      });
    } catch {
      counters.failures++;
      client.destroy();
    }
  });
  async function tick() {
    if (writing || stopped) return;
    writing = true;
    try {
      const marker = await control();
      if (marker.retire) for (const pair of sockets) {
        if (pair.port === marker.retire) pair.closeForRestart();
      }
      if (!marker.changing && (!cache || cache.generation !== marker.generation || Date.now() - cache.at > 1500)) {
        await lookup(marker);
      }
      // Poll retirement promptly, but avoid a disk write for each idle tick.
      if (marker.generation === lastGeneration && Date.now() - lastBeat < 2000) return;
      const counts = {};
      for (const pair of sockets) counts[pair.port] = (counts[pair.port] || 0) + 1;
      if (stopped) return;
      await state.publish(files.stats, { epoch, counts, ...counters, ts: Date.now(), current: cache?.port });
      lastBeat = Date.now();
      lastGeneration = marker.generation;
    } catch { counters.failures++; }
    finally { writing = false; }
  }
  if (epoch) timer = setInterval(tick, 400);
  server.once('close', () => { stopped = true; clearInterval(timer); db.close(); });
  server.listen(port, host);
  return server;
}

if (require.main === module) {
  const [file, id, port, epoch] = process.argv.slice(2);
  start(file, Number(id), Number(port), epoch);
}
module.exports = { start };

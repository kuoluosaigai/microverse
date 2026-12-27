#!/usr/bin/env node
// PM2 runs one gateway per opted-in app. A socket is pinned for its lifetime
// (including WebSocket upgrades). Only new connections read the current slot.
// No administrative protocol is exposed on the application's public port.
const net = require('node:net');
const sqlite = require('sqlite3');

function start(database, id, port) {
  const db = new sqlite.Database(database, sqlite.OPEN_READONLY);
  db.configure('busyTimeout', 3000);
  const server = net.createServer({ pauseOnConnect: true }, client => {
    client.on('error', () => client.destroy());
    db.get(`SELECT s.port FROM apps a JOIN release_slots s ON a.id=s.app_id AND a.path=s.path
      WHERE a.id=? AND a.blue_green=1 AND a.port=?`, [id, port], (error, row) => {
      if (client.destroyed) return;
      if (error || !row || row.port === port) return client.destroy();
      const backend = net.connect(row.port, '127.0.0.1');
      backend.on('error', () => client.destroy());
      backend.on('close', () => client.destroy());
      client.on('close', () => backend.destroy());
      backend.on('connect', () => {
        client.pipe(backend);
        backend.pipe(client);
      });
    });
  });
  server.once('close', () => db.close());
  server.listen(port);
  return server;
}

if (require.main === module) {
  const [file, id, port] = process.argv.slice(2);
  start(file, Number(id), Number(port));
}
module.exports = { start };

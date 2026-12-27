// The control file carries an invalidation token, never a routing address.
// Only SQLite can authorize a new port. A gateway cannot reuse another
// gateway's cache, even if PM2 later starts it with the same name and port.
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

function files(database, id) {
  const base = path.join(path.resolve(database) + '.routes', String(id));
  return { control: base + '.json', stats: base + '.stats' };
}
const { publish, read } = require('../utils/atomic-json');
async function create(database, id) {
  const file = files(database, id).control;
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const epoch = randomUUID();
  await publish(file, { epoch, generation: randomUUID() });
  return epoch;
}
async function signal(database, id, change) {
  const file = files(database, id).control;
  const current = await read(file);
  // Gateways started before this upgrade always read SQLite directly.
  if (!current) return;
  await publish(file, { epoch: current.epoch, generation: randomUUID(), ...change });
}
async function switchRoute(database, id, update) {
  await signal(database, id, { changing: true });
  try { return await update(); }
  finally {
    // If publishing fails, the changing marker still forces a DB lookup.
    await signal(database, id, {}).catch(() => console.warn('[gateway] cache disabled', id));
  }
}
async function remove(database, id) {
  for (const file of Object.values(files(database, id))) await fs.rm(file, { force: true });
}
module.exports = { files, read, publish, create, signal, switchRoute, remove };

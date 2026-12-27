const { setTimeout: sleep } = require('node:timers/promises');
const { probe, validateHealth } = require('./readiness');
const { deployment } = require('../config');

async function healthy(app, port) {
  if (!port) return false;
  const { path, codes } = validateHealth(app.health_path, app.health_codes);
  if (!path) return false;
  return codes.split(',').map(Number).includes(await probe(port, path, 2000));
}

// Fresh TCP connections exercise the public port, including gateway routing.
// Never accept the last failed sample just because the deadline has elapsed.
async function observe(check, deadline, threshold = deployment.failureThreshold, wait = sleep) {
  let bad = 0;
  let good = 0;
  const interval = Math.min(1000, Math.max(100, Math.floor((deadline - Date.now()) / threshold)));
  for (;;) {
    if (await check()) { bad = 0; good++; }
    else { good = 0; bad++; }
    if (bad >= threshold) return false;
    if (Date.now() >= deadline && good >= 2) return true;
    if (Date.now() >= deadline + threshold * (interval + 2000)) return false;
    await wait(interval);
  }
}
module.exports = { observe, healthy };

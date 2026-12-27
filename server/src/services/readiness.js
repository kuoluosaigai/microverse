const http = require('node:http');
const net = require('node:net');
const { setTimeout: sleep } = require('node:timers/promises');

function validateHealth(path, codes) {
  if (path == null || path === '') return { path: null, codes: null };
  // A local request target, never a URL. Disallow query parameters so that
  // secrets cannot accidentally get copied into the backup metadata.
  if (typeof path !== 'string' || !/^\/(?!\/)[a-zA-Z0-9_./~-]{0,255}$/.test(path)) {
    throw new Error('Expected a local HTTP path such as /health');
  }
  if (typeof codes !== 'string' || codes.length > 64 || !/^[2-5]\d\d(?:,\s*[2-5]\d\d){0,9}$/.test(codes)) {
    throw new Error('Expected 1–10 HTTP response codes, e.g. 200,204');
  }
  return { path, codes: [...new Set(codes.split(',').map(Number))].join(',') };
}

function probe(port, path, remaining) {
  return new Promise(resolve => {
    const options = { host: '127.0.0.1', port };
    // Do not follow redirects or read the body. Bound wall time even when
    // a process accepts the socket but never sends complete headers.
    const client = path
      ? http.get({ ...options, path, agent: false }, res => {
        finish(res.statusCode);
        res.destroy();
      })
      : net.createConnection(options, () => finish(true));
    const timer = setTimeout(() => finish('timeout'), remaining);
    function finish(value) {
      clearTimeout(timer);
      client.destroy();
      resolve(value);
    }
    client.once('error', error => finish(error.code || 'connection failed'));
  });
}

async function waitForPort(port, timeout, app) {
  const { path, codes } = validateHealth(app?.health_path, app?.health_codes);
  if (path && (!timeout || !port)) throw new Error('HTTP readiness requires a port and APP_READY_TIMEOUT_MS > 0');
  if (!timeout || !port) return;
  const accepted = codes?.split(',').map(Number);
  const deadline = Date.now() + timeout;
  let lastCode;
  let result;
  do {
    const remaining = Math.max(1, deadline - Date.now());
    result = await probe(port, path, path ? remaining : Math.min(500, remaining));
    if (result === true || accepted?.includes(result)) return;
    if (typeof result === 'number') lastCode = result;
    if (deadline > Date.now()) await sleep(Math.min(250, deadline - Date.now()));
  } while (Date.now() < deadline);
  const details = path ? ' HTTP ' + path + ': ' + (lastCode || result) : '';
  throw new Error('Port ' + port + ' not ready after ' + timeout + 'ms.' + details + ' Check the application logs.');
}

module.exports = { validateHealth, waitForPort, probe };

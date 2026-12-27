const { test } = require('node:test');
const assert = require('node:assert/strict');
const { validateConfig } = require('../../config/validate');

function baseConfig(overrides = {}) {
  return {
    server: { port: 5000, nodeEnv: 'production', ...overrides.server },
    deployment: {
      portRangeMin: 3000,
      portRangeMax: 9000,
      appPublicUrlTemplate: '',
      proxySslEnabled: false,
      proxySslCert: '',
      proxySslCertKey: '',
      metricsIntervalMs: 10000,
      metricsMaxSamples: 180,
      ...overrides.deployment,
    },
    auth: { sessionSecret: 'test-secret', ...overrides.auth },
  };
}

test('a sane production config passes', () => {
  assert.doesNotThrow(() => validateConfig(baseConfig()));
});

test('development tolerates a missing SESSION_SECRET, production does not', () => {
  assert.doesNotThrow(() => validateConfig(baseConfig({ server: { nodeEnv: 'development' }, auth: { sessionSecret: '' } })));
  assert.throws(
    () => validateConfig(baseConfig({ auth: { sessionSecret: '' } })),
    /SESSION_SECRET is required when NODE_ENV=production/
  );
});

test('port range and PORT sanity', () => {
  assert.throws(() => validateConfig(baseConfig({ deployment: { portRangeMin: 9000, portRangeMax: 3000 } })), /APP_PORT_MIN must be less than/);
  assert.throws(() => validateConfig(baseConfig({ deployment: { portRangeMin: -5, portRangeMax: 9000 } })), /Invalid app port range/);
  assert.throws(() => validateConfig(baseConfig({ deployment: { portRangeMin: 3000, portRangeMax: 70000 } })), /Invalid app port range/);
  assert.throws(() => validateConfig(baseConfig({ server: { port: 0 } })), /Invalid PORT/);
  assert.throws(() => validateConfig(baseConfig({ server: { port: 99999 } })), /Invalid PORT/);
});

test('APP_PUBLIC_URL_TEMPLATE must contain {name} and be http(s)', () => {
  assert.doesNotThrow(() => validateConfig(baseConfig({ deployment: { appPublicUrlTemplate: 'https://{name}.example.com' } })));
  assert.doesNotThrow(() => validateConfig(baseConfig({ deployment: { appPublicUrlTemplate: '' } }))); // optional
  assert.throws(() => validateConfig(baseConfig({ deployment: { appPublicUrlTemplate: 'https://example.com' } })), /must contain the \{name\} placeholder/);
  assert.throws(() => validateConfig(baseConfig({ deployment: { appPublicUrlTemplate: 'ftp://{name}.example.com' } })), /must start with http/);
});

test('PROXY_SSL_ENABLED requires both cert paths', () => {
  assert.throws(
    () => validateConfig(baseConfig({ deployment: { proxySslEnabled: true } })),
    /PROXY_SSL_ENABLED=true requires PROXY_SSL_CERT and PROXY_SSL_CERT_KEY/
  );
  assert.throws(
    () => validateConfig(baseConfig({ deployment: { proxySslEnabled: true, proxySslCert: '/x/fullchain.pem' } })),
    /PROXY_SSL_ENABLED=true requires/
  );
  assert.doesNotThrow(() => validateConfig(baseConfig({
    deployment: { proxySslEnabled: true, proxySslCert: '/x/fullchain.pem', proxySslCertKey: '/x/privkey.pem' },
  })));
  // SSL enabled without the proxy itself is legitimate (external edge TLS).
  assert.doesNotThrow(() => validateConfig(baseConfig({
    server: { nodeEnv: 'development' },
    deployment: { proxySslEnabled: false },
  })));
});

test('metrics sampler knobs must be positive', () => {
  assert.throws(() => validateConfig(baseConfig({ deployment: { metricsIntervalMs: 0 } })), /METRICS_INTERVAL_MS/);
  assert.throws(() => validateConfig(baseConfig({ deployment: { metricsMaxSamples: -3 } })), /METRICS_MAX_SAMPLES/);
});

test('automation validates local windows, intervals, workflow names and notification destinations', () => {
  const check = overrides => validateConfig({
    ...baseConfig(),
    automation: { interval: 15, window: '23:15-03:00', workflow: 'verify.yml', notifyUrl: '', ...overrides }
  });
  assert.doesNotThrow(() => check({ notifyUrl: 'https://example.org/hook' }));
  assert.doesNotThrow(() => check({ notifyUrl: 'http://127.0.0.1:8090/notify' }));
  for (const window of ['25:00-05:00', '01:00-01:00', '03:00', '12:00-14:60']) {
    assert.throws(() => check({ window }), /UPDATE_WINDOW/);
  }
  for (const interval of [0, 1.5, 1441]) assert.throws(() => check({ interval }), /UPDATE_INTERVAL/);
  assert.throws(() => check({ workflow: '../other.yml' }), /UPDATE_WORKFLOW/);
  for (const notifyUrl of ['http://example.org/hook', 'https://user:pass@example.org/hook', 'file:///tmp']) {
    assert.throws(() => check({ notifyUrl }), /UPDATE_NOTIFY_URL/);
  }
});

test('unattended checks default to CI and invalid flags cannot turn checks off', () => {
  const { spawnSync } = require('node:child_process');
  const run = flag => spawnSync(process.execPath, ['-e',
    "const a = require('./config').automation; console.log([a.platformCI, a.appCI].join(','))"
  ], {
    cwd: require('node:path').join(__dirname, '../..'), encoding: 'utf8',
    env: { ...process.env, NODE_ENV: 'test', SELF_UPDATE_REQUIRE_CI: '', GIT_POLL_ENABLED: 'true', GIT_REQUIRE_CI: flag }
  });
  assert.match(run('').stdout, /true,true/);
  assert.match(run('false').stdout, /true,false/);
  const invalid = run('flase');
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /GIT_REQUIRE_CI must be true or false/);
});

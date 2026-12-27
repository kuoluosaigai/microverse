const { test } = require('node:test');
const assert = require('node:assert/strict');
const { automation } = require('../../config');
const { inWindow, checkActions, notifyFailure, githubRepo } = require('../../services/update-policy');
const appEnv = require('../../utils/app-env');

const sha = '1'.repeat(40);
const remote = 'https://github.com/owner/project.git';
const run = {
  id: 1, event: 'push', head_branch: 'main', head_sha: sha, status: 'completed',
  conclusion: 'success', head_repository: { full_name: 'Owner/Project' }
};
const result = (...runs) => checkActions(remote, 'main', sha,
  async () => ({ ok: true, json: async () => ({ workflow_runs: runs }) }));

test('local windows include the start, exclude the end and wrap at midnight', () => {
  const at = (h, m) => new Date(2026, 0, 2, h, m);
  assert.ok(inWindow(at(3, 0), ''));
  assert.ok(inWindow(at(3, 0), '03:00-05:00'));
  assert.ok(!inWindow(at(5, 0), '03:00-05:00'));
  assert.ok(inWindow(at(23, 59), '22:00-01:30'));
  assert.ok(inWindow(at(1, 29), '22:00-01:30'));
  assert.ok(!inWindow(at(1, 30), '22:00-01:30'));
});

test('the latest exact push workflow must be completed and successful', async () => {
  assert.equal(await result(run), 'passed');
  assert.equal(await result(run, { ...run, id: 2, status: 'in_progress' }), 'ci_pending');
  assert.equal(await result({ ...run, id: 3, conclusion: 'failure' }, run), 'ci_failed');
  assert.equal(await result(), 'ci_pending');
  for (const change of [{ event: 'pull_request' }, { head_sha: '2'.repeat(40) }, { head_branch: 'other' },
    { head_repository: { full_name: 'another/project' } }]) {
    assert.equal(await result({ ...run, ...change }), 'ci_pending');
  }
  assert.equal(await checkActions(remote, 'main', sha, async () => ({ ok: false })), 'ci_unavailable');
  assert.equal(await checkActions(remote, 'main', sha, async () => { throw Error(); }), 'ci_unavailable');
});

test('workflow query is scoped to github.com and does not follow redirects', async () => {
  assert.equal(githubRepo('git@github.com:owner/project.git'), 'owner/project');
  assert.equal(githubRepo('ssh://git@github.com/owner/project.git'), 'owner/project');
  let calls = 0;
  const request = async (url, options) => {
    calls++;
    const parsed = new URL(url);
    assert.equal(parsed.origin, 'https://api.github.com');
    assert.equal(parsed.pathname, '/repos/owner/project/actions/workflows/' + automation.workflow + '/runs');
    assert.equal(parsed.searchParams.get('head_sha'), sha);
    assert.equal(parsed.searchParams.get('branch'), 'release/test');
    assert.equal(options.redirect, 'error');
    return { ok: true, json: async () => ({ workflow_runs: [] }) };
  };
  for (const url of ['https://github.com.example.com/owner/repo', 'https://github.com/owner/..', 'file:///local']) {
    assert.equal(await checkActions(url, 'main', sha, request), 'unsupported');
  }
  await checkActions(remote, 'release/test', sha, request);
  assert.equal(calls, 1);
});

test('notification includes no command output or credentials and does not follow redirects', async t => {
  const old = automation.notifyUrl;
  t.after(() => { automation.notifyUrl = old; });
  automation.notifyUrl = 'https://notify.example.test/endpoint';
  let received;
  await notifyFailure({ app: 'demo', sha, status: 'failed', step: 'build', error: 'private' },
    async (url, options) => { received = options; return { ok: true }; });
  assert.equal(received.redirect, 'error');
  assert.deepEqual(JSON.parse(received.body), { app: 'demo', sha, status: 'failed', step: 'build', event: 'update_failed' });
  process.env.UPDATE_NOTIFY_URL = automation.notifyUrl;
  process.env.UPDATE_GITHUB_TOKEN = 'private';
  assert.equal(appEnv().UPDATE_GITHUB_TOKEN, undefined);
  assert.equal(appEnv().UPDATE_NOTIFY_URL, undefined);
});

test('build, Git and PM2 inherit only stage-specific variables', t => {
  const env = { ...process.env };
  t.after(() => { process.env = env; });
  Object.assign(process.env, { SESSION_SECRET: 'test', ADMIN_PASSWORD: 'test', THIRD_PARTY_TOKEN: 'test',
    PM2_HOME: '/pm', SSH_AUTH_SOCK: '/agent', NPM_CONFIG_CACHE: '/cache', NODE_OPTIONS: 'test' });
  for (const stage of ['build','git','runtime']) {
    const values = appEnv(stage);
    for (const name of ['SESSION_SECRET','ADMIN_PASSWORD','THIRD_PARTY_TOKEN','NODE_OPTIONS']) assert.ok(!(name in values));
    assert.equal(values.SSH_AUTH_SOCK, stage === 'git' ? '/agent' : undefined);
    assert.equal(values.NPM_CONFIG_CACHE, stage === 'build' ? '/cache' : undefined);
    assert.equal(values.PM2_HOME, stage === 'runtime' ? '/pm' : undefined);
  }
});

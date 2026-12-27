const { automation } = require('../config');

// A half-open interval in server local time. A window may cross midnight.
function inWindow(now = new Date(), window = automation.window) {
  if (!window) return true;
  const [from, to] = window.split('-').map(time => {
    const [h, m] = time.split(':').map(Number);
    return h * 60 + m;
  });
  const minute = now.getHours() * 60 + now.getMinutes();
  return from < to ? minute >= from && minute < to : minute >= from || minute < to;
}

function githubRepo(remote) {
  // Only this fixed host may receive credentials. Never use a Git URL as
  // the base of a credentialed API request.
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w-]+\/[\w.-]+?)\/?$/i.exec(remote);
  const slug = match?.[1].replace(/\.git$/i, '');
  return slug && !/\/\.{0,2}$/.test(slug) ? slug : null;
}

// Check the newest push run of the configured workflow for this exact
// repository, branch and commit. GitHub can return an empty list while
// scheduling. Ambiguous or unavailable evidence must never approve a deploy.
async function checkActions(remote, branch, sha, request = fetch) {
  const repo = githubRepo(remote);
  if (!repo || !/^[a-f0-9]{40}$/.test(sha)) return 'unsupported';
  const params = new URLSearchParams({ branch, event: 'push', head_sha: sha, per_page: '100' });
  const endpoint = 'https://api.github.com/repos/' + repo + '/actions/workflows/' +
    encodeURIComponent(automation.workflow) + '/runs?' + params;
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'Microverse' };
  if (automation.token) headers.Authorization = 'Bearer ' + automation.token;
  try {
    const response = await request(endpoint, {
      headers, redirect: 'error', signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) return 'ci_unavailable';
    const data = await response.json();
    const run = data.workflow_runs.filter(item =>
      item.head_sha === sha && item.head_branch === branch && item.event === 'push' &&
      item.head_repository?.full_name?.toLowerCase() === repo.toLowerCase()
    ).sort((a, b) => b.id - a.id)[0];
    if (!run || run.status !== 'completed') return 'ci_pending';
    return run.conclusion === 'success' ? 'passed' : 'ci_failed';
  } catch {
    return 'ci_unavailable';
  }
}

// Send a small allow-listed payload. Logs, Git URLs and command output may
// contain credentials and must never become part of a notification.
async function notifyFailure({ app, sha, status, step }, request = fetch) {
  console.warn('[update]', app || 'Microverse', status, step || '', sha?.slice(0, 8) || '');
  await postNotification({ event: 'update_failed', app: app || null, sha, status, step }, request);
}

async function notifyDisk(event, volume, freeMb, thresholdMb) {
  console.warn('[storage]', event, volume, freeMb, thresholdMb);
  await postNotification({ event, volume, freeMb, thresholdMb }, fetch);
}

async function postNotification(payload, request) {
  if (!automation.notifyUrl) return;
  try {
    const res = await request(automation.notifyUrl, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    await res.body?.cancel();
    if (!res.ok) throw new Error();
  } catch {
    console.warn('[update] Failure notification not delivered. Check UPDATE_NOTIFY_URL.');
  }
}

module.exports = { inWindow, checkActions, notifyFailure, notifyDisk, githubRepo };

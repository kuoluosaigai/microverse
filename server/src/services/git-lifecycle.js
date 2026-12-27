const appEnv = require('../utils/app-env');
const { execFile } = require('child_process');
const util = require('util');
const fs = require('fs');
const path = require('path');
const config = require('../config');
const { platformManagedNames } = require('../utils/stale-files');
const { DEPLOY_STEP } = require('../utils/deploy-steps');
const { perfLine } = require('../utils/lap-timer');

// DB / PM2 / npm services are required lazily inside the methods that use them.
// Requiring ../db at module load opens the SQLite connection and logs progress
// to stdout, which would corrupt the node test runner's IPC stream for files
// that only exercise the pure git primitives (git-lifecycle-repo.test.js).
// Accessors keep the dependency surface explicit and cheap (require is cached).
function db() { return require('../db'); }
function processManager() { return require('./process-manager'); }
function npmLifecycle() { return require('./npm-lifecycle'); }

const execFilePromise = util.promisify(execFile);

// Control characters and whitespace. `url`/`branch` are passed as arguments
// (never through a shell), but a leading '-' would still be parsed as an
// option by git, and odd whitespace is a classic argument-injection vector.
// This is defense in depth only — production URL/branch policy lives in
// utils/validate-git-source.js. It is intentionally NOT called here because
// repo tests point at local `file://` repositories that policy rejects.
const UNSAFE_ARG_RE = /[\u0000-\u001f\u007f\s]/;

/**
 * GitLifecycle — git repository primitives for git-source deploys.
 *
 * Every git invocation goes through `gitExec`, which uses execFile with an
 * argument array (no shell), a bounded timeout and a non-interactive
 * environment so a bad/private remote fails fast instead of hanging.
 */
class GitLifecycle {
  /**
   * Reject values that would be dangerous as a git argument.
   * @param {*} value
   * @param {string} label
   * @throws {Error} 'Invalid git <label>'
   */
  static assertSafeArg(value, label) {
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error(`Invalid git ${label}`);
    }
    if (value.startsWith('-') || UNSAFE_ARG_RE.test(value)) {
      throw new Error(`Invalid git ${label}`);
    }
  }

  /**
   * Run git with an argument array.
   * @param {string[]} args
   * @param {{ cwd?: string, timeoutMs?: number }} [options]
   * @returns {Promise<{ stdout: string, stderr: string }>}
   */
  static async gitExec(args, { cwd, timeoutMs } = {}) {
    const startedAt = Date.now();
    try {
      return await execFilePromise(config.git.bin, args, {
        cwd,
        timeout: timeoutMs || config.git.timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...appEnv('git'), GIT_TERMINAL_PROMPT: '0' }
      });
    } catch (err) {
      const detail = err.stderr || err.message || String(err);
      // Tag git subprocess failures so route handlers can map them to 400
      // without also swallowing unrelated server faults (DB/PM2/plumbing).
      const wrapped = new Error(`git ${args[0]} failed: ${String(detail).slice(-500)}`);
      wrapped.gitError = true;
      throw wrapped;
    } finally {
      // A remote that is merely slow (not down) is invisible without this: the
      // deploy itself blocks, so the only clue is where the wall time went.
      perfLine(cwd ? path.basename(cwd) : 'git', `git ${args.slice(0, 3).join(' ')}`, Date.now() - startedAt);
    }
  }

  /**
   * Whether appPath is already a git repository.
   * @param {string} appPath
   * @returns {boolean}
   */
  static hasRepo(appPath) {
    return fs.existsSync(path.join(appPath, '.git'));
  }

  /**
   * Bind appPath to the remote branch: init when needed, point origin at the
   * source, shallow-fetch and check the branch out. Untracked files (for
   * example platform-added ones) are preserved.
   * @param {string} appPath
   * @param {{ url: string, branch: string }} source
   * @returns {Promise<{ cloned: boolean, commit: string }>}
   */
  static async ensureRepo(appPath, { url, branch } = {}, expectedSha = null) {
    this.assertSafeArg(url, 'url');
    this.assertSafeArg(branch, 'branch');

    const hadRepo = this.hasRepo(appPath);
    if (!hadRepo) {
      fs.mkdirSync(appPath, { recursive: true });
      await this.gitExec(['init', '-q'], { cwd: appPath });
    }

    let hasOrigin = false;
    try {
      await this.gitExec(['remote', 'get-url', 'origin'], { cwd: appPath });
      hasOrigin = true;
    } catch (_err) {
      // No origin configured yet.
    }
    if (hasOrigin) {
      await this.gitExec(['remote', 'set-url', 'origin', url], { cwd: appPath });
    } else {
      await this.gitExec(['remote', 'add', 'origin', url], { cwd: appPath });
    }

    await this.gitExec(['fetch', '--depth', '1', 'origin', branch], { cwd: appPath });
    if (expectedSha) {
      const { stdout } = await this.gitExec(['rev-parse', 'FETCH_HEAD'], { cwd: appPath });
      if (stdout.trim() !== expectedSha) {
        const error = new Error('Remote changed after verification');
        error.supersededBy = stdout.trim();
        throw error;
      }
    }
    await this.gitExec(['checkout', '-B', branch, expectedSha || 'FETCH_HEAD'], { cwd: appPath });

    return { cloned: !hadRepo, commit: await this.currentHead(appPath) };
  }

  /**
   * Point `origin` at url (idempotent: set-url when origin exists, add when
   * not). Needed before every fetch because a URL re-bind only updates the DB —
   * an existing checkout would otherwise keep fetching the previous remote.
   * @param {string} appPath
   * @param {string} url
   */
  static async setRemote(appPath, url) {
    this.assertSafeArg(url, 'url');
    let hasOrigin = false;
    try {
      await this.gitExec(['remote', 'get-url', 'origin'], { cwd: appPath });
      hasOrigin = true;
    } catch (_err) {
      // No origin configured yet.
    }
    if (hasOrigin) {
      await this.gitExec(['remote', 'set-url', 'origin', url], { cwd: appPath });
    } else {
      await this.gitExec(['remote', 'add', 'origin', url], { cwd: appPath });
    }
  }

  /**
   * @param {string} appPath
   * @returns {Promise<string>} current HEAD sha
   */
  static async currentHead(appPath) {
    const { stdout } = await this.gitExec(['rev-parse', 'HEAD'], { cwd: appPath });
    return stdout.trim();
  }

  /**
   * Fetch the remote branch and return its sha without touching the worktree.
   * @param {string} appPath
   * @param {string} branch
   * @returns {Promise<string>}
   */
  static async fetchHead(appPath, branch) {
    this.assertSafeArg(branch, 'branch');
    await this.gitExec(['fetch', '--depth', '1', 'origin', branch], { cwd: appPath });
    const { stdout } = await this.gitExec(['rev-parse', 'FETCH_HEAD'], { cwd: appPath });
    return stdout.trim();
  }

  /**
   * Look up the branch sha on the remote without cloning.
   * @param {{ url: string, branch: string }} source
   * @returns {Promise<string|null>} null when the branch does not exist
   */
  static async remoteHead({ url, branch } = {}) {
    this.assertSafeArg(url, 'url');
    this.assertSafeArg(branch, 'branch');
    const { stdout } = await this.gitExec(['ls-remote', '--heads', url, `refs/heads/${branch}`]);
    const line = stdout.split(/\r?\n/).find((l) => l.trim().length > 0);
    if (!line) return null;
    return line.split(/\s+/)[0];
  }

  /**
   * Compare the deployed commit with the remote branch head (no clone/worktree
   * changes). A missing branch yields `remoteCommit: null` and `upToDate: false`.
   * The observed remote head is persisted so the UI/update badge reflects a
   * manual check without waiting for a webhook delivery.
   * @param {object} app
   * @param {object} source app_git_source row
   * @returns {Promise<{ remoteCommit: string|null, deployedCommit: string|null, upToDate: boolean }>}
   */
  static async check(app, source) {
    if (!source) {
      throw new Error('Not a Git-sourced app');
    }
    const deployedCommit = source.deployed_commit || null;
    const remoteCommit = await this.remoteHead(source);
    await db().queries.setGitRemoteCommit(app.id, remoteCommit);
    return { remoteCommit, deployedCommit, upToDate: !!remoteCommit && !source.staged_commit && !source.pending_restart && remoteCommit === deployedCommit };
  }

  /**
   * Paths reported by one `git status --porcelain` line. Renames and copies
   * report both sides ("orig -> dest"); git double-quotes unusual filenames.
   * @param {string} line
   * @returns {string[]}
   */
  static statusPaths(line) {
    const body = line.length > 3 ? line.slice(3) : '';
    return body.split(' -> ').map((raw) => {
      if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
        // Enough C-style unquoting for the exact-name checks below; git only
        // quotes paths containing control characters, quotes or backslashes.
        return raw.slice(1, -1).replace(/\\(.)/g, '$1');
      }
      return raw;
    });
  }

  /**
   * Whether one reported path is platform-managed and thus irrelevant to
   * worktree cleanliness. `node_modules`, the git checkout and the per-app
   * nginx config/pid/log files are platform-owned; their presence is the
   * normal deployed state, not user dirt.
   * @param {object|undefined} app app row (needs name)
   * @param {string} reportedPath
   * @returns {boolean}
   */
  static isPlatformManagedPath(app, reportedPath) {
    const top = reportedPath.replace(/\\/g, '/').split('/')[0];
    // The platform's own npm artifacts count as the normal deployed state too
    // (see platformDeployArtifacts): without this, `?? package-lock.json` made
    // every same-commit sync look dirty and take the destructive path.
    if (GitLifecycle.platformDeployArtifacts().includes(top)) return true;
    if (!app || !app.name) return false;
    const managed = platformManagedNames(app);
    return managed.has(top);
  }

  /**
   * Deploy artifacts the platform generates INSIDE a git checkout. A repo that
   * ships no lockfile still ends up with `package-lock.json` after the
   * platform's own `npm install`; it is untracked, so `git clean -fd` would
   * delete it and `git status` would report it as dirt. Either way the install
   * fingerprint flipped on every sync, so a Git-sourced npm app reinstalled and
   * rebuilt from scratch on every single start. Files the repo tracks are
   * untouched by clean/reset regardless, so preserving this name only affects
   * the platform-generated case.
   */
  static platformDeployArtifacts() {
    return ['package-lock.json'];
  }

  /**
   * `git clean` argv that preserves platform-managed entries. Without the
   * exclusions a destructive sync deletes the per-app nginx config/pid/logs,
   * and the PM2-managed nginx process then dies on the next restart because its
   * `-c` path is gone. `.git` is never a clean candidate and needs no
   * exclusion; `node_modules` is always kept (even when no app is given).
   * @param {object} [app] app row (needs name)
   * @returns {string[]} argv for gitExec
   */
  static cleanArgs(app) {
    const excluded = new Set(['node_modules', ...this.platformDeployArtifacts()]);
    if (app && app.name) {
      for (const name of platformManagedNames(app)) {
        if (name !== '.git') excluded.add(name);
      }
    }
    const args = ['clean', '-fd'];
    for (const name of excluded) args.push('-e', name);
    return args;
  }

  /**
   * Whether the checkout has no local modifications (tracked or untracked),
   * ignoring platform-managed entries (node_modules plus the per-app nginx
   * config/pid/logs). The platform writes those into the app directory itself,
   * so counting them as dirt made every started nginx app look dirty and let a
   * same-SHA sync reset/clean them away. Only used to decide if a same-SHA sync
   * can skip the rebuild: real dirt (hand edits, leftover deploy files) must
   * still be repaired.
   * @param {string} appPath
   * @param {object} [app] app row; when given, its platform-managed names are ignored
   * @returns {Promise<boolean>}
   */
  static async isWorktreeClean(appPath, app) {
    const { stdout } = await this.gitExec(['status', '--porcelain'], { cwd: appPath });
    const lines = stdout.split(/\r?\n/).filter((line) => line.trim().length > 0);
    return lines.every((line) =>
      this.statusPaths(line).every((reportedPath) => this.isPlatformManagedPath(app, reportedPath))
    );
  }

  /**
   * Whether a sync currently holds a fresh (non-stale) claim. A claim older
   * than config.git.staleSyncMs belongs to a crashed worker and does not count.
   * @param {number} appId
   * @returns {Promise<boolean>}
   */
  static async isSyncInProgress(appId) {
    const source = await db().queries.getAppGitSource(appId);
    if (!source || source.last_status !== 'updating' || !source.sync_started_at) {
      return false;
    }
    // SQLite CURRENT_TIMESTAMP is UTC without a zone marker.
    const startedAt = new Date(source.sync_started_at + 'Z').getTime();
    if (Number.isNaN(startedAt)) return false;
    return startedAt > Date.now() - config.git.staleSyncMs;
  }

  /**
   * Reject lifecycle mutations while a sync owns the working tree.
   * @param {number} appId
   * @throws {Error} 'Update in progress'
   */
  static async assertNotSyncing(appId) {
    if (await this.isSyncInProgress(appId)) {
      throw new Error('Update in progress');
    }
  }

  /**
   * Get the app's checkout ready for a start.
   *
   * Clone is mandatory (a failed clone fails the deploy job as `failed` —
   * the start request itself has already answered 202). For an existing
   * checkout origin is re-pointed at the stored URL first, so a URL re-bind is
   * honored; then, when `auto_update` is on, fetch and hard-reset the worktree
   * to the remote head. A fetch failure is NOT fatal: the app starts on the
   * last good checkout and the failure is reported as a warning.
   * @param {object} app app row (needs path)
   * @param {object} source app_git_source row
   * @returns {Promise<{ commit: string, warning: string|null }>}
   */
  static async prepareForStart(app, source) {
    let expectedSha;
    const rejected = app.id && await db().queries.rejectedRevision(app.id);
    if (rejected) {
      const local = this.hasRepo(app.path) && await this.currentHead(app.path);
      if (local === rejected.revision && local !== source.staged_commit) {
        throw new Error('Rejected revision requires a manual pull');
      }
      if (source.auto_update || !local) {
        expectedSha = await this.remoteHead(source).catch(() => null);
        if (!expectedSha) {
          if (local && local === source.deployed_commit && !source.pending_restart) {
            return { commit: local, warning: 'Remote unavailable. Using confirmed revision' };
          }
          throw new Error('Cannot verify remote revision');
        }
        if (expectedSha === rejected.revision) {
          if (local && local === source.deployed_commit) return { commit: local, warning: 'Rejected revision skipped' };
          throw new Error('Rejected revision requires a manual pull');
        }
      }
    }
    if (source.auto_update && config.automation.appCI) {
      let result;
      try {
        expectedSha ??= await this.remoteHead(source);
        result = await require('./update-policy').checkActions(source.url, source.branch, expectedSha);
      } catch {
        result = 'unreachable';
      }
      if (result !== 'passed') {
        if (source.deployed_commit && !source.pending_restart && this.hasRepo(app.path) &&
            await this.currentHead(app.path) === source.deployed_commit) {
          return { commit: source.deployed_commit, warning: 'GitHub Actions: ' + result };
        }
        throw new Error('GitHub Actions: ' + result);
      }
    }
    if (!this.hasRepo(app.path)) {
      const { commit } = await this.ensureRepo(app.path, source, expectedSha); // clone is mandatory
      return { commit, warning: null };
    }

    // A URL re-bind only updates the DB; re-point origin every start so an
    // existing checkout never fetches from the previous remote.
    await this.setRemote(app.path, source.url);

    if (!source.auto_update) {
      return { commit: await this.currentHead(app.path), warning: null };
    }

    try {
      const commit = await this.fetchHead(app.path, source.branch);
      if (expectedSha && commit !== expectedSha) throw new Error('Remote changed after verification');
      await this.retainRevision(app, source, commit);
      await this.gitExec(['reset', '--hard', 'FETCH_HEAD'], { cwd: app.path });
      // -fd only: never -x, plus -e exclusions so node_modules and the per-app
      // nginx config/pid/logs survive the reset (the running nginx needs them).
      await this.gitExec(this.cleanArgs(app), { cwd: app.path });
      return { commit, warning: null };
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      return { commit: await this.currentHead(app.path), warning: `fetch failed: ${message}` };
    }
  }

  /**
   * Pull the app's branch into place and rebuild/restart when needed.
   * The DB claim is the single-flight guard, so this is safe across cluster
   * workers: a second concurrent caller returns `busy` without touching files.
   *
   * Rollback ordering: any git/build failure restores the previous HEAD and a
   * best-effort npm rebuild, and records the failure with the OLD commit (or
   * leaves deployed_commit NULL when nothing was ever deployed). A restart
   * failure is different — the new files are already valid, so it keeps the new
   * checkout pending restart, without advancing the last confirmed commit.
   * `logFile`/`onStep` are the optional deploy-job context (Task 9, same
   * threading decision 8 established for start): forwarded to BOTH
   * NpmLifecycle.ensureBuilt call sites — the forward build and the
   * rollback repair — so a background pull's npm transcript lands in the
   * job log file and its steps in the job row. When absent (webhook and
   * every pre-Task-9 caller) the ensureBuilt calls keep their exact old
   * argument shapes; the service-level sync tests pin that. The claim /
   * busy / rollback semantics themselves are untouched.
   * @param {object} app app row (needs id, name, path, deploy_type)
   * @param {{ reason?: string, logFile?: string|null, onStep?: ((step: string) => void)|null }} [options]
   * @returns {Promise<{ status: 'busy'|'up-to-date'|'success'|'failed', deployedCommit: string|null, error: string|null }>}
   */
  static async sync(app, { rollbackCommit = null, expectedSha = null, reason = 'manual', logFile = null, onStep = null } = {}) {
    // null (NOT {}): with no job context the ensureBuilt call sites below
    // must receive exactly the arguments they received before Task 9.
    const ctx = app.blue_green || reason === 'webhook' ? { logFile, onStep, reason } : logFile || onStep ? { logFile, onStep } : null;
    const source = await db().queries.getAppGitSource(app.id);
    if (!source) {
      return { status: 'failed', deployedCommit: null, error: 'Not a Git-sourced app' };
    }

    // Rollback is local and deliberate: never coalesce with newer remote heads.
    if (expectedSha) return this.syncAttempt(app, { ...ctx, expectedSha });
    if (rollbackCommit) return this.syncAttempt(app, { ...ctx, rollbackCommit });

    // A webhook may land on another worker while this sync builds. `setGitRemoteCommit`
    // records it without touching the fresh claim, so after a successful attempt we
    // re-check and pull again (bounded) instead of leaving the app one commit behind.
    const maxAttempts = 3;
    let result = null;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      result = await this.syncAttempt(app, ctx);
      // 'up-to-date' is a successful attempt too: this attempt proved the
      // deployed SHA, but a webhook may have recorded a newer remote_commit
      // meanwhile. Keep coalescing in that window instead of leaving the app
      // one commit behind.
      if (result.stagedCommit || (result.status !== 'success' && result.status !== 'up-to-date')) return result;
      const current = await db().queries.getAppGitSource(app.id);
      if (!current || !current.remote_commit || current.remote_commit === result.deployedCommit) {
        return result;
      }
    }
    return result;
  }

  /**
   * One claimed sync attempt. Every path that gets past a successful claim ends
   * with finishGitSync (which clears sync_started_at) — including unexpected
   * throws — so a failure can never wedge the app behind a permanent claim.
   * @param {object} app
   * @param {{ logFile: string|null, onStep: ((step: string) => void)|null }|null} [ctx] deploy-job context (see sync)
   */
  static async syncAttempt(app, ctx = null) {
    if (!(await db().queries.claimGitSync(app.id, config.git.staleSyncMs, ctx?.reason === 'webhook'))) {
      return { status: 'busy', deployedCommit: null, error: null };
    }

    try {
      return await this.runClaimedSync(app, ctx);
    } catch (err) {
      // Unexpected error outside the explicit rollback paths (DB/PM2/git
      // plumbing). Release the claim and report it; there is no known-good
      // partial state to reason about here.
      const message = err && err.message ? err.message : String(err);
      await db().queries.finishGitSync(app.id, { status: 'failed', error: message }).catch(() => {});
      return { status: 'failed', deployedCommit: null, error: message };
    }
  }

  static rollbackTarget(source) {
    const commit = source.pending_restart || source.staged_commit ? source.deployed_commit : source.previous_commit;
    return /^[0-9a-f]{40}$/.test(commit) ? commit : null;
  }

  // Shallow fetches do not retain the old commit as an ancestor. Protect it
  // against git gc using a local, non-branch ref, never pushed to the remote.
  static async retainRevision(app, source, next) {
    const current = source.deployed_commit;
    if (!current || current === next || !/^[0-9a-f]{40}$/.test(current)) return;
    await this.gitExec(['update-ref', 'refs/microverse/previous', current], { cwd: app.path });
  }

  static activationFailed(...args) {
    return require('./git-recovery')(this, ...args);
  }

  /**
   * Body of a claimed sync. Callers must hold the claim.
   * @param {object} app
   * @param {{ logFile: string|null, onStep: ((step: string) => void)|null }|null} [ctx] deploy-job context (see sync)
   */
  static async runClaimedSync(app, ctx = null) {
    const source = await db().queries.getAppGitSource(app.id);
    if (!source) {
      await db().queries.finishGitSync(app.id, { status: 'failed', error: 'Not a Git-sourced app' });
      return { status: 'failed', deployedCommit: null, error: 'Not a Git-sourced app' };
    }

    // A queued request may span a strategy change or a cutover. Check
    // under the claim before deciding whether an in-place reset is safe.
    const fresh = await db().queries.getAppById(app.id);
    if (fresh?.blue_green || app.blue_green) {
      if (!fresh || !fresh.blue_green) throw new Error('Release strategy changed. Retry the update.');
      app = fresh;
      if (app.status === 'running' || await this.isProcessRunning(app)) {
        return require('./blue-green').deploy(app, source, ctx || {});
      }
    }

    // PM2 is the source of truth, but a PM2-less machine must not look stopped.
    const wasRunning = await this.isProcessRunning(app);

    const target = ctx?.rollbackCommit;
    let newSha = null;
    let prevSha = null;
    try {
      if (target) {
        if (target !== this.rollbackTarget(source)) throw new Error('Rollback target changed. Refresh the application.');
        if (!this.hasRepo(app.path)) throw new Error('No local Git checkout to roll back');
        await this.gitExec(['cat-file', '-e', target + '^{commit}'], { cwd: app.path });
        newSha = target;
      } else {
        if (ctx?.expectedSha && (!this.hasRepo(app.path) ||
            (!source.deployed_commit && !await this.currentHead(app.path).catch(() => null)))) {
          const checkout = await this.ensureRepo(app.path, source, ctx.expectedSha);
          newSha = checkout.commit;
        } else {
          if (!this.hasRepo(app.path)) await this.ensureRepo(app.path, source);
          await this.setRemote(app.path, source.url);
          newSha = await this.fetchHead(app.path, source.branch);
        }
        if (ctx?.expectedSha && newSha !== ctx.expectedSha) {
          await db().queries.finishGitSync(app.id, { status: 'update_available', remoteCommit: newSha });
          return { status: 'superseded', deployedCommit: source.deployed_commit };
        }
      }

      const head = await this.currentHead(app.path);
      const cleanMatch = head === newSha && await this.isWorktreeClean(app.path, app);
      if (cleanMatch && !target && !source.pending_restart && !source.staged_commit && newSha === source.deployed_commit) {
        await db().queries.finishGitSync(app.id, { status: 'success', deployedCommit: newSha });
        return { status: 'up-to-date', deployedCommit: newSha, error: null };
      }

      // A clean checkout built during the previous attempt needs only the
      // failed restart. Dirty files or a newer remote still require a build.
      if (!(cleanMatch && source.pending_restart === newSha)) {
        await this.retainRevision(app, source, newSha);
        prevSha = head;
        await this.gitExec(['reset', '--hard', target || ctx?.expectedSha || 'FETCH_HEAD'], { cwd: app.path });
        await this.gitExec(this.cleanArgs(app), { cwd: app.path });
        if (!wasRunning) {
          const check = require('./app-manager').validateCheckout(app);
          if (!check.valid) throw Error(check.message);
        }
        if (app.deploy_type === 'npm') {
          await npmLifecycle().ensureBuilt(app.id, app.path, target ? { ...ctx, force: true } : ctx || undefined);
        }
      }
    } catch (err) {
      if (err.supersededBy) {
        await db().queries.finishGitSync(app.id, { status: 'update_available', remoteCommit: err.supersededBy });
        return { status: 'superseded', deployedCommit: source.deployed_commit };
      }
      let message = err && err.message ? err.message : String(err);
      // Before activation the existing process is still serving. Repair
      // its checkout without interrupting it or launching a stopped app.
      const rollbackTo = prevSha;
      let restored = false;
      if (rollbackTo) {
        try {
          await this.gitExec(['reset', '--hard', rollbackTo], { cwd: app.path });
          restored = true;
        } catch (rollbackError) {
          message += ' | Checkout recovery failed: ' + rollbackError.message;
        }
      }
      if (restored && app.deploy_type === 'npm') {
        try {
          // Force: the restored package.json/lockfile match the stored install
          // fingerprint, so the fingerprint gates would skip the very install
          // and build that the rollback needs to repair the deployment. The
          // rollback repair is part of the same job: its output goes to the
          // same log file (Task 9 threading — pinned by
          // 'rollback path still runs and its output lands in the same log').
          const rollbackOptions = ctx
            ? { force: true, logFile: ctx.logFile, onStep: ctx.onStep }
            : { force: true };
          await npmLifecycle().ensureBuilt(app.id, app.path, rollbackOptions);
        } catch (rebuildError) {
          message += ' | Rebuild failed: ' + rebuildError.message;
        }
      }
      const attemptedCommit = prevSha ? newSha : null;
      await db().queries.finishGitSync(app.id, { status: 'failed', error: message, attemptedCommit });
      return { status: 'failed', deployedCommit: source.deployed_commit, error: message, attemptedCommit };
    }

    // Fetch/build can succeed without an active process. Protect the previous
    // healthy revision and its local ref until a start actually succeeds.
    const stage = async () => {
      await db().queries.finishGitSync(app.id, { status: 'staged', attemptedCommit: newSha, pauseUpdates: !!target });
      return { status: 'success', stagedCommit: newSha, deployedCommit: source.deployed_commit, error: null };
    };
    // An offline retry of a failed activation cannot verify that same checkout.
    if (!wasRunning && !target && source.pending_restart === newSha) {
      const message = 'Restart failed: Application is offline. Start it to activate this revision.';
      return this.activationFailed(app, source, ctx, newSha, false, message);
    }
    if (!wasRunning && newSha !== source.deployed_commit) return stage();

    // Static sites serve directly from the updated tree without a PM2 restart.
    // Their configured URL must still be ready before we promote the commit.
    if (wasRunning && app.deploy_type !== 'npm' && app.health_path) {
      await db().queries.setPendingRestart(app.id, newSha);
      try {
        await processManager().waitUntilReady(app.name, app.port, undefined, app);
      } catch (error) {
        const message = 'Health check failed: ' + error.message;
        return this.activationFailed(app, source, ctx, newSha, wasRunning, message);
      }
    }

    // Don't resurrect an intentionally stopped app. A previous restart failure
    // remains actionable even when PM2 no longer has a running process.
    if (app.deploy_type === 'npm' && (wasRunning || (source.pending_restart && !target))) {
      const running = wasRunning && await this.isProcessRunning(app);
      if (!running && !source.pending_restart && !target && newSha !== source.deployed_commit) return stage();
      if (running || source.pending_restart || target) {
        await db().queries.setPendingRestart(app.id, newSha);
        try {
          if (!running) throw new Error('Application is offline. Start it to activate this revision.');
          try { ctx?.onStep?.(DEPLOY_STEP.LAUNCH); } catch { /* progress is advisory */ }
          await processManager().restartProcess(app.name, app.port, app);
        } catch (err) {
          const message = 'Restart failed: ' + (err?.message || String(err));
          return this.activationFailed(app, source, ctx, newSha, running, message);
        }
      }
    }

    await db().queries.finishGitSync(app.id, {
      status: 'success', deployedCommit: newSha, pauseUpdates: !!target
    });
    return { status: 'success', deployedCommit: newSha, error: null };
  }

  /**
   * PM2 truth with a DB fallback when the CLI is unreachable.
   * @param {object} app
   * @returns {Promise<boolean>}
   */
  static async isProcessRunning(app) {
    try {
      const status = await processManager().getProcessStatus(app.name);
      return !!(status && status.exists && status.status === 'online');
    } catch (_err) {
      return app.status === 'running';
    }
  }

  /**
   * Fire-and-forget sync used by the webhook handler: a webhook response must
   * never wait on (or fail because of) the pull. Resolves the app/source itself
   * and swallows every failure, including lookup errors, so nothing can escape
   * to the caller as an unhandled rejection.
   * @param {number} appId
   * @returns {void}
   */
  static triggerBackgroundSync(appId) {
    require('./update-scheduler').syncApp(appId).catch(error => {
      console.warn('[git] Background update failed for app ' + appId, error.message);
    });
  }

  /**
   * Alias used by route/background callers: pull === sync. Passes the
   * options through untouched (the pull route's job context arrives at
   * sync via here).
   * @param {object} app
   * @param {{ reason?: string, logFile?: string|null, onStep?: ((step: string) => void)|null }} [options]
   * @returns {Promise<ReturnType<typeof GitLifecycle.sync>>}
   */
  static async pull(app, options) {
    return this.sync(app, options);
  }
}

module.exports = GitLifecycle;

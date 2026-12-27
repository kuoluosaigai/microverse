const { queries } = require('../db');
const PM = require('./process-manager');
const Npm = require('./npm-lifecycle');

// Recover within the existing sync claim. Never fetch another remote head.
module.exports = async function recover(git, app, source, ctx, newSha, wasRunning, failure) {
  const previous = source.deployed_commit;
  const recover = app.auto_rollback === 1 && wasRunning && !ctx?.rollbackCommit &&
    /^[a-f0-9]{40}$/.test(previous) && previous !== newSha;
  let recovered = false;
  let message = failure;
  if (recover) {
    try {
      await git.gitExec(['cat-file', '-e', previous + '^{commit}'], { cwd: app.path });
      await git.gitExec(['reset', '--hard', previous], { cwd: app.path });
      await git.gitExec(git.cleanArgs(app), { cwd: app.path });
      if (app.deploy_type === 'npm') {
        await Npm.ensureBuilt(app.id, app.path, {
          force: true, logFile: ctx?.logFile, onStep: ctx?.onStep
        });
        await PM.restartProcess(app.name, app.port, app);
      } else {
        await PM.waitUntilReady(app.name, app.port, undefined, app);
      }
      recovered = true;
      message += ' | Recovered ' + previous.slice(0, 8);
    } catch (error) {
      message += ' | Recovery failed: ' + error.message;
    }
    message += ' | Auto-updates paused';
  }
  await queries.finishGitSync(app.id, {
    status: 'failed', attemptedCommit: newSha, error: message, recovered, pauseUpdates: recover
  });
  return { status: 'failed', attemptedCommit: newSha, deployedCommit: previous, error: message };
};

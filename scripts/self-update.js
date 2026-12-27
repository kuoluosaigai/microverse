#!/usr/bin/env node
/**
 * Detached self-update runner.
 *
 * Spawned by `UpdateManager.startUpdate` as:
 *   node scripts/self-update.js --from <sha> --to <sha>
 *
 * Keeping this file in `scripts/` (rather than `server/src`) means it is not
 * loaded by the platform at boot; it only runs during an update, and through
 * `require.main === module` it can be imported by tests without side effects.
 */
const path = require('path');

const { runUpdate } = require(path.join(__dirname, '..', 'server', 'src', 'services', 'self-updater'));

const SHA_RE = /^[0-9a-f]{7,40}$/;

/**
 * Parse `--from <sha> --to <sha>`.
 * Both shas are mandatory and validated before they reach any command.
 *
 * @param {string[]} argv - process.argv.slice(2)
 * @returns {{ fromSha: string, toSha: string }}
 */
function parseArgs(argv = []) {
  const parsed = { fromSha: null, toSha: null };

  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--from') {
      parsed.fromSha = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--to') {
      parsed.toSha = argv[i + 1];
      i += 1;
    }
  }

  if (!SHA_RE.test(parsed.fromSha || '') || !SHA_RE.test(parsed.toSha || '')) {
    throw new Error('invalid --from/--to sha');
  }

  return parsed;
}

if (require.main === module) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }

  // The API writes state and the final lock only after launch-update exits.
  // If it dies before handoff, never mutate the checkout.
  async function launch() {
    const argv = process.argv.slice(2);
    if (argv.includes('--handoff')) {
      const manager = require('../server/src/services/update-manager');
      const paths = manager.getPaths();
      const deadline = Date.now() + 15000;
      while (manager.readState(paths.lockPath)?.pid !== process.pid) {
        if (Date.now() >= deadline) throw new Error('Update lock handoff timed out');
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
    return runUpdate({ ...args, automatic: argv.includes('--automatic') });
  }
  launch()
    .then((state) => {
      process.exit(['success', 'deferred'].includes(state.status) ? 0 : 1);
    })
    .catch((err) => {
      console.error(err && err.message ? err.message : String(err));
      process.exit(1);
    });
}

module.exports = { parseArgs, runUpdate };

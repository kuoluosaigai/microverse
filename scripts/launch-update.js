#!/usr/bin/env node
// A detached process still belongs to its parent's process tree. Exit this
// intermediate parent before the runner is allowed to reload the PM2 worker.
// Use only Node and argv, never a shell. stdout carries only the final PID.
const { spawn } = require('node:child_process');
const path = require('node:path');

const child = spawn(process.execPath, [
  path.join(__dirname, 'self-update.js'), '--handoff', ...process.argv.slice(2)
], { detached: true, stdio: 'ignore' });
child.once('error', () => { process.exitCode = 1; });
child.once('spawn', () => {
  process.stdout.write(String(child.pid));
  child.unref();
});

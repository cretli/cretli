import assert from 'node:assert/strict';
import { buildInteractivePtyEnv, resolveTerminalShell } from '../lib/pty-env.js';

const actualEnv = buildInteractivePtyEnv({
  localRuntimeHome: '/tmp/cretli-home',
  overrides: { HOME: '/tmp/cretli-home' },
});
assert.equal(actualEnv.TERM, 'xterm-256color');
assert.equal(actualEnv.FORCE_COLOR, '1');
assert.equal(actualEnv.NO_COLOR, undefined);
assert.ok(String(actualEnv.PM2_HOME).includes('.pm2-uid-'));
console.log('pty-env.test.js OK');

if (process.platform === 'linux') {
  assert.equal(resolveTerminalShell('C:\\Windows\\System32\\wsl.exe'), '/bin/bash');
  assert.equal(resolveTerminalShell('/missing/shell'), '/bin/bash');
  assert.equal(resolveTerminalShell('/bin/sh'), '/bin/sh');
  assert.equal(resolveTerminalShell('missing-cretli-shell'), '/bin/bash');
  assert.match(resolveTerminalShell('sh'), /\/sh$/);
}

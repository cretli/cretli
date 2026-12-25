import assert from 'node:assert/strict';
import {
  buildDrvfsMountOptions,
  CLAUDE_WSL_MOUNT_HINT,
  ensureWslWindowsMountHealthy,
  isClaudeWslMountEioError,
  isWslEnvironment,
  resetWslMountRecoveryStateForTests,
  withClaudeWslMountHint,
} from '../lib/claude/claude-wsl-mount.ts';

function eioError() {
  return Object.assign(new Error("EIO: i/o error, stat '/mnt/c'"), { code: 'EIO' });
}

function enoentError() {
  return Object.assign(new Error("ENOENT: no such file or directory, stat '/mnt/c'"), { code: 'ENOENT' });
}

// 1. WSL detection
assert.equal(isWslEnvironment({ platform: 'darwin', release: '23.0.0', env: {} }), false);
assert.equal(isWslEnvironment({ platform: 'linux', release: '6.8.0-generic', env: {} }), false);
assert.equal(isWslEnvironment({ platform: 'linux', release: '6.8.0-generic', env: { WSL_DISTRO_NAME: 'Ubuntu' } }), true);
assert.equal(isWslEnvironment({ platform: 'linux', release: '6.6.114.1-microsoft-standard-WSL2', env: {} }), true);

// 2. Error matching and hint formatting
const realError =
  "Claude Code process exited with code 1. stderr: Unable to read managed policy settings. Detail: /mnt/c/Program Files/ClaudeCode/managed-settings.json: Settings file could not be read: EIO: i/o error, stat '/mnt/c/Program Files/ClaudeCode/managed-settings.json'";
assert.equal(isClaudeWslMountEioError(realError), true);
assert.equal(isClaudeWslMountEioError('exited with code 1', [realError]), true);
assert.equal(isClaudeWslMountEioError('exited with code 1', ['some other error']), false);

const hinted = withClaudeWslMountHint(realError);
assert.ok(hinted.includes(CLAUDE_WSL_MOUNT_HINT));
assert.equal(withClaudeWslMountHint(hinted), hinted); // idempotent
assert.equal(withClaudeWslMountHint('exited with code 1', ['other']), 'exited with code 1');

// 3. Mount option extraction from /proc/mounts and fallback
const sampleMounts = [
  'none /mnt/wsl tmpfs rw,relatime 0 0',
  'C:\\134 /mnt/c 9p rw,noatime,aname=drvfs;path=C:\\;uid=1001;gid=1002;symlinkroot=/mnt/,cache=5 0 0',
].join('\n');
assert.equal(
  await buildDrvfsMountOptions({ readFile: async () => sampleMounts, getuid: () => 500, getgid: () => 500 }),
  'uid=1001,gid=1002,noatime',
);
assert.equal(
  await buildDrvfsMountOptions({ readFile: async () => { throw new Error('unreadable'); }, getuid: () => 1000, getgid: () => 1000 }),
  'uid=1000,gid=1000,noatime',
);

const silentLog = { info: () => {}, warn: () => {} };

// 4. Non-WSL no-op
resetWslMountRecoveryStateForTests();
{
  let called = false;
  const res = await ensureWslWindowsMountHealthy({
    deps: {
      platform: 'darwin',
      release: '23.0.0',
      env: {},
      stat: async () => { called = true; },
      log: silentLog,
    },
  });
  assert.deepEqual(res, { ok: true, repaired: false, reason: 'not_wsl' });
  assert.equal(called, false);
}

// 5. Healthy mount and ENOENT fast paths
resetWslMountRecoveryStateForTests();
{
  let execCount = 0;
  const healthy = await ensureWslWindowsMountHealthy({
    deps: {
      platform: 'linux',
      release: '6.6.114.1-microsoft-standard-WSL2',
      env: {},
      stat: async () => ({}),
      execFile: async () => { execCount += 1; return {}; },
      log: silentLog,
    },
  });
  assert.deepEqual(healthy, { ok: true, repaired: false, reason: 'healthy' });

  const notMounted = await ensureWslWindowsMountHealthy({
    deps: {
      platform: 'linux',
      release: '6.6.114.1-microsoft-standard-WSL2',
      env: {},
      stat: async () => { throw enoentError(); },
      execFile: async () => { execCount += 1; return {}; },
      log: silentLog,
    },
  });
  assert.deepEqual(notMounted, { ok: true, repaired: false, reason: 'not_eio' });
  assert.equal(execCount, 0);
}

// 6. EIO triggers lazy umount + drvfs mount + re-stat, serialized across concurrent callers
resetWslMountRecoveryStateForTests();
{
  let broken = true;
  const commands = [];
  const deps = {
    platform: 'linux',
    release: '6.6.114.1-microsoft-standard-WSL2',
    env: {},
    readFile: async () => sampleMounts,
    stat: async () => {
      if (broken) throw eioError();
      return {};
    },
    execFile: async (file, args) => {
      commands.push([file, ...args]);
      await new Promise((r) => setTimeout(r, 15));
      if (args.includes('mount')) broken = false;
      return { stdout: '', stderr: '' };
    },
    log: silentLog,
  };
  const [r1, r2, r3] = await Promise.all([
    ensureWslWindowsMountHealthy({ deps }),
    ensureWslWindowsMountHealthy({ deps }),
    ensureWslWindowsMountHealthy({ deps }),
  ]);
  assert.deepEqual(r1, { ok: true, repaired: true, reason: 'repaired' });
  assert.deepEqual(r2, r1);
  assert.deepEqual(r3, r1);
  assert.deepEqual(commands, [
    ['sudo', '-n', 'umount', '-l', '/mnt/c'],
    ['sudo', '-n', 'mount', '-t', 'drvfs', 'C:', '/mnt/c', '-o', 'uid=1001,gid=1002,noatime'],
  ]);
}

// 7. Already-unmounted `/mnt/c` proceeds directly to mount
resetWslMountRecoveryStateForTests();
{
  let broken = true;
  const commands = [];
  const res = await ensureWslWindowsMountHealthy({
    deps: {
      platform: 'linux',
      release: '6.6.114.1-microsoft-standard-WSL2',
      env: {},
      readFile: async () => '',
      getuid: () => 1000,
      getgid: () => 1000,
      stat: async () => { if (broken) throw eioError(); return {}; },
      execFile: async (file, args) => {
        commands.push([file, ...args]);
        if (args.includes('umount')) {
          throw Object.assign(new Error('umount failed'), { stderr: 'umount: /mnt/c: not mounted.' });
        }
        broken = false;
        return {};
      },
      log: silentLog,
    },
  });
  assert.deepEqual(res, { ok: true, repaired: true, reason: 'repaired' });
  assert.equal(commands.length, 2);
}

// 8. Passwordless sudo unavailable -> fails cleanly, respects cooldown, force bypasses cooldown
resetWslMountRecoveryStateForTests();
{
  let nowMs = 100_000;
  let execCalls = 0;
  const deps = {
    platform: 'linux',
    release: '6.6.114.1-microsoft-standard-WSL2',
    env: {},
    readFile: async () => '',
    getuid: () => 1000,
    getgid: () => 1000,
    now: () => nowMs,
    stat: async () => { throw eioError(); },
    execFile: async () => {
      execCalls += 1;
      throw Object.assign(new Error('sudo failed'), { stderr: 'sudo: a password is required' });
    },
    log: silentLog,
  };
  const first = await ensureWslWindowsMountHealthy({ deps });
  assert.equal(first.ok, false);
  assert.equal(first.reason, 'remount_failed');
  assert.equal(execCalls, 1);

  // Within cooldown: no second sudo spawn
  nowMs += 5_000;
  const second = await ensureWslWindowsMountHealthy({ deps });
  assert.deepEqual(second, { ok: false, repaired: false, reason: 'cooldown' });
  assert.equal(execCalls, 1);

  // Force bypasses cooldown
  const forced = await ensureWslWindowsMountHealthy({ force: true, deps });
  assert.equal(forced.ok, false);
  assert.equal(forced.reason, 'remount_failed');
  assert.equal(execCalls, 2);
}

console.log('claude-wsl-mount.test.js OK');

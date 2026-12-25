import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { disableSyncSpawnHelper, enableSyncSpawnHelper, isSyncSpawnHelperReady, runCommandSync } from '../lib/spawn-helper-sync.js';

const node = process.execPath;
const script = (code) => ['-e', code];

/** Outcome of one call in a comparable form. */
function outcome(run) {
  try { return { ok: true, value: run() }; } catch (error) {
    return {
      ok: false, status: error.status, signal: error.signal, code: error.code,
      stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? ''), failed: /^(Command failed|spawn)/.test(error.message),
    };
  }
}

const CASES = {
  output: [node, script('process.stdout.write("zażółć")'), { encoding: 'utf8' }],
  'exit code with output': [node, script('process.stdout.write("out"); process.stderr.write("err"); process.exitCode = 3'), { encoding: 'utf8' }],
  environment: [node, script('process.stdout.write(String(process.env.PROBE) + process.cwd())'), { encoding: 'utf8', env: { PROBE: 'x' }, cwd: '/' }],
  'closed stdin': [node, script('process.stdin.on("data", () => {}).on("end", () => process.stdout.write("end"))'), { encoding: 'utf8' }],
};

test('without the helper the command runs directly', () => {
  assert.equal(isSyncSpawnHelperReady(), false);
  assert.equal(runCommandSync(node, script('process.stdout.write(String(process.ppid))'), { encoding: 'utf8' }), String(process.pid));
});

test('the helper gives the results and errors of execFileSync', { skip: process.platform === 'win32' }, async () => {
  assert.equal(await enableSyncSpawnHelper(), true);
  try {
    for (const [name, [file, args, options]] of Object.entries(CASES)) {
      assert.deepEqual(outcome(() => runCommandSync(file, args, options)), outcome(() => execFileSync(file, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] })), name);
    }
    assert.notEqual(runCommandSync(node, script('process.stdout.write(String(process.ppid))'), { encoding: 'utf8' }), String(process.pid), 'started by the helper');

    const bytes = runCommandSync(node, script('process.stdout.write(Buffer.from([0, 255, 1]))'));
    assert.ok(Buffer.isBuffer(bytes));
    assert.deepEqual([...bytes], [0, 255, 1]);

    assert.equal(outcome(() => runCommandSync('/no/such/command', [])).code, 'ENOENT');
    assert.equal(outcome(() => runCommandSync(node, script('setInterval(() => {}, 1000)'), { timeout: 200 })).code, 'ETIMEDOUT');
    assert.equal(outcome(() => runCommandSync(node, script('process.stdout.write("x".repeat(5000))'), { maxBuffer: 100 })).code, 'ENOBUFS');
  } finally {
    await disableSyncSpawnHelper();
  }
});

test('nothing else runs while a command is in progress', { skip: process.platform === 'win32' }, async () => {
  await enableSyncSpawnHelper();
  try {
    let interleaved = false;
    setImmediate(() => { interleaved = true; });
    void Promise.resolve().then(() => { interleaved = true; });
    for (let i = 0; i < 3; i += 1) assert.equal(runCommandSync(node, script(`process.stdout.write("${i}")`), { encoding: 'utf8' }), String(i));
    assert.equal(interleaved, false);
  } finally {
    await disableSyncSpawnHelper();
  }
  assert.equal(isSyncSpawnHelperReady(), false);
  assert.equal(runCommandSync(node, script('process.stdout.write("direct")'), { encoding: 'utf8' }), 'direct', 'falls back after the worker is gone');
});

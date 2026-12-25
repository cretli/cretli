import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import os from 'node:os';
import { disableSpawnHelper, enableSpawnHelper, getSpawnHelperPid, runCommand } from '../lib/spawn-helper.js';

const node = process.execPath;
const script = (/** @type {string} */ code) => ['-e', code];
/** @param {Promise<any>} promise */
const failure = (promise) => promise.then(() => assert.fail('must reject'), (error) => ({
  code: error.code, signal: error.signal, killed: error.killed, name: error.name, stdout: error.stdout, stderr: error.stderr, syscall: error.syscall,
}));

/** Every observable result of `runCommand`, collected the same way with and without the helper. */
async function collect() {
  const controller = new AbortController();
  const aborted = failure(runCommand(node, script('setTimeout(() => {}, 20000)'), { signal: controller.signal }));
  setTimeout(() => controller.abort(), 200);
  return {
    text: await runCommand(node, script('console.log("zażółć"); console.error("e")'), { encoding: 'utf8' }),
    binary: (await runCommand(node, script('process.stdout.write(Buffer.from([0, 255, 10]))'), { encoding: 'buffer' })).stdout,
    input: (await runCommand(node, script('process.stdin.pipe(process.stdout)'), { input: 'from stdin' })).stdout,
    place: (await runCommand(node, script('console.log(process.cwd(), process.env.SAMPLE, process.env.HOME)'), {
      cwd: realpathSync(os.tmpdir()), env: { ...process.env, SAMPLE: 'x' },
    })).stdout,
    exitCode: await failure(runCommand(node, script('console.log("o"); console.error("e"); process.exit(3)'))),
    missing: await failure(runCommand('no-such-command-here', [])),
    timeout: await failure(runCommand(node, script('setTimeout(() => {}, 20000)'), { timeout: 200 })),
    overflow: await failure(runCommand(node, script('console.log("x".repeat(5000))'), { maxBuffer: 100 })),
    aborted: await aborted,
  };
}

test('the helper gives the same results and errors as execFile', { skip: process.platform === 'win32' }, async () => {
  assert.equal(getSpawnHelperPid(), null);
  const direct = await collect();
  assert.equal(direct.exitCode.code, 3);
  assert.equal(direct.missing.code, 'ENOENT');
  assert.equal(direct.timeout.killed, true);
  enableSpawnHelper();
  try {
    assert.ok(getSpawnHelperPid());
    assert.deepEqual(await collect(), direct);
    const parent = await runCommand(node, script('console.log(process.ppid)'));
    assert.equal(Number(parent.stdout), getSpawnHelperPid());
  } finally {
    disableSpawnHelper();
  }
});

test('a changed server environment reaches later commands', { skip: process.platform === 'win32' }, async () => {
  enableSpawnHelper();
  process.env.SPAWN_HELPER_SAMPLE = 'later';
  try {
    assert.equal((await runCommand(node, script('console.log(process.env.SPAWN_HELPER_SAMPLE)'))).stdout, 'later\n');
  } finally {
    delete process.env.SPAWN_HELPER_SAMPLE;
    disableSpawnHelper();
  }
});

test('a lost helper fails the running command and is replaced', { skip: process.platform === 'win32' }, async () => {
  enableSpawnHelper();
  try {
    const first = getSpawnHelperPid();
    const running = failure(runCommand(node, script('setTimeout(() => {}, 1000)')));
    process.kill(Number(first), 'SIGKILL');
    const lost = await running;
    assert.deepEqual([lost.killed, lost.signal, lost.code], [true, 'SIGKILL', null]);
    assert.equal((await runCommand(node, script('console.log(1)'))).stdout, '1\n');
    assert.ok(getSpawnHelperPid() && getSpawnHelperPid() !== first);
  } finally {
    disableSpawnHelper();
  }
});

test('repeated early failures fall back to execFile', { skip: process.platform === 'win32' }, async () => {
  enableSpawnHelper();
  try {
    for (let i = 0; i < 3; i += 1) {
      const running = failure(runCommand(node, script('setTimeout(() => {}, 1000)')));
      process.kill(Number(getSpawnHelperPid()), 'SIGKILL');
      await running;
    }
    const parent = await runCommand(node, script('console.log(process.ppid)'));
    assert.equal(Number(parent.stdout), process.pid);
    assert.equal(getSpawnHelperPid(), null);
  } finally {
    disableSpawnHelper();
  }
});

test('the helper ends when the server is killed', { skip: process.platform === 'win32' }, async () => {
  const helperUrl = new URL('../lib/spawn-helper.js', import.meta.url).href;
  const server = spawn(node, ['--input-type=module', '-e', `
    const { enableSpawnHelper, getSpawnHelperPid, runCommand } = await import(${JSON.stringify(helperUrl)});
    enableSpawnHelper();
    await runCommand(process.execPath, ['-e', '']);
    console.log(getSpawnHelperPid());
    setInterval(() => {}, 1000);
  `], { stdio: ['ignore', 'pipe', 'inherit'] });
  const [line] = await once(server.stdout, 'data');
  const pid = Number(line);
  assert.ok(pid > 0);
  process.kill(pid, 'SIGTERM');
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(alive(), 'SIGTERM alone does not stop it');
  server.kill('SIGKILL');
  for (let i = 0; i < 100 && alive(); i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(alive(), false);
});

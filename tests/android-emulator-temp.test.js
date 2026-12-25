import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { processGroupAlive, removeEmulatorTempDirWhenIdle, removeOrphanEmulatorTempDirs, writeEmulatorTempOwner } from '../lib/android/emulator-temp.js';
import { EMULATOR_OWNER_FILE } from '../lib/temp-files/temp-scan.js';

function root(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'emu-temp-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the directory stays until the last helper of the group is gone', async () => {
  let alive = true;
  const removed = [];
  const done = new Promise((resolve) => {
    removeEmulatorTempDirWhenIdle('/x', { isAlive: () => alive, pollMs: 5, remove: (dir) => { removed.push(dir); resolve(undefined); } });
  });
  assert.deepEqual(removed, []);
  alive = false;
  const keepAlive = setTimeout(() => {}, 5000);
  await done;
  clearTimeout(keepAlive);
  assert.deepEqual(removed, ['/x']);
});

test('process group liveness covers a helper that outlives the leader', { skip: process.platform === 'win32' }, async () => {
  const leader = spawn('/bin/sh', ['-c', 'sleep 30 & echo $!'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const helper = Number(await new Promise((resolve) => leader.stdout.once('data', (chunk) => resolve(String(chunk)))));
  if (leader.exitCode === null) await new Promise((resolve) => leader.once('exit', resolve));
  assert.equal(processGroupAlive(/** @type {number} */ (leader.pid)), true);
  process.kill(helper, 'SIGKILL');
  for (let i = 0; i < 200 && processGroupAlive(/** @type {number} */ (leader.pid)); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(processGroupAlive(/** @type {number} */ (leader.pid)), false);
  for (const pid of [0, 1, NaN]) assert.equal(processGroupAlive(pid), true, 'an unusable pid is never treated as gone');
});

test('a later start removes only directories of ended emulators', async (t) => {
  const dir = root(t);
  const make = (name, owner) => {
    const target = path.join(dir, name);
    fs.mkdirSync(target);
    if (owner) writeEmulatorTempOwner(target, owner);
    return target;
  };
  const ended = make('cretli-emulator-Aa1111', { pid: 4000001, startTicks: '5' });
  const reusedPid = make('cretli-emulator-Aa2222', { pid: 4000002, startTicks: '5' });
  const running = make('cretli-emulator-Aa3333', { pid: 4000003, startTicks: '5' });
  const helperLeft = make('cretli-emulator-Aa4444', { pid: 4000004, startTicks: '5' });
  const noOwner = make('cretli-emulator-Aa5555');
  const badOwner = make('cretli-emulator-Aa6666');
  fs.writeFileSync(path.join(badOwner, EMULATOR_OWNER_FILE), '{"pid":"x"}');
  const otherName = make('cretli-emulator-backup', { pid: 4000001, startTicks: '5' });
  const link = path.join(dir, 'cretli-emulator-Aa7777');
  fs.symlinkSync(ended, link);
  const processes = { 4000002: { startTicks: '9' }, 4000003: { startTicks: '5' } };
  const removed = await removeOrphanEmulatorTempDirs({ root: dir, inspectProcess: (pid) => processes[pid] || null, isGroupAlive: (pid) => pid === 4000004 });
  assert.deepEqual(removed.sort(), [ended, reusedPid]);
  for (const kept of [running, helperLeft, noOwner, badOwner, otherName]) assert.ok(fs.existsSync(kept), kept);
  assert.ok(fs.lstatSync(link).isSymbolicLink());
});

test('an owner that changes while the directory is moved keeps it', { skip: process.platform !== 'linux' }, async (t) => {
  const dir = root(t);
  const target = path.join(dir, 'cretli-emulator-aB3xYz');
  fs.mkdirSync(target);
  writeEmulatorTempOwner(target, { pid: 4000001, startTicks: '5' });
  let checks = 0;
  const isGroupAlive = () => {
    checks += 1;
    if (checks === 1) fs.rmSync(path.join(target, EMULATOR_OWNER_FILE));
    return false;
  };
  assert.deepEqual(await removeOrphanEmulatorTempDirs({ root: dir, inspectProcess: () => null, isGroupAlive }), []);
  assert.deepEqual(fs.readdirSync(dir), ['cretli-emulator-aB3xYz']);
});

test('Linux launches use distinct private directories and reject unsuitable storage', { skip: process.platform !== 'linux' }, async (t) => {
  const { createEmulatorTempDir } = await import('../lib/android/emulator-temp.js');
  const home = root(t);
  const disk = { ...fs, statfsSync: () => ({ type: 1, bavail: 13 * 1024 ** 2, bsize: 1024 }) };
  const first = createEmulatorTempDir(disk, 'linux', home);
  const second = createEmulatorTempDir(disk, 'linux', home);
  assert.notEqual(first, second);
  assert.equal(path.dirname(first), path.join(home, '.cache', 'cretli-avd'));
  assert.equal(fs.statSync(first).mode & 0o777, 0o700);
  for (const [type, gib] of [[1, 10], [0x01021994, 30]]) {
    const bad = { ...fs, statfsSync: () => ({ type, bavail: gib * 1024 ** 2, bsize: 1024 }) };
    assert.throws(() => createEmulatorTempDir(bad, 'linux', home), { code: 'emulator-storage-unavailable' });
  }
  fs.chmodSync(path.dirname(first), 0o755);
  assert.throws(() => createEmulatorTempDir(disk, 'linux', home), { code: 'emulator-storage-unsafe' });
  assert.equal(createEmulatorTempDir(disk, 'win32', home), null);
});

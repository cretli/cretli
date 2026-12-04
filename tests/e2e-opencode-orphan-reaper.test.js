/**
 * E2E OpenCode orphan reaper: which processes qualify and how they are stopped.
 * Runs against a fake /proc tree in a temp dir; no real process is signalled.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { findOrphanedE2eOpenCode, readProcStat, readProcUid, reapOrphanedE2eOpenCode } from './e2e/support/opencode-orphan-reaper.mjs';
import { resolveE2eHomeDir } from './e2e/support/e2e-paths.mjs';

const HOME = '/work/checkout/.tmp/e2e-home';
const OPENCODE = '/work/checkout/node_modules/opencode-linux-x64/bin/opencode';
const UID = 1000;

function fakeProc(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-fake-proc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const add = (pid, { argv, home = HOME, ppid = 1, start = '1000', comm = 'opencode', environ = true, uid = UID }) => {
    const dir = path.join(root, String(pid));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'cmdline'), `${argv.join('\0')}\0`);
    if (environ) fs.writeFileSync(path.join(dir, 'environ'), `PATH=/usr/bin\0HOME=${home}\0`);
    fs.writeFileSync(path.join(dir, 'status'), `Name:\t${comm}\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
    // pid (comm) state ppid pgrp session tty tpgid flags minflt cminflt majflt cmajflt
    // utime stime cutime cstime priority nice threads itrealvalue starttime ...
    const fields = ['S', ppid, pid, pid, 0, -1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 20, 0, 1, 0, start, 0];
    fs.writeFileSync(path.join(dir, 'stat'), `${pid} (${comm}) ${fields.join(' ')}\n`);
  };
  return { root, add };
}

test('only orphaned `opencode serve` processes with this E2E HOME qualify', (t) => {
  const proc = fakeProc(t);
  proc.add(100, { argv: ['node', 'server.js'], ppid: 1, comm: 'node' });
  proc.add(201, { argv: [OPENCODE, 'serve', '--hostname=127.0.0.1', '--port=5744'] });
  proc.add(202, { argv: [OPENCODE, 'serve', '--port=5745'], ppid: 100 });
  proc.add(203, { argv: [OPENCODE, 'serve', '--port=5746'], ppid: 999 });
  proc.add(204, { argv: [OPENCODE, 'serve'], home: '/other/checkout/.tmp/e2e-home' });
  proc.add(205, { argv: [OPENCODE, 'run', 'hello'] });
  proc.add(206, { argv: ['/usr/bin/opencode-helper', 'serve'] });
  proc.add(207, { argv: [OPENCODE, 'serve'], environ: false });
  proc.add(208, { argv: [OPENCODE, 'serve'], home: `${HOME}/../e2e-home/` });
  proc.add(209, { argv: [OPENCODE, 'serve'], uid: 0 });
  proc.add(210, { argv: [OPENCODE, 'serve'], home: path.relative(process.cwd(), HOME) });
  const found = findOrphanedE2eOpenCode({ homeDir: HOME, procRoot: proc.root, uid: UID }).map((o) => o.pid).sort();
  // 202: parent (the server) alive; 203: parent gone -> orphan; 204: another checkout;
  // 205: not `serve`; 206: not the opencode executable; 207: environ unreadable;
  // 208: the same HOME written differently still matches; 209: another user;
  // 210: a relative HOME is relative to that process, never matched.
  assert.deepEqual(found, [201, 203, 208]);
  assert.deepEqual(findOrphanedE2eOpenCode({ homeDir: '', procRoot: proc.root, uid: UID }), []);
  assert.deepEqual(findOrphanedE2eOpenCode({ homeDir: HOME, procRoot: path.join(proc.root, 'missing'), uid: UID }), []);
  assert.equal(readProcUid(proc.root, 209), 0);
  assert.equal(readProcUid(proc.root, 999), null);
});

test('stat parsing survives a command name with spaces and parentheses', (t) => {
  const proc = fakeProc(t);
  proc.add(301, { argv: [OPENCODE, 'serve'], comm: 'open) (code x', ppid: 42, start: '98765' });
  assert.deepEqual(readProcStat(proc.root, 301), { ppid: 42, startTime: '98765' });
  assert.equal(readProcStat(proc.root, 302), null);
});

test('reaping sends SIGTERM, then SIGKILL only to the same process still running', async (t) => {
  const proc = fakeProc(t);
  proc.add(401, { argv: [OPENCODE, 'serve'], start: '10' });
  proc.add(402, { argv: [OPENCODE, 'serve'], start: '20' });
  proc.add(403, { argv: [OPENCODE, 'serve'], start: '30' });
  proc.add(404, { argv: [OPENCODE, 'serve'], start: '40' });
  const signals = [];
  const kill = (pid, signal) => {
    if (pid === 404) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    signals.push(`${pid}:${signal}`);
  };
  const sleep = async () => {
    // During the grace period: 401 exits, 402 ignores SIGTERM, 403's PID is reused.
    fs.rmSync(path.join(proc.root, '401'), { recursive: true });
    proc.add(403, { argv: ['/bin/sh'], start: '31', comm: 'sh' });
  };
  const lines = [];
  const result = await reapOrphanedE2eOpenCode({ homeDir: HOME, procRoot: proc.root, uid: UID, kill, sleep, log: (line) => lines.push(line) });
  assert.equal(result.found, 4);
  assert.deepEqual(result.terminated.sort(), [401, 402, 403]);
  assert.deepEqual(result.killed, [402]);
  assert.deepEqual(signals.sort(), ['401:SIGTERM', '402:SIGKILL', '402:SIGTERM', '403:SIGTERM']);
  assert.equal(lines.length, 1);
});

test('nothing to reap means no signal and no wait', async (t) => {
  const proc = fakeProc(t);
  proc.add(501, { argv: [OPENCODE, 'serve'], ppid: 1, home: '/elsewhere' });
  let waited = false;
  const result = await reapOrphanedE2eOpenCode({
    homeDir: HOME, procRoot: proc.root, uid: UID, kill: () => assert.fail('no signal expected'), sleep: async () => { waited = true; },
  });
  assert.deepEqual(result, { found: 0, terminated: [], killed: [] });
  assert.equal(waited, false);
});

test('a PID reused after the scan gets no SIGTERM', async (t) => {
  const proc = fakeProc(t);
  proc.add(601, { argv: [OPENCODE, 'serve'], start: '60' });
  proc.add(602, { argv: [OPENCODE, 'serve'], start: '61' });
  const signals = [];
  const kill = (pid, signal) => {
    signals.push(`${pid}:${signal}`);
    // While 601 is signalled, 602 exits and its PID goes to an unrelated process.
    if (pid === 601) proc.add(602, { argv: ['/usr/bin/vim'], start: '62', comm: 'vim' });
  };
  const result = await reapOrphanedE2eOpenCode({ homeDir: HOME, procRoot: proc.root, uid: UID, kill, sleep: async () => {} });
  assert.equal(result.found, 2);
  assert.deepEqual(result.terminated, [601]);
  assert.ok(!signals.some((line) => line.startsWith('602:')), signals.join(','));
});

test('the E2E HOME is always absolute: CHAT_E2E_HOME_DIR or the checkout .tmp dir', () => {
  assert.equal(resolveE2eHomeDir({ CHAT_E2E_HOME_DIR: '/x/home' }), '/x/home');
  assert.equal(resolveE2eHomeDir({ CHAT_E2E_HOME_DIR: 'rel/home' }), path.resolve('rel/home'));
  assert.equal(resolveE2eHomeDir({}), path.resolve('.tmp/e2e-home'));
});

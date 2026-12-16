import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createSupervisor } from '../lib/cretli-supervisor.js';
import { captureStallSnapshot, formatStallSnapshotSummary, parseProcStat } from '../lib/supervisor-stall-snapshot.js';

// Engine: simulated clock, child and probes; no real processes.
function sim(config = {}) {
  let now = 1_000_000, token = 0, ok = false;
  const children = [], snapshots = [];
  const clock = { now: () => now, setTimeout: () => 1, clearTimeout() {} };
  const engine = createSupervisor({ clock, pid: 1, config: { graceMs: 1000, probeIntervalMs: 1000,
    failureLimit: 2, bootLimitMs: 60_000, blockedLimitMs: 600_000, stallSnapshotIntervalMs: 10_000, stallSnapshotMax: 3, ...config },
  spawn: () => { const c = new EventEmitter(); c.pid = 50 + children.length; c.signals = []; c.kill = (s) => c.signals.push(s); children.push(c); return c; },
  fetch: async () => ({ ok }), progress: () => token,
  stallSnapshot: (info) => snapshots.push({ ...info, at: now }),
  writeState() {}, finish() {} });
  const step = async (ms, { beat = false } = {}) => { now += ms; if (beat) token += 1; await engine.tick(); };
  return { engine, children, snapshots, step, healthy: (v) => { ok = v; } };
}

test('a blocked episode snapshots on entry, then at the interval, capped per episode', async () => {
  const s = sim(); s.engine.start(); s.healthy(true); await s.step(1500);
  s.healthy(false);
  for (let i = 0; i < 40; i += 1) await s.step(1500, { beat: true });
  assert.equal(s.engine.snapshot().busy, 'blocked');
  assert.deepEqual(s.snapshots.map((x) => x.reason), ['busy:blocked', 'busy:blocked', 'busy:blocked']);
  assert.ok(s.snapshots.every((x) => x.childPid === 50));
  assert.ok(s.snapshots[1].at - s.snapshots[0].at >= 10_000);
  // A healthy probe ends the episode; the next stall snapshots again.
  s.healthy(true); await s.step(1500);
  s.healthy(false); await s.step(1500, { beat: true });
  assert.equal(s.snapshots.length, 4);
});

test('a boot that outlives the grace period is snapshotted as busy:boot', async () => {
  const s = sim(); s.engine.start();
  await s.step(1500, { beat: true });
  assert.deepEqual(s.snapshots.map((x) => x.reason), ['busy:boot']);
});

test('a hang kill snapshots the child right before SIGTERM', async () => {
  const s = sim(); s.engine.start();
  await s.step(1500); await s.step(1500);
  assert.deepEqual(s.children[0].signals, ['SIGTERM']);
  assert.deepEqual(s.snapshots.map((x) => x.reason), ['hang_kill']);
});

test('a throwing snapshot hook never disturbs supervision', async () => {
  let now = 0; const children = [];
  const engine = createSupervisor({ clock: { now: () => now, setTimeout: () => 1, clearTimeout() {} }, pid: 1,
    config: { graceMs: 1, probeIntervalMs: 1000, failureLimit: 1 },
    spawn: () => { const c = new EventEmitter(); c.pid = 9; c.signals = []; c.kill = (x) => c.signals.push(x); children.push(c); return c; },
    fetch: async () => ({ ok: false }), stallSnapshot: () => { throw new Error('boom'); }, writeState() {}, finish() {} });
  engine.start(); now += 500; await engine.tick();
  assert.deepEqual(children[0].signals, ['SIGTERM']);
});

// Snapshot module: a fake /proc tree.
function fakeProc(root, { pid, threads, io, rss, fds = {}, children = [] }) {
  const base = path.join(root, String(pid));
  fs.mkdirSync(path.join(base, 'task'), { recursive: true });
  fs.mkdirSync(path.join(base, 'fd'), { recursive: true });
  fs.writeFileSync(path.join(base, 'status'), `Name:\tcretli\nVmRSS:\t${rss} kB\nThreads:\t${threads.length}\n`);
  fs.writeFileSync(path.join(base, 'io'), `rchar: 1\nread_bytes: ${io.read}\nwrite_bytes: ${io.write}\n`);
  fs.writeFileSync(path.join(base, 'stat'), `${pid} (cretli) S 1 ${pid} 0 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0\n`);
  for (const t of threads) {
    const dir = path.join(base, 'task', String(t.tid));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'stat'), `${t.tid} (${t.comm}) ${t.state} 1 1 0 0 -1 0 0 0 0 0 ${t.ticks} 0 0 0 20 0 1 0\n`);
    fs.writeFileSync(path.join(dir, 'wchan'), t.wchan);
  }
  for (const [fd, target] of Object.entries(fds)) {
    try { fs.unlinkSync(path.join(base, 'fd', fd)); } catch { /* first write */ }
    fs.symlinkSync(target, path.join(base, 'fd', fd));
  }
  for (const c of children) {
    fs.mkdirSync(path.join(root, String(c.pid)), { recursive: true });
    fs.writeFileSync(path.join(root, String(c.pid), 'stat'), `${c.pid} (${c.comm}) S ${pid} 0 0 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0\n`);
  }
}

test('parseProcStat handles command names with spaces and parentheses', () => {
  const stat = parseProcStat('42 (DelayedTask (x) y) D 7 1 1 0 -1 0 0 0 0 0 30 12 0 0\n');
  assert.deepEqual(stat, { comm: 'DelayedTask (x) y', state: 'D', ppid: 7, cpuTicks: 42 });
  assert.equal(parseProcStat(''), null);
});

test('captureStallSnapshot reports thread waits, CPU and I/O rates, big files and children', async (t) => {
  if (process.platform === 'win32') { t.skip('symlinks'); return; }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-stall-snap-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const procRoot = path.join(root, 'proc');
  const big = path.join(root, 'cretli-store.sqlite');
  const small = path.join(root, 'small.sqlite');
  fs.writeFileSync(big, Buffer.alloc(4096)); fs.writeFileSync(small, Buffer.alloc(16));
  const threads = (ticks) => [
    { tid: 100, comm: 'cretli', state: 'S', wchan: 'futex_wait_queue', ticks: 0 },
    { tid: 101, comm: 'cretli', state: 'D', wchan: 'folio_wait_bit_common', ticks },
    { tid: 102, comm: 'node', state: 'S', wchan: '0', ticks: 0 },
  ];
  const spec = { pid: 100, rss: 2048, fds: { 3: big, 4: big, 5: small, 6: '/dev/null', 7: 'socket:[1]' }, children: [{ pid: 200, comm: 'claude' }] };
  fakeProc(procRoot, { ...spec, threads: threads(10), io: { read: 0, write: 0 } });
  let clock = 0;
  const snap = await captureStallSnapshot({
    pid: 100, reason: 'busy:blocked', procRoot, platform: 'linux', now: () => clock,
    sleep: async () => { clock += 1000; fakeProc(procRoot, { ...spec, threads: threads(30), io: { read: 50 * 1024 * 1024, write: 0 } }); },
    logTail: () => 'a\n[storage] Deferred quick_check started\n',
  });
  assert.ok(snap);
  assert.equal(snap.rssBytes, 2048 * 1024);
  assert.deepEqual(snap.mainThread, { tid: 100, comm: 'cretli', state: 'S', wchan: 'futex_wait_queue' });
  assert.deepEqual(snap.uninterruptible, [{ tid: 101, comm: 'cretli', state: 'D', wchan: 'folio_wait_bit_common' }]);
  assert.equal(snap.cpuPercent, 20);
  assert.equal(snap.io.readBytesPerSec, 50 * 1024 * 1024);
  assert.deepEqual(snap.openFiles.files.map((f) => [path.basename(f.path), f.fds]), [['cretli-store.sqlite', 2], ['small.sqlite', 1]]);
  assert.deepEqual(snap.children, [{ pid: 200, comm: 'claude', state: 'S' }]);
  assert.deepEqual(snap.recentLog, ['a', '[storage] Deferred quick_check started']);
  assert.ok(snap.threadGroups.some((g) => g.key === 'node S -' && g.count === 1));
  const line = formatStallSnapshotSummary(snap);
  assert.match(line, /reason=busy:blocked pid=100 main=S\/futex_wait_queue dThreads=1\(folio_wait_bit_common\) cpu=20%/);
  assert.match(line, /ioRead=50\.0MB\/s .*largestOpen=cretli-store\.sqlite\(4KB\) children=1/);
});

test('captureStallSnapshot returns null off Linux or for a vanished process', async () => {
  assert.equal(await captureStallSnapshot({ pid: 1, reason: 'x', platform: 'darwin' }), null);
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-stall-none-'));
  try {
    assert.equal(await captureStallSnapshot({ pid: 4242, reason: 'x', procRoot: empty, platform: 'linux', sleep: async () => {} }), null);
  } finally { fs.rmSync(empty, { recursive: true, force: true }); }
});

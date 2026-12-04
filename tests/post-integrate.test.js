import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPostIntegrator, decidePostIntegration } from '../lib/integration/post-integrate.js';
import { getWorkspaceWatcherRuntimeControl } from '../lib/workspace-watcher-runtime-control.js';
import {
  blockNewStarts,
  describeWorkspaceWatcherStartGate,
  releasePostIntegrateBlockIfOwned,
  setPostIntegrateRestartPending,
  unblockNewStarts,
} from '../lib/workspace-watcher-runtime.js';
import { decideWorkspaceWatcherAction } from '../lib/workspace-watcher.js';
import { withGlobalStartGateSchedule } from '../lib/workspace-watcher-control.js';
import { setWorkspaceWatcherStartsEnabled } from '../lib/workspace-watcher-runtime-control.js';
import { normalizeWorkspaceWatcherPolicy } from '../lib/persist/workspace-watchers-persist.js';

const on = { autoRestart: true };

test('policy off: nothing to do', () => {
  const d = decidePostIntegration({ policy: {}, changedPaths: ['lib/a.js', 'app_front/b.js'], activeCycles: 0 });
  assert.deepEqual(d, { rebuildFront: false, restart: false, wait: false, timeout: false, reason: 'auto_restart_disabled' });
});

test('front only rebuilds, no restart', () => {
  const d = decidePostIntegration({ policy: on, changedPaths: ['app_front/x.js'], activeCycles: 3 });
  assert.equal(d.rebuildFront, true);
  assert.equal(d.restart, false);
  assert.equal(d.wait, false);
});

test('lib change: waits while cycles active, restarts when idle, times out at limit', () => {
  const base = { policy: on, changedPaths: ['lib/x.js'], limitMs: 1000 };
  assert.equal(decidePostIntegration({ ...base, activeCycles: 2, elapsedMs: 10 }).wait, true);
  assert.equal(decidePostIntegration({ ...base, activeCycles: 0, elapsedMs: 10 }).restart, true);
  const t = decidePostIntegration({ ...base, activeCycles: 2, elapsedMs: 1000 });
  assert.equal(t.timeout, true);
  assert.equal(t.restart, false);
});

test('docs-only change does nothing', () => {
  const d = decidePostIntegration({ policy: on, changedPaths: ['docs/a.md'], activeCycles: 0 });
  assert.equal(d.rebuildFront || d.restart || d.wait, false);
});

function harness(policy, counts, execImpl) {
  const calls = [];
  let t = 0;
  let pid = 100;
  const integ = createPostIntegrator({
    getPolicy: () => policy,
    exec: async (cmd, args) => {
      calls.push([cmd, ...args].join(' '));
      if (cmd === 'bash' && execImpl?.replacePid) pid = 101;
      return execImpl ? execImpl(cmd) : { ok: true };
    },
    supervisorChildPid: () => pid,
    runtime: {
      block: () => calls.push('block'),
      unblock: () => calls.push('unblock'),
      activeCycles: () => (typeof counts === 'function' ? counts() : { count: counts.length ? counts.shift() : 0 }),
    },
    now: () => t,
    sleep: async (ms) => { t += ms; },
    limitMs: 20000,
    pollMs: 5000,
  });
  return { integ, calls };
}

test('batching: several integrations restart before the front build', async () => {
  const execImpl = async () => ({ ok: true });
  execImpl.replacePid = true;
  const { integ, calls } = harness(on, [2, 1, 0], execImpl);
  integ.record(['lib/a.js']);
  integ.record(['app_front/b.js', 'lib/c.js']);
  const r = await integ.flush();
  assert.deepEqual(calls, ['block', 'npm run build:front', 'bash scripts/task-restart-server.sh']);
  assert.equal(r.restarted, true);
  assert.equal(r.rebuilt, true);
});

test('timeout without fast restart: gate never closed, no restart, reason reported', async () => {
  const { integ, calls } = harness(on, new Array(50).fill(1));
  integ.record(['lib/a.js']);
  const r = await integ.flush();
  assert.equal(r.restarted, false);
  assert.equal(r.reason, 'restart_wait_timeout');
  assert.deepEqual(calls, []);
});

test('policy off is side-effect free', async () => {
  const { integ, calls } = harness({ autoRestart: false }, []);
  assert.equal(integ.record(['lib/a.js']), false);
  await integ.flush();
  assert.deepEqual(calls, []);
});

test('block/unblock helper toggles the durable gate; policy default is off', () => {
  assert.deepEqual(blockNewStarts(), { owned: true });
  assert.equal(getWorkspaceWatcherRuntimeControl().startsEnabled, false);
  unblockNewStarts();
  assert.equal(getWorkspaceWatcherRuntimeControl().startsEnabled, true);
  assert.equal(normalizeWorkspaceWatcherPolicy({}).autoRestart, false);
  assert.equal(normalizeWorkspaceWatcherPolicy({ autoRestart: true }).autoRestart, true);
});

test('restart without confirmed child replacement is unconfirmed and unblocked', async () => {
  const { integ, calls } = harness(on, [0], async () => ({ ok: false }));
  integ.record(['lib/a.js']);
  const r = await integ.flush();
  assert.equal(r.restarted, false);
  assert.equal(r.reason, 'restart_unconfirmed');
  assert.equal(calls.at(-1), 'unblock');
});

test('restart exec throws: treated as unconfirmed and unblocked', async () => {
  const { integ, calls } = harness(on, [0], async () => { throw new Error('boom'); });
  integ.record(['lib/a.js']);
  const result = await integ.flush();
  assert.equal(result.reason, 'restart_unconfirmed');
  assert.equal(calls.at(-1), 'unblock');
});

test('unavailable count is treated as active: waits then times out', async () => {
  const { integ, calls } = harness(on, () => ({ count: 0, unavailable: true }));
  integ.record(['lib/a.js']);
  const r = await integ.flush();
  assert.equal(r.reason, 'restart_wait_timeout');
  assert.equal(r.restarted, false);
  assert.deepEqual(calls, []);
});

/**
 * Integrator with a recorded timeline: calls, decisions, pending states and a
 * fast restart that replaces the supervisor child when `fastOk` is true.
 */
function pendingHarness(counts, { fastOk, fast = true } = {}) {
  const calls = [];
  const decisions = [];
  const pendingStates = [];
  let t = 0;
  let pid = 100;
  const integ = createPostIntegrator({
    getPolicy: () => on,
    exec: async (cmd, args) => {
      calls.push([cmd, ...args].join(' '));
      if (cmd === 'bash') pid = 101;
      return { ok: true };
    },
    supervisorChildPid: () => pid,
    ...(fast ? {
      fastRestart: async () => {
        calls.push('fast');
        if (fastOk) pid = 102;
        return fastOk ? { ok: true } : { ok: false, error: 'restart_refused' };
      },
    } : {}),
    runtime: {
      block: () => calls.push('block'),
      unblock: () => calls.push('unblock'),
      activeCycles: () => {
        calls.push('count');
        return { count: counts.length ? counts.shift() : 0 };
      },
      recordDecision: (d) => decisions.push(d),
      setPending: (p) => pendingStates.push(p && p.phase),
    },
    now: () => t,
    sleep: async (ms) => { t += ms; },
    limitMs: 20000,
    pollMs: 5000,
    restartConfirmMs: 10000,
    fastRestartConfirmMs: 10000,
  });
  return { integ, calls, decisions, pendingStates };
}

test('restart pending keeps the gate open until a natural idle', async () => {
  const { integ, calls, decisions, pendingStates } = pendingHarness([3, 2, 0, 0]);
  integ.record(['lib/a.js']);
  const r = await integ.flush();
  assert.equal(r.restarted, true);
  assert.equal(r.reason, 'lib_changed_idle');
  // No block while cycles are active; block only at idle, then the re-check.
  assert.deepEqual(calls, ['count', 'count', 'count', 'block', 'count', 'bash scripts/task-restart-server.sh']);
  assert.deepEqual(decisions, [{ kind: 'restart_pending', reason: 'lib_changed' }]);
  assert.deepEqual(pendingStates, ['wait_idle', 'restarting']);
});

test('a cycle reserved between the idle count and the block reopens the gate and keeps waiting', async () => {
  const { integ, calls } = pendingHarness([0, 1, 0, 0]);
  integ.record(['lib/a.js']);
  const r = await integ.flush();
  assert.equal(r.restarted, true);
  assert.deepEqual(calls, ['count', 'block', 'count', 'unblock', 'count', 'block', 'count', 'bash scripts/task-restart-server.sh']);
});

test('bounded drain falls back to the fast restart and records restart_wait_timeout', async () => {
  const { integ, calls, decisions, pendingStates } = pendingHarness(new Array(50).fill(2), { fastOk: true });
  integ.record(['lib/a.js', 'app_front/b.js']);
  const r = await integ.flush();
  assert.equal(r.restarted, true);
  assert.equal(r.mode, 'fast');
  assert.equal(r.reason, 'restart_wait_timeout');
  assert.deepEqual(calls.filter((c) => c !== 'count'), ['block', 'npm run build:front', 'fast']);
  assert.deepEqual(decisions, [
    { kind: 'restart_pending', reason: 'lib_changed' },
    { kind: 'restart_wait_timeout', reason: 'fast_restart' },
  ]);
  assert.deepEqual(pendingStates, ['wait_idle', 'fast_restart', 'restarting']);
});

test('refused fast restart reopens the gate and records the failure', async () => {
  const { integ, calls, decisions, pendingStates } = pendingHarness(new Array(50).fill(2), { fastOk: false });
  integ.record(['lib/a.js']);
  const r = await integ.flush();
  assert.equal(r.restarted, false);
  assert.equal(r.reason, 'restart_fast_failed');
  assert.equal(r.restartError, 'restart_refused');
  assert.deepEqual(calls.filter((c) => c !== 'count'), ['block', 'fast', 'unblock']);
  assert.equal(decisions.at(-1).kind, 'restart_fast_failed');
  assert.equal(pendingStates.at(-1), null, 'pending state cleared');
});

test('timeout without fast machinery records restart_wait_timeout and never blocks', async () => {
  const { integ, calls, decisions } = pendingHarness(new Array(50).fill(2), { fast: false });
  integ.record(['lib/a.js']);
  const r = await integ.flush();
  assert.equal(r.reason, 'restart_wait_timeout');
  assert.equal(calls.includes('block'), false);
  assert.deepEqual(decisions.at(-1), { kind: 'restart_wait_timeout', reason: 'fast_restart_unavailable' });
});

test('start gate description names the owner, drain age and pending restart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-gate-desc-'));
  try {
    assert.deepEqual(describeWorkspaceWatcherStartGate({ dataDir: dir }), {
      allowed: true, owner: '', reason: '', since: '', drainAgeMs: 0, restartPending: null,
    });
    setPostIntegrateRestartPending({ dataDir: dir, pending: { since: '2026-01-01T00:00:00.000Z', paths: 2, phase: 'wait_idle' } });
    assert.equal(describeWorkspaceWatcherStartGate({ dataDir: dir }).restartPending.phase, 'wait_idle');
    blockNewStarts({ dataDir: dir });
    const since = Date.parse(getWorkspaceWatcherRuntimeControl({ dataDir: dir }).updatedAt);
    const owned = describeWorkspaceWatcherStartGate({ dataDir: dir, now: since + 5000 });
    assert.equal(owned.allowed, false);
    assert.equal(owned.owner, 'post_integrate_restart');
    assert.equal(owned.reason, 'global_starts_disabled:post_integrate_restart');
    assert.equal(owned.drainAgeMs, 5000);
    // An operator write replaces our record: the owner becomes the operator.
    setWorkspaceWatcherStartsEnabled({ dataDir: dir, startsEnabled: false });
    assert.equal(describeWorkspaceWatcherStartGate({ dataDir: dir }).owner, 'operator');
    setPostIntegrateRestartPending({ dataDir: dir, pending: null });
    assert.equal(describeWorkspaceWatcherStartGate({ dataDir: dir }).restartPending, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('decision and schedule report a closed gate as global_starts_disabled', () => {
  const gate = { allowed: false, owner: 'post_integrate_restart', reason: 'global_starts_disabled:post_integrate_restart', since: '', drainAgeMs: 0, restartPending: null };
  const d = decideWorkspaceWatcherAction({
    watcher: { mode: 'autopilot', policy: {} },
    snapshot: { readyTodoCount: 1, readyLeaves: [{ id: 't1' }], items: [{ id: 't1', status: 'ready' }] },
    globalStartGate: gate,
  });
  assert.equal(d.kind, 'wait_active');
  assert.equal(d.reason, 'global_starts_disabled:post_integrate_restart');
  const schedule = withGlobalStartGateSchedule({ allowed: true, due: true, blockedKind: '', blockedReason: '' }, gate);
  assert.equal(schedule.allowed, false);
  assert.equal(schedule.due, false);
  assert.equal(schedule.blockedKind, 'global_starts_disabled');
  assert.equal(schedule.globalStartGate.owner, 'post_integrate_restart');
  // A deliberate pause still wins over the gate.
  assert.equal(withGlobalStartGateSchedule({ allowed: false, blockedKind: 'paused' }, gate).blockedKind, 'paused');
});

test('operator block is preserved; release only when owned', () => {
  setWorkspaceWatcherStartsEnabled({ startsEnabled: false });
  assert.deepEqual(blockNewStarts(), { owned: false });
  assert.deepEqual(releasePostIntegrateBlockIfOwned(), { released: false });
  assert.equal(getWorkspaceWatcherRuntimeControl().startsEnabled, false);
  setWorkspaceWatcherStartsEnabled({ startsEnabled: true });
  assert.deepEqual(blockNewStarts(), { owned: true });
  // Simulates boot after the restart script killed the owning process.
  assert.deepEqual(releasePostIntegrateBlockIfOwned(), { released: true });
  assert.equal(getWorkspaceWatcherRuntimeControl().startsEnabled, true);
  assert.deepEqual(releasePostIntegrateBlockIfOwned(), { released: false });
});

test('F2: paths recorded during a flush get their own follow-up pass', async () => {
  const calls = [];
  let integ;
  const first = { once: true };
  integ = createPostIntegrator({
    getPolicy: () => on,
    exec: async (cmd, args) => {
      calls.push([cmd, ...args].join(' '));
      if (first.once) { first.once = false; integ.record(['app_front/late.js']); }
      return { ok: true };
    },
    runtime: { block: () => {}, unblock: () => {}, activeCycles: () => ({ count: 0 }) },
    now: () => 0, sleep: async () => {},
  });
  integ.record(['app_front/a.js']);
  await integ.flush();
  assert.deepEqual(calls, ['npm run build:front', 'npm run build:front']);
  assert.deepEqual(integ.pendingPaths(), []);
});

test('F1: boot never releases an operator block that replaced ours', async () => {
  assert.deepEqual(blockNewStarts(), { owned: true });
  // Operator re-blocks within the same millisecond: identical updatedAt.
  const RealDate = Date;
  const frozen = new RealDate(getWorkspaceWatcherRuntimeControl().updatedAt).getTime();
  globalThis.Date = class extends RealDate {
    constructor(...a) { super(...(a.length ? a : [frozen])); }
    static now() { return frozen; }
  };
  try { setWorkspaceWatcherStartsEnabled({ startsEnabled: false }); } finally { globalThis.Date = RealDate; }
  assert.deepEqual(releasePostIntegrateBlockIfOwned(), { released: false });
  assert.equal(getWorkspaceWatcherRuntimeControl().startsEnabled, false);
  assert.deepEqual(releasePostIntegrateBlockIfOwned(), { released: false });
  setWorkspaceWatcherStartsEnabled({ startsEnabled: true });
});

test('F3: marker write failure reopens our gate and rethrows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-f3-'));
  try {
    // A directory at the marker path makes the atomic marker write fail.
    fs.mkdirSync(path.join(dir, 'workspace-watcher-runtime-owner.json'));
    assert.throws(() => blockNewStarts({ dataDir: dir }));
    assert.equal(getWorkspaceWatcherRuntimeControl({ dataDir: dir }).startsEnabled, true);
    assert.deepEqual(releasePostIntegrateBlockIfOwned({ dataDir: dir }), { released: false });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('F3: throwing block() means no restart, no stuck gate, error surfaced', async () => {
  const calls = [];
  const integ = createPostIntegrator({
    getPolicy: () => on,
    exec: async (cmd) => { calls.push(cmd); return { ok: true }; },
    runtime: {
      block: () => { calls.push('block'); throw new Error('marker boom'); },
      unblock: () => calls.push('unblock'),
      activeCycles: () => ({ count: 0 }),
    },
    now: () => 0, sleep: async () => {},
  });
  integ.record(['lib/a.js']);
  const r = await integ.flush();
  assert.equal(r.restarted, false);
  assert.equal(r.reason, 'block_failed');
  assert.equal(r.blockError, 'marker boom');
  assert.deepEqual(calls, ['block', 'unblock']);
});

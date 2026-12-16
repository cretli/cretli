/**
 * After `snapshot_unavailable` the next tick of that workspace comes after 5 s
 * instead of the full pass interval, at most 3 times in a row; then the normal
 * cadence applies until a tick reads its snapshot again.
 */
import './helpers/isolated-data-dir.js';
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  nextWorkspaceWatcherSnapshotRetry,
  noteWorkspaceWatcherSnapshotTick,
  resetWorkspaceWatcherSnapshotRetries,
  runWorkspaceWatcherHeartbeat,
  WORKSPACE_WATCHER_SNAPSHOT_RETRY_DELAY_MS,
  WORKSPACE_WATCHER_SNAPSHOT_RETRY_MAX,
} from '../lib/workspace-watcher.js';
import { upsertWorkspaceWatcher } from '../lib/persist/workspace-watchers-persist.js';
import { runWorkspaceWatcherAutopilot } from '../lib/workspace-watcher-cycle.js';

const WORKSPACE = '/tmp/snapshot-retry-app';

/** Fake timer queue: records delays, fires on demand. */
function fakeTimers() {
  /** @type {Array<{ fn: () => void, ms: number, cleared: boolean }>} */
  const timers = [];
  return {
    timers,
    setTimer: (/** @type {() => void} */ fn, /** @type {number} */ ms) => {
      const timer = { fn, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (/** @type {any} */ timer) => { if (timer) timer.cleared = true; },
    /** Fire the newest pending timer. */
    fireLast() {
      const timer = [...timers].reverse().find((entry) => !entry.cleared && !entry.fired);
      assert.ok(timer, 'a pending timer');
      /** @type {any} */ (timer).fired = true;
      timer.fn();
    },
  };
}

const flush = () => new Promise((resolve) => { setImmediate(resolve); });

beforeEach(() => {
  resetWorkspaceWatcherSnapshotRetries();
});

afterEach(() => {
  resetWorkspaceWatcherSnapshotRetries();
});

describe('nextWorkspaceWatcherSnapshotRetry', () => {
  it('uses the 5 s constant and a streak of 3', () => {
    assert.equal(WORKSPACE_WATCHER_SNAPSHOT_RETRY_DELAY_MS, 5000);
    assert.equal(WORKSPACE_WATCHER_SNAPSHOT_RETRY_MAX, 3);
  });

  it('accelerates three times in a row, then returns to the normal cadence', () => {
    let state = { attempts: 0 };
    const delays = [];
    for (let i = 0; i < 5; i += 1) {
      const step = nextWorkspaceWatcherSnapshotRetry(state, 'snapshot_error');
      delays.push(step.delayMs);
      state = step;
    }
    assert.deepEqual(delays, [5000, 5000, 5000, null, null]);
    assert.equal(state.attempts, 3);
  });

  it('a healthy tick resets the streak', () => {
    const reset = nextWorkspaceWatcherSnapshotRetry({ attempts: 3 }, 'idle_no_work');
    assert.deepEqual(reset, { attempts: 0, delayMs: null });
    assert.equal(nextWorkspaceWatcherSnapshotRetry(reset, 'snapshot_error').delayMs, 5000);
  });
});

describe('noteWorkspaceWatcherSnapshotTick', () => {
  it('schedules a rerun after 5 s, at most 3 in a row, then the full interval', async () => {
    const clock = fakeTimers();
    let reruns = 0;
    const note = (kind) => noteWorkspaceWatcherSnapshotTick({
      workspaceFolder: WORKSPACE,
      decisionKind: kind,
      rerun: () => { reruns += 1; },
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const result = note('snapshot_error');
      assert.deepEqual(result, { scheduled: true, delayMs: 5000, attempts: attempt });
      clock.fireLast();
      await flush();
      assert.equal(reruns, attempt);
    }
    // Fourth failure in a row: no accelerated tick, the regular pass applies.
    assert.deepEqual(note('snapshot_error'), { scheduled: false, delayMs: null, attempts: 3 });
    assert.equal(clock.timers.length, 3);
    // A healthy tick resets: the next failure is accelerated again.
    assert.deepEqual(note('idle_no_work'), { scheduled: false, delayMs: null, attempts: 0 });
    assert.equal(note('snapshot_error').scheduled, true);
  });

  it('keeps one pending timer per workspace and a healthy tick cancels it', () => {
    const clock = fakeTimers();
    const input = { workspaceFolder: WORKSPACE, rerun: () => {}, setTimer: clock.setTimer, clearTimer: clock.clearTimer };
    assert.equal(noteWorkspaceWatcherSnapshotTick({ ...input, decisionKind: 'snapshot_error' }).scheduled, true);
    assert.equal(noteWorkspaceWatcherSnapshotTick({ ...input, decisionKind: 'snapshot_error' }).scheduled, false);
    assert.equal(clock.timers.length, 1);
    noteWorkspaceWatcherSnapshotTick({ ...input, decisionKind: 'observe_ready' });
    assert.equal(clock.timers[0].cleared, true);
  });

  it('swallows a failing rerun', async () => {
    const clock = fakeTimers();
    noteWorkspaceWatcherSnapshotTick({
      workspaceFolder: WORKSPACE,
      decisionKind: 'snapshot_error',
      rerun: () => { throw new Error('boom'); },
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    clock.fireLast();
    await flush();
  });
});

describe('runWorkspaceWatcherHeartbeat', () => {
  /** @type {string} */
  let dataDir;
  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-snapshot-retry-'));
  });
  afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('a snapshot_unavailable tick re-ticks only that workspace after 5 s, 3 times, then waits for the regular pass', async () => {
    upsertWorkspaceWatcher(WORKSPACE, { mode: 'observe' }, { dataDir });
    const clock = fakeTimers();
    let snapshotReads = 0;
    const options = {
      dataDir,
      token: 'snapshot-retry',
      snapshotRetryTimers: { setTimer: clock.setTimer, clearTimer: clock.clearTimer },
      deps: {
        loadTodosData: () => { snapshotReads += 1; throw new Error('snapshot down'); },
        listReadyTodoLeaves: (/** @type {any[]} */ items) => items,
        loadDelegations: () => [],
        isActiveDelegationStatus: () => false,
      },
    };
    const first = await runWorkspaceWatcherHeartbeat(options);
    assert.equal(first.decisions[0]?.kind, 'snapshot_error');
    assert.equal(clock.timers.length, 1);
    assert.equal(clock.timers[0].ms, 5000);
    // Each accelerated re-tick fails again and schedules the next one.
    for (let i = 1; i <= 3; i += 1) {
      const before = snapshotReads;
      clock.fireLast();
      await new Promise((resolve) => { setTimeout(resolve, 50); });
      assert.ok(snapshotReads > before, `accelerated tick ${i} read the snapshot`);
    }
    // 1 initial + 3 accelerated ticks; the third accelerated one schedules nothing.
    assert.equal(clock.timers.length, 3);
    assert.ok(clock.timers.every((timer) => timer.ms === 5000));
  });

  it('snapshotRetry: false schedules nothing', async () => {
    upsertWorkspaceWatcher(WORKSPACE, { mode: 'observe' }, { dataDir });
    const clock = fakeTimers();
    await runWorkspaceWatcherHeartbeat({
      dataDir,
      token: 'snapshot-retry-off',
      snapshotRetry: false,
      snapshotRetryTimers: { setTimer: clock.setTimer, clearTimer: clock.clearTimer },
      deps: { loadTodosData: () => { throw new Error('snapshot down'); } },
    });
    assert.equal(clock.timers.length, 0);
  });
});

describe('runWorkspaceWatcherAutopilot', () => {
  /** @type {string} */
  let dataDir;
  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-snapshot-retry-autopilot-'));
  });
  afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('a snapshot_unavailable autopilot tick re-runs the pass for that workspace only, 3 times', async () => {
    const other = '/tmp/snapshot-retry-other-app';
    upsertWorkspaceWatcher(WORKSPACE, { mode: 'autopilot', policy: { cooldownMs: 0 } }, { dataDir });
    upsertWorkspaceWatcher(other, { mode: 'autopilot', policy: { cooldownMs: 0 } }, { dataDir });
    const clock = fakeTimers();
    /** @type {string[]} */
    const reads = [];
    const options = {
      dataDir,
      token: 'snapshot-retry-autopilot',
      snapshotRetryTimers: { setTimer: clock.setTimer, clearTimer: clock.clearTimer },
      deps: {
        loadTodosData: (/** @type {string} */ _dataDir, /** @type {string} */ folder) => {
          reads.push(String(folder || ''));
          throw new Error('snapshot down');
        },
        listReadyTodoLeaves: (/** @type {any[]} */ items) => items,
        loadDelegations: () => [],
        isActiveDelegationStatus: () => false,
        probeChatRunLiveness: () => ({ known: false, busy: false, reason: 'chat_missing' }),
        notify: () => false,
      },
    };
    const first = await runWorkspaceWatcherAutopilot(options);
    assert.equal(first.started, 0);
    // One pending re-run per workspace whose snapshot failed.
    assert.equal(clock.timers.length, 2);
    assert.ok(clock.timers.every((timer) => timer.ms === WORKSPACE_WATCHER_SNAPSHOT_RETRY_DELAY_MS));
    reads.length = 0;
    // The re-run scheduled for WORKSPACE touches that workspace only.
    clock.timers[0].fn();
    /** @type {any} */ (clock.timers[0]).fired = true;
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    assert.ok(reads.length > 0, 'the accelerated pass read the snapshot again');
    assert.ok(reads.every((folder) => !folder.includes('snapshot-retry-other-app')), `only one workspace re-ran: ${reads.join(', ')}`);
    // Streak bound: after 3 accelerated passes no further timer is scheduled.
    for (let i = 2; i <= WORKSPACE_WATCHER_SNAPSHOT_RETRY_MAX; i += 1) {
      clock.fireLast();
      await new Promise((resolve) => { setTimeout(resolve, 50); });
    }
    const pending = clock.timers.filter((timer) => !timer.cleared && !(/** @type {any} */ (timer).fired));
    // Only the untouched other workspace still has its first re-run pending.
    assert.equal(pending.length, 1);
  });

  it('snapshotRetry: false schedules nothing in the autopilot pass', async () => {
    upsertWorkspaceWatcher(WORKSPACE, { mode: 'autopilot', policy: { cooldownMs: 0 } }, { dataDir });
    const clock = fakeTimers();
    await runWorkspaceWatcherAutopilot({
      dataDir,
      token: 'snapshot-retry-autopilot-off',
      snapshotRetry: false,
      snapshotRetryTimers: { setTimer: clock.setTimer, clearTimer: clock.clearTimer },
      deps: { loadTodosData: () => { throw new Error('snapshot down'); }, loadDelegations: () => [], notify: () => false },
    });
    assert.equal(clock.timers.length, 0);
  });
});

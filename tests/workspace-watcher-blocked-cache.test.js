import './helpers/isolated-data-dir.js';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  WORKSPACE_WATCHER_VIEW_CACHE_TTL_MS,
  applyWorkspaceWatcherPatch,
  getWorkspaceWatcherBlockedView,
  getWorkspaceWatcherSharedView,
  getWorkspaceWatcherView,
  invalidateWorkspaceWatcherViewCache,
  setWorkspaceWatcherViewComputeForTest,
} from '../lib/workspace-watcher-control.js';
import { addTodo, updateTodo } from '../lib/persist/todos-legacy-adapter.js';
import { upsertWorkspaceWatcher } from '../lib/persist/workspace-watchers-persist.js';
import { setWorkspaceWatcherStartsEnabled } from '../lib/workspace-watcher-runtime-control.js';

/**
 * Each test gets its own data dir and workspace, so cache entries never leak
 * between tests; the module cache is also dropped explicitly.
 */
function fixture() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-blocked-cache-'));
  const workspaceFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-blocked-ws-'));
  invalidateWorkspaceWatcherViewCache();
  return {
    dataDir,
    workspaceFolder,
    cleanup() {
      mock.timers.reset();
      setWorkspaceWatcherViewComputeForTest(null);
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(workspaceFolder, { recursive: true, force: true });
    },
  };
}

/** Freeze the Date clock only; real timers keep driving async I/O. */
function freezeClock() {
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
}

test('N concurrent misses for one workspace compute the view once and share one blocked result', async () => {
  const f = fixture();
  try {
    let computes = 0;
    setWorkspaceWatcherViewComputeForTest(async () => {
      computes += 1;
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { workspaceFolder: f.workspaceFolder, watcher: { mode: 'observe', blockedBackoff: {} }, snapshot: { doingStates: [] } };
    });
    const N = 12;
    const views = await Promise.all(Array.from({ length: N }, () => getWorkspaceWatcherSharedView(f)));
    assert.equal(computes, 1, 'concurrent misses share one recomputation');
    assert.ok(views.every((view) => view === views[0]), 'every reader gets the same shared view');
    assert.ok(Object.isFrozen(views[0]) && Object.isFrozen(views[0].watcher), 'the shared view is deep-frozen');

    invalidateWorkspaceWatcherViewCache();
    const mixed = await Promise.all(Array.from({ length: N }, (_, i) => (i % 2
      ? getWorkspaceWatcherBlockedView(f)
      : getWorkspaceWatcherSharedView(f))));
    assert.equal(computes, 2, 'blocked and view reads share the same single-flight recompute');
    const blocked = mixed.filter((_, i) => i % 2);
    assert.ok(blocked.every((value) => value === blocked[0]), 'concurrent blocked misses share one result');
    assert.ok(Object.isFrozen(blocked[0]));

    // Warm hits recompute nothing.
    await getWorkspaceWatcherBlockedView(f);
    await getWorkspaceWatcherView(f);
    assert.equal(computes, 2);
  } finally {
    f.cleanup();
  }
});

test('liveness change without a todo or row revision change is visible after the safety TTL', async () => {
  const f = fixture();
  try {
    freezeClock();
    let liveAgents = 0;
    let computes = 0;
    setWorkspaceWatcherViewComputeForTest(async () => {
      computes += 1;
      return { watcher: { mode: 'observe' }, snapshot: { activeAgentCount: liveAgents, doingStates: [] } };
    });
    assert.equal((await getWorkspaceWatcherSharedView(f)).snapshot.activeAgentCount, 0);
    liveAgents = 2;
    mock.timers.tick(WORKSPACE_WATCHER_VIEW_CACHE_TTL_MS - 1);
    assert.equal((await getWorkspaceWatcherSharedView(f)).snapshot.activeAgentCount, 0, 'inside the TTL the cached view may lag');
    mock.timers.tick(1);
    assert.equal((await getWorkspaceWatcherSharedView(f)).snapshot.activeAgentCount, 2, 'the TTL bounds the lag');
    assert.equal(computes, 2);
    assert.ok(WORKSPACE_WATCHER_VIEW_CACHE_TTL_MS <= 2000, 'the safety TTL never exceeds 2 s');
  } finally {
    f.cleanup();
  }
});

test('a start-gate change is visible within the TTL, a watcher row change immediately', async () => {
  const f = fixture();
  try {
    freezeClock();
    setWorkspaceWatcherStartsEnabled({ dataDir: f.dataDir, startsEnabled: true });
    const before = await getWorkspaceWatcherSharedView(f);
    assert.equal(before.schedule.globalStartGate.allowed, true);

    // The gate lives outside the watcher row and the todos document: no key change.
    setWorkspaceWatcherStartsEnabled({ dataDir: f.dataDir, startsEnabled: false });
    mock.timers.tick(WORKSPACE_WATCHER_VIEW_CACHE_TTL_MS);
    const after = await getWorkspaceWatcherSharedView(f);
    assert.equal(after.schedule.globalStartGate.allowed, false, 'closed gate visible after the TTL');

    // A row change bypasses the TTL.
    applyWorkspaceWatcherPatch({ dataDir: f.dataDir, workspaceFolder: f.workspaceFolder, patch: { mode: 'observe' } });
    assert.equal((await getWorkspaceWatcherSharedView(f)).watcher.mode, 'observe');
    applyWorkspaceWatcherPatch({ dataDir: f.dataDir, workspaceFolder: f.workspaceFolder, patch: { mode: 'off' } });
    assert.equal((await getWorkspaceWatcherSharedView(f)).watcher.mode, 'off');
  } finally {
    setWorkspaceWatcherStartsEnabled({ dataDir: f.dataDir, startsEnabled: true });
    f.cleanup();
  }
});

test('blocked view: backoff expiry shows within the TTL, todo and row changes immediately', async () => {
  const f = fixture();
  try {
    freezeClock();
    const leaf = addTodo(f.dataDir, f.workspaceFolder, { title: 'leaf', status: 'ready' });
    const leafId = String(leaf?.item?.id || leaf?.id);
    assert.ok(leafId);
    const until = new Date(Date.now() + 1000).toISOString();
    upsertWorkspaceWatcher(f.workspaceFolder, { mode: 'observe', blockedBackoff: { [leafId]: { count: 1, until } } }, { dataDir: f.dataDir });

    const causes = async () => (await getWorkspaceWatcherBlockedView(f)).groups.map((group) => group.cause);
    assert.deepEqual(await causes(), ['backoff']);

    // Backoff over, cache window not: the cached answer may still say backoff.
    mock.timers.tick(1500);
    assert.deepEqual(await causes(), ['backoff']);
    // Past the safety TTL of the cached entry: the expired backoff is gone,
    // although neither the todo nor the watcher row changed.
    mock.timers.tick(WORKSPACE_WATCHER_VIEW_CACHE_TTL_MS - 1500);
    assert.deepEqual(await causes(), []);

    // A todo change is visible at once (no clock movement).
    const parked = addTodo(f.dataDir, f.workspaceFolder, { title: 'parked', status: 'ready' });
    const parkedId = String(parked?.item?.id || parked?.id);
    updateTodo(f.dataDir, f.workspaceFolder, parkedId, { blockedReason: 'needs a human' });
    const view = await getWorkspaceWatcherBlockedView(f);
    assert.deepEqual(view.groups.map((group) => group.cause), ['parked']);
    assert.equal(view.groups[0].entries[0].todoId, parkedId);

    // A watcher row change is visible at once too.
    const later = new Date(Date.now() + 60_000).toISOString();
    upsertWorkspaceWatcher(f.workspaceFolder, { blockedBackoff: { [leafId]: { count: 2, until: later } } }, { dataDir: f.dataDir });
    assert.deepEqual((await causes()).sort(), ['backoff', 'parked']);
  } finally {
    f.cleanup();
  }
});

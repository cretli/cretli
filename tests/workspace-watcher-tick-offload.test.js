/**
 * Tick offload: on a large todo list (2000 rows) the per-leaf decision helpers
 * run in slices that yield the event loop (budget 20 ms), the decision itself
 * only reads the memo, and the decision is identical with and without the memo.
 *
 * Measurement mode: `CRETLI_WATCHER_TICK_BENCH=1 node --test <this file>` also
 * runs the 12-workspace bench (see the bench test below for both modes).
 */
import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ISOLATED_DATA_DIR } from './helpers/isolated-data-dir.js';
import { getWorkspaceWatcher, upsertWorkspaceWatcher } from '../lib/persist/workspace-watchers-persist.js';
import {
  createWorkspaceWatcherDecisionMemo,
  decideWorkspaceWatcherAction,
  snapshotWorkspaceWatcher,
  tickWorkspaceWatcher,
  warmWorkspaceWatcherDecisionMemo,
  WORKSPACE_WATCHER_TICK_SLICE_BUDGET_MS,
} from '../lib/workspace-watcher.js';

const dataDir = ISOLATED_DATA_DIR;
const TODOS = 2000;
const STAMP = '2026-12-01T00:00:00.000Z';

/**
 * Deterministic workspace: roots of 19 leaves with mixed statuses, parallel and
 * sequential groups, approved and unapproved plans, worktree roots, an
 * assignee, a live orchestrator on some trees and leaf scopes.
 *
 * @param {string} tag
 * @param {number} count
 */
function buildItems(tag, count) {
  const items = [];
  let k = 0;
  while (items.length < count) {
    const root = `${tag}-root-${k}`;
    items.push({
      id: root,
      title: `Root ${k}`,
      status: 'doing',
      runMode: k % 3 === 0 ? 'parallel' : 'sequential',
      executionMode: k % 5 === 0 ? 'worktree' : 'inherit',
      orchestratorChatId: k % 7 === 0 ? `${tag}-owner-chat` : '',
      createdAt: STAMP,
      updatedAt: STAMP,
      body: 'Container body long enough to count as an accepted plan description.',
      ...(k % 4 === 3 ? {} : { plan: { markdown: `Plan ${k}`, approvedAt: STAMP } }),
    });
    for (let c = 0; c < 19 && items.length < count; c += 1) {
      const status = ['done', 'done', 'ready', 'idea', 'ready', 'doing', 'ready', 'done'][c % 8];
      items.push({
        id: `${root}-leaf-${c}`,
        parentId: root,
        title: `Leaf ${k}.${c}`,
        status,
        siblingIndex: c,
        executionMode: c % 6 === 0 ? 'project' : 'inherit',
        ...(c % 9 === 0 ? { assignee: { harness: 'claude', role: 'implement' } } : {}),
        createdAt: STAMP,
        updatedAt: `2026-12-01T00:${String(c).padStart(2, '0')}:00.000Z`,
        body: `## Leaf scope\n- lib/area-${k % 11}/file-${c}.js\n`,
      });
    }
    k += 1;
  }
  return items;
}

/**
 * @param {Map<string, { items: Record<string, any>[] }>} docs
 */
function fixtureDeps(docs) {
  return {
    loadTodosData: async (_dir, folder) => docs.get(folder) || { items: [] },
    listWorkspaceChats: async () => [],
    listDelegationsForWorkspace: () => [],
    listHarnessUsageLimits: () => [],
    planReviewResolver: () => null,
  };
}

/** Longest gap between event-loop turns while `fn` runs. */
async function measureLongestSlice(fn) {
  let longest = 0;
  let last = performance.now();
  let running = true;
  const probe = () => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
    if (running) setImmediate(probe);
  };
  setImmediate(probe);
  const started = performance.now();
  try {
    await fn();
  } finally {
    running = false;
  }
  return { longest, total: performance.now() - started };
}

const folder = path.join(dataDir, 'offload-ws');
fs.mkdirSync(folder, { recursive: true });
const docs = new Map([[folder, { items: buildItems('w0', TODOS) }]]);
const deps = fixtureDeps(docs);

test('decision is identical with and without the memo across policies and modes', async () => {
  upsertWorkspaceWatcher(folder, { mode: 'observe' }, { dataDir });
  const snapshot = await snapshotWorkspaceWatcher({ workspaceFolder: folder, dataDir, deps });
  assert.equal(snapshot.errors.length, 0, JSON.stringify(snapshot.errors));
  assert.ok(snapshot.readyLeaves.length > 50, `fixture has many ready leaves (${snapshot.readyLeaves.length})`);
  const owners = { liveChatIds: ['w0-owner-chat'], delegationLeafIds: [], recentOrchestratorChatIds: [] };
  const base = getWorkspaceWatcher(folder, { dataDir });
  const variants = [
    { mode: 'observe', policy: base.policy },
    { mode: 'autopilot', policy: base.policy },
    { mode: 'autopilot', policy: { ...base.policy, requirePlanApproval: false } },
    { mode: 'autopilot', policy: { ...base.policy, executionMode: 'worktree' } },
    { mode: 'autopilot', policy: { ...base.policy, phases: { plan: true, implement: false, review: true } } },
    { mode: 'autopilot', policy: { ...base.policy, maxParallel: 3, worktreeMaxParallel: 1 } },
  ];
  for (const ownersVariant of [undefined, owners]) {
    const snap = { ...snapshot, externalOwners: ownersVariant };
    for (const variant of variants) {
      const watcher = { ...base, mode: variant.mode, policy: variant.policy };
      const input = { watcher, snapshot: snap, now: Date.parse(STAMP), planReviewResolver: () => null };
      const direct = decideWorkspaceWatcherAction(input);
      const memo = createWorkspaceWatcherDecisionMemo(snap.items);
      await warmWorkspaceWatcherDecisionMemo(memo, {
        readyLeaves: snap.readyLeaves, policy: variant.policy, externalOwners: ownersVariant,
      });
      const cached = decideWorkspaceWatcherAction({ ...input, memo });
      assert.deepEqual(cached, direct, `${variant.mode} ${JSON.stringify(variant.policy).slice(0, 80)}`);
      if (variant !== variants[1]) continue;
      // A cold memo (nothing warmed) and a memo for another item list are pass-through.
      assert.deepEqual(decideWorkspaceWatcherAction({ ...input, memo: createWorkspaceWatcherDecisionMemo(snap.items) }), direct);
      assert.deepEqual(decideWorkspaceWatcherAction({ ...input, memo: createWorkspaceWatcherDecisionMemo([]) }), direct);
    }
  }
});

test('warm-up slices stay inside the budget (deterministic clock)', async () => {
  const snapshot = await snapshotWorkspaceWatcher({ workspaceFolder: folder, dataDir, deps });
  const memo = createWorkspaceWatcherDecisionMemo(snapshot.items);
  // Every clock read advances 2 ms; one leaf costs one read inside the compute.
  let fake = 0;
  const clock = () => { fake += 2; return fake; };
  const sliceStarts = [0];
  const yields = [];
  const result = await warmWorkspaceWatcherDecisionMemo(memo, {
    readyLeaves: snapshot.readyLeaves,
    policy: getWorkspaceWatcher(folder, { dataDir }).policy,
    budgetMs: WORKSPACE_WATCHER_TICK_SLICE_BUDGET_MS,
    clock,
    yieldFn: async () => { yields.push(fake); },
  });
  assert.ok(result.slices > 1, 'work was split into several slices');
  // One wait for a turn before every slice, the first one included.
  assert.equal(result.slices, yields.length);
  // Between two yields the fake clock never advanced past the budget.
  const marks = [...sliceStarts, ...yields, fake];
  for (let i = 1; i < marks.length; i += 1) {
    assert.ok(marks[i] - marks[i - 1] <= WORKSPACE_WATCHER_TICK_SLICE_BUDGET_MS + 6,
      `slice ${i} took ${marks[i] - marks[i - 1]} fake ms`);
  }
});

test('concurrent warm-ups share one slice per event-loop turn', async () => {
  let turn = 0;
  let probing = true;
  const probe = () => { turn += 1; if (probing) setImmediate(probe); };
  setImmediate(probe);
  /** @type {Map<number, Set<string>>} turn -> warmers that ran a slice in it */
  const byTurn = new Map();
  const busy = (ms) => { const end = performance.now() + ms; while (performance.now() < end) { /* spin */ } };
  const fakeMemo = (id) => ({
    items: [],
    waitingForPlan: () => {
      if (!byTurn.has(turn)) byTurn.set(turn, new Set());
      byTurn.get(turn).add(id);
      busy(2);
      return false;
    },
    disabledPhase: () => '',
    behindWorktree: () => false,
    pool: () => 'project',
    treeOwner: () => null,
  });
  const leaves = Array.from({ length: 12 }, (_, i) => ({ id: `leaf-${i}` }));
  const results = await Promise.all(['a', 'b', 'c'].map((id) => warmWorkspaceWatcherDecisionMemo(
    /** @type {any} */ (fakeMemo(id)), { readyLeaves: leaves, budgetMs: 5 },
  )));
  probing = false;
  for (const result of results) assert.ok(result.slices > 1, 'each warm-up was split');
  for (const [at, ids] of byTurn) assert.equal(ids.size, 1, `turn ${at} ran slices of ${[...ids].join(',')}`);
});

test('a tick on 2000 todos never holds the loop for a whole decision', async () => {
  upsertWorkspaceWatcher(folder, { mode: 'observe' }, { dataDir });
  const snapshot = await snapshotWorkspaceWatcher({ workspaceFolder: folder, dataDir, deps });
  const watcher = getWorkspaceWatcher(folder, { dataDir });
  const directStart = performance.now();
  decideWorkspaceWatcherAction({ watcher, snapshot, planReviewResolver: () => null });
  const blockingDecisionMs = performance.now() - directStart;

  let budgetedTick = null;
  // Warm the JIT and lazy imports once, then measure.
  await tickWorkspaceWatcher({ workspaceFolder: folder, dataDir, deps, notify: () => false });
  const measured = await measureLongestSlice(async () => {
    budgetedTick = await tickWorkspaceWatcher({ workspaceFolder: folder, dataDir, deps, notify: () => false });
  });
  assert.equal(budgetedTick.decision.kind, 'observe_ready');
  // The bench's legacy switch only removes the memo: same decision.
  const legacyTick = await tickWorkspaceWatcher({ workspaceFolder: folder, dataDir, deps, notify: () => false, chunkDecision: false });
  for (const field of ['kind', 'reason', 'nextTodoId', 'readyTodoCount', 'rejections']) {
    assert.deepEqual(legacyTick.decision[field], budgetedTick.decision[field], field);
  }
  // The longest slice must be well below one unchunked decision (two of which
  // used to run back to back per tick, one inside the write lock). A margin
  // over the 20 ms budget absorbs GC pauses on a loaded runner.
  assert.ok(measured.longest < Math.max(WORKSPACE_WATCHER_TICK_SLICE_BUDGET_MS + 25, blockingDecisionMs / 2),
    `longest slice ${measured.longest.toFixed(1)} ms vs unchunked decision ${blockingDecisionMs.toFixed(1)} ms`);
  console.log(`tick ${measured.total.toFixed(1)} ms, longest slice ${measured.longest.toFixed(1)} ms, `
    + `unchunked decision ${blockingDecisionMs.toFixed(1)} ms`);
});

/**
 * Opt-in bench. 12 workspaces x 2000 todos, the 12 ticks of a pass started
 * concurrently (worst case: no jitter, one shared event loop). Loop blocks are
 * recorded by the production ring (lib/server-health/loop-blocks.js) with each
 * tick wrapped in a `watcher-tick:<n>` performance context. A block counts as
 * Watcher-attributed when the ring names a Watcher context or the block's time
 * span overlaps a tick window.
 *
 *   CRETLI_WATCHER_TICK_BENCH=1 node --test tests/workspace-watcher-tick-offload.test.js
 *   CRETLI_WATCHER_TICK_BENCH=1 CRETLI_WATCHER_TICK_BENCH_MODE=legacy node --test tests/workspace-watcher-tick-offload.test.js
 *
 * `legacy` runs the tick with `chunkDecision: false` (the unchunked pre-memo
 * decision path) for before/after numbers from the same bench.
 */
test('bench: 12 workspaces x 2000 todos (CRETLI_WATCHER_TICK_BENCH=1)', { skip: process.env.CRETLI_WATCHER_TICK_BENCH !== '1' }, async () => {
  const { loopBlocks, startLoopBlockAttribution, withPerformanceContext } = await import('../lib/server-health/loop-blocks.js');
  const legacy = process.env.CRETLI_WATCHER_TICK_BENCH_MODE === 'legacy';
  const BLOCK_MS = 200;
  startLoopBlockAttribution();
  const folders = [];
  for (let i = 0; i < 12; i += 1) {
    const ws = path.join(dataDir, `bench-ws-${i}`);
    fs.mkdirSync(ws, { recursive: true });
    upsertWorkspaceWatcher(ws, { mode: 'observe' }, { dataDir });
    docs.set(ws, { items: buildItems(`b${i}`, TODOS) });
    folders.push(ws);
  }
  console.log(`bench mode: ${legacy ? 'legacy (unchunked decision)' : 'chunked (memo + 20 ms slices)'}`);
  for (let round = 0; round < 3; round += 1) {
    const roundStartWall = Date.now();
    /** @type {Array<{ start: number, end: number }>} wall-clock tick windows */
    const windows = [];
    const measured = await measureLongestSlice(async () => {
      await Promise.all(folders.map((ws, i) => {
        const start = Date.now();
        return withPerformanceContext(`watcher-tick:${i}`, () => tickWorkspaceWatcher({
          workspaceFolder: ws, dataDir, deps, notify: () => false, ...(legacy ? { chunkDecision: false } : {}),
        })).then(() => { windows.push({ start, end: Date.now() }); });
      }));
    });
    // Let the 50 ms heartbeat of the ring report a trailing gap.
    await new Promise((resolve) => { setTimeout(resolve, 120); });
    const blocks = loopBlocks.snapshot().recent.filter((b) => b.at >= roundStartWall && b.durationMs > BLOCK_MS);
    const inWatcher = blocks.filter((b) => String(b.attribution).startsWith('watcher-tick')
      || windows.some((w) => b.at - b.durationMs <= w.end && b.at >= w.start));
    let pairs = 0;
    let overlapping = 0;
    for (let a = 0; a < windows.length; a += 1) {
      for (let b = a + 1; b < windows.length; b += 1) {
        pairs += 1;
        if (windows[a].start < windows[b].end && windows[b].start < windows[a].end) overlapping += 1;
      }
    }
    const durations = windows.map((w) => w.end - w.start);
    const maxBlock = Math.max(0, ...blocks.map((b) => b.durationMs));
    console.log(`round ${round}: pass ${measured.total.toFixed(0)} ms, tick avg ${(durations.reduce((x, y) => x + y, 0) / durations.length).toFixed(0)} ms `
      + `max ${Math.max(...durations)} ms, tick overlap ${overlapping}/${pairs} pairs, `
      + `blocks>${BLOCK_MS}ms ${blocks.length} (watcher ${inWatcher.length}), max block ${maxBlock.toFixed(0)} ms, `
      + `longest slice (probe) ${measured.longest.toFixed(1)} ms`);
  }
});

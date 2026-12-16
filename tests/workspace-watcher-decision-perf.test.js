import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import {
  createWorkspaceWatcherDecisionMemo,
  decideWorkspaceWatcherAction,
} from '../lib/workspace-watcher.js';
import {
  buildTodoTreeIndex,
  isTodoWaitingForPlan,
  planChain,
  resolveTodoPlanGateApproval,
  resolveWatcherGatePlan,
} from '../lib/todo-plan-gate.js';
import { filterTodosByEnabledPhases, neededPhase, todoPhaseChain } from '../lib/watcher-phases.js';
import {
  isWorkspaceWatcherLeafBehindWorktreeAncestor,
  workspaceWatcherPoolTodoIndex,
  workspaceWatcherTodoPool,
} from '../lib/workspace-watcher-pool.js';
import { findWorkspaceWatcherExternalTreeOwner } from '../lib/workspace-watcher-tree-owner.js';
import { listReadyTodoLeaves } from '../lib/todo-tree.js';
import { FEEDBACK_ROOT_MARKER } from '../lib/feedback-marker.js';

/**
 * The tree index shared by one Watcher decision must not change any answer:
 * every indexed helper is compared with its unindexed form on random trees
 * (duplicate ids, padded ids, parent cycles, missing parents, mixed execution
 * modes, feedback roots), and whole decisions are compared against a memo that
 * calls only the unindexed public helpers. The timing test pins the cold
 * decision on ~2000 todos.
 */

/** Deterministic PRNG so a failure is reproducible from its seed. */
function rng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const STATUSES = ['idea', 'ready', 'ready', 'doing', 'done', 'deferred'];
const MODES = ['', 'inherit', 'worktree', 'project', 'bogus'];

function randomTree(seed, size) {
  const r = rng(seed);
  const pick = (list) => list[Math.floor(r() * list.length)];
  const at = new Date(Date.UTC(2026, 0, 1)).toISOString();
  const items = [];
  for (let i = 0; i < size; i += 1) {
    const id = `t${i}`;
    const row = {
      id: r() < 0.03 ? ` ${id} ` : id,
      title: `todo ${i}`,
      status: pick(STATUSES),
      createdAt: at,
      updatedAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
      siblingIndex: Math.floor(r() * 5),
      body: r() < 0.1 ? 'z'.repeat(1300) : `body ${i}`,
    };
    if (i > 0 && r() < 0.8) {
      const parent = Math.floor(r() * i);
      row.parentId = r() < 0.05 ? ` t${parent} ` : `t${parent}`;
    } else if (r() < 0.05) {
      row.parentId = 'missing-parent';
    }
    if (r() < 0.05 && i + 3 < size) row.parentId = `t${i + 1 + Math.floor(r() * 2)}`; // forward / cycle edges
    if (r() < 0.3) row.plan = { markdown: r() < 0.8 ? `plan ${i}` : '', approvedAt: r() < 0.5 ? at : '' };
    if (r() < 0.2) row.executionMode = pick(MODES);
    if (r() < 0.1) row.watcherPhases = { [pick(['plan', 'implement', 'review'])]: false };
    if (r() < 0.03) row.feedbackOrigin = { kind: 'extracted', reportId: `rep-${i}` };
    if (r() < 0.02) row.sourceTodoId = `t${Math.floor(r() * size)}`;
    if (!row.parentId && r() < 0.05) row.body = `${FEEDBACK_ROOT_MARKER}\nfeedback`;
    if (r() < 0.05) row.assignee = { harness: pick(['codex', 'claude']), role: 'implement' };
    items.push(row);
  }
  // Duplicate ids: the plan-gate lookup keeps the last row, the pool lookup the first.
  for (let d = 0; d < Math.max(1, Math.floor(size / 50)); d += 1) {
    const source = items[Math.floor(r() * items.length)];
    items.push({ ...source, title: `${source.title} (dup)`, executionMode: pick(MODES), plan: r() < 0.5 ? { markdown: 'dup', approvedAt: at } : undefined });
  }
  return { items, r };
}

function randomPolicy(r) {
  const policy = {};
  if (r() < 0.3) policy.requirePlanApproval = false;
  if (r() < 0.5) policy.executionMode = r() < 0.5 ? 'worktree' : 'project';
  if (r() < 0.3) policy.phases = { plan: r() < 0.7, implement: r() < 0.8, review: r() < 0.5 };
  if (r() < 0.3) policy.maxParallelWorktree = 1;
  if (r() < 0.3) policy.maxParallelProject = 1;
  if (r() < 0.2) policy.maxParallel = 3;
  return policy;
}

/** Decision memo built only from the unindexed public helpers (the pre-index behaviour). */
const referenceMemo = Object.freeze({
  items: null,
  waitingForPlan: (items, todo, policy) => isTodoWaitingForPlan(items, todo, policy),
  disabledPhase: (row, items, policy) => filterTodosByEnabledPhases([row], { items, policy }).skipped[0]?.phase || '',
  behindWorktree: (row, items, policy) => isWorkspaceWatcherLeafBehindWorktreeAncestor(row, items, policy),
  pool: (row, policy, items) => workspaceWatcherTodoPool(row, policy, items),
  treeOwner: (row, items, owners) => findWorkspaceWatcherExternalTreeOwner(row, items, owners),
});

function settle(fn) {
  try {
    return { ok: fn() };
  } catch (error) {
    return { error: String(error?.message || error) };
  }
}

test('tree index keeps every plan-gate, phase and pool answer on random trees', () => {
  for (let seed = 1; seed <= 40; seed += 1) {
    const { items, r } = randomTree(seed, 60 + seed * 3);
    const index = buildTodoTreeIndex(items);
    const poolIndex = workspaceWatcherPoolTodoIndex([items]);
    assert.deepEqual([...index.poolById], [...poolIndex], `seed ${seed}: pool index`);
    const policy = randomPolicy(r);
    // Rows from the list plus detached copies (a leaf object that is not in `items`).
    const probes = [...items, ...items.slice(0, 10).map((row) => ({ ...row })), null, undefined];
    for (const todo of probes) {
      const label = `seed ${seed} todo ${todo?.id}`;
      assert.deepEqual(planChain(items, todo, index), planChain(items, todo), `${label}: planChain`);
      assert.deepEqual(todoPhaseChain(items, todo, index), todoPhaseChain(items, todo), `${label}: todoPhaseChain`);
      assert.deepEqual(resolveWatcherGatePlan(items, todo, index), resolveWatcherGatePlan(items, todo), `${label}: gate plan`);
      assert.deepEqual(resolveTodoPlanGateApproval(items, todo, policy, index), resolveTodoPlanGateApproval(items, todo, policy), `${label}: gate approval`);
      assert.equal(isTodoWaitingForPlan(items, todo, policy, index), isTodoWaitingForPlan(items, todo, policy), `${label}: waiting`);
      if (!todo) continue;
      assert.equal(neededPhase(todo, items, policy, index), neededPhase(todo, items, policy), `${label}: neededPhase`);
      assert.deepEqual(
        filterTodosByEnabledPhases([todo], { items, policy, index }),
        filterTodosByEnabledPhases([todo], { items, policy }),
        `${label}: phase filter`,
      );
      assert.equal(
        isWorkspaceWatcherLeafBehindWorktreeAncestor(todo, items, policy, index.poolById),
        isWorkspaceWatcherLeafBehindWorktreeAncestor(todo, items, policy),
        `${label}: behind worktree`,
      );
      assert.equal(workspaceWatcherTodoPool(todo, policy, index.poolById), workspaceWatcherTodoPool(todo, policy, items), `${label}: pool`);
    }
  }
});

test('an index built for another list is ignored, never used stale', () => {
  const items = [{ id: 'root', plan: { markdown: 'p', approvedAt: '2026-01-01' } }, { id: 'leaf', parentId: 'root', status: 'ready' }];
  const other = buildTodoTreeIndex([{ id: 'leaf', status: 'ready' }]);
  assert.equal(planChain(items, items[1], other).length, 2);
  assert.equal(isTodoWaitingForPlan(items, items[1], {}, other), false);
  assert.equal(neededPhase(items[1], items, {}, other), 'implement');
});

test('decision is identical with the shared index, the caller memo and the unindexed reference', () => {
  for (let seed = 1; seed <= 60; seed += 1) {
    const { items, r } = randomTree(1000 + seed, 80 + seed * 4);
    const readyLeaves = listReadyTodoLeaves(items);
    if (r() < 0.3) readyLeaves.push(...items.filter((row) => row.status === 'ready').slice(0, 5));
    const policy = randomPolicy(r);
    const watcher = {
      mode: r() < 0.5 ? 'observe' : 'autopilot',
      policy,
      failures: r() < 0.3 && readyLeaves[0] ? { [String(readyLeaves[0].id)]: 5 } : {},
    };
    const liveChat = 'chat-live';
    if (r() < 0.2 && items.length) items[Math.floor(r() * items.length)].orchestratorChatId = liveChat;
    const snapshot = {
      items,
      readyLeaves,
      readyTodoCount: readyLeaves.length,
      activeAgentCount: 0,
      errors: [],
      externalOwners: r() < 0.3 ? { liveChatIds: [liveChat] } : undefined,
    };
    const now = Date.UTC(2026, 5, 1);
    const run = (memo) => settle(() => decideWorkspaceWatcherAction({ watcher, snapshot, now, ...(memo ? { memo } : {}) }));
    const reference = run(referenceMemo);
    assert.deepEqual(run(null), reference, `seed ${seed}: decision without memo`);
    assert.deepEqual(run(createWorkspaceWatcherDecisionMemo(items)), reference, `seed ${seed}: decision with memo`);
  }
});

/** @param {number[]} values @param {number} q */
function quantile(values, q) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] || 0;
}

test('cold decision on ~2000 todos stays under the p95 budget', () => {
  const STAT = ['done', 'done', 'done', 'ready', 'idea', 'deferred', 'done', 'ready'];
  const at = new Date().toISOString();
  const build = () => {
    // A fresh list per run: nothing may be served from a previous decision.
    const items = [];
    for (let p = 0; p < 100; p += 1) {
      items.push({ id: `p${p}`, title: 'p', body: 'x'.repeat(400), status: 'doing', createdAt: at, updatedAt: at, siblingIndex: p, plan: { markdown: 'plan', approvedAt: at } });
      for (let c = 0; c < 19; c += 1) {
        items.push({ id: `c${p}-${c}`, parentId: `p${p}`, title: 'c', body: 'y'.repeat(800), status: STAT[(p + c) % STAT.length], createdAt: at, updatedAt: at, siblingIndex: c });
      }
    }
    // Every stored-ready row, not just the sequential front: the worst case for per-leaf work.
    const readyLeaves = items.filter((row) => row.status === 'ready');
    return { items, readyLeaves, readyTodoCount: readyLeaves.length, activeAgentCount: 0, errors: [] };
  };
  const watcher = { mode: 'observe', policy: {} };
  for (let i = 0; i < 3; i += 1) decideWorkspaceWatcherAction({ watcher, snapshot: build() });
  const wall = [];
  for (let i = 0; i < 20; i += 1) {
    const snapshot = build();
    const t0 = performance.now();
    decideWorkspaceWatcherAction({ watcher, snapshot });
    wall.push(performance.now() - t0);
  }
  const p50 = quantile(wall, 0.5);
  const p95 = quantile(wall, 0.95);
  console.log(`decision on 2000 todos (${build().readyLeaves.length} ready leaves): p50 ${p50.toFixed(2)} ms, p95 ${p95.toFixed(2)} ms`);
  // Overridable for a loaded CI host; the measured numbers are printed above.
  const budget = Number(process.env.CRETLI_DECISION_PERF_P95_MS) || 15;
  assert.ok(p95 < budget, `decision p95 ${p95.toFixed(1)} ms >= ${budget} ms`);
});

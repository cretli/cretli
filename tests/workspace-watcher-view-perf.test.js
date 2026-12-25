import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  getWorkspaceWatcherBlockedView,
  getWorkspaceWatcherSharedView,
  invalidateWorkspaceWatcherViewCache,
  setWorkspaceWatcherViewComputeForTest,
  toWorkspaceWatcherHttpView,
} from '../lib/workspace-watcher-control.js';
import {
  decideWorkspaceWatcherAction,
  defaultWorkspaceWatcherSnapshotDeps,
  snapshotWorkspaceWatcher,
} from '../lib/workspace-watcher.js';
import { computeWatcherSchedule } from '../lib/workspace-watcher-guardrails.js';
import { describeWorkspaceWatcherStartGate } from '../lib/workspace-watcher-runtime.js';
import { buildTodoBlockedView } from '../lib/todo-blocked-view.js';
import { addTodo, forgetTodosDocumentCache, todosDocumentPath } from '../lib/persist/todos-legacy-adapter.js';
import { getRevision as getTodosRevision, listTodos } from '../lib/persist/todos-store.js';
import { getWorkspaceWatcher, upsertWorkspaceWatcher } from '../lib/persist/workspace-watchers-persist.js';
import { getExecutionSettings } from '../lib/persist/execution-settings-persist.js';
import { budgetMs } from './helpers/time-budget.js';

/**
 * Benchmark of the two hot Watcher GET handlers on ~2000 synthetic todos.
 *
 * "Self time" is the wall time of one handler run on an otherwise idle event
 * loop, measured sequentially; the CPU time of the process is reported next to
 * it, so wall time without CPU (I/O, waiting on the readiness worker) is
 * visible as waiting rather than as compute. The
 * concurrent-client run reports cache hit rate and the queueing delay a request
 * sees when several clients poll at once (wall time minus self time).
 */

const PARENTS = 100;
const CHILDREN = 19; // 100 * (1 + 19) = 2000 todos
const STATUSES = ['done', 'done', 'done', 'ready', 'idea', 'deferred', 'done', 'ready'];

function seedWorkspace() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-view-perf-'));
  const workspaceFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-view-perf-ws-'));
  addTodo(dataDir, workspaceFolder, { title: 'seed', status: 'ready' });
  const file = todosDocumentPath(dataDir, workspaceFolder);
  const doc = JSON.parse(fs.readFileSync(/** @type {string} */ (file), 'utf8'));
  const at = new Date().toISOString();
  const items = [];
  for (let p = 0; p < PARENTS; p += 1) {
    const parentId = `perf-p-${p}`;
    items.push({ id: parentId, title: `parent ${p}`, body: 'x'.repeat(400), status: 'doing', createdAt: at, updatedAt: at, siblingIndex: p, plan: { markdown: 'plan', approvedAt: at } });
    for (let c = 0; c < CHILDREN; c += 1) {
      items.push({ id: `perf-c-${p}-${c}`, parentId, title: `child ${p}.${c}`, body: 'y'.repeat(800), status: STATUSES[(p + c) % STATUSES.length], createdAt: at, updatedAt: at, siblingIndex: c });
    }
  }
  doc.items = items;
  fs.writeFileSync(/** @type {string} */ (file), JSON.stringify(doc));
  forgetTodosDocumentCache(dataDir, workspaceFolder);
  const blockedBackoff = {};
  for (let p = 0; p < 50; p += 1) blockedBackoff[`perf-c-${p}-3`] = { count: 1, until: new Date(Date.now() + 600_000).toISOString() };
  const decisions = Array.from({ length: 300 }, (_, i) => ({ at, kind: 'idle_no_work', reason: `r${i}`, todoId: '' }));
  upsertWorkspaceWatcher(workspaceFolder, { mode: 'observe', blockedBackoff, decisions }, { dataDir });
  return { dataDir, workspaceFolder, itemCount: items.length };
}

/** @param {number[]} values @param {number} q */
function quantile(values, q) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] || 0;
}

/**
 * @param {string} label
 * @param {() => unknown} fn
 * @param {number} runs
 * @param {Array<Record<string, any>>} report
 * @param {() => void} [before]
 */
async function measure(label, fn, runs, report, before) {
  const wall = [];
  const busy = [];
  for (let i = 0; i < runs; i += 1) {
    if (before) before();
    const cpu = process.cpuUsage();
    const t0 = performance.now();
    await fn();
    wall.push(performance.now() - t0);
    const used = process.cpuUsage(cpu);
    busy.push((used.user + used.system) / 1000);
  }
  const row = { label, runs, p50: quantile(wall, 0.5), p95: quantile(wall, 0.95), busyP95: quantile(busy, 0.95) };
  report.push(row);
  return row;
}

/** Timed wrappers around the snapshot deps that make up chat/delegation liveness. */
function timedSnapshotDeps(dataDir, totals) {
  const deps = defaultWorkspaceWatcherSnapshotDeps(dataDir);
  const wrapped = {};
  for (const name of ['listWorkspaceChats', 'listWorkspaceChatIds', 'probeChatRunLiveness', 'getChatRunState', 'loadDelegations', 'listDelegationsForWorkspace']) {
    const original = deps[name];
    if (typeof original !== 'function') continue;
    wrapped[name] = (...args) => {
      const t0 = performance.now();
      const out = original(...args);
      if (out && typeof out.then === 'function') return out.finally(() => { totals.liveness += performance.now() - t0; });
      totals.liveness += performance.now() - t0;
      return out;
    };
  }
  return wrapped;
}

/** HTTP handler bodies as the routes run them, including response serialization. */
function handlers(input) {
  return {
    view: async () => JSON.stringify({ ok: true, cwd: input.workspaceFolder, ...toWorkspaceWatcherHttpView(await getWorkspaceWatcherSharedView(input)) }),
    blocked: async () => JSON.stringify({ ok: true, cwd: input.workspaceFolder, ...(await getWorkspaceWatcherBlockedView(input)) }),
  };
}

function printReport(title, rows) {
  console.log(`\n${title}`);
  for (const row of rows) {
    console.log(`  ${row.label.padEnd(44)} p50 ${row.p50.toFixed(2).padStart(8)} ms  p95 ${row.p95.toFixed(2).padStart(8)} ms  cpu p95 ${row.busyP95.toFixed(2).padStart(8)} ms`);
  }
}

test('watcher GET handlers stay under 100 ms warm / 400 ms cold on ~2000 todos', async () => {
  const seeded = seedWorkspace();
  const input = { dataDir: seeded.dataDir, workspaceFolder: seeded.workspaceFolder };
  try {
    assert.equal(seeded.itemCount, 2000);
    /** @type {Array<Record<string, any>>} */
    const components = [];
    const row = getWorkspaceWatcher(seeded.workspaceFolder, { dataDir: seeded.dataDir });
    await measure('key: getWorkspaceWatcher (row copy)', () => getWorkspaceWatcher(seeded.workspaceFolder, { dataDir: seeded.dataDir }), 30, components);
    await measure('key: JSON.stringify(row)', () => JSON.stringify(row), 30, components);
    await measure('key: getExecutionSettings', () => JSON.stringify(getExecutionSettings(seeded.workspaceFolder, { dataDir: seeded.dataDir }) || ''), 30, components);
    await measure('key: getTodosRevision', () => getTodosRevision(seeded.dataDir, seeded.workspaceFolder), 30, components);
    await measure('listTodos', () => listTodos(seeded.dataDir, seeded.workspaceFolder), 30, components);

    const totals = { liveness: 0 };
    const deps = timedSnapshotDeps(seeded.dataDir, totals);
    let snapshot = null;
    await measure('compute: snapshot (incl. liveness)', async () => {
      snapshot = await snapshotWorkspaceWatcher({ workspaceFolder: seeded.workspaceFolder, dataDir: seeded.dataDir, deps });
    }, 10, components);
    components.push({ label: 'compute: liveness (chats + delegations), mean', runs: 10, p50: totals.liveness / 10, p95: totals.liveness / 10, busyP95: 0 });
    const counts = { worktree: 0, project: 0 };
    const gate = describeWorkspaceWatcherStartGate({ dataDir: seeded.dataDir, now: Date.now() });
    let decision = null;
    const decisionRow = await measure('compute: decision', () => { decision = decideWorkspaceWatcherAction({ watcher: row, snapshot, activeCycleCounts: counts, globalStartGate: gate }); }, 10, components);
    await measure('compute: schedule', () => computeWatcherSchedule({ watcher: row, now: Date.now(), activeCycleCount: 0, worktreeRunning: 0, projectRunning: 0, decision, activeUsageLimits: [] }), 10, components);
    await measure('compute: start gate', () => describeWorkspaceWatcherStartGate({ dataDir: seeded.dataDir, now: Date.now() }), 30, components);

    const view = await getWorkspaceWatcherSharedView(input);
    await measure('structuredClone(view) (old per-hit copy)', () => structuredClone(view), 30, components);
    const doc = await listTodos(seeded.dataDir, seeded.workspaceFolder);
    await measure('buildTodoBlockedView', () => buildTodoBlockedView({ items: doc.items, doingStates: view.snapshot.doingStates, blockedBackoff: view.watcher.blockedBackoff, now: Date.now() }), 10, components);
    printReport(`Components on ${seeded.itemCount} todos`, components);

    const run = handlers(input);
    /** @type {Array<Record<string, any>>} */
    const handlerRows = [];
    const coldView = await measure('GET /api/workspace-watcher cold', run.view, 10, handlerRows, () => invalidateWorkspaceWatcherViewCache());
    const coldBlocked = await measure('GET /api/workspace-watcher/blocked cold', run.blocked, 10, handlerRows, () => invalidateWorkspaceWatcherViewCache());
    await run.view();
    await run.blocked();
    const warmView = await measure('GET /api/workspace-watcher warm', run.view, 50, handlerRows);
    const warmBlocked = await measure('GET /api/workspace-watcher/blocked warm', run.blocked, 50, handlerRows);
    printReport('Handler self time', handlerRows);

    // Several clients polling at once: hit rate and queueing delay.
    let computes = 0;
    setWorkspaceWatcherViewComputeForTest(async (viewInput, compute) => {
      computes += 1;
      return compute(viewInput);
    });
    invalidateWorkspaceWatcherViewCache();
    const clients = 8;
    const rounds = 10;
    const waits = [];
    let requests = 0;
    for (let round = 0; round < rounds; round += 1) {
      await Promise.all(Array.from({ length: clients }, async (_, client) => {
        const t0 = performance.now();
        await (client % 2 ? run.blocked() : run.view());
        waits.push(performance.now() - t0);
        requests += 1;
      }));
    }
    const hitRate = 1 - computes / requests;
    console.log(`\nConcurrent clients: ${clients} x ${rounds} rounds, ${requests} requests, ${computes} view recompute(s), hit rate ${(hitRate * 100).toFixed(1)}%, wall p95 ${quantile(waits, 0.95).toFixed(2)} ms (incl. waiting on the shared recompute)`);

    assert.ok(warmView.p95 < budgetMs(100), `warm /api/workspace-watcher p95 ${warmView.p95.toFixed(1)} ms`);
    assert.ok(warmBlocked.p95 < budgetMs(100), `warm /blocked p95 ${warmBlocked.p95.toFixed(1)} ms`);
    assert.ok(coldView.p95 < budgetMs(400), `cold /api/workspace-watcher p95 ${coldView.p95.toFixed(1)} ms`);
    assert.ok(coldBlocked.p95 < budgetMs(400), `cold /blocked p95 ${coldBlocked.p95.toFixed(1)} ms`);
    // The decision shares one tree index across its ready leaves; overridable for a loaded host.
    const decisionBudget = Number(process.env.CRETLI_DECISION_PERF_P95_MS) || 15;
    assert.ok(decisionRow.p95 < decisionBudget, `cold decision p95 ${decisionRow.p95.toFixed(1)} ms`);
    assert.ok(computes <= 2, `concurrent clients inside one TTL window share recomputes (got ${computes})`);
  } finally {
    setWorkspaceWatcherViewComputeForTest(null);
    invalidateWorkspaceWatcherViewCache();
    fs.rmSync(seeded.dataDir, { recursive: true, force: true });
    fs.rmSync(seeded.workspaceFolder, { recursive: true, force: true });
  }
});

/**
 * Workspace Watcher scheduler — the decision layer behind "which leaf next".
 *
 * Replaces the artificial parallel limit with scheduling:
 *   - priority classes (continuation work before fresh work before background),
 *   - fair share between todo trees (fewest running leaves, then least recently
 *     served), so one big tree cannot starve the others,
 *   - queueing: a start that cannot happen now is postponed with a named reason,
 *     never rejected or aborted,
 *   - `maxParallel` as an emergency safety valve only: it caps starts while the
 *     S1 stability signals (event-loop lag, route latency, load, low disk)
 *     report danger, and never touches work that already runs.
 *
 * Everything here is pure except the registered stability source, which the
 * server wires to the S1 load snapshot.
 */

import { buildTodoIndex, readTodoParentId } from './todo-tree.js';
import path from 'node:path';
import {
  collectTodoSubtreeScopePaths,
  findFirstLeafScopeCollision,
  leafScopePathsCollide,
  listTodoSiblings,
} from './todo-parallel-scope.js';

/** Priority classes, lower runs first. */
export const WORKSPACE_WATCHER_PRIORITY_CLASSES = Object.freeze({
  continuation: 0,
  normal: 1,
  background: 2,
});

/** S1 alarms that mean the process is in danger; others are advisory. */
export const WORKSPACE_WATCHER_DANGER_ALARMS = Object.freeze([
  'eventLoopP99',
  'routeP95',
  'lowDisk',
  'loadAvg',
  'lowMemory',
]);

/** Close reasons caused by the platform, never by the leaf itself. */
const INFRA_CLOSE_REASONS = new Set(['mcp_not_ready', 'mcp_tools_missing', 'restart_interrupted', 'server_restart']);

/** @type {((options?: { worktreeDir?: string }) => Record<string, any> | null) | null} */
let stabilitySource = null;

/**
 * Register the S1 load snapshot getter. With no source registered the valve
 * cannot tell healthy from unhealthy, so `maxParallel` keeps acting as a plain
 * cap (the conservative legacy behaviour).
 *
 * @param {((options?: { worktreeDir?: string }) => Record<string, any> | null) | null} source
 */
export function setWorkspaceWatcherStabilitySource(source) {
  stabilitySource = typeof source === 'function' ? source : null;
}

export function getWorkspaceWatcherHostResources(worktreeDir) {
  try {
    return stabilitySource?.({ worktreeDir })?.hostResources || null;
  } catch {
    return null;
  }
}

/**
 * @param {Record<string, any> | null | undefined} [load] explicit snapshot; defaults to the registered source
 * @returns {{ known: boolean, danger: boolean, alarms: string[] }}
 */
export function readWorkspaceWatcherStability(load) {
  let snapshot = load;
  if (snapshot === undefined) {
    if (!stabilitySource) return { known: false, danger: false, alarms: [] };
    try {
      snapshot = stabilitySource();
    } catch {
      snapshot = null;
    }
  }
  if (!snapshot || typeof snapshot !== 'object') return { known: false, danger: false, alarms: [] };
  const alarms = (Array.isArray(snapshot.alarms) ? snapshot.alarms : [])
    .map((a) => String(a))
    .filter((a) => WORKSPACE_WATCHER_DANGER_ALARMS.includes(a));
  return { known: true, danger: alarms.length > 0, alarms };
}

/**
 * Safety valve: is `count` running agents at/above `maxParallel` a reason to
 * postpone a start? Only while S1 reports danger (or cannot report at all).
 *
 * @param {{ count: number, maxParallel: number, load?: Record<string, any> | null }} input
 * @returns {{ reached: boolean, reason: string, alarms: string[] }}
 */
export function evaluateWorkspaceWatcherSafetyValve(input) {
  const count = Math.max(0, Number(input?.count) || 0);
  const maxParallel = Math.max(1, Number(input?.maxParallel) || 1);
  if (count < maxParallel) return { reached: false, reason: '', alarms: [] };
  const stability = readWorkspaceWatcherStability(input?.load);
  if (!stability.known) return { reached: true, reason: 'max_parallel', alarms: [] };
  if (!stability.danger) return { reached: false, reason: '', alarms: [] };
  return {
    reached: true,
    reason: `stability_valve:${stability.alarms.join(',')}`,
    alarms: stability.alarms,
  };
}

/** Resource gate used only for explicitly raised parallel limits. */
export function evaluateWorkspaceWatcherHostResources(input = {}) {
  if (Number(input.maxParallel) <= 5) return { allowed: true, reason: '' };
  let host = input.hostResources;
  if (!host && stabilitySource) {
    try {
      host = stabilitySource({ worktreeDir: input.worktreeDir })?.hostResources;
    } catch {
      host = null;
    }
  }
  if (!host || typeof host !== 'object') return { allowed: false, reason: 'host_memory_low' };
  const active = Math.max(0, Number(input.activeCount) || 0);
  const memory = Number(host.memory?.availableBytes);
  if (!Number.isFinite(memory) || memory < (3 + 1.5 * (active + 1)) * 1024 ** 3) {
    return { allowed: false, reason: 'host_memory_low' };
  }
  const ratio = Number(host.loadPerCpu?.[0]);
  if (!Number.isFinite(ratio) || ratio >= 0.8) return { allowed: false, reason: 'host_cpu_high' };
  const freeMb = Number(host.worktreeDisk?.freeMb);
  if (input.worktreeDir && host.worktreeDisk?.configuredPath !== path.resolve(input.worktreeDir)) {
    return { allowed: false, reason: 'host_disk_low' };
  }
  if (!Number.isFinite(freeMb) || freeMb < 20 * 1024) return { allowed: false, reason: 'host_disk_low' };
  return { allowed: true, reason: '' };
}

/**
 * Infrastructure failures must not feed the failure ceiling or backoff.
 *
 * @param {string} closeReason
 * @param {{ load?: Record<string, any> | null }} [options]
 * @returns {boolean}
 */
export function isWorkspaceWatcherInfraFailure(closeReason, options = {}) {
  const reason = String(closeReason || '').trim();
  if (!reason) return false;
  if (INFRA_CLOSE_REASONS.has(reason)) return true;
  if (reason === 'missing_report' || reason === 'cycle_incomplete') {
    const stability = readWorkspaceWatcherStability(options.load);
    return stability.alarms.includes('eventLoopP99') || stability.alarms.includes('routeP95');
  }
  return false;
}

/**
 * @param {Record<string, any>} row
 * @returns {number}
 */
export function workspaceWatcherPriorityClass(row) {
  const declared = String(row?.priority ?? '').trim().toLowerCase();
  if (declared === 'low' || declared === 'background') return WORKSPACE_WATCHER_PRIORITY_CLASSES.background;
  if (declared === 'high' || declared === 'urgent') return WORKSPACE_WATCHER_PRIORITY_CLASSES.continuation;
  // Work that already has material (a leaf checkpoint) or a failed review is
  // finishing in-flight work: it goes before opening something new.
  if (row?.leafMaterial || row?.review?.code?.state === 'failed') {
    return WORKSPACE_WATCHER_PRIORITY_CLASSES.continuation;
  }
  return WORKSPACE_WATCHER_PRIORITY_CLASSES.normal;
}

/**
 * Orders eligible leaves: priority class, assignment, fair share between trees
 * (fewest running leaves, then least recently served), then the legacy order.
 * Pure: the caller passes `lastServedByTree` and persists it after a start.
 *
 * @param {Record<string, any>[]} eligible already filtered, in legacy order
 * @param {{
 *   items?: Record<string, any>[],
 *   lastServedByTree?: Record<string, number>,
 *   runningByTree?: Record<string, number>,
 *   preferred?: (row: Record<string, any>) => boolean,
 * }} [context]
 * @returns {Record<string, any>[]}
 */
export function rankWorkspaceWatcherCandidates(eligible, context = {}) {
  const items = Array.isArray(context.items) ? context.items : [];
  const served = context.lastServedByTree && typeof context.lastServedByTree === 'object' ? context.lastServedByTree : {};
  const running = context.runningByTree && typeof context.runningByTree === 'object' ? context.runningByTree : {};
  const preferred = typeof context.preferred === 'function' ? context.preferred : null;
  const index = buildTodoIndex(items);
  const treeOf = (row) => workspaceWatcherTreeKey(items, row, index);
  return eligible
    .map((row, order) => ({ row, order, tree: treeOf(row) }))
    .sort((a, b) => {
      const cls = workspaceWatcherPriorityClass(a.row) - workspaceWatcherPriorityClass(b.row);
      if (cls) return cls;
      if (preferred) {
        const pref = Number(preferred(b.row)) - Number(preferred(a.row));
        if (pref) return pref;
      }
      if (a.tree !== b.tree) {
        const load = (Number(running[a.tree]) || 0) - (Number(running[b.tree]) || 0);
        if (load) return load;
        const recency = (Number(served[a.tree]) || 0) - (Number(served[b.tree]) || 0);
        if (recency) return recency;
      }
      return a.order - b.order;
    })
    .map((entry) => entry.row);
}

/**
 * @param {Record<string, any>[]} items
 * @param {Record<string, any>} row
 * @param {Map<string, Record<string, any>>} [index]
 * @returns {string}
 */
export function workspaceWatcherTreeKey(items, row, index = buildTodoIndex(items)) {
  const id = String(row?.id ?? '');
  if (!id) return '';
  let current = id;
  const seen = new Set([id]);
  let parent = readTodoParentId(index.get(current));
  while (parent && index.has(parent) && !seen.has(parent)) {
    seen.add(parent);
    current = parent;
    parent = readTodoParentId(index.get(current));
  }
  return current;
}

/**
 * Running leaves per tree, from `doing` rows.
 *
 * @param {Record<string, any>[]} items
 * @returns {Record<string, number>}
 */
export function countRunningLeavesByTree(items) {
  /** @type {Record<string, number>} */
  const out = {};
  const index = buildTodoIndex(items);
  const parents = new Set((Array.isArray(items) ? items : []).map((r) => readTodoParentId(r)).filter(Boolean));
  for (const row of Array.isArray(items) ? items : []) {
    // Only leaves run work; a `doing` parent is a status rollup of its children.
    if (row?.status !== 'doing' || parents.has(String(row.id))) continue;
    const key = workspaceWatcherTreeKey(items, row, index);
    if (key) out[key] = (out[key] || 0) + 1;
  }
  return out;
}

/**
 * Why a ready-status leaf in a parallel group is held back by its siblings.
 * `parallel_scope_unknown` names the sibling in `doing` whose scope (or this
 * leaf's own) is undeclared; `parallel_scope_collision` names a declared overlap, including the first
 * colliding pair of scope entries (`scopeEntry` of this leaf, `conflictScopeEntry`
 * of the sibling).
 *
 * @param {Record<string, any>[]} items
 * @param {Record<string, any>} item
 * @returns {{ code: 'parallel_scope_unknown' | 'parallel_scope_collision', conflictLeafId: string, scopeEntry?: string, conflictScopeEntry?: string } | null}
 */
export function explainParallelScopeBlock(items, item) {
  const parentId = readTodoParentId(item);
  if (!parentId) return null;
  const parent = buildTodoIndex(items).get(parentId);
  if (!parent || parent.runMode !== 'parallel') return null;
  const ownPaths = collectTodoSubtreeScopePaths(items, item);
  for (const row of listTodoSiblings(items, parentId)) {
    if (!row?.id || row.id === item.id || row.status !== 'doing') continue;
    const otherPaths = collectTodoSubtreeScopePaths(items, row);
    if (!leafScopePathsCollide(ownPaths, otherPaths)) continue;
    const unknown = ownPaths.length === 0 || otherPaths.length === 0;
    if (unknown) return { code: 'parallel_scope_unknown', conflictLeafId: String(row.id) };
    const pair = findFirstLeafScopeCollision(ownPaths, otherPaths);
    return {
      code: 'parallel_scope_collision',
      conflictLeafId: String(row.id),
      ...(pair ? { scopeEntry: pair.left, conflictScopeEntry: pair.right } : {}),
    };
  }
  return null;
}

/**
 * Per-candidate rejection list for "Why?": every ready leaf that was filtered
 * out with the filter that did it, plus parallel-group leaves held by sibling
 * scope (they never reach the ready list).
 *
 * @param {{
 *   items?: Record<string, any>[],
 *   readyLeaves?: Record<string, any>[],
 *   classify: (row: Record<string, any>) => string,
 *   annotate?: (row: Record<string, any>, filter: string) => Record<string, string> | null,
 * }} input
 * `annotate` adds extra fields (for example the tree owner) to a rejection entry.
 * @returns {Array<{ id: string, filter: string, conflictLeafId?: string, scopeEntry?: string, conflictScopeEntry?: string, ownerChatId?: string, ownerTodoId?: string, ownerReason?: string }>}
 */
export function explainWorkspaceWatcherRejections(input) {
  const items = Array.isArray(input.items) ? input.items : [];
  const out = [];
  const seen = new Set();
  for (const row of Array.isArray(input.readyLeaves) ? input.readyLeaves : []) {
    const filter = input.classify(row);
    if (!filter) continue;
    seen.add(String(row.id));
    out.push({ id: String(row.id), filter, ...(input.annotate?.(row, filter) || {}) });
  }
  const parents = new Set(items.map((r) => readTodoParentId(r)).filter(Boolean));
  for (const row of items) {
    if (!row?.id || row.status !== 'ready' || parents.has(String(row.id)) || seen.has(String(row.id))) continue;
    const block = explainParallelScopeBlock(items, row);
    if (!block) continue;
    const { code, ...details } = block;
    out.push({ id: String(row.id), filter: code, ...details });
  }
  return out;
}

/**
 * Headline reason for an idle decision: the filter that rejected the most
 * candidates wins, so one backed-off leaf cannot label a pool that something
 * else blocks.
 *
 * @param {Array<{ filter: string }>} rejections
 * @returns {string}
 */
export function pickDominantRejection(rejections) {
  if (!rejections.length) return '';
  const counts = new Map();
  for (const r of rejections) counts.set(r.filter, (counts.get(r.filter) || 0) + 1);
  let best = '';
  let bestCount = 0;
  for (const [filter, count] of counts) {
    if (count > bestCount) {
      best = filter;
      bestCount = count;
    }
  }
  return best;
}

/**
 * Default window over which the first heartbeat ticks of the Watchers are
 * spread after the process starts (env `CRETLI_WATCHER_TICK_SPREAD_MS`).
 */
export const WORKSPACE_WATCHER_TICK_SPREAD_MS = Math.max(
  0,
  Number(process.env.CRETLI_WATCHER_TICK_SPREAD_MS ?? 20_000) || 0,
);

/**
 * Stable per-workspace offset inside `[0, spreadMs)`: FNV-1a over the folder
 * string. The same folder always lands on the same offset (no randomness), so
 * the spread is reproducible across restarts and in tests.
 *
 * @param {unknown} workspaceFolder
 * @param {number} spreadMs
 * @returns {number}
 */
export function workspaceWatcherTickOffsetMs(workspaceFolder, spreadMs) {
  const span = Math.floor(Number(spreadMs) || 0);
  if (span <= 0) return 0;
  const text = String(workspaceFolder ?? '');
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % span;
}

/**
 * Whether a workspace's heartbeat tick may run yet. After a (re)start every
 * Watcher waits for its own stable offset once, so N Watchers never take their
 * first snapshot at the same moment; from then on it ticks on every pass, so
 * the steady-state cadence (lease renewal, unknown-liveness observation count)
 * is unchanged.
 *
 * @param {{ workspaceFolder: unknown, now: number, startedAt: number, spreadMs: number }} input
 * @returns {boolean}
 */
export function isWorkspaceWatcherTickDue(input) {
  const startedAt = Number(input?.startedAt);
  const now = Number(input?.now);
  if (!Number.isFinite(startedAt) || !Number.isFinite(now)) return true;
  return now >= startedAt + workspaceWatcherTickOffsetMs(input.workspaceFolder, input.spreadMs);
}

/**
 * Advice for todo_create: a leaf in a parallel group needs a `## Leaf scope`.
 *
 * @param {unknown} body
 * @returns {boolean}
 */
export function bodyDeclaresLeafScope(body) {
  return /^##\s+leaf\s+scope\s*$/im.test(String(body || ''));
}

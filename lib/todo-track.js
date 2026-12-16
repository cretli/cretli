/**
 * Pure todo work-mode policy shared by server and browser.
 *
 * A todo's rigor has two independent axes plus a planner flag:
 * - `planning`: none (the body / subtask list IS the plan) < draft (plan is
 *   written at once, no human approval) < approve (human approves the plan);
 * - `checking`: none (executor verify only) < single (one code review per
 *   leaf) < pair (two independent reviews plus a final root review);
 * - `planner`: self (the orchestrator writes the plan) < delegate (a planner
 *   chat writes it), only meaningful with `planning: approve`.
 * The legacy `track` (quick/standard/sensitive) maps onto these axes and stays
 * accepted everywhere.
 */
import { isFeedbackDerivedTodo } from './feedback-marker.js';

export const TODO_TRACKS = Object.freeze(['quick', 'standard', 'sensitive']);
export const TODO_PLANNING = Object.freeze(['none', 'draft', 'approve']);
export const TODO_CHECKING = Object.freeze(['none', 'single', 'pair']);
export const TODO_PLANNERS = Object.freeze(['self', 'delegate']);

/** Presets are shortcuts for axis combinations (one table for server and browser). */
export const TODO_PRESETS = Object.freeze({
  list: Object.freeze({ planning: 'none', checking: 'none', planner: 'delegate' }),
  list_review: Object.freeze({ planning: 'none', checking: 'single', planner: 'delegate' }),
  plan_only: Object.freeze({ planning: 'draft', checking: 'none', planner: 'delegate' }),
  quick: Object.freeze({ planning: 'approve', checking: 'single', planner: 'self' }),
  standard: Object.freeze({ planning: 'approve', checking: 'single', planner: 'delegate' }),
  sensitive: Object.freeze({ planning: 'approve', checking: 'pair', planner: 'delegate' }),
});
export const TODO_PRESET_IDS = Object.freeze(Object.keys(TODO_PRESETS));

export function validateTodoTrack(value) {
  return TODO_TRACKS.includes(value) ? '' : 'track must be quick, standard or sensitive';
}
export function validateTodoPlanning(value) {
  return TODO_PLANNING.includes(value) ? '' : 'planning must be none, draft or approve';
}
export function validateTodoChecking(value) {
  return TODO_CHECKING.includes(value) ? '' : 'checking must be none, single or pair';
}
export function validateTodoPlanner(value) {
  return TODO_PLANNERS.includes(value) ? '' : 'planner must be self or delegate';
}
export function validateTodoPreset(value) {
  return TODO_PRESET_IDS.includes(value) ? '' : `preset must be one of ${TODO_PRESET_IDS.join(', ')}`;
}

/** Expand a preset id into its axes (`null` for an unknown preset). */
export function expandTodoPreset(id) {
  return Object.prototype.hasOwnProperty.call(TODO_PRESETS, id) ? { ...TODO_PRESETS[id] } : null;
}

/** Axis ranks one node contributes; an explicit axis wins over its legacy track. */
function nodeRanks(node) {
  const preset = TODO_TRACKS.includes(node?.track) ? TODO_PRESETS[node.track] : null;
  const rank = (list, own, fromTrack) => {
    const explicit = list.indexOf(own);
    if (explicit >= 0) return explicit;
    return fromTrack ? list.indexOf(fromTrack) : -1;
  };
  return {
    planning: rank(TODO_PLANNING, node?.planning, preset?.planning),
    checking: rank(TODO_CHECKING, node?.checking, preset?.checking),
    planner: rank(TODO_PLANNERS, node?.planner, preset?.planner),
  };
}

const ROOT_DEFAULT_RANK = Object.freeze({ planning: 2, checking: 1, planner: 1 });

function resolveIndexedMode(index, todo) {
  if (isFeedbackDerivedTodo(index, todo)) return { ...TODO_PRESETS.sensitive, preset: 'sensitive' };
  const rank = { planning: -1, checking: -1, planner: -1 };
  const seen = new Set();
  let node = todo;
  while (node && !seen.has(node.id)) {
    seen.add(node.id);
    const own = nodeRanks(node);
    const parent = index.get(node.parentId);
    // A chain root with an unset axis counts as the standard preset (the legacy default).
    for (const key of Object.keys(rank)) rank[key] = Math.max(rank[key], own[key], !parent && own[key] < 0 ? ROOT_DEFAULT_RANK[key] : -1);
    node = parent;
  }
  const mode = {
    planning: TODO_PLANNING[rank.planning < 0 ? ROOT_DEFAULT_RANK.planning : rank.planning],
    checking: TODO_CHECKING[rank.checking < 0 ? ROOT_DEFAULT_RANK.checking : rank.checking],
    planner: TODO_PLANNERS[rank.planner < 0 ? ROOT_DEFAULT_RANK.planner : rank.planner],
  };
  if (mode.planning !== 'approve') mode.planner = 'delegate';
  return { ...mode, preset: presetOfMode(mode) };
}

/** Preset id matching the axes, or `custom`. */
export function presetOfMode(mode) {
  for (const id of TODO_PRESET_IDS) {
    const p = TODO_PRESETS[id];
    if (p.planning === mode.planning && p.checking === mode.checking && (mode.planning !== 'approve' || p.planner === mode.planner)) return id;
  }
  return 'custom';
}

/**
 * id -> row index per items array. Callers that evaluate many todos of one list
 * reuse this map instead of rebuilding O(n) maps per todo. Rebuilt if the array
 * length changed or the looked-up todo object does not match the indexed row.
 *
 * @type {WeakMap<object, { length: number, byId: Map<any, any> }>}
 */
const todoIndexByItems = new WeakMap();

function todoIndexFor(items, todo) {
  if (items instanceof Map) return items;
  const list = Array.isArray(items) ? items : [];
  const cached = todoIndexByItems.get(list);
  const fresh = cached && cached.length === list.length
    && (!todo?.id || !cached.byId.has(todo.id) || cached.byId.get(todo.id) === todo);
  if (fresh) return cached.byId;
  const byId = new Map(list.map((row) => [row.id, row]));
  todoIndexByItems.set(list, { length: list.length, byId });
  return byId;
}

/** Same as `resolveTodoMode` for an id -> row Map the caller already built. */
export function resolveTodoModeIndexed(index, todo) {
  return resolveIndexedMode(index, todo);
}

/** Effective `{ planning, checking, planner, preset }`: the strictest value per axis along the ancestor chain. */
export function resolveTodoMode(items, todo) {
  return resolveIndexedMode(todoIndexFor(items, todo), todo);
}

/** Legacy track for old consumers: pair is sensitive, a self-planned approval is quick. */
function trackOfMode(mode) {
  if (mode.checking === 'pair') return 'sensitive';
  if (mode.planning === 'approve' && mode.planner === 'self') return 'quick';
  return 'standard';
}

/** Compatibility wrapper over `resolveTodoMode`. */
export function resolveTodoTrack(items, todo) {
  return trackOfMode(resolveTodoMode(items, todo));
}

function modeRankSum(mode) {
  return [TODO_PLANNING.indexOf(mode.planning), TODO_CHECKING.indexOf(mode.checking), TODO_PLANNERS.indexOf(mode.planner)];
}

/** Check every affected descendant so moving a container cannot weaken its leaves (each axis separately). */
export function assertNoTodoTrackDowngrade(before, after) {
  const previous = new Map(before.map((row) => [row.id, row]));
  const next = new Map(after.map((row) => [row.id, row]));
  for (const row of after) {
    const old = previous.get(row.id);
    if (!old) continue;
    const now = modeRankSum(resolveIndexedMode(next, row));
    const was = modeRankSum(resolveIndexedMode(previous, old));
    // The planner flag only matters while planning is `approve`.
    const planningMatters = TODO_PLANNING[now[0]] === 'approve';
    if (now[0] < was[0] || now[1] < was[1] || (planningMatters && now[2] < was[2])) {
      throw Object.assign(new Error('Only a human may lower the effective todo track'), { code: 'track_downgrade_human_only' });
    }
  }
}

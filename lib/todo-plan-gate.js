/**
 * Browser-safe plan-gate semantics shared by the Watcher guardrail, the MCP
 * read models and the todo UI, so every surface agrees on when a ready todo
 * still waits for a human to approve a plan.
 */
import { isFeedbackDerivedTodo } from './feedback-marker.js';
import { resolveTodoMode, resolveTodoModeIndexed } from './todo-track.js';

/** Body length (chars) from which a leaf without `## Leaf scope` reads as an initiative. */
export const WATCHER_INITIATIVE_BODY_MIN_CHARS = 1200;

const LEAF_SCOPE_HEADING_RE = /^##\s+leaf\s+scope\s*$/im;

function hasLeafScopeSection(text) {
  return String(text || '').split(/\r?\n/).some((line) => LEAF_SCOPE_HEADING_RE.test(line.trim()));
}

/**
 * True when the leaf looks like an initiative rather than a scoped task: no
 * `## Leaf scope` section and a large description.
 *
 * @param {Record<string, any> | null | undefined} todo
 * @returns {boolean}
 */
export function isWatcherInitiativeLeaf(todo) {
  const body = String(todo?.body ?? '');
  return body.trim().length >= WATCHER_INITIATIVE_BODY_MIN_CHARS && !hasLeafScopeSection(body);
}

/**
 * One-pass index of a todo list for callers that ask the plan gate (and the
 * phase / pool helpers) about many todos of the same list, e.g. one Watcher
 * decision. Without it every per-todo call rebuilds an id map over the whole
 * list, which makes a decision O(ready leaves x items).
 *
 * The index is a read-only view bound to `items`: it must be dropped when the
 * list (or any row in it) changes. Each lookup keeps the semantics of the
 * function it replaces:
 *   - `byId`: untrimmed `String(id)` key, the LAST row with a duplicate id wins
 *     (`planChain` / `todoPhaseChain`);
 *   - `poolById`: trimmed id, empty ids skipped, the FIRST row wins
 *     (`workspaceWatcherPoolTodoIndex`);
 *   - `parentIds`: trimmed non-empty parent ids (`resolveWatcherGatePlan`);
 *   - `rawParentIds`: untrimmed parent ids (`isTodoWaitingForPlan`);
 *   - `chain(todo)`: `planChain(items, todo)`, memoized per todo object. The
 *     returned array is shared, so callers must not mutate it.
 *
 * @param {Record<string, any>[]} items
 * @returns {TodoTreeIndex}
 */
export function buildTodoTreeIndex(items) {
  const list = Array.isArray(items) ? items : [];
  /** @type {Map<string, Record<string, any>>} */
  const byId = new Map();
  /** @type {Map<string, Record<string, any>>} */
  const poolById = new Map();
  /** @type {Set<string>} */
  const parentIds = new Set();
  /** @type {Set<string>} */
  const rawParentIds = new Set();
  for (const row of list) {
    byId.set(String(row?.id || ''), row);
    const poolId = String(row?.id ?? '').trim();
    if (poolId && !poolById.has(poolId)) poolById.set(poolId, row);
    const rawParent = String(row?.parentId || '');
    rawParentIds.add(rawParent);
    const parent = rawParent.trim();
    if (parent) parentIds.add(parent);
  }
  /** @type {Map<object, Record<string, any>[]>} */
  const chains = new Map();
  const chain = (todo) => {
    if (!todo || typeof todo !== 'object') return walkPlanChain(byId, todo);
    let cached = chains.get(todo);
    if (!cached) {
      cached = walkPlanChain(byId, todo);
      chains.set(todo, cached);
    }
    return cached;
  };
  return { items: list, byId, poolById, parentIds, rawParentIds, chain };
}

/**
 * @typedef {{
 *   items: Record<string, any>[],
 *   byId: Map<string, Record<string, any>>,
 *   poolById: Map<string, Record<string, any>>,
 *   parentIds: Set<string>,
 *   rawParentIds: Set<string>,
 *   chain: (todo: Record<string, any> | null | undefined) => Record<string, any>[],
 * }} TodoTreeIndex
 */

/**
 * The index when it was built for exactly this list, else null (the caller
 * then falls back to the unindexed path, so a stale index is never used).
 *
 * @param {unknown} index
 * @param {unknown} items
 * @returns {TodoTreeIndex | null}
 */
export function todoTreeIndexFor(index, items) {
  const idx = /** @type {any} */ (index);
  return idx && typeof idx === 'object' && typeof idx.chain === 'function' && idx.items === items
    ? /** @type {TodoTreeIndex} */ (idx)
    : null;
}

/**
 * @param {Map<string, Record<string, any>>} byId
 * @param {Record<string, any> | null | undefined} pickedTodo
 * @returns {Record<string, any>[]}
 */
function walkPlanChain(byId, pickedTodo) {
  const chain = [];
  const seen = new Set();
  let current = pickedTodo || null;
  while (current && !seen.has(String(current.id || ''))) {
    seen.add(String(current.id || ''));
    chain.push(current);
    const parentId = String(current.parentId || '').trim();
    current = parentId ? byId.get(parentId) || null : null;
  }
  return chain;
}

/**
 * The todo followed by its ancestors, nearest first.
 *
 * @param {Record<string, any>[]} items
 * @param {Record<string, any> | null | undefined} pickedTodo
 * @param {TodoTreeIndex} [index] optional `buildTodoTreeIndex(items)`; same result, no rebuild
 * @returns {Record<string, any>[]}
 */
export function planChain(items, pickedTodo, index) {
  const idx = todoTreeIndexFor(index, items);
  if (idx) return idx.chain(pickedTodo);
  const byId = new Map((Array.isArray(items) ? items : []).map((row) => [String(row?.id || ''), row]));
  return walkPlanChain(byId, pickedTodo);
}

/**
 * Plan text and approval the gate reads for a todo: the nearest saved plan and
 * approval on its chain, else an accepted container body.
 *
 * @param {Record<string, any>[]} items
 * @param {Record<string, any> | null | undefined} pickedTodo
 * @param {TodoTreeIndex} [index] optional `buildTodoTreeIndex(items)`
 * @returns {{ markdown: string, approvedAt: string }}
 */
export function resolveWatcherGatePlan(items, pickedTodo, index) {
  const list = Array.isArray(items) ? items : [];
  const idx = todoTreeIndexFor(index, items);
  const chain = planChain(list, pickedTodo, idx || undefined);
  let markdown = '';
  let approvedAt = '';
  for (const node of chain) {
    if (!markdown) markdown = String(node?.plan?.markdown ?? '').trim();
    if (!approvedAt) approvedAt = String(node?.plan?.approvedAt ?? '').trim();
    if (markdown && approvedAt) break;
  }
  if (markdown) return { markdown, approvedAt };
  const parentIds = idx
    ? idx.parentIds
    : new Set(list.map((row) => String(row?.parentId || '').trim()).filter(Boolean));
  for (const node of chain) {
    if (!parentIds.has(String(node?.id || ''))) continue;
    const body = String(node?.body ?? '').trim();
    if (!body) continue;
    const status = String(node.status || '');
    const accepted = status === 'ready' || status === 'doing' || status === 'done';
    return { markdown: body, approvedAt: accepted ? String(node.updatedAt || '').trim() || status : '' };
  }
  return { markdown: '', approvedAt: '' };
}

/**
 * Plan-gate approval for one todo under a watcher policy. `gated: false` means
 * the policy does not require approval for it (`requirePlanApproval: false`,
 * except feedback-derived todos, which always do).
 *
 * @param {Record<string, any>[]} items
 * @param {Record<string, any> | null | undefined} todo
 * @param {Record<string, any> | null | undefined} policy
 * @param {TodoTreeIndex} [index] optional `buildTodoTreeIndex(items)`
 * @returns {{ gated: boolean, approvedAt: string, markdown: string }}
 */
export function resolveTodoPlanGateApproval(items, todo, policy, index) {
  if (!todo) return { gated: false, approvedAt: '', markdown: '' };
  const idx = todoTreeIndexFor(index, items) || undefined;
  const lookup = idx ? idx.byId : items;
  const feedbackDerived = isFeedbackDerivedTodo(lookup, todo);
  if (policy?.requirePlanApproval === false && !feedbackDerived) return { gated: false, approvedAt: '', markdown: '' };
  // planning none/draft: the body or subtask list is the plan, no human approval.
  const mode = idx ? resolveTodoModeIndexed(idx.byId, todo) : resolveTodoMode(items, todo);
  if (!feedbackDerived && mode.planning !== 'approve') return { gated: false, approvedAt: '', markdown: '' };
  const plan = resolveWatcherGatePlan(items, todo, idx);
  const chain = planChain(items, todo, idx);
  const hasMarkdownInChain = chain.some((node) => String(node?.plan?.markdown ?? '').trim());
  const hasApprovalInChain = chain.some((node) => String(node?.plan?.approvedAt ?? '').trim());
  // A container body only counts as implicit approval for ordinary leaves; an
  // initiative-shaped leaf with no saved plan still gets a plan draft first.
  const approvedAt = !feedbackDerived && plan.approvedAt
    && !(!hasMarkdownInChain && isWatcherInitiativeLeaf(todo) && !hasApprovalInChain)
    ? plan.approvedAt
    : (feedbackDerived ? String(todo.plan?.approvedAt || '').trim() : '');
  return { gated: true, approvedAt, markdown: plan.markdown };
}

/**
 * True for a stored-`ready` leaf the Watcher would hold behind its plan gate.
 * Without a policy nothing can be claimed, so the answer is false.
 *
 * @param {Record<string, any>[]} items
 * @param {Record<string, any> | null | undefined} todo
 * @param {Record<string, any> | null | undefined} policy
 * @param {TodoTreeIndex} [index] optional `buildTodoTreeIndex(items)`
 * @returns {boolean}
 */
export function isTodoWaitingForPlan(items, todo, policy, index) {
  if (!policy || typeof policy !== 'object' || todo?.status !== 'ready') return false;
  const id = String(todo.id || '');
  const idx = todoTreeIndexFor(index, items) || undefined;
  if (id && (idx
    ? idx.rawParentIds.has(id)
    : (Array.isArray(items) ? items : []).some((row) => String(row?.parentId || '') === id))) return false;
  const gate = resolveTodoPlanGateApproval(items, todo, policy, idx);
  return gate.gated && !gate.approvedAt;
}

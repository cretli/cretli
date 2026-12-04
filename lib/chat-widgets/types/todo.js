/**
 * Server side of the `todo` chat widget: the plain-text fallback that `widget_show` returns to the
 * agent (and that text-only clients see instead of the live card). The widget itself never stores
 * todo data; this text is computed from the current todo list at call time.
 */

/** @param {unknown} value */
function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** @param {Record<string, any>} row */
function parentIdOf(row) {
  return text(row?.parentId) || text(row?.parent_id);
}

/**
 * Whether an ancestor carries a human-approved plan (that approval unblocks the whole subtree).
 *
 * @param {Record<string, any>[]} items whole workspace list
 * @param {Record<string, any>} item
 * @returns {boolean}
 */
export function hasApprovedTodoAncestor(items, item) {
  const byId = new Map(items.map((row) => [text(row?.id), row]));
  const seen = new Set([text(item?.id)]);
  let parentId = parentIdOf(item);
  while (parentId && !seen.has(parentId)) {
    seen.add(parentId);
    const parent = byId.get(parentId);
    if (!parent) return false;
    if (text(parent?.plan?.approvedAt)) return true;
    parentId = parentIdOf(parent);
  }
  return false;
}

/**
 * Plan state of one todo. The todo's own plan wins: an own approved plan is `approved`, an own
 * unapproved plan is `draft` even under an approved ancestor (it still awaits its own approval,
 * like the Todo panel banner says). Without an own plan, an approved ancestor makes it `approved`
 * (inherited); otherwise `none`.
 *
 * @param {Record<string, any>[]} items whole workspace list
 * @param {Record<string, any>} item
 * @returns {'none' | 'draft' | 'approved'}
 */
export function resolveTodoPlanState(items, item) {
  if (text(item?.plan?.approvedAt)) return 'approved';
  if (text(item?.plan?.markdown)) return 'draft';
  return hasApprovedTodoAncestor(items, item) ? 'approved' : 'none';
}

/**
 * Direct children progress `done/total`.
 *
 * @param {Record<string, any>[]} items
 * @param {string} id
 */
export function countTodoChildren(items, id) {
  const children = items.filter((row) => parentIdOf(row) === id);
  return { done: children.filter((row) => row?.status === 'done').length, total: children.length };
}

/**
 * Find a todo by full id or by a unique id prefix (>= 8 chars), like the Todo tools do.
 *
 * @param {Record<string, any>[]} items
 * @param {string} ref
 */
export function findTodoForWidget(items, ref) {
  const id = text(ref);
  if (!id) return null;
  const exact = items.find((row) => text(row?.id) === id);
  if (exact) return exact;
  if (id.length < 8) return null;
  const matches = items.filter((row) => text(row?.id).startsWith(id));
  return matches.length === 1 ? matches[0] : null;
}

/**
 * One fallback line: "<title> — <status>, plan: <none|draft|approved>, <done>/<total>".
 * A missing or deleted todo is an explicit not-found line, never an error.
 *
 * @param {Record<string, any>[]} items
 * @param {string} ref
 * @returns {string}
 */
export function describeTodoWidgetLine(items, ref) {
  const item = findTodoForWidget(items, ref);
  if (!item) return `Todo ${text(ref) || '(empty id)'} — not found (deleted or not in this workspace)`;
  const progress = countTodoChildren(items, text(item.id));
  return `${text(item.title) || '(untitled)'} — ${text(item.status) || 'idea'}, plan: ${resolveTodoPlanState(items, item)}, ${progress.done}/${progress.total}`;
}

/**
 * Fallback text for a whole todo widget (one line per referenced todo).
 *
 * @param {Record<string, any>[] | null | undefined} items
 * @param {{ todo_ids?: unknown, mode?: unknown } | null | undefined} props
 * @returns {string}
 */
export function describeTodoWidgetFallback(items, props) {
  const list = Array.isArray(items) ? items : [];
  const ids = Array.isArray(props?.todo_ids) ? props.todo_ids.map((id) => text(id)) : [];
  return ids.map((id) => describeTodoWidgetLine(list, id)).join('\n');
}

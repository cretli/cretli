/**
 * Flat todo list decorations (sidebar "variant A"): subtree progress of a
 * parent row and day separators between root rows of a date-sorted list.
 * Separators are a `data-day-label` attribute on the first root row of a day,
 * drawn by CSS, so the index-based row placement of the list stays intact.
 */
import { passMemo } from './todoPassCache.js';
import { getCurrentLang, t } from '../../i18n/index.js';
import { formatDateSeparatorLabel, localDayKey } from '../sidebar/sidebarDateSeparators.js';
import { resolveTodoLastActivityAt } from './todoTreeView.js';

/** Sort modes whose root order follows a date. */
const DATED_SORTS = new Set(['created', 'activity']);

/** Grouping of the last item array; dropped at every list paint (rows can be replaced in place). */
/** @type {{ items: any[] | null, groups: Map<string, any[]> | null }} */
const groupsCache = { items: null, groups: null };

/** Forget the cached grouping; called when a list paint starts. */
export function resetTodoDecorCache() {
  groupsCache.items = null;
  groupsCache.groups = null;
}

/** @param {unknown} value */
function parseMs(value) {
  const ms = Date.parse(String(value || ''));
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * @param {any[]} items
 * @returns {Map<string, any[]>} parent id → direct children
 */
function childrenByParent(items) {
  // Rows call this once per parent while painting; the item array is replaced on
  // every list response, so its identity keys the grouping.
  if (Array.isArray(items) && groupsCache.items === items && groupsCache.groups) return groupsCache.groups;
  const map = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    const parent = String(item?.parentId || '');
    if (!parent) continue;
    if (!map.has(parent)) map.set(parent, []);
    map.get(parent).push(item);
  }
  if (Array.isArray(items)) {
    groupsCache.items = items;
    groupsCache.groups = map;
  }
  return map;
}

/**
 * Done and total leaves under a todo; null for a leaf.
 *
 * @param {any[]} items
 * @param {string} id
 * @param {Map<string, any[]>} [groups]
 * @returns {{ done: number, total: number } | null}
 */
export function todoSubtreeProgress(items, id, groups = passMemo(items, 'progressGroups', () => childrenByParent(items))) {
  if (!(groups.get(String(id)) || []).length) return null;
  let done = 0;
  let total = 0;
  const seen = new Set();
  const stack = [...(groups.get(String(id)) || [])];
  while (stack.length) {
    const node = stack.pop();
    const nodeId = String(node?.id || '');
    if (!nodeId || seen.has(nodeId)) continue;
    seen.add(nodeId);
    const kids = groups.get(nodeId) || [];
    if (kids.length) {
      stack.push(...kids);
      continue;
    }
    total += 1;
    if (String(node?.status || '') === 'done') done += 1;
  }
  return total ? { done, total } : null;
}

/**
 * Root sort timestamp the separator follows: creation, or the newest activity
 * anywhere in the subtree (the "activity" sort order).
 *
 * @param {any} root
 * @param {string} mode
 * @param {Map<string, any[]>} groups
 */
function rootTimeMs(root, mode, groups) {
  if (mode === 'created') return parseMs(root?.createdAt);
  let latest = 0;
  const seen = new Set();
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    const id = String(node?.id || '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    latest = Math.max(latest, parseMs(resolveTodoLastActivityAt(node)));
    stack.push(...(groups.get(id) || []));
  }
  return latest;
}

/**
 * Label of each root row that starts a new day, keyed by todo id.
 *
 * @param {Array<{ item: any, level: number }>} rows rendered rows in order
 * @param {any[]} items every loaded todo (for subtree activity)
 * @param {string} mode todo sort mode
 * @param {number} [now]
 * @returns {Map<string, string>}
 */
export function planTodoDaySeparators(rows, items, mode, now = Date.now()) {
  /** @type {Map<string, string>} */
  const labels = new Map();
  if (!DATED_SORTS.has(mode) || !Array.isArray(rows)) return labels;
  const groups = childrenByParent(items);
  const lang = getCurrentLang();
  let previous = null;
  for (const row of rows) {
    if (!row?.item?.id || Number(row.level) > 0) continue;
    const bucket = localDayKey(rootTimeMs(row.item, mode, groups));
    if (bucket === previous) continue;
    previous = bucket;
    labels.set(String(row.item.id), formatDateSeparatorLabel(bucket, { now, lang, t }));
  }
  return labels;
}

/**
 * Set or clear `data-day-label` on the painted root rows.
 *
 * @param {Element} wrapEl
 * @param {Array<{ item: any, level: number }>} rows
 * @param {any[]} items
 * @param {string} mode
 */
export function paintTodoDaySeparators(wrapEl, rows, items, mode) {
  const labels = planTodoDaySeparators(rows, items, mode);
  for (const el of /** @type {NodeListOf<HTMLElement>} */ (wrapEl.querySelectorAll('.todo-row'))) {
    const label = labels.get(String(el.dataset.id || ''));
    if (label) {
      if (el.dataset.dayLabel !== label) el.dataset.dayLabel = label;
    } else if (el.dataset.dayLabel !== undefined) {
      delete el.dataset.dayLabel;
    }
  }
}

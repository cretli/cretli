/**
 * Server-side pagination for the cross-workspace todo list (`GET /api/todos?scope=all&limit=...`).
 *
 * Slices by root subtrees (never splitting a parent from its descendants) after
 * applying the same workspace, search, status, integration, review, tab and sort
 * rules as the Todo sidebar, so mobile/LAN clients only transfer and parse the
 * visible window (~20 KB instead of several MB).
 */
import { FEEDBACK_ROOT_MARKER, isFeedbackReport } from './feedback-marker.js';
import { todoIntegrationSummaryMatchesFilter } from './todo-integration-state.js';
import { readTodoParentId } from './todo-tree.js';

const VALID_STATUSES = new Set(['idea', 'ready', 'doing', 'done', 'deferred']);
const VALID_SORTS = new Set(['manual', 'created', 'activity', 'active']);
const ACTIVE_STATUS_RANK = { doing: 2, ready: 3, idea: 4, done: 5, deferred: 6 };

/** @param {unknown} folder */
function normalizeWorkspaceKey(folder) {
  const value = String(folder || '').trim().replace(/\\/g, '/');
  return value.replace(/\/+$/, '') || (value ? '/' : '');
}

/** @param {unknown} status */
function normalizeStatus(status) {
  const raw = String(status || 'idea').trim().toLowerCase();
  return VALID_STATUSES.has(raw) ? raw : 'idea';
}

/** @param {unknown} iso */
function timestampMs(iso) {
  const at = Date.parse(String(iso || ''));
  return Number.isFinite(at) ? at : 0;
}

/** @param {Record<string, any>} item */
function lastActivityAt(item) {
  if (item?.listSlim === true && !Array.isArray(item.chats)) {
    return String(item.chatLastAt || '').trim() || String(item.updatedAt || '').trim();
  }
  const chats = Array.isArray(item?.chats) ? item.chats : [];
  let latest = '';
  for (const chat of chats) {
    if (chat?.deleted) continue;
    const at = String(chat?.lastAt || '').trim();
    if (at && at > latest) latest = at;
  }
  return latest || String(item?.updatedAt || '').trim();
}

/** @param {Record<string, any>} item */
function isFeedbackRootTodo(item) {
  return !readTodoParentId(item)
    && String(item?.body ?? '').trimStart().startsWith(FEEDBACK_ROOT_MARKER);
}

/** @param {Array<Record<string, any>>} items */
function computeTabCounts(items) {
  const byId = new Map(items.map((row) => [String(row?.id ?? ''), row]));
  const isDeferred = (row) => String(row?.status || '').trim().toLowerCase() === 'deferred';
  let deferred = 0;
  let feedback = 0;
  for (const row of items) {
    if (isDeferred(row)) {
      const parentId = readTodoParentId(row);
      if (!(parentId && isDeferred(byId.get(parentId)))) deferred += 1;
    }
    const status = String(row?.status || '').trim().toLowerCase();
    if (isFeedbackReport(row) && status !== 'done' && status !== 'deferred') feedback += 1;
  }
  return { deferred, feedback };
}

/**
 * @param {unknown} raw
 * @returns {string[]}
 */
function parseCsvList(raw) {
  if (Array.isArray(raw)) {
    return raw.flatMap((v) => String(v || '').split(',')).map((s) => s.trim()).filter(Boolean);
  }
  if (typeof raw !== 'string') return [];
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

/**
 * @param {Array<Record<string, any>>} items
 * @param {Set<string>} statusFilter
 */
function filterByRootStatus(items, statusFilter) {
  if (!statusFilter.size || statusFilter.size >= VALID_STATUSES.size) return items;
  const byId = new Map();
  const children = new Map();
  for (const item of items) {
    const id = String(item?.id || '');
    if (!id) continue;
    byId.set(id, item);
  }
  for (const item of items) {
    const id = String(item?.id || '');
    if (!id) continue;
    const parentId = readTodoParentId(item);
    if (parentId && byId.has(parentId)) {
      const list = children.get(parentId);
      if (list) list.push(id);
      else children.set(parentId, [id]);
    }
  }
  const pending = [];
  for (const [id, root] of byId) {
    const parentId = readTodoParentId(root);
    if (parentId && byId.has(parentId)) continue;
    if (statusFilter.has(normalizeStatus(root.status))) pending.push(id);
  }
  const visible = new Set();
  while (pending.length) {
    const id = pending.pop();
    if (visible.has(id)) continue;
    visible.add(id);
    for (const childId of children.get(id) || []) pending.push(childId);
  }
  return items.filter((item) => item?.id && visible.has(String(item.id)));
}

/**
 * @param {Array<Record<string, any>>} items
 * @param {Set<string>} integrationFilter
 */
function filterByIntegration(items, integrationFilter) {
  if (!integrationFilter.size) return items;
  const filters = [...integrationFilter];
  const byId = new Map(items.map((item) => [String(item.id), item]));
  const included = new Set();
  for (const item of items) {
    const summary = item?.integrationSummary && typeof item.integrationSummary === 'object'
      ? item.integrationSummary
      : {};
    if (!filters.some((f) => todoIntegrationSummaryMatchesFilter(summary, f))) continue;
    let current = item;
    const seen = new Set();
    while (current && !seen.has(String(current.id))) {
      const id = String(current.id);
      included.add(id);
      seen.add(id);
      current = byId.get(readTodoParentId(current));
    }
  }
  return items.filter((item) => included.has(String(item.id)));
}

/**
 * @param {Array<Record<string, any>>} items
 * @param {string} reviewFilter
 */
function filterByReview(items, reviewFilter) {
  if (reviewFilter !== 'none' && reviewFilter !== 'stale') return items;
  const byId = new Map(items.map((item) => [String(item.id), item]));
  const hasChild = new Set();
  for (const item of items) {
    const parentId = readTodoParentId(item);
    if (parentId && byId.has(parentId)) hasChild.add(parentId);
  }
  const included = new Set();
  for (const item of items) {
    const id = String(item.id);
    if (hasChild.has(id)) continue;
    const codeState = String(item?.review?.code?.state || 'none').trim().toLowerCase();
    const matches = reviewFilter === 'none'
      ? (codeState === 'none' || !codeState)
      : codeState === 'stale';
    if (!matches) continue;
    let current = item;
    const seen = new Set();
    while (current && !seen.has(String(current.id))) {
      const cid = String(current.id);
      included.add(cid);
      seen.add(cid);
      current = byId.get(readTodoParentId(current));
    }
  }
  return items.filter((item) => included.has(String(item.id)));
}

/**
 * @param {Array<Record<string, any>>} items
 * @param {string} query
 */
function filterBySearch(items, query) {
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return items;
  const byId = new Map(items.map((item) => [String(item.id), item]));
  const included = new Set();
  for (const item of items) {
    const haystack = `${item.title || ''} ${item.id || ''}`.toLowerCase();
    if (!haystack.includes(needle)) continue;
    let current = item;
    const seen = new Set();
    while (current && !seen.has(String(current.id))) {
      const id = String(current.id);
      included.add(id);
      seen.add(id);
      current = byId.get(readTodoParentId(current));
    }
  }
  return items.filter((item) => included.has(String(item.id)));
}

/**
 * @param {Array<Record<string, any>>} items
 * @param {Record<string, any>} query
 */
export function sliceAllTodosPage(items, query = {}) {
  const list = Array.isArray(items) ? items : [];
  const counts = computeTabCounts(list);

  const rawLimit = Number.parseInt(String(query.limit ?? ''), 10);
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, rawLimit)) : 80;
  const rawOffset = Number.parseInt(String(query.offset ?? '0'), 10);
  const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? rawOffset : 0;

  const sortRaw = String(query.sort || 'manual').trim().toLowerCase();
  const sort = VALID_SORTS.has(sortRaw) ? sortRaw : 'manual';
  const tab = String(query.tab || 'list').trim().toLowerCase();
  const q = String(query.q || '').trim();
  const searching = Boolean(q);
  const useFilters = query.useFilters === '1' || query.useFilters === 'true';
  const deferredOpen = query.deferredOpen === '1' || query.deferredOpen === 'true';

  let filtered = list;
  if (searching && !useFilters) {
    filtered = filterBySearch(filtered, q);
  } else {
    const statusFilter = new Set(parseCsvList(query.status).map((s) => s.toLowerCase()).filter((s) => VALID_STATUSES.has(s)));
    const integrationFilter = new Set(parseCsvList(query.integration).map((s) => s.toLowerCase()));
    const reviewFilter = String(query.review || '').trim().toLowerCase();
    filtered = filterByRootStatus(filtered, statusFilter);
    filtered = filterByReview(filtered, reviewFilter);
    filtered = filterByIntegration(filtered, integrationFilter);
    if (searching) filtered = filterBySearch(filtered, q);
  }

  if (!searching) {
    const hidden = new Set(parseCsvList(query.hiddenWorkspaces).map(normalizeWorkspaceKey).filter(Boolean));
    if (hidden.size) {
      filtered = filtered.filter((item) => {
        const candidates = [
          normalizeWorkspaceKey(item.workspaceFile),
          normalizeWorkspaceKey(item.workspaceId),
          normalizeWorkspaceKey(item.workspaceFolder),
        ].filter(Boolean);
        return !candidates.some((key) => hidden.has(key));
      });
    }
  }

  // Drop legacy feedback container root.
  filtered = filtered.filter((item) => !isFeedbackRootTodo(item));

  // Build parent -> children map and root list.
  const byId = new Map();
  for (const item of filtered) {
    if (item?.id) byId.set(String(item.id), item);
  }
  /** @type {Map<string, Record<string, any>[]>} */
  const childrenByParent = new Map();
  /** @type {Record<string, any>[]} */
  const roots = [];
  for (const item of filtered) {
    if (!item?.id) continue;
    const parentId = readTodoParentId(item);
    if (parentId && byId.has(parentId)) {
      const bucket = childrenByParent.get(parentId);
      if (bucket) bucket.push(item);
      else childrenByParent.set(parentId, [item]);
    } else {
      roots.push(item);
    }
  }

  // Sort roots to match client `sortTodoRoots`.
  let orderedRoots = roots;
  if (sort !== 'manual') {
    const subtreeActivity = (root) => {
      let latest = 0;
      const stack = [root];
      const seen = new Set();
      while (stack.length) {
        const node = stack.pop();
        const id = String(node.id);
        if (seen.has(id)) continue;
        seen.add(id);
        latest = Math.max(latest, timestampMs(lastActivityAt(node)));
        const kids = childrenByParent.get(id);
        if (kids) stack.push(...kids);
      }
      return latest;
    };
    const keyed = roots.map((root, position) => ({
      root,
      position,
      created: timestampMs(root.createdAt),
      activity: sort === 'created' ? 0 : subtreeActivity(root),
      rank: sort === 'active' ? ACTIVE_STATUS_RANK[normalizeStatus(root.status)] : 0,
    }));
    keyed.sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      if (sort === 'created') {
        if (a.created !== b.created) return b.created - a.created;
      } else if (a.activity !== b.activity) {
        return b.activity - a.activity;
      }
      return a.position - b.position;
    });
    orderedRoots = keyed.map((entry) => entry.root);
  }

  // Split roots into main / deferred / feedback to match todoListRender.js.
  const mainRoots = [];
  const deferredRoots = [];
  const feedbackRoots = [];
  for (const root of orderedRoots) {
    const status = normalizeStatus(root.status);
    if (isFeedbackReport(root) && status !== 'deferred') {
      feedbackRoots.push(root);
    } else if (status === 'deferred') {
      deferredRoots.push(root);
    } else {
      mainRoots.push(root);
    }
  }

  let selectedRoots;
  if (tab === 'feedback') {
    selectedRoots = feedbackRoots;
  } else if (tab === 'deferred') {
    selectedRoots = deferredRoots;
  } else {
    selectedRoots = (deferredOpen || searching) ? [...mainRoots, ...deferredRoots] : mainRoots;
  }

  const totalRoots = selectedRoots.length;
  const pageRoots = selectedRoots.slice(offset, offset + limit);

  // Collect every item belonging to the sliced root subtrees.
  const includedIds = new Set();
  const stack = [...pageRoots];
  while (stack.length) {
    const node = stack.pop();
    const id = String(node.id);
    if (includedIds.has(id)) continue;
    includedIds.add(id);
    const kids = childrenByParent.get(id);
    if (kids) stack.push(...kids);
  }
  const pageItems = filtered.filter((item) => item?.id && includedIds.has(String(item.id)));

  return {
    items: pageItems,
    offset,
    limit,
    totalRoots,
    returnedRoots: pageRoots.length,
    hasMore: offset + pageRoots.length < totalRoots,
    counts,
  };
}

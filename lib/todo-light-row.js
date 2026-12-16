/**
 * Storage-agnostic row shapes of the `TodoRepository` contract
 * (docs/todo-scalable-architecture.md 3.1), shared by the JSON repository
 * (lib/persist/todo-repository.js) and the SQLite worker / contract adapter
 * (lib/storage/todos-rows.js, lib/persist/todo-repository-sqlite-contract.js)
 * so both backends emit byte-identical rows for the same item.
 *
 * This module has no imports on purpose: the storage worker loads it, so review
 * states are passed in by the caller (derived the same way on both sides).
 */

export const TODO_PAGE_MAX_LIMIT = 200;
export const TODO_PAGE_DEFAULT_LIMIT = 50;
export const TODO_PREVIEW_CHARS = 400;

/** Scalar fields copied onto a light row; heavy fields are never listed here. */
const LIGHT_FIELDS = [
  'id', 'parentId', 'title', 'status', 'priority', 'siblingIndex', 'createdAt', 'updatedAt',
  'assignee', 'runMode', 'executionMode', 'nonBlocking', 'deferredUntil', 'deferredReason',
  'sourceTodoId', 'orchestratorChatId', 'claimedByChatId',
];

/** @param {unknown} value */
function text(value) {
  return value == null ? '' : String(value).trim();
}

/**
 * Page size normalisation used by every bounded read on both backends: numeric
 * strings are parsed, floats are floored, anything invalid or below 1 falls back
 * to the default, and the result is capped at `TODO_PAGE_MAX_LIMIT`.
 *
 * @param {unknown} limit
 * @returns {number}
 */
export function clampTodoPageLimit(limit) {
  const n = typeof limit === 'string' && limit.trim() === '' ? NaN : Number(limit);
  if (!Number.isFinite(n)) return TODO_PAGE_DEFAULT_LIMIT;
  const floored = Math.floor(n);
  if (floored < 1) return TODO_PAGE_DEFAULT_LIMIT;
  return Math.min(TODO_PAGE_MAX_LIMIT, floored);
}

/**
 * Body preview of a light row.
 *
 * @param {unknown} body
 */
export function todoPreviewOf(body) {
  return (typeof body === 'string' ? body : '').trimStart().slice(0, TODO_PREVIEW_CHARS);
}

/**
 * LIGHT row of one item (no body/plan/changelog/review/integration material).
 *
 * @param {Record<string, any>} item
 * @param {number} childCount
 * @param {{ code: string, plan: string }} reviewStates review state per subject (`none` without a snapshot)
 * @returns {Record<string, any>}
 */
export function toLightRow(item, childCount, reviewStates) {
  /** @type {Record<string, any>} */
  const row = {};
  for (const key of LIGHT_FIELDS) if (item[key] !== undefined) row[key] = item[key];
  row.preview = todoPreviewOf(item.body);
  const plan = item.plan && typeof item.plan === 'object' ? item.plan : null;
  row.hasPlan = Boolean(plan && text(plan.markdown));
  row.planApproved = Boolean(plan && text(plan.approvedAt));
  row.reviewCodeState = reviewStates.code;
  row.reviewPlanState = reviewStates.plan;
  row.childCount = childCount;
  return row;
}

/**
 * One `readyLeaves` result row. Both backends pass their source values through
 * this function so keys, empty-string normalisation and types are identical
 * (a missing optional text field is always `''`, never `undefined` or `null`).
 *
 * @param {{
 *   id: string, parentId?: unknown, status?: unknown, title?: unknown, priority?: unknown, runMode?: unknown,
 *   nonBlocking?: unknown, blockedReason?: unknown, claimedByChatId?: unknown, claimLeaseUntil?: unknown,
 *   hasPlan?: unknown, planApprovedAt?: unknown, reviewCodeState?: unknown, reviewPlanState?: unknown,
 *   integrationState?: unknown, integrationDetail?: unknown, createdAt?: unknown, updatedAt?: unknown,
 *   sourceTodoId?: unknown, preview?: unknown,
 * }} source
 */
export function toReadyLeafRow(source) {
  return {
    id: text(source.id),
    parentId: text(source.parentId),
    status: text(source.status) || 'idea',
    title: typeof source.title === 'string' ? source.title : '',
    priority: text(source.priority),
    runMode: text(source.runMode),
    nonBlocking: source.nonBlocking === true,
    blockedReason: text(source.blockedReason),
    claimedByChatId: text(source.claimedByChatId),
    claimLeaseUntil: text(source.claimLeaseUntil),
    hasPlan: Boolean(source.hasPlan),
    planApprovedAt: text(source.planApprovedAt),
    reviewCodeState: text(source.reviewCodeState) || 'none',
    reviewPlanState: text(source.reviewPlanState) || 'none',
    integrationState: text(source.integrationState),
    integrationDetail: text(source.integrationDetail),
    isLeaf: true,
    childCount: 0,
    createdAt: text(source.createdAt),
    updatedAt: text(source.updatedAt),
    archivedAt: null,
    sourceTodoId: text(source.sourceTodoId),
    preview: typeof source.preview === 'string' ? source.preview.trimStart() : '',
  };
}

/**
 * Normalised `listPage` filter (shared by both backends and by the cursor binding).
 *
 * @param {{ status?: unknown, review?: unknown, parentId?: unknown, q?: unknown }} [filter]
 * @returns {{ statuses: string[] | null, reviewSubject: string, reviewState: string, parentId: string | null, q: string }}
 */
export function normalizeTodoPageFilter(filter = {}) {
  const statusText = text(filter.status);
  const statuses = statusText
    ? [...new Set(statusText.split(',').map((s) => s.trim()).filter(Boolean))].sort()
    : null;
  let reviewSubject = 'code';
  let reviewState = '';
  const review = text(filter.review);
  if (review) {
    const [a, b] = review.includes(':') ? review.split(':') : ['code', review];
    reviewSubject = text(a);
    reviewState = text(b);
    if (!['code', 'plan', 'other'].includes(reviewSubject)) {
      const err = /** @type {Error & { code: string }} */ (new Error(`Unknown review subject: ${reviewSubject}`));
      err.code = 'VALIDATION';
      throw err;
    }
  }
  const parentRaw = filter.parentId == null ? '' : text(filter.parentId);
  return {
    statuses: statuses && statuses.length ? statuses : null,
    reviewSubject,
    reviewState,
    // 'root' selects top-level rows; an empty value means "no parent filter".
    parentId: parentRaw ? parentRaw : null,
    q: text(filter.q).toLowerCase(),
  };
}

/**
 * Searchable text of a light row for the `q` filter: trimmed title and the preview.
 *
 * @param {unknown} title
 * @param {string} preview
 */
export function todoPageHaystack(title, preview) {
  return `${text(title)}\n${preview}`.toLowerCase();
}

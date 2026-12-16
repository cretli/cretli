/**
 * Row-level todos engine of the storage worker (docs/todo-scalable-architecture.md sections 3.1-3.7).
 * Schema: lib/storage/schema/0011-todo-rows.js. Registered by lib/storage/todos-store.js under `todos.rows.*`.
 *
 * Every handler is a synchronous function `(ctx, payload)` over the guarded worker connection. Commands
 * run inside the worker's `BEGIN IMMEDIATE` transaction and are wrapped with receipts by the registry,
 * so a mutation, its counters, its FTS rows, its idempotency mapping and its receipt commit together.
 * Handlers never read the clock: callers pass `now`, so a replay of the same command has the same digest.
 *
 * Cost model (the point of this module):
 * - a write touches its own row plus an O(depth) ancestor chain (direct-child status/review counters,
 *   subtree open/integration counters, the 5-state parent roll-up ported from lib/todo-tree.js);
 * - nothing whose value depends on a whole subtree or all siblings is stored: branch readiness is an
 *   O(depth) walk on read, sequential siblings use the partial `subtree_open` index (first open sibling
 *   before the node, O(log n)), parallel scope collisions run the existing matcher on a capped row set;
 * - sibling order is a sparse fractional `order_key`; a dense `siblingIndex` exists on detail reads only
 *   and is `null` + `approximate: true` above SIBLING_RANK_MAX siblings;
 * - subtrees above INLINE_ROW_LIMIT rows are archived, restored, reparented or moved across workspaces by
 *   fenced, resumable bulk jobs (section 3.3.2) whose chunks are separate commands.
 */
import { StorageError } from './errors.js';
import { readCurrentTodoIntegrationEvidence, summarizeTodoIntegration, todoIntegrationMatchesFilter, todoIntegrationTargetKey } from '../todo-integration-read.js';
import { clampTodoPageLimit, normalizeTodoPageFilter, todoPageHaystack, todoPreviewOf, toLightRow as toContractLightRow } from '../todo-light-row.js';
import { createHash } from 'node:crypto';
import { fingerprintTodoMaterial, fingerprintTodoTree } from '../todo-integration-proof.js';
import { FEEDBACK_ROOT_MARKER, normalizeFeedbackOrigin } from '../feedback-marker.js';
import { toTodoWidgetSourceRow, todoDetailProjection, todoWidgetSourceFields } from '../todo-widget-source-row.js';
import { collectTodoLeafScopePaths, isTodoBlockedByParallelSiblingScope } from '../todo-parallel-scope.js';

export const TODO_ROW_STATUSES = Object.freeze(['idea', 'ready', 'doing', 'done', 'deferred']);
const STATUS_SET = new Set(TODO_ROW_STATUSES);
export const REVIEW_STATES = Object.freeze(['none', 'pending', 'passed', 'failed', 'manual', 'stale', 'unknown']);
/** Rows a structural operation may touch inline (one transaction); larger subtrees need a bulk job. */
export const INLINE_ROW_LIMIT = 1000;
/** Page cap of every bounded read. */
export const ROWS_PAGE_MAX = 200;
/** Above this many siblings the dense rank is not counted on detail reads. */
export const SIBLING_RANK_MAX = 10000;
/** Rows read for one parallel scope check before it is conservatively treated as colliding. */
export const SCOPE_ROW_CAP = 5000;
/** Candidate rows `readyLeaves` may visit per request before it reports `capped`. */
export const READY_VISIT_CAP = 5000;
/** Concurrent staged cross-workspace moves per store (k-way merge width). */
export const MAX_STAGED_MOVES = 4;
export const PREVIEW_CHARS = 400;
/** Same bound as lib/todo-tree.js TODO_MAX_DEPTH (nodes on a root..leaf chain). */
export const ROW_MAX_DEPTH = 6;

/** Item fields stored in their own blob kind (fetched by detail reads only). */
const HEAVY_FIELDS = Object.freeze({
  body: 'body', plan: 'plan', changelog: 'changelog', review: 'review',
  integration: 'integration', activity: 'activity', execution: 'execution', leafMaterial: 'material',
});
const KIND_TO_FIELD = Object.freeze(Object.fromEntries(Object.entries(HEAVY_FIELDS).map(([f, k]) => [k, f])));
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
/** Fields the row owns structurally; never stored in the item blob. */
const STRUCTURAL_FIELDS = new Set(['siblingIndex', 'archivedAt']);

/** Source rows of a published (not yet cleaned up) staged move are hidden. */
const HIDE_MOVED = '(t.pending_move_job IS NULL OR t.pending_move_job NOT IN (SELECT job_id FROM todo_published_job))';
const VIS = `(t.staged_job_id IS NULL OR t.staged_job_id IN (SELECT job_id FROM todo_published_job))
  AND (t.pending_move_job IS NULL OR t.pending_move_job NOT IN (SELECT job_id FROM todo_published_job))`;

// ---------------------------------------------------------------------------------------------------------
// Errors and small helpers
// ---------------------------------------------------------------------------------------------------------

/**
 * @param {string} kind
 * @param {Record<string, unknown>} [details]
 * @returns {never}
 */
export function refuse(kind, details = {}) {
  throw new StorageError('conflict', `Todo row command refused: ${kind}`, {
    details: { operation: 'todos.rows', conflictKind: kind, commitState: 'not_committed', ...details },
  });
}

/** @param {unknown} v @returns {v is Record<string, any>} */
function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/** @param {unknown} v @returns {v is string} */
function isKey(v) {
  return typeof v === 'string' && v.trim() !== '' && v.length <= 512;
}

/** @param {unknown} v */
function text(v) {
  return v == null ? '' : String(v).trim();
}

/** @param {unknown} v @param {string} kind */
function requireKey(v, kind = 'todo_invalid_input') {
  if (!isKey(v)) refuse(kind);
  return /** @type {string} */ (v);
}

/** @param {unknown} now */
function requireNow(now) {
  if (typeof now !== 'string' || now.trim() === '') refuse('todo_now_required');
  return /** @type {string} */ (now);
}

/** Deep equality for JSON values without serialising. */
function sameJson(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((v, i) => sameJson(v, b[i]));
  const ka = Object.keys(a).filter((k) => a[k] !== undefined);
  const kb = Object.keys(b).filter((k) => b[k] !== undefined);
  return ka.length === kb.length && ka.every((k) => sameJson(a[k], b[k]));
}

// ---------------------------------------------------------------------------------------------------------
// Sparse order keys (fractional indexing over base 62; byte order == SQLite BINARY collation order)
// ---------------------------------------------------------------------------------------------------------

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const SMALLEST_INTEGER = `A${'0'.repeat(26)}`;

/** @param {string} head */
function integerLength(head) {
  if (head >= 'a' && head <= 'z') return head.charCodeAt(0) - 'a'.charCodeAt(0) + 2;
  if (head >= 'A' && head <= 'Z') return 'Z'.charCodeAt(0) - head.charCodeAt(0) + 2;
  throw new RangeError(`invalid order key head: ${head}`);
}

/** @param {string} key */
function integerPart(key) {
  const len = integerLength(key[0]);
  if (len > key.length) throw new RangeError(`invalid order key: ${key}`);
  return key.slice(0, len);
}

/** @param {string} key */
export function assertOrderKey(key) {
  if (typeof key !== 'string' || key === SMALLEST_INTEGER) throw new RangeError(`invalid order key: ${key}`);
  const i = integerPart(key);
  if (key.slice(i.length).endsWith('0')) throw new RangeError(`invalid order key: ${key}`);
}

/** @param {string} a @param {string | null} b */
function midpoint(a, b) {
  if (b !== null && a >= b) throw new RangeError(`${a} >= ${b}`);
  if (b) {
    let n = 0;
    while ((a[n] || '0') === b[n]) n += 1;
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n));
  }
  const da = a ? DIGITS.indexOf(a[0]) : 0;
  const db = b !== null ? DIGITS.indexOf(b[0]) : DIGITS.length;
  if (db - da > 1) return DIGITS[Math.round(0.5 * (da + db))];
  if (b && b.length > 1) return b.slice(0, 1);
  return DIGITS[da] + midpoint(a.slice(1), null);
}

/** @param {string} x @returns {string | null} */
function incrementInteger(x) {
  const [head, ...digs] = x.split('');
  let carry = true;
  for (let i = digs.length - 1; carry && i >= 0; i -= 1) {
    const d = DIGITS.indexOf(digs[i]) + 1;
    if (d === DIGITS.length) digs[i] = '0';
    else { digs[i] = DIGITS[d]; carry = false; }
  }
  if (!carry) return head + digs.join('');
  if (head === 'Z') return 'a0';
  if (head === 'z') return null;
  const h = String.fromCharCode(head.charCodeAt(0) + 1);
  if (h > 'a') digs.push('0'); else digs.pop();
  return h + digs.join('');
}

/** @param {string} x @returns {string | null} */
function decrementInteger(x) {
  const [head, ...digs] = x.split('');
  let borrow = true;
  for (let i = digs.length - 1; borrow && i >= 0; i -= 1) {
    const d = DIGITS.indexOf(digs[i]) - 1;
    if (d === -1) digs[i] = DIGITS[DIGITS.length - 1];
    else { digs[i] = DIGITS[d]; borrow = false; }
  }
  if (!borrow) return head + digs.join('');
  if (head === 'a') return `Z${DIGITS[DIGITS.length - 1]}`;
  if (head === 'A') return null;
  const h = String.fromCharCode(head.charCodeAt(0) - 1);
  if (h < 'Z') digs.push(DIGITS[DIGITS.length - 1]); else digs.pop();
  return h + digs.join('');
}

/**
 * A key strictly between `a` and `b` (null = open end). Appending and prepending grow the key
 * logarithmically; repeated inserts between the same two neighbours grow it by about one digit per 6 inserts
 * (a rebalance is a bulk job, section 3.2).
 *
 * @param {string | null} a
 * @param {string | null} b
 * @returns {string}
 */
export function orderKeyBetween(a, b) {
  if (a !== null) assertOrderKey(a);
  if (b !== null) assertOrderKey(b);
  if (a !== null && b !== null && a >= b) throw new RangeError(`${a} >= ${b}`);
  if (a === null) {
    if (b === null) return 'a0';
    const ib = integerPart(b);
    const fb = b.slice(ib.length);
    if (ib === SMALLEST_INTEGER) return ib + midpoint('', fb);
    if (ib < b) return ib;
    const res = decrementInteger(ib);
    if (res === null) throw new RangeError('order key space exhausted');
    return res;
  }
  if (b === null) {
    const ia = integerPart(a);
    const fa = a.slice(ia.length);
    const i = incrementInteger(ia);
    return i === null ? ia + midpoint(fa, null) : i;
  }
  const ia = integerPart(a);
  const fa = a.slice(ia.length);
  const ib = integerPart(b);
  const fb = b.slice(ib.length);
  if (ia === ib) return ia + midpoint(fa, fb);
  const i = incrementInteger(ia);
  if (i === null) throw new RangeError('order key space exhausted');
  if (i < b) return i;
  return ia + midpoint(fa, null);
}

/**
 * `n` evenly growing keys after `after` (importer: dense indices -> sparse keys).
 *
 * @param {number} n
 * @param {string | null} [after]
 */
export function orderKeySequence(n, after = null) {
  const out = [];
  let last = after;
  for (let i = 0; i < n; i += 1) { last = orderKeyBetween(last, null); out.push(last); }
  return out;
}

/**
 * `todoReviewSubjectSnapshot` / `todoReviewStateForSubject` of lib/todo-review-state.js, inlined so the
 * storage worker does not load that module's model-catalog/settings dependency chain. Pinned to the
 * original by tests/todo-rows-property.test.js (review aggregates) and tests/todo-rows-repository.test.js.
 */
function reviewSnapshot(todo, subject) {
  const review = isPlainObject(todo) ? todo.review : null;
  if (!isPlainObject(review)) return null;
  return isPlainObject(review[subject]) ? review[subject] : null;
}

/** @returns {string} */
function reviewState(todo, subject) {
  const snapshot = reviewSnapshot(todo, subject);
  if (!snapshot) return 'none';
  return REVIEW_STATES.includes(String(snapshot.state ?? '').trim()) ? snapshot.state : 'unknown';
}

// ---------------------------------------------------------------------------------------------------------
// Ported roll-up rule and node-local facts
// ---------------------------------------------------------------------------------------------------------

/**
 * The 5-state container rule of `synchronizeTodoParentStatuses` (lib/todo-tree.js), applied to the
 * direct-child status counters and the container's previous status. Leaves (no children) never change.
 *
 * @param {{ idea: number, ready: number, doing: number, done: number, deferred: number }} c
 * @param {string} before
 * @returns {string}
 */
export function rollUpStatus(c, before) {
  const total = c.idea + c.ready + c.doing + c.done + c.deferred;
  if (total === 0) return before;
  if (c.done === total) return 'done';
  if (c.done + c.deferred === total) return 'deferred';
  if (c.doing > 0 || c.done > 0 || before === 'doing') return 'doing';
  if (c.ready > 0 || before === 'ready' || before === 'done') return 'ready';
  return 'idea';
}

/** Own "open" fact of `hasOpenTodoDescendant` (lib/todo-tree.js). @param {string} status @param {number|boolean} nonBlocking */
function ownOpen(status, nonBlocking) {
  return !(status === 'idea' && Boolean(nonBlocking)) && status !== 'done' && status !== 'deferred' ? 1 : 0;
}

/** @param {Record<string, any>} row */
function statusCounts(row) {
  return { idea: Number(row.n_idea), ready: Number(row.n_ready), doing: Number(row.n_doing), done: Number(row.n_done), deferred: Number(row.n_deferred) };
}

/** @param {Record<string, any>} row */
function childCount(row) {
  return Number(row.n_idea) + Number(row.n_ready) + Number(row.n_doing) + Number(row.n_done) + Number(row.n_deferred);
}

/**
 * Column values derived from one item (node-local facts only). `lenient` (import of existing documents):
 * a status outside the five known ones is indexed as `idea` (what the legacy loader treats it as) while the
 * item blob keeps the original value.
 *
 * @param {Record<string, any>} item
 * @param {{ lenient?: boolean }} [opts]
 */
export function deriveColumns(item, opts = {}) {
  let status = typeof item.status === 'string' ? item.status : 'idea';
  if (!STATUS_SET.has(status)) {
    if (!opts.lenient) refuse('todo_invalid_status', { status });
    status = 'idea';
  }
  const body = typeof item.body === 'string' ? item.body : '';
  const planMarkdown = text(item.plan?.markdown);
  const blockedReason = text(item.blockedReason);
  const nonBlocking = item.nonBlocking === true ? 1 : 0;
  const assignee = isPlainObject(item.assignee) ? item.assignee : {};
  const integration = isPlainObject(item.integration) ? item.integration : null;
  const summary = summarizeTodoIntegration(item);
  const required = summary.detail !== 'no_code_changes' && integration?.evidence?.changeScope !== 'none' ? 1 : 0;
  const proven = required && summary.state === 'integrated' ? 1 : 0;
  const codeSnap = reviewSnapshot(item, 'code');
  const planSnap = reviewSnapshot(item, 'plan');
  const material = isPlainObject(item.leafMaterial) ? item.leafMaterial : null;
  return {
    parent_id: typeof item.parentId === 'string' ? item.parentId.trim() : '',
    status,
    title: typeof item.title === 'string' ? item.title : '',
    priority: typeof item.priority === 'string' ? item.priority : '',
    run_mode: typeof item.runMode === 'string' ? item.runMode : '',
    non_blocking: nonBlocking,
    blocked_reason: blockedReason,
    assignee_harness: text(assignee.harness),
    assignee_model: text(assignee.model),
    assignee_role: text(assignee.role),
    claimed_by_chat_id: text(item.claimedByChatId),
    claim_lease_until: text(item.claimLeaseUntil),
    has_plan: planMarkdown ? 1 : 0,
    plan_approved_at: text(item.plan?.approvedAt),
    self_blocked: blockedReason ? 1 : 0,
    feedback_marker: body.startsWith(FEEDBACK_ROOT_MARKER) ? 1 : 0,
    feedback_origin: normalizeFeedbackOrigin(item.feedbackOrigin) ? 1 : 0,
    awaiting_integration: text(integration?.state) === 'ready' ? 1 : 0,
    review_code_state: reviewState(item, 'code'),
    review_plan_state: reviewState(item, 'plan'),
    review_truncated: codeSnap?.truncated === true || planSnap?.truncated === true ? 1 : 0,
    review_generation: Number.isSafeInteger(item.review?.generation) ? item.review.generation : 0,
    review_decision_key: text(item.review?.decisionKey),
    integration_state: summary.state,
    integration_detail: summary.detail,
    leaf_required: required,
    leaf_proven: proven,
    leaf_awaiting: summary.state === 'awaiting' ? 1 : 0,
    leaf_rejected: summary.detail === 'rejected' ? 1 : 0,
    leaf_conflict: summary.detail === 'conflict' ? 1 : 0,
    // Target identity (`todoIntegrationTargetKey`) of an integrated leaf; only proven leaves feed the parent's
    // target set, but an integrated no-scope leaf still names a target for a source it settles.
    leaf_target: summary.state === 'integrated' ? todoIntegrationTargetKey(summary) : null,
    integration_via: 0,
    own_open: ownOpen(status, nonBlocking),
    has_leaf_material: material || item.leafMaterial?.$ref ? 1 : 0,
    base_commit: text(material?.baseCommit),
    last_checkpoint_commit: text(material?.lastCheckpoint?.commit),
    created_at: text(item.createdAt),
    updated_at: text(item.updatedAt),
    source_todo_id: text(item.sourceTodoId),
    // Same preview as the JSON repository rows (leading whitespace trimmed first).
    preview: todoPreviewOf(body),
  };
}

// ---------------------------------------------------------------------------------------------------------
// Item storage (light item blob + heavy blobs)
// ---------------------------------------------------------------------------------------------------------

/**
 * @param {Record<string, any>} item
 * @returns {{ light: Record<string, any>, order: string[], heavy: Record<string, any> }}
 */
function splitItem(item) {
  const light = {};
  const heavy = {};
  const order = [];
  for (const key of Object.keys(item)) {
    if (FORBIDDEN_KEYS.has(key)) refuse('todo_invalid_item', { key });
    const value = item[key];
    if (value === undefined || STRUCTURAL_FIELDS.has(key)) continue;
    order.push(key);
    if (key in HEAVY_FIELDS) heavy[HEAVY_FIELDS[key]] = value;
    else light[key] = value;
  }
  return { light, order, heavy };
}

/** @param {any} ctx @param {string} ws @param {string} id @param {string} kind @param {unknown} value */
function writeBlob(ctx, ws, id, kind, value) {
  if (value === undefined) {
    ctx.prepare('DELETE FROM todo_blob WHERE ws = ? AND id = ? AND kind = ?').run(ws, id, kind);
    return;
  }
  const content = JSON.stringify(value);
  ctx.prepare(`INSERT INTO todo_blob (ws, id, kind, content, bytes) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (ws, id, kind) DO UPDATE SET content = excluded.content, bytes = excluded.bytes`).run(ws, id, kind, content, Buffer.byteLength(content));
}

/**
 * Write the item's blobs; with `previous` only the changed ones.
 *
 * @param {any} ctx @param {string} ws @param {Record<string, any>} item @param {Record<string, any> | null} previous
 */
function writeItemBlobs(ctx, ws, item, previous) {
  const next = splitItem(item);
  const prev = previous ? splitItem(previous) : null;
  if (!prev || !sameJson(prev.light, next.light) || !sameJson(prev.order, next.order)) {
    writeBlob(ctx, ws, item.id, 'extra', { fields: next.light, order: next.order });
  }
  for (const kind of Object.values(HEAVY_FIELDS)) {
    if (prev && sameJson(prev.heavy[kind], next.heavy[kind])) continue;
    if (!prev && next.heavy[kind] === undefined) continue;
    writeBlob(ctx, ws, item.id, kind, next.heavy[kind]);
  }
  writeMaterialRef(ctx, ws, item);
}

/** A `leafMaterial` reference (`{ $ref, bytes }`, phase 0b) is recorded in `todo_material_ref`. */
function writeMaterialRef(ctx, ws, item) {
  const ref = typeof item.leafMaterial?.$ref === 'string' ? item.leafMaterial.$ref : '';
  if (!ref) ctx.prepare("DELETE FROM todo_material_ref WHERE ws = ? AND id = ? AND kind = 'leafMaterial'").run(ws, item.id);
  else {
    ctx.prepare(`INSERT INTO todo_material_ref (ws, id, kind, base_ref, delta_ref) VALUES (?, ?, 'leafMaterial', ?, NULL)
      ON CONFLICT (ws, id, kind) DO UPDATE SET base_ref = excluded.base_ref, delta_ref = NULL`).run(ws, item.id, ref);
  }
}

/** Rebuild the chat links of one item (both directions indexed). */
function writeChatLinks(ctx, ws, item) {
  ctx.prepare('DELETE FROM todo_chat_link WHERE ws = ? AND todo_id = ?').run(ws, item.id);
  const links = [];
  if (text(item.chatId)) links.push([text(item.chatId), 'chat']);
  if (text(item.createdByChatId)) links.push([text(item.createdByChatId), 'creator']);
  if (text(item.orchestratorChatId)) links.push([text(item.orchestratorChatId), 'orchestrator']);
  if (Array.isArray(item.linkedChatIds)) for (const c of item.linkedChatIds) if (text(c)) links.push([text(c), 'linked']);
  const insert = ctx.prepare('INSERT OR IGNORE INTO todo_chat_link (ws, todo_id, chat_id, role) VALUES (?, ?, ?, ?)');
  for (const [chat, role] of links) insert.run(ws, item.id, chat, role);
}

/**
 * Reassemble the stored item (heavy fields included).
 *
 * @param {any} ctx @param {string} ws @param {string} id
 * @returns {Record<string, any> | null}
 */
function readItem(ctx, ws, id, fields = null) {
  // `fields` restricts the heavy blob kinds read (the `extra` blob with the scalar fields is always read).
  const kinds = Array.isArray(fields) ? ['extra', ...fields.map((f) => HEAVY_FIELDS[f]).filter(Boolean)] : null;
  const blobs = kinds
    ? ctx.prepare(`SELECT kind, content FROM todo_blob WHERE ws = ? AND id = ? AND kind IN (${kinds.map(() => '?').join(', ')})`).all(ws, id, ...kinds)
    : ctx.prepare('SELECT kind, content FROM todo_blob WHERE ws = ? AND id = ?').all(ws, id);
  if (blobs.length === 0) return null;
  /** @type {Record<string, any>} */
  const values = {};
  let order = [];
  for (const b of blobs) {
    const value = JSON.parse(b.content);
    if (b.kind === 'extra') { Object.assign(values, value.fields); order = value.order; }
    else values[KIND_TO_FIELD[b.kind]] = value;
  }
  const out = {};
  for (const key of order) if (key in values) out[key] = values[key];
  for (const key of Object.keys(values)) if (!(key in out)) out[key] = values[key];
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// Row access
// ---------------------------------------------------------------------------------------------------------

/** @param {any} ctx @param {string} ws @param {string} id */
function getVisible(ctx, ws, id) {
  if (!id) return undefined;
  return ctx.prepare(`SELECT t.* FROM todo t WHERE t.ws = ? AND t.id = ? AND ${VIS}`).get(ws, id);
}

/** Raw row regardless of visibility (identity checks). @param {any} ctx @param {string} ws @param {string} id */
function getRaw(ctx, ws, id) {
  return ctx.prepare('SELECT t.* FROM todo t WHERE t.ws = ? AND t.id = ?').get(ws, id);
}

/** @param {any} ctx @param {string} ws @param {string} id */
function requireRow(ctx, ws, id) {
  const row = getVisible(ctx, ws, id);
  if (!row) refuse('todo_not_found', { id });
  return row;
}

/** Ids of published staged-move jobs (at most MAX_STAGED_MOVES). @param {any} ctx @returns {string[]} */
function publishedJobs(ctx) {
  return ctx.prepare('SELECT job_id FROM todo_published_job ORDER BY job_id').all().map((r) => r.job_id);
}

/** The ancestor chain of a row (nearest first), visible rows only, bounded by a cycle guard. */
function ancestors(ctx, ws, row) {
  const out = [];
  const seen = new Set([row.id]);
  let pid = row.parent_id;
  while (pid && !seen.has(pid) && out.length < 64) {
    seen.add(pid);
    const p = getVisible(ctx, ws, pid);
    if (!p) break;
    out.push(p);
    pid = p.parent_id;
  }
  return out;
}

/** Writers and claims under a fenced subtree get a retryable `todo_in_bulk_job`. O(depth). */
function assertNotFrozen(ctx, ws, row, ownJob = '') {
  for (const node of [row, ...ancestors(ctx, ws, row)]) {
    if (node.frozen_by_job && node.frozen_by_job !== ownJob) refuse('todo_in_bulk_job', { id: row.id, jobId: node.frozen_by_job, retryable: true });
  }
}

// ---------------------------------------------------------------------------------------------------------
// Counters: workspace dimensions, revision, ancestor propagation
// ---------------------------------------------------------------------------------------------------------

/** Maintained count keys of one visible row (section 3.4). @param {Record<string, any>} row @returns {string[]} */
function countKeys(row) {
  if (row.archived_at != null) return ['archived\u0000all'];
  return [
    'total\u0000all',
    `status\u0000${row.status}`,
    `review_code\u0000${row.review_code_state}`,
    `review_plan\u0000${row.review_plan_state}`,
    `status_x_review_code\u0000${row.status}|${row.review_code_state}`,
  ];
}

/** @param {Map<string, number>} delta @param {Record<string, any> | null} before @param {Record<string, any> | null} after */
function addCountDelta(delta, before, after) {
  if (before) for (const k of countKeys(before)) delta.set(k, (delta.get(k) ?? 0) - 1);
  if (after) for (const k of countKeys(after)) delta.set(k, (delta.get(k) ?? 0) + 1);
}

/** @param {any} ctx @param {string} ws @param {Map<string, number> | Record<string, number>} delta */
function applyCountDelta(ctx, ws, delta) {
  const entries = delta instanceof Map ? [...delta] : Object.entries(delta);
  const upsert = ctx.prepare(`INSERT INTO workspace_counts (ws, dim, key, n) VALUES (?, ?, ?, ?)
    ON CONFLICT (ws, dim, key) DO UPDATE SET n = n + excluded.n`);
  for (const [k, n] of entries) {
    if (!n) continue;
    const [dim, key] = k.split('\u0000');
    upsert.run(ws, dim, key, n);
  }
}

/** @param {any} ctx @param {string} ws @param {string} now @param {number} [rootsDelta] */
function bumpRevision(ctx, ws, now, rootsDelta = 0) {
  ctx.prepare(`INSERT INTO workspace_meta (ws, revision, n_roots, updated_at) VALUES (?, 1, ?, ?)
    ON CONFLICT (ws) DO UPDATE SET revision = revision + 1, n_roots = n_roots + excluded.n_roots, updated_at = excluded.updated_at`).run(ws, rootsDelta, now);
  return Number(ctx.prepare('SELECT revision FROM workspace_meta WHERE ws = ?').get(ws).revision);
}

const AGG_FIELDS = ['leaves', 'required', 'proven', 'awaiting', 'rejected', 'conflict'];

/** Integration aggregate a node contributes to its parent: its own leaf facts, or the sum over its children. */
function aggOf(row) {
  if (childCount(row) === 0) {
    return { leaves: 1, required: Number(row.leaf_required), proven: Number(row.leaf_proven), awaiting: Number(row.leaf_awaiting), rejected: Number(row.leaf_rejected), conflict: Number(row.leaf_conflict) };
  }
  return { leaves: Number(row.kids_leaves), required: Number(row.kids_required), proven: Number(row.kids_proven), awaiting: Number(row.kids_awaiting), rejected: Number(row.kids_rejected), conflict: Number(row.kids_conflict) };
}

/** Proven-target multiset a node contributes to its parent. @returns {Map<string, number>} */
function targetsOf(ctx, row) {
  if (childCount(row) === 0) return row.leaf_proven ? new Map([[row.leaf_target ?? '', 1]]) : new Map();
  return new Map(ctx.prepare('SELECT target, n FROM todo_int_target WHERE ws = ? AND node_id = ? AND n <> 0').all(row.ws, row.id).map((r) => [r.target, Number(r.n)]));
}

/** @param {Map<string, number>} a @param {Map<string, number>} b @returns {Map<string, number>} b - a */
function mapDiff(a, b) {
  const out = new Map();
  for (const [k, n] of b) out.set(k, (out.get(k) ?? 0) + n);
  for (const [k, n] of a) out.set(k, (out.get(k) ?? 0) - n);
  for (const [k, n] of [...out]) if (n === 0) out.delete(k);
  return out;
}

/**
 * Contribution of a node to its parent, as a delta: `before`/`after` rows (null = absent).
 *
 * @param {any} ctx
 * @param {Record<string, any> | null} before
 * @param {Record<string, any> | null} after
 */
function contributionDelta(ctx, before, after, withTargets = true) {
  const aggB = before ? aggOf(before) : null;
  const aggA = after ? aggOf(after) : null;
  const agg = {};
  for (const f of AGG_FIELDS) agg[f] = (aggA ? aggA[f] : 0) - (aggB ? aggB[f] : 0);
  return {
    status: (before?.status ?? null) === (after?.status ?? null) ? null : { from: before?.status ?? null, to: after?.status ?? null },
    rc: (before?.review_code_state ?? null) === (after?.review_code_state ?? null) ? null : { from: before?.review_code_state ?? null, to: after?.review_code_state ?? null },
    rp: (before?.review_plan_state ?? null) === (after?.review_plan_state ?? null) ? null : { from: before?.review_plan_state ?? null, to: after?.review_plan_state ?? null },
    rt: (after ? Number(after.review_truncated) : 0) - (before ? Number(before.review_truncated) : 0),
    open: (after ? Number(after.own_open) + Number(after.kids_open) : 0) - (before ? Number(before.own_open) + Number(before.kids_open) : 0),
    agg,
    targets: withTargets ? mapDiff(before ? targetsOf(ctx, before) : new Map(), after ? targetsOf(ctx, after) : new Map()) : new Map(),
  };
}

/** @param {ReturnType<typeof contributionDelta>} d */
function deltaIsEmpty(d) {
  return !d.status && !d.rc && !d.rp && d.rt === 0 && d.open === 0 && AGG_FIELDS.every((f) => d.agg[f] === 0) && d.targets.size === 0;
}

const reviewCol = (prefix, state) => `${prefix}_${REVIEW_STATES.includes(state) ? state : 'unknown'}`;

/**
 * Apply a child's contribution delta to its parent and walk up while anything changes: direct-child
 * status/review counters, subtree open/integration counters, and the ported 5-state roll-up. A parent's
 * `updated_at` moves only when its status changes (counter-only changes keep the CAS token).
 *
 * One command may reach the same ancestor more than once (a move removes from one chain and adds to
 * another). The legacy sync rolls every parent up once, against its status from before the save, so the
 * roll-up here always uses the status the node had when this command first touched it (`acc.orig`); the
 * result is then independent of the order of the partial applications, and a status that ends where it
 * started keeps its old `updated_at`.
 *
 * @param {any} ctx
 * @param {string} ws
 * @param {string} parentId
 * @param {ReturnType<typeof contributionDelta>} delta
 * @param {string} now
 * @param {ChangeSetAcc} acc
 */
function propagate(ctx, ws, parentId, delta, now, acc) {
  let pid = parentId;
  let d = delta;
  const seen = new Set();
  while (pid && !deltaIsEmpty(d) && !seen.has(pid)) {
    seen.add(pid);
    const before = getVisible(ctx, ws, pid);
    if (!before) return;
    const after = { ...before };
    if (d.status?.from) after[`n_${d.status.from}`] = Number(after[`n_${d.status.from}`]) - 1;
    if (d.status?.to) after[`n_${d.status.to}`] = Number(after[`n_${d.status.to}`]) + 1;
    if (d.rc?.from) after[reviewCol('n_rc', d.rc.from)] -= 1;
    if (d.rc?.to) after[reviewCol('n_rc', d.rc.to)] = Number(after[reviewCol('n_rc', d.rc.to)]) + 1;
    if (d.rp?.from) after[reviewCol('n_rp', d.rp.from)] -= 1;
    if (d.rp?.to) after[reviewCol('n_rp', d.rp.to)] = Number(after[reviewCol('n_rp', d.rp.to)]) + 1;
    after.n_review_truncated = Number(after.n_review_truncated) + d.rt;
    after.kids_open = Number(after.kids_open) + d.open;
    for (const f of AGG_FIELDS) after[`kids_${f}`] = Number(after[`kids_${f}`]) + d.agg[f];
    const upsertTarget = ctx.prepare(`INSERT INTO todo_int_target (ws, node_id, target, n) VALUES (?, ?, ?, ?)
      ON CONFLICT (ws, node_id, target) DO UPDATE SET n = n + excluded.n`);
    for (const [target, n] of d.targets) upsertTarget.run(ws, pid, target, n);
    ctx.prepare('DELETE FROM todo_int_target WHERE ws = ? AND node_id = ? AND n = 0').run(ws, pid);
    const kids = childCount(after);
    if (!acc.orig.has(pid)) acc.orig.set(pid, { status: before.status, updatedAt: before.updated_at });
    const orig = acc.orig.get(pid);
    after.is_leaf = kids === 0 ? 1 : 0;
    if (kids > 0) after.status = rollUpStatus(statusCounts(after), orig.status);
    after.own_open = ownOpen(after.status, after.non_blocking);
    after.subtree_open = Number(after.own_open) + Number(after.kids_open) > 0 ? 1 : 0;
    after.updated_at = after.status !== orig.status ? now : orig.updatedAt;
    if (after.status !== before.status) addCountDelta(acc.counts, before, after);
    if (after.status !== before.status || after.updated_at !== before.updated_at) patchItemStatus(ctx, ws, pid, after.status, after.updated_at);
    ctx.prepare(`UPDATE todo SET status = ?, updated_at = ?, is_leaf = ?, own_open = ?, kids_open = ?, subtree_open = ?,
      n_idea = ?, n_ready = ?, n_doing = ?, n_done = ?, n_deferred = ?,
      ${REVIEW_STATES.map((s) => `n_rc_${s} = ?`).join(', ')}, ${REVIEW_STATES.map((s) => `n_rp_${s} = ?`).join(', ')}, n_review_truncated = ?,
      ${AGG_FIELDS.map((f) => `kids_${f} = ?`).join(', ')} WHERE rid = ?`).run(
      after.status, after.updated_at, after.is_leaf, after.own_open, after.kids_open, after.subtree_open,
      after.n_idea, after.n_ready, after.n_doing, after.n_done, after.n_deferred,
      ...REVIEW_STATES.map((s) => after[`n_rc_${s}`]), ...REVIEW_STATES.map((s) => after[`n_rp_${s}`]), after.n_review_truncated,
      ...AGG_FIELDS.map((f) => after[`kids_${f}`]), before.rid,
    );
    // The parent's own review state does not change through its children; only status, open and integration go up.
    // The rows were just updated, so the target delta is derived from the child delta and the leaf flip.
    const next = contributionDelta(ctx, before, after, false);
    next.targets = targetDeltaForParent(ctx, before, after, d.targets);
    next.rc = null;
    next.rp = null;
    next.rt = 0;
    d = next;
    pid = before.parent_id;
  }
}

/** The proven-target delta a parent passes up after its children changed by `childDelta`. */
function targetDeltaForParent(ctx, before, after, childDelta) {
  const wasLeaf = childCount(before) === 0;
  const isLeaf = childCount(after) === 0;
  if (!wasLeaf && !isLeaf) return new Map(childDelta);
  const leafTargets = before.leaf_proven ? new Map([[before.leaf_target ?? '', 1]]) : new Map();
  if (wasLeaf && !isLeaf) return mapDiff(leafTargets, targetsOf(ctx, after));
  if (!wasLeaf && isLeaf) {
    // The last child left: its (negative) delta removed every child target, so the old targets are -delta.
    const kidsBefore = mapDiff(childDelta, new Map());
    return mapDiff(kidsBefore, leafTargets);
  }
  return new Map();
}

/** Keep the stored item's `status`/`updatedAt` in step with a rolled-up parent row. */
function patchItemStatus(ctx, ws, id, status, now) {
  const blob = ctx.prepare("SELECT content FROM todo_blob WHERE ws = ? AND id = ? AND kind = 'extra'").get(ws, id);
  if (!blob) return;
  const value = JSON.parse(blob.content);
  value.fields.status = status;
  value.fields.updatedAt = now;
  for (const k of ['status', 'updatedAt']) if (!value.order.includes(k)) value.order.push(k);
  writeBlob(ctx, ws, id, 'extra', value);
}

// ---------------------------------------------------------------------------------------------------------
// FTS
// ---------------------------------------------------------------------------------------------------------

/** @param {any} ctx @param {number} rid @param {Record<string, any> | null} item @param {Record<string, any>} cols */
function writeFts(ctx, rid, item, cols, replace) {
  if (replace) ctx.prepare('DELETE FROM todo_fts WHERE rowid = ?').run(rid);
  ctx.prepare('INSERT INTO todo_fts (rowid, title, preview, body) VALUES (?, ?, ?, ?)').run(
    rid, cols.title, cols.preview, typeof item?.body === 'string' ? item.body : '');
}

// ---------------------------------------------------------------------------------------------------------
// Sibling order
// ---------------------------------------------------------------------------------------------------------

/**
 * Order key for a new position in `parentId`'s group. `position`: `{ index }` (dense rank, translated to the
 * keys of its neighbours), `{ beforeId }`, `{ afterId }`, `{ first: true }`, or absent (append).
 */
function keyForPosition(ctx, ws, parentId, position, excludeId = '') {
  const sib = (sql, ...args) => ctx.prepare(`SELECT order_key, id FROM todo t WHERE t.ws = ? AND t.staged_job_id IS NULL AND t.parent_id = ?
    AND t.id <> ? ${sql}`).get(ws, parentId, excludeId, ...args);
  // The parent index groups active and archived rows separately. Seek to each
  // edge and compare the two keys instead of sorting every sibling on insertion.
  const edge = (descending) => {
    const order = descending ? 'ORDER BY t.order_key DESC, t.id DESC' : 'ORDER BY t.order_key, t.id';
    const sql = `AND t.active = ? ${order} LIMIT 1`;
    const active = sib(sql, 1);
    const archived = sib(sql, 0);
    if (!active || !archived) return active || archived;
    return (active.order_key > archived.order_key) === descending ? active : archived;
  };
  const keyOf = (id) => {
    const row = id ? ctx.prepare('SELECT order_key FROM todo WHERE ws = ? AND id = ? AND parent_id = ?').get(ws, id, parentId) : null;
    if (!row) refuse('todo_invalid_position', { id });
    return row.order_key;
  };
  const between = (a, b) => (a !== null && b !== null && a >= b ? orderKeyBetween(a, null) : orderKeyBetween(a, b));
  if (!isPlainObject(position)) return orderKeyBetween(edge(true)?.order_key ?? null, null);
  if (position.first === true) return orderKeyBetween(null, edge(false)?.order_key ?? null);
  if (isKey(position.beforeId)) {
    const k = keyOf(position.beforeId);
    const prev = sib('AND t.order_key < ? ORDER BY t.order_key DESC, t.id DESC LIMIT 1', k);
    return between(prev?.order_key ?? null, k);
  }
  if (isKey(position.afterId)) {
    const k = keyOf(position.afterId);
    const next = sib('AND t.order_key > ? ORDER BY t.order_key, t.id LIMIT 1', k);
    return between(k, next?.order_key ?? null);
  }
  if (Number.isSafeInteger(position.index) && position.index >= 0) {
    const at = (offset) => (offset < 0 ? null : sib('ORDER BY t.order_key, t.id LIMIT 1 OFFSET ?', offset));
    const before = at(position.index - 1);
    const after = at(position.index);
    return between(before?.order_key ?? null, after?.order_key ?? null);
  }
  return orderKeyBetween(edge(true)?.order_key ?? null, null);
}

/** Dense rank of a row among its siblings, or null above SIBLING_RANK_MAX (approximate). */
function siblingRank(ctx, ws, row) {
  const groupSize = row.parent_id
    ? childCount(getVisible(ctx, ws, row.parent_id) ?? { n_idea: 0, n_ready: 0, n_doing: 0, n_done: 0, n_deferred: 0 })
    : Number(ctx.prepare('SELECT n_roots FROM workspace_meta WHERE ws = ?').get(ws)?.n_roots ?? 0);
  if (groupSize > SIBLING_RANK_MAX) return { siblingIndex: null, approximate: true };
  const n = ctx.prepare(`SELECT count(*) AS n FROM (SELECT 1 FROM todo t WHERE t.ws = ? AND t.staged_job_id IS NULL AND t.parent_id = ?
    AND (t.order_key < ? OR (t.order_key = ? AND t.id < ?)) LIMIT ?)`).get(ws, row.parent_id, row.order_key, row.order_key, row.id, SIBLING_RANK_MAX + 1);
  return { siblingIndex: Number(n.n), approximate: false };
}

// ---------------------------------------------------------------------------------------------------------
// Row writes
// ---------------------------------------------------------------------------------------------------------

const ROW_COLUMNS = ['parent_id', 'status', 'title', 'priority', 'run_mode', 'non_blocking', 'blocked_reason', 'assignee_harness', 'assignee_model',
  'assignee_role', 'claimed_by_chat_id', 'claim_lease_until', 'has_plan', 'plan_approved_at', 'self_blocked', 'feedback_marker', 'feedback_origin',
  'awaiting_integration', 'review_code_state', 'review_plan_state', 'review_truncated', 'review_generation', 'review_decision_key',
  'integration_state', 'integration_detail', 'leaf_required', 'leaf_proven', 'leaf_awaiting', 'leaf_rejected', 'leaf_conflict', 'leaf_target',
  'integration_via', 'own_open', 'has_leaf_material', 'base_commit', 'last_checkpoint_commit', 'created_at', 'updated_at', 'source_todo_id', 'preview'];

/** @param {any} ctx @param {number} rid @param {Record<string, any>} cols */
function updateColumns(ctx, rid, cols, extra = {}) {
  const all = { ...cols, ...extra };
  const names = Object.keys(all);
  ctx.prepare(`UPDATE todo SET ${names.map((n) => `${n} = ?`).join(', ')} WHERE rid = ?`).run(...names.map((n) => all[n]), rid);
}

/**
 * Insert one row (no ancestor propagation). Counters start at zero; `opts.counters` copies a moved row's
 * counters (cross-workspace copy) instead.
 */
function insertRow(ctx, ws, item, cols, orderKey, opts = {}) {
  const c = opts.counters ?? {};
  const fields = {
    ws, id: item.id, order_key: orderKey, ...cols,
    is_leaf: c.is_leaf ?? 1, kids_open: c.kids_open ?? 0, subtree_open: c.subtree_open ?? cols.own_open,
    staged_job_id: opts.stagedJobId ?? null, frozen_by_job: opts.frozenByJob ?? '', archived_at: opts.archivedAt ?? null,
  };
  for (const k of ['n_idea', 'n_ready', 'n_doing', 'n_done', 'n_deferred', 'n_review_truncated', ...REVIEW_STATES.flatMap((s) => [`n_rc_${s}`, `n_rp_${s}`]),
    ...AGG_FIELDS.map((f) => `kids_${f}`)]) {
    if (c[k] !== undefined) fields[k] = c[k];
  }
  const names = Object.keys(fields);
  const info = ctx.prepare(`INSERT INTO todo (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...names.map((n) => fields[n]));
  return Number(info.lastInsertRowid);
}

/** Light row shape returned by list reads and ChangeSets. @param {Record<string, any>} r */
export function lightRow(r) {
  return {
    id: r.id, parentId: r.parent_id, orderKey: r.order_key, status: r.status, title: r.title, priority: r.priority,
    runMode: r.run_mode, nonBlocking: Boolean(r.non_blocking), blockedReason: r.blocked_reason,
    claimedByChatId: r.claimed_by_chat_id, claimLeaseUntil: r.claim_lease_until, hasPlan: Boolean(r.has_plan), planApprovedAt: r.plan_approved_at,
    reviewCodeState: r.review_code_state, reviewPlanState: r.review_plan_state,
    integrationState: r.integration_state, integrationDetail: r.integration_detail,
    isLeaf: Boolean(r.is_leaf), childCount: childCount(r), createdAt: r.created_at, updatedAt: r.updated_at,
    archivedAt: r.archived_at ?? null, sourceTodoId: r.source_todo_id, preview: r.preview,
    ...(r.frozen_by_job ? { frozenByJob: r.frozen_by_job } : {}),
  };
}

/** Depth (nodes on the chain to the root, the row included). */
function depthOf(ctx, ws, row) {
  return 1 + ancestors(ctx, ws, row).length;
}

/**
 * Per-command accumulator shared by the ancestor roll-up (`propagate`) and `finish`, which turns it into
 * the command ChangeSet. `parentChanges` is not stored here: `finish` derives it from `orig`.
 *
 * @typedef {{
 *   counts: Map<string, number>,
 *   orig: Map<string, { status: string, updatedAt: string }>,
 *   touched: Set<string>,
 *   sources: Set<string>,
 *   treeScopes: Set<string>,
 *   id?: string,
 *   statusBefore?: string | null,
 *   statusAfter?: string | null,
 *   planApprovedChanged?: boolean,
 *   review?: boolean,
 * }} ChangeSetAcc
 */

/** @param {Omit<ChangeSetAcc, 'counts' | 'orig' | 'touched' | 'sources' | 'treeScopes'>} p @returns {ChangeSetAcc} */
function changeSetBase(p) {
  return { counts: new Map(), orig: new Map(), touched: new Set(), sources: new Set(), treeScopes: new Set(), ...p };
}

/** @param {any} ctx @param {string} ws @param {ChangeSetAcc} acc @param {string} now @param {number} [rootsDelta] */
function finish(ctx, ws, acc, now, rootsDelta = 0) {
  // Rows written directly (`touched`), ancestors reached by the roll-up (`orig`) and sources that lost a
  // follow-up (`sources`) seed the follower-derived integration.
  settleFollowerIntegration(ctx, ws, [...acc.touched, ...acc.orig.keys(), ...acc.sources], now, acc);
  applyCountDelta(ctx, ws, acc.counts);
  const revision = bumpRevision(ctx, ws, now, rootsDelta);
  const countsDelta = {};
  for (const [k, n] of acc.counts) if (n) countsDelta[k.replace('\u0000', ':')] = n;
  const parentChanges = [];
  for (const [id, orig] of acc.orig) {
    const row = getVisible(ctx, ws, id);
    if (row && row.status !== orig.status) parentChanges.push({ id, statusBefore: orig.status, statusAfter: row.status, updatedAt: row.updated_at });
  }
  return {
    id: acc.id, statusBefore: acc.statusBefore ?? null, statusAfter: acc.statusAfter ?? null,
    planApprovedChanged: Boolean(acc.planApprovedChanged), parentChanges, countsDelta, revision,
  };
}

/**
 * Insert a node under `parentId` and propagate its contribution. Shared by create and import-free paths.
 */
function createNode(ctx, ws, item, position, now, acc) {
  const cols = deriveColumns(item);
  const parentId = cols.parent_id;
  if (parentId) {
    const parent = requireRow(ctx, ws, parentId);
    if (parent.archived_at != null) refuse('todo_archived', { id: parentId });
    assertNotFrozen(ctx, ws, parent);
    if (depthOf(ctx, ws, parent) + 1 > ROW_MAX_DEPTH) refuse('todo_depth', { parentId });
  }
  const key = keyForPosition(ctx, ws, parentId, position);
  const rid = insertRow(ctx, ws, item, cols, key);
  writeItemBlobs(ctx, ws, item, null);
  writeChatLinks(ctx, ws, item);
  writeFts(ctx, rid, item, cols, false);
  const row = ctx.prepare('SELECT * FROM todo WHERE rid = ?').get(rid);
  addCountDelta(acc.counts, null, row);
  acc.touched.add(row.id);
  if (parentId) propagate(ctx, ws, parentId, contributionDelta(ctx, null, row), now, acc);
  return row;
}

/** @param {any} ctx @param {Record<string, any>} p */
function opCreate(ctx, p) {
  const ws = requireKey(p.ws, 'todo_invalid_workspace');
  const now = requireNow(p.now);
  if (!isPlainObject(p.item) || !isKey(p.item.id)) refuse('todo_invalid_item');
  const item = { ...p.item };
  delete item.siblingIndex;
  if (isKey(p.idempotencyKey)) {
    const known = ctx.prepare('SELECT args_sha256, todo_id FROM todo_idempotency WHERE ws = ? AND key = ?').get(ws, p.idempotencyKey);
    if (known) {
      if (known.args_sha256 !== String(p.argsSha256 ?? '')) refuse('idempotency_mismatch', { key: p.idempotencyKey });
      const existing = getVisible(ctx, ws, known.todo_id);
      return { idempotentReplay: true, item: existing ? lightRow(existing) : null, changeSet: null };
    }
  }
  if (getRaw(ctx, ws, item.id)) refuse('todo_exists', { id: item.id });
  const acc = changeSetBase({ id: item.id, statusBefore: null, statusAfter: item.status ?? 'idea', planApprovedChanged: Boolean(text(item.plan?.approvedAt)) });
  const row = createNode(ctx, ws, item, p.position, now, acc);
  if (isKey(p.idempotencyKey)) {
    ctx.prepare('INSERT INTO todo_idempotency (ws, key, args_sha256, todo_id, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(ws, p.idempotencyKey, String(p.argsSha256 ?? ''), item.id, now);
  }
  const changeSet = finish(ctx, ws, acc, now, row.parent_id ? 0 : 1);
  return { idempotentReplay: false, item: lightRow(getVisible(ctx, ws, item.id)), changeSet };
}

/**
 * Rewrite one existing node from a new item (same parent), re-derive its facts and propagate.
 * A container's patched status is re-rolled from its counters, as `synchronizeTodoParentStatuses` does.
 */
function rewriteNode(ctx, ws, before, item, now, acc) {
  const cols = deriveColumns(item);
  const kids = childCount(before);
  if (kids > 0) {
    cols.status = rollUpStatus(statusCounts(before), cols.status);
    cols.own_open = ownOpen(cols.status, cols.non_blocking);
    item.status = cols.status;
  }
  const after = { ...before, ...cols, parent_id: before.parent_id };
  after.subtree_open = Number(after.own_open) + Number(after.kids_open) > 0 ? 1 : 0;
  const previous = readItem(ctx, ws, before.id);
  updateColumns(ctx, before.rid, { ...cols, parent_id: before.parent_id }, { subtree_open: after.subtree_open });
  writeItemBlobs(ctx, ws, item, previous);
  writeChatLinks(ctx, ws, item);
  if (before.title !== cols.title || before.preview !== cols.preview || previous?.body !== item.body) writeFts(ctx, before.rid, item, cols, true);
  addCountDelta(acc.counts, before, after);
  acc.touched.add(before.id);
  acc.sources.add(before.source_todo_id);
  if (before.parent_id) propagate(ctx, ws, before.parent_id, contributionDelta(ctx, before, after), now, acc);
  return after;
}

/** Validate and apply `set`/`unset` to a stored item. */
function applyPatch(stored, set, unset) {
  if (set !== undefined && !isPlainObject(set)) refuse('todo_invalid_patch');
  if (unset !== undefined && !Array.isArray(unset)) refuse('todo_invalid_patch');
  const s = set ?? {};
  const u = unset ?? [];
  if ('id' in s || u.includes('id')) refuse('todo_invalid_patch', { field: 'id' });
  for (const k of Object.keys(s)) if (FORBIDDEN_KEYS.has(k)) refuse('todo_invalid_patch', { field: k });
  const item = { ...stored, ...s };
  for (const k of u) delete item[k];
  return item;
}

/** CAS gate on `updated_at` (section 3.7): a present `expectedUpdatedAt` must equal the stored value. */
function assertCas(row, expected) {
  if (typeof expected === 'string' && expected !== '' && expected !== row.updated_at) {
    refuse('todo_cas', { id: row.id, currentUpdatedAt: row.updated_at });
  }
}

/**
 * Shared body of `patch` and `watcherCommand`. `parentId`/`position` in the payload reparent or reorder the
 * row in the same transaction (a move is a single-row update plus two O(depth) counter chains).
 */
function patchRow(ctx, p, opts = {}) {
  const ws = requireKey(p.ws, 'todo_invalid_workspace');
  const id = requireKey(p.id);
  const now = requireNow(p.now);
  const before = requireRow(ctx, ws, id);
  if (before.archived_at != null) refuse('todo_archived', { id });
  assertNotFrozen(ctx, ws, before);
  assertCas(before, p.expectedUpdatedAt);
  if (opts.claim) assertClaimable(ctx, ws, before);
  const stored = readItem(ctx, ws, id) ?? {};
  const set = { ...(p.set ?? {}) };
  const moveTo = 'parentId' in set ? text(set.parentId) : undefined;
  delete set.parentId;
  const position = p.position;
  const next = applyPatch(stored, set, p.unset);
  if (isPlainObject(p.appendChangelog)) {
    next.changelog = [...(Array.isArray(stored.changelog) ? stored.changelog : []), { ...p.appendChangelog, at: now }];
  }
  next.parentId = before.parent_id || stored.parentId;
  if (next.parentId === '' && stored.parentId === undefined) delete next.parentId;
  const structural = (moveTo !== undefined && moveTo !== before.parent_id) || isPlainObject(position);
  if (!structural && sameJson(stored, next)) return { noop: true, item: lightRow(before), changeSet: null };
  // `preserveUpdatedAt`: bookkeeping writes (chat links) that must not move the item's CAS token.
  if (p.preserveUpdatedAt !== true) next.updatedAt = now;
  const acc = changeSetBase({ id, statusBefore: before.status, planApprovedChanged: text(stored.plan?.approvedAt) !== text(next.plan?.approvedAt) });
  // Adding, changing or removing a tree proof changes the coverage of the whole subtree.
  if (hasTreeScopedEvidence(stored) || hasTreeScopedEvidence(next)) acc.treeScopes.add(id);
  let after = rewriteNode(ctx, ws, before, next, now, acc);
  let rootsDelta = 0;
  if (structural) {
    const target = moveTo !== undefined ? moveTo : before.parent_id;
    rootsDelta = moveNode(ctx, ws, getVisible(ctx, ws, id), target, position, now, acc);
    after = getVisible(ctx, ws, id);
  }
  acc.statusAfter = getVisible(ctx, ws, id).status;
  const changeSet = finish(ctx, ws, acc, now, rootsDelta);
  return { noop: false, item: lightRow(getVisible(ctx, ws, id)), changeSet, _after: after };
}

/**
 * Reparent/reorder one node inside its workspace: remove its contribution from the old ancestor chain,
 * update parent_id + order_key, add the contribution to the new chain. Returns the root-count delta.
 */
function moveNode(ctx, ws, row, targetParentId, position, now, acc) {
  const target = text(targetParentId);
  if (target) {
    if (target === row.id) refuse('todo_cycle', { id: row.id });
    const parent = requireRow(ctx, ws, target);
    if (parent.archived_at != null) refuse('todo_archived', { id: target });
    for (const a of [parent, ...ancestors(ctx, ws, parent)]) if (a.id === row.id) refuse('todo_cycle', { id: row.id, parentId: target });
    assertNotFrozen(ctx, ws, parent, row.frozen_by_job);
    if (depthOf(ctx, ws, parent) + 1 > ROW_MAX_DEPTH) refuse('todo_depth', { parentId: target });
  }
  const key = keyForPosition(ctx, ws, target, position, row.id);
  acc.touched.add(row.id);
  if (target === row.parent_id) {
    // Reorder inside the same group: one row, no counter changes.
    ctx.prepare('UPDATE todo SET order_key = ? WHERE rid = ?').run(key, row.rid);
    return 0;
  }
  if (row.parent_id) propagate(ctx, ws, row.parent_id, contributionDelta(ctx, row, null), now, acc);
  ctx.prepare('UPDATE todo SET parent_id = ?, order_key = ? WHERE rid = ?').run(target, key, row.rid);
  const blob = ctx.prepare("SELECT content FROM todo_blob WHERE ws = ? AND id = ? AND kind = 'extra'").get(ws, row.id);
  if (blob) {
    const value = JSON.parse(blob.content);
    if (target) { value.fields.parentId = target; if (!value.order.includes('parentId')) value.order.push('parentId'); }
    else if ('parentId' in value.fields) value.fields.parentId = '';
    writeBlob(ctx, ws, row.id, 'extra', value);
  }
  const moved = getVisible(ctx, ws, row.id);
  if (target) propagate(ctx, ws, target, contributionDelta(ctx, null, moved), now, acc);
  return (row.parent_id ? 0 : -1) + (target ? 0 : 1);
}

/** @param {any} ctx @param {Record<string, any>} p */
function opPatch(ctx, p) {
  const { _after, ...out } = patchRow(ctx, p);
  return out;
}

/** @param {any} ctx @param {Record<string, any>} p */
function opMove(ctx, p) {
  const ws = requireKey(p.ws, 'todo_invalid_workspace');
  const id = requireKey(p.id);
  const now = requireNow(p.now);
  const row = requireRow(ctx, ws, id);
  if (row.archived_at != null) refuse('todo_archived', { id });
  assertNotFrozen(ctx, ws, row);
  assertCas(row, p.expectedUpdatedAt);
  const acc = changeSetBase({ id, statusBefore: row.status });
  const rootsDelta = moveNode(ctx, ws, row, p.parentId ?? '', p.position, now, acc);
  acc.statusAfter = getVisible(ctx, ws, id).status;
  return { item: lightRow(getVisible(ctx, ws, id)), changeSet: finish(ctx, ws, acc, now, rootsDelta) };
}

/**
 * Pre-order walk of a subtree with a resumable cursor (a stack of `(parentId, lastKey, lastId)` frames,
 * at most depth deep). Consecutive leaf children are emitted from one indexed range read.
 *
 * @returns {{ rows: Record<string, any>[], cursor: any | null }}
 */
function walkSubtree(ctx, ws, rootId, cursor, limit, opts = {}) {
  const extra = opts.staged ? 't.staged_job_id = ?' : 't.staged_job_id IS NULL';
  const extraArgs = opts.staged ? [opts.staged] : [];
  let state = cursor ?? { rootDone: false, stack: [] };
  const rows = [];
  if (!state.rootDone) {
    const root = ctx.prepare(`SELECT t.* FROM todo t WHERE t.ws = ? AND t.id = ? AND ${extra}`).get(ws, rootId, ...extraArgs);
    if (!root) return { rows, cursor: null };
    rows.push(root);
    state = { rootDone: true, stack: [{ p: root.id, k: '', i: '' }] };
  }
  const stack = state.stack.map((f) => ({ ...f }));
  while (rows.length < limit && stack.length > 0) {
    const top = stack[stack.length - 1];
    const batch = ctx.prepare(`SELECT t.* FROM todo t WHERE t.ws = ? AND t.parent_id = ? AND ${extra}
      AND (t.order_key > ? OR (t.order_key = ? AND t.id > ?)) ORDER BY t.order_key, t.id LIMIT ?`)
      .all(ws, top.p, ...extraArgs, top.k, top.k, top.i, Math.max(1, limit - rows.length));
    if (batch.length === 0) { stack.pop(); continue; }
    for (const child of batch) {
      rows.push(child);
      top.k = child.order_key;
      top.i = child.id;
      if (childCount(child) > 0) { stack.push({ p: child.id, k: '', i: '' }); break; }
    }
  }
  return { rows, cursor: stack.length > 0 ? { rootDone: true, stack } : null };
}

/** Count subtree rows up to `cap + 1` (decides inline vs bulk job). */
function subtreeSizeUpTo(ctx, ws, rootId, cap) {
  return walkSubtree(ctx, ws, rootId, null, cap + 1).rows.length;
}

/** Remove one row and its satellite rows (blobs, links, FTS, targets). */
function deleteRowData(ctx, ws, row) {
  ctx.prepare('DELETE FROM todo_fts WHERE rowid = ?').run(row.rid);
  ctx.prepare('DELETE FROM todo_blob WHERE ws = ? AND id = ?').run(ws, row.id);
  ctx.prepare('DELETE FROM todo_chat_link WHERE ws = ? AND todo_id = ?').run(ws, row.id);
  ctx.prepare('DELETE FROM todo_material_ref WHERE ws = ? AND id = ?').run(ws, row.id);
  ctx.prepare('DELETE FROM todo_int_target WHERE ws = ? AND node_id = ?').run(ws, row.id);
  ctx.prepare('DELETE FROM todo WHERE rid = ?').run(row.rid);
}

/** @param {any} ctx @param {Record<string, any>} p */
function opDelete(ctx, p) {
  const ws = requireKey(p.ws, 'todo_invalid_workspace');
  const id = requireKey(p.id);
  const now = requireNow(p.now);
  const row = requireRow(ctx, ws, id);
  assertNotFrozen(ctx, ws, row);
  assertCas(row, p.expectedUpdatedAt);
  const { rows, cursor } = walkSubtree(ctx, ws, id, null, INLINE_ROW_LIMIT + 1);
  if (cursor || rows.length > INLINE_ROW_LIMIT) refuse('todo_subtree_too_large', { id, limit: INLINE_ROW_LIMIT });
  const acc = changeSetBase({ id, statusBefore: row.status, statusAfter: null });
  if (row.parent_id) propagate(ctx, ws, row.parent_id, contributionDelta(ctx, row, null), now, acc);
  for (const r of rows) { addCountDelta(acc.counts, r, null); acc.sources.add(r.source_todo_id); deleteRowData(ctx, ws, r); }
  const changeSet = finish(ctx, ws, acc, now, row.parent_id ? 0 : -1);
  return { removedIds: rows.map((r) => r.id), removed: lightRow(row), changeSet };
}

// ---------------------------------------------------------------------------------------------------------
// Review writes and watcher commands (section 3.7)
// ---------------------------------------------------------------------------------------------------------

/**
 * Review write: its own concurrency domain (legacy `applyTodoReviewToDoc` rules): a stored generation newer
 * than `expectedGeneration` is stale (`todo_review_generation`), an unchanged `decisionKey` is a no-op, and
 * `updated_at` never moves (review writes deliberately preserve the item revision).
 *
 * @param {any} ctx @param {Record<string, any>} p
 */
function opReviewWrite(ctx, p) {
  const ws = requireKey(p.ws, 'todo_invalid_workspace');
  const id = requireKey(p.id);
  const now = requireNow(p.now);
  const before = requireRow(ctx, ws, id);
  if (!isPlainObject(p.review)) refuse('todo_invalid_review');
  if (Number.isSafeInteger(p.expectedGeneration) && Number(before.review_generation) > p.expectedGeneration) {
    refuse('todo_review_generation', { id, currentGeneration: Number(before.review_generation) });
  }
  if (isKey(p.decisionKey) && p.decisionKey === before.review_decision_key) return { unchanged: true, item: lightRow(before), changeSet: null };
  const stored = readItem(ctx, ws, id) ?? {};
  const review = { ...p.review };
  if (!Number.isSafeInteger(review.generation)) {
    review.generation = Math.max(Number(before.review_generation), Number.isSafeInteger(p.expectedGeneration) ? p.expectedGeneration : 0) + 1;
  }
  if (isKey(p.decisionKey)) review.decisionKey = p.decisionKey;
  const next = { ...stored, review };
  const acc = changeSetBase({ id, statusBefore: before.status, statusAfter: before.status, review: true });
  rewriteNode(ctx, ws, before, next, now, acc);
  return { unchanged: false, item: lightRow(getVisible(ctx, ws, id)), changeSet: finish(ctx, ws, acc, now) };
}

/**
 * Todo side of a coupled watcher command: fence, CAS and (for a claim) claim-time revalidation of the leaf's
 * eligibility against authoritative rows inside this transaction; a stale eligibility is refused.
 *
 * @param {any} ctx @param {Record<string, any>} p
 */
function opWatcherCommand(ctx, p) {
  const { _after, ...out } = patchRow(ctx, p, { claim: p.claim === true });
  return out;
}

/** Claim-time validation (section 3.3): the row must still be a ready, unblocked leaf. */
function assertClaimable(ctx, ws, row) {
  if (row.status !== 'ready' || childCount(row) > 0) refuse('todo_not_ready', { id: row.id, status: row.status });
  if (row.awaiting_integration) refuse('todo_not_ready', { id: row.id, reason: 'awaiting_integration' });
  const memo = new Map();
  if (branchBlocked(ctx, ws, row, memo).blocked) refuse('todo_not_ready', { id: row.id, reason: 'blocked' });
}

// ---------------------------------------------------------------------------------------------------------
// Readiness (section 3.3): O(depth) walk over node-local facts
// ---------------------------------------------------------------------------------------------------------

/** @param {any} ctx @param {string} ws @param {Map<string, any>} memo @param {string} id */
function cachedRow(ctx, ws, memo, id) {
  if (!id) return undefined;
  if (!memo.has(id)) memo.set(id, getVisible(ctx, ws, id));
  return memo.get(id);
}

/** `isUnderFeedbackRoot` of lib/feedback-marker.js over rows. */
function underFeedbackRoot(ctx, ws, memo, row) {
  let cur = row;
  for (let depth = 0; cur && depth < 64; depth += 1) {
    if (!cur.parent_id && cur.feedback_marker) return true;
    cur = cur.parent_id ? cachedRow(ctx, ws, memo, cur.parent_id) : undefined;
  }
  return false;
}

/** `isFeedbackDerivedTodo` of lib/feedback-marker.js over rows. */
function feedbackDerived(ctx, ws, memo, row) {
  if (row.feedback_origin) return true;
  if (underFeedbackRoot(ctx, ws, memo, row)) return true;
  const seen = new Set();
  let cur = row;
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    if (cur.feedback_origin) return true;
    const source = cachedRow(ctx, ws, memo, cur.source_todo_id);
    if (source && (source.feedback_origin || underFeedbackRoot(ctx, ws, memo, source))) return true;
    cur = cachedRow(ctx, ws, memo, cur.parent_id);
  }
  return false;
}

/** `hasApprovedPlanOnNodeOrAncestor` of lib/todo-tree.js over rows. */
function approvedOnNodeOrAncestor(ctx, ws, memo, row) {
  if (feedbackDerived(ctx, ws, memo, row)) return Boolean(row.plan_approved_at);
  const seen = new Set();
  let cur = row;
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    if (cur.plan_approved_at) return true;
    cur = cachedRow(ctx, ws, memo, cur.parent_id);
  }
  return false;
}

/** True when an open sibling sorts before `row` (sequential rule), via the partial `subtree_open` index. */
function earlierOpenSibling(ctx, ws, row) {
  const ranges = [null, ...publishedJobs(ctx)];
  for (const job of ranges) {
    const hit = ctx.prepare(`SELECT 1 AS x FROM todo t WHERE t.ws = ? AND ${job === null ? 't.staged_job_id IS NULL' : 't.staged_job_id = ?'}
      AND t.parent_id = ? AND t.subtree_open = 1 AND (t.order_key < ? OR (t.order_key = ? AND t.id < ?)) AND t.id <> ?
      AND ${HIDE_MOVED} LIMIT 1`)
      .get(...[ws, ...(job === null ? [] : [job]), row.parent_id, row.order_key, row.order_key, row.id, row.id]);
    if (hit) return true;
  }
  return false;
}

/** Minimal item shape the scope matcher reads. @param {any} ctx @param {Record<string, any>} r */
function scopeItem(ctx, r) {
  const body = ctx.prepare("SELECT content FROM todo_blob WHERE ws = ? AND id = ? AND kind = 'body'").get(r.ws, r.id);
  const plan = ctx.prepare("SELECT content FROM todo_blob WHERE ws = ? AND id = ? AND kind = 'plan'").get(r.ws, r.id);
  const planValue = plan ? JSON.parse(plan.content) : undefined;
  return { id: r.id, parentId: r.parent_id, status: r.status, runMode: r.run_mode, body: body ? JSON.parse(body.content) : '', plan: planValue };
}

/**
 * Rows `collectTodoSubtreeScopePaths` reads for `root`: the root, and the children of every node whose own
 * scope is empty, not descending into closed children (the matcher skips them). Capped.
 */
function scopeClosure(ctx, ws, root, out, budget) {
  const queue = [root];
  while (queue.length > 0) {
    const node = queue.shift();
    const item = scopeItem(ctx, node);
    out.push(item);
    if (out.length > budget.cap) return false;
    if (node.status === 'done' || node.status === 'deferred') continue;
    if (collectTodoLeafScopePaths(item).length > 0) continue;
    const kids = ctx.prepare(`SELECT t.* FROM todo t WHERE t.ws = ? AND t.parent_id = ? AND ${VIS} LIMIT ?`).all(ws, node.id, budget.cap + 1);
    for (const k of kids) queue.push(k);
  }
  return true;
}

/**
 * Parallel scope collision (`isTodoBlockedByParallelSiblingScope`), evaluated by the existing matcher on the
 * bounded set of rows it reads: the candidate subtree and the subtrees of `doing` siblings. Above
 * SCOPE_ROW_CAP rows the candidate is treated as colliding (`capped`).
 */
function parallelScopeBlocked(ctx, ws, row, parent) {
  const doing = ctx.prepare(`SELECT t.* FROM todo t WHERE t.ws = ? AND t.status = 'doing' AND t.parent_id = ? AND t.id <> ? AND ${VIS} LIMIT ?`)
    .all(ws, parent.id, row.id, SCOPE_ROW_CAP + 1);
  if (doing.length === 0) return { blocked: false, capped: false };
  const budget = { cap: SCOPE_ROW_CAP };
  const items = [scopeItem(ctx, parent)];
  for (const r of [row, ...doing]) {
    if (!scopeClosure(ctx, ws, r, items, budget)) return { blocked: true, capped: true };
  }
  const index = new Map(items.map((i) => [i.id, i]));
  return { blocked: isTodoBlockedByParallelSiblingScope(items, index.get(row.id), index), capped: false };
}

/** `isTodoNodeBlocked` of lib/todo-tree.js over rows. */
function nodeBlocked(ctx, ws, memo, row) {
  if (row.blocked_reason) return { blocked: true, capped: false };
  if (!row.parent_id) return { blocked: false, capped: false };
  const parent = cachedRow(ctx, ws, memo, row.parent_id);
  if (!parent) return { blocked: false, capped: false };
  if (parent.has_plan && !approvedOnNodeOrAncestor(ctx, ws, memo, parent)) return { blocked: true, capped: false };
  if (!parent.parent_id && parent.feedback_marker) return { blocked: false, capped: false };
  if (parent.run_mode !== 'parallel') return { blocked: earlierOpenSibling(ctx, ws, row), capped: false };
  return parallelScopeBlocked(ctx, ws, row, parent);
}

/** Branch blocked = the node or any ancestor is node-blocked (O(depth) walk). */
function branchBlocked(ctx, ws, row, memo) {
  const seen = new Set();
  let cur = row;
  let capped = false;
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    memo.set(cur.id, cur);
    const verdict = nodeBlocked(ctx, ws, memo, cur);
    capped = capped || verdict.capped;
    if (verdict.blocked) return { blocked: true, capped };
    cur = cachedRow(ctx, ws, memo, cur.parent_id);
  }
  return { blocked: false, capped };
}

/**
 * Ready leaves (`listReadyTodoLeaves`): scans the partial index `status='ready' AND is_leaf=1` in
 * `(priority, id)` order with the O(depth) walk per candidate; bounded by `limit` results and
 * READY_VISIT_CAP visited candidates (`capped`). `rootId` limits results to one subtree.
 */
function queryReadyLeaves(ctx, p) {
  const ws = requireKey(p?.ws, 'todo_invalid_workspace');
  const limit = Math.min(Number.isSafeInteger(p.limit) && p.limit > 0 ? p.limit : 50, ROWS_PAGE_MAX);
  const rootId = text(p.rootId);
  const after = isPlainObject(p.cursor) ? p.cursor : null;
  const items = [];
  let visited = 0;
  let capped = false;
  let scopeCapped = false;
  let last = null;
  const memo = new Map();
  const ranges = [null, ...publishedJobs(ctx)];
  const pages = ranges.map((job) => ({ job, rows: [], done: false, after }));
  const fill = (pg) => {
    const rows = ctx.prepare(`SELECT t.* FROM todo t WHERE t.ws = ? AND ${pg.job === null ? 't.staged_job_id IS NULL' : 't.staged_job_id = ?'}
      AND t.status = 'ready' AND t.is_leaf = 1 AND ${HIDE_MOVED} ${pg.after ? 'AND (t.priority > ? OR (t.priority = ? AND t.id > ?))' : ''}
      ORDER BY t.priority, t.id LIMIT 64`).all(ws, ...(pg.job === null ? [] : [pg.job]), ...(pg.after ? [pg.after.p, pg.after.p, pg.after.id] : []));
    pg.rows = rows;
    pg.done = rows.length < 64;
    if (rows.length) pg.after = { p: rows[rows.length - 1].priority, id: rows[rows.length - 1].id };
  };
  for (const pg of pages) fill(pg);
  while (items.length < limit) {
    let best = null;
    for (const pg of pages) {
      if (pg.rows.length === 0 && !pg.done) fill(pg);
      const head = pg.rows[0];
      if (head && (!best || head.priority < best.row.priority || (head.priority === best.row.priority && head.id < best.row.id))) best = { pg, row: head };
    }
    if (!best) break;
    best.pg.rows.shift();
    const row = best.row;
    last = { p: row.priority, id: row.id };
    visited += 1;
    if (visited > READY_VISIT_CAP) { capped = true; break; }
    if (row.archived_at != null || row.awaiting_integration) continue;
    if (!row.parent_id && row.feedback_marker) continue;
    if (rootId && row.id !== rootId && !ancestors(ctx, ws, row).some((a) => a.id === rootId)) continue;
    const verdict = branchBlocked(ctx, ws, row, memo);
    scopeCapped = scopeCapped || verdict.capped;
    if (!verdict.blocked) items.push(lightRow(row));
  }
  const exhausted = pages.every((pg) => pg.done && pg.rows.length === 0);
  return { items, capped, scopeCapped, visited, nextCursor: !exhausted || capped ? last : null };
}

// ---------------------------------------------------------------------------------------------------------
// Bounded reads
// ---------------------------------------------------------------------------------------------------------

/** Point read by id or unique >=8-char prefix (the `(ws, id)` key serves the prefix range). */
function resolveRow(ctx, ws, idOrPrefix) {
  const exact = getVisible(ctx, ws, idOrPrefix);
  if (exact) return exact;
  if (idOrPrefix.length < 8) return undefined;
  const hits = ctx.prepare(`SELECT t.* FROM todo t WHERE t.ws = ? AND t.id >= ? AND t.id < ? AND ${VIS} ORDER BY t.id LIMIT 2`)
    .all(ws, idOrPrefix, `${idOrPrefix}￿`);
  if (hits.length > 1) refuse('todo_ambiguous_prefix', { prefix: idOrPrefix });
  return hits[0];
}

/** @param {any} ctx @param {Record<string, any>} p */
function queryGetRow(ctx, p) {
  const ws = requireKey(p?.ws, 'todo_invalid_workspace');
  const row = resolveRow(ctx, ws, requireKey(p.id));
  return row ? { row: lightRow(row) } : null;
}

/** Review aggregate of a container from its direct-child counters (`aggregateTodoReviewStates`). */
function reviewAggregate(row) {
  const code = {};
  const plan = {};
  for (const s of REVIEW_STATES) { code[s] = Number(row[`n_rc_${s}`]); plan[s] = Number(row[`n_rp_${s}`]); }
  return { source: 'children', code, plan, truncated: Number(row.n_review_truncated) > 0 };
}

/**
 * Display branch of a target key (`todoIntegrationTargetKey`): the branch itself for a legacy proof, the
 * branch of a single-repository proof, empty for several repositories (the list is the target).
 * @param {string} key
 */
function targetBranchOfKey(key) {
  if (!key.startsWith('repos:')) return key;
  const entries = key.slice('repos:'.length).split('|');
  if (entries.length !== 1) return '';
  // Repository ids are hex digests, so the first '@' ends the id; the branch itself may contain '@'.
  return entries[0].slice(entries[0].indexOf('@') + 1);
}

/** Integration aggregate of a container (`attachTodoIntegrationReadModels`, without tree-scope proofs). */
function integrationAggregate(ctx, row) {
  const required = Number(row.kids_required);
  const proven = Number(row.kids_proven);
  // Proven leaves without a target identity do not take part in the shared-target check.
  const targets = ctx.prepare("SELECT target FROM todo_int_target WHERE ws = ? AND node_id = ? AND n > 0 AND target <> '' ORDER BY target LIMIT 2")
    .all(row.ws, row.id).map((r) => r.target);
  const allSameTarget = targets.length <= 1;
  const state = required > 0 && proven === required && allSameTarget ? 'integrated'
    : proven > 0 ? 'partial'
      : Number(row.kids_awaiting) > 0 ? 'awaiting' : 'unconfirmed';
  const targetKey = targets.length === 1 ? targets[0] : '';
  return {
    state,
    detail: Number(row.kids_conflict) > 0 ? 'conflict' : Number(row.kids_rejected) > 0 ? 'rejected'
      // Every leaf is a no-code result: the container is settled like its leaves.
      : Number(row.kids_leaves) > 0 && required === 0 ? 'no_code_changes' : '',
    aggregate: { confirmed: proven, required, rejected: Number(row.kids_rejected), conflicts: Number(row.kids_conflict), missing: Math.max(0, required - proven) },
    targetBranch: targetBranchOfKey(targetKey),
    targetKey,
  };
}

// ---------------------------------------------------------------------------------------------------------
// Integration via follow-ups (`deriveIntegrationViaFollowers` in lib/todo-integration-read.js)
// ---------------------------------------------------------------------------------------------------------

/** Own details a source todo may have for its followers to settle it. */
const FOLLOWER_DERIVABLE_DETAILS = new Set(['', 'stale_evidence', 'proof_invalidated', 'legacy_confirmation']);
/** Same bound as the reference's derivation passes. */
const MAX_FOLLOWER_PASSES = 16;

/** Visible follow-ups of a source (`source_todo_id` = the source, never the source itself). */
function followersOf(ctx, ws, sourceId) {
  return ctx.prepare(`SELECT t.* FROM todo t WHERE t.ws = ? AND t.source_todo_id = ? AND t.id <> ? AND ${VIS} ORDER BY t.id`).all(ws, sourceId, sourceId);
}

/**
 * Current read summary of a follower as the reference's derivation sees it: a leaf's stored facts (derived
 * overlay included), a container's aggregate (a container's own follower derivation never feeds others).
 * @returns {{ state: string, detail: string, targetKey: string }}
 */
function followerFinal(ctx, row, cache) {
  /** @type {{ state: string, detail: string, targetKey: string }} */
  let final;
  if (childCount(row) > 0 && hasCurrentTreeProof(ctx, row.ws, row, cache)) {
    // The reference keeps a tree-proven container's own summary (its own evidence target).
    const own = summarizeTodoIntegration(readItem(ctx, row.ws, row.id) ?? { id: row.id });
    final = { state: own.state, detail: own.detail, targetKey: todoIntegrationTargetKey(own) };
  } else if (childCount(row) > 0) {
    const agg = integrationAggregate(ctx, row);
    final = { state: agg.state, detail: agg.detail, targetKey: agg.targetKey };
  } else {
    final = { state: row.integration_state, detail: row.integration_detail, targetKey: text(row.leaf_target) };
  }
  // A current ancestor tree proof covers the follower (`coverWithAncestorTreeProof`): integrated, target kept.
  if (coveredByTreeProof(ctx, row.ws, row, cache)) final = { ...final, state: 'integrated', detail: '' };
  return final;
}

/**
 * Integration a done source derives from its follow-ups, or null: at least one follower integrated and every
 * code-carrying follower (detail other than `no_code_changes`) integrated. `targetKey` is the shared target
 * of the integrated followers, or empty when they disagree or name none.
 *
 * @param {any} ctx @param {string} ws @param {Record<string, any>} source
 * @param {Record<string, any>} summary the source's current read summary (`state`, `detail`)
 * @param {Map<string, boolean>} [cache] tree-proof cache scoped to one command or read pass (no blob writes inside it)
 */
function deriveViaFollowers(ctx, ws, source, summary, cache) {
  if (source.status !== 'done' || summary.state !== 'unconfirmed' || !FOLLOWER_DERIVABLE_DETAILS.has(text(summary.detail))) return null;
  const followers = followersOf(ctx, ws, source.id);
  if (!followers.length) return null;
  const finals = followers.map((row) => ({ id: row.id, ...followerFinal(ctx, row, cache) }));
  const carrying = finals.filter((f) => f.detail !== 'no_code_changes');
  const integrated = carrying.filter((f) => f.state === 'integrated');
  if (!integrated.length || integrated.length !== carrying.length) return null;
  const keys = new Set(integrated.map((f) => f.targetKey).filter(Boolean));
  return { integratedVia: integrated.map((f) => f.id), targetKey: keys.size === 1 ? [...keys][0] : '' };
}

/**
 * Re-settle follower-derived integration after a command. `seeds` are the rows the command touched (and
 * the ancestors it propagated to); every source whose derivation can depend on them is collected
 * transitively (a source of any node on a changed chain, then that source's own chain, ...). Those sources
 * are reset to their own facts and the least fixpoint is rebuilt in Jacobi passes, like the reference, so a
 * cycle of follow-ups never keeps itself integrated once its real support is gone.
 *
 * @param {any} ctx @param {string} ws @param {Iterable<string>} seeds @param {string} now @param {ChangeSetAcc} acc
 */
function settleFollowerIntegration(ctx, ws, seeds, now, acc) {
  /** @type {Map<string, Record<string, any>>} */
  const sources = new Map();
  // Containers whose tree evidence (before or after the command) can cover followers below them.
  const treeScopes = new Set(acc.treeScopes ?? []);
  const scannedScopes = new Set();
  // No blob is written while settling, so one tree-proof cache serves the whole pass.
  /** @type {Map<string, boolean>} */
  const proofCache = new Map();
  const queue = [...new Set(seeds)].filter(Boolean);
  const walked = new Set();
  const consider = (id) => {
    if (!id || sources.has(id)) return;
    const row = getVisible(ctx, ws, id);
    if (!row) return;
    sources.set(id, row);
    queue.push(id);
  };
  while (queue.length) {
    const id = /** @type {string} */ (queue.pop());
    if (walked.has(id)) continue;
    // Walk up only until a node whose chain was already walked: seeds share their ancestor chains, so every
    // node is read once per command instead of once per seed below it.
    let cur = getVisible(ctx, ws, id);
    for (let depth = 0; cur && !walked.has(cur.id) && depth < 64; depth += 1) {
      walked.add(cur.id);
      consider(cur.id);
      consider(cur.source_todo_id);
      if (childCount(cur) > 0 && hasTreeScopedEvidence(readItem(ctx, ws, cur.id))) treeScopes.add(cur.id);
      cur = cur.parent_id && !walked.has(cur.parent_id) ? getVisible(ctx, ws, cur.parent_id) : null;
    }
    // A tree proof (or its removal) changes the coverage of every node below it, so the sources of followers
    // inside the subtree and the followed nodes inside it are re-derived too.
    for (const scope of treeScopes) {
      if (scannedScopes.has(scope)) continue;
      scannedScopes.add(scope);
      for (const r of subtreeFollowLinks(ctx, ws, scope)) {
        if (r.source_todo_id) consider(r.source_todo_id);
        if (Number(r.followed) === 1 || Number(r.integration_via) === 1) consider(r.id);
      }
    }
  }
  // Only rows that are followed (or still carry an overlay) can change.
  const candidates = [...sources.keys()].filter((id) => Number(sources.get(id)?.integration_via) === 1
    || ctx.prepare(`SELECT 1 AS x FROM todo t WHERE t.ws = ? AND t.source_todo_id = ? AND t.id <> ? AND ${VIS} LIMIT 1`).get(ws, id, id)).sort();
  if (!candidates.length) return;
  const apply = (before, cols) => {
    updateColumns(ctx, before.rid, cols);
    const after = { ...before, ...cols };
    if (before.parent_id) propagate(ctx, ws, before.parent_id, contributionDelta(ctx, before, after), now, acc);
  };
  // Reset: back to the row's own facts.
  for (const id of candidates) {
    const before = getVisible(ctx, ws, id);
    if (!before || Number(before.integration_via) !== 1) continue;
    const own = deriveColumns(readItem(ctx, ws, id) ?? { id, status: before.status }, { lenient: true });
    apply(before, {
      integration_state: own.integration_state, integration_detail: own.integration_detail, leaf_required: own.leaf_required,
      leaf_proven: own.leaf_proven, leaf_awaiting: own.leaf_awaiting, leaf_rejected: own.leaf_rejected, leaf_conflict: own.leaf_conflict,
      leaf_target: own.leaf_target, integration_via: 0,
    });
  }
  // Least fixpoint: each pass evaluates every candidate leaf against the previous pass, then applies.
  for (let pass = 0; pass < MAX_FOLLOWER_PASSES; pass += 1) {
    const derived = [];
    for (const id of candidates) {
      const row = getVisible(ctx, ws, id);
      if (!row || childCount(row) > 0 || Number(row.integration_via) === 1) continue;
      // A source covered by an ancestor tree proof already reads integrated; the reference never derives it.
      if (coveredByTreeProof(ctx, ws, row, proofCache)) continue;
      const via = deriveViaFollowers(ctx, ws, row, { state: row.integration_state, detail: row.integration_detail }, proofCache);
      if (via) derived.push({ id, via });
    }
    if (!derived.length) break;
    for (const { id, via } of derived) {
      const before = getVisible(ctx, ws, id);
      // A derived result keeps the own `required` (a no-scope record stays outside the count).
      apply(before, {
        integration_state: 'integrated', integration_detail: '', leaf_proven: Number(before.leaf_required) ? 1 : 0,
        leaf_awaiting: 0, leaf_rejected: 0, leaf_conflict: 0, leaf_target: via.targetKey, integration_via: 1,
      });
    }
  }
}

/** Full item (heavy fields included), dense sibling rank and derived aggregates. @param {any} ctx @param {Record<string, any>} p */
function queryDetail(ctx, p) {
  const ws = requireKey(p?.ws, 'todo_invalid_workspace');
  const row = resolveRow(ctx, ws, requireKey(p.id));
  if (!row) return null;
  const item = readItem(ctx, ws, row.id) ?? { id: row.id };
  if (item.status === undefined) item.status = row.status;
  const rank = siblingRank(ctx, ws, row);
  item.siblingIndex = rank.siblingIndex;
  if (row.archived_at != null) item.archivedAt = row.archived_at;
  const own = summarizeTodoIntegration(item);
  const kids = childCount(row);
  const treeProofCache = p.treeProofCache instanceof Map ? p.treeProofCache : undefined;
  /** @type {Record<string, any>} */
  let integration = own;
  if (kids > 0) {
    const { targetKey: _key, ...agg } = integrationAggregate(ctx, row);
    integration = { ...withoutRepositoryTarget(own), ...agg };
    // A container's own follower derivation is read-time only: it never feeds an aggregate.
    const via = deriveViaFollowers(ctx, ws, row, integration, treeProofCache);
    if (via) integration = { ...integration, state: 'integrated', detail: '', integratedVia: via.integratedVia, targetBranch: targetBranchOfKey(via.targetKey) };
  } else if (Number(row.integration_via) === 1) {
    const via = deriveViaFollowers(ctx, ws, row, own, treeProofCache);
    integration = {
      ...withoutRepositoryTarget(own), state: 'integrated', detail: '', integratedVia: via?.integratedVia ?? [],
      targetBranch: targetBranchOfKey(text(row.leaf_target)),
    };
  }
  if (kids > 0 && hasCurrentTreeProof(ctx, ws, row, treeProofCache)) {
    integration = { ...own, aggregate: { confirmed: 1, required: 1 } };
    const via = deriveViaFollowers(ctx, ws, row, integration, treeProofCache);
    if (via) integration = { ...integration, state: 'integrated', detail: '', integratedVia: via.integratedVia, targetBranch: targetBranchOfKey(via.targetKey) };
  }
  const coveredBy = coveredByTreeProof(ctx, ws, row, treeProofCache);
  if (coveredBy) integration = { ...integration, state: 'integrated', detail: '', coveredByTreeId: coveredBy };
  return {
    item,
    row: lightRow(row),
    approximate: rank.approximate,
    reviewAggregate: kids > 0 ? reviewAggregate(row) : null,
    integration,
  };
}

/** Own summary without its repository target, before a derived target replaces it. @param {Record<string, any>} summary */
function withoutRepositoryTarget(summary) {
  const { repositories: _repositories, repoFolder: _repoFolder, ...rest } = summary;
  return rest;
}

// ---------------------------------------------------------------------------------------------------------
// Tree-scope integration proofs: legacy v1 fingerprint and the versioned v2 fingerprint (section 3.3.1)
// ---------------------------------------------------------------------------------------------------------

/** `evidence.fingerprintVersion` of a proof re-stamped by the importer. */
export const TREE_FINGERPRINT_V2 = 2;
/** Evidence key holding the v2 tree fingerprint; `treeMaterialFingerprint` keeps the legacy v1 value. */
export const TREE_FINGERPRINT_V2_FIELD = 'treeFingerprintV2';
const TREE_FP_MODULUS = 1n << 256n;

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * v2 tree fingerprint over a plain item list (`id`, `parentId`, material fields):
 * `material_fp = H("todo-node-v2", id, parentId, own material)` and
 * `tree_fp = H("todo-tree-v2", material_fp, sum(child tree_fp) mod 2^256)`. Node and edge identity are part
 * of the hash (replacing, swapping or reparenting nodes changes it); the child combination is order-free,
 * so an incremental maintainer can update one child in O(1) per ancestor. Returns '' for an unknown root.
 *
 * @param {Array<Record<string, any>>} items @param {string} rootId
 */
export function fingerprintTodoTreeV2(items, rootId) {
  const rows = Array.isArray(items) ? items : [];
  const byId = new Map(rows.map((r) => [text(r?.id), r]));
  const children = new Map();
  for (const r of rows) {
    const pid = text(r?.parentId);
    if (pid) (children.get(pid) ?? children.set(pid, []).get(pid)).push(text(r?.id));
  }
  const root = text(rootId);
  if (!byId.has(root)) return '';
  /** @type {Map<string, string>} */
  const done = new Map();
  const visiting = new Set();
  // Iterative post-order: depth is bounded by the tree, not by the JS stack.
  const stack = [{ id: root, expanded: false }];
  while (stack.length) {
    const top = stack[stack.length - 1];
    if (!top.expanded) {
      top.expanded = true;
      visiting.add(top.id);
      for (const child of children.get(top.id) ?? []) if (!done.has(child) && !visiting.has(child)) stack.push({ id: child, expanded: false });
      continue;
    }
    stack.pop();
    visiting.delete(top.id);
    const node = byId.get(top.id);
    const materialFp = sha256Hex(JSON.stringify(['todo-node-v2', top.id, text(node?.parentId), fingerprintTodoMaterial(node)]));
    let sum = 0n;
    for (const child of children.get(top.id) ?? []) if (done.has(child)) sum = (sum + BigInt(`0x${done.get(child)}`)) % TREE_FP_MODULUS;
    done.set(top.id, sha256Hex(JSON.stringify(['todo-tree-v2', materialFp, sum.toString(16).padStart(64, '0')])));
  }
  return done.get(root) ?? '';
}

/** Whether an item carries tree-scoped integration evidence at all (current or not). */
function hasTreeScopedEvidence(item) {
  return text(item?.integration?.evidence?.scope) === 'tree';
}

/** The visible subtree of `rootId` as plain items (`parentId` from the rows), the root first. */
export function rowsSubtreeItems(ctx, ws, rootId) {
  const descendants = ctx.prepare(`WITH RECURSIVE tree(id) AS (
      SELECT ?
      UNION
      SELECT t.id FROM todo t JOIN tree ON t.parent_id = tree.id
      WHERE t.ws = ? AND ${VIS}
    )
    SELECT t.* FROM todo t JOIN tree ON tree.id = t.id
    WHERE t.ws = ? AND ${VIS}`).all(rootId, ws, ws);
  return descendants.map((descendant) => {
    const value = readItem(ctx, ws, descendant.id) ?? { id: descendant.id };
    value.id = descendant.id;
    if (descendant.parent_id) value.parentId = descendant.parent_id;
    else delete value.parentId;
    return value;
  });
}

/** Follow links of the visible subtree below `rootId` (the root excluded). */
function subtreeFollowLinks(ctx, ws, rootId) {
  return ctx.prepare(`WITH RECURSIVE tree(id) AS (
      SELECT t.id FROM todo t WHERE t.ws = ? AND t.parent_id = ? AND ${VIS}
      UNION
      SELECT t.id FROM todo t JOIN tree ON t.parent_id = tree.id
      WHERE t.ws = ? AND ${VIS}
    )
    SELECT t.id, t.source_todo_id, t.integration_via,
      EXISTS (SELECT 1 FROM todo f WHERE f.ws = t.ws AND f.source_todo_id = t.id AND f.id <> t.id) AS followed
    FROM todo t JOIN tree ON tree.id = t.id WHERE t.ws = ?`).all(ws, rootId, ws, ws);
}

/**
 * Whether the row carries a current whole-tree proof. A proof re-stamped by the importer
 * (`fingerprintVersion` 2) is compared with the v2 fingerprint of the current subtree only; an unversioned
 * (legacy) proof with the v1 algorithm. The optional cache is scoped to one pass that writes no blob (a
 * read-only verification or one settle pass); other callers omit it so reads reflect the current tree.
 * @param {any} ctx @param {string} ws @param {Record<string, any>} row
 * @param {Map<string, boolean>|undefined} cache
 */
function hasCurrentTreeProof(ctx, ws, row, cache) {
  if (cache?.has(row.id)) return cache.get(row.id);
  const item = readItem(ctx, ws, row.id) ?? { id: row.id };
  item.id = row.id;
  if (row.parent_id) item.parentId = row.parent_id;
  else delete item.parentId;
  const evidence = readCurrentTodoIntegrationEvidence(item.integration, item);
  if (evidence?.scope !== 'tree') {
    cache?.set(row.id, false);
    return false;
  }
  const items = rowsSubtreeItems(ctx, ws, row.id);
  const current = Number(evidence.fingerprintVersion) === TREE_FINGERPRINT_V2
    ? text(evidence[TREE_FINGERPRINT_V2_FIELD]) !== '' && evidence[TREE_FINGERPRINT_V2_FIELD] === fingerprintTodoTreeV2(items, row.id)
    : evidence.treeMaterialFingerprint === fingerprintTodoTree(items, row.id);
  cache?.set(row.id, current);
  return current;
}

/**
 * Import-time v1 -> v2 migration of tree proofs (section 3.3.1). Every tree-scope proof is first validated
 * with the legacy algorithm over the imported list exactly as the legacy read model does
 * (`attachTodoIntegrationReadModels`); a valid one is re-stamped with `fingerprintVersion` 2 and the v2
 * fingerprint of the stored subtree. An invalid (stale) proof stays unversioned and therefore stale. Stamps
 * already present in the input are never trusted: they are dropped and re-derived. The legacy
 * `treeMaterialFingerprint` is kept, so documents exported for rollback stay valid for the legacy readers
 * (`rowsDocumentItems` strips the v2 stamp).
 *
 * @param {any} ctx @param {string} ws @param {Array<Record<string, any>>} list the imported items, verbatim
 * @returns {{ checked: number, converted: number, stale: number }}
 */
function restampTreeProofsV2(ctx, ws, list) {
  let checked = 0;
  let converted = 0;
  for (const source of list) {
    const stored = readItem(ctx, ws, source.id);
    if (!stored || !hasTreeScopedEvidence(stored)) continue;
    const next = structuredClone(stored);
    const hadStamp = stripTreeFingerprintV2(next.integration.evidence);
    const evidence = readCurrentTodoIntegrationEvidence(source.integration, source);
    const validV1 = evidence?.scope === 'tree' && text(evidence.treeMaterialFingerprint) === fingerprintTodoTree(list, source.id);
    checked += 1;
    if (validV1) {
      const fp = fingerprintTodoTreeV2(rowsSubtreeItems(ctx, ws, source.id), source.id);
      next.integration.evidence.fingerprintVersion = TREE_FINGERPRINT_V2;
      next.integration.evidence[TREE_FINGERPRINT_V2_FIELD] = fp;
      converted += 1;
    }
    if (validV1 || hadStamp) writeItemBlobs(ctx, ws, next, stored);
  }
  return { checked, converted, stale: checked - converted };
}

/** Remove a v2 stamp from an evidence object in place; true when one was present. */
function stripTreeFingerprintV2(evidence) {
  if (!isPlainObject(evidence)) return false;
  const had = 'fingerprintVersion' in evidence || TREE_FINGERPRINT_V2_FIELD in evidence;
  delete evidence.fingerprintVersion;
  delete evidence[TREE_FINGERPRINT_V2_FIELD];
  return had;
}

/** Nearest ancestor whose whole-tree evidence still fingerprints the current subtree. */
function coveredByTreeProof(ctx, ws, row, cache) {
  const seen = new Set([row.id]);
  let parentId = row.parent_id;
  while (parentId && !seen.has(parentId)) {
    seen.add(parentId);
    const parent = getVisible(ctx, ws, parentId);
    if (!parent) break;
    if (hasCurrentTreeProof(ctx, ws, parent, cache)) return parent.id;
    parentId = parent.parent_id;
  }
  return '';
}

/**
 * K-way merge of keyset-ordered range reads: one range for normal rows (`staged_job_id IS NULL`) and one per
 * published staged-move job (section 3.3.2).
 *
 * @param {any} ctx
 * @param {(job: string | null) => Record<string, any>[]} readRange each call returns up to `limit + 1` rows in order
 * @param {(a: Record<string, any>, b: Record<string, any>) => number} compare
 * @param {number} limit
 */
function mergeRanges(ctx, readRange, compare, limit) {
  const lists = [null, ...publishedJobs(ctx)].map((job) => readRange(job));
  return lists.flat().sort(compare).slice(0, limit + 1);
}

/** @param {any} ctx @param {Record<string, any>} p */
function queryListChildren(ctx, p) {
  const ws = requireKey(p?.ws, 'todo_invalid_workspace');
  const parentId = text(p.parentId);
  const limit = Math.min(Number.isSafeInteger(p.limit) && p.limit > 0 ? p.limit : 50, ROWS_PAGE_MAX);
  const archived = p.archived === true ? 0 : 1;
  const c = isPlainObject(p.cursor) ? p.cursor : null;
  const rows = mergeRanges(ctx, (job) => ctx.prepare(`SELECT t.* FROM todo t WHERE t.ws = ? AND ${job === null ? 't.staged_job_id IS NULL' : 't.staged_job_id = ?'}
      AND t.parent_id = ? AND t.active = ? AND ${HIDE_MOVED} ${c ? 'AND (t.order_key > ? OR (t.order_key = ? AND t.id > ?))' : ''}
      ORDER BY t.order_key, t.id LIMIT ?`).all(ws, ...(job === null ? [] : [job]), parentId, archived, ...(c ? [c.k, c.k, c.id] : []), limit + 1),
  (a, b) => (a.order_key < b.order_key ? -1 : a.order_key > b.order_key ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0), limit);
  const page = rows.slice(0, limit);
  const lastRow = page[page.length - 1];
  return { items: page.map(lightRow), nextCursor: rows.length > limit ? { k: lastRow.order_key, id: lastRow.id } : null, revision: revisionOf(ctx, ws) };
}

const LIST_FILTERS = Object.freeze({
  status: 'status', reviewCode: 'review_code_state', reviewPlan: 'review_plan_state', integration: 'integration_state',
});

/** Keyset page sorted by `updated_at DESC, id` over the archive-aware indexes. @param {any} ctx @param {Record<string, any>} p */
function queryListPage(ctx, p) {
  const ws = requireKey(p?.ws, 'todo_invalid_workspace');
  const limit = Math.min(Number.isSafeInteger(p.limit) && p.limit > 0 ? p.limit : 50, ROWS_PAGE_MAX);
  const filter = isPlainObject(p.filter) ? p.filter : {};
  const where = [];
  const args = [];
  if (filter.archived === true) where.push('t.archived_at IS NOT NULL');
  else where.push('t.active = 1');
  for (const [k, col] of Object.entries(LIST_FILTERS)) {
    if (typeof filter[k] === 'string' && filter[k]) { where.push(`t.${col} = ?`); args.push(filter[k]); }
  }
  if (typeof filter.parentId === 'string') { where.push('t.parent_id = ?'); args.push(filter.parentId); }
  const c = isPlainObject(p.cursor) ? p.cursor : null;
  if (c) { where.push('(t.updated_at < ? OR (t.updated_at = ? AND t.id > ?))'); args.push(c.u, c.u, c.id); }
  const rows = mergeRanges(ctx, (job) => ctx.prepare(`SELECT t.* FROM todo t WHERE t.ws = ? AND ${job === null ? 't.staged_job_id IS NULL' : 't.staged_job_id = ?'}
      AND ${where.join(' AND ')} AND ${HIDE_MOVED} ORDER BY t.updated_at DESC, t.id LIMIT ?`).all(ws, ...(job === null ? [] : [job]), ...args, limit + 1),
  (a, b) => (a.updated_at > b.updated_at ? -1 : a.updated_at < b.updated_at ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0), limit);
  const page = rows.slice(0, limit);
  const lastRow = page[page.length - 1];
  return { items: page.map(lightRow), nextCursor: rows.length > limit ? { u: lastRow.updated_at, id: lastRow.id } : null, revision: revisionOf(ctx, ws) };
}

/** Maintained counters (section 3.4), O(dimensions). @param {any} ctx @param {Record<string, any>} p */
function queryCounts(ctx, p) {
  const ws = requireKey(p?.ws, 'todo_invalid_workspace');
  const out = {};
  for (const r of ctx.prepare('SELECT dim, key, n FROM workspace_counts WHERE ws = ? AND n <> 0').all(ws)) {
    (out[r.dim] ??= {})[r.key] = Number(r.n);
  }
  return { counts: out, revision: revisionOf(ctx, ws) };
}

/** FTS5 query text: every token as a quoted prefix term (no operators reach FTS5 from user input). */
function ftsQuery(raw) {
  const tokens = String(raw ?? '').normalize('NFKC').split(/[^\p{L}\p{N}_]+/u).filter(Boolean).slice(0, 16);
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"*`).join(' ');
}

/** FTS5 search over title + preview + body (section 3.1). Cursor = offset into the ranked hits. */
function querySearch(ctx, p) {
  const ws = requireKey(p?.ws, 'todo_invalid_workspace');
  const limit = Math.min(Number.isSafeInteger(p.limit) && p.limit > 0 ? p.limit : 50, ROWS_PAGE_MAX);
  const offset = Number.isSafeInteger(p.cursor?.offset) && p.cursor.offset >= 0 ? p.cursor.offset : 0;
  const q = ftsQuery(p.text);
  if (!q) return { items: [], nextCursor: null };
  const archived = p.archived === true;
  const rows = ctx.prepare(`SELECT t.* FROM todo_fts f JOIN todo t ON t.rid = f.rowid
    WHERE todo_fts MATCH ? AND t.ws = ? AND ${archived ? 't.archived_at IS NOT NULL' : 't.active = 1'} AND ${VIS}
    ORDER BY f.rank, t.rid LIMIT ? OFFSET ?`).all(q, ws, limit + 1, offset);
  return { items: rows.slice(0, limit).map(lightRow), nextCursor: rows.length > limit ? { offset: offset + limit } : null };
}

/** @param {any} ctx @param {string} ws */
function revisionOf(ctx, ws) {
  return Number(ctx.prepare('SELECT revision FROM workspace_meta WHERE ws = ?').get(ws)?.revision ?? 0);
}

/** @param {any} ctx @param {Record<string, any>} p */
function queryRevision(ctx, p) {
  const ws = requireKey(p?.ws, 'todo_invalid_workspace');
  const meta = ctx.prepare('SELECT revision, n_roots, park_root_id FROM workspace_meta WHERE ws = ?').get(ws);
  return { revision: Number(meta?.revision ?? 0), roots: Number(meta?.n_roots ?? 0), parkRootId: meta?.park_root_id ?? '' };
}

/** Resumable chunked subtree iterator (light rows, pre-order). @param {any} ctx @param {Record<string, any>} p */
function queryStreamSubtree(ctx, p) {
  const ws = requireKey(p?.ws, 'todo_invalid_workspace');
  const root = requireRow(ctx, ws, requireKey(p.rootId));
  const limit = Math.min(Number.isSafeInteger(p.limit) && p.limit > 0 ? p.limit : INLINE_ROW_LIMIT, INLINE_ROW_LIMIT);
  const { rows, cursor } = walkSubtree(ctx, ws, root.id, isPlainObject(p.cursor) ? p.cursor : null, limit);
  return { items: rows.map(lightRow), cursor };
}

/**
 * Bounded neighbourhood of one row for callers that still decide on a small item set (watcher commands):
 * the item, its ancestors and up to ROWS_PAGE_MAX direct children, full items.
 */
function queryClosure(ctx, p) {
  const ws = requireKey(p?.ws, 'todo_invalid_workspace');
  const row = requireRow(ctx, ws, requireKey(p.id));
  const rows = [...ancestors(ctx, ws, row).reverse(), row,
    ...ctx.prepare(`SELECT t.* FROM todo t WHERE t.ws = ? AND t.parent_id = ? AND t.staged_job_id IS NULL ORDER BY t.order_key, t.id LIMIT ?`).all(ws, row.id, ROWS_PAGE_MAX)];
  return { items: rows.map((r) => ({ ...(readItem(ctx, ws, r.id) ?? {}), id: r.id, status: r.status, updatedAt: r.updated_at, ...(r.parent_id ? { parentId: r.parent_id } : {}) })), partial: true };
}

// ---------------------------------------------------------------------------------------------------------
// Repository-contract reads (the JSON `TodoRepository` contract served from rows, all work in the worker)
// ---------------------------------------------------------------------------------------------------------

/** Rows scanned per keyset batch by the contract reads. */
const CONTRACT_SCAN_BATCH = 256;

/**
 * Contract item of one row: the stored item with the structural fields taken from the row (`parentId`,
 * dense `siblingIndex`, rolled-up `status`, `archivedAt`), exactly what the JSON backend holds in memory.
 * @param {any} ctx @param {string} ws @param {Record<string, any>} row
 */
function contractItem(ctx, ws, row, fields = null) {
  const item = readItem(ctx, ws, row.id, fields) ?? {};
  item.id = row.id;
  if (row.parent_id) item.parentId = row.parent_id;
  else delete item.parentId;
  // The column holds the rolled-up container status (the JSON loader derives the same value).
  item.status = row.status;
  const rank = siblingRank(ctx, ws, row);
  if (rank.siblingIndex !== null) item.siblingIndex = rank.siblingIndex;
  if (row.archived_at != null) item.archivedAt = row.archived_at;
  return item;
}

/** Contract light row of one row (same shape as the JSON repository rows). */
function contractLightRow(ctx, ws, row) {
  return toContractLightRow(contractItem(ctx, ws, row), childCount(row), { code: row.review_code_state, plan: row.review_plan_state });
}

/** `{ raw, integrationSummary, isContainer }` entry of the MCP read models. */
function contractEntry(ctx, ws, row) {
  const detail = queryDetail(ctx, { ws, id: row.id });
  return { raw: contractItem(ctx, ws, row), integrationSummary: detail?.integration ?? {}, isContainer: childCount(row) > 0 };
}

/**
 * SQL predicate of a normalised page filter (status, code/plan review state, parent). The `q` filter and
 * the `other` review subject are evaluated per row in `contractRowMatches`.
 * @param {ReturnType<typeof normalizeTodoPageFilter>} f
 */
function contractWhere(f) {
  const where = ['t.active = 1', VIS];
  const args = [];
  if (f.statuses) {
    where.push('t.status IN (SELECT value FROM json_each(?))');
    args.push(JSON.stringify(f.statuses));
  }
  if (f.reviewState && f.reviewSubject === 'code') { where.push('t.review_code_state = ?'); args.push(f.reviewState); }
  if (f.reviewState && f.reviewSubject === 'plan') { where.push('t.review_plan_state = ?'); args.push(f.reviewState); }
  if (f.parentId !== null) { where.push('t.parent_id = ?'); args.push(f.parentId === 'root' ? '' : f.parentId); }
  return { where, args };
}

/** Row-level part of the page filter. @param {any} ctx @param {string} ws @param {ReturnType<typeof normalizeTodoPageFilter>} f */
function contractRowMatches(ctx, ws, f, row) {
  if (f.statuses && !f.statuses.includes(row.status)) return false;
  if (f.reviewState) {
    const state = f.reviewSubject === 'code' ? row.review_code_state
      : f.reviewSubject === 'plan' ? row.review_plan_state
        : reviewState(readItem(ctx, ws, row.id), f.reviewSubject);
    if (state !== f.reviewState) return false;
  }
  if (f.parentId !== null && row.parent_id !== (f.parentId === 'root' ? '' : f.parentId)) return false;
  if (f.q && !todoPageHaystack(row.title, todoPreviewOf(row.preview)).includes(f.q)) return false;
  return true;
}

/**
 * Global tree pre-order walk (roots are the children of `''`) from a resumable stack cursor. `visit`
 * returns false to stop; the stack passed to it is already advanced past the visited row.
 * @param {any} ctx @param {string} ws @param {{ p: string, k: string, i: string }[]} stack
 * @param {(row: Record<string, any>, stack: { p: string, k: string, i: string }[]) => boolean} visit
 */
function walkTreeOrder(ctx, ws, stack, visit) {
  const children = ctx.prepare(`SELECT t.* FROM todo t WHERE t.ws = ? AND t.parent_id = ? AND t.active = 1 AND ${VIS}
    AND (t.order_key > ? OR (t.order_key = ? AND t.id > ?)) ORDER BY t.order_key, t.id LIMIT ?`);
  while (stack.length > 0) {
    const top = stack[stack.length - 1];
    const batch = children.all(ws, top.p, top.k, top.k, top.i, CONTRACT_SCAN_BATCH);
    if (batch.length === 0) { stack.pop(); continue; }
    for (const row of batch) {
      top.k = row.order_key;
      top.i = row.id;
      const container = childCount(row) > 0;
      if (container) stack.push({ p: row.id, k: '', i: '' });
      if (!visit(row, stack)) return;
      // Descend first: the pushed frame is now the top of the stack.
      if (container) break;
    }
  }
}

/**
 * `listPage` of the repository contract: filters (comma-separated status, `review` subject:state,
 * `parentId` incl. 'root', `q` over title + preview) and both sorts (`updated` = updatedAt DESC, id DESC;
 * `tree` = global pre-order by sibling order). Returns contract light rows and a worker cursor the
 * adapter wraps into an opaque, filter-bound string.
 * @param {any} ctx @param {Record<string, any>} p
 */
function queryContractPage(ctx, p) {
  const ws = requireKey(p?.ws, 'todo_invalid_workspace');
  const limit = clampTodoPageLimit(p.limit);
  const f = normalizeTodoPageFilter(isPlainObject(p.filter) ? p.filter : {});
  const sort = p.sort === 'tree' ? 'tree' : 'updated';
  const cursor = isPlainObject(p.cursor) ? p.cursor : null;
  /** @type {Record<string, any>[]} */
  const picked = [];
  let nextCursor = null;
  let hasMore = false;
  if (sort === 'tree' && f.parentId === null) {
    const stack = Array.isArray(cursor?.s) ? cursor.s.map((fr) => ({ p: text(fr?.p), k: text(fr?.k), i: text(fr?.i) })) : [{ p: '', k: '', i: '' }];
    walkTreeOrder(ctx, ws, stack, (row, state) => {
      if (!contractRowMatches(ctx, ws, f, row)) return true;
      if (picked.length === limit) { hasMore = true; return false; }
      picked.push(row);
      if (picked.length === limit) nextCursor = { s: state.map((fr) => ({ ...fr })) };
      return true;
    });
  } else {
    const { where, args } = contractWhere(f);
    const tree = sort === 'tree';
    let after = cursor;
    for (;;) {
      const keyset = after
        ? (tree ? ['(t.order_key > ? OR (t.order_key = ? AND t.id > ?))', [after.k, after.k, after.id]]
          : ['(t.updated_at < ? OR (t.updated_at = ? AND t.id < ?))', [after.u, after.u, after.id]])
        : null;
      const batch = ctx.prepare(`SELECT t.* FROM todo t WHERE t.ws = ? AND ${[...where, ...(keyset ? [keyset[0]] : [])].join(' AND ')}
        ORDER BY ${tree ? 't.order_key, t.id' : 't.updated_at DESC, t.id DESC'} LIMIT ?`)
        .all(ws, ...args, ...(keyset ? keyset[1] : []), CONTRACT_SCAN_BATCH);
      for (const row of batch) {
        if (!contractRowMatches(ctx, ws, f, row)) continue;
        if (picked.length === limit) { hasMore = true; break; }
        picked.push(row);
      }
      if (hasMore || batch.length < CONTRACT_SCAN_BATCH) break;
      const last = batch[batch.length - 1];
      after = tree ? { k: last.order_key, id: last.id } : { u: last.updated_at, id: last.id };
    }
    const last = picked[picked.length - 1];
    if (hasMore && last) nextCursor = tree ? { k: last.order_key, id: last.id } : { u: last.updated_at, id: last.id };
  }
  return { items: picked.map((row) => contractLightRow(ctx, ws, row)), nextCursor: hasMore ? nextCursor : null, revision: revisionOf(ctx, ws) };
}

/**
 * Counters of the contract (`{ byStatus, byReviewCode, total }`): maintained counters when the filter is
 * empty or status-only, otherwise one worker-side pass over the filtered rows.
 * @param {any} ctx @param {Record<string, any>} p
 */
function queryContractCounts(ctx, p) {
  const ws = requireKey(p?.ws, 'todo_invalid_workspace');
  const f = normalizeTodoPageFilter(isPlainObject(p.filter) ? p.filter : {});
  /** @type {Record<string, number>} */
  const byStatus = {};
  /** @type {Record<string, number>} */
  const byReviewCode = {};
  let total = 0;
  if (!f.reviewState && f.parentId === null && !f.q) {
    for (const r of ctx.prepare("SELECT key, n FROM workspace_counts WHERE ws = ? AND dim = 'status_x_review_code' AND n <> 0").all(ws)) {
      const [status, review] = String(r.key).split('|');
      if (f.statuses && !f.statuses.includes(status)) continue;
      const n = Number(r.n);
      byStatus[status] = (byStatus[status] || 0) + n;
      byReviewCode[review] = (byReviewCode[review] || 0) + n;
      total += n;
    }
    return { byStatus, byReviewCode, total, revision: revisionOf(ctx, ws) };
  }
  const { where, args } = contractWhere(f);
  let after = null;
  for (;;) {
    const batch = ctx.prepare(`SELECT t.* FROM todo t WHERE t.ws = ? AND ${[...where, ...(after ? ['t.rid > ?'] : [])].join(' AND ')}
      ORDER BY t.rid LIMIT ?`).all(ws, ...args, ...(after ? [after] : []), CONTRACT_SCAN_BATCH);
    for (const row of batch) {
      if (!contractRowMatches(ctx, ws, f, row)) continue;
      total += 1;
      byStatus[row.status] = (byStatus[row.status] || 0) + 1;
      byReviewCode[row.review_code_state] = (byReviewCode[row.review_code_state] || 0) + 1;
    }
    if (batch.length < CONTRACT_SCAN_BATCH) break;
    after = batch[batch.length - 1].rid;
  }
  return { byStatus, byReviewCode, total, revision: revisionOf(ctx, ws) };
}

/**
 * `listWindow` of the MCP `todo_list` contract: rows in creation order (rid) matching exact status, review
 * state (a container never matches a review filter), derived integration state and a `title body`
 * substring; returns the window entries and the exact filtered total. Integration is derived only for rows
 * that passed the cheaper predicates.
 * @param {any} ctx @param {Record<string, any>} p
 */
function queryContractWindow(ctx, p) {
  const ws = requireKey(p?.ws, 'todo_invalid_workspace');
  const filter = isPlainObject(p.filter) ? p.filter : {};
  const offset = Math.max(0, Math.floor(Number(p.offset) || 0));
  const limit = Math.max(0, Math.floor(Number(p.limit) || 0));
  const status = text(filter.status);
  const reviewFilter = isPlainObject(filter.review) ? filter.review : {};
  const wantedReview = text(reviewFilter.state).toLowerCase();
  const reviewSubject = text(reviewFilter.subject) || 'code';
  const integration = text(filter.integration);
  const needle = typeof filter.text === 'string' ? filter.text : '';
  const where = ['t.active = 1', VIS];
  const args = [];
  if (status) { where.push('t.status = ?'); args.push(status); }
  const entries = [];
  let total = 0;
  let after = null;
  for (;;) {
    const batch = ctx.prepare(`SELECT t.* FROM todo t WHERE t.ws = ? AND ${[...where, ...(after ? ['t.rid > ?'] : [])].join(' AND ')}
      ORDER BY t.rid LIMIT ?`).all(ws, ...args, ...(after ? [after] : []), CONTRACT_SCAN_BATCH);
    for (const row of batch) {
      const isContainer = childCount(row) > 0;
      if (wantedReview) {
        if (isContainer) continue;
        const state = reviewSubject === 'code' ? row.review_code_state
          : reviewSubject === 'plan' ? row.review_plan_state
            : reviewState(readItem(ctx, ws, row.id), reviewSubject);
        if (state !== wantedReview) continue;
      }
      if (needle) {
        const item = readItem(ctx, ws, row.id) ?? {};
        if (!`${item.title || ''} ${item.body || ''}`.toLowerCase().includes(needle)) continue;
      }
      /** @type {Record<string, any> | null} */
      let summary = null;
      if (integration) {
        summary = queryDetail(ctx, { ws, id: row.id })?.integration ?? {};
        if (!todoIntegrationMatchesFilter(summary, integration)) continue;
      }
      if (total >= offset && entries.length < limit) {
        entries.push({
          raw: contractItem(ctx, ws, row),
          integrationSummary: summary ?? queryDetail(ctx, { ws, id: row.id })?.integration ?? {},
          isContainer,
        });
      }
      total += 1;
    }
    if (batch.length < CONTRACT_SCAN_BATCH) break;
    after = batch[batch.length - 1].rid;
  }
  return { entries, total, revision: revisionOf(ctx, ws) };
}

/**
 * Exact id or unique prefix (>= 8 chars, optionally case-insensitive) without throwing on ambiguity: an
 * ambiguous prefix returns its candidates (capped) as contract items.
 * @param {any} ctx @param {Record<string, any>} p
 */
function queryContractResolve(ctx, p) {
  const ws = requireKey(p?.ws, 'todo_invalid_workspace');
  const wanted = text(p.id);
  if (!wanted) return { item: null, matches: [] };
  const exact = getVisible(ctx, ws, wanted);
  if (exact) return { item: contractItem(ctx, ws, exact), matches: [] };
  if (wanted.length < 8) return { item: null, matches: [] };
  const hits = p.ignoreCase === true
    ? ctx.prepare(`SELECT t.* FROM todo t WHERE t.ws = ? AND substr(lower(t.id), 1, ?) = ? AND t.active = 1 AND ${VIS} ORDER BY t.rid LIMIT ?`)
      .all(ws, wanted.length, wanted.toLowerCase(), ROWS_PAGE_MAX)
    : ctx.prepare(`SELECT t.* FROM todo t WHERE t.ws = ? AND t.id >= ? AND t.id < ? AND t.active = 1 AND ${VIS} ORDER BY t.rid LIMIT ?`)
      .all(ws, wanted, `${wanted}￿`, ROWS_PAGE_MAX);
  const items = hits.map((row) => contractItem(ctx, ws, row));
  return items.length === 1 ? { item: items[0], matches: [] } : { item: null, matches: items };
}

/**
 * Neighbours of one todo for `todo_show`: the item, ALL direct children (sibling order, paged through the
 * keyset internally) and every follow-up (`sourceTodoId` back-reference, creation order).
 * @param {any} ctx @param {Record<string, any>} p
 */
function queryContractNeighbours(ctx, p) {
  const ws = requireKey(p?.ws, 'todo_invalid_workspace');
  const self = getVisible(ctx, ws, text(p.id));
  if (!self) return null;
  const children = [];
  let after = null;
  for (;;) {
    const batch = ctx.prepare(`SELECT t.* FROM todo t WHERE t.ws = ? AND t.parent_id = ? AND t.active = 1 AND ${VIS}
      ${after ? 'AND (t.order_key > ? OR (t.order_key = ? AND t.id > ?))' : ''} ORDER BY t.order_key, t.id LIMIT ?`)
      .all(ws, self.id, ...(after ? [after.k, after.k, after.id] : []), CONTRACT_SCAN_BATCH);
    for (const row of batch) children.push(contractEntry(ctx, ws, row));
    if (batch.length < CONTRACT_SCAN_BATCH) break;
    const last = batch[batch.length - 1];
    after = { k: last.order_key, id: last.id };
  }
  const followUps = ctx.prepare(`SELECT t.* FROM todo t WHERE t.ws = ? AND t.source_todo_id = ? AND t.id <> ? AND t.active = 1 AND ${VIS} ORDER BY t.rid`)
    .all(ws, self.id, self.id).map((row) => contractEntry(ctx, ws, row));
  return { self: contractEntry(ctx, ws, self), children, followUps, revision: revisionOf(ctx, ws) };
}

/**
 * Rows the plan-gate / execution-state logic reads for `ids`: each row, its ancestors, one child of every
 * chain node (container check) and the `sourceTodoId` row of every chain node with its ancestors.
 * @param {any} ctx @param {Record<string, any>} p
 */
function queryContractGateClosure(ctx, p) {
  const ws = requireKey(p?.ws, 'todo_invalid_workspace');
  const ids = Array.isArray(p.ids) ? p.ids.map(text).filter(Boolean) : [];
  /** @type {Map<string, Record<string, any>>} */
  const picked = new Map();
  const firstChild = ctx.prepare(`SELECT t.* FROM todo t WHERE t.ws = ? AND t.parent_id = ? AND ${VIS} ORDER BY t.order_key, t.id LIMIT 1`);
  const addChain = (/** @type {string} */ start, /** @type {boolean} */ withExtras) => {
    const seen = new Set();
    let cur = getVisible(ctx, ws, start);
    while (cur && !seen.has(cur.id) && seen.size < 64) {
      seen.add(cur.id);
      if (!picked.has(cur.id)) picked.set(cur.id, cur);
      if (withExtras) {
        const child = firstChild.get(ws, cur.id);
        if (child && !picked.has(child.id)) picked.set(child.id, child);
        const source = text(cur.source_todo_id);
        if (source && source !== cur.id) addChain(source, false);
      }
      cur = cur.parent_id ? getVisible(ctx, ws, cur.parent_id) : undefined;
    }
  };
  for (const id of ids) addChain(id, true);
  return { items: [...picked.values()].sort((a, b) => a.rid - b.rid).map((row) => contractItem(ctx, ws, row)) };
}

/**
 * Point read of the contract: the detail of one row plus, when `closure` is set, the raw items a read
 * model enrichment can depend on (the item, its subtree, its ancestors and the whole subtree of any
 * ancestor holding tree-scoped integration evidence). Ambiguous prefixes are refused (`AMBIGUOUS`).
 * `project: 'widget'` reads only the blob kinds of the widget source row and returns projected rows
 * (lib/todo-widget-source-row.js), so heavy fields never leave the worker.
 * @param {any} ctx @param {Record<string, any>} p
 */
function queryContractDetail(ctx, p) {
  const ws = requireKey(p?.ws, 'todo_invalid_workspace');
  const project = todoDetailProjection(p.project);
  const row = resolveRow(ctx, ws, requireKey(p.id));
  if (!row) return null;
  const detail = queryDetail(ctx, { ws, id: row.id });
  /** @param {Record<string, any>} r */
  const read = (r) => (project ? toTodoWidgetSourceRow(contractItem(ctx, ws, r, todoWidgetSourceFields(!r.parent_id))) : contractItem(ctx, ws, r));
  const item = read(row);
  // A projected item has no preview source: the light row is only served for full reads (`getRow`).
  const light = project ? null : toContractLightRow(item, childCount(row), { code: row.review_code_state, plan: row.review_plan_state });
  if (p.closure !== true) return { item, light, integration: detail?.integration ?? {}, reviewAggregate: detail?.reviewAggregate ?? null };
  /** @type {Map<string, Record<string, any>>} */
  const closure = new Map();
  const addSubtree = (/** @type {Record<string, any>} */ root) => {
    let cursor = null;
    do {
      const chunk = walkSubtree(ctx, ws, root.id, cursor, INLINE_ROW_LIMIT);
      for (const r of chunk.rows) if (!closure.has(r.id)) closure.set(r.id, r);
      cursor = chunk.cursor;
    } while (cursor);
  };
  addSubtree(row);
  for (const ancestor of ancestors(ctx, ws, row)) {
    const ancestorItem = readItem(ctx, ws, ancestor.id, ['integration']);
    if (text(ancestorItem?.integration?.evidence?.scope) === 'tree') addSubtree(ancestor);
    else if (!closure.has(ancestor.id)) closure.set(ancestor.id, ancestor);
  }
  const items = [...closure.values()].map((r) => (r.id === row.id ? { ...item } : read(r)));
  return { item, light, integration: detail?.integration ?? {}, reviewAggregate: detail?.reviewAggregate ?? null, closure: items };
}

// ---------------------------------------------------------------------------------------------------------
// Archive / restore / cross-workspace move: inline up to INLINE_ROW_LIMIT, otherwise fenced bulk jobs
// ---------------------------------------------------------------------------------------------------------

/** Archive or restore one chunk of rows (archived rows keep counting toward their parent's roll-up). */
function setArchived(ctx, ws, rows, archivedAt, acc) {
  for (const r of rows) {
    if ((r.archived_at == null) === (archivedAt == null)) continue;
    ctx.prepare('UPDATE todo SET archived_at = ? WHERE rid = ?').run(archivedAt, r.rid);
    addCountDelta(acc.counts, r, { ...r, archived_at: archivedAt });
  }
}

/** @param {any} ctx @param {string} ws @param {Record<string, any>} root @param {'archive'|'restore'} kind */
function assertArchivable(ctx, ws, root, kind) {
  if (kind === 'archive') {
    if (root.archived_at != null) refuse('todo_archived', { id: root.id });
    // Only a whole done subtree may be archived; a done container implies done descendants (roll-up invariant).
    if (root.status !== 'done') refuse('todo_archive_not_done', { id: root.id, status: root.status });
  } else {
    if (root.archived_at == null) refuse('todo_not_archived', { id: root.id });
    const parent = root.parent_id ? getVisible(ctx, ws, root.parent_id) : null;
    if (parent && parent.archived_at != null) refuse('todo_archived', { id: parent.id, reason: 'parent_archived' });
  }
}

/** Start a fenced bulk job: journal row + fence on the subtree root. */
function startJob(ctx, p, kind, ws, root, extra = {}) {
  const jobId = requireKey(p.jobId, 'todo_job_id_required');
  if (ctx.prepare('SELECT 1 AS x FROM todo_bulk_job WHERE job_id = ?').get(jobId)) refuse('todo_job_exists', { jobId });
  assertNotFrozen(ctx, ws, root);
  ctx.prepare('UPDATE todo SET frozen_by_job = ? WHERE rid = ?').run(jobId, root.rid);
  ctx.prepare(`INSERT INTO todo_bulk_job (job_id, ws, kind, root_id, target_ws, target_parent_id, state, cursor_json, stamp, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'running', 'null', ?, ?, ?)`).run(jobId, ws, kind, root.id, extra.targetWs ?? '', extra.targetParentId ?? '', p.now, p.now, p.now);
  return { job: jobSummary(ctx, jobId) };
}

/** @param {any} ctx @param {string} jobId */
function jobSummary(ctx, jobId) {
  const j = ctx.prepare('SELECT * FROM todo_bulk_job WHERE job_id = ?').get(jobId);
  return j ? { jobId: j.job_id, ws: j.ws, kind: j.kind, rootId: j.root_id, targetWs: j.target_ws, targetParentId: j.target_parent_id, state: j.state, processed: Number(j.processed) } : null;
}

/** @param {any} ctx @param {Record<string, any>} p @param {'archive'|'restore'} kind */
function opArchiveOrRestore(ctx, p, kind) {
  const ws = requireKey(p.ws, 'todo_invalid_workspace');
  const id = requireKey(p.id);
  const now = requireNow(p.now);
  const root = requireRow(ctx, ws, id);
  assertArchivable(ctx, ws, root, kind);
  assertCas(root, p.expectedUpdatedAt);
  if (p.forceJob === true || subtreeSizeUpTo(ctx, ws, id, INLINE_ROW_LIMIT) > INLINE_ROW_LIMIT) return { inline: false, ...startJob(ctx, p, kind, ws, root) };
  assertNotFrozen(ctx, ws, root);
  const { rows } = walkSubtree(ctx, ws, id, null, INLINE_ROW_LIMIT + 1);
  const acc = changeSetBase({ id, statusBefore: root.status, statusAfter: root.status });
  setArchived(ctx, ws, rows, kind === 'archive' ? now : null, acc);
  return { inline: true, count: rows.length, changeSet: finish(ctx, ws, acc, now) };
}

/** In-workspace reparent through the job protocol (fence + journal); the move itself is O(depth). */
function opReparentJob(ctx, p) {
  const ws = requireKey(p.ws, 'todo_invalid_workspace');
  requireNow(p.now);
  const root = requireRow(ctx, ws, requireKey(p.id));
  assertCas(root, p.expectedUpdatedAt);
  return startJob(ctx, p, 'reparent', ws, root, { targetParentId: text(p.parentId) });
}

/**
 * Cross-workspace move. Up to INLINE_ROW_LIMIT rows: one transaction (copy, attach, delete). Larger: a staged
 * job (fence source first, copy with `staged_job_id`, stamp sources with `pending_move_job`, publish through
 * `todo_published_job` in one small transaction, then chunked cleanup).
 */
function opMoveWorkspace(ctx, p) {
  const from = requireKey(p.sourceWs, 'todo_invalid_workspace');
  const to = requireKey(p.targetWs, 'todo_invalid_workspace');
  if (from === to) refuse('todo_invalid_move');
  const now = requireNow(p.now);
  const root = requireRow(ctx, from, requireKey(p.id));
  if (root.archived_at != null) refuse('todo_archived', { id: root.id });
  assertCas(root, p.expectedUpdatedAt);
  const targetParentId = text(p.targetParentId);
  if (targetParentId) requireRow(ctx, to, targetParentId);
  if (p.forceJob === true || subtreeSizeUpTo(ctx, from, root.id, INLINE_ROW_LIMIT) > INLINE_ROW_LIMIT) {
    const active = Number(ctx.prepare("SELECT count(*) AS n FROM todo_bulk_job WHERE kind = 'move' AND state IN ('running', 'staged', 'published')").get().n);
    if (active >= MAX_STAGED_MOVES) refuse('todo_bulk_job_limit', { limit: MAX_STAGED_MOVES, retryable: true });
    return { inline: false, ...startJob(ctx, p, 'move', from, root, { targetWs: to, targetParentId }) };
  }
  assertNotFrozen(ctx, from, root);
  const { rows } = walkSubtree(ctx, from, root.id, null, INLINE_ROW_LIMIT + 1);
  for (const r of rows) if (getRaw(ctx, to, r.id)) refuse('todo_exists', { id: r.id, ws: to });
  const accFrom = changeSetBase({ id: root.id, statusBefore: root.status, statusAfter: null });
  const accTo = changeSetBase({ id: root.id, statusBefore: null, statusAfter: root.status });
  for (const r of rows) copyRow(ctx, r, to, r.id === root.id ? { parentId: targetParentId, set: p.set, now } : null, null, accTo);
  attachCopiedRoot(ctx, to, root.id, targetParentId, now, accTo);
  if (root.parent_id) propagate(ctx, from, root.parent_id, contributionDelta(ctx, root, null), now, accFrom);
  // Follow-up links do not cross workspaces: every moved row is re-settled in the target (copied overlays,
  // sources whose followers moved along or stayed behind, target rows they now follow), and the sources the
  // moved rows leave behind are re-settled in the origin.
  for (const r of rows) { accTo.touched.add(r.id); accFrom.sources.add(r.source_todo_id); }
  for (const r of rows) { addCountDelta(accFrom.counts, r, null); deleteRowData(ctx, from, r); }
  const source = finish(ctx, from, accFrom, now, root.parent_id ? 0 : -1);
  const target = finish(ctx, to, accTo, now, targetParentId ? 0 : 1);
  return { inline: true, movedIds: rows.map((r) => r.id), changeSets: { source, target } };
}

/** Copy one row (columns incl. counters, blobs, links, FTS) into another workspace. */
function copyRow(ctx, r, toWs, rootPatch, stagedJobId, acc) {
  let item = readItem(ctx, r.ws, r.id) ?? { id: r.id };
  let cols = null;
  if (rootPatch) {
    item = { ...item, ...(isPlainObject(rootPatch.set) ? rootPatch.set : {}), id: r.id, updatedAt: rootPatch.now };
    if (rootPatch.parentId) item.parentId = rootPatch.parentId; else delete item.parentId;
    cols = deriveColumns(item);
  }
  const base = cols ?? Object.fromEntries(ROW_COLUMNS.map((c) => [c, r[c]]));
  const counters = Object.fromEntries(Object.keys(r).filter((k) => /^(n_|kids_|is_leaf$|subtree_open$)/.test(k)).map((k) => [k, r[k]]));
  if (cols) counters.subtree_open = Number(cols.own_open) + Number(r.kids_open) > 0 ? 1 : 0;
  const rid = insertRow(ctx, toWs, item, base, r.order_key, {
    counters, stagedJobId, archivedAt: r.archived_at ?? null, frozenByJob: rootPatch && stagedJobId ? stagedJobId : '',
  });
  writeItemBlobs(ctx, toWs, item, null);
  writeChatLinks(ctx, toWs, item);
  ctx.prepare(`INSERT INTO todo_int_target (ws, node_id, target, n) SELECT ?, node_id, target, n FROM todo_int_target WHERE ws = ? AND node_id = ?`).run(toWs, r.ws, r.id);
  writeFts(ctx, rid, item, base, false);
  const copied = ctx.prepare('SELECT * FROM todo WHERE rid = ?').get(rid);
  if (acc) addCountDelta(acc.counts, null, copied);
  return copied;
}

/** Give the copied root its place in the target group and add its contribution to the target chain. */
function attachCopiedRoot(ctx, ws, rootId, targetParentId, now, acc) {
  const key = keyForPosition(ctx, ws, targetParentId, null, rootId);
  ctx.prepare('UPDATE todo SET parent_id = ?, order_key = ? WHERE ws = ? AND id = ?').run(targetParentId, key, ws, rootId);
  const copied = getVisible(ctx, ws, rootId);
  if (targetParentId && copied) propagate(ctx, ws, targetParentId, contributionDelta(ctx, null, copied), now, acc);
}

/**
 * Advance a bulk job by one chunk (<= `limit` rows, <= INLINE_ROW_LIMIT). Each step is its own command and
 * transaction; the cursor lives in the journal, so the job resumes after a crash from its last committed chunk.
 *
 * @param {any} ctx @param {Record<string, any>} p
 */
function opJobStep(ctx, p) {
  const jobId = requireKey(p.jobId, 'todo_job_id_required');
  const now = requireNow(p.now);
  const limit = Math.min(Number.isSafeInteger(p.limit) && p.limit > 0 ? p.limit : INLINE_ROW_LIMIT, INLINE_ROW_LIMIT);
  const job = ctx.prepare('SELECT * FROM todo_bulk_job WHERE job_id = ?').get(jobId);
  if (!job) refuse('todo_job_not_found', { jobId });
  if (job.state === 'done' || job.state === 'cancelled') return { job: jobSummary(ctx, jobId), done: true };
  const save = (fields) => {
    const names = Object.keys(fields);
    ctx.prepare(`UPDATE todo_bulk_job SET ${names.map((n) => `${n} = ?`).join(', ')}, updated_at = ? WHERE job_id = ?`).run(...names.map((n) => fields[n]), now, jobId);
  };
  const unfence = (ws, id) => ctx.prepare('UPDATE todo SET frozen_by_job = \'\' WHERE ws = ? AND id = ? AND frozen_by_job = ?').run(ws, id, jobId);
  if (job.kind === 'archive' || job.kind === 'restore') {
    const { rows, cursor } = walkSubtree(ctx, job.ws, job.root_id, JSON.parse(job.cursor_json), limit);
    const acc = changeSetBase({ id: job.root_id });
    setArchived(ctx, job.ws, rows, job.kind === 'archive' ? job.stamp : null, acc);
    applyCountDelta(ctx, job.ws, acc.counts);
    if (cursor === null) { unfence(job.ws, job.root_id); bumpRevision(ctx, job.ws, now); }
    save({ cursor_json: JSON.stringify(cursor), processed: Number(job.processed) + rows.length, state: cursor === null ? 'done' : 'running' });
    return { job: jobSummary(ctx, jobId), done: cursor === null, rows: rows.length };
  }
  if (job.kind === 'reparent') {
    const row = requireRow(ctx, job.ws, job.root_id);
    const acc = changeSetBase({ id: row.id, statusBefore: row.status });
    const rootsDelta = moveNode(ctx, job.ws, row, job.target_parent_id, null, now, acc);
    acc.statusAfter = getVisible(ctx, job.ws, row.id).status;
    unfence(job.ws, job.root_id);
    const changeSet = finish(ctx, job.ws, acc, now, rootsDelta);
    save({ state: 'done', processed: 1 });
    return { job: jobSummary(ctx, jobId), done: true, changeSet };
  }
  return stepMoveJob(ctx, job, limit, now, save);
}

/** Staged cross-workspace move: staging -> publish -> cleanup (section 3.3.2, steps 2-5). */
function stepMoveJob(ctx, job, limit, now, save) {
  const from = job.ws;
  const to = job.target_ws;
  const deltas = JSON.parse(job.deltas_json);
  if (job.state === 'running') {
    const { rows, cursor } = walkSubtree(ctx, from, job.root_id, JSON.parse(job.cursor_json), limit);
    const accTo = changeSetBase({});
    const accFrom = changeSetBase({});
    for (const r of rows) {
      if (getRaw(ctx, to, r.id)) refuse('todo_exists', { id: r.id, ws: to, jobId: job.job_id });
      const isRoot = r.id === job.root_id;
      copyRow(ctx, r, to, isRoot ? { parentId: job.target_parent_id, now } : null, job.job_id, accTo);
      ctx.prepare('UPDATE todo SET pending_move_job = ? WHERE rid = ?').run(job.job_id, r.rid);
      addCountDelta(accFrom.counts, r, null);
    }
    const merge = (into, m) => { for (const [k, n] of m) into[k] = (into[k] ?? 0) + n; return into; };
    deltas.target = merge(deltas.target ?? {}, accTo.counts);
    deltas.source = merge(deltas.source ?? {}, accFrom.counts);
    save({ cursor_json: JSON.stringify(cursor), deltas_json: JSON.stringify(deltas), processed: Number(job.processed) + rows.length, state: cursor === null ? 'staged' : 'running' });
    return { job: jobSummary(ctx, job.job_id), done: false, rows: rows.length };
  }
  if (job.state === 'staged') {
    // Publication: one small transaction, no per-row write besides the attached root.
    ctx.prepare('INSERT INTO todo_published_job (job_id) VALUES (?)').run(job.job_id);
    const acc = changeSetBase({ id: job.root_id });
    const accFrom = changeSetBase({ id: job.root_id });
    const sourceRoot = ctx.prepare('SELECT t.* FROM todo t WHERE t.ws = ? AND t.id = ?').get(from, job.root_id);
    const targetParent = job.target_parent_id;
    const key = keyForPosition(ctx, to, targetParent, null, job.root_id);
    ctx.prepare('UPDATE todo SET order_key = ? WHERE ws = ? AND id = ?').run(key, to, job.root_id);
    const copied = getVisible(ctx, to, job.root_id);
    if (targetParent && copied) propagate(ctx, to, targetParent, contributionDelta(ctx, null, copied), now, acc);
    if (sourceRoot?.parent_id) propagate(ctx, from, sourceRoot.parent_id, contributionDelta(ctx, sourceRoot, null), now, accFrom);
    // Follow-up links do not cross workspaces: re-settle the moved rows that follow or are followed in the
    // target, and the sources the moved rows leave behind.
    for (const r of ctx.prepare(`SELECT t.id FROM todo t WHERE t.ws = ? AND t.staged_job_id = ?
      AND (t.source_todo_id <> '' OR t.integration_via = 1 OR EXISTS (SELECT 1 FROM todo s WHERE s.ws = t.ws AND s.source_todo_id = t.id))`)
      .all(to, job.job_id)) acc.touched.add(r.id);
    for (const r of ctx.prepare("SELECT DISTINCT t.source_todo_id AS id FROM todo t WHERE t.ws = ? AND t.pending_move_job = ? AND t.source_todo_id <> ''")
      .all(from, job.job_id)) accFrom.sources.add(r.id);
    applyCountDelta(ctx, to, deltas.target ?? {});
    applyCountDelta(ctx, from, deltas.source ?? {});
    const target = finish(ctx, to, acc, now, targetParent ? 0 : 1);
    const source = finish(ctx, from, accFrom, now, sourceRoot?.parent_id ? 0 : -1);
    save({ state: 'published' });
    return { job: jobSummary(ctx, job.job_id), done: false, changeSets: { source, target } };
  }
  // Cleanup: delete source rows and clear the staged marker, chunked and idempotent.
  const stale = ctx.prepare('SELECT t.* FROM todo t WHERE t.ws = ? AND t.pending_move_job = ? LIMIT ?').all(from, job.job_id, limit);
  for (const r of stale) deleteRowData(ctx, from, r);
  const left = Math.max(0, limit - stale.length);
  const staged = left > 0 ? ctx.prepare('SELECT rid FROM todo WHERE staged_job_id = ? LIMIT ?').all(job.job_id, left) : [];
  for (const r of staged) ctx.prepare('UPDATE todo SET staged_job_id = NULL WHERE rid = ?').run(r.rid);
  const remaining = ctx.prepare('SELECT 1 AS x FROM todo WHERE staged_job_id = ? LIMIT 1').get(job.job_id)
    || ctx.prepare('SELECT 1 AS x FROM todo WHERE ws = ? AND pending_move_job = ? LIMIT 1').get(from, job.job_id);
  if (!remaining) {
    ctx.prepare('DELETE FROM todo_published_job WHERE job_id = ?').run(job.job_id);
    ctx.prepare("UPDATE todo SET frozen_by_job = '' WHERE ws = ? AND id = ? AND frozen_by_job = ?").run(to, job.root_id, job.job_id);
    save({ state: 'done' });
    return { job: jobSummary(ctx, job.job_id), done: true };
  }
  return { job: jobSummary(ctx, job.job_id), done: false, rows: stale.length + staged.length };
}

/** @param {any} ctx @param {Record<string, any>} p */
function queryJob(ctx, p) {
  return { job: jobSummary(ctx, requireKey(p?.jobId, 'todo_job_id_required')) };
}

// ---------------------------------------------------------------------------------------------------------
// Import and verification (offline/bulk paths: they hold the whole workspace in the worker, never on main)
// ---------------------------------------------------------------------------------------------------------

/** Remove every row of a workspace (import replaces). */
function clearWorkspace(ctx, ws) {
  for (const r of ctx.prepare('SELECT rid FROM todo WHERE ws = ?').all(ws)) ctx.prepare('DELETE FROM todo_fts WHERE rowid = ?').run(r.rid);
  for (const table of ['todo_blob', 'todo_material_ref', 'workspace_counts', 'todo_int_target', 'todo_idempotency']) {
    ctx.prepare(`DELETE FROM ${table} WHERE ws = ?`).run(ws);
  }
  ctx.prepare('DELETE FROM todo_chat_link WHERE ws = ?').run(ws);
  ctx.prepare('DELETE FROM todo WHERE ws = ?').run(ws);
  ctx.prepare('DELETE FROM workspace_meta WHERE ws = ?').run(ws);
}

/**
 * Aggregates of every row recomputed from the rows themselves (bottom-up). Used by import and by the
 * drift verifier: `expected` is what the incremental maintenance must have produced.
 */
function recomputeAggregates(ctx, ws) {
  const rows = ctx.prepare(`SELECT t.* FROM todo t WHERE t.ws = ? AND ${VIS}`).all(ws);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const kids = new Map();
  for (const r of rows) if (r.parent_id && byId.has(r.parent_id)) (kids.get(r.parent_id) ?? kids.set(r.parent_id, []).get(r.parent_id)).push(r);
  /** @type {Map<string, any>} */
  const out = new Map();
  const visit = (r, seen = new Set()) => {
    if (out.has(r.id)) return out.get(r.id);
    if (seen.has(r.id)) return null;
    seen.add(r.id);
    const children = kids.get(r.id) ?? [];
    const a = { n_idea: 0, n_ready: 0, n_doing: 0, n_done: 0, n_deferred: 0, n_review_truncated: 0, kids_open: 0, targets: new Map() };
    for (const s of REVIEW_STATES) { a[`n_rc_${s}`] = 0; a[`n_rp_${s}`] = 0; }
    for (const f of AGG_FIELDS) a[`kids_${f}`] = 0;
    for (const c of children) {
      const ca = visit(c, seen);
      a[`n_${c.status}`] += 1;
      a[reviewCol('n_rc', c.review_code_state)] += 1;
      a[reviewCol('n_rp', c.review_plan_state)] += 1;
      a.n_review_truncated += Number(c.review_truncated);
      a.kids_open += Number(c.own_open) + (ca ? ca.kids_open : 0);
      const cAgg = (kids.get(c.id) ?? []).length === 0
        ? { leaves: 1, required: Number(c.leaf_required), proven: Number(c.leaf_proven), awaiting: Number(c.leaf_awaiting), rejected: Number(c.leaf_rejected), conflict: Number(c.leaf_conflict) }
        : Object.fromEntries(AGG_FIELDS.map((f) => [f, ca[`kids_${f}`]]));
      for (const f of AGG_FIELDS) a[`kids_${f}`] += cAgg[f];
      const cTargets = (kids.get(c.id) ?? []).length === 0 ? (c.leaf_proven ? new Map([[c.leaf_target ?? '', 1]]) : new Map()) : ca.targets;
      for (const [t, n] of cTargets) a.targets.set(t, (a.targets.get(t) ?? 0) + n);
    }
    a.is_leaf = children.length === 0 ? 1 : 0;
    a.subtree_open = Number(r.own_open) + a.kids_open > 0 ? 1 : 0;
    out.set(r.id, a);
    return a;
  };
  for (const r of rows) visit(r);
  return { rows, expected: out };
}

const VERIFIED_COLUMNS = ['n_idea', 'n_ready', 'n_doing', 'n_done', 'n_deferred', 'n_review_truncated', 'kids_open', 'is_leaf', 'subtree_open',
  ...REVIEW_STATES.flatMap((s) => [`n_rc_${s}`, `n_rp_${s}`]), ...AGG_FIELDS.map((f) => `kids_${f}`)];

/** Write recomputed aggregates for a workspace (import). */
function writeAggregates(ctx, ws) {
  const { rows, expected } = recomputeAggregates(ctx, ws);
  for (const r of rows) {
    const a = expected.get(r.id);
    ctx.prepare(`UPDATE todo SET ${VERIFIED_COLUMNS.map((c) => `${c} = ?`).join(', ')} WHERE rid = ?`).run(...VERIFIED_COLUMNS.map((c) => a[c]), r.rid);
    ctx.prepare('DELETE FROM todo_int_target WHERE ws = ? AND node_id = ?').run(ws, r.id);
    for (const [t, n] of a.targets) ctx.prepare('INSERT INTO todo_int_target (ws, node_id, target, n) VALUES (?, ?, ?, ?)').run(ws, r.id, t, n);
  }
}

/**
 * Import one workspace from a document-ordered item list (the importer of phase 2b builds on this). Stored
 * statuses are kept verbatim (no re-roll); dense `siblingIndex` groups become evenly spaced order keys.
 */
export function importRows(ctx, ws, items, now, idempotency = null) {
  clearWorkspace(ctx, ws);
  const list = Array.isArray(items) ? items.filter((i) => isPlainObject(i) && isKey(i.id)) : [];
  const ids = new Set(list.map((i) => i.id));
  const groups = new Map();
  list.forEach((item, position) => {
    const pid = typeof item.parentId === 'string' && ids.has(item.parentId.trim()) ? item.parentId.trim() : '';
    (groups.get(pid) ?? groups.set(pid, []).get(pid)).push({ item, position });
  });
  let roots = 0;
  const seen = new Set();
  const ordered = [];
  for (const [pid, entries] of groups) {
    entries.sort((a, b) => {
      const ai = Number.isInteger(a.item.siblingIndex) ? a.item.siblingIndex : Number.MAX_SAFE_INTEGER;
      const bi = Number.isInteger(b.item.siblingIndex) ? b.item.siblingIndex : Number.MAX_SAFE_INTEGER;
      return ai - bi || a.position - b.position;
    });
    const keys = orderKeySequence(entries.length);
    entries.forEach(({ item, position }, i) => ordered.push({ item, pid, position, orderKey: keys[i] }));
  }
  // Sibling rank and document order are independent. MCP windows and follow-ups use rid,
  // so allocate it in source order while keeping each sibling's calculated order key.
  for (const { item, pid, orderKey } of ordered.sort((a, b) => a.position - b.position)) {
    if (seen.has(item.id)) refuse('todo_exists', { id: item.id });
    seen.add(item.id);
    const stored = { ...item };
    delete stored.siblingIndex;
    if (!pid) { roots += 1; if (stored.parentId !== undefined && text(stored.parentId)) stored.parentId = ''; }
    const cols = deriveColumns(stored, { lenient: true });
    cols.parent_id = pid;
    const rid = insertRow(ctx, ws, stored, cols, orderKey);
    writeItemBlobs(ctx, ws, stored, null);
    writeChatLinks(ctx, ws, stored);
    writeFts(ctx, rid, stored, cols, false);
  }
  writeAggregates(ctx, ws);
  // Before the follower settle: coverage by a tree proof feeds the derivation of the sources.
  const treeProofs = restampTreeProofsV2(ctx, ws, list);
  const followed = ctx.prepare("SELECT DISTINCT source_todo_id AS id FROM todo WHERE ws = ? AND source_todo_id <> ''").all(ws).map((r) => r.id);
  if (followed.length) settleFollowerIntegration(ctx, ws, followed, now, changeSetBase({}));
  const counts = new Map();
  for (const r of ctx.prepare('SELECT t.* FROM todo t WHERE t.ws = ?').all(ws)) addCountDelta(counts, null, r);
  applyCountDelta(ctx, ws, counts);
  if (isPlainObject(idempotency)) {
    const insert = ctx.prepare('INSERT OR IGNORE INTO todo_idempotency (ws, key, args_sha256, todo_id, created_at) VALUES (?, ?, ?, ?, ?)');
    for (const [key, entry] of Object.entries(idempotency)) {
      const todoId = text(entry?.todoId ?? entry?.id);
      if (isKey(key) && todoId) insert.run(ws, key, text(entry?.argsSha256 ?? entry?.hash), todoId, text(entry?.createdAt) || now);
    }
  }
  ctx.prepare('INSERT INTO workspace_meta (ws, revision, n_roots, updated_at) VALUES (?, 1, ?, ?)').run(ws, roots, now);
  return { count: list.length, roots, treeProofs };
}

/** @param {any} ctx @param {Record<string, any>} p */
function opImport(ctx, p) {
  const ws = requireKey(p.ws, 'todo_invalid_workspace');
  return importRows(ctx, ws, p.items, requireNow(p.now), p.idempotency ?? null);
}

/**
 * Drift verifier (a monitor, not a safety mechanism): stored counters vs a bottom-up recomputation, and
 * stored container statuses vs the roll-up rule over the stored children.
 */
function queryVerifyRows(ctx, p) {
  const ws = requireKey(p?.ws, 'todo_invalid_workspace');
  const { rows, expected } = recomputeAggregates(ctx, ws);
  const drift = [];
  for (const r of rows) {
    const a = expected.get(r.id);
    for (const c of VERIFIED_COLUMNS) if (Number(r[c]) !== Number(a[c])) drift.push({ id: r.id, column: c, stored: Number(r[c]), expected: Number(a[c]) });
    if (a.is_leaf === 0) {
      const rolled = rollUpStatus({ idea: a.n_idea, ready: a.n_ready, doing: a.n_doing, done: a.n_done, deferred: a.n_deferred }, r.status);
      if (rolled !== r.status) drift.push({ id: r.id, column: 'status', stored: r.status, expected: rolled });
    }
  }
  const counts = new Map();
  for (const r of rows) addCountDelta(counts, null, r);
  const stored = new Map(ctx.prepare('SELECT dim, key, n FROM workspace_counts WHERE ws = ?').all(ws).map((r) => [`${r.dim}\u0000${r.key}`, Number(r.n)]));
  for (const k of new Set([...counts.keys(), ...stored.keys()])) {
    if ((counts.get(k) ?? 0) !== (stored.get(k) ?? 0)) drift.push({ count: k.replace('\u0000', ':'), stored: stored.get(k) ?? 0, expected: counts.get(k) ?? 0 });
  }
  return { rows: rows.length, drift };
}

// ---------------------------------------------------------------------------------------------------------
// Logical document export of the row tables (offline rollback/export tools only)
// ---------------------------------------------------------------------------------------------------------

/** Row workspaces with their revision (1 = imported and never written through the row repository). */
export function rowWorkspaces(ctx) {
  return ctx.prepare('SELECT ws, revision, updated_at FROM workspace_meta ORDER BY ws').all()
    .map((r) => ({ ws: r.ws, revision: Number(r.revision), updatedAt: r.updated_at }));
}

/**
 * Items of one workspace rebuilt from the rows, for the logical export used by the rollback tools. Holds the
 * whole workspace in the worker/offline connection by design (it is an export). Order: ids in `firstIds`
 * order (the imported document order), then rows created later by insertion. `siblingIndex` is the dense
 * rank in `order_key` order; archived rows carry `archivedAt`.
 *
 * @param {any} ctx @param {string} ws @param {string[]} firstIds
 */
export function rowsDocumentItems(ctx, ws, firstIds = []) {
  const rows = ctx.prepare(`SELECT t.* FROM todo t WHERE t.ws = ? AND ${VIS} ORDER BY t.parent_id, t.order_key, t.id`).all(ws);
  const rank = new Map();
  let group = null;
  let index = 0;
  for (const r of rows) {
    if (r.parent_id !== group) { group = r.parent_id; index = 0; }
    rank.set(r.id, index);
    index += 1;
  }
  const byId = new Map(rows.map((r) => [r.id, r]));
  const order = [...firstIds.filter((id) => byId.has(id))];
  const seen = new Set(order);
  for (const r of [...rows].sort((a, b) => a.rid - b.rid)) if (!seen.has(r.id)) order.push(r.id);
  return order.map((id) => {
    const r = byId.get(id);
    const item = readItem(ctx, ws, id) ?? { id };
    item.siblingIndex = rank.get(id);
    if (r.archived_at != null) item.archivedAt = r.archived_at;
    // The legacy document shape: the importer's v2 stamp is row-engine state, the v1 value stays.
    if (hasTreeScopedEvidence(item)) stripTreeFingerprintV2(item.integration.evidence);
    return item;
  });
}

/** Idempotency entries recorded by the row repository, in the legacy document shape. */
export function rowsIdempotency(ctx, ws) {
  const out = {};
  for (const r of ctx.prepare('SELECT key, args_sha256, todo_id FROM todo_idempotency WHERE ws = ? ORDER BY key').all(ws)) {
    out[r.key] = { hash: r.args_sha256, todoId: r.todo_id };
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------------------------------------

export const ROW_COMMAND_PREFIX = 'todos.rows.';

/** Raw command handlers (the registry wraps them with receipts; offline tools may call them directly). */
export const rowCommandHandlers = Object.freeze({
  create: opCreate,
  patch: opPatch,
  move: opMove,
  delete: opDelete,
  archive: (ctx, p) => opArchiveOrRestore(ctx, p, 'archive'),
  restore: (ctx, p) => opArchiveOrRestore(ctx, p, 'restore'),
  reviewWrite: opReviewWrite,
  watcherCommand: opWatcherCommand,
  moveWorkspace: opMoveWorkspace,
  reparentJob: opReparentJob,
  jobStep: opJobStep,
  import: opImport,
});

export const rowQueryHandlers = Object.freeze({
  get: queryGetRow,
  detail: queryDetail,
  listPage: queryListPage,
  listChildren: queryListChildren,
  counts: queryCounts,
  search: querySearch,
  readyLeaves: queryReadyLeaves,
  streamSubtree: queryStreamSubtree,
  closure: queryClosure,
  contractPage: queryContractPage,
  contractCounts: queryContractCounts,
  contractWindow: queryContractWindow,
  contractResolve: queryContractResolve,
  contractNeighbours: queryContractNeighbours,
  contractGateClosure: queryContractGateClosure,
  contractDetail: queryContractDetail,
  revision: queryRevision,
  job: queryJob,
  verify: queryVerifyRows,
});

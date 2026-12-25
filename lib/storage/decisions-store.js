/**
 * Decision cards domain of the storage worker (docs/decision-cards.md). Schema:
 * `lib/storage/schema/0008-decisions.js`.
 *
 * Doubles as the worker handler registry (`commands`, `queries`) and, on the main thread, as the
 * Promise facade `createDecisionsStore`. Cards are opaque JSON documents except for the indexed
 * fields (`id`, `workspaceFolder`, `dedupeKey`, `status`, `revision`, `subject.updatedAt`).
 *
 * - Mutations are receipt-wrapped commands (lib/storage/command-receipts.js): at most one
 *   application per `(datasetGeneration, commandId)`, in the same transaction as the receipt.
 * - `decisions.create` is atomic: dedupe lookup, superseding older pending cards of the same gate
 *   and the insert happen in one transaction.
 * - `decisions.change` is a compare-and-swap on the card `revision`; a mismatch changes nothing.
 * - The handlers never stamp time: callers pass `createdAt`/`decidedAt` inside the payload.
 */
import { StorageError } from './errors.js';
import { DATASET_GENERATION_PATTERN, executeCommand, RECEIPT_QUERIES, resolveUnknown, withReceipt } from './command-receipts.js';
import { assertWriteAllowed } from './maintenance-coordinator.js';

const COMMAND_PREFIX = 'decisions.';
const STATUSES = new Set(['pending', 'deciding', 'decided', 'stale', 'expired']);
/** `deciding` is the claim held while a decision's side effect runs; only one caller can win it. */
const SOURCE_STATUSES = new Set(['pending', 'deciding', 'decided']);

/** @param {string} kind @param {Record<string, unknown>} [details] @returns {never} */
function refuse(kind, details = {}) {
  throw new StorageError('conflict', 'Decisions command refused', {
    details: { operation: 'decisions', conflictKind: kind, commitState: 'not_committed', ...details },
  });
}

/** @param {unknown} v @returns {boolean} */
function isKey(v) {
  return typeof v === 'string' && v.trim() !== '' && v.length <= 512;
}

/** @param {any} ctx */
function readRevision(ctx) {
  return Number(ctx.prepare('SELECT revision FROM decision_meta WHERE id = 1').get().revision);
}

/**
 * Worker-local projection of the decided cards of a workspace: only the fields the anti-reflex limits, the
 * autonomy streaks, the plan-rejection check and the continuation reconcile read. Hot reads (every
 * GET/POST /api/decisions) use it instead of parsing the decided history.
 *
 * Consistency: every write of this worker patches the projection in `writeDoc` and advances `projectionRevision`
 * in `bumpRevision`. The projection is trusted only while all of these still hold at a read or a bump:
 * - the store revision equals `projectionRevision` (a rolled back bump leaves the store one or more behind);
 * - the connection is the same and its `PRAGMA data_version` is unchanged. SQLite changes that counter only
 *   for commits of *other* connections, so a foreign write is detected even when it lands the store on exactly
 *   the revision our rolled back transaction had announced (revision ABA: our N -> N+1 rolled back, then one
 *   foreign N -> N+1);
 * - no `writeDoc` patch is waiting for its bump: `writeDoc` invalidates `projectionRevision` until `bumpRevision`
 *   confirms the write, so a handler that throws between the patch and the bump never leaves a patched cache.
 * Otherwise the whole projection is dropped and rebuilt on demand.
 * @type {Map<string, Map<string, Record<string, any>>>}
 */
const decidedProjections = new Map();
const DECIDED_PROJECTIONS_MAX = 64;
let projectionRevision = -1;
/** Revision the projection matched before the first unconfirmed `writeDoc` patch of the running write, or null. */
let projectionBase = null;
/** Connection and its `data_version` the projection was last confirmed against. */
let projectionDb = null;
let projectionDataVersion = -1;

/** @param {any} ctx @returns {number} */
function readDataVersion(ctx) {
  return Number(ctx.prepare('PRAGMA data_version').get()?.data_version);
}

/** True when no other connection committed since the projection was last confirmed on this connection. @param {any} ctx */
function sameConnectionView(ctx) {
  return projectionDb === ctx.db && readDataVersion(ctx) === projectionDataVersion;
}

/** @param {any} ctx @param {number} revision */
function confirmProjection(ctx, revision) {
  projectionRevision = revision;
  projectionBase = null;
  projectionDb = ctx.db;
  projectionDataVersion = readDataVersion(ctx);
}

/** @param {Record<string, any>} doc @param {number} seq */
function projectDoc(doc, seq) {
  return {
    id: String(doc.id), seq: Number(seq) || 0, kind: doc.kind == null ? '' : String(doc.kind), human: doc.decidedBy?.kind === 'human-session',
    optionId: doc.optionId ?? null, recommended: doc.recommended ?? null, decidedAt: doc.decidedAt == null ? '' : String(doc.decidedAt),
    gesture: doc.decisionMeta?.gesture === true, todoId: doc.subject?.todoId ?? null, planRevision: doc.subject?.planRevision ?? null,
    contStatus: doc.continuation?.status ?? null,
  };
}

/** Drop the projection when the store changed outside this worker's tracked writes. @param {any} ctx */
function checkProjectionRevision(ctx) {
  const revision = readRevision(ctx);
  if (revision !== projectionRevision || projectionBase !== null || !sameConnectionView(ctx)) decidedProjections.clear();
  confirmProjection(ctx, revision);
}

const PROJECTION_SQL = `SELECT id, seq,
  json_extract(doc_json, '$.kind') AS kind,
  json_extract(doc_json, '$.decidedBy.kind') AS decided_by,
  json_extract(doc_json, '$.optionId') AS option_id,
  json_extract(doc_json, '$.recommended') AS recommended,
  json_extract(doc_json, '$.decidedAt') AS decided_at,
  json_type(doc_json, '$.decisionMeta.gesture') AS gesture,
  json_extract(doc_json, '$.subject.todoId') AS todo_id,
  json_extract(doc_json, '$.subject.planRevision') AS plan_revision,
  json_extract(doc_json, '$.continuation.status') AS cont_status
FROM decisions WHERE workspace_key = ? AND status = 'decided'`;

/**
 * Decided-card projection of one workspace (built with one indexed scan on a miss).
 * @param {any} ctx @param {string} workspaceFolder
 * @returns {{ rows: Map<string, Record<string, any>>, source: 'cache' | 'scan' }}
 */
function decidedProjection(ctx, workspaceFolder) {
  checkProjectionRevision(ctx);
  const hit = decidedProjections.get(workspaceFolder);
  if (hit) return { rows: hit, source: 'cache' };
  const rows = new Map();
  for (const r of ctx.prepare(PROJECTION_SQL).all(workspaceFolder)) {
    rows.set(String(r.id), {
      id: String(r.id), seq: Number(r.seq) || 0, kind: r.kind == null ? '' : String(r.kind), human: r.decided_by === 'human-session',
      optionId: r.option_id ?? null, recommended: r.recommended ?? null, decidedAt: r.decided_at == null ? '' : String(r.decided_at),
      gesture: r.gesture === 'true', todoId: r.todo_id ?? null, planRevision: r.plan_revision ?? null, contStatus: r.cont_status ?? null,
    });
  }
  if (decidedProjections.size >= DECIDED_PROJECTIONS_MAX) decidedProjections.delete(decidedProjections.keys().next().value);
  decidedProjections.set(workspaceFolder, rows);
  return { rows, source: 'scan' };
}

/** @param {any} ctx @returns {number} the new store revision */
function bumpRevision(ctx) {
  const before = readRevision(ctx);
  ctx.prepare('UPDATE decision_meta SET revision = revision + 1 WHERE id = 1').run();
  const after = readRevision(ctx);
  // A gap (or a foreign commit on the connection) means a write this worker did not see: the projection may be stale.
  const base = projectionBase ?? projectionRevision;
  if (before !== base || !sameConnectionView(ctx)) decidedProjections.clear();
  confirmProjection(ctx, after);
  return after;
}

/** @param {any} ctx @param {Record<string, any>} doc */
function writeDoc(ctx, doc) {
  ctx.prepare('UPDATE decisions SET status = ?, revision = ?, doc_json = ? WHERE id = ?')
    .run(doc.status, doc.revision, JSON.stringify(doc), doc.id);
  // The patch below is tentative until `bumpRevision` confirms it; if the transaction dies first, the next
  // read sees `projectionRevision === -1` and rebuilds.
  if (projectionBase === null) { projectionBase = projectionRevision; projectionRevision = -1; }
  const rows = decidedProjections.get(doc.workspaceFolder);
  if (!rows) return;
  const known = rows.get(doc.id);
  rows.delete(doc.id);
  if (doc.status !== 'decided') return;
  const seq = known ? known.seq : Number(ctx.prepare('SELECT seq FROM decisions WHERE id = ?').get(doc.id)?.seq);
  rows.set(doc.id, projectDoc(doc, seq));
}

/** Cap of the append-only event log kept inside one card document (protected events never count). */
const MAX_EVENTS = 200;
/** Proposal/answer snapshots and their idempotency keys are never trimmed by the cap. */
const PROTECTED_EVENT_TYPES = new Set(['proposed', 'answered', 'superseded']);

/** @param {any[]} events @returns {any[]} */
function capEvents(events) {
  const loose = events.filter((e) => !PROTECTED_EVENT_TYPES.has(e.type));
  if (loose.length <= MAX_EVENTS) return events;
  const drop = new Set(loose.slice(0, loose.length - MAX_EVENTS).map((e) => e.seq));
  return events.filter((e) => !drop.has(e.seq));
}

/**
 * Append an idempotent event: a key already present changes nothing. The snapshot is stored as given and
 * never rewritten, so later edits of the card cannot alter what was proposed or answered.
 * @param {Record<string, any>} doc @param {any} event @returns {Record<string, any>}
 */
function withEvent(doc, event) {
  if (!event || !isKey(event.key) || !isKey(event.type)) return doc;
  const events = Array.isArray(doc.events) ? doc.events : [];
  if (events.some((e) => e.key === event.key)) return doc;
  const next = { key: event.key, type: event.type, at: String(event.at || ''), snapshot: event.snapshot ?? null, seq: (events.at(-1)?.seq ?? 0) + 1 };
  return { ...doc, events: capEvents([...events, next]) };
}

const SNAPSHOT_TEXT_CHARS = 120;
const SNAPSHOT_MAX_OPTIONS = 6;

/** @param {unknown} v */
function clipText(v) {
  return typeof v === 'string' && v.length > SNAPSHOT_TEXT_CHARS ? `${v.slice(0, SNAPSHOT_TEXT_CHARS)}…` : v;
}

/**
 * Compact, bounded audit copy of what was proposed: the identity of the question and the choices offered
 * (id + short label), not the card body. Bodies can be large (e.g. doc proposals) and are already stored on
 * the card, so duplicating them here would inflate every card and the pending workspace byte budget.
 * @param {Record<string, any>} row
 */
function proposedSnapshot(row) {
  const options = Array.isArray(row.options)
    ? row.options.slice(0, SNAPSHOT_MAX_OPTIONS).map((o) => ({ id: o?.id, label: clipText(o?.label) }))
    : null;
  return {
    title: clipText(row.title), options, recommended: row.recommended ?? null,
    ...(row.origin ? { origin: row.origin } : {}), ...(row.relations ? { relations: row.relations } : {}),
  };
}

/** @param {any} ctx @param {Record<string, any>} p */
function opCreate(ctx, p) {
  const row = p?.row;
  if (!row || !isKey(row.id) || !isKey(row.workspaceFolder) || !isKey(row.dedupeKey) || !isKey(row.subject?.updatedAt)
    || row.status !== 'pending' || row.revision !== 1) refuse('decision_invalid_row');
  const prior = ctx.prepare('SELECT doc_json FROM decisions WHERE dedupe_key = ? AND subject_updated_at = ? ORDER BY seq DESC LIMIT 1')
    .get(row.dedupeKey, row.subject.updatedAt);
  if (prior) return { row: JSON.parse(prior.doc_json), created: false, revision: readRevision(ctx) };
  // A new subject revision supersedes older cards of the same gate: pending ones go stale, decided ones keep
  // their answer but are marked superseded so it is no longer handed to a cycle.
  const superseded = [];
  let journeyId = row.relations?.journeyId;
  for (const old of ctx.prepare("SELECT doc_json FROM decisions WHERE dedupe_key = ? AND status IN ('pending', 'decided')").all(row.dedupeKey)) {
    const doc = JSON.parse(old.doc_json);
    if (doc.supersededBy || (doc.status === 'decided' && doc.kind !== 'needs_human')) continue;
    const marked = { ...doc, supersededBy: row.id, revision: doc.revision + 1, ...(doc.status === 'pending' ? { status: 'stale' } : {}) };
    writeDoc(ctx, withEvent(marked, { key: 'superseded', type: 'superseded', at: row.createdAt, snapshot: { by: row.id } }));
    superseded.push(doc.id);
    journeyId = doc.relations?.journeyId || journeyId;
  }
  if (superseded.length) row.relations = { ...(row.relations || {}), supersedes: superseded, ...(journeyId ? { journeyId } : {}) };
  Object.assign(row, withEvent(row, { key: 'proposed', type: 'proposed', at: row.createdAt, snapshot: proposedSnapshot(row) }));
  const seq = Number(ctx.prepare('SELECT coalesce(max(seq), 0) + 1 AS n FROM decisions').get().n);
  ctx.prepare('INSERT INTO decisions (id, workspace_key, dedupe_key, status, revision, subject_updated_at, seq, doc_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(row.id, row.workspaceFolder, row.dedupeKey, row.status, row.revision, row.subject.updatedAt, seq, JSON.stringify(row));
  return { row, created: true, revision: bumpRevision(ctx) };
}

/** @param {any} ctx @param {Record<string, any>} p */
function opChange(ctx, p) {
  if (!isKey(p?.id) || !Number.isSafeInteger(p.expectedRevision) || !STATUSES.has(p.status)) refuse('decision_invalid_change');
  const from = p.fromStatus ?? 'pending';
  if (!SOURCE_STATUSES.has(from)) refuse('decision_invalid_change');
  const found = ctx.prepare('SELECT doc_json FROM decisions WHERE id = ?').get(p.id);
  const doc = found ? JSON.parse(found.doc_json) : null;
  if (!doc || doc.status !== from || doc.revision !== p.expectedRevision) return { row: null, revision: readRevision(ctx) };
  const details = p.details && typeof p.details === 'object' && !Array.isArray(p.details) ? p.details : {};
  const next = withEvent({ ...doc, ...details, id: doc.id, status: p.status, revision: doc.revision + 1 }, p.event);
  writeDoc(ctx, next);
  return { row: next, revision: bumpRevision(ctx) };
}

const CONTINUATION_STATUSES = new Set(['saved', 'applying', 'waiting', 'resumed', 'applied', 'none', 'failed']);

/**
 * Update the continuation record of a decided card (no card status change, no revision bump) and optionally
 * append an event. `expectStatus` makes the update a compare-and-swap on the current continuation status.
 * @param {any} ctx @param {Record<string, any>} p
 */
function opAnnotate(ctx, p) {
  const resume = p?.resumeTodo;
  const link = p?.linkDelegation;
  const delivery = p?.deliveryError;
  if (delivery ? !isKey(delivery.todoId) : link ? !isKey(link.delegationId) : resume ? !isKey(resume.todoId) : (!p?.continuation || typeof p.continuation !== 'object' || !CONTINUATION_STATUSES.has(p.continuation.status))) refuse('decision_invalid_annotation');
  if (!isKey(p?.id)) refuse('decision_invalid_annotation');
  const found = ctx.prepare('SELECT doc_json FROM decisions WHERE id = ?').get(p.id);
  const doc = found ? JSON.parse(found.doc_json) : null;
  if (!doc || doc.status !== 'decided' || !doc.continuation) return { row: null, revision: readRevision(ctx) };
  if (p.expectStatus && doc.continuation.status !== p.expectStatus) return { row: null, revision: readRevision(ctx) };
  // Ownership fence: the claim token of the applier, and for a lease takeover the exact claim generation seen.
  if (p.expectToken && doc.continuation.claimToken !== p.expectToken) return { row: null, revision: readRevision(ctx) };
  if (p.expectApplyingAt && doc.continuation.applyingAt !== p.expectApplyingAt) return { row: null, revision: readRevision(ctx) };
  let patch = p.continuation;
  if (link) {
    // Durable decision -> delegation link; the idempotent event key makes a repeat a no-op.
    patch = { delegationIds: [...new Set([...(doc.continuation.delegationIds || []), link.delegationId])] };
  } else if (delivery) {
    // Per-todo delivery error on a still-`waiting` continuation: the answer stays loadable for retry.
    if (doc.continuation.status !== 'waiting') return { row: null, revision: readRevision(ctx) };
    patch = { deliveryErrors: { ...(doc.continuation.deliveryErrors || {}), [delivery.todoId]: { reason: String(delivery.reason || '').slice(0, 300), at: String(delivery.at || '') } } };
  } else if (resume) {
    // Per-todo tracking inside the transaction: concurrent cycles of different todos cannot lose each other's mark.
    if (doc.continuation.status !== 'waiting') return { row: null, revision: readRevision(ctx) };
    const done = [...new Set([...(doc.continuation.resumedTodoIds || []), resume.todoId])];
    const all = (doc.continuation.todoIds || []).every((id) => done.includes(id));
    const deliveryErrors = { ...(doc.continuation.deliveryErrors || {}) };
    delete deliveryErrors[resume.todoId];
    patch = { resumedTodoIds: done, deliveryErrors, ...(all ? { status: 'resumed', resumedAt: String(resume.at || ''), cycleId: resume.cycleId, chatId: resume.chatId } : {}) };
  }
  const next = withEvent({ ...doc, continuation: { ...doc.continuation, ...patch } }, p.event);
  writeDoc(ctx, next);
  return { row: next, revision: bumpRevision(ctx) };
}

const POST_EFFECT_STATUSES = new Set(['pending', 'failed', 'done']);

/**
 * Durable post-response effects marker of a decided card (`postEffects`, lib/decisions/decision-effects.js).
 * No card revision bump: it is bookkeeping of work that runs after the answer, never part of the answer.
 * `expectQueuedAt` fences a writer to the marker generation it read.
 * @param {any} ctx @param {Record<string, any>} p
 */
function opEffects(ctx, p) {
  const marker = p?.postEffects;
  if (!isKey(p?.id) || !marker || typeof marker !== 'object' || !POST_EFFECT_STATUSES.has(marker.status)) refuse('decision_invalid_effects');
  const found = ctx.prepare('SELECT doc_json FROM decisions WHERE id = ?').get(p.id);
  const doc = found ? JSON.parse(found.doc_json) : null;
  if (!doc || doc.status !== 'decided' || !doc.postEffects) return { row: null, revision: readRevision(ctx) };
  if (p.expectQueuedAt && doc.postEffects.queuedAt !== p.expectQueuedAt) return { row: null, revision: readRevision(ctx) };
  const next = withEvent({ ...doc, postEffects: { ...doc.postEffects, ...marker } }, p.event);
  writeDoc(ctx, next);
  return { row: next, revision: bumpRevision(ctx) };
}

const dedupe = (fn) => withReceipt(fn);
export const commands = Object.freeze({
  [`${COMMAND_PREFIX}annotate`]: dedupe(opAnnotate),
  [`${COMMAND_PREFIX}effects`]: dedupe(opEffects),
  [`${COMMAND_PREFIX}create`]: dedupe(opCreate),
  [`${COMMAND_PREFIX}change`]: dedupe(opChange),
});

/** @param {any} ctx @param {Record<string, any>} p */
function queryList(ctx, p) {
  if (!isKey(p?.workspaceFolder)) refuse('decision_invalid_workspace');
  // Optional continuation filter keeps hot paths (Watcher snapshot, cycle start) under the reply budget:
  // a busy workspace's full history is larger than the worker may return.
  const cont = Array.isArray(p.continuationStatuses) ? p.continuationStatuses.filter((s) => typeof s === 'string') : null;
  if (p.status === 'decided' && cont?.length) {
    // Decided cards by continuation status (reconcile, cycle context): picked from the projection and read by
    // primary key, so the decided history is not parsed on every card sync.
    const wanted = new Set(cont);
    const { rows: projected } = decidedProjection(ctx, p.workspaceFolder);
    const picked = [...projected.values()].filter((r) => wanted.has(r.contStatus)).sort((a, b) => a.seq - b.seq);
    const byId = ctx.prepare('SELECT doc_json FROM decisions WHERE id = ?');
    const items = [];
    for (const r of picked) {
      const found = byId.get(r.id);
      const doc = found ? JSON.parse(found.doc_json) : null;
      if (doc && doc.status === 'decided' && wanted.has(doc.continuation?.status)) items.push(doc);
    }
    return { revision: readRevision(ctx), items };
  }
  // The caller-supplied status list is one JSON parameter, not one `?` per element, so its length never meets
  // the SQLite bind-variable cap (docs/in-clause-audit.md).
  const contSql = cont?.length ? " AND json_extract(doc_json, '$.continuation.status') IN (SELECT value FROM json_each(?))" : '';
  const contArgs = cont?.length ? [JSON.stringify(cont)] : [];
  const statuses = Array.isArray(p.statuses) ? p.statuses.filter((s) => typeof s === 'string' && STATUSES.has(s)) : null;
  const rows = typeof p.status === 'string'
    ? ctx.prepare(`SELECT doc_json FROM decisions WHERE workspace_key = ? AND status = ?${contSql} ORDER BY seq`).all(p.workspaceFolder, p.status, ...contArgs)
    : statuses?.length
      ? ctx.prepare(`SELECT doc_json FROM decisions WHERE workspace_key = ? AND status IN (SELECT value FROM json_each(?))${contSql} ORDER BY seq`).all(p.workspaceFolder, JSON.stringify(statuses), ...contArgs)
      // `excludeStale` skips closed/superseded cards: they are the bulk of a busy workspace's history and pushed the
      // reply past the worker budget (`result_too_large`, GET /api/decisions 500).
      : ctx.prepare(`SELECT doc_json FROM decisions WHERE workspace_key = ?${p.excludeStale === true ? " AND status != 'stale'" : ''}${contSql} ORDER BY seq`)
        .all(p.workspaceFolder, ...contArgs);
  return { revision: readRevision(ctx), items: rows.map((r) => JSON.parse(r.doc_json)) };
}

/** @param {any} ctx @param {Record<string, any>} p */
function queryGet(ctx, p) {
  const found = isKey(p?.id) ? ctx.prepare('SELECT doc_json FROM decisions WHERE id = ?').get(p.id) : undefined;
  return { row: found ? JSON.parse(found.doc_json) : null };
}

/** Workspace history (decided or undone cards), newest first, keyset-paginated by `decidedAt|id`. */
function queryHistory(ctx, p) {
  if (!isKey(p?.workspaceFolder)) refuse('decision_invalid_workspace');
  const limit = Math.min(200, Math.max(1, Number.isSafeInteger(p.limit) ? p.limit : 50));
  const all = ctx.prepare('SELECT doc_json FROM decisions WHERE workspace_key = ?').all(p.workspaceFolder).map((r) => JSON.parse(r.doc_json))
    .filter((d) => d.status === 'decided' || d.undone)
    .map((d) => ({ d, key: `${d.decidedAt || ''}|${d.id}` }))
    .sort((a, b) => (a.key < b.key ? 1 : -1));
  const cursor = typeof p.cursor === 'string' ? p.cursor : '';
  const rest = cursor ? all.filter((x) => x.key < cursor) : all;
  const page = rest.slice(0, limit);
  return { items: page.map((x) => x.d), nextCursor: rest.length > limit ? page.at(-1).key : null };
}

/** Paginated event history of one card: `cursor` is the last seen `seq`. */
function queryEvents(ctx, p) {
  const found = isKey(p?.id) ? ctx.prepare('SELECT doc_json FROM decisions WHERE id = ?').get(p.id) : undefined;
  if (!found) return { found: false, items: [], nextCursor: null };
  const events = JSON.parse(found.doc_json).events || [];
  const after = Number.isSafeInteger(p.cursor) ? p.cursor : 0;
  const limit = Math.min(100, Math.max(1, Number.isSafeInteger(p.limit) ? p.limit : 50));
  const rest = events.filter((e) => e.seq > after);
  const items = rest.slice(0, limit);
  return { found: true, items, nextCursor: rest.length > limit ? items.at(-1).seq : null };
}

/**
 * Aggregates over the decided history of one workspace, computed in the worker so hot routes never load the
 * history itself (docs/decision-cards.md, "Performance"):
 * - `humanDecided`: decided by a human session (anti-reflex control-card cadence);
 * - `gesturesToday`: gesture decisions with `decidedAt` on `day` (UTC `YYYY-MM-DD`);
 * - `streaks`: per kind, consecutive latest human decisions that took the recommendation after `since[kind]`;
 * - `rejectedPlans`: `[todoId, planRevision]` of rejected plan approvals, only for the requested `planTodoIds`.
 * @param {any} ctx @param {Record<string, any>} p
 */
function querySummary(ctx, p) {
  if (!isKey(p?.workspaceFolder)) refuse('decision_invalid_workspace');
  const { rows, source } = decidedProjection(ctx, p.workspaceFolder);
  const day = typeof p.day === 'string' ? p.day : '';
  const since = p.since && typeof p.since === 'object' ? p.since : {};
  const planTodoIds = new Set(Array.isArray(p.planTodoIds) ? p.planTodoIds.filter((id) => typeof id === 'string') : []);
  let humanDecided = 0;
  let gesturesToday = 0;
  let unsettledContinuations = 0;
  /** @type {Map<string, Array<Record<string, any>>>} */
  const humanByKind = new Map();
  const rejectedPlans = [];
  for (const row of rows.values()) {
    if (row.contStatus === 'saved' || row.contStatus === 'applying') unsettledContinuations += 1;
    if (row.gesture && day && row.decidedAt.slice(0, 10) === day) gesturesToday += 1;
    if (row.kind === 'plan_approval' && row.optionId === 'reject' && planTodoIds.has(row.todoId)) rejectedPlans.push([row.todoId, row.planRevision]);
    if (!row.human) continue;
    humanDecided += 1;
    if (!humanByKind.has(row.kind)) humanByKind.set(row.kind, []);
    humanByKind.get(row.kind).push(row);
  }
  /** @type {Record<string, number>} */
  const streaks = {};
  for (const [kind, list] of humanByKind) {
    const after = typeof since[kind] === 'string' ? since[kind] : '';
    const ordered = list.filter((r) => !after || r.decidedAt > after).sort((a, b) => (a.decidedAt < b.decidedAt ? 1 : -1));
    let n = 0;
    for (const r of ordered) { if (r.recommended && r.optionId === r.recommended) n += 1; else break; }
    streaks[kind] = n;
  }
  return { revision: readRevision(ctx), humanDecided, gesturesToday, streaks, rejectedPlans, unsettledContinuations, source };
}

/**
 * Ids of decided cards whose post-response effects are not settled (restart replay), one page after the
 * `afterSeq` cursor. Terminally failed markers (`terminal: true`) wait for a manual retry and are skipped. The
 * json filter only touches decided rows.
 * @param {any} ctx @param {Record<string, any>} p
 */
function queryPendingEffects(ctx, p) {
  const limit = Math.min(1000, Math.max(1, Number.isSafeInteger(p?.limit) ? p.limit : 500));
  const afterSeq = Number.isSafeInteger(p?.afterSeq) ? p.afterSeq : -1;
  const rows = ctx.prepare(`SELECT id, workspace_key, seq FROM decisions WHERE status = 'decided' AND seq > ?
    AND json_extract(doc_json, '$.postEffects.status') IN ('pending', 'failed')
    AND COALESCE(json_extract(doc_json, '$.postEffects.terminal'), 0) = 0 ORDER BY seq LIMIT ?`).all(afterSeq, limit);
  return { items: rows.map((r) => ({ id: String(r.id), workspaceFolder: String(r.workspace_key), seq: Number(r.seq) })) };
}

/** @param {any} ctx */
function queryPendingWorkspaces(ctx) {
  const rows = ctx.prepare("SELECT DISTINCT workspace_key FROM decisions WHERE status = 'pending' ORDER BY workspace_key").all();
  return { workspaces: rows.map((r) => String(r.workspace_key || '')).filter(Boolean) };
}

/** @param {any} ctx */
function queryRevision(ctx) {
  return { revision: readRevision(ctx) };
}

/** The store file must be bound to the generation the runtime expects. */
function queryVerifyDataset(ctx, p) {
  if (!p || typeof p.datasetGeneration !== 'string' || !DATASET_GENERATION_PATTERN.test(p.datasetGeneration)) refuse('decision_dataset_invalid');
  const row = ctx.prepare('SELECT dataset_generation FROM storage_dataset_binding WHERE id = 1').get();
  if (!row) refuse('decision_store_unbound');
  if (row.dataset_generation !== p.datasetGeneration) refuse('decision_generation_mismatch', { bound: row.dataset_generation });
  return { datasetGeneration: row.dataset_generation };
}

// Keep the workspace order supplied by the route and avoid transferring full
// actionable cards over the worker boundary for banners and badges.
function queryPendingViews(ctx, { homes, view }) {
  const statement = ctx.prepare("SELECT doc_json FROM decisions WHERE workspace_key = ? AND status = 'pending' ORDER BY seq");
  return { lists: homes.map(home => statement.all(home).map(({ doc_json }) => {
    const { id, kind, status, title, question, summary, why, revision, workspaceFolder, createdAt, subject, origin } = JSON.parse(doc_json);
    if (view === 'badges') return { id, kind, status };
    // The chat panel shows `summary`/`why` and archives with `revision` and `workspaceFolder`.
    return { id, status, title, question, summary, why, revision, workspaceFolder: workspaceFolder || home, createdAt, subject, origin };
  })) };
}

export const queries = Object.freeze({
  [`${COMMAND_PREFIX}pendingViews`]: queryPendingViews,
  ...RECEIPT_QUERIES,
  [`${COMMAND_PREFIX}list`]: queryList,
  [`${COMMAND_PREFIX}get`]: queryGet,
  [`${COMMAND_PREFIX}events`]: queryEvents,
  [`${COMMAND_PREFIX}history`]: queryHistory,
  [`${COMMAND_PREFIX}pendingWorkspaces`]: queryPendingWorkspaces,
  [`${COMMAND_PREFIX}summary`]: querySummary,
  [`${COMMAND_PREFIX}pendingEffects`]: queryPendingEffects,
  [`${COMMAND_PREFIX}revision`]: queryRevision,
  [`${COMMAND_PREFIX}verifyDataset`]: queryVerifyDataset,
});

/**
 * Promise facade over a started storage worker host. Every mutation needs a caller-owned `commandId`.
 *
 * @param {{ host: any, datasetGeneration: string, writeGate?: unknown }} options
 */
export function createDecisionsStore({ host, datasetGeneration, writeGate } = /** @type {any} */ ({})) {
  if (!host || typeof host.query !== 'function') throw new TypeError('Decisions store needs a worker host');
  if (typeof datasetGeneration !== 'string' || !DATASET_GENERATION_PATTERN.test(datasetGeneration)) {
    throw new TypeError('Decisions store needs a dataset generation');
  }
  const gate = writeGate ?? host.writeGate;
  const write = async (operation, args) => {
    const { commandId, priority, deadlineMs, signal, error, ...payload } = args;
    assertWriteAllowed(gate);
    const reply = await executeCommand(host, /** @type {any} */ ({ datasetGeneration, commandId, name: COMMAND_PREFIX + operation, payload, priority, deadlineMs, signal, error, writeGate: gate }));
    return reply.result;
  };
  const read = (name, args) => host.query(COMMAND_PREFIX + name, args);
  return Object.freeze({
    create: (args) => write('create', args),
    change: (args) => write('change', args),
    annotate: (args) => write('annotate', args),
    effects: (args) => write('effects', args),
    summary: (args) => read('summary', args),
    pendingEffects: (args) => read('pendingEffects', args || {}),
    events: (args) => read('events', args),
    history: (args) => read('history', args),
    pendingViews: (args) => read('pendingViews', args),
    pendingWorkspaces: () => read('pendingWorkspaces', {}),
    list: (args) => read('list', args),
    get: (args) => read('get', args),
    revision: () => read('revision', {}),
    verifyDataset: (args) => read('verifyDataset', args),
    resolveUnknown: (args) => {
      const { commandId, priority, deadlineMs, signal, error, operation, ...payload } = args;
      return resolveUnknown(host, { datasetGeneration, commandId, name: COMMAND_PREFIX + operation, payload, error });
    },
  });
}

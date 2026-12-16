/**
 * Archive finished delegations without dropping idempotency keys or live work.
 *
 * Archiving is lossy: the report is cut to RETENTION_REPORT_MAX characters and
 * the task text is cleared. Rows are never deleted. Only terminal rows whose
 * outbox and parent mailbox are fully delivered qualify; the full text stays
 * in the child and parent chat histories.
 */

import { isActiveDelegationStatus, isDelegationSlotOccupied } from './delegation-status.js';
import { DELEGATION_VERDICTS, parseDelegationVerdict } from './delegation-verdict.js';
import { buildMailboxReplyFingerprint } from './delegation-mailbox.js';
import {
  getDelegationById,
  listDelegationIdsForRetention,
  listDelegationsForRetention,
  updateDelegationRecordsBatch,
} from './persist/delegations-persist.js';
import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { getDelegationStoreBackend } from './persist/delegation-store-backend.js';
import { openDelegationSqlite } from './persist/delegation-sqlite.js';
import { createSliceBudget, runBackgroundJob, yieldToLoop } from './periodic-job-runner.js';
import {
  hashMailboxBody,
  loadMailboxMessages,
  trimMailboxBodiesBatch,
  updateMailboxMessagesBatch,
} from './persist/delegation-mailbox-persist.js';
import { listTodos } from './persist/todos-store.js';
import { resolveDataPath } from './runtime-paths.js';
import { groupMailboxByDelegation, describeDelegationMailbox } from './delegation-query.js';

/** @typedef {import('./shared-types/index.js').DelegationRecord} DelegationRecord */

const DAY_MS = 24 * 60 * 60 * 1000;
/** Hard ceiling: every eligible finished row is archived after this long. */
export const DELEGATION_RETENTION_MS = 30 * DAY_MS;
/** Rows of a `done` leaf, or with no leaf at all, are archived after this long. */
export const DELEGATION_TRIM_AFTER_MS = readTrimAfterMs();
export const DELEGATION_IDEMPOTENCY_TOMBSTONE_MS = 90 * DAY_MS;
// Exported so the review snapshot can detect a retained (possibly trimmed)
// attempt history and settle it as `unknown` instead of guessing (§11).
export const MAX_ATTEMPT_HISTORY = 20;
const MAX_OUTBOX_HISTORY = 40;
/** Must match RETENTION_REPORT_MAX in `todo-review-read.js` (report_trimmed link). */
const RETENTION_REPORT_MAX = 2000;
/**
 * Archived rows older than this drop their verify evidence detail (test manifest entries and output tails) and keep
 * the outcome, ids and per-test pass/fail. That detail was over half of the store, and every full read at boot
 * parsed and cloned it.
 */
export const DELEGATION_VERIFY_COMPACT_AFTER_MS = 7 * DAY_MS;
/** Delivered mailbox bodies keep this many characters after trimming. */
export const MAILBOX_BODY_PREVIEW = 240;
/**
 * Rows per write transaction on the SQLite backend. Retention yields the event loop between chunks, so one
 * pass never holds it for the whole store (the JSON backend still writes once: each write rewrites the file).
 */
export const DELEGATION_RETENTION_WRITE_CHUNK = 15;
/**
 * Chunks between two off-thread WAL checkpoints: about 200 rewritten rows, well below SQLite's
 * 1000-page auto-checkpoint, so that checkpoint never lands in a main-thread commit.
 */
const CHUNKS_PER_CHECKPOINT = 13;

/**
 * @returns {number}
 */
function readTrimAfterMs() {
  const raw = Number(process.env.CRETLI_DELEGATION_TRIM_AFTER_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 3 * DAY_MS;
}

/**
 * @param {Record<string, any>} row
 * @param {Record<string, any>[]} [mailboxRows]
 * @returns {boolean}
 */
function canArchiveDelegation(row, mailboxRows = []) {
  if (isActiveDelegationStatus(row.status)) return false;
  if (isDelegationSlotOccupied(row)) return false;
  if (String(row.runStoppingAt || '').trim()) return false;
  if (String(row.acceptState || '') === 'uncertain') return false;
  // Two-stage delivery: an outbox item is marked delivered once the mailbox row
  // exists; the parent has the report only when that row is delivered too.
  const outbox = Array.isArray(row.outbox) ? row.outbox : [];
  if (outbox.some((item) => !String(item.deliveredAt || '').trim())) return false;
  const mailbox = describeDelegationMailbox(mailboxRows);
  if (mailbox.pendingMailbox || mailbox.failedMailbox || mailbox.retryableDelivery) return false;
  return true;
}

/**
 * Leaf status lookup with one todo read per workspace and pass. The reads go through the async
 * facade up front, so the returned probe stays synchronous for the planner.
 *
 * @param {DelegationRecord[]} delegations rows whose workspaces are probed
 * @returns {Promise<(row: DelegationRecord) => boolean>} true while the row's leaf is still open
 */
async function createOpenLeafProbe(delegations) {
  /** @type {Map<string, Map<string, string>>} */
  const statusByWorkspace = new Map();
  const workspaces = new Set();
  for (const row of delegations) {
    if (String(row?.leafId || '').trim()) workspaces.add(String(row?.workspaceFolder || '').trim());
  }
  workspaces.delete('');
  for (const workspace of workspaces) {
    /** @type {Map<string, string>} */
    const statuses = new Map();
    try {
      for (const item of (await listTodos(resolveDataPath(), workspace)).items || []) {
        statuses.set(String(item.id || ''), String(item.status || ''));
      }
    } catch {
      // Unreadable todos: treat every leaf as open so nothing is trimmed early.
      statuses.set('*', 'open');
    }
    statusByWorkspace.set(workspace, statuses);
  }
  return (row) => {
    const leafId = String(row?.leafId || '').trim();
    const workspace = String(row?.workspaceFolder || '').trim();
    if (!leafId || !workspace) return false;
    const statuses = statusByWorkspace.get(workspace);
    if (!statuses || statuses.has('*')) return true;
    // Only a leaf seen as `done` releases the early trim. A leaf missing from
    // the loaded todos (deleted, or a workspace key mismatch) waits for the
    // 30-day ceiling, like any other open leaf.
    return statuses.get(leafId) !== 'done';
  };
}

/**
 * Patch that archives one row. The verdict is persisted from the FULL report
 * first: it is usually the last line, which the cut would drop.
 *
 * @param {Record<string, any>} row
 * @param {number} now
 * @returns {Record<string, unknown>}
 */
function buildArchivePatch(row, now) {
  const report = String(row.report || '');
  const stored = String(row.reportVerdict || '').trim();
  const parsed = stored ? '' : parseDelegationVerdict(report);
  return {
    planMarkdown: '',
    sourceText: '',
    report: report.slice(0, RETENTION_REPORT_MAX),
    ...(parsed && DELEGATION_VERDICTS.includes(parsed) && parsed !== 'unspecified' ? { reportVerdict: parsed } : {}),
    archivedAt: new Date(now).toISOString(),
  };
}

/**
 * Compact form of a stored `verifyResult`, or null when it is already compact (or absent).
 *
 * @param {any} verifyResult
 * @returns {Record<string, any> | null}
 */
export function compactVerifyResult(verifyResult) {
  if (!verifyResult || typeof verifyResult !== 'object' || Array.isArray(verifyResult)) return null;
  const results = Array.isArray(verifyResult.results) ? verifyResult.results : null;
  const hasDetail = verifyResult.manifest !== undefined
    || String(verifyResult.outputTail || '') !== ''
    || Boolean(results?.some((row) => String(row?.outputTail || '') !== ''));
  if (!hasDetail) return null;
  const { manifest: _manifest, ...rest } = verifyResult;
  return {
    ...rest,
    outputTail: '',
    ...(results ? { results: results.map((row) => ({ ...row, outputTail: '' })) } : {}),
  };
}

/**
 * @param {Record<string, any>} row
 * @param {number} now
 * @param {number} afterMs
 * @returns {boolean}
 */
function isOlderThan(row, now, afterMs) {
  const at = Date.parse(String(row.finishedAt || row.lastTransitionAt || row.createdAt || ''));
  return Number.isFinite(at) && now - at >= afterMs;
}

/**
 * @param {Record<string, any>[]} delegations
 * @param {Map<string, Record<string, any>[]>} mailboxById
 * @param {{ now: number, retentionMs: number, trimAfterMs: number, verifyCompactAfterMs: number, isLeafOpen: (row: DelegationRecord) => boolean }} ctx
 * @returns {Promise<{ updates: PlannedUpdate[], archived: number, trimmed: number }>}
 */
async function planDelegationUpdates(delegations, mailboxById, ctx) {
  const updates = [];
  let archived = 0;
  let trimmed = 0;
  const budget = createSliceBudget();
  for (const row of delegations) {
    const pause = budget.maybeYield();
    if (pause) await pause;
    if (!canArchiveDelegation(row, mailboxById.get(row.id) || [])) continue;
    const attempts = Array.isArray(row.attempts) ? row.attempts : [];
    const outbox = Array.isArray(row.outbox) ? row.outbox : [];
    const nextAttempts = attempts.slice(-MAX_ATTEMPT_HISTORY);
    const nextOutbox = outbox.filter((item) => String(item.deliveredAt || '').trim()).slice(-MAX_OUTBOX_HISTORY);
    const dueAfter = ctx.isLeafOpen(row) ? ctx.retentionMs : Math.min(ctx.trimAfterMs, ctx.retentionMs);
    const shouldArchive = !String(row.archivedAt || '').trim() && isOlderThan(row, ctx.now, dueAfter);
    // Only archived rows (leaf done, or past the hard ceiling) lose their verify detail: an open leaf's review gate
    // may still read the evidence of its latest implement.
    const compactVerify = (shouldArchive || String(row.archivedAt || '').trim())
      && isOlderThan(row, ctx.now, ctx.verifyCompactAfterMs)
      ? compactVerifyResult(row.verifyResult)
      : null;
    if (!shouldArchive && !compactVerify && nextAttempts.length === attempts.length && nextOutbox.length === outbox.length) continue;
    const tombstoneUntil = new Date(ctx.now + DELEGATION_IDEMPOTENCY_TOMBSTONE_MS).toISOString();
    updates.push({
      id: row.id,
      kind: shouldArchive ? 'archive' : 'trim',
      guard: rowGuard(row),
      patch: {
        attempts: nextAttempts,
        outbox: nextOutbox,
        ...(shouldArchive ? buildArchivePatch(row, ctx.now) : {}),
        ...(compactVerify ? { verifyResult: compactVerify } : {}),
        tombstoneUntil: row.tombstoneUntil || tombstoneUntil,
      },
    });
    if (shouldArchive) archived += 1;
    else trimmed += 1;
  }
  return { updates, archived, trimmed };
}

/**
 * Delivered bodies older than the trim age, for jobs that are no longer live.
 * The replay fingerprint keeps working through the stored body hash.
 *
 * @param {Record<string, any>[]} mailboxRows
 * @param {Map<string, Record<string, any>>} delegationById
 * @param {{ now: number, trimAfterMs: number }} ctx
 * @returns {Promise<Array<{ id: string, body: string, bodyHash: string, bodyLength: number, requestHash?: string }>>}
 */
async function planMailboxTrims(mailboxRows, delegationById, ctx) {
  const trims = [];
  const budget = createSliceBudget();
  for (const row of mailboxRows) {
    const pause = budget.maybeYield();
    if (pause) await pause;
    if (String(row.status || '') !== 'delivered') continue;
    if (String(row.bodyTrimmedAt || '').trim()) continue;
    const at = Date.parse(String(row.deliveredAt || row.createdAt || ''));
    if (!Number.isFinite(at) || ctx.now - at < ctx.trimAfterMs) continue;
    const body = String(row.body || '');
    if (body.trim().length <= MAILBOX_BODY_PREVIEW) continue;
    const job = row.delegationId ? delegationById.get(String(row.delegationId)) : null;
    if (job && (isActiveDelegationStatus(job.status) || isDelegationSlotOccupied(job))) continue;
    const bodyHash = hashMailboxBody(body);
    const preview = `${body.trim().slice(0, MAILBOX_BODY_PREVIEW)}\n\n[Trimmed by retention: ${body.trim().length} characters. The full message is in the recipient chat history.]`;
    const trimmedRow = { ...row, body: preview, bodyHash, bodyTrimmedAt: 'pending' };
    trims.push({
      id: row.id,
      body: preview,
      bodyHash,
      bodyLength: body.trim().length,
      // The old redirect stored the full-body fingerprint here; rewrite it in
      // the digest form in the same write. Empty stays empty.
      ...(String(row.requestHash || '').trim() ? { requestHash: buildMailboxReplyFingerprint(trimmedRow) } : {}),
    });
  }
  return trims;
}

/**
 * @typedef {{ id: string, kind: 'archive' | 'trim', guard: string, patch: Record<string, unknown> }} PlannedUpdate
 */

/**
 * Fingerprint of the whole record a patch was computed from. The patch rewrites attempts, outbox, report,
 * verifyResult and more, so any change to the record while retention yielded the loop (a resumed job, a new
 * attempt or outbox item, a freshly recorded verify result) makes the patch stale: the row is skipped and the
 * next pass plans it again from the current state. Used for both backends.
 *
 * @param {Record<string, any>} row
 * @returns {string}
 */
function rowGuard(row) {
  return createHash('sha256').update(JSON.stringify(row)).digest('hex');
}

/**
 * Planned updates whose record is still exactly the one they were planned from. Runs synchronously right
 * before the write, so nothing can change the rows in between.
 *
 * @param {PlannedUpdate[]} updates
 * @returns {PlannedUpdate[]}
 */
function currentUpdates(updates) {
  return updates.filter((u) => {
    const current = getDelegationById(u.id);
    return Boolean(current) && rowGuard(current) === u.guard;
  });
}

/**
 * Retention candidates. On SQLite only the ids are read at once; the rows are parsed in slices with a loop
 * yield between them (one parse of every candidate held the loop for tens of milliseconds per thousand rows).
 *
 * @param {{ maxAttempts: number, maxOutbox: number }} limits
 * @returns {Promise<Record<string, any>[]>}
 */
async function loadRetentionCandidates(limits) {
  const ids = listDelegationIdsForRetention(limits);
  if (ids === null) return listDelegationsForRetention(limits);
  const budget = createSliceBudget();
  const rows = [];
  for (const id of ids) {
    const pause = budget.maybeYield();
    if (pause) await pause;
    const row = getDelegationById(id);
    if (row) rows.push(row);
  }
  return rows;
}

/**
 * Worker source: a second connection that runs a PASSIVE WAL checkpoint on request. Retention writes a lot
 * of WAL at once; without this, SQLite's auto-checkpoint (copy + fsync) ran inside a main-thread commit
 * every ~1000 pages and held the loop for 35-55 ms. A PASSIVE checkpoint never blocks the writer.
 */
const CHECKPOINT_WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(workerData.file);
db.exec('PRAGMA busy_timeout = 1000');
parentPort.on('message', (msg) => {
  if (msg === 'close') { try { db.close(); } catch {} process.exit(0); }
  try { db.exec('PRAGMA wal_checkpoint(PASSIVE)'); } catch {}
  parentPort.postMessage('done');
});
`;

/**
 * Off-thread WAL checkpointer for the delegation database, or null when it cannot be started (then SQLite's
 * own auto-checkpoint still runs, as before).
 *
 * @returns {{ checkpoint: () => Promise<void>, close: () => void } | null}
 */
function startWalCheckpointer() {
  let file = '';
  try {
    file = String(openDelegationSqlite().location() || '');
  } catch {
    return null;
  }
  if (!file) return null;
  /** @type {Worker} */
  let worker;
  try {
    worker = new Worker(CHECKPOINT_WORKER_SOURCE, { eval: true, workerData: { file } });
  } catch {
    return null;
  }
  let broken = false;
  worker.on('error', () => { broken = true; });
  worker.on('exit', () => { broken = true; });
  return {
    checkpoint: () => (broken ? Promise.resolve() : new Promise((resolve) => {
      const done = () => { worker.off('exit', done); resolve(); };
      worker.once('message', done);
      worker.once('exit', done);
      worker.postMessage('checkpoint');
    })),
    close: () => { if (!broken) worker.postMessage('close'); },
  };
}

/**
 * Write one guarded chunk.
 *
 * @param {PlannedUpdate[]} chunk
 * @returns {PlannedUpdate[]} the updates actually applied
 */
function writeGuardedChunk(chunk) {
  const fresh = currentUpdates(chunk);
  if (!fresh.length) return [];
  const written = updateDelegationRecordsBatch(fresh.map(({ id, patch }) => ({ id, patch })));
  // The batch skips only rows that vanished; the guard just read every one of them in this same tick.
  return written === fresh.length ? fresh : fresh.slice(0, written);
}

/**
 * Write planned delegation patches in chunks, yielding the event loop between them (SQLite), or in one
 * guarded batch (JSON: every write rewrites the file).
 *
 * @param {PlannedUpdate[]} updates
 * @returns {Promise<PlannedUpdate[]>} the updates actually applied
 */
async function writeDelegationUpdatesInChunks(updates) {
  if (getDelegationStoreBackend() !== 'sqlite') return writeGuardedChunk(updates);
  /** @type {PlannedUpdate[]} */
  const applied = [];
  const checkpointer = updates.length > DELEGATION_RETENTION_WRITE_CHUNK ? startWalCheckpointer() : null;
  try {
    for (let i = 0; i < updates.length; i += DELEGATION_RETENTION_WRITE_CHUNK) {
      // The checkpoint runs in the worker while this thread waits, so the loop stays free.
      const chunkIndex = i / DELEGATION_RETENTION_WRITE_CHUNK;
      if (i > 0) await (checkpointer && chunkIndex % CHUNKS_PER_CHECKPOINT === 0 ? checkpointer.checkpoint() : yieldToLoop());
      applied.push(...writeGuardedChunk(updates.slice(i, i + DELEGATION_RETENTION_WRITE_CHUNK)));
    }
  } finally {
    checkpointer?.close();
  }
  return applied;
}

/**
 * Run a mailbox batch writer over `rows` in chunks (SQLite) or once (JSON), yielding between chunks.
 *
 * @template T
 * @param {T[]} rows
 * @param {(chunk: T[]) => number} write
 * @returns {Promise<number>}
 */
async function writeMailboxInChunks(rows, write) {
  if (getDelegationStoreBackend() !== 'sqlite') return write(rows);
  let written = 0;
  for (let i = 0; i < rows.length; i += DELEGATION_RETENTION_WRITE_CHUNK) {
    if (i > 0) await yieldToLoop();
    written += write(rows.slice(i, i + DELEGATION_RETENTION_WRITE_CHUNK));
  }
  return written;
}

/**
 * Characters a patch removes from the fields it rewrites (dry-run estimate).
 *
 * @param {Record<string, any>} row
 * @param {Record<string, unknown>} patch
 * @returns {number}
 */
function estimateSavedChars(row, patch) {
  let saved = 0;
  for (const key of ['report', 'sourceText', 'planMarkdown', 'body', 'requestHash', 'attempts', 'outbox', 'verifyResult']) {
    if (patch[key] === undefined) continue;
    saved += JSON.stringify(row[key] ?? '').length - JSON.stringify(patch[key] ?? '').length;
  }
  return Math.max(0, saved);
}

/**
 * Retention pass. Runs as background work: storage requests use the `background` queue class, planning
 * yields the event loop every BACKGROUND_SLICE_MS and writes go in chunks of DELEGATION_RETENTION_WRITE_CHUNK.
 *
 * @param {{ now?: number, retentionMs?: number, trimAfterMs?: number, verifyCompactAfterMs?: number, isLeafOpen?: (row: DelegationRecord) => boolean, dryRun?: boolean }} [options]
 * @returns {Promise<{ archived: number, trimmed: number, mailboxTrimmed: number, savedChars?: number }>}
 */
export function applyDelegationRetention(options = {}) {
  return runBackgroundJob(() => runDelegationRetention(options));
}

/**
 * @param {Parameters<typeof applyDelegationRetention>[0]} options
 * @returns {ReturnType<typeof applyDelegationRetention>}
 */
async function runDelegationRetention(options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const retentionMs = Number(options.retentionMs) > 0 ? Number(options.retentionMs) : DELEGATION_RETENTION_MS;
  const trimAfterMs = Number(options.trimAfterMs) > 0 ? Number(options.trimAfterMs) : DELEGATION_TRIM_AFTER_MS;
  const verifyCompactAfterMs = Number(options.verifyCompactAfterMs) > 0 ? Number(options.verifyCompactAfterMs) : DELEGATION_VERIFY_COMPACT_AFTER_MS;
  const mailboxRows = loadMailboxMessages();
  await yieldToLoop();
  const delegations = /** @type {DelegationRecord[]} */ (await loadRetentionCandidates({ maxAttempts: MAX_ATTEMPT_HISTORY, maxOutbox: MAX_OUTBOX_HISTORY }));
  const isLeafOpen = typeof options.isLeafOpen === 'function' ? options.isLeafOpen : await createOpenLeafProbe(delegations);
  const planned = await planDelegationUpdates(delegations, groupMailboxByDelegation(mailboxRows), {
    now, retentionMs, trimAfterMs, verifyCompactAfterMs, isLeafOpen,
  });
  const delegationById = new Map(delegations.map((/** @type {Record<string, any>} */ row) => [String(row.id), row]));
  const mailboxTrims = await planMailboxTrims(mailboxRows, delegationById, { now, trimAfterMs });
  if (options.dryRun === true) {
    const mailboxById = new Map(mailboxRows.map((/** @type {Record<string, any>} */ row) => [String(row.id), row]));
    const savedChars = planned.updates.reduce((sum, u) => sum + estimateSavedChars(delegationById.get(String(u.id)) || {}, u.patch), 0)
      + mailboxTrims.reduce((sum, u) => sum + estimateSavedChars(mailboxById.get(String(u.id)) || {}, u), 0);
    return { archived: planned.archived, trimmed: planned.trimmed, mailboxTrimmed: mailboxTrims.length, savedChars };
  }
  // Chunked writes (SQLite): a single transaction over every row held the loop for the whole store.
  const applied = await writeDelegationUpdatesInChunks(planned.updates);
  const archived = applied.filter((u) => u.kind === 'archive').length;
  const trimmed = applied.length - archived;
  const mailboxTrimmed = await writeMailboxInChunks(mailboxTrims, (chunk) => trimMailboxBodiesBatch(chunk));
  const cleared = mailboxRows.filter((/** @type {Record<string, any>} */ row) => {
    if (String(row.status || '') !== 'delivered') return false;
    const at = Date.parse(String(row.deliveredAt || row.createdAt || ''));
    if (!Number.isFinite(at) || now - at < retentionMs) return false;
    // Already cleared on an earlier pass: do not rewrite the mailbox file again.
    return Boolean(String(row.extraInstructions || '').trim());
  });
  const extraCleared = await writeMailboxInChunks(
    cleared.map((/** @type {Record<string, any>} */ row) => ({ id: row.id, patch: { extraInstructions: '' } })),
    (chunk) => updateMailboxMessagesBatch(chunk),
  );
  // Counts reflect the patches actually written, not the plan (stale rows were skipped by the guard).
  return { archived, trimmed: trimmed + extraCleared, mailboxTrimmed };
}

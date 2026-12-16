/**
 * SQLite implementation of the row-level `TodoRepository` (docs/todo-scalable-architecture.md section 3.1)
 * over the storage worker's `todos.rows.*` handlers (lib/storage/todos-rows.js).
 *
 * Every read is bounded (`limit <= 200`, no `listAll`); every mutation is one receipt-wrapped worker
 * transaction that returns the affected row and a `ChangeSet`
 * (`{ id, statusBefore, statusAfter, planApprovedChanged, parentChanges[], countsDelta, revision }`).
 * Nothing on this side reads or serializes a whole workspace: domain derivation (counters, roll-up,
 * readiness facts, FTS, idempotency mapping) runs inside the worker transaction.
 *
 * Receipts: each mutation gets a caller-owned or generated `commandId`. A rejection with `unknown_commit`
 * is reconciled with `resolveUnknown` for the same arguments: `committed` returns the stored result with
 * `replayed: true`; `not_committed` re-submits once with the same `commandId` (a duplicate is impossible:
 * the receipt and the mutation share one transaction).
 *
 * Errors carry `code` (`CONFLICT` for CAS / identity conflicts, `NOT_FOUND`, `VALIDATION`,
 * `TODO_IN_BULK_JOB` for a fenced subtree, retryable) and `kind` (the worker's `conflictKind`).
 */
import { createHash, randomUUID } from 'node:crypto';
import { clampTodoPageLimit } from '../todo-light-row.js';

export const SQLITE_REPOSITORY_PAGE_MAX = 200;

const NOT_FOUND_KINDS = new Set(['todo_not_found', 'todo_job_not_found']);
const VALIDATION_KINDS = new Set([
  'todo_invalid_input', 'todo_invalid_item', 'todo_invalid_patch', 'todo_invalid_status', 'todo_invalid_workspace', 'todo_invalid_position',
  'todo_invalid_review', 'todo_invalid_move', 'todo_now_required', 'todo_depth', 'todo_cycle', 'todo_archive_not_done', 'todo_not_archived',
  'todo_subtree_too_large', 'todo_job_id_required',
]);

/**
 * @param {string} code
 * @param {string} message
 * @param {Record<string, any>} [extra]
 * @returns {Error & { code: string, kind?: string, details?: Record<string, any> }}
 */
function repoError(code, message, extra = {}) {
  const err = /** @type {any} */ (new Error(message));
  err.code = code;
  Object.assign(err, extra);
  return err;
}

/** Map a worker refusal to the repository error contract. @param {any} err */
function mapError(err) {
  const kind = err?.details?.conflictKind;
  if (err?.code !== 'conflict' || !kind) return err;
  const code = NOT_FOUND_KINDS.has(kind) ? 'NOT_FOUND'
    : VALIDATION_KINDS.has(kind) ? 'VALIDATION'
      : kind === 'todo_in_bulk_job' ? 'TODO_IN_BULK_JOB'
        : 'CONFLICT';
  return repoError(code, `${err.message}`, { kind, details: err.details, retryable: kind === 'todo_in_bulk_job' || kind === 'todo_bulk_job_limit', cause: err });
}

/** Canonical JSON (sorted keys) for the idempotency argument digest. @param {unknown} v @returns {string} */
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

/** @param {unknown} v */
function text(v) {
  return v == null ? '' : String(v).trim();
}

/** Same normalisation as the JSON repository (numeric strings parsed, floats floored, invalid -> default). */
const clampLimit = clampTodoPageLimit;

/** Positional input of existing API/MCP callers (`siblingIndex`) becomes a position between neighbours. */
function positionOf(opts) {
  if (opts?.position && typeof opts.position === 'object') return opts.position;
  if (Number.isSafeInteger(opts?.siblingIndex) && opts.siblingIndex >= 0) return { index: opts.siblingIndex };
  return undefined;
}

/**
 * @param {{
 *   store: { rows: Record<string, (args: any) => Promise<any>> },
 *   now?: () => string,
 *   newId?: () => string,
 * }} deps `store` is `createTodosStore(...)` of lib/storage/todos-store.js
 */
export function createSqliteTodoRepository(deps) {
  const rows = deps?.store?.rows;
  if (!rows || typeof rows.create !== 'function') throw new TypeError('createSqliteTodoRepository needs a todos store with row handlers');
  const now = deps.now ?? (() => new Date().toISOString());
  const newId = deps.newId ?? (() => randomUUID());

  /**
   * Submit one receipt-wrapped command and reconcile `unknown_commit`.
   *
   * @param {string} operation
   * @param {Record<string, any>} payload
   * @param {string} [commandId]
   */
  async function command(operation, payload, commandId) {
    const args = { ...payload, commandId: commandId || `todo-${operation}-${randomUUID()}` };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const out = await rows[operation](args);
        return { ...out.result, replayed: Boolean(out.replayed) };
      } catch (err) {
        if (/** @type {any} */ (err)?.code !== 'unknown_commit') throw mapError(err);
        const resolved = await rows.resolveUnknown({ ...args, operation, error: err });
        if (resolved.outcome === 'committed') return { ...resolved.result, replayed: true };
        // not_committed: the receipt proves nothing ran; the same commandId may be submitted again.
      }
    }
    throw repoError('UNKNOWN_COMMIT', `Todo command ${operation} could not be confirmed`, { commandId: args.commandId });
  }

  /** @param {string} name @param {Record<string, any>} args */
  async function query(name, args) {
    try {
      return await rows[name](args);
    } catch (err) {
      throw mapError(err);
    }
  }

  const repo = {
    // ----- bounded reads -----
    async getRow(ws, id) {
      return (await query('queryGet', { ws, id: text(id) }))?.row ?? null;
    },
    /** Full item, dense `siblingIndex` (null + `approximate` above 10 000 siblings) and derived aggregates. */
    async getDetail(ws, id) {
      return query('queryDetail', { ws, id: text(id) });
    },
    async listPage(ws, opts = {}) {
      return query('queryListPage', { ws, filter: opts.filter ?? {}, cursor: opts.cursor ?? null, limit: clampLimit(opts.limit) });
    },
    async listChildren(ws, parentId, opts = {}) {
      return query('queryListChildren', { ws, parentId: text(parentId), cursor: opts.cursor ?? null, limit: clampLimit(opts.limit), archived: opts.archived === true });
    },
    async counts(ws) {
      return query('queryCounts', { ws });
    },
    async search(ws, searchText, opts = {}) {
      return query('querySearch', { ws, text: String(searchText ?? ''), cursor: opts.cursor ?? null, limit: clampLimit(opts.limit), archived: opts.archived === true });
    },
    async readyLeaves(ws, opts = {}) {
      const result = await query('queryReadyLeaves', { ws, limit: clampLimit(opts.limit), cursor: opts.cursor ?? null, rootId: text(opts.rootId) });
      return { ...result, revision: await repo.revision(ws) };
    },
    /** One chunk of a pre-order subtree walk; pass `cursor` back for the next chunk (null = done). */
    async streamSubtree(ws, rootId, opts = {}) {
      return query('queryStreamSubtree', { ws, rootId: text(rootId), cursor: opts.cursor ?? null, limit: opts.limit });
    },
    /** Async iterator over `streamSubtree` chunks (resumable from any yielded cursor). */
    async* iterateSubtree(ws, rootId, opts = {}) {
      let cursor = opts.cursor ?? null;
      do {
        const page = await repo.streamSubtree(ws, rootId, { cursor, limit: opts.limit });
        yield page;
        cursor = page.cursor;
      } while (cursor);
    },
    /** Bounded neighbourhood (ancestors, the item, up to 200 children) for small-set decisions. */
    async closure(ws, id) {
      return query('queryClosure', { ws, id: text(id) });
    },
    async revision(ws) {
      return (await query('queryRevision', { ws })).revision;
    },
    async job(jobId) {
      return (await query('queryJob', { jobId })).job;
    },
    /** Drift verifier: stored counters/roll-ups vs a recomputation (monitor only). */
    async verify(ws) {
      return query('queryVerify', { ws });
    },

    // ----- mutations (one transaction each, ChangeSet out) -----
    /**
     * Create one todo. `idempotencyKey` is recorded in `todo_idempotency` in the same transaction; a retry
     * with the same key and arguments returns the existing row (`idempotentReplay: true`), other arguments
     * are refused (`idempotency_mismatch`).
     * @param {string} ws
     * @param {Record<string, any>} [input] todo fields plus `id`, `idempotencyKey`, `siblingIndex`, `position`
     * @param {Record<string, any>} [opts]
     */
    async create(ws, input = {}, opts = {}) {
      const { id: givenId, idempotencyKey, siblingIndex, position, ...fields } = input;
      const title = typeof fields.title === 'string' ? fields.title.trim() : '';
      if (!title) throw repoError('VALIDATION', 'title is required', { kind: 'todo_title_required' });
      const stamp = now();
      const item = {
        id: text(givenId) || newId(), ...fields, title, status: fields.status || 'idea',
        body: typeof fields.body === 'string' ? fields.body : '', createdAt: stamp, updatedAt: stamp,
      };
      const key = text(idempotencyKey ?? opts.idempotencyKey);
      const argsSha256 = key ? createHash('sha256').update(canonical({ ...input, idempotencyKey: undefined })).digest('hex') : undefined;
      return command('create', {
        ws, item, now: stamp, position: positionOf({ position: position ?? opts.position, siblingIndex }),
        ...(key ? { idempotencyKey: key, argsSha256 } : {}),
      }, opts.commandId);
    },
    /**
     * Patch fields with CAS on `expectedUpdatedAt`. `parentId` / `position` / `siblingIndex` reparent or reorder
     * in the same transaction; `appendChangelog` appends one entry stamped with the command time.
     */
    async patch(ws, id, patch = {}, opts = {}) {
      const { expectedUpdatedAt, siblingIndex, position, appendChangelog, unset, ...set } = patch;
      return command('patch', {
        ws, id: text(id), now: now(), set, unset, expectedUpdatedAt: text(expectedUpdatedAt ?? opts.expectedUpdatedAt) || undefined,
        position: positionOf({ position, siblingIndex }), ...(appendChangelog ? { appendChangelog } : {}),
        ...(opts.preserveUpdatedAt === true ? { preserveUpdatedAt: true } : {}),
      }, opts.commandId);
    },
    async move(ws, id, opts = {}) {
      return command('move', {
        ws, id: text(id), now: now(), parentId: text(opts.parentId), position: positionOf(opts), expectedUpdatedAt: text(opts.expectedUpdatedAt) || undefined,
      }, opts.commandId);
    },
    /** Archive a whole done subtree: inline up to 1000 rows, otherwise a fenced bulk job (`{ inline: false, job }`). */
    async archive(ws, id, opts = {}) {
      return command('archive', {
        ws, id: text(id), now: now(), expectedUpdatedAt: text(opts.expectedUpdatedAt) || undefined, jobId: opts.jobId || `job-${randomUUID()}`,
        ...(opts.forceJob ? { forceJob: true } : {}),
      }, opts.commandId);
    },
    async restore(ws, id, opts = {}) {
      return command('restore', {
        ws, id: text(id), now: now(), expectedUpdatedAt: text(opts.expectedUpdatedAt) || undefined, jobId: opts.jobId || `job-${randomUUID()}`,
        ...(opts.forceJob ? { forceJob: true } : {}),
      }, opts.commandId);
    },
    /** Delete a subtree of up to 1000 rows (archive larger ones). */
    async delete(ws, id, opts = {}) {
      return command('delete', { ws, id: text(id), now: now(), expectedUpdatedAt: text(opts.expectedUpdatedAt) || undefined }, opts.commandId);
    },
    /** Review write: CAS on `expectedGeneration`, idempotent on `decisionKey`, preserves `updatedAt`. */
    async reviewWrite(ws, id, opts = {}) {
      return command('reviewWrite', {
        ws, id: text(id), now: now(), review: opts.review,
        ...(Number.isSafeInteger(opts.expectedGeneration) ? { expectedGeneration: opts.expectedGeneration } : {}),
        ...(text(opts.decisionKey) ? { decisionKey: text(opts.decisionKey) } : {}),
      }, opts.commandId ?? (text(opts.sourceGeneration) ? `todo-review-${ws}-${id}-${opts.sourceGeneration}` : undefined));
    },
    /** Todo side of a coupled watcher command; `claim: true` re-validates eligibility in the transaction. */
    async watcherCommand(ws, id, opts = {}) {
      return command('watcherCommand', {
        ws, id: text(id), now: now(), set: opts.set ?? {}, unset: opts.unset, expectedUpdatedAt: text(opts.expectedUpdatedAt) || undefined,
        claim: opts.claim === true,
      }, opts.commandId);
    },
    /** Cross-workspace move: one transaction up to 1000 rows, otherwise a staged bulk job. */
    async moveWorkspace(sourceWs, targetWs, id, opts = {}) {
      return command('moveWorkspace', {
        sourceWs, targetWs, id: text(id), now: now(), targetParentId: text(opts.targetParentId), set: opts.set,
        expectedUpdatedAt: text(opts.expectedUpdatedAt) || undefined, jobId: opts.jobId || `job-${randomUUID()}`,
        ...(opts.forceJob ? { forceJob: true } : {}),
      }, opts.commandId);
    },
    /** Reparent a subtree through the fenced job protocol (journal + fence); the move itself is O(depth). */
    async reparentJob(ws, id, opts = {}) {
      return command('reparentJob', {
        ws, id: text(id), now: now(), parentId: text(opts.parentId), expectedUpdatedAt: text(opts.expectedUpdatedAt) || undefined,
        jobId: opts.jobId || `job-${randomUUID()}`,
      }, opts.commandId);
    },
    /** Advance a bulk job by one chunk (each chunk is its own transaction and receipt). */
    async jobStep(jobId, opts = {}) {
      return command('jobStep', { jobId, now: now(), limit: opts.limit }, opts.commandId);
    },
    /** Drive a job to completion (or `maxSteps`); resumable from the journal after a crash. */
    async runJob(jobId, opts = {}) {
      let last = null;
      for (let i = 0; i < (opts.maxSteps ?? Number.MAX_SAFE_INTEGER); i += 1) {
        last = await repo.jobStep(jobId, { limit: opts.limit });
        if (last.done) break;
      }
      return last;
    },
  };
  return repo;
}

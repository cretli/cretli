/**
 * SQLite backend of the todos facade (`lib/persist/todos-store.js`), selected by the `todos-backend.json`
 * marker. Production is NOT switched to it by this module (phase 2b wires startup, phase 4 the cutover).
 *
 * Row-level, not document-level (docs/todo-scalable-architecture.md section 3.1): every facade mutation is
 * one call of the SQLite `TodoRepository` (lib/persist/todo-repository-sqlite.js), i.e. one receipt-wrapped
 * worker transaction over the affected row and its O(depth) ancestor chain. There is no scratch overlay,
 * no committed-document cache and no whole-document read or serialization on the main thread.
 *
 * Facade contract on this backend (callers are converted to the repository in phase 3a):
 * - mutation results carry the affected row(s) and the ChangeSet: `{ item, items: [item], changeSet,
 *   partial: true }`. `items` holds ONLY the affected item, never the workspace;
 * - the whole-document readers are refused with `DOCUMENT_API_UNSUPPORTED` (use the repository's bounded
 *   reads: `listPage`, `listChildren`, `counts`, `search`, `readyLeaves`, `streamSubtree`);
 * - decision callbacks (`commitWatcherTodoCommand` `decide`/`fence`, `closeTodoLeafIfEligible` `guard`) get
 *   the bounded neighbourhood of the todo (ancestors, the item, up to 200 children) with `itemsPartial:
 *   true`; a claim is re-validated against authoritative rows inside the todo transaction;
 * - the autopilot nudge is derived from the ChangeSet (status, plan approval, parent roll-ups, create/delete)
 *   and published strictly after COMMIT.
 */
import { createSqliteTodoRepository } from './todo-repository-sqlite.js';
import { createSqliteContractRepository } from './todo-repository-sqlite-contract.js';
import { normalizeTodoReview, workspaceKeyFromCwd } from './todos-persist.js';
import { createMoveError, listMoveBlockers, requireTargetFolder, TODO_MOVE_ERROR_CODES, unlinkSourceChats } from './todos-legacy-move-adapter.js';
import {
  loadWorkspaceWatchersDocument, mutateWorkspaceWatcherRow, normalizeWorkspaceFolder, withWorkspaceWatchersFileLock,
  workspaceWatchersDocumentCasToken,
} from './workspace-watchers-persist.js';

const REVIEW_SUBJECT_KEYS = ['code', 'plan', 'other', 'aggregate'];

/** @param {string} code @param {string} message @returns {Error & { code: string }} */
function codedError(code, message) {
  const err = /** @type {Error & { code: string }} */ (new Error(message));
  err.code = code;
  return err;
}

/** @param {unknown} v */
function text(v) {
  return v == null ? '' : String(v).trim();
}

/** A ChangeSet that the watcher autopilot cares about (replaces the previous/next document diff). */
function changeSetNudges(changeSet) {
  if (!changeSet) return false;
  return changeSet.statusBefore !== changeSet.statusAfter || changeSet.planApprovedChanged || (changeSet.parentChanges?.length ?? 0) > 0;
}

/**
 * @param {{
 *   store: ReturnType<typeof import('../storage/todos-store.js').createTodosStore>,
 *   dataDir: string,
 *   nudge?: (dataDir: string, cwd: string, changeSet: Record<string, any>) => void,
 *   afterCommitHook?: (key: string) => void | Promise<void>,
 *   now?: () => string,
 * }} options `afterCommitHook` is a test seam between COMMIT and the nudge publication
 */
export function createSqliteTodosBackend(options) {
  const { store, dataDir } = options;
  const repo = createSqliteTodoRepository({ store, now: options.now });
  const publishNudge = options.nudge ?? ((dir, cwd) => {
    void import('../workspace-watcher-event-schedule.js').then(({ scheduleWorkspaceWatcherAutopilot }) => {
      scheduleWorkspaceWatcherAutopilot({ workspaceFolder: cwd, dataDir: dir });
    }).catch(() => {});
  });
  /** Facade work counters (diagnostics; whole-document work is structurally zero on this backend). */
  const counters = { committedCommands: 0, noopCommands: 0, documentReads: 0 };

  /** @param {string} cwd */
  function keyOf(cwd) {
    const key = workspaceKeyFromCwd(cwd);
    if (!key) throw codedError('NO_WORKSPACE', 'No workspace folder');
    return key;
  }

  /** Publish after COMMIT only: test hook, then the nudge. */
  async function afterCommit(key, cwd, changeSet) {
    counters.committedCommands += 1;
    await options.afterCommitHook?.(key);
    if (changeSetNudges(changeSet)) publishNudge(dataDir, cwd, changeSet);
  }

  /** Full item of one row (point read), or null. */
  async function itemOf(key, id) {
    return (await repo.getDetail(key, id))?.item ?? null;
  }

  /** Facade-shaped mutation result: the affected item only. */
  async function result(key, out) {
    const item = out?.item ? await itemOf(key, out.item.id) : null;
    return { item, items: item ? [item] : [], changeSet: out?.changeSet ?? null, partial: true, replayed: Boolean(out?.replayed) };
  }

  /** @returns {never} */
  function documentApiUnsupported() {
    counters.documentReads += 1;
    throw codedError('DOCUMENT_API_UNSUPPORTED', 'The row-level SQLite todos backend does not serve whole documents; use the TodoRepository bounded reads');
  }

  /** Merge a review write like the legacy path (`applyTodoReviewToDoc`): untouched subjects are kept. */
  function mergeReview(stored, incoming) {
    const merged = { ...incoming };
    for (const key of REVIEW_SUBJECT_KEYS) {
      if (Object.prototype.hasOwnProperty.call(incoming, key)) continue;
      if (stored && stored[key] !== undefined) merged[key] = stored[key];
    }
    return merged;
  }

  async function writeReview(key, cwd, id, snapshot, opts = {}) {
    const todoId = text(id);
    if (!todoId) throw codedError('VALIDATION', 'Missing id');
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) throw codedError('VALIDATION', 'review snapshot must be an object');
    const current = await itemOf(key, todoId);
    if (!current) throw codedError('NOT_FOUND', 'Item not found');
    if (opts.expectedUpdatedAt && opts.expectedUpdatedAt !== String(current.updatedAt || '')) throw codedError('CONFLICT', 'Todo changed while computing review');
    const stored = normalizeTodoReview(current.review) || null;
    const storedGeneration = stored ? Number(stored.generation) : 0;
    const hasExpected = Number.isInteger(opts.expectedGeneration) && opts.expectedGeneration >= 0;
    const expectedGeneration = hasExpected ? opts.expectedGeneration : storedGeneration;
    const next = normalizeTodoReview(mergeReview(stored, snapshot));
    if (!next) throw codedError('VALIDATION', 'Invalid review snapshot');
    if (stored && stored.decisionKey && stored.decisionKey === next.decisionKey) {
      return { changed: false, item: current, review: stored, generation: storedGeneration };
    }
    next.generation = Math.max(storedGeneration, expectedGeneration) + 1;
    if (!next.computedAt) next.computedAt = new Date().toISOString();
    let out;
    try {
      out = await repo.reviewWrite(key, todoId, { review: next, expectedGeneration, decisionKey: String(next.decisionKey || '') });
    } catch (err) {
      if (/** @type {any} */ (err)?.kind === 'todo_review_generation') {
        throw Object.assign(codedError('CONFLICT', 'Todo review snapshot is stale'), { currentGeneration: /** @type {any} */ (err).details?.currentGeneration });
      }
      throw err;
    }
    if (out.unchanged) return { changed: false, item: current, review: stored, generation: storedGeneration };
    // Review writes suppress scheduling nudges (todo-review-sync-hooks contract).
    counters.committedCommands += 1;
    await options.afterCommitHook?.(key);
    return { changed: true, item: await itemOf(key, todoId), review: next, generation: next.generation };
  }

  const backend = {
    listTodos: documentApiUnsupported,
    async getTodo(_dataDir, cwd, id) {
      return itemOf(keyOf(cwd), id);
    },
    async addTodo(_dataDir, cwd, input = {}) {
      const key = keyOf(cwd);
      const { expectedUpdatedAt, ...fields } = input || {};
      void expectedUpdatedAt;
      const out = await repo.create(key, fields);
      if (!out.idempotentReplay) await afterCommit(key, cwd, out.changeSet);
      return result(key, out);
    },
    /**
     * Patch one row. Of the legacy `updateTodo` normalization only the rules the facade contract pins are
     * applied here (non-empty title; `linkedChatId` appends to `linkedChatIds` and, as the only change,
     * keeps the item revision); the rest moves to the repository callers in phase 3a.
     * @param {string} _dataDir
     * @param {string} cwd
     * @param {string} id
     * @param {Record<string, any>} [patch]
     */
    async updateTodo(_dataDir, cwd, id, patch = {}) {
      const key = keyOf(cwd);
      const { linkedChatId, strictStatus, ...fields } = patch || {};
      void strictStatus;
      if (fields.title != null) {
        fields.title = String(fields.title).trim();
        if (!fields.title) throw codedError('VALIDATION', 'Title cannot be empty');
      }
      let preserveUpdatedAt = false;
      if (text(linkedChatId)) {
        const current = await itemOf(key, id);
        if (!current) throw codedError('NOT_FOUND', 'Item not found');
        const linked = Array.isArray(current.linkedChatIds) ? current.linkedChatIds : [];
        if (!linked.includes(text(linkedChatId))) fields.linkedChatIds = [...linked, text(linkedChatId)];
        preserveUpdatedAt = Object.keys(fields).filter((k) => fields[k] !== undefined).every((k) => k === 'expectedUpdatedAt' || k === 'linkedChatIds');
      }
      const out = await repo.patch(key, id, fields, { preserveUpdatedAt });
      if (out.noop) counters.noopCommands += 1;
      else await afterCommit(key, cwd, out.changeSet);
      return result(key, out);
    },
    async deleteTodo(_dataDir, cwd, id) {
      const key = keyOf(cwd);
      const removed = await itemOf(key, id);
      if (!removed) throw codedError('NOT_FOUND', 'Item not found');
      const out = await repo.delete(key, id);
      await afterCommit(key, cwd, { ...out.changeSet, statusAfter: null });
      return { removed, removedItems: out.removedIds.map((removedId) => (removedId === removed.id ? removed : { id: removedId })), changeSet: out.changeSet, partial: true };
    },
    async writeTodoReview(_dataDir, cwd, id, snapshot, opts = {}) {
      return writeReview(keyOf(cwd), cwd, id, snapshot, opts);
    },
    /** Entries are independent commands (each with its own receipt); failures are returned per entry. */
    async writeTodoReviewBatch(_dataDir, cwd, entries) {
      const key = keyOf(cwd);
      const results = [];
      for (const entry of entries || []) {
        try {
          const applied = await writeReview(key, cwd, entry.id, entry.snapshot, { expectedGeneration: entry.expectedGeneration, expectedUpdatedAt: entry.expectedUpdatedAt });
          results.push({ id: entry.id, changed: applied.changed, generation: applied.generation });
        } catch (error) {
          results.push({ id: entry.id, changed: false, error });
        }
      }
      return results;
    },
    async closeTodoLeafIfEligible(_dataDir, cwd, id, guard) {
      const key = keyOf(cwd);
      const todo = await itemOf(key, id);
      const closure = todo ? await repo.closure(key, id) : { items: [] };
      const verdict = guard({ todo, items: closure.items, itemsPartial: true });
      if (!verdict.eligible) return { closed: false, reason: verdict.reason, item: todo };
      const out = await repo.patch(key, id, {
        status: 'done', expectedUpdatedAt: todo.updatedAt,
        appendChangelog: { kind: 'note', text: 'Auto-closed after code review PASS (CRETLI_TODO_LEAF_AUTO_CLOSE).' },
      });
      if (!out.noop) await afterCommit(key, cwd, out.changeSet);
      return { closed: true, reason: verdict.reason, item: await itemOf(key, id) };
    },
    /** Append a chat id to `linkedChatIds` without moving the item revision (idempotent). */
    async linkTodoChat(_dataDir, cwd, todoId, chatId) {
      const key = keyOf(cwd);
      const id = text(todoId);
      const linkId = text(chatId);
      if (!id || !linkId) return { changed: false, item: null, doc: null };
      const current = await itemOf(key, id);
      if (!current) return { changed: false, item: null, doc: null };
      const linked = Array.isArray(current.linkedChatIds) ? current.linkedChatIds : [];
      if (linked.includes(linkId)) return { changed: false, item: current, doc: null };
      await repo.patch(key, id, { linkedChatIds: [...linked, linkId], expectedUpdatedAt: current.updatedAt }, { preserveUpdatedAt: true });
      return { changed: true, item: await itemOf(key, id), doc: null };
    },
    async getRevision(_dataDir, cwd) {
      const revision = await repo.revision(keyOf(cwd));
      return revision > 0 ? `rev:${revision}` : '';
    },

    /**
     * Cross-workspace subtree move: one worker transaction up to 1000 rows (source rows, target rows, both
     * revisions and the receipt together); larger subtrees run as a staged, fenced bulk job driven to completion.
     */
    async moveTodo(input) {
      const { sourceFolder } = input;
      const targetFolder = requireTargetFolder(input.targetFolder);
      const sourceKey = keyOf(sourceFolder);
      const targetKey = keyOf(targetFolder);
      if (sourceKey === targetKey) throw createMoveError(TODO_MOVE_ERROR_CODES.VALIDATION, 'target workspace folder is the source workspace');
      const root = await itemOf(sourceKey, input.todoId);
      if (!root) throw createMoveError(TODO_MOVE_ERROR_CODES.NOT_FOUND, `Todo not found: ${input.todoId}`);
      if (String(input.expectedUpdatedAt || '') !== String(root.updatedAt || '')) {
        throw createMoveError(TODO_MOVE_ERROR_CODES.CONFLICT, 'expected_updated_at is stale; re-read the todo');
      }
      // Blockers are checked per row while streaming the subtree (bounded chunks, one point read per row).
      const ids = new Set();
      const moved = [];
      for await (const page of repo.iterateSubtree(sourceKey, root.id)) {
        for (const row of page.items) {
          ids.add(row.id);
          const item = await itemOf(sourceKey, row.id);
          if (item) moved.push({ id: item.id, title: item.title, status: item.status, claimedByChatId: item.claimedByChatId, integration: item.integration, leafMaterial: item.leafMaterial });
        }
      }
      const blockers = listMoveBlockers({ dataDir: input.dataDir, sourceFolder, items: moved, ids });
      if (blockers.length > 0) throw createMoveError(TODO_MOVE_ERROR_CODES.HAS_HISTORY, 'This tree has run history and cannot move', blockers);
      for (const id of ids) {
        if (await repo.getRow(targetKey, id)) throw createMoveError(TODO_MOVE_ERROR_CODES.CONFLICT, `Target already has todo ${id}`);
      }
      const at = new Date().toISOString();
      const changelog = [...(Array.isArray(root.changelog) ? root.changelog : []), { kind: 'note', text: `moved from workspace ${sourceFolder}`, chatId: input.chatId || '', at }];
      let out;
      try {
        out = await repo.moveWorkspace(sourceKey, targetKey, root.id, { expectedUpdatedAt: root.updatedAt, set: { changelog } });
        if (!out.inline) out = await repo.runJob(out.job.jobId);
      } catch (err) {
        const code = /** @type {any} */ (err)?.code;
        if (code === 'CONFLICT' || code === 'TODO_IN_BULK_JOB') throw createMoveError(TODO_MOVE_ERROR_CODES.CONFLICT, 'Todos changed during the move; re-read and retry');
        throw err;
      }
      await options.afterCommitHook?.(sourceKey);
      counters.committedCommands += 1;
      await unlinkSourceChats(ids);
      publishNudge(dataDir, sourceFolder, { statusBefore: root.status, statusAfter: null });
      publishNudge(dataDir, targetFolder, { statusBefore: null, statusAfter: root.status });
      return { root: await itemOf(targetKey, root.id), movedIds: [...ids], targetFolder };
    },

    /**
     * Version-checked watcher-row + todo command. The watcher row lives in a JSON document and the todo in
     * SQLite, so this is a staged protocol: (1) CAS-check the watcher row, (2) commit the todo transaction
     * (fence, todo CAS and, for a claim, eligibility re-validated in the transaction), (3) write the watcher
     * row under its file lock with the same CAS; if (3) is rejected the todo change is compensated by an
     * inverse patch CAS'd on the committed version. No file lock is held across an await.
     */
    async commitWatcherTodoCommand(_dataDir, cwd, command) {
      const key = normalizeWorkspaceFolder(command.workspaceFolder || cwd);
      const id = String(command.todoId || '');
      if (!key || !id || typeof command.decide !== 'function') {
        throw codedError('VALIDATION', 'commitWatcherTodoCommand: workspaceFolder, todoId and decide are required');
      }
      if (!Number.isInteger(command.expectedWatcherRevision) || command.expectedWatcherRevision < 0) {
        throw codedError('WATCHER_REVISION_REQUIRED', 'commitWatcherTodoCommand: expectedWatcherRevision (non-negative integer) is required');
      }
      const lockOptions = { dataDir };
      const expectedWatcherUpdatedAt = String(command.expectedWatcherUpdatedAt || '').trim();
      const first = withWorkspaceWatchersFileLock(() => {
        const watcherDoc = loadWorkspaceWatchersDocument(lockOptions);
        const row = watcherDoc.items[key] || null;
        if (!row) return { ok: false, reason: 'no_row' };
        if (String(row.updatedAt || '').trim() !== expectedWatcherUpdatedAt || Number(watcherDoc.revision) !== command.expectedWatcherRevision) {
          return { ok: false, reason: 'watcher_conflict' };
        }
        return { ok: true, row };
      }, lockOptions);
      if (!first.ok) return first;
      const dbKey = keyOf(cwd);
      const todo = await itemOf(dbKey, id);
      if (!todo) return { ok: false, reason: 'todo_not_found' };
      const expectedTodoUpdatedAt = String(command.expectedTodoUpdatedAt || '').trim();
      if (!expectedTodoUpdatedAt || expectedTodoUpdatedAt !== String(todo.updatedAt || '')) return { ok: false, reason: 'todo_conflict' };
      if (typeof command.fence === 'function' && !command.fence({ row: first.row, todo })) return { ok: false, reason: 'fenced' };
      const closure = await repo.closure(dbKey, id);
      const decision = command.decide({ row: first.row, todo, items: closure.items, itemsPartial: true });
      if (!decision) return { ok: false, reason: 'skipped' };
      const todoPatch = decision.todoPatch && typeof decision.todoPatch === 'object' ? decision.todoPatch : null;
      const watcherPatch = decision.watcherPatch && typeof decision.watcherPatch === 'object' ? decision.watcherPatch : null;
      let savedTodo = todo;
      /** @type {Record<string, any> | null} */
      let applied = null;
      if (todoPatch) {
        const { expectedUpdatedAt: _ignored, ...set } = todoPatch;
        const claim = todo.status === 'ready' && set.status === 'doing' && Boolean(text(set.claimedByChatId));
        try {
          applied = await repo.watcherCommand(dbKey, id, { set, expectedUpdatedAt: expectedTodoUpdatedAt, claim });
        } catch (err) {
          const e = /** @type {any} */ (err);
          if (e?.code === 'CONFLICT' || e?.code === 'TODO_IN_BULK_JOB') return { ok: false, reason: e.kind === 'todo_not_ready' ? 'not_ready' : 'todo_conflict' };
          throw err;
        }
        savedTodo = await itemOf(dbKey, id);
      }
      const compensate = async () => {
        if (!applied || applied.noop) return;
        const undo = {};
        const unset = [];
        for (const k of Object.keys(todoPatch || {})) {
          if (k === 'expectedUpdatedAt') continue;
          if (Object.prototype.hasOwnProperty.call(todo, k)) undo[k] = todo[k]; else unset.push(k);
        }
        await repo.patch(dbKey, id, { ...undo, unset, expectedUpdatedAt: savedTodo?.updatedAt });
      };
      let savedRow = first.row;
      try {
        if (typeof command.beforeWatcherWrite === 'function') command.beforeWatcherWrite();
        if (watcherPatch) {
          const written = withWorkspaceWatchersFileLock(() => {
            const watcherDoc = loadWorkspaceWatchersDocument(lockOptions);
            const cas = workspaceWatchersDocumentCasToken(watcherDoc);
            if (cas.revision !== command.expectedWatcherRevision) return { ok: false, reason: 'skipped' };
            return mutateWorkspaceWatcherRow(key, (ctx) => {
              if (String(ctx.row.updatedAt || '').trim() !== expectedWatcherUpdatedAt) return false;
              return watcherPatch;
            }, { ...lockOptions, createIfMissing: false });
          }, lockOptions);
          if (!written.ok || !written.row) {
            await compensate();
            return { ok: false, reason: written.reason === 'skipped' ? 'watcher_conflict' : 'watcher_write_failed' };
          }
          savedRow = written.row;
        }
        if (typeof command.afterWatcherWrite === 'function') command.afterWatcherWrite();
      } catch (error) {
        await compensate();
        throw error;
      }
      // Watcher-originated todo writes do not nudge the watcher itself (legacy withTodosWatcherNudgeSuppressed).
      if (applied && !applied.noop) { counters.committedCommands += 1; await options.afterCommitHook?.(dbKey); }
      return { ok: true, todo: savedTodo, row: savedRow };
    },

    /** The row repository behind this facade (bounded reads for converted callers). */
    repository: repo,
    /** The JSON `TodoRepository` contract over the same rows (what `getTodoRepository()` returns). */
    todoRepository: createSqliteContractRepository({
      rows: store.rows,
      keyOf,
      readyLeaves: (key, opts) => repo.readyLeaves(key, opts),
      scope: dataDir,
    }),
    close() {},
    cacheStats: () => ({ entries: 0 }),
    /** Facade work counters; `documentReads` counts refused whole-document requests. */
    workStats: () => ({ ...counters }),
  };
  return backend;
}

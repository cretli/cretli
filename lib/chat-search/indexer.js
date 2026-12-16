/**
 * Main-thread driver of the chat search index: queue, sweep, backfill, legacy import, pause and admin operations.
 * Every database operation is a message to the index worker (lib/chat-search/sqlite-worker.js); the main thread only
 * schedules, so the event loop never runs a transaction or an extraction itself.
 *
 * Feeding (docs/chat-search.md):
 *  - hook: `noteChatHistoryCommitted` / `noteChatMetaChanged` (lib/chat-search/commit-hook.js) only add the chat id to
 *    a Set; a ~1 s debounce drains it through `reconcileChat` one chat at a time;
 *  - sweep: at start and every 5 min, pages of source chats are compared with the index; differences are reconciled.
 *    It covers operations without a commit event (`reset`), lost hooks and crashes;
 *  - backfill: the first sweep over an empty or rebuilt index; its cursor is persisted (`index_meta.backfill_cursor`),
 *    so a restart resumes where it stopped;
 *  - restore: every sweep first compares the control-state generation with the index; a change marks every chat
 *    dirty (step-3 path) and the pass reindexes them;
 *  - legacy import: once after a clean backfill, per chat only with provenance proof (lib/chat-search/reconcile.js).
 *
 * Scheduling: a sweep never holds the queue. Every worker request of a sweep, a drain or an import is its own small
 * job; the worker executes requests one at a time in arrival order, so a hook drain lands between two chats of a
 * running sweep and a new message stays searchable within seconds even during a long backfill. Reconciliation is
 * idempotent per chat, so a drain and a sweep touching the same chat in turn converge.
 *
 * Pause and retry: while the history backend is not SQLite (legacy / rollback-readonly) or a restore keeps the
 * dataset paused, nothing is written (`source_unavailable`, `stale = true`); queued chats wait and a short resume
 * poll starts a sweep as soon as the source is usable again. A chat whose reconciliation fails for another reason is
 * kept in a failed set: the pass does not advance the persisted backfill cursor past it, reports `degraded` with
 * `stale = true`, and a retry sweep runs later.
 */
import fs from 'node:fs';
import { setImmediate as yieldToLoop } from 'node:timers/promises';
import { setChatSearchCommitListener } from './commit-hook.js';
import { SWEEP_PAGE_CHATS } from './reconcile.js';

export const CHAT_SEARCH_DEBOUNCE_MS = 1000;
export const CHAT_SEARCH_SWEEP_INTERVAL_MS = 5 * 60 * 1000;
/** Poll while the source is blocked (restore pause, non-SQLite backend), so indexing resumes soon after. */
export const CHAT_SEARCH_RESUME_POLL_MS = 5000;
/** Delay of the retry sweep after a reconciliation failure that is not a source outage. */
export const CHAT_SEARCH_FAILURE_RETRY_MS = 30 * 1000;
const META_BATCH = 200;
const LEGACY_FILE_PATTERN = /^([a-zA-Z0-9-]{1,128})\.json$/;

/** @param {string} code @param {string} message */
const indexerError = (code, message) => Object.assign(new Error(message), { code });

/** @param {unknown} raw */
function parseLegacyState(raw) {
  try {
    const v = JSON.parse(String(raw || ''));
    return v && typeof v === 'object' ? v : null;
  } catch { return null; }
}

/** Errors that mean "the source cannot be read now": pause, keep the queue, retry later. @param {any} error */
function isSourceUnavailable(error) {
  return ['CHAT_SEARCH_SOURCE_UNAVAILABLE', 'SQLITE_BUSY', 'RESTORE_PAUSED', 'MAINTENANCE_ACTIVE'].includes(error?.code)
    || /database is locked|SQLITE_BUSY|unable to open database/i.test(String(error?.message || ''));
}

/**
 * @param {{
 *   store: Record<string, (...args: any[]) => Promise<any>>,
 *   backendKind?: () => string,
 *   controlGeneration?: () => string | null,
 *   isPaused?: () => boolean,
 *   loadChatRows?: () => Promise<Record<string, any>[]>,
 *   getChatRows?: (ids: string[]) => Promise<Record<string, any>[]>,
 *   legacyDir?: string | null,
 *   debounceMs?: number,
 *   sweepIntervalMs?: number,
 *   sweepPageChats?: number,
 *   resumePollMs?: number,
 *   failureRetryMs?: number,
 *   installHook?: boolean,
 *   log?: (message: string) => void,
 * }} options
 */
export function createChatSearchIndexer(options) {
  const { store } = options;
  const backendKind = options.backendKind ?? (() => 'sqlite');
  const controlGeneration = options.controlGeneration ?? (() => '');
  const isPaused = options.isPaused ?? (() => false);
  const debounceMs = options.debounceMs ?? CHAT_SEARCH_DEBOUNCE_MS;
  const sweepIntervalMs = options.sweepIntervalMs ?? CHAT_SEARCH_SWEEP_INTERVAL_MS;
  const sweepPageChats = options.sweepPageChats ?? SWEEP_PAGE_CHATS;
  const resumePollMs = options.resumePollMs ?? CHAT_SEARCH_RESUME_POLL_MS;
  const failureRetryMs = options.failureRetryMs ?? CHAT_SEARCH_FAILURE_RETRY_MS;
  const log = options.log ?? (() => {});

  /** @type {Set<string>} */
  const queue = new Set();
  /** @type {Set<string>} */
  const metaQueue = new Set();
  /** Chats whose last reconciliation failed for a reason other than a source outage. @type {Set<string>} */
  const failed = new Set();
  /** @type {NodeJS.Timeout | null} */
  let debounceTimer = null;
  /** @type {NodeJS.Timeout | null} */
  let sweepTimer = null;
  /** @type {NodeJS.Timeout | null} */
  let retryTimer = null;
  /** Serializes drains and admin flag writes; a sweep runs beside it and only issues small worker requests. */
  let chain = Promise.resolve();
  /** @type {Promise<any> | null} */
  let sweepPromise = null;
  /** Bumped by rebuild/wipe: a running pass restarts instead of persisting a cursor for the old index. */
  let indexEpoch = 0;
  /**
   * The rebuild/wipe request in flight. The epoch is bumped before it is sent, so the follow-up pass must wait for it:
   * otherwise it could read the old index meta under the new epoch and persist it after the reset.
   * @type {Promise<unknown> | null}
   */
  let adminPending = null;
  let closed = false;
  /** @type {'starting' | 'backfill' | 'ready' | 'degraded' | 'source_unavailable' | 'failed' | 'closed'} */
  let state = 'starting';
  let stale = true;
  let restoreDetected = false;
  let sweepRequested = false;
  let backfillScanned = 0;
  let backfillTotal = /** @type {number | null} */ (null);
  /** @type {{ code: string | null, message: string } | null} */
  let lastError = null;
  const counters = { reconciled: 0, sweeps: 0, legacyImported: 0, failures: 0 };
  /** @type {(() => void) | null} */
  let uninstallHook = null;

  /** @template T @param {() => Promise<T>} job @returns {Promise<T>} */
  function serial(job) {
    const run = chain.then(job, job);
    chain = run.then(() => {}, () => {});
    return run;
  }

  function sourceBlocked() {
    const kind = backendKind();
    if (kind !== 'sqlite') return `history backend is ${kind}`;
    if (isPaused()) return 'dataset is paused after a restore';
    return '';
  }

  /** @param {any} error */
  function recordError(error) {
    lastError = { code: error?.code ?? null, message: String(error?.message ?? error) };
  }

  /** One pending retry sweep at a time; the earliest requested delay wins. @param {number} delay */
  function scheduleRetry(delay) {
    if (closed || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      // A pass still running would only coalesce (and a failing pass drops the follow-up): try again later instead.
      if (sweepPromise) scheduleRetry(delay);
      else void sweep();
    }, delay);
    retryTimer.unref?.();
  }

  function markUnavailable() {
    state = 'source_unavailable';
    stale = true;
    scheduleRetry(resumePollMs);
  }

  function scheduleDrain(delay = debounceMs) {
    if (closed || debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void serial(drain);
    }, delay);
    debounceTimer.unref?.();
  }

  /** @param {string} chatId */
  function enqueue(chatId) {
    if (closed || !chatId) return;
    queue.add(chatId);
    scheduleDrain();
  }

  /** @param {string} chatId */
  function enqueueMeta(chatId) {
    if (closed || !chatId) return;
    metaQueue.add(chatId);
    scheduleDrain();
  }

  /**
   * @param {string} chatId
   * @returns {Promise<'ok' | 'unavailable' | 'failed'>}
   */
  async function reconcileOne(chatId) {
    try {
      await store.reconcileChat(chatId);
      counters.reconciled += 1;
      failed.delete(chatId);
      return 'ok';
    } catch (error) {
      recordError(error);
      if (isSourceUnavailable(error)) {
        queue.add(chatId);
        markUnavailable();
        return 'unavailable';
      }
      // Not a source outage: the chat stays unreconciled (its token is not written), the index is stale and a retry
      // sweep picks it up again. Never reported as success.
      failed.add(chatId);
      counters.failures += 1;
      stale = true;
      if (state === 'ready') state = 'degraded';
      log(`chat search: reconcile ${chatId} failed (${/** @type {any} */ (error)?.code || 'error'}): ${/** @type {any} */ (error)?.message || error}`);
      scheduleRetry(failureRetryMs);
      return 'failed';
    }
  }

  /** Restore detection before any write of a pass; a refused write (restore pause) propagates as a source outage. */
  async function ensureControlGeneration() {
    const result = await store.syncControlGeneration({ controlGeneration: controlGeneration() ?? '' });
    if (result.changed) {
      restoreDetected = true;
      stale = true;
      log(`chat search: control generation changed; ${result.dirty} chats marked for reindex`);
    }
  }

  async function drain() {
    if (closed) return;
    if (sourceBlocked()) { markUnavailable(); return; }
    if (metaQueue.size && options.getChatRows) {
      const ids = [...metaQueue];
      metaQueue.clear();
      try {
        const rows = await options.getChatRows(ids);
        for (let i = 0; i < rows.length; i += META_BATCH) await store.syncChatMetaBatch(rows.slice(i, i + META_BATCH));
      } catch (error) {
        recordError(error);
        for (const id of ids) metaQueue.add(id);
        if (isSourceUnavailable(error)) { markUnavailable(); return; }
      }
    } else metaQueue.clear();
    while (queue.size && !closed) {
      const [chatId] = queue;
      queue.delete(chatId);
      if ((await reconcileOne(chatId)) === 'unavailable') return;
      await yieldToLoop();
    }
  }

  async function syncMetaFromRows() {
    if (!options.loadChatRows) return;
    const rows = await options.loadChatRows();
    for (let i = 0; i < rows.length && !closed; i += META_BATCH) {
      await store.syncChatMetaBatch(rows.slice(i, i + META_BATCH));
      await yieldToLoop();
    }
  }

  /**
   * Resumable legacy archive import. `epoch` is the index epoch of the calling pass: wipe resets
   * `legacy_import_state`, so a pass that started before a wipe must neither import into the new index nor persist its
   * old cursor/`done` over the reset state. Every worker request is preceded by a synchronous epoch check; requests
   * reach the worker in call order, so a write sent after the check cannot overtake a wipe sent before it.
   * @param {number} epoch
   * @returns {Promise<any>}
   */
  async function legacyImport(epoch = indexEpoch) {
    const stalePass = () => {
      if (indexEpoch === epoch) return false;
      sweepRequested = true;
      return true;
    };
    const dir = options.legacyDir;
    const meta = await store.getIndexMeta();
    if (stalePass()) return { state: 'restarted' };
    const current = parseLegacyState(meta?.legacy_import_state) ?? { state: 'pending', cursor: '', imported: 0, skipped: {} };
    if (current.state === 'done') return current;
    if (!dir || !fs.existsSync(dir)) {
      const done = { ...current, state: 'done', reason: 'no_legacy_dir' };
      if (stalePass()) return { state: 'restarted' };
      await store.setIndexMeta({ legacy_import_state: JSON.stringify(done) });
      return done;
    }
    const ids = (await fs.promises.readdir(dir))
      .map((name) => LEGACY_FILE_PATTERN.exec(name)?.[1]).filter(Boolean).sort();
    const progress = { ...current, state: 'running', skipped: { ...(current.skipped || {}) } };
    for (const chatId of ids) {
      if (closed) return progress;
      if (progress.cursor && chatId <= progress.cursor) continue;
      if (sourceBlocked()) return progress;
      if (stalePass()) return { state: 'restarted' };
      let result = await store.importLegacyChat({ chatId });
      if (result.skipped === 'not_reconciled') {
        if (stalePass()) return { state: 'restarted' };
        await store.reconcileChat(chatId);
        if (stalePass()) return { state: 'restarted' };
        result = await store.importLegacyChat({ chatId });
      }
      if (result.skipped) progress.skipped[result.skipped] = (progress.skipped[result.skipped] || 0) + 1;
      progress.imported += Number(result.imported) || 0;
      counters.legacyImported += Number(result.imported) || 0;
      progress.cursor = chatId;
      if (stalePass()) return { state: 'restarted' };
      await store.setIndexMeta({ legacy_import_state: JSON.stringify(progress) });
      await yieldToLoop();
    }
    const done = { ...progress, state: 'done', finishedAt: new Date().toISOString() };
    if (stalePass()) return { state: 'restarted' };
    await store.setIndexMeta({ legacy_import_state: JSON.stringify(done) });
    return done;
  }

  /** One full pass. In backfill mode the cursor is persisted after every page up to the first failed chat. */
  async function sweepOnce() {
    const blocked = sourceBlocked();
    if (blocked) {
      markUnavailable();
      return { ok: false, reason: blocked };
    }
    while (adminPending) await adminPending.catch(() => {});
    const epochAtStart = indexEpoch;
    await ensureControlGeneration();
    const meta = await store.getIndexMeta();
    if (indexEpoch !== epochAtStart) { sweepRequested = true; return { ok: true, restarted: true }; }
    const backfill = meta.backfill_state !== 'done';
    if (backfill) state = 'backfill';
    let after = backfill ? String(meta.backfill_cursor || '') : '';
    try {
      const stats = await store.indexStats();
      backfillTotal = stats.sourceChats;
    } catch { backfillTotal = null; }
    backfillScanned = 0;
    let passFailures = 0;
    for (;;) {
      if (closed) return { ok: false, reason: 'closed' };
      if (indexEpoch !== epochAtStart) { sweepRequested = true; return { ok: true, restarted: true }; }
      const page = await store.sweepPage({ afterChatId: after, limit: sweepPageChats });
      for (const chatId of page.chatIds) {
        if (closed) return { ok: false, reason: 'closed' };
        queue.delete(chatId);
        const outcome = await reconcileOne(chatId);
        if (outcome === 'unavailable') return { ok: false, reason: 'source_unavailable' };
        if (outcome === 'failed') passFailures += 1;
        await yieldToLoop();
      }
      backfillScanned += page.scanned;
      after = page.nextAfterChatId;
      // After a failure the persisted cursor stays before the failing page, so a restart revisits that chat.
      // The epoch check and the send are synchronous: a stale cursor can never reach the worker after a wipe/rebuild.
      if (indexEpoch !== epochAtStart) { sweepRequested = true; return { ok: true, restarted: true }; }
      if (backfill && !passFailures) {
        await store.setIndexMeta({ backfill_cursor: page.done ? '' : after, backfill_state: page.done ? 'done' : 'running' });
      }
      if (page.done) break;
      await yieldToLoop();
    }
    await syncMetaFromRows().catch((error) => recordError(error));
    if (indexEpoch !== epochAtStart) { sweepRequested = true; return { ok: true, restarted: true }; }
    await store.setIndexMeta({ last_sweep_at: new Date().toISOString() });
    counters.sweeps += 1;
    if (backfill) {
      // A cursor-resumed backfill skipped the chats before the cursor in this process: verify them with a plain pass.
      sweepRequested = sweepRequested || Boolean(meta.backfill_cursor);
    }
    if (passFailures || failed.size) {
      state = 'degraded';
      stale = true;
      scheduleRetry(failureRetryMs);
      return { ok: false, reason: 'reconcile_failed', failed: failed.size };
    }
    if (indexEpoch !== epochAtStart) { sweepRequested = true; return { ok: true, restarted: true }; }
    try { await legacyImport(epochAtStart); } catch (error) { recordError(error); }
    // A wipe/rebuild during the import: the follow-up pass (sweepRequested) owns the new index state.
    if (indexEpoch !== epochAtStart) { sweepRequested = true; return { ok: true, restarted: true }; }
    stale = false;
    restoreDetected = false;
    state = 'ready';
    // Chats queued while the source was unavailable are drained now rather than at the next hook.
    if (queue.size || metaQueue.size) scheduleDrain(0);
    return { ok: true };
  }

  /** Request a sweep; concurrent requests coalesce into one follow-up pass. */
  function sweep() {
    if (closed) return Promise.resolve({ ok: false, reason: 'closed' });
    if (sweepPromise) {
      sweepRequested = true;
      return Promise.resolve({ ok: true, coalesced: true });
    }
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    sweepPromise = (async () => {
      try {
        let result;
        do {
          sweepRequested = false;
          result = await sweepOnce();
        } while (sweepRequested && !closed && result.ok);
        return result;
      } catch (error) {
        recordError(error);
        if (isSourceUnavailable(error)) markUnavailable();
        else {
          stale = true;
          if (state !== 'closed') state = 'degraded';
          scheduleRetry(failureRetryMs);
        }
        return { ok: false, reason: /** @type {any} */ (error)?.code || 'error' };
      } finally {
        sweepPromise = null;
      }
    })();
    return sweepPromise;
  }

  /**
   * Install the hook and the timers first, then run the first pass. Never rejects: a blocked source (for example a
   * restore pause, where even the control-generation write is refused) only delays indexing until the resume poll.
   */
  async function start() {
    if (options.installHook !== false) {
      uninstallHook = setChatSearchCommitListener({ onHistoryCommitted: (chatId) => enqueue(chatId), onChatMetaChanged: (chatId) => enqueueMeta(chatId) });
    }
    sweepTimer = setInterval(() => { void sweep(); }, sweepIntervalMs);
    sweepTimer.unref?.();
    return sweep();
  }

  /** @template T @param {() => Promise<T>} job @returns {Promise<T>} */
  function adminOp(job) {
    const run = serial(job);
    const tracked = run.finally(() => { if (adminPending === tracked) adminPending = null; });
    tracked.catch(() => {}); // The caller observes the failure through `run`.
    adminPending = tracked;
    return run;
  }

  async function rebuild() {
    // Bump the epoch before the request is sent: a running pass stops persisting its cursor/state for the old index
    // from this moment, so none of its writes can be queued behind markRebuild in the worker.
    indexEpoch += 1;
    backfillScanned = 0;
    const result = await adminOp(() => store.markRebuild());
    stale = true;
    void sweep();
    return { ok: true, dirtyChats: result.dirty };
  }

  /** @param {{ confirm?: unknown }} [args] */
  async function wipe(args = {}) {
    if (args.confirm !== true) throw indexerError('CONFIRM_REQUIRED', 'wipe removes the archive too; pass confirm: true');
    indexEpoch += 1;
    backfillScanned = 0;
    const result = await adminOp(() => store.wipeIndex());
    failed.clear();
    stale = true;
    void sweep();
    return { ok: true, removedDocs: result.docs };
  }

  async function status() {
    /** @type {any} */
    let stats = null;
    try { stats = await store.indexStats(); } catch (error) { recordError(error); }
    const meta = stats?.indexMeta ?? null;
    const backfillDone = meta?.backfill_state === 'done';
    const total = stats?.sourceChats ?? backfillTotal;
    const blocked = sourceBlocked();
    return {
      state: blocked && state !== 'failed' && state !== 'closed' ? 'source_unavailable' : state,
      stale: stale || Boolean(blocked) || failed.size > 0,
      reason: blocked || (failed.size ? 'reconcile_failed' : null),
      restore_detected: restoreDetected,
      backfill_state: meta?.backfill_state ?? null,
      backfill_pct: backfillDone ? 100 : (total ? Math.min(99, Math.floor((backfillScanned / total) * 100)) : 0),
      queued: queue.size,
      failed_chats: failed.size,
      last_sweep_at: meta?.last_sweep_at || null,
      legacy_import: parseLegacyState(meta?.legacy_import_state),
      chats: stats?.chats ?? null,
      dirty_chats: stats?.dirtyChats ?? null,
      archived_docs: stats?.archivedDocs ?? null,
      db_bytes: stats?.dbBytes ?? null,
      counters: { ...counters },
      last_error: lastError,
    };
  }

  /** Wait until the queue is empty and no job runs (tests, shutdown). Retry/resume timers are not waited for. */
  async function idle() {
    for (let i = 0; i < 1000; i += 1) {
      if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; await serial(drain); }
      await chain;
      if (sweepPromise) await sweepPromise;
      if (!queue.size && !debounceTimer && !sweepPromise) return;
      if (state === 'source_unavailable') return;
      await yieldToLoop();
    }
  }

  async function close() {
    if (closed) return;
    closed = true;
    state = 'closed';
    uninstallHook?.();
    for (const timer of [debounceTimer, retryTimer]) if (timer) clearTimeout(timer);
    if (sweepTimer) clearInterval(sweepTimer);
    debounceTimer = null;
    retryTimer = null;
    sweepTimer = null;
    await chain;
    if (sweepPromise) await sweepPromise.catch(() => {});
  }

  return { start, enqueue, enqueueMeta, sweep, rebuild, wipe, status, idle, close };
}

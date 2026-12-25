/**
 * Durable sender for chat creation and messages. One instance per tab; tabs share
 * the queue through leases in IndexedDB and a content-free BroadcastChannel.
 *
 * Nothing is readable or sent until `verifySession()` matched the stored scope with
 * the server; an auth session boundary locks the instance again.
 */

import { invalidateChatOutboxSession, openChatOutboxDatabase, ChatOutboxError, readPurgeFlag, writePurgeFlag, registerLiveOutbox } from './chatOutboxDb.js';
import {
  bindOutboxSession,
  claimDueOperations,
  commitResult,
  deleteOperation,
  insertOperation,
  listOperations,
  readBlobs,
  readConversation,
  readStoredSession,
  renewLease,
  replaceRejectedOperation,
  setBlobPath,
  toOutboxCapability,
  updateOperation,
} from './chatOutboxStore.js';
import {
  CHAT_OUTBOX_AUTO_RETRY_MS,
  CHAT_OUTBOX_CHANNEL,
  CHAT_OUTBOX_LEASE_MS,
  CHAT_OUTBOX_MAX_FILE_BYTES,
  CHAT_OUTBOX_MAX_FILES,
  CHAT_OUTBOX_MAX_TOTAL_BYTES,
  CHAT_OUTBOX_REQUEST_TIMEOUT_MS,
  CHAT_OUTBOX_UPLOAD_TIMEOUT_MS,
  CHAT_OUTBOX_USED_KEY,
  classifyOutboxResponse,
  computeOutboxRetryDelay,
  outboxBlobIds,
  resolveOutboxBlobs,
} from './chatOutboxSchema.js';
import { createChatOutboxHttpTransport } from './chatOutboxTransport.js';

export { ChatOutboxError };

const KINDS = new Set(['createChat', 'sendMessage']);
/** Retry of a failed scope check when no wake-up event arrives. */
const VERIFY_RETRY_MS = 60_000;
/** The same while a new chat stored under the last known session waits for that check. */
const VERIFY_RETRY_WAITING_MS = 5_000;
/** How long a new chat waits for the scope check before it relies on the last known session. */
const VERIFY_PATIENCE_MS = 250;

/**
 * @param {{
 *   transport?: ReturnType<typeof createChatOutboxHttpTransport>,
 *   idb?: () => (IDBFactory | null),
 *   storage?: Storage | null,
 *   now?: () => number,
 *   random?: () => number,
 *   randomId?: () => string,
 *   isOnline?: () => boolean,
 *   leaseMs?: number,
 *   requestTimeoutMs?: number,
 *   onUnauthorized?: () => void,
 * }} [options]
 */
export function createChatOutbox(options = {}) {
  const transport = options.transport || createChatOutboxHttpTransport();
  const now = options.now || (() => Date.now());
  const randomId = options.randomId || (() => crypto.randomUUID());
  const isOnline = options.isOnline || (() => globalThis.navigator?.onLine !== false);
  const leaseMs = options.leaseMs || CHAT_OUTBOX_LEASE_MS;
  const requestTimeoutMs = options.requestTimeoutMs || CHAT_OUTBOX_REQUEST_TIMEOUT_MS;
  const storage = options.storage === undefined ? (globalThis.localStorage || null) : options.storage;
  const getFactory = options.idb || (() => globalThis.indexedDB || null);
  const owner = randomId();

  /** @type {Set<(event: Record<string, any>) => void>} */
  const listeners = new Set();
  /** @type {Set<AbortController>} */
  const requests = new Set();
  /** Conversations with a send running in this tab. */
  const busy = new Set();
  /** @type {import('./chatOutboxStore.js').OutboxSession | null} */
  let session = null;
  let epoch = 0;
  let started = false;
  let timer = null;
  let channel = null;
  let dbPromise = null;
  let verifying = null;
  /** Server support for chat operations, from the last verified scope. */
  let capability = null;
  /** The server answered the last check and refused; the stored session must not be used then. */
  let refused = false;
  /**
   * New chats this tab stored under the last known session, before the server confirmed it.
   * Nothing else is readable in that state and nothing is sent.
   * @type {Map<string, { record: any, generation: number }>}
   */
  const unverified = new Map();

  function getDb() {
    dbPromise ||= openChatOutboxDatabase(getFactory()).then((db) => {
      db.addEventListener('close', () => { dbPromise = null; });
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      return db;
    }, (error) => {
      dbPromise = null;
      throw error;
    });
    return dbPromise;
  }

  function emit(event) {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch (error) {
        console.warn('[chat-outbox] listener failed:', error);
      }
    }
  }

  /** Tells this tab's listeners and the other tabs that the queue changed. */
  function changed(event = { type: 'changed' }) {
    emit(event);
    channel?.postMessage({ type: 'changed' });
  }

  /** Drops the verified session, aborts requests and discards their late results. */
  function lock(reason) {
    epoch += 1;
    session = null;
    verifying = null;
    clearTimeout(timer);
    timer = null;
    for (const controller of requests) controller.abort();
    requests.clear();
    busy.clear();
    const lost = [...unverified.values()].map((entry) => entry.record);
    unverified.clear();
    emit({ type: 'locked', reason, lost });
  }

  /** Timings and codes only: never message text, file names or paths. */
  function trace(event, startedAt, fields = {}) {
    const detail = Object.entries(fields).map(([key, value]) => ` ${key}=${value}`).join('');
    console.info(`[chat-outbox] ${event} ms=${Math.round(performance.now() - startedAt)}${detail}`);
  }

  /** @param {(signal: AbortSignal) => Promise<any>} run */
  async function request(run, timeoutMs = requestTimeoutMs) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    requests.add(controller);
    try {
      return await run(controller.signal);
    } finally {
      clearTimeout(timeout);
      requests.delete(controller);
    }
  }

  async function handleUnauthorized() {
    await invalidateChatOutboxSession({ idb: getFactory, storage, reason: '401' });
    options.onUnauthorized?.();
  }

  async function runVerification(startEpoch) {
    const response = await request((signal) => transport.getScope(signal));
    if (startEpoch !== epoch) return false;
    if (response.status === 401) {
      await handleUnauthorized();
      return false;
    }
    const scope = response.body;
    refused = response.status < 500 && response.status !== 200;
    if (response.status !== 200 || !scope?.scopeId || !scope?.installationId) return false;
    const db = await getDb();
    const bound = await bindOutboxSession(db, scope, {
      purge: readPurgeFlag(storage),
      isCurrent: () => startEpoch === epoch,
    });
    if (startEpoch !== epoch) return false;
    writePurgeFlag(storage, false);
    session = bound;
    capability = toOutboxCapability(scope);
    // Another session owns this browser now: binding it removed what was stored for the old one.
    const lost = [...unverified.values()]
      .filter((entry) => entry.record.scopeId !== bound.scopeId || entry.generation !== bound.generation)
      .map((entry) => entry.record);
    unverified.clear();
    emit({ type: 'unlocked' });
    if (lost.length) emit({ type: 'lost', lost });
    return true;
  }

  /** The last known session, unless the server or a sign-out has ruled it out. */
  async function readUsableStoredSession() {
    if (refused || readPurgeFlag(storage)) return null;
    const startEpoch = epoch;
    try {
      const stored = await readStoredSession(await getDb());
      return startEpoch === epoch ? stored : null;
    } catch (_) {
      return null;
    }
  }

  /**
   * What the server supports for a new chat, or null when it cannot go through the outbox. A slow
   * or unreachable server does not hold the answer back once this browser has verified a session.
   *
   * @param {{ allowUnverified?: boolean }} [prepareOptions]
   */
  async function prepareCreate({ allowUnverified = false } = {}) {
    if (session) return capability;
    const check = verifySession();
    if (allowUnverified) {
      await Promise.race([check, new Promise((resolve) => { setTimeout(resolve, VERIFY_PATIENCE_MS); })]);
      if (session) return capability;
      const stored = await readUsableStoredSession();
      if (stored) return stored.capability;
    }
    return (await check) ? capability : null;
  }

  /** @returns {Promise<boolean>} true when the queue of this login session is usable */
  function verifySession() {
    if (session) return Promise.resolve(true);
    if (!verifying) {
      const run = runVerification(epoch).catch(() => false).finally(() => {
        if (verifying === run) verifying = null;
      });
      verifying = run;
    }
    return verifying;
  }

  /**
   * Runs a store transaction; a session mismatch locks the instance. A lock while
   * it runs discards the result: no transaction starts after it, and one that
   * started earlier is wiped by the boundary, so it must not be reported as done.
   */
  async function withSession(run) {
    const current = session;
    if (!current) throw new ChatOutboxError('locked');
    const startEpoch = epoch;
    const assertEpoch = () => {
      if (startEpoch !== epoch) throw new ChatOutboxError('stale-session');
    };
    const db = await getDb();
    assertEpoch();
    try {
      const result = await run(db, current);
      assertEpoch();
      return result;
    } catch (error) {
      if (error?.code === 'stale-session' && session === current) lock('stale-session');
      throw error;
    }
  }

  async function finish(lease, outcome) {
    const retry = outcome.state === 'pending' || outcome.state === 'unknown';
    const attempts = Math.max(1, lease.attempts);
    const patch = {
      state: outcome.state,
      attempts: lease.attempts,
      errorCode: outcome.errorCode || '',
      nextAttemptAt: retry ? now() + computeOutboxRetryDelay(attempts, outcome.retryAfterMs, options.random) : 0,
      ...(outcome.chatId ? { chatId: outcome.chatId } : {}),
      ...(outcome.runId ? { runId: outcome.runId } : {}),
    };
    const record = await withSession((db, current) => commitResult(db, current, lease, patch, now()));
    if (record) changed({ type: 'result', operation: record, chat: outcome.chat || null });
  }

  /**
   * Asks the server about an earlier attempt.
   * @returns {Promise<boolean>} true when the same operationId may be sent again
   */
  async function reconcileLease(lease, startEpoch) {
    const response = await request((signal) => transport.getOperation(lease.operationId, signal));
    if (startEpoch !== epoch) return false;
    if (response.status === 401) {
      await handleUnauthorized();
      return false;
    }
    if (response.status === 404 && response.body?.code === 'operation_not_found') return true;
    const operation = response.status === 200 ? response.body?.operation : null;
    if (operation && (operation.state === 'pending' || operation.state === 'chat_created')) return true;
    // Only the replayed create tells whether a refused one left a chat behind; it executes nothing.
    if (operation?.state === 'rejected' && lease.kind === 'createChat') return true;
    const outcome = operation
      ? classifyOutboxResponse(response)
      : { state: 'unknown', errorCode: response.body?.code || `http_${response.status}`, retryAfterMs: response.retryAfterMs };
    await finish({ ...lease, attempts: lease.attempts + 1 }, outcome);
    return false;
  }

  /**
   * Uploads the files of an operation that have no confirmed path yet. The upload
   * ID is the attachment ID, so a repeat after a lost response stores nothing twice.
   *
   * @returns {Promise<{ lease: any, paths: Map<string, string> } | null>} null when
   *   the operation must not be sent now; an incomplete set never is
   */
  async function uploadBlobs(start, startEpoch) {
    let lease = start;
    const paths = new Map();
    const ids = lease.blobIds || [];
    if (!ids.length) return { lease, paths };
    const files = await withSession((db, current) => readBlobs(db, current, ids));
    for (let index = 0; index < ids.length; index += 1) {
      const file = files[index];
      if (!file?.path && !file?.blob) {
        await finish(lease, { state: 'blocked', errorCode: 'attachment_missing' });
        return null;
      }
      if (file.path) {
        paths.set(ids[index], file.path);
        continue;
      }
      // The lease must outlive the upload, or another tab would take the operation over.
      lease = await withSession((db, current) => renewLease(db, current, lease, {
        now: now(), leaseMs: CHAT_OUTBOX_UPLOAD_TIMEOUT_MS + leaseMs, countAttempt: false,
      }));
      if (!lease || startEpoch !== epoch) return null;
      const startedAt = performance.now();
      let response = null;
      try {
        response = await request(
          (signal) => transport.uploadFile(ids[index], file.blob, file.name, signal),
          CHAT_OUTBOX_UPLOAD_TIMEOUT_MS,
        );
      } catch (error) {
        if (startEpoch !== epoch) return null;
      }
      if (startEpoch !== epoch) return null;
      const status = response?.status || 0;
      const path = status === 200 ? String(response.body?.path || '') : '';
      trace('upload', startedAt, { status, bytes: file.blob.size });
      if (status === 401) {
        await handleUnauthorized();
        return null;
      }
      if (!path) {
        // 409: the upload ID holds other content; `resendAsNew` gives the file a new one.
        const refused = status === 400 || status === 409 || status === 413 || status === 415;
        await finish({ ...lease, attempts: lease.attempts + 1 }, refused
          ? { state: 'rejected', errorCode: 'attachment_rejected' }
          : { state: 'pending', errorCode: 'upload_failed', retryAfterMs: response?.retryAfterMs });
        return null;
      }
      if (!(await withSession((db, current) => setBlobPath(db, current, lease, ids[index], path)))) return null;
      paths.set(ids[index], path);
    }
    return { lease, paths };
  }

  async function dispatch({ record, needsCheck }, startEpoch) {
    let lease = record;
    let checking = needsCheck;
    try {
      if (needsCheck && !(await reconcileLease(lease, startEpoch))) return;
      checking = false;
      if (startEpoch !== epoch) return;
      if (!lease.retryApproved && now() - lease.intentCreatedAt > CHAT_OUTBOX_AUTO_RETRY_MS) {
        await finish(lease, { state: 'blocked', errorCode: 'retry_window_expired' });
        return;
      }
      const uploaded = await uploadBlobs(lease, startEpoch);
      if (!uploaded || startEpoch !== epoch) return;
      lease = uploaded.lease;
      lease = await withSession((db, current) => renewLease(db, current, lease, {
        now: now(), leaseMs, countAttempt: true,
      }));
      if (!lease || startEpoch !== epoch) return;
      const body = {
        ...resolveOutboxBlobs(lease.payload, uploaded.paths),
        operationId: lease.operationId,
        intentCreatedAt: lease.intentCreatedAt,
        operationScopeId: lease.scopeId,
      };
      const startedAt = performance.now();
      const response = await request((signal) => (lease.kind === 'createChat'
        ? transport.createChat(body, signal)
        : transport.sendMessage(lease.chatId, body, signal)));
      const outcome = classifyOutboxResponse(response);
      trace('send', startedAt, {
        kind: lease.kind, status: response.status, state: outcome.state, code: outcome.errorCode || '-',
      });
      if (startEpoch !== epoch) return;
      if (response.status === 401) {
        await handleUnauthorized();
        return;
      }
      if (response.body?.code === 'operation_scope_mismatch') {
        lock('scope-mismatch');
        await verifySession();
        return;
      }
      await finish(lease, { ...outcome, chat: response.body?.chat });
    } catch (error) {
      if (startEpoch !== epoch || error instanceof ChatOutboxError) return;
      console.info('[chat-outbox] send code=network_error');
      // The request may or may not have reached the server.
      // A failed status check is an attempt too, so its backoff grows.
      const failed = checking ? { ...lease, attempts: lease.attempts + 1 } : lease;
      await finish(failed, { state: 'unknown', errorCode: 'network_error' }).catch(() => {});
    }
  }

  function schedule(dueAt) {
    clearTimeout(timer);
    timer = null;
    if (!started || dueAt === null) return;
    timer = setTimeout(() => { void pump(); }, Math.max(50, dueAt - now()));
  }

  /**
   * Sends every due conversation head. Resolves when the sends started by this call ended.
   * @returns {Promise<void>}
   */
  async function pump() {
    if (!isOnline()) return;
    if (!session && !(await verifySession())) {
      schedule(now() + (unverified.size ? VERIFY_RETRY_WAITING_MS : VERIFY_RETRY_MS));
      return;
    }
    const startEpoch = epoch;
    let batch;
    try {
      batch = await withSession((db, current) => claimDueOperations(db, current, {
        owner, now: now(), leaseMs, skip: busy,
      }));
    } catch (_) {
      return;
    }
    if (startEpoch !== epoch) return;
    schedule(batch.nextDueAt);
    if (!batch.claimed.length) return;
    for (const item of batch.claimed) busy.add(item.record.conversationKey);
    changed();
    await Promise.all(batch.claimed.map(async (item) => {
      try {
        await dispatch(item, startEpoch);
      } finally {
        if (startEpoch === epoch) busy.delete(item.record.conversationKey);
      }
    }));
    // A settled head unblocks the next operation of its conversation.
    if (startEpoch === epoch) await pump();
  }

  function wake() {
    void pump();
  }

  function onVisibility() {
    if (globalThis.document?.visibilityState === 'visible') wake();
  }

  /** Attaches the channel and wake-up events. Call once after the authenticated app start. */
  function start() {
    if (started) return pump();
    started = true;
    if (typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel(CHAT_OUTBOX_CHANNEL);
      channel.onmessage = (event) => {
        if (event.data?.type === 'invalidate') {
          lock('other-tab');
          return;
        }
        emit({ type: 'changed' });
        if (session) wake();
      };
    }
    globalThis.window?.addEventListener('online', wake);
    globalThis.window?.addEventListener('pageshow', wake);
    globalThis.document?.addEventListener('visibilitychange', onVisibility);
    return pump();
  }

  const unregister = registerLiveOutbox({ lock });

  /** Detaches everything; the instance cannot be restarted afterwards. */
  function stop() {
    started = false;
    lock('stopped');
    channel?.close();
    channel = null;
    unregister();
    globalThis.window?.removeEventListener('online', wake);
    globalThis.window?.removeEventListener('pageshow', wake);
    globalThis.document?.removeEventListener('visibilitychange', onVisibility);
    void dbPromise?.then((db) => db.close()).catch(() => {});
    dbPromise = null;
  }

  /**
   * Stores an immutable intent. Resolves only after the transaction completed, so
   * the caller may then clear the draft; rejects (`quota`, `aborted`, `locked`,
   * `stale-session`, ...) without having stored anything.
   *
   * @param {{
   *   kind: 'createChat' | 'sendMessage',
   *   operationId?: string,
   *   chatId?: string,
   *   conversationKey?: string,
   *   projectKey?: string,
   *   payload: Record<string, any>,
   *   files?: Array<{ path?: string, name?: string, attachmentId?: string, blob?: Blob }>,
   *   context?: Record<string, any>,
   *   allowUnverified?: boolean,
   * }} intent `allowUnverified` lets a new chat without files be stored under the last known
   *   session; it is sent only after the server confirmed that session. `payload` is the request body without the operation fields
   */
  async function enqueue(intent) {
    if (!KINDS.has(intent?.kind) || !intent.payload || typeof intent.payload !== 'object') {
      throw new ChatOutboxError('invalid_intent');
    }
    if (intent.kind === 'sendMessage' && !intent.chatId && !intent.conversationKey) {
      throw new ChatOutboxError('invalid_intent');
    }
    const startedAt = performance.now();
    const files = intent.files || [];
    // Each file is either on the server already or travels with the intent: never an incomplete set.
    const blobs = files.filter((file) => !file?.path);
    const referenced = outboxBlobIds(intent.payload);
    if (blobs.some((file) => !(file?.blob instanceof Blob) || !referenced.has(file.attachmentId))) {
      throw new ChatOutboxError('attachment_not_uploaded');
    }
    if (referenced.size !== blobs.length) throw new ChatOutboxError('attachment_missing');
    if (files.length > CHAT_OUTBOX_MAX_FILES) throw new ChatOutboxError('too_many_attachments');
    if (blobs.some((file) => file.blob.size > CHAT_OUTBOX_MAX_FILE_BYTES)
      || blobs.reduce((sum, file) => sum + file.blob.size, 0) > CHAT_OUTBOX_MAX_TOTAL_BYTES) {
      throw new ChatOutboxError('attachment_too_large');
    }
    const startEpoch = epoch;
    const stored = !session && intent.allowUnverified === true && intent.kind === 'createChat' && !blobs.length
      ? await readUsableStoredSession()
      : null;
    if (!session && !stored && !(await verifySession())) throw new ChatOutboxError('locked');
    // A boundary during the verification must not move the intent into the next session.
    if (startEpoch !== epoch) throw new ChatOutboxError('stale-session');
    const operationId = intent.operationId || randomId();
    const createdAt = now();
    const insert = (db, current) => insertOperation(db, current, {
      operationId,
      kind: intent.kind,
      chatId: intent.chatId || '',
      conversationKey: intent.conversationKey || (intent.kind === 'createChat' ? `local:${randomId()}` : ''),
      projectKey: intent.projectKey || '',
      payload: intent.payload,
      files: files.filter((file) => file.path).map((file) => ({ path: file.path })),
      context: intent.context || {},
      intentCreatedAt: createdAt,
      createdAt,
      updatedAt: createdAt,
      state: 'pending',
      attempts: 0,
      nextAttemptAt: 0,
      leaseOwner: '',
      leaseVersion: 0,
      leaseUntil: 0,
      retryApproved: false,
      errorCode: '',
      runId: '',
    }, blobs.map((file) => ({
      attachmentId: file.attachmentId, blob: file.blob, name: file.name || 'file',
    })));
    let record;
    if (session || !stored) {
      record = await withSession(insert);
    } else {
      record = await insert(await getDb(), stored);
      if (startEpoch !== epoch) throw new ChatOutboxError('stale-session');
      if (!session) unverified.set(operationId, { record, generation: stored.generation });
    }
    try {
      storage?.setItem(CHAT_OUTBOX_USED_KEY, '1');
    } catch (_) {
      // Only the drain after disabling the feature depends on this marker.
    }
    trace('stored', startedAt, { kind: record.kind, files: files.length });
    changed({ type: 'enqueued', operation: record });
    if (started) wake();
    return record;
  }

  /** Records of the verified session, oldest first; while locked only new chats this tab just stored. */
  async function list(filter = {}) {
    try {
      const rows = session
        ? await withSession((db, current) => listOperations(db, current))
        : [...unverified.values()].map((entry) => entry.record);
      return rows.filter((row) => (!filter.chatId || row.chatId === filter.chatId)
        && (!filter.conversationKey || row.conversationKey === filter.conversationKey));
    } catch (error) {
      if (error?.code === 'locked' || error?.code === 'stale-session') return [];
      throw error;
    }
  }

  async function mutate(operationId, change) {
    const record = await withSession((db, current) => updateOperation(db, current, operationId, change));
    if (record) changed({ type: 'result', operation: record, chat: null });
    return record;
  }

  return {
    start,
    stop,
    pump,
    lock,
    verifySession,
    prepareCreate,
    enqueue,
    list,
    /** Rejects while locked, unlike `list`, so a caller never mistakes a lock for a discard. */
    getConversation: (conversationKey) => withSession((db, current) => readConversation(db, current, conversationKey)),
    isLocked: () => !session,
    /** Null until a session was verified; kept across locks, the server stays the same. */
    getCapability: () => capability,
    /** The recipient is idle again: send its waiting messages without the backoff. */
    async nudge(chatId) {
      for (const row of await list({ chatId })) {
        if (row.state !== 'pending' || row.errorCode !== 'recipient_busy') continue;
        await mutate(row.operationId, (current) => (current.state === 'pending'
          ? { ...current, nextAttemptAt: 0, updatedAt: now() }
          : null));
      }
      await pump();
    },
    /** Messages a voluntary logout would lose. */
    countUnsent: async () => (await list()).filter((row) => row.state !== 'accepted').length,
    /** A history or WebSocket event proved acceptance; it outranks a running attempt. */
    noteAccepted: (operationId, proof = {}) => mutate(operationId, (current) => ({
      ...current,
      state: 'accepted',
      errorCode: '',
      chatId: proof.chatId || current.chatId,
      runId: proof.runId || current.runId,
      leaseOwner: '',
      leaseVersion: current.leaseVersion + 1,
      leaseUntil: 0,
      updatedAt: now(),
    })),
    /** Removes an accepted entry once the server history shows its content. */
    async markReconciled(operationId) {
      const removed = await withSession((db, current) => deleteOperation(db, current, operationId, {
        cascade: false, onlyState: 'accepted',
      }));
      if (removed) changed();
      return removed;
    },
    /** User asks to continue with the same ID; the server is checked first. */
    async retry(operationId) {
      const record = await mutate(operationId, (current) => {
        if (!['blocked', 'pending', 'unknown'].includes(current.state)) return null;
        return {
          ...current,
          state: current.state === 'pending' ? 'pending' : 'unknown',
          errorCode: '',
          nextAttemptAt: 0,
          retryApproved: true,
          updatedAt: now(),
        };
      });
      if (record && started) wake();
      return Boolean(record);
    },
    /** Sends a rejected entry again under a new operationId, keeping its place. */
    async resendAsNew(operationId, patch = {}) {
      const record = await withSession((db, current) => replaceRejectedOperation(db, current, operationId, {
        nextId: randomId(), payload: patch.payload, now: now(),
      }));
      if (!record) return null;
      changed({ type: 'enqueued', operation: record });
      if (started) wake();
      return record;
    },
    async discard(operationId, discardOptions = {}) {
      const removed = await withSession((db, current) => deleteOperation(db, current, operationId, {
        cascade: discardOptions.cascade === true,
      }));
      if (removed) changed();
      if (removed && started) wake();
      return removed;
    },
    /** @param {(event: Record<string, any>) => void} listener */
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

let sharedOutbox = null;

/** The tab's outbox for the UI. A 401 goes through the app's login redirect. */
export function getChatOutbox() {
  sharedOutbox ||= createChatOutbox({
    onUnauthorized: () => {
      // Loaded lazily: the API runtime imports the session boundary, which imports the outbox.
      void import('../../core/api/runtime.js').then((runtime) => runtime.redirectLogin());
    },
  });
  return sharedOutbox;
}

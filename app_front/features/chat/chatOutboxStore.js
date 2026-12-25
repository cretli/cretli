/**
 * Outbox transactions. Each one first checks that the session marker still matches
 * the caller's verified session, so nothing is read or written across sessions.
 */

import {
  ChatOutboxError,
  CHAT_OUTBOX_ALL_STORES,
  idbRequest,
  runOutboxTransaction,
  wipeOutboxStores,
} from './chatOutboxDb.js';
import {
  CHAT_OUTBOX_INDEX_CHAT,
  CHAT_OUTBOX_STORE_ATTACHMENTS,
  CHAT_OUTBOX_STORE_CONVERSATIONS,
  CHAT_OUTBOX_STORE_META,
  CHAT_OUTBOX_STORE_OPERATIONS,
  selectOutboxHeads,
  outboxBlobIds,
  outboxDueAt,
  resolveOutboxBlobs,
} from './chatOutboxSchema.js';

/** @typedef {{ scopeId: string, generation: number }} OutboxSession */

const OPS = CHAT_OUTBOX_STORE_OPERATIONS;
const CONVERSATIONS = CHAT_OUTBOX_STORE_CONVERSATIONS;
const META = CHAT_OUTBOX_STORE_META;
const FILES = CHAT_OUTBOX_STORE_ATTACHMENTS;

/** Drops the stored files of a record that no longer needs them. */
function dropBlobs(store, record) {
  for (const id of record?.blobIds || []) store(FILES).delete(id);
}

/** @param {(name: string) => IDBObjectStore} store @param {OutboxSession} session */
async function assertSession(store, session) {
  const [generation, marker] = await Promise.all([
    idbRequest(store(META).get('generation')),
    idbRequest(store(META).get('session')),
  ]);
  if ((Number(generation?.value) || 0) !== session.generation || marker?.scopeId !== session.scopeId) {
    throw new ChatOutboxError('stale-session');
  }
}

/** Transaction guarded by the session check. */
function scoped(db, session, mode, body) {
  return runOutboxTransaction(db, [OPS, CONVERSATIONS, META, FILES], mode, async (store) => {
    await assertSession(store, session);
    return body(store);
  });
}

/** @param {any} scope @returns {{ version: number, messageTransports: string[] }} */
export function toOutboxCapability(scope) {
  return {
    version: Number(scope?.version) || 0,
    messageTransports: Array.isArray(scope?.messageTransports) ? scope.messageTransports : [],
  };
}

/**
 * The session this browser verified last. A logout or 401 removes it, so finding one means
 * nobody signed out here; whether the server still accepts it is unknown.
 *
 * @param {IDBDatabase} db
 * @returns {Promise<(OutboxSession & { capability: { version: number, messageTransports: string[] } }) | null>}
 */
export function readStoredSession(db) {
  return runOutboxTransaction(db, [META], 'readonly', async (store) => {
    const [generation, marker] = await Promise.all([
      idbRequest(store(META).get('generation')),
      idbRequest(store(META).get('session')),
    ]);
    if (!marker?.scopeId || !marker.capability) return null;
    return { scopeId: marker.scopeId, generation: Number(generation?.value) || 0, capability: marker.capability };
  });
}

/**
 * Stores the verified scope; data of any other scope is removed first.
 *
 * @param {IDBDatabase} db
 * @param {{ scopeId: string, installationId: string, version?: number, messageTransports?: string[] }} scope
 * @param {{ purge: boolean, isCurrent: () => boolean }} options
 * @returns {Promise<OutboxSession>}
 */
export function bindOutboxSession(db, scope, options) {
  return runOutboxTransaction(db, CHAT_OUTBOX_ALL_STORES, 'readwrite', async (store) => {
    const meta = store(META);
    const marker = await idbRequest(meta.get('session'));
    if (!options.isCurrent()) throw new ChatOutboxError('stale-session');
    let generation;
    if (options.purge || (marker && marker.scopeId !== scope.scopeId)) {
      generation = await wipeOutboxStores(store);
    } else {
      generation = Number((await idbRequest(meta.get('generation')))?.value) || 0;
      // Files whose operation is gone or already accepted are orphans.
      const live = new Set(/** @type {any[]} */ (await idbRequest(store(OPS).getAll()))
        .filter((row) => row.state !== 'accepted').map((row) => row.operationId));
      const files = /** @type {any[]} */ (await idbRequest(store(FILES).getAll()));
      for (const file of files) {
        if (!live.has(file.operationId)) store(FILES).delete(file.attachmentId);
      }
    }
    meta.put({
      key: 'session',
      scopeId: scope.scopeId,
      installationId: scope.installationId,
      capability: toOutboxCapability(scope),
    });
    meta.put({ key: 'generation', value: generation });
    return { scopeId: scope.scopeId, generation };
  });
}

/** @param {(name: string) => IDBObjectStore} store @param {OutboxSession} session @returns {Promise<any[]>} */
async function readAll(store, session) {
  const rows = /** @type {any[]} */ (await idbRequest(store(OPS).getAll()));
  return rows.filter((row) => row.scopeId === session.scopeId);
}

/**
 * Writes the operation, its files, its place in the conversation and the
 * conversation row in one transaction. Repeating an operationId returns the
 * stored record.
 *
 * @param {IDBDatabase} db
 * @param {OutboxSession} session
 * @param {Record<string, any>} input
 * @param {Array<{ attachmentId: string, blob: Blob, name: string }>} [blobs]
 */
export function insertOperation(db, session, input, blobs = []) {
  return scoped(db, session, 'readwrite', async (store) => {
    const operations = store(OPS);
    const existing = await idbRequest(operations.get(input.operationId));
    if (existing) return existing;
    const conversations = store(CONVERSATIONS);
    let conversation = null;
    if (input.conversationKey) {
      conversation = await idbRequest(conversations.get(input.conversationKey));
    } else if (input.chatId) {
      conversation = await idbRequest(conversations.index(CHAT_OUTBOX_INDEX_CHAT).get(input.chatId));
    }
    conversation ||= {
      conversationKey: input.conversationKey || `chat:${input.chatId}`,
      scopeId: session.scopeId,
      chatId: input.chatId || '',
      createOperationId: '',
      nextSeq: 1,
    };
    const record = {
      ...input,
      scopeId: session.scopeId,
      conversationKey: conversation.conversationKey,
      chatId: input.chatId || conversation.chatId,
      seq: conversation.nextSeq,
      blobIds: blobs.map((file) => file.attachmentId),
    };
    for (const file of blobs) {
      store(FILES).add({ ...file, operationId: record.operationId, scopeId: session.scopeId, path: '' });
    }
    if (record.kind === 'createChat') conversation.createOperationId = record.operationId;
    conversations.put({ ...conversation, nextSeq: conversation.nextSeq + 1 });
    operations.add(record);
    return record;
  });
}

export function listOperations(db, session) {
  return scoped(db, session, 'readonly', async (store) => {
    const rows = await readAll(store, session);
    const conversations = /** @type {any[]} */ (await idbRequest(store(CONVERSATIONS).getAll()));
    const chatIds = new Map(conversations.map((row) => [row.conversationKey, row.chatId]));
    return rows
      .map((row) => ({ ...row, chatId: chatIds.get(row.conversationKey) || row.chatId }))
      .sort((a, b) => a.createdAt - b.createdAt || a.seq - b.seq);
  });
}

/** The stored queue of a conversation (null once discarded); keeps the chat ID after its rows are gone. */
export function readConversation(db, session, conversationKey) {
  return scoped(db, session, 'readonly', async (store) => {
    const row = await idbRequest(store(CONVERSATIONS).get(conversationKey));
    return row && row.scopeId === session.scopeId ? row : null;
  });
}

/**
 * Leases every due conversation head for `owner`. `needsCheck` marks records whose
 * earlier attempt may have reached the server.
 *
 * @returns {Promise<{ claimed: Array<{ record: any, needsCheck: boolean }>, nextDueAt: number | null }>}
 */
export function claimDueOperations(db, session, { owner, now, leaseMs, skip }) {
  return scoped(db, session, 'readwrite', async (store) => {
    const claimed = [];
    let nextDueAt = null;
    for (const head of selectOutboxHeads(await readAll(store, session))) {
      const dueAt = outboxDueAt(head);
      if (dueAt === null || skip.has(head.conversationKey)) continue;
      const conversation = await idbRequest(store(CONVERSATIONS).get(head.conversationKey));
      const chatId = conversation?.chatId || head.chatId;
      if (head.kind === 'sendMessage' && !chatId) continue;
      if (dueAt > now) {
        nextDueAt = nextDueAt === null ? dueAt : Math.min(nextDueAt, dueAt);
        continue;
      }
      const record = {
        ...head,
        chatId,
        state: 'sending',
        leaseOwner: owner,
        leaseVersion: head.leaseVersion + 1,
        leaseUntil: now + leaseMs,
        updatedAt: now,
      };
      store(OPS).put(record);
      claimed.push({ record, needsCheck: head.state !== 'pending' });
    }
    return { claimed, nextDueAt };
  });
}

/** The stored record when this tab still owns exactly this lease, else null. */
async function readLeased(store, lease) {
  const current = await idbRequest(store(OPS).get(lease.operationId));
  if (!current || current.state !== 'sending') return null;
  if (current.leaseOwner !== lease.leaseOwner || current.leaseVersion !== lease.leaseVersion) return null;
  return current;
}

/**
 * Extends a lease before a send. An expired lease is not revived (the device may
 * have slept), so the next claim asks the server first.
 */
export function renewLease(db, session, lease, { now, leaseMs, countAttempt }) {
  return scoped(db, session, 'readwrite', async (store) => {
    const current = await readLeased(store, lease);
    if (!current || current.leaseUntil <= now) return null;
    const record = {
      ...current,
      leaseUntil: now + leaseMs,
      attempts: current.attempts + (countAttempt ? 1 : 0),
    };
    store(OPS).put(record);
    return record;
  });
}

/**
 * Applies a result only while the lease is unchanged; a late response of an older
 * owner returns null and writes nothing.
 */
export function commitResult(db, session, lease, patch, now) {
  return scoped(db, session, 'readwrite', async (store) => {
    const current = await readLeased(store, lease);
    if (!current) return null;
    const record = { ...current, ...patch, leaseOwner: '', leaseUntil: 0, updatedAt: now };
    record.chatId = patch.chatId || current.chatId;
    store(OPS).put(record);
    if (record.state === 'accepted') dropBlobs(store, record);
    if (patch.chatId) await setConversationChatId(store, record.conversationKey, patch.chatId);
    return record;
  });
}

async function setConversationChatId(store, conversationKey, chatId) {
  const conversation = await idbRequest(store(CONVERSATIONS).get(conversationKey));
  if (conversation) store(CONVERSATIONS).put({ ...conversation, chatId });
}

/**
 * Updates one record; `change` returns the new record, or null to leave it.
 *
 * @param {(current: any, store: (name: string) => IDBObjectStore) => Promise<any> | any} change
 */
export function updateOperation(db, session, operationId, change) {
  return scoped(db, session, 'readwrite', async (store) => {
    const current = await idbRequest(store(OPS).get(operationId));
    if (!current) return null;
    const next = await change(current, store);
    if (!next) return null;
    store(OPS).put(next);
    if (next.state === 'accepted') dropBlobs(store, next);
    if (next.chatId) await setConversationChatId(store, next.conversationKey, next.chatId);
    return next;
  });
}

/**
 * Removes a local entry. It does not cancel work the server already accepted.
 * A chat that does not exist yet keeps its queued messages unless `cascade`.
 */
export function deleteOperation(db, session, operationId, { cascade, onlyState = '' }) {
  return scoped(db, session, 'readwrite', async (store) => {
    const operations = store(OPS);
    const current = await idbRequest(operations.get(operationId));
    if (!current || (onlyState && current.state !== onlyState)) return false;
    const siblings = (await readAll(store, session))
      .filter((row) => row.conversationKey === current.conversationKey && row.operationId !== operationId);
    const conversation = await idbRequest(store(CONVERSATIONS).get(current.conversationKey));
    if (current.kind === 'createChat' && !conversation?.chatId && siblings.length) {
      if (!cascade) throw new ChatOutboxError('has_dependents');
      for (const row of siblings) {
        operations.delete(row.operationId);
        dropBlobs(store, row);
      }
      siblings.length = 0;
    }
    operations.delete(operationId);
    dropBlobs(store, current);
    // The row with a chat ID stays: it keeps one numbered queue per conversation.
    if (!siblings.length && !conversation?.chatId) store(CONVERSATIONS).delete(current.conversationKey);
    return true;
  });
}

/**
 * Puts a rejected entry back under a new operationId at the same place in the
 * conversation. A create whose chat already exists becomes a plain message.
 */
export function replaceRejectedOperation(db, session, operationId, { nextId, payload, now }) {
  return scoped(db, session, 'readwrite', async (store) => {
    const old = await idbRequest(store(OPS).get(operationId));
    if (old?.state !== 'rejected') return null;
    const conversation = await idbRequest(store(CONVERSATIONS).get(old.conversationKey));
    const chatId = conversation?.chatId || '';
    let kind = old.kind;
    let body = old.payload;
    if (kind === 'createChat' && chatId) {
      const { initialMessage, initialDisplayText, sdkMode } = old.payload;
      if (!initialMessage && !payload) return null;
      kind = 'sendMessage';
      body = {
        prompt: initialMessage,
        ...(initialDisplayText ? { displayText: initialDisplayText } : {}),
        ...(sdkMode ? { mode: sdkMode } : {}),
      };
    }
    const record = {
      ...old,
      operationId: nextId,
      kind,
      payload: payload || body,
      chatId,
      state: 'pending',
      attempts: 0,
      nextAttemptAt: 0,
      errorCode: '',
      retryApproved: false,
      intentCreatedAt: now,
      updatedAt: now,
    };
    const wanted = outboxBlobIds(record.payload);
    const renamed = new Map();
    record.blobIds = [];
    for (const id of old.blobIds || []) {
      const file = /** @type {any} */ (await idbRequest(store(FILES).get(id)));
      if (!file) continue;
      if (!wanted.has(id)) {
        store(FILES).delete(id);
        continue;
      }
      // A file without a path gets a new upload ID: the old one may be what was refused.
      const attachmentId = file.path ? id : crypto.randomUUID();
      if (attachmentId !== id) {
        store(FILES).delete(id);
        renamed.set(id, `cretli-blob:${attachmentId}`);
      }
      record.blobIds.push(attachmentId);
      store(FILES).put({ ...file, attachmentId, operationId: nextId });
    }
    record.payload = resolveOutboxBlobs(record.payload, renamed);
    store(OPS).delete(operationId);
    store(OPS).add(record);
    if (kind === 'createChat' && conversation) {
      store(CONVERSATIONS).put({ ...conversation, createOperationId: nextId });
    }
    return record;
  });
}

/** @returns {Promise<any[]>} the stored files of an operation; a missing one is `undefined` */
export function readBlobs(db, session, attachmentIds) {
  return scoped(db, session, 'readonly', (store) => Promise.all(
    attachmentIds.map((id) => idbRequest(store(FILES).get(id))),
  ));
}

/** Remembers the confirmed upload of one file, only while the lease is unchanged. */
export function setBlobPath(db, session, lease, attachmentId, path) {
  return scoped(db, session, 'readwrite', async (store) => {
    if (!(await readLeased(store, lease))) return false;
    const file = /** @type {any} */ (await idbRequest(store(FILES).get(attachmentId)));
    if (!file) return false;
    store(FILES).put({ ...file, path });
    return true;
  });
}

/**
 * Chat outbox IndexedDB (`cretli-chat-outbox`), separate from the metadata cache so
 * that clearing the cache never removes unsent messages.
 *
 * A write is reported as successful only after the transaction `complete` event.
 */

import {
  CHAT_OUTBOX_CHANNEL,
  CHAT_OUTBOX_DB_NAME,
  CHAT_OUTBOX_DB_VERSION,
  CHAT_OUTBOX_INDEX_CHAT,
  CHAT_OUTBOX_INDEX_DUE,
  CHAT_OUTBOX_INDEX_ORDER,
  CHAT_OUTBOX_PURGE_FLAG,
  CHAT_OUTBOX_STORE_ATTACHMENTS,
  CHAT_OUTBOX_STORE_CONVERSATIONS,
  CHAT_OUTBOX_STORE_META,
  CHAT_OUTBOX_STORE_OPERATIONS,
} from './chatOutboxSchema.js';

export const CHAT_OUTBOX_ALL_STORES = [
  CHAT_OUTBOX_STORE_OPERATIONS,
  CHAT_OUTBOX_STORE_CONVERSATIONS,
  CHAT_OUTBOX_STORE_ATTACHMENTS,
  CHAT_OUTBOX_STORE_META,
];

export class ChatOutboxError extends Error {
  /** @param {string} code */
  constructor(code, message = code) {
    super(message);
    this.name = 'ChatOutboxError';
    this.code = code;
  }
}

/** @type {Set<{ lock: (reason: string) => void }>} */
const liveOutboxes = new Set();

/** @param {{ lock: (reason: string) => void }} outbox */
export function registerLiveOutbox(outbox) {
  liveOutboxes.add(outbox);
  return () => liveOutboxes.delete(outbox);
}

/** @param {unknown} error */
function toOutboxError(error) {
  if (error instanceof ChatOutboxError) return error;
  const name = /** @type {any} */ (error)?.name;
  if (name === 'QuotaExceededError') return new ChatOutboxError('quota');
  if (name === 'AbortError' || !name) return new ChatOutboxError('aborted');
  return new ChatOutboxError('unavailable', String(/** @type {any} */ (error)?.message || name));
}

/** @param {IDBFactory | null | undefined} factory */
export function openChatOutboxDatabase(factory) {
  return new Promise((resolve, reject) => {
    if (!factory) {
      reject(new ChatOutboxError('unavailable'));
      return;
    }
    let blocked = false;
    const request = factory.open(CHAT_OUTBOX_DB_NAME, CHAT_OUTBOX_DB_VERSION);
    request.onerror = () => reject(new ChatOutboxError('unavailable'));
    request.onblocked = () => {
      blocked = true;
      reject(new ChatOutboxError('blocked'));
    };
    request.onupgradeneeded = () => {
      const db = request.result;
      const operations = db.createObjectStore(CHAT_OUTBOX_STORE_OPERATIONS, { keyPath: 'operationId' });
      operations.createIndex(CHAT_OUTBOX_INDEX_ORDER, ['scopeId', 'conversationKey', 'seq'], { unique: true });
      operations.createIndex(CHAT_OUTBOX_INDEX_DUE, ['state', 'nextAttemptAt'], { unique: false });
      const conversations = db.createObjectStore(CHAT_OUTBOX_STORE_CONVERSATIONS, { keyPath: 'conversationKey' });
      conversations.createIndex(CHAT_OUTBOX_INDEX_CHAT, 'chatId', { unique: false });
      db.createObjectStore(CHAT_OUTBOX_STORE_ATTACHMENTS, { keyPath: 'attachmentId' });
      db.createObjectStore(CHAT_OUTBOX_STORE_META, { keyPath: 'key' });
    };
    request.onsuccess = () => {
      const db = request.result;
      if (blocked) {
        db.close();
        return;
      }
      db.onversionchange = () => db.close();
      resolve(db);
    };
  });
}

/** @param {IDBRequest} request */
export function idbRequest(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/**
 * Runs `body` in one transaction. Resolves with its result after `complete`;
 * rejects with a ChatOutboxError and writes nothing otherwise. `body` may only
 * await IDB requests of this transaction.
 *
 * @template T
 * @param {IDBDatabase} db
 * @param {string[]} stores
 * @param {IDBTransactionMode} mode
 * @param {(store: (name: string) => IDBObjectStore) => Promise<T>} body
 * @returns {Promise<T>}
 */
export function runOutboxTransaction(db, stores, mode, body) {
  return new Promise((resolve, reject) => {
    /** @type {IDBTransaction} */
    let tx;
    try {
      tx = db.transaction(stores, mode);
    } catch (error) {
      reject(toOutboxError(error));
      return;
    }
    /** @type {any} */
    let result;
    /** @type {unknown} */
    let failure = null;
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(toOutboxError(failure || tx.error));
    body((name) => tx.objectStore(name)).then(
      (value) => { result = value; },
      (error) => {
        failure = error;
        try {
          tx.abort();
        } catch (_) {
          // Already finished: the abort handler has run or will run.
        }
      },
    );
  });
}

/**
 * Empties every store and bumps the generation, which invalidates the leases,
 * writes and late results of all tabs.
 *
 * @param {(name: string) => IDBObjectStore} store
 */
export async function wipeOutboxStores(store) {
  const meta = store(CHAT_OUTBOX_STORE_META);
  const current = await idbRequest(meta.get('generation'));
  store(CHAT_OUTBOX_STORE_OPERATIONS).clear();
  store(CHAT_OUTBOX_STORE_CONVERSATIONS).clear();
  store(CHAT_OUTBOX_STORE_ATTACHMENTS).clear();
  meta.clear();
  const generation = (Number(current?.value) || 0) + 1;
  meta.put({ key: 'generation', value: generation });
  return generation;
}

/** @param {Storage | null | undefined} storage */
export function readPurgeFlag(storage) {
  try {
    return storage?.getItem(CHAT_OUTBOX_PURGE_FLAG) === '1';
  } catch (_) {
    return false;
  }
}

/** @param {Storage | null | undefined} storage @param {boolean} on */
export function writePurgeFlag(storage, on) {
  try {
    if (on) storage?.setItem(CHAT_OUTBOX_PURGE_FLAG, '1');
    else storage?.removeItem(CHAT_OUTBOX_PURGE_FLAG);
  } catch (_) {
    // Storage may be unavailable; the scope check on the next verification still applies.
  }
}

/**
 * Auth session boundary (logout, 401, 4401, clear local data). Every outbox of
 * this tab is locked synchronously, before the first await.
 *
 * @param {{ idb?: () => (IDBFactory | null), storage?: Storage | null, reason?: string }} [options]
 * @returns {Promise<boolean>} false when the data could not be removed
 */
export async function invalidateChatOutboxSession(options = {}) {
  for (const outbox of liveOutboxes) outbox.lock(options.reason || 'session-boundary');
  const factory = options.idb
    ? options.idb()
    : (typeof indexedDB !== 'undefined' ? indexedDB : null);
  if (!factory) return false;
  const storage = options.storage === undefined
    ? (typeof localStorage !== 'undefined' ? localStorage : null)
    : options.storage;
  writePurgeFlag(storage, true);
  try {
    const db = await openChatOutboxDatabase(factory);
    try {
      await runOutboxTransaction(db, CHAT_OUTBOX_ALL_STORES, 'readwrite', wipeOutboxStores);
    } finally {
      db.close();
    }
    writePurgeFlag(storage, false);
    return true;
  } catch (error) {
    console.warn('[chat-outbox] session wipe failed:', /** @type {any} */ (error)?.code || error);
    return false;
  } finally {
    if (typeof BroadcastChannel !== 'undefined') {
      const channel = new BroadcastChannel(CHAT_OUTBOX_CHANNEL);
      channel.postMessage({ type: 'invalidate' });
      channel.close();
    }
  }
}

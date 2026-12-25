/**
 * Playwright harness: real IndexedDB and BroadcastChannel, scripted server.
 */
import { createChatOutbox } from '../../app_front/features/chat/chatOutbox.js';
import { CHAT_OUTBOX_DB_NAME } from '../../app_front/features/chat/chatOutboxSchema.js';
import { applyChatAuthSessionBoundary } from '../../app_front/features/chat/chatSessionBoundary.js';

/** Advances only when a test says so, to expire leases and backoff. */
let clockOffset = 0;
let online = true;
/** @type {Array<{ type: string, id?: string, body?: any }>} */
const calls = [];
/** Per-method queue of scripted replies: a response, 'network' or 'hold'. */
const script = { getScope: [], getOperation: [], createChat: [], sendMessage: [], uploadFile: [] };
/** @type {Array<(response: any) => void>} */
const held = [];
let scopeId = 'scope-a';

const operation = (body, patch = {}) => ({
  operationId: body.operationId, state: 'accepted', chatId: 'chat-new', runId: 'run-1', errorCode: '', ...patch,
});

function reply(method, id, body) {
  calls.push({ type: method, id, body });
  const next = script[method].shift();
  if (next === 'network') return Promise.reject(new TypeError('network'));
  if (next === 'hold') return new Promise((resolve) => held.push(resolve));
  if (next) return Promise.resolve(next);
  if (method === 'getScope') return Promise.resolve({ status: 200, body: { scopeId, installationId: 'inst' } });
  if (method === 'getOperation') return Promise.resolve({ status: 404, body: { code: 'operation_not_found' } });
  // Like the server, a message answers with the chat it was sent to.
  const patch = method === 'sendMessage' ? { chatId: id } : {};
  return Promise.resolve({ status: 200, body: { ok: true, operation: operation(body, patch) } });
}

const transport = {
  getScope: () => reply('getScope'),
  getOperation: (id) => reply('getOperation', id),
  createChat: (body) => reply('createChat', '', body),
  sendMessage: (chatId, body) => reply('sendMessage', chatId, body),
  uploadFile: (uploadId, blob) => {
    calls.push({ type: 'uploadFile', id: uploadId, body: { size: blob.size } });
    const next = script.uploadFile.shift();
    if (next === 'network') return Promise.reject(new TypeError('network'));
    return Promise.resolve(next || { status: 200, body: { ok: true, path: `/srv/uploads/${uploadId}.file.bin` } });
  },
};

let unauthorized = 0;
let outbox = null;

function create() {
  outbox = createChatOutbox({
    transport,
    now: () => Date.now() + clockOffset,
    random: () => 0,
    isOnline: () => online,
    onUnauthorized: () => { unauthorized += 1; },
  });
}

/** Raw rows, bypassing the module's session checks. */
function rawRows(storeName) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(CHAT_OUTBOX_DB_NAME);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const request = db.transaction(storeName).objectStore(storeName).getAll();
      request.onsuccess = () => { db.close(); resolve(request.result); };
    };
  });
}

/** Makes the next write of `storeName` fail: 'quota' throws, 'abort' aborts the transaction. */
function failNextWrite(storeName, mode) {
  const original = IDBObjectStore.prototype.add;
  IDBObjectStore.prototype.add = function add(...args) {
    if (this.name !== storeName) return original.apply(this, args);
    IDBObjectStore.prototype.add = original;
    if (mode === 'quota') throw new DOMException('full', 'QuotaExceededError');
    const request = original.apply(this, args);
    this.transaction.abort();
    return request;
  };
}

window.__outbox = {
  ready: false,
  calls,
  failNextWrite,
  rawRows,
  get outbox() { return outbox; },
  unauthorized: () => unauthorized,
  script: (method, ...replies) => { script[method].push(...replies); },
  release: (response) => held.shift()?.(response),
  heldCount: () => held.length,
  advance: (ms) => { clockOffset += ms; },
  setOnline: (value) => { online = value; },
  setScope: (value) => { scopeId = value; },
  boundary: (reason) => applyChatAuthSessionBoundary({ reason }),
  /** Starts a send without waiting for it. */
  pumpInBackground() { void outbox.pump(); },
  /** Sends files that exist only on this device, `sizes` bytes each. */
  async sendFiles(chatId, sizes, { omit = 0 } = {}) {
    const files = sizes.map((size) => ({
      attachmentId: crypto.randomUUID(), name: 'a.bin', blob: new Blob([new Uint8Array(size)]),
    }));
    const prompt = ['see', ...files.map((file) => `[File: cretli-blob:${file.attachmentId}]`)].join('\n');
    try {
      const record = await outbox.enqueue({
        kind: 'sendMessage', chatId, payload: { prompt }, files: files.slice(omit),
      });
      return { ok: true, record, ids: files.map((file) => file.attachmentId) };
    } catch (error) {
      return { ok: false, code: error.code };
    }
  },
  async send(chatId, prompt) {
    try {
      const record = await outbox.enqueue({ kind: 'sendMessage', chatId, payload: { prompt } });
      return { ok: true, record };
    } catch (error) {
      return { ok: false, code: error.code };
    }
  },
};

async function boot() {
  if (new URLSearchParams(location.search).get('keep') !== '1') {
    await new Promise((resolve) => {
      const request = indexedDB.deleteDatabase(CHAT_OUTBOX_DB_NAME);
      request.onsuccess = request.onerror = () => resolve();
    });
    localStorage.clear();
  }
  create();
  await outbox.verifySession();
  window.__outbox.ready = true;
}

void boot();

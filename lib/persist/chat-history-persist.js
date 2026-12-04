/**
 * Chat history storage (append-only log with server-assigned seq numbers).
 * data/chat-history/<chatId>.json: { v, chatId, cursorSessionId, headSeq, updatedAt, events: [{seq, rec}] }
 *
 * Cross-device sync: the server is the source of truth, the client is a cache plus an offline queue.
 */

import fs from 'fs';
import path from 'path';
import { applyNativeEvent, emptyNativeDocument, readNativeDocument } from '../native-subagents/projection.js';
import { nativeSubagentError } from '../native-subagents/contract.js';
import { acquireLease } from '../backup/offline/control-dir.js';
import { writeJsonAtomic } from './atomic-write.js';
import { isValidSdkHistoryRecord } from './chat-history-validate.js';
import { bumpChatHistoryRevision, clearChatHistoryRevision } from './chat-history-revisions.js';
import { notifyChatHistoryUpdated } from './chat-history-notify.js';
import { broadcastChatHistoryUpdate } from '../sdk/sdk-history-updates.ts';
import { resolveDataPath } from '../runtime-paths.js';
import { summarizeChatHistoryUsage } from './chat-history-usage.js';
import {
  coalesceSdkHistoryItems,
  extendHistorySliceToStreamBoundary,
  mergeSdkHistoryStreamText,
  readSdkHistoryStreamKind,
  readSdkHistoryStreamText,
  readSdkHistoryStreamTextMode,
  withSdkHistoryStreamText,
} from '../sdk/sdk-history-stream-coalesce.ts';
import { extendHistorySliceToTurnStart } from '../sdk/sdk-history-turn-window.ts';

/**
 * @param {any} rec
 * @returns {Record<string, unknown>}
 */
function asHistoryRecord(rec) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return {};
  return /** @type {Record<string, unknown>} */ (rec);
}

const HISTORY_DIR = resolveDataPath('chat-history');
export const MAX_CACHED_CHAT_HISTORIES = 8;
/** On-disk bytes of cached histories; parsed documents weigh roughly 1.3x this on the heap. */
export const MAX_CACHED_CHAT_HISTORY_BYTES = 48 * 1024 * 1024;

/**
 * Parsed histories keyed by file path. A save drops the entry. When the map
 * is full, the smallest file is evicted so a few heavy chats stay resident.
 *
 * @type {Map<string, { signature: string, bytes: number, doc: Record<string, any> }>}
 */
const historyCache = new Map();

const STORE_VERSION = 1;
export const MAX_HISTORY_EVENTS = 2000;
export const HISTORY_PULL_DEFAULT_LIMIT = 1000;
export const HISTORY_PULL_MAX_LIMIT = 2000;
export const HISTORY_TAIL_DEFAULT_LIMIT = 80;
export const HISTORY_BATCH_MAX_CHATS = 32;

function ensureDir() {
  if (!fs.existsSync(HISTORY_DIR)) {
    fs.mkdirSync(HISTORY_DIR, { recursive: true });
  }
}

function filePathFor(chatId) {
  return path.join(HISTORY_DIR, `${chatId}.json`);
}

export { summarizeChatHistoryUsage };

/**
 * Validates a chatId (uuid) — guards against path traversal.
 * @param {string} chatId
 * @returns {boolean}
 */
function isValidChatId(chatId) {
  return typeof chatId === 'string' && /^[a-zA-Z0-9-]{1,128}$/.test(chatId);
}

/**
 * @param {string} chatId
 * @returns {{ v: number, chatId: string, cursorSessionId: string, headSeq: number, updatedAt: string, events: Array<{ seq: number, rec: unknown }> } | null}
 */
/**
 * @param {string} filePath
 * @returns {{ signature: string, bytes: number }}
 */
function readHistoryFileSignature(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return { signature: `${stat.ino}:${stat.size}:${stat.mtimeMs}`, bytes: stat.size };
  } catch {
    return { signature: '', bytes: 0 };
  }
}

/** @returns {number} */
function cachedChatHistoryBytes() {
  let total = 0;
  for (const entry of historyCache.values()) total += entry.bytes;
  return total;
}

/**
 * @returns {{ entries: number, bytes: number }}
 */
export function getChatHistoryCacheStats() {
  return { entries: historyCache.size, bytes: cachedChatHistoryBytes() };
}

/**
 * @param {string} filePath
 * @param {string} signature
 * @param {number} bytes
 * @param {Record<string, any>} doc
 */
function rememberChatHistory(filePath, signature, bytes, doc) {
  historyCache.set(filePath, { signature, bytes, doc });
  while (historyCache.size > MAX_CACHED_CHAT_HISTORIES || (historyCache.size > 1 && cachedChatHistoryBytes() > MAX_CACHED_CHAT_HISTORY_BYTES)) {
    let smallestKey = '';
    let smallestBytes = Infinity;
    for (const [key, entry] of historyCache) {
      if (key === filePath) continue;
      if (entry.bytes < smallestBytes) {
        smallestBytes = entry.bytes;
        smallestKey = key;
      }
    }
    if (!smallestKey) break;
    historyCache.delete(smallestKey);
  }
}

/**
 * @param {string} chatId
 * @returns {{ v: number, chatId: string, cursorSessionId: string, headSeq: number, updatedAt: string, events: Array<{ seq: number, rec: unknown }> } | null}
 */
export function loadChatHistory(chatId) {
  if (!isValidChatId(chatId)) return null;
  ensureDir();
  const fp = filePathFor(chatId);
  const { signature, bytes } = readHistoryFileSignature(fp);
  if (!signature) return null;
  const cached = historyCache.get(fp);
  if (cached && cached.signature === signature) return cached.doc;
  try {
    const data = JSON.parse(fs.readFileSync(fp, 'utf8'));
    if (!data || typeof data !== 'object' || data.v !== STORE_VERSION) return null;
    const doc = {
      v: STORE_VERSION,
      chatId: String(data.chatId || chatId),
      cursorSessionId: String(data.cursorSessionId || ''),
      headSeq: Number(data.headSeq) || 0,
      updatedAt: String(data.updatedAt || ''),
      events: Array.isArray(data.events) ? data.events.filter((e) => e && typeof e.seq === 'number' && isValidSdkHistoryRecord(e.rec)) : [],
    };
    doc.usageSummary = summarizeChatHistoryUsage(doc.events);
    rememberChatHistory(fp, signature, bytes, doc);
    return doc;
  } catch {
    historyCache.delete(fp);
    return null;
  }
}

/**
 * @param {string} chatId
 * @param {Record<string, any>} doc
 * @param {boolean} [preserveNative]
 */
function saveChatHistory(chatId, doc, preserveNative = true) {
  if (!isValidChatId(chatId)) return;
  ensureDir();
  const fp = filePathFor(chatId);
  historyCache.delete(fp);
  const stored = { ...doc };
  const native = preserveNative ? readRawHistory(chatId)?.nativeSubagents : null;
  if (native) stored.nativeSubagents = native;
  delete stored.usageSummary;
  writeJsonAtomic(fp, stored);
}

/**
 * Appends events to the log, assigning seq = headSeq+1..n.
 * Idempotency: records whose `clientSeq` is already in the log are skipped and their existing seq is returned.
 *
 * @param {string} chatId
 * @param {string} cursorSessionId
 * @param {Array<{ rec: unknown, clientSeq?: number }>} items
 * @returns {{ ok: true, headSeq: number, appended: Array<{ seq: number, rec: unknown }> }}
 */
function appendChatHistoryEventsUnlocked(chatId, cursorSessionId, items) {
  if (!isValidChatId(chatId)) {
    return { ok: false, error: 'Invalid chatId' };
  }
  const doc = loadChatHistory(chatId) || {
    v: STORE_VERSION,
    chatId,
    cursorSessionId: cursorSessionId || '',
    headSeq: 0,
    updatedAt: '',
    events: [],
  };

  if (cursorSessionId && doc.cursorSessionId !== cursorSessionId) {
    doc.cursorSessionId = cursorSessionId;
  }

  // clientSeq → seq index for idempotency (only client records carry clientSeq).
  /** @type {Map<number, number>} */
  const existingClientSeq = new Map();
  for (const e of doc.events) {
    const cs = e.rec && typeof e.rec === 'object' ? /** @type {any} */ (e.rec).clientSeq : undefined;
    if (typeof cs === 'number') existingClientSeq.set(cs, e.seq);
  }

  const appended = [];
  const list = coalesceSdkHistoryItems(Array.isArray(items) ? items : []);
  if (list.length > 0 && doc.events.length > 0) {
    const lastStored = doc.events[doc.events.length - 1];
    const firstIncoming = list[0];
    const lastKind = readSdkHistoryStreamKind(lastStored?.rec);
    const firstKind = readSdkHistoryStreamKind(firstIncoming?.rec);
    if (lastKind && lastKind === firstKind) {
      lastStored.rec = withSdkHistoryStreamText(
        asHistoryRecord(lastStored.rec),
        mergeSdkHistoryStreamText(
          readSdkHistoryStreamText(lastStored.rec),
          readSdkHistoryStreamText(firstIncoming.rec),
          readSdkHistoryStreamTextMode(firstIncoming.rec),
        ),
      );
      list.shift();
      appended.push({ seq: lastStored.seq, rec: lastStored.rec });
    }
  }
  for (const item of list) {
    if (!item || !isValidSdkHistoryRecord(item.rec)) continue;
    const rec = item.rec;
    const clientSeq = typeof item.clientSeq === 'number' ? item.clientSeq : undefined;

    // Same clientSeq already in the log — skip the append and return the existing seq.
    if (clientSeq !== undefined && existingClientSeq.has(clientSeq)) {
      const seq = /** @type {number} */ (existingClientSeq.get(clientSeq));
      appended.push({ seq, rec });
      continue;
    }

    doc.headSeq += 1;
    const seq = doc.headSeq;
    const cleanRec = { ...rec };
    if (clientSeq !== undefined) {
      existingClientSeq.set(clientSeq, seq);
      // Keep clientSeq in the record so the client can match lastAckedSeq during replay.
      cleanRec.clientSeq = clientSeq;
    }
    doc.events.push({ seq, rec: cleanRec });
    appended.push({ seq, rec: cleanRec });
  }

  // Trim the oldest events; headSeq stays monotonic.
  if (doc.events.length > MAX_HISTORY_EVENTS) {
    doc.events = doc.events.slice(doc.events.length - MAX_HISTORY_EVENTS);
  }

  doc.updatedAt = new Date().toISOString();
  doc.usageSummary = summarizeChatHistoryUsage(doc.events);
  saveChatHistory(chatId, doc);
  if (appended.length > 0) {
    bumpChatHistoryRevision(chatId, doc.headSeq);
    void notifyChatHistoryUpdated(chatId, doc.headSeq);
  }
  return { ok: true, headSeq: doc.headSeq, appended };
}

/**
 * Append one deterministic, server-authored notice to a chat transcript.
 *
 * The workspace watcher has no LLM run, so it cannot write a normal message;
 * this is the "special persisted entry" path chosen over starting a lightweight
 * run per notification (which would be slow and burn model quota). The record is
 * a `meta` event with `variant: 'watcher'` and a JSON payload the client renders
 * as a live-feed line (icon + timestamp + description). It is delivered to open
 * chat views on the existing `sdkHistoryChanged` socket, so no new transport is
 * needed.
 *
 * @param {string} chatId
 * @param {string} text
 * @param {{
 *   action?: string,
 *   level?: 'info' | 'warn' | 'error' | 'success',
 *   workspaceFolder?: string,
 *   todoId?: string,
 *   cycleId?: string,
 *   chatId?: string,
 *   at?: string,
 *   variant?: string,
 *   code?: string,
 *   turns?: number,
 * }} [meta]
 * @returns {{ ok: true, headSeq: number, appended: Array<{ seq: number, rec: unknown }> } | { ok: false, error: string }}
 */
export function appendChatNotice(chatId, text, meta = {}) {
  if (!isValidChatId(chatId)) {
    return { ok: false, error: 'Invalid chatId' };
  }
  const body = String(text == null ? '' : text).trim();
  if (!body) return { ok: false, error: 'Empty notice' };
  const payload = JSON.stringify({
    text: body,
    ...(meta?.code ? { code: String(meta.code) } : {}),
    ...(Number.isFinite(Number(meta?.turns)) ? { turns: Number(meta.turns) } : {}),
    action: String(meta?.action || 'info').trim() || 'info',
    level: String(meta?.level || 'info').trim() || 'info',
    workspaceFolder: String(meta?.workspaceFolder || ''),
    todoId: String(meta?.todoId || ''),
    cycleId: String(meta?.cycleId || ''),
    chatId: String(meta?.chatId || ''),
    at: String(meta?.at || new Date().toISOString()),
  });
  const result = appendChatHistoryEvents(chatId, '', [
    { rec: { kind: 'meta', variant: String(meta?.variant || 'watcher'), payload } },
  ]);
  if (result?.ok && Array.isArray(result.appended) && result.appended.length > 0) {
    broadcastChatHistoryUpdate(chatId, result.appended);
  }
  return result;
}

/**
 * @param {string} chatId
 * @param {number} sinceSeq
 * @param {number} limit
 * @returns {{ ok: true, chatId: string, cursorSessionId: string, headSeq: number, events: Array<{ seq: number, rec: unknown }>, hasMore: boolean } | { ok: false, error: string }}
 */
export function getChatHistorySince(chatId, sinceSeq = 0, limit = HISTORY_PULL_DEFAULT_LIMIT) {
  const doc = loadChatHistory(chatId);
  if (!doc) {
    return { ok: true, chatId, cursorSessionId: '', headSeq: 0, events: [], hasMore: false };
  }
  const since = Math.max(0, Number(sinceSeq) || 0);
  const lim = Math.min(HISTORY_PULL_MAX_LIMIT, Math.max(1, Number(limit) || HISTORY_PULL_DEFAULT_LIMIT));
  const tail = doc.events.filter((e) => e.seq > since);
  const slice = tail.slice(0, lim);
  return {
    ok: true,
    chatId: doc.chatId,
    cursorSessionId: doc.cursorSessionId,
    headSeq: doc.headSeq,
    events: slice,
    hasMore: tail.length > slice.length,
  };
}

/**
 * HTTP query routing for GET /api/chats/:id/history.
 * `seq` is an exact event lookup (missing seq does not return a neighbor).
 * `tail` / `before` select the newest window. Otherwise `since` + `limit` reads forward.
 *
 * @param {string} chatId
 * @param {Record<string, unknown>} query
 */
export function readChatHistoryFromHttpQuery(chatId, query = {}) {
  const seqRaw = Number.parseInt(String(query?.seq || '0'), 10);
  if (Number.isInteger(seqRaw) && seqRaw > 0) {
    return getChatHistoryEvent(chatId, seqRaw);
  }
  const tailRaw = Number.parseInt(String(query?.tail || '0'), 10);
  const beforeRaw = Number.parseInt(String(query?.before || '0'), 10);
  const wantsPage = Number.isFinite(tailRaw) && tailRaw > 0;
  const wantsBefore = Number.isFinite(beforeRaw) && beforeRaw > 0;
  if (wantsPage || wantsBefore) {
    return getChatHistoryPage(chatId, {
      beforeSeq: wantsBefore ? beforeRaw : 0,
      limit: wantsPage ? tailRaw : HISTORY_TAIL_DEFAULT_LIMIT,
    });
  }
  const sinceRaw = Number.parseInt(String(query?.since || '0'), 10);
  const since = Number.isFinite(sinceRaw) ? Math.max(0, sinceRaw) : 0;
  const limitRaw = Number.parseInt(String(query?.limit || String(HISTORY_PULL_DEFAULT_LIMIT)), 10);
  const limit = Number.isFinite(limitRaw)
    ? Math.min(HISTORY_PULL_MAX_LIMIT, Math.max(1, limitRaw))
    : HISTORY_PULL_DEFAULT_LIMIT;
  return getChatHistorySince(chatId, since, limit);
}

/**
 * Explicit multi-chat delta pull. Empty `requests` is invalid at the route
 * (never inherit "omit ids = every chat").
 *
 * @param {Array<{ id?: unknown, since?: unknown, limit?: unknown }>} requests
 * @param {Set<string>|string[]} allowedIds
 * @returns {Record<string, ReturnType<typeof getChatHistorySince>>}
 */
export function readChatHistoryBatch(requests, allowedIds) {
  const allowed = allowedIds instanceof Set ? allowedIds : new Set(allowedIds || []);
  /** @type {Record<string, ReturnType<typeof getChatHistorySince>>} */
  const histories = {};
  if (!Array.isArray(requests) || allowed.size === 0) return histories;
  let count = 0;
  for (const row of requests) {
    const chatId = String(row?.id || '').trim();
    if (!chatId || !allowed.has(chatId) || histories[chatId]) continue;
    if (count >= HISTORY_BATCH_MAX_CHATS) break;
    const sinceRaw = Number(row?.since);
    const since = Number.isFinite(sinceRaw) ? Math.max(0, sinceRaw) : 0;
    const limitRaw = Number(row?.limit);
    const limit = Number.isFinite(limitRaw) ? limitRaw : HISTORY_PULL_DEFAULT_LIMIT;
    histories[chatId] = getChatHistorySince(chatId, since, limit);
    count += 1;
  }
  return histories;
}

/**
 * Exact seq lookup. A gap does not return the next stored event.
 *
 * @param {string} chatId
 * @param {number} seq
 * @returns {{ ok: true, chatId: string, headSeq: number, event: { seq: number, rec: unknown } | null, events: Array<{ seq: number, rec: unknown }> }}
 */
export function getChatHistoryEvent(chatId, seq) {
  const wanted = Number(seq);
  const empty = { ok: true, chatId, headSeq: 0, event: null, events: [] };
  if (!Number.isInteger(wanted) || wanted <= 0) return empty;
  const doc = loadChatHistory(chatId);
  if (!doc) return { ...empty, chatId };
  const event = doc.events.find((row) => row.seq === wanted) || null;
  return {
    ok: true,
    chatId: doc.chatId,
    headSeq: doc.headSeq,
    event,
    events: event ? [event] : [],
  };
}

/**
 * Backwards pagination: returns the newest `limit` events, optionally those older than `beforeSeq`.
 *
 * @param {string} chatId
 * @param {Record<string, any>} [options]
 * @returns {{ ok: true, chatId: string, cursorSessionId: string, headSeq: number, events: Array<{ seq: number, rec: unknown }>, oldestSeq: number, hasOlder: boolean }}
 */
export function getChatHistoryPage(chatId, options = {}) {
  const doc = loadChatHistory(chatId);
  if (!doc) {
    return { ok: true, chatId, cursorSessionId: '', headSeq: 0, events: [], oldestSeq: 0, hasOlder: false };
  }
  const beforeSeq = Math.max(0, Number(options.beforeSeq) || 0);
  const lim = Math.min(
    HISTORY_PULL_MAX_LIMIT,
    Math.max(1, Number(options.limit) || HISTORY_TAIL_DEFAULT_LIMIT),
  );
  const pool = beforeSeq > 0 ? doc.events.filter((e) => e.seq < beforeSeq) : doc.events;
  const bounded = extendHistorySliceToStreamBoundary(
    pool,
    pool.slice(-lim),
    HISTORY_PULL_MAX_LIMIT,
  );
  // A page must not start mid-run: without the run opening (its user turn and leading
  // Thinking block) the client rebuilds Activity trays differently than the live stream.
  const slice = extendHistorySliceToTurnStart(pool, bounded, HISTORY_PULL_MAX_LIMIT);
  const oldestSeq = doc.events.length > 0 ? doc.events[0].seq : 0;
  return {
    ok: true,
    chatId: doc.chatId,
    cursorSessionId: doc.cursorSessionId,
    headSeq: doc.headSeq,
    events: slice,
    oldestSeq,
    hasOlder: slice.length > 0 && slice[0].seq > oldestSeq,
  };
}

/**
 * @param {Array<{ seq: number, rec: unknown }>} events
 * @returns {Array<{ seq: number, rec: Record<string, unknown> }>}
 */
function cloneHistoryEvents(events) {
  return (Array.isArray(events) ? events : []).map((event) => {
    const cloned = JSON.parse(JSON.stringify(event.rec));
    if (cloned && typeof cloned === 'object') delete cloned.clientSeq;
    return {
      seq: event.seq,
      rec: cloned,
    };
  });
}

/**
 * Index of the first event (in seq order) created after `upToCreatedAt` — the cut point
 * for a partial fork. Records without a parseable createdAt count as "before the fork
 * point" (they are mostly old meta rows), so they stay included up to the cut index.
 * An unparsable cutoff disables the cut (full copy).
 *
 * @param {Array<{ seq: number, rec: unknown }>} events
 * @param {string} upToCreatedAt
 * @returns {number}
 */
function resolveCutIndexByCreatedAt(events, upToCreatedAt) {
  const cutoff = Date.parse(String(upToCreatedAt || ''));
  if (!Number.isFinite(cutoff)) return events.length;
  for (let index = 0; index < events.length; index += 1) {
    const rec = events[index]?.rec;
    const createdAt =
      rec && typeof rec === 'object' ? String(/** @type {any} */ (rec).createdAt || '') : '';
    const ts = Date.parse(createdAt);
    if (Number.isFinite(ts) && ts > cutoff) return index;
  }
  return events.length;
}

/**
 * Copies the full history into a persistent conversation fork.
 * @param {string} sourceChatId
 * @param {string} targetChatId
 * @param {string} targetCursorSessionId
 * @returns {{ ok: boolean, headSeq?: number, error?: string }}
 */
function copyChatHistoryUnlocked(sourceChatId, targetChatId, targetCursorSessionId) {
  if (!isValidChatId(sourceChatId) || !isValidChatId(targetChatId)) {
    return { ok: false, error: 'Invalid chatId' };
  }
  const source = loadChatHistory(sourceChatId);
  const events = source?.events ? cloneHistoryEvents(source.events) : [];
  const headSeq = source?.headSeq || 0;
  saveChatHistory(targetChatId, {
    v: STORE_VERSION,
    chatId: targetChatId,
    cursorSessionId: targetCursorSessionId || '',
    headSeq,
    updatedAt: new Date().toISOString(),
    events,
  }, false);
  return { ok: true, headSeq };
}

/**
 * Copies history into a fork up to and including the record created at `upToCreatedAt`.
 * Everything after that point stays only in the source chat. headSeq keeps the last
 * copied seq so later appends to the fork stay monotonic.
 *
 * @param {string} sourceChatId
 * @param {string} targetChatId
 * @param {string} targetCursorSessionId
 * @param {string} upToCreatedAt
 * @returns {{ ok: boolean, headSeq?: number, events?: Array<{ seq: number, rec: Record<string, unknown> }>, error?: string }}
 */
function copyChatHistoryUntilUnlocked(
  sourceChatId,
  targetChatId,
  targetCursorSessionId,
  upToCreatedAt
) {
  if (!isValidChatId(sourceChatId) || !isValidChatId(targetChatId)) {
    return { ok: false, error: 'Invalid chatId' };
  }
  const source = loadChatHistory(sourceChatId);
  const all = source?.events || [];
  const cutIndex = resolveCutIndexByCreatedAt(all, upToCreatedAt);
  const events = cloneHistoryEvents(all.slice(0, cutIndex));
  const headSeq = events.length > 0 ? events[events.length - 1].seq : 0;
  saveChatHistory(targetChatId, {
    v: STORE_VERSION,
    chatId: targetChatId,
    cursorSessionId: targetCursorSessionId || '',
    headSeq,
    updatedAt: new Date().toISOString(),
    events,
  }, false);
  return { ok: true, headSeq, events };
}

/**
 * @param {string} chatId
 * @returns {void}
 */
function deleteChatHistoryUnlocked(chatId) {
  if (!isValidChatId(chatId)) return;
  ensureDir();
  const fp = filePathFor(chatId);
  if (fs.existsSync(fp)) {
    try {
      fs.unlinkSync(fp);
    } catch {
      /* ignore */
    }
  }
  clearChatHistoryRevision(chatId);
}

/**
 * Returns headSeq metadata for all persisted chat history files (startup revision seed).
 *
 * @returns {Record<string, { headSeq: number, updatedAt: string }>}
 */
export function listChatHistoryHeadSeqs() {
  ensureDir();
  /** @type {Record<string, { headSeq: number, updatedAt: string }>} */
  const out = {};
  let names = [];
  try {
    names = fs.readdirSync(HISTORY_DIR);
  } catch {
    return out;
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const chatId = name.slice(0, -5);
    const doc = loadChatHistory(chatId);
    if (!doc) continue;
    out[chatId] = {
      headSeq: doc.headSeq,
      updatedAt: doc.updatedAt || '',
    };
  }
  return out;
}

/** The legacy backend uses one lock for native and ordinary history mutations across processes. */
let historyLockDepth = 0;
function withHistoryLock(work) {
  if (historyLockDepth) return work();
  ensureDir();
  const lease = acquireLease(resolveDataPath('storage-control'), 'chat-history-legacy-mutation');
  historyLockDepth += 1;
  try { return work(); }
  finally { historyLockDepth -= 1; lease.release(); }
}

/** Refuse corrupt documents instead of replacing durable native data with an empty projection. */
function readRawHistory(chatId) {
  try { return JSON.parse(fs.readFileSync(filePathFor(chatId), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
export const appendChatHistoryEvents = (...args) => withHistoryLock(() => appendChatHistoryEventsUnlocked.apply(null, args));
export const copyChatHistory = (...args) => withHistoryLock(() => copyChatHistoryUnlocked.apply(null, args));
export const copyChatHistoryUntil = (...args) => withHistoryLock(() => copyChatHistoryUntilUnlocked.apply(null, args));
export const deleteChatHistory = (...args) => withHistoryLock(() => deleteChatHistoryUnlocked.apply(null, args));

export function readNativeSubagents(chatId, options) {
  if (!isValidChatId(chatId)) throw nativeSubagentError('parent_not_found', 'Invalid parent');
  return readNativeDocument(readRawHistory(chatId)?.nativeSubagents || emptyNativeDocument(chatId), options);
}
export function mutateNativeSubagents(chatId, mutation) {
  if (!isValidChatId(chatId)) throw nativeSubagentError('parent_not_found', 'Invalid parent');
  return withHistoryLock(() => {
    const stored = readRawHistory(chatId);
    if (mutation.purge) {
      if (!stored?.nativeSubagents) return { ok: true, removed: false };
      delete stored.nativeSubagents;
      writeJsonAtomic(filePathFor(chatId), stored);
      historyCache.delete(filePathFor(chatId));
      return { ok: true, removed: true };
    }
    const doc = stored || { v: 1, chatId, cursorSessionId: '', headSeq: 0, updatedAt: '', events: [] };
    const native = doc.nativeSubagents || emptyNativeDocument(chatId);
    const result = applyNativeEvent(native, mutation.event, mutation.workspaceKey, mutation.stamp, mutation.bootId);
    if (Object.keys(native.agents).length > 256) throw nativeSubagentError('native_agent_limit', 'Too many native agents');
    if (result.changed) {
      doc.nativeSubagents = native;
      if (Buffer.byteLength(JSON.stringify(native)) > 64 * 1024 * 1024) throw nativeSubagentError('native_projection_too_large', 'Native projection exceeds its limit');
      writeJsonAtomic(filePathFor(chatId), doc);
      historyCache.delete(filePathFor(chatId));
    }
    return result;
  });
}

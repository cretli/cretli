/**
 * Chat outbox — constants and pure decisions (no DOM, no IndexedDB).
 *
 * Client states:
 * - `pending`      queued; safe to send under its operationId
 * - `sending`      leased by one tab; an expired lease means the outcome is unknown
 * - `unknown`      ambiguous result; the server is asked before anything is resent
 * - `accepted`     the server took it; kept until the history can replace the local copy
 * - `rejected`     confirmed refusal; only a new operationId may carry the content again
 * - `needs_review` the executor may or may not have it; never resent
 * - `blocked`      stopped, waiting for the user
 */

export const CHAT_OUTBOX_DB_NAME = 'cretli-chat-outbox';
export const CHAT_OUTBOX_DB_VERSION = 1;
export const CHAT_OUTBOX_STORE_OPERATIONS = 'operations';
export const CHAT_OUTBOX_STORE_CONVERSATIONS = 'conversations';
export const CHAT_OUTBOX_STORE_ATTACHMENTS = 'attachments';
export const CHAT_OUTBOX_STORE_META = 'meta';
export const CHAT_OUTBOX_INDEX_ORDER = 'byOrder';
export const CHAT_OUTBOX_INDEX_DUE = 'byDue';
export const CHAT_OUTBOX_INDEX_CHAT = 'byChatId';
export const CHAT_OUTBOX_CHANNEL = 'cretli-chat-outbox';
/** Set once a tab stored an operation, so a disabled feature still drains what it holds. */
export const CHAT_OUTBOX_USED_KEY = 'cretli-chat-outbox-used';
/** Same per-file limit as `POST /api/upload-file`. */
export const CHAT_OUTBOX_MAX_FILE_BYTES = 16 * 1024 * 1024;
export const CHAT_OUTBOX_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
export const CHAT_OUTBOX_MAX_FILES = 10;
export const CHAT_OUTBOX_UPLOAD_TIMEOUT_MS = 120_000;
const BLOB_MARKER_RE = /cretli-blob:([0-9a-f-]{36})/g;
/** Payload fields that may carry a placeholder for a file stored in the outbox. */
const TEXT_FIELDS = ['prompt', 'displayText', 'initialMessage', 'initialDisplayText'];

/** The marker standing for a stored file until its upload gave a server path. */
export const outboxBlobMarker = (attachmentId) => `[File: cretli-blob:${attachmentId}]`;

/** @param {string} text */
export const stripOutboxBlobMarkers = (text) => String(text || '')
  .replace(/\n?\[File: cretli-blob:[0-9a-f-]{36}\]/g, '')
  .trim();

/** @param {Record<string, any>} payload @returns {Set<string>} attachment IDs the payload refers to */
export function outboxBlobIds(payload) {
  const ids = new Set();
  for (const field of TEXT_FIELDS) {
    for (const match of String(payload?.[field] || '').matchAll(BLOB_MARKER_RE)) ids.add(match[1]);
  }
  return ids;
}

/**
 * Replaces placeholders with the uploaded paths. Deterministic, so every retry of
 * an operation carries the same body.
 *
 * @param {Record<string, any>} payload
 * @param {Map<string, string>} paths attachment ID to server path
 */
export function resolveOutboxBlobs(payload, paths) {
  const result = { ...payload };
  for (const field of TEXT_FIELDS) {
    if (typeof result[field] !== 'string') continue;
    result[field] = result[field].replace(BLOB_MARKER_RE, (marker, id) => paths.get(id) ?? marker);
  }
  return result;
}

/** Set before a boundary wipe and removed after it, so a failed wipe is retried before any read. */
export const CHAT_OUTBOX_PURGE_FLAG = 'cretli-chat-outbox-purge';

export const CHAT_OUTBOX_REQUEST_TIMEOUT_MS = 20_000;
/** Must cover a status check plus a send. */
export const CHAT_OUTBOX_LEASE_MS = 45_000;
/** After this age a resend needs a user decision (the server deduplicates for longer). */
export const CHAT_OUTBOX_AUTO_RETRY_MS = 24 * 60 * 60 * 1000;
const BACKOFF_BASE_MS = 1000;
const BACKOFF_MAX_MS = 60_000;

/**
 * Exponential delay from 1 to 60 seconds with jitter, never shorter than `Retry-After`.
 *
 * @param {number} attempts attempts made so far (>= 1)
 * @param {number} [retryAfterMs]
 * @param {() => number} [random]
 */
export function computeOutboxRetryDelay(attempts, retryAfterMs = 0, random = Math.random) {
  const step = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, Math.min(attempts - 1, 10)));
  const jittered = Math.max(BACKOFF_BASE_MS, Math.round(step * (0.5 + random() * 0.5)));
  return Math.max(jittered, retryAfterMs > 0 ? retryAfterMs : 0);
}

const SERVER_STATE_TO_CLIENT = {
  accepted: 'accepted',
  needs_review: 'needs_review',
  rejected: 'rejected',
  pending: 'pending',
  chat_created: 'pending',
  starting: 'unknown',
};

/**
 * Turns the response of a create/send request into the next client state.
 *
 * @param {{ status: number, body: any, retryAfterMs?: number }} response
 * @returns {{ state: string, errorCode: string, chatId: string, runId: string, retryAfterMs: number }}
 */
export function classifyOutboxResponse(response) {
  const status = Number(response?.status) || 0;
  const body = response?.body && typeof response.body === 'object' ? response.body : {};
  const operation = body.operation && typeof body.operation === 'object' ? body.operation : null;
  const result = {
    state: 'unknown',
    errorCode: String(body.code || ''),
    chatId: '',
    runId: '',
    retryAfterMs: Number(response?.retryAfterMs) || 0,
  };
  if (operation) {
    const state = SERVER_STATE_TO_CLIENT[operation.state] || 'unknown';
    // A reserved ID does not prove that the chat was written.
    const chatExists = Boolean(body.chat) || ['accepted', 'needs_review', 'chat_created'].includes(operation.state);
    return {
      ...result,
      state,
      errorCode: state === 'accepted' ? '' : String(operation.errorCode || result.errorCode),
      chatId: chatExists ? String(body.chat?.id || operation.chatId || '') : '',
      runId: String(operation.runId || ''),
    };
  }
  // Without an operation record a success proves nothing and a resend could duplicate work.
  if (status >= 200 && status < 300) return { ...result, state: 'blocked', errorCode: 'operation_unsupported' };
  if (status === 400 || status === 410) return { ...result, state: 'rejected', errorCode: result.errorCode || 'invalid_request' };
  if (status === 408 || status === 429 || status === 503) return { ...result, state: 'pending' };
  if (status >= 400 && status < 500) return { ...result, state: 'blocked', errorCode: result.errorCode || `http_${status}` };
  return { ...result, errorCode: result.errorCode || `http_${status}` };
}

/**
 * The oldest unconfirmed operation of every conversation; only it may be sent.
 *
 * @param {Array<Record<string, any>>} records
 * @returns {Array<Record<string, any>>}
 */
export function selectOutboxHeads(records) {
  const heads = new Map();
  for (const record of records) {
    if (record.state === 'accepted') continue;
    const head = heads.get(record.conversationKey);
    if (!head || record.seq < head.seq) heads.set(record.conversationKey, record);
  }
  return [...heads.values()];
}

/**
 * When a head becomes actionable, or `null` when it waits for the user.
 *
 * @param {Record<string, any>} record
 * @returns {number | null}
 */
export function outboxDueAt(record) {
  if (record.state === 'pending' || record.state === 'unknown') return Number(record.nextAttemptAt) || 0;
  if (record.state === 'sending') return Number(record.leaseUntil) || 0;
  return null;
}

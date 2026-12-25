/**
 * Idempotent client operations (chat creation, message send) for the browser outbox.
 *
 * States:
 * - `pending`      reserved; nothing is confirmed. A retry with the same ID runs it.
 * - `chat_created` the chat exists, its first message is not accepted. A retry only sends.
 * - `starting`     written before the prompt is handed to the executor.
 * - `accepted`     final: the chat exists and/or the executor took the message.
 * - `needs_review` final for automation: the executor may or may not have received the
 *                  prompt, so it is never sent again under this ID.
 * - `rejected`     final: permanently refused without reaching the executor. The
 *                  client fixes the cause and uses a new ID.
 */

import { createHash } from 'node:crypto';
import { getInstallationOwnerIdentity, getSessionIdFromRequest, isBrowserOwnerSessionActive } from '../auth.js';
import { listChatRunAdapterTransports, lookupChatRunRequestAsync, startChatRun } from '../chat-run-service.js';
import { getChatByIdAsync } from '../persist/chats-persist.js';
import {
  pruneChatOperations,
  readChatOperation,
  readInstallationId,
  reserveChatOperation,
  updateChatOperation,
} from './chat-operations-store.js';

const DAY_MS = 24 * 60 * 60 * 1000;
export const CHAT_OPERATIONS_VERSION = 1;
/** Intents older than this are refused. Must stay below the retention window. */
export const MAX_INTENT_AGE_MS = 7 * DAY_MS;
export const OPERATION_RETENTION_MS = 8 * DAY_MS;
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const OPERATION_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
const RETRY_AFTER_SECONDS = 5;

/** Start errors that prove the executor never received the prompt. */
const NOT_STARTED_CODES = new Set([
  'recipient_busy',
  'adapter_unavailable',
  'update_in_progress',
  'server_shutting_down',
  'chat_archived',
  'chat_not_found',
  'launch_blocked',
]);
const UNAVAILABLE_CODES = new Set(['adapter_unavailable', 'update_in_progress', 'server_shutting_down', 'launch_blocked']);
/** Refusals that the same request can never get past. */
const PERMANENT_CODES = new Set(['chat_archived', 'chat_not_found', 'harness_plugin_disabled', 'prompt_required']);
/** `profile_*` codes that clear by themselves. */
const TRANSIENT_PROFILE_CODES = new Set([
  'profile_registry_unavailable',
  'profile_internal_error',
  'profile_scan_active',
  'profile_daily_budget',
]);
const SETTLED_STATES = new Set(['accepted', 'needs_review', 'rejected']);

/** @param {string} code */
export function isPermanentRefusal(code) {
  if (PERMANENT_CODES.has(code)) return true;
  return /^(profile_|integration_profiles_)/.test(code) && !TRANSIENT_PROFILE_CODES.has(code);
}

/** Operations executing in this process, keyed by principal and operation ID. */
const inFlight = new Map();
let lastPruneAt = 0;

export function getChatOperationCapability() {
  return {
    version: CHAT_OPERATIONS_VERSION,
    retentionMs: OPERATION_RETENTION_MS,
    maxIntentAgeMs: MAX_INTENT_AGE_MS,
  };
}

export class ChatOperationError extends Error {
  /**
   * @param {number} status
   * @param {string} code
   * @param {string} message
   */
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** @param {unknown} value */
function sha256(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

/** @param {unknown} value */
function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item ?? null)).join(',')}]`;
  if (value && typeof value === 'object') {
    const source = /** @type {Record<string, unknown>} */ (value);
    const keys = Object.keys(source).filter((key) => source[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(source[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * Only a signed-in human owner may create or read operations. `scopeId` and
 * `installationId` are opaque identifiers: they grant no access.
 *
 * @param {Record<string, any>} req
 */
export function resolveOperationContext(req) {
  const sessionId = getSessionIdFromRequest(/** @type {any} */ (req));
  if (req.widgetAccess || req.mcpIntegration || !isBrowserOwnerSessionActive(sessionId)) {
    throw new ChatOperationError(403, 'operation_forbidden', 'Chat operations require a signed-in owner session.');
  }
  const principal = getInstallationOwnerIdentity() || 'owner';
  const installationId = sha256(`installation:${readInstallationId()}`).slice(0, 32);
  const scopeId = sha256(`scope:${installationId}:${principal}:${sessionId}`).slice(0, 32);
  return { principal, installationId, scopeId };
}

export function describeOperationScope(req) {
  const { installationId, scopeId } = resolveOperationContext(req);
  return {
    installationId,
    scopeId,
    ...getChatOperationCapability(),
    messageTransports: listChatRunAdapterTransports(),
  };
}

/** @param {Record<string, any>} record */
export function toPublicOperation(record) {
  return {
    operationId: record.operationId,
    kind: record.kind,
    state: record.state,
    chatId: record.chatId,
    runId: record.runId || '',
    errorCode: record.errorCode || '',
    retryable: record.state === 'pending' || record.state === 'chat_created',
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

/** @param {Record<string, any>} body */
function parseIntentTime(body) {
  const raw = body?.intentCreatedAt;
  const time = typeof raw === 'number' ? raw : Date.parse(String(raw ?? ''));
  if (!Number.isFinite(time) || time <= 0) {
    throw new ChatOperationError(400, 'intent_created_at_required', 'intentCreatedAt is required with operationId.');
  }
  return time;
}

/** Refuses to execute side effects for an intent outside the deduplication window. */
function assertIntentFresh(body) {
  const time = parseIntentTime(body);
  const now = Date.now();
  if (now - time > MAX_INTENT_AGE_MS) {
    throw new ChatOperationError(410, 'intent_expired', 'This intent is too old to be executed safely.');
  }
  if (time - now > MAX_CLOCK_SKEW_MS) {
    throw new ChatOperationError(400, 'intent_in_future', 'intentCreatedAt is in the future.');
  }
}

/** @param {Record<string, any>} record */
function requestIdFor(record) {
  return `chatop:${String(record.principal).slice(0, 16)}:${record.operationId}`;
}

/** @param {Record<string, any>} record */
function idleState(record) {
  return record.kind === 'create_chat' ? 'chat_created' : 'pending';
}

/**
 * Settles a record left behind by a crash or a lost response. Never executes anything.
 *
 * @param {Record<string, any>} record
 */
async function reconcileOperation(record) {
  const { principal, operationId } = record;
  if (record.state === 'starting' || record.state === 'needs_review') {
    let found = null;
    try {
      found = await lookupChatRunRequestAsync({ chatId: record.chatId, requestId: requestIdFor(record) });
    } catch { /* no durable proof available */ }
    if (found?.accepted === true) {
      return updateChatOperation(principal, operationId, { state: 'accepted', runId: found.runId || '', errorCode: '' });
    }
    if (record.state === 'needs_review') return record;
    return updateChatOperation(principal, operationId, { state: 'needs_review', errorCode: 'acceptance_unconfirmed' });
  }
  if (record.kind === 'create_chat' && record.state === 'pending' && await getChatByIdAsync(record.chatId)) {
    return updateChatOperation(principal, operationId, {
      state: record.hasMessage ? 'chat_created' : 'accepted',
      errorCode: '',
    });
  }
  return record;
}

/**
 * Sends the operation's message once. Returns the updated record.
 *
 * @param {Record<string, any>} record
 * @param {{ prompt: string, displayText?: string, mode: string, selectedSkillIds?: string[] }} message
 */
export async function sendOperationMessage(record, message) {
  const { principal, operationId } = record;
  let handedOver = false;
  try {
    const started = await startChatRun({
      chatId: record.chatId,
      prompt: message.prompt,
      displayText: message.displayText || message.prompt,
      mode: message.mode,
      selectedSkillIds: message.selectedSkillIds,
      requestId: requestIdFor(record),
      onExecutorStart: () => {
        updateChatOperation(principal, operationId, { state: 'starting', errorCode: '' });
        handedOver = true;
      },
    });
    return updateChatOperation(principal, operationId, { state: 'accepted', runId: started.runId || '', errorCode: '' });
  } catch (err) {
    const code = String(err?.code || 'start_failed');
    if (code === 'request_already_accepted') {
      return updateChatOperation(principal, operationId, { state: 'accepted', errorCode: '' });
    }
    const unproven = code === 'acceptance_unconfirmed' || (handedOver && !NOT_STARTED_CODES.has(code));
    let state = isPermanentRefusal(code) ? 'rejected' : idleState(record);
    if (unproven) state = 'needs_review';
    return updateChatOperation(principal, operationId, { state, errorCode: code });
  }
}

/** HTTP status for a message that was refused before reaching the executor. */
export function refusalStatus(code) {
  if (code === 'chat_not_found') return 404;
  return UNAVAILABLE_CODES.has(code) ? 503 : 409;
}

export { RETRY_AFTER_SECONDS };

function pruneOccasionally() {
  const now = Date.now();
  if (now - lastPruneAt < PRUNE_INTERVAL_MS) return;
  lastPruneAt = now;
  try {
    pruneChatOperations(now - OPERATION_RETENTION_MS);
  } catch (error) {
    console.warn('[chat-operations] prune failed:', error?.message || error);
  }
}

/**
 * Runs one operation at most once at a time and replays settled results.
 * `execute` is called only when side effects are still outstanding; it receives
 * the durable record and must return the response `{ status, body }`.
 *
 * @param {{
 *   req: Record<string, any>,
 *   kind: 'create_chat' | 'send_message',
 *   chatId: string,
 *   target?: string,
 *   hasMessage: boolean,
 *   execute: (record: Record<string, any>) => Promise<{ status: number, body: Record<string, any> }>,
 *   replay: (record: Record<string, any>) => Promise<{ status: number, body: Record<string, any> }>,
 * }} input
 */
export async function runChatOperation(input) {
  const body = input.req.body || {};
  const context = resolveOperationContext(input.req);
  const operationId = typeof body.operationId === 'string' ? body.operationId : '';
  if (!OPERATION_ID_RE.test(operationId)) {
    throw new ChatOperationError(400, 'invalid_operation_id', 'operationId must be 8-128 characters [A-Za-z0-9_-].');
  }
  if (body.operationScopeId && body.operationScopeId !== context.scopeId) {
    throw new ChatOperationError(409, 'operation_scope_mismatch', 'The session scope changed; do not resend automatically.');
  }
  const { operationId: _id, operationScopeId: _scope, ...content } = body;
  const digest = sha256(stableJson({ kind: input.kind, target: input.target || '', content }));
  const { principal } = context;
  const key = `${principal}:${operationId}`;
  const assertSameContent = (record) => {
    if (record && record.digest !== digest) {
      throw new ChatOperationError(409, 'operation_conflict', 'This operationId was already used with different content.');
    }
  };
  pruneOccasionally();
  let record = readChatOperation(principal, operationId);
  assertSameContent(record);
  while (inFlight.has(key)) {
    await inFlight.get(key);
    record = readChatOperation(principal, operationId);
    assertSameContent(record);
  }
  if (!record) {
    assertIntentFresh(body);
    record = reserveChatOperation({
      principal,
      operationId,
      kind: input.kind,
      digest,
      state: 'pending',
      chatId: input.chatId,
      hasMessage: input.hasMessage,
      now: Date.now(),
    });
    assertSameContent(record);
  }
  const startedAt = Date.now();
  const work = (async () => {
    let current = await reconcileOperation(record);
    if (SETTLED_STATES.has(current.state)) return input.replay(current);
    assertIntentFresh(body);
    return input.execute(current);
  })();
  const settled = work.then(() => {}, () => {});
  inFlight.set(key, settled);
  try {
    return await work;
  } finally {
    inFlight.delete(key);
    // Timing and codes only, never content.
    const done = readChatOperation(principal, operationId);
    console.log(`[chat-operations] kind=${input.kind} state=${done?.state} code=${done?.errorCode || '-'} ms=${Date.now() - startedAt}`);
  }
}

/**
 * Owner-only status read; reconciles stale states first.
 *
 * @param {Record<string, any>} req
 * @param {string} operationId
 */
export async function readOperationStatus(req, operationId) {
  const { principal } = resolveOperationContext(req);
  let record = OPERATION_ID_RE.test(operationId) ? readChatOperation(principal, operationId) : null;
  if (!record || record.createdAt < Date.now() - OPERATION_RETENTION_MS) {
    throw new ChatOperationError(404, 'operation_not_found', 'Operation not found.');
  }
  const key = `${principal}:${operationId}`;
  if (!inFlight.has(key)) {
    // Hold the key so a concurrent POST cannot be overwritten by this reconciliation.
    const work = reconcileOperation(record);
    inFlight.set(key, work.then(() => {}, () => {}));
    try {
      record = await work;
    } finally {
      inFlight.delete(key);
    }
  }
  return toPublicOperation(record);
}

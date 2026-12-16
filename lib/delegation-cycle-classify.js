/**
 * Terminal outcome classification for cycle metrics (infra vs quality vs cancel).
 */

/** @typedef {import('./shared-types/index.js').DelegationRecord} DelegationRecord */

export { delegationPersistedRole } from './model-pick-history.js';
import { delegationPersistedRole } from './model-pick-history.js';
import { isUsageLimitMessage } from './harness-usage-limits.js';
import { isIncompleteDelegationReport, isUsableDelegationVerdict, resolveDelegationRecordVerdict } from './delegation-verdict.js';
import { readRowWorkRole } from './delegation-work-role.js';

/**
 * Text of a storage request that expired while still queued (never dispatched,
 * so never committed). Shared by the cycle metrics below, the MCP retry of
 * `delegation_start` / `delegation_ack` and the Watcher cycle close.
 */
export const STORAGE_QUEUE_EXPIRY_PATTERN = /Storage request expired in queue/i;

/**
 * @param {unknown} text
 * @returns {boolean}
 */
export function isStorageQueueExpiryText(text) {
  return STORAGE_QUEUE_EXPIRY_PATTERN.test(String(text ?? ''));
}

/**
 * True only for a storage refusal that is safe to repeat: code `busy`,
 * `details.commitState === 'not_committed'` and `retryable === true`
 * (`lib/storage/receipts.md`). The request never reached the worker, so a
 * retry cannot apply anything twice. A `commitState: 'unknown'` error (an
 * `unknown_commit` that `resolveUnknown` must decide) is never matched. The
 * `cause` chain is followed a few levels because callers may wrap the error.
 *
 * @param {unknown} error
 * @returns {boolean}
 */
export function isRetryableStorageQueueRefusal(error) {
  let current = /** @type {any} */ (error);
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth += 1) {
    if (current.code === 'busy'
      && current.retryable === true
      && current.details && typeof current.details === 'object'
      && current.details.commitState === 'not_committed') {
      return true;
    }
    current = current.cause;
  }
  return false;
}

/** Attempts (first try included) for a storage queue refusal of a delegation write. */
export const STORAGE_QUEUE_RETRY_ATTEMPTS = 3;
/** Base wait before the 2nd and 3rd attempt; each gets up to +50% jitter. */
export const STORAGE_QUEUE_RETRY_DELAYS_MS = Object.freeze([250, 1000]);

/**
 * Run `run` and repeat it, with backoff, only while it fails with a storage
 * refusal that is safe to repeat ({@link isRetryableStorageQueueRefusal}). Any
 * other error, `commitState: 'unknown'` included, is rethrown at once; after
 * the last attempt the last refusal is rethrown unchanged.
 *
 * @template T
 * @param {(attempt: number) => Promise<T>} run
 * @param {{
 *   attempts?: number,
 *   delaysMs?: readonly number[],
 *   sleep?: (ms: number) => Promise<void>,
 *   random?: () => number,
 *   onRetry?: (attempt: number, error: unknown) => void,
 * }} [options]
 * @returns {Promise<T>}
 */
export async function retryStorageQueueRefusal(run, options = {}) {
  const attempts = Math.max(1, Math.floor(Number(options.attempts) || STORAGE_QUEUE_RETRY_ATTEMPTS));
  const delays = Array.isArray(options.delaysMs) ? options.delaysMs : STORAGE_QUEUE_RETRY_DELAYS_MS;
  const sleep = typeof options.sleep === 'function'
    ? options.sleep
    : (/** @type {number} */ ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  const random = typeof options.random === 'function' ? options.random : Math.random;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run(attempt);
    } catch (error) {
      if (attempt >= attempts || !isRetryableStorageQueueRefusal(error)) throw error;
      options.onRetry?.(attempt, error);
      const base = Number(delays[Math.min(attempt - 1, delays.length - 1)]) || 0;
      await sleep(Math.round(base * (1 + 0.5 * random())));
    }
  }
}

/** Most failed tool calls remembered per orchestrator chat. */
const TOOL_FAILURES_PER_CHAT = 32;
/** Most orchestrator chats remembered (oldest evicted first). */
const TOOL_FAILURE_CHATS = 512;
/** @type {Map<string, Array<{ tool: string, storageExpiry: boolean, at: number, message: string }>>} */
const toolFailuresByChat = new Map();

/**
 * Remember that a `delegation_start` / `delegation_ack` call of `chatId`
 * failed. Process-local on purpose: under storage pressure a durable write of
 * this evidence would hit the same queue, and a restart closes the cycle as
 * `interrupted_restart` anyway. The Watcher reads it when it closes the cycle.
 *
 * @param {{ chatId?: unknown, tool?: unknown, error?: unknown, at?: number }} input
 */
export function recordDelegationToolFailure(input) {
  const chatId = String(input?.chatId ?? '').trim();
  if (!chatId) return;
  const error = /** @type {any} */ (input.error);
  const message = String(error?.message ?? error ?? '').slice(0, 300);
  const storageExpiry = error?.infraCause === 'storage_queue_expired'
    || isRetryableStorageQueueRefusal(error)
    || isStorageQueueExpiryText(message);
  const list = toolFailuresByChat.get(chatId) || [];
  toolFailuresByChat.delete(chatId);
  list.push({
    tool: String(input.tool ?? ''),
    storageExpiry,
    at: Number.isFinite(input.at) ? Number(input.at) : Date.now(),
    message,
  });
  toolFailuresByChat.set(chatId, list.slice(-TOOL_FAILURES_PER_CHAT));
  while (toolFailuresByChat.size > TOOL_FAILURE_CHATS) {
    const oldest = toolFailuresByChat.keys().next().value;
    if (oldest === undefined) break;
    toolFailuresByChat.delete(oldest);
  }
}

/**
 * @param {unknown} chatId
 * @returns {Array<{ tool: string, storageExpiry: boolean, at: number, message: string }>}
 */
export function listDelegationToolFailures(chatId) {
  return [...(toolFailuresByChat.get(String(chatId ?? '').trim()) || [])];
}

/**
 * Forget the failed calls of `chatId`. Called after a `delegation_start` /
 * `delegation_ack` of that chat succeeds: the orchestrator recovered and went
 * on working, so an earlier failure (storage expiry or ordinary refusal) is no
 * longer evidence about why the cycle later failed. Without this, one recovered
 * expiry followed by a genuine `failure` with no failed child would close the
 * cycle as a storage-expiry `blocked`.
 *
 * @param {unknown} chatId
 */
export function clearDelegationToolFailures(chatId) {
  const key = String(chatId ?? '').trim();
  if (key) toolFailuresByChat.delete(key);
}

/** Test hook: forget every remembered tool failure. */
export function resetDelegationToolFailures() {
  toolFailuresByChat.clear();
}

/**
 * Whether a failed/interrupted delegation record failed because a storage
 * request expired in the queue (structured `error` / `errors[]` only).
 *
 * @param {Record<string, any>} row
 * @returns {boolean}
 */
export function isStorageQueueExpiryDelegation(row) {
  return isStorageQueueExpiryText(delegationErrorText(row));
}

const INFRA_ERROR_PATTERNS = Object.freeze([
  /adapter_incomplete/i,
  /adapter_no_verdict/i,
  /timed?\s*out|timeout/i,
  /server restarted|run was lost|grace period|inactive context/i,
  /aborted/i,
  /exited with code/i,
  /no payment method|insufficient balance|subscription plan does not/i,
  /subscription (?:is )?required/i,
  /ai model not found|invalid parameters for registry model/i,
  // Provider-side 5xx (observed: `Status 503` + `unreachable_backend`); never 4xx.
  /\bStatus\s*5\d\d\b|unreachable_backend/i,
  // The attempt expired while queued for a storage/worker slot and never ran.
  STORAGE_QUEUE_EXPIRY_PATTERN,
]);

/**
 * Only `error` / `errors` are read, so any row-shaped object is accepted.
 *
 * @param {{ error?: unknown, errors?: DelegationRecord['errors'], [key: string]: unknown }} row
 * @returns {string}
 */
function delegationErrorText(row) {
  /** @type {string[]} */
  const parts = [];
  const direct = String(row?.error || '').trim();
  if (direct) parts.push(direct);
  for (const entry of Array.isArray(row?.errors) ? row.errors : []) {
    if (!entry) continue;
    if (typeof entry === 'string') {
      parts.push(entry);
      continue;
    }
    if (typeof entry !== 'object') continue;
    const code = String(entry.code || '').trim();
    if (code === 'adapter_after_terminal') continue;
    const message = String(entry.message || '').trim();
    if (code) parts.push(code);
    if (message) parts.push(message);
  }
  return parts.join('\n');
}

/**
 * A `cancelled` terminal status is a deliberate cancel (user/parent request
 * through the cancel API). It is a cancel, not an infrastructure failure, so it
 * must never be counted as infra and the generic "aborted" error pattern must
 * not reclassify it either.
 *
 * @param {Record<string, any>} row
 * @returns {boolean}
 */
export function isUserCancelledDelegation(row) {
  return String(row?.status || '').trim().toLowerCase() === 'cancelled';
}

/**
 * Structured-only infrastructure classification: terminal status, `taskOutcome`,
 * the `error` string and the structured `errors[]` — never the report body
 * (`docs/todo-review-contract.md` §5.3). The review snapshot uses this so a
 * persisted `reportVerdict` survives retention truncating the report body,
 * instead of being reclassified as infra because the body lost its VERDICT line.
 *
 * @param {Record<string, any>} row
 * @returns {boolean}
 */
export function isStructuredInfraDelegationOutcome(row) {
  if (isUserCancelledDelegation(row)) return false;
  const error = delegationErrorText(row);
  if (isUsageLimitMessage(error)) return true;
  return INFRA_ERROR_PATTERNS.some((pattern) => pattern.test(error));
}

/**
 * @param {Record<string, any>} row
 * @param {'plan' | 'implement' | 'review' | ''} role
 * @returns {boolean}
 */
export function isInfraDelegationOutcomeForCycle(row, role) {
  if (isStructuredInfraDelegationOutcome(row)) return true;
  const report = String(row?.report || '');
  const status = String(row?.status || '').trim().toLowerCase();
  const verdict = resolveDelegationRecordVerdict(row);
  const meaningful = report.trim().length > 0
    && (isUsableDelegationVerdict(verdict) || !isIncompleteDelegationReport(report));
  if (['failed', 'interrupted'].includes(status) && !meaningful) return true;
  if (role === 'review') {
    if (!meaningful) return true;
    if (verdict === 'unspecified' || verdict === 'conflict') return true;
  }
  return false;
}

/**
 * Explicit role for cycle grouping. Prefers the role persisted on the record
 * (`pickRole`, written from the *requested* assignment before normalization) so
 * a real `fix` job stays a `fix` instead of being flattened into the legacy
 * shared implement/fix bucket. Legacy rows without that field fall back to the
 * assignment-derived role and are reported as `implement`, never guessed as fix.
 *
 * @param {Record<string, any>} row
 * @returns {'plan' | 'implement' | 'review' | 'fix' | ''}
 */
export function delegationCycleRole(row) {
  const workRole = readRowWorkRole(row);
  if (workRole === 'plan' || workRole === 'implement' || workRole === 'fix') return workRole;
  if (workRole.startsWith('review_')) return 'review';
  const explicit = String(row?.pickRole || '').trim().toLowerCase();
  if (explicit === 'fix' || explicit === 'implement' || explicit === 'review' || explicit === 'plan') {
    return explicit;
  }
  return delegationPersistedRole(row);
}

/**
 * @param {Record<string, any>} row
 * @returns {boolean}
 */
export function resolveDelegationTechnicalSuccess(row) {
  const role = delegationPersistedRole(row);
  if (String(row?.status || '').trim().toLowerCase() !== 'completed') return false;
  return !isInfraDelegationOutcomeForCycle(row, role);
}

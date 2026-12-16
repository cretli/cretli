/**
 * Compact list/detail paging for delegations. History bodies stay on extra pages.
 */

import { countDelegationAttempts, listDelegationAttempts } from './delegation-attempt.js';
import { isActiveDelegationStatus, isDelegationSlotOccupied } from './delegation-status.js';
import { resolveDelegationRecordVerdict } from './delegation-verdict.js';
import { resolveRecordTreeFields } from './delegation-tree.js';
import { describeHarnessLockoutRow, getHarnessUsageLimit } from './harness-usage-limits.js';
import { readRowWorkRole } from './delegation-work-role.js';

/** @typedef {import('./shared-types/index.js').DelegationRecord} DelegationRecord */

const DEFAULT_LIMIT = 40;
const MAX_LIMIT = 80;
const REPORT_PAGE_CHARS = 4000;

/**
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function readLimit(value, fallback = DEFAULT_LIMIT) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(MAX_LIMIT, Math.floor(parsed));
}

/**
 * @param {Record<string, any>} row
 * @returns {string}
 */
export function encodeDelegationCursor(row) {
  return Buffer.from(JSON.stringify({
    t: String(row?.createdAt || row?.at || ''),
    id: String(row?.id || ''),
  }), 'utf8').toString('base64url');
}

/**
 * @param {unknown} cursor
 * @returns {{ t: string, id: string } | null}
 */
export function decodeDelegationCursor(cursor) {
  const raw = String(cursor || '').trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    return { t: String(parsed.t || ''), id: String(parsed.id || '') };
  } catch {
    return null;
  }
}

/**
 * @param {Record<string, any>} row
 * @returns {boolean}
 */
function hasPendingOutbox(row) {
  const items = Array.isArray(row?.outbox) ? row.outbox : [];
  return items.some((item) => !String(item?.deliveredAt || '').trim());
}

/**
 * @param {Record<string, any>[]} messages
 * @returns {Map<string, Record<string, any>[]>}
 */
export function groupMailboxByDelegation(messages) {
  const map = new Map();
  for (const row of Array.isArray(messages) ? messages : []) {
    const id = String(row?.delegationId || '').trim();
    if (!id) continue;
    const list = map.get(id);
    if (list) list.push(row);
    else map.set(id, [row]);
  }
  return map;
}

/**
 * @param {Record<string, any>[]} messages
 * @returns {{ pendingMailbox: boolean, retryableDelivery: boolean }}
 */
export function describeDelegationMailbox(messages = []) {
  const rows = Array.isArray(messages) ? messages : [];
  let pendingMailbox = false;
  let failedMailbox = false;
  let retryableDelivery = false;
  let retryableMailboxId = '';
  let retryableMailboxCount = 0;
  for (const row of rows) {
    const status = String(row?.status || '');
    if (status === 'queued' || status === 'dispatching' || status === 'uncertain') {
      pendingMailbox = true;
    }
    if (status === 'failed') failedMailbox = true;
    if (status === 'failed' || status === 'uncertain') {
      retryableDelivery = true;
      retryableMailboxCount += 1;
      if (!retryableMailboxId) retryableMailboxId = String(row?.id || '');
    }
  }
  return { pendingMailbox, failedMailbox, retryableDelivery, retryableMailboxId, retryableMailboxCount };
}

/**
 * Active exclusion (class, scope, reason, expiry) for the executor of a row, or
 * null. Read-only view of the shared lockout store; never throws.
 *
 * @param {DelegationRecord} row
 * @returns {Record<string, any> | null}
 */
function readExecutorExclusion(row, cache = null) {
  try {
    const harness = String(row?.executor?.transport || '').trim();
    const model = String(row?.executor?.model || '').trim();
    if (!harness || !model || isActiveDelegationStatus(row?.status)) return null;
    const profileId = String(row?.executor?.credentialProfileId || '').trim();
    const accountId = String(row?.executor?.accountId || '').trim();
    const key = cache ? [harness, model, row?.workspaceFolder, row?.executionFolder, profileId, accountId].join('\u0000') : '';
    if (cache?.has(key)) return cache.get(key);
    const exclusion = describeHarnessLockoutRow(getHarnessUsageLimit({
      harness,
      model,
      workspaceFolder: row?.workspaceFolder,
      executionFolder: row?.executionFolder,
      // The executor's frozen profile: another profile's limit is not its exclusion.
      credentialProfileId: profileId || undefined,
      accountId: accountId || undefined,
    }));
    cache?.set(key, exclusion);
    return exclusion;
  } catch {
    return null;
  }
}

/**
 * @param {Record<string, any>} row
 * @param {{ mailbox?: Record<string, any>[], exclusionCache?: Map<string, Record<string, any> | null> }} [extras]
 * @returns {Record<string, any>}
 */
export function summarizeDelegation(row, extras = {}) {
  const executor = row?.executor && typeof row.executor === 'object' ? row.executor : {};
  const mailbox = describeDelegationMailbox(extras.mailbox);
  const pendingOutbox = hasPendingOutbox(row);
  const uncertainAccept = String(row?.acceptState || '') === 'uncertain';
  const tree = resolveRecordTreeFields(row);
  return {
    id: String(row?.id || ''),
    status: String(row?.status || ''),
    parentChatId: String(row?.parentChatId || ''),
    childChatId: String(row?.childChatId || ''),
    rootChatId: tree.rootChatId,
    rootDelegationId: tree.rootDelegationId,
    depth: tree.depth,
    allowChildDelegations: row?.allowChildDelegations === true,
    workspaceFolder: String(row?.workspaceFolder || ''),
    attemptId: String(row?.attemptId || ''),
    runId: String(row?.runId || ''),
    acceptState: String(row?.acceptState || ''),
    acceptRequestId: String(row?.acceptRequestId || ''),
    createdAt: String(row?.createdAt || ''),
    startedAt: String(row?.startedAt || ''),
    finishedAt: String(row?.finishedAt || ''),
    lastTransitionAt: String(row?.lastTransitionAt || ''),
    unverified: row?.unverified !== false,
    acknowledgedAt: String(row?.acknowledgedAt || ''),
    acknowledgedReason: String(row?.acknowledgedReason || '').trim(),
    acknowledgedActor: String(row?.acknowledgedActor || '').trim(),
    sourceKind: String(row?.sourceKind || ''),
    assignment: String(row?.assignment || ''),
    workRole: readRowWorkRole(row),
    reviewSubject: String(row?.reviewSubject || 'other'),
    reviewSubjectSource: String(row?.reviewSubjectSource || 'unknown'),
    executionMode: String(row?.executionMode || ''),
    pickReason: String(row?.pickReason || '').trim(),
    // Server session-resume decision; null only on legacy rows or starts whose
    // role has no continuation policy.
    sessionResume: row?.sessionResume && typeof row.sessionResume === 'object'
      ? { ...row.sessionResume }
      : null,
    reviewerPolicy: row?.reviewerPolicy && typeof row.reviewerPolicy === 'object' ? { ...row.reviewerPolicy } : null,
    pickId: String(row?.pickId || '').trim(),
    pickOrigin: String(row?.pickOrigin || '').trim(),
    pickOriginDetail: String(row?.pickOriginDetail || '').trim(),
    pickLinkStatus: String(row?.pickLinkStatus || '').trim(),
    pickRole: String(row?.pickRole || '').trim(),
    startContext: String(row?.startContext || '').trim() || 'legacy_ad_hoc',
    startContextSource: String(row?.startContextSource || '').trim(),
    continuationOf: String(row?.continuationOf || '').trim(),
    uiActionProof: row?.uiActionProof === true,
    pickFallbackFrom: String(row?.pickFallbackFrom || '').trim(),
    fallbackFailureClass: String(row?.fallbackFailureClass || '').trim(),
    executorExclusion: readExecutorExclusion(row, extras.exclusionCache),
    error: String(row?.error || '').slice(0, 240),
    interruptCode: String(row?.interruptCode || ''),
    executor: {
      transport: String(executor.transport || ''),
      model: String(executor.model || ''),
    },
    attemptCount: countDelegationAttempts(row),
    pendingOutbox,
    pendingMailbox: mailbox.pendingMailbox,
    failedMailbox: mailbox.failedMailbox,
    retryableDelivery: pendingOutbox || uncertainAccept || mailbox.retryableDelivery,
    retryableMailboxId: mailbox.retryableMailboxId,
    retryableMailboxCount: mailbox.retryableMailboxCount,
    runStopping: Boolean(String(row?.runStoppingAt || '').trim()),
    taskOutcome: String(row?.taskOutcome || 'unspecified'),
    verdict: resolveDelegationRecordVerdict(row),
    reportDegraded: row?.reportDegraded === true,
    reportSummary: String(row?.reportSummary || ''),
    verifyResult: row?.verifyResult && typeof row.verifyResult === 'object' ? { ...row.verifyResult } : null,
    verifyRequired: row?.verifyRequired === true,
    reviewCanRunTests: row?.reviewCanRunTests === true,
    reviewCanRunTestsSource: String(row?.reviewCanRunTestsSource || ''),
    slotOccupied: isDelegationSlotOccupied(row),
    active: isActiveDelegationStatus(row?.status),
  };
}

/**
 * @param {Record<string, any>[]} rows
 * @param {{ cursor?: string, limit?: number, newestFirst?: boolean }} [options]
 */
export function pageDelegationRows(rows, options = {}) {
  const newestFirst = options.newestFirst !== false;
  const sorted = [...rows].sort((left, right) => {
    const byTime = String(right.createdAt || '').localeCompare(String(left.createdAt || ''));
    if (byTime) return newestFirst ? byTime : -byTime;
    return String(right.id || '').localeCompare(String(left.id || ''));
  });
  const cursor = decodeDelegationCursor(options.cursor);
  const start = cursor
    ? sorted.findIndex((row) => {
      const cmp = String(row.createdAt || '').localeCompare(cursor.t);
      if (newestFirst) {
        if (cmp < 0) return true;
        if (cmp > 0) return false;
        return String(row.id || '') < cursor.id;
      }
      if (cmp > 0) return true;
      if (cmp < 0) return false;
      return String(row.id || '') > cursor.id;
    })
    : 0;
  const from = start < 0 ? sorted.length : start;
  const limit = readLimit(options.limit);
  const slice = sorted.slice(from, from + limit);
  const last = slice[slice.length - 1];
  return {
    items: slice,
    nextCursor: slice.length === limit && last ? encodeDelegationCursor(last) : '',
  };
}

/**
 * @param {Record<string, any>} row
 * @param {{ cursor?: string, limit?: number }} [options]
 */
export function pageDelegationAttempts(row, options = {}) {
  const attempts = listDelegationAttempts(row).map((item, index) => ({
    ...item,
    id: String(item.attemptId || index),
    createdAt: String(item.startedAt || item.finishedAt || row.createdAt || ''),
  }));
  const page = pageDelegationRows(attempts, { ...options, newestFirst: true });
  return {
    attempts: page.items,
    nextCursor: page.nextCursor,
  };
}

/**
 * @param {Record<string, any>} row
 * @param {{ cursor?: number, limit?: number, field?: 'report' | 'plan' }} [options]
 */
export function pageDelegationText(row, options = {}) {
  const field = options.field === 'plan' ? 'planMarkdown' : 'report';
  const text = String(row?.[field] || '');
  const offset = Number(options.cursor) > 0 ? Math.floor(Number(options.cursor)) : 0;
  const limit = readLimit(options.limit, 20) * 200;
  const size = Math.min(REPORT_PAGE_CHARS, limit);
  const slice = text.slice(offset, offset + size);
  const next = offset + slice.length;
  return {
    field: field === 'planMarkdown' ? 'plan' : 'report',
    text: slice,
    offset,
    nextCursor: next < text.length ? String(next) : '',
    totalChars: text.length,
  };
}

/**
 * @param {Record<string, any>} row
 * @param {{ cursor?: string, limit?: number }} [options]
 */
export function pageDelegationOutbox(row, options = {}) {
  const items = (Array.isArray(row?.outbox) ? row.outbox : []).map((item) => ({
    id: String(item.id || ''),
    type: String(item.type || ''),
    event: String(item.event || ''),
    attemptId: String(item.attemptId || ''),
    deliveredAt: String(item.deliveredAt || ''),
    nextAttemptAt: String(item.nextAttemptAt || ''),
    tryCount: Number(item.tryCount) || 0,
    createdAt: String(item.createdAt || item.nextAttemptAt || row.createdAt || ''),
    error: String(item.error || ''),
  }));
  const page = pageDelegationRows(items, options);
  return {
    outbox: page.items,
    nextCursor: page.nextCursor,
  };
}

/**
 * @param {Record<string, any>} row
 * @param {{ mailbox?: Record<string, any>[] }} [extras]
 * @returns {'active' | 'needs_input' | 'failed' | 'uncertain' | 'pending_delivery' | 'done'}
 */
export function classifyDelegationAttention(row, extras = {}) {
  const status = String(row?.status || '');
  const mailbox = describeDelegationMailbox(extras.mailbox);
  if (status === 'waiting_for_input') return 'needs_input';
  if (status === 'failed') return 'failed';
  if (status === 'interrupted' || String(row?.acceptState || '') === 'uncertain') return 'uncertain';
  if (hasPendingOutbox(row) || mailbox.pendingMailbox || mailbox.failedMailbox) return 'pending_delivery';
  if (isActiveDelegationStatus(status)) return 'active';
  return 'done';
}

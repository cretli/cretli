import { assertTakeoverWorkflowOwner } from './persist/delegation-takeovers-persist.js';
/** @typedef {import('./shared-types/index.js').DelegationRecord} DelegationRecord */

/**
 * Parent-owned multi-harness workflow helpers. The parent still drives each
 * transition; this module stores round/verdict/deadline so a restart does not
 * reset the cap.
 */

import { resolveDelegationEnv } from './delegation-settings.js';
import {
  archiveCodeReviewPoolRound,
  normalizeCodeReviewPoolHistory,
  normalizeCodeReviewPoolRound,
} from './delegation-pool-round.js';
import { createHash } from 'node:crypto';
import {
  getDelegationWorkflow,
  loadDelegationWorkflows,
  upsertDelegationWorkflow,
} from './persist/delegation-workflows-persist.js';
import { listDelegationsForController } from './persist/delegations-persist.js';
import { aggregateReviewFanoutVerdicts, parseDelegationVerdict } from './delegation-verdict.js';
import {
  inferDelegationWorkflowFromHistory,
  isDelegationWorkflowHardStopReason,
  normalizeDelegationWorkflowLeafId,
} from './delegation-workflow-leaf.js';
import {
  summarizeDelegationTreeUsage,
  summarizeDelegationWorkflowUsage,
} from './delegation-workflow-budget.js';
import { getChatByIdAsync } from './persist/chats-persist.js';
import {
  DELEGATION_OPEN_FINDINGS_MAX,
  hasUnverifiedOpenFindings,
  keepUnverifiedOpenFindings,
  mergeDelegationOpenFindings,
  mergeDelegationUnverifiedFindings,
  stripUnverifiedOpenFindings,
} from './delegation-review-gate.js';
import {
  DELEGATION_WORKFLOW_STOP_CLOSURE_ROUNDS_EXHAUSTED,
  DELEGATION_WORKFLOW_STOP_REVIEWER_POOL_DEGRADED,
  readMaxCodeReviewClosures,
} from './delegation-code-review-phase.js';
import { stripFindingsBlock } from './review-findings-parse.js';
import {
  applyRejectedReviewFindings,
  closeReviewFindingsCycle,
  normalizeRejectedFindings,
} from './persist/review-findings-ledger-persist.js';
import { isReviewFindingsBlockEnabled } from './review-findings-taxonomy.js';
import {
  evaluateReviewRoundOnParentUpdate,
  onReviewRoundResolved,
} from './review-round-resolution.js';
import { installLessonDistillation } from './review-lessons-distill.js';
import { installLessonFeedback } from './review-lessons-feedback.js';

export const DELEGATION_WORKFLOW_DEFAULT_MAX_ROUNDS = 4;
/** A `resume_rounds` without an explicit cap grants exactly one more cycle. */
export const DELEGATION_WORKFLOW_RESUME_ROUND_STEP = 1;

export class DelegationWorkflowConflictError extends Error {
  /**
   * @param {string} message
   */
  constructor(message) {
    super(message);
    this.name = 'DelegationWorkflowConflictError';
    this.code = 'idempotency_conflict';
    this.status = 409;
  }
}

/**
 * @param {unknown} now
 * @param {Record<string, any>} row
 * @returns {boolean}
 */
export function isDelegationWorkflowDeadlinePassed(row, now = Date.now()) {
  const deadline = Date.parse(String(row?.deadlineAt || ''));
  if (!Number.isFinite(deadline) || deadline <= 0) return false;
  const stamp = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  return stamp >= deadline;
}

/**
 * @param {unknown} text
 * @returns {string}
 */
export function hashDelegationWorkflowFindings(text) {
  const raw = String(text || '').trim();
  if (!raw) return '';
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

/**
 * Omitted optional fields stay distinct from an explicit empty string (keep vs clear).
 *
 * @param {unknown} value
 * @returns {{ omitted: true } | string}
 */
function fingerprintOptionalString(value) {
  if (value === undefined) return { omitted: true };
  return String(value || '').trim();
}

/**
 * True when `next` continues the same pool round as `prev` (a join, a result
 * update or a resolved transition): the round key is unchanged and every member
 * of `prev` is still present. A cleared record, a new key or a fresh round with
 * disjoint members replaces it. Membership (not the epoch) is the signal because
 * resolution bumps the epoch while keeping the same members.
 *
 * @param {unknown} prevRaw
 * @param {unknown} nextRaw
 * @returns {boolean}
 */
function continuesCodeReviewPoolRound(prevRaw, nextRaw) {
  const prev = normalizeCodeReviewPoolRound(prevRaw);
  if (!prev) return false;
  const next = normalizeCodeReviewPoolRound(nextRaw);
  if (!next) return false;
  if (next.key !== prev.key) return false;
  const nextIds = new Set(next.started);
  return prev.started.every((id) => nextIds.has(id));
}

/**
 * @param {{
 *   role?: unknown,
 *   round?: unknown,
 *   maxRounds?: unknown,
 *   lastImplementer?: unknown,
 *   lastModel?: unknown,
 *   findingsHash?: unknown,
 *   findingsText?: unknown,
 *   lastVerdict?: unknown,
 *   reportText?: unknown,
 *   fanoutVerdicts?: unknown[],
 *   stopReason?: unknown,
 *   clearStop?: boolean,
 *   deadlineAt?: unknown,
 *   materialRevision?: unknown,
 *   leafId?: unknown,
 *   budgetTokens?: unknown,
 *   budgetCostUsd?: unknown,
 *   budget_cost_usd?: unknown,
 *   treeBudgetTokens?: unknown,
 *   tree_budget_tokens?: unknown,
 *   treeBudgetCostUsd?: unknown,
 *   tree_budget_usd?: unknown,
 *   deadlineCancelKey?: unknown,
 *   deadline_cancel_key?: unknown,
 *   [key: string]: any,
 * }} input
 * @returns {string}
 */
export function fingerprintDelegationWorkflowPatch(input = {}) {
  const findingsHash = String(input.findingsHash || '').trim()
    || hashDelegationWorkflowFindings(input.findingsText !== undefined
      ? stripFindingsBlock(String(input.findingsText ?? ''))
      : input.reportText);
  const payload = {
    leafId: normalizeDelegationWorkflowLeafId(input),
    role: input.role === undefined ? '' : String(input.role || '').trim(),
    round: input.round === undefined ? '' : Number(input.round),
    maxRounds: input.maxRounds === undefined ? '' : Number(input.maxRounds),
    lastImplementer: input.lastImplementer === undefined ? '' : String(input.lastImplementer || '').trim(),
    lastModel: input.lastModel === undefined ? '' : String(input.lastModel || '').trim(),
    findingsHash,
    lastVerdict: input.lastVerdict === undefined ? '' : String(input.lastVerdict || '').trim(),
    reportText: input.reportText == null ? '' : String(input.reportText),
    fanoutVerdicts: Array.isArray(input.fanoutVerdicts) ? input.fanoutVerdicts.map((row) => String(row)) : [],
    stopReason: fingerprintOptionalString(input.stopReason),
    clearStop: input.clearStop === true,
    deadlineAt: fingerprintOptionalString(input.deadlineAt),
    materialRevision: fingerprintOptionalString(input.materialRevision),
    budgetTokens: fingerprintOptionalString(input.budgetTokens ?? input.budget_tokens),
    budgetCostUsd: fingerprintOptionalString(input.budgetCostUsd ?? input.budget_cost_usd),
    deadlineCancelKey: fingerprintOptionalString(input.deadlineCancelKey ?? input.deadline_cancel_key),
  };
  // Added only when present so patches without tree budget keep their
  // existing fingerprint (no replay conflict for in-flight workflows).
  const treeTokensRaw = input.treeBudgetTokens ?? input.tree_budget_tokens;
  const treeUsdRaw = input.treeBudgetCostUsd ?? input.treeBudgetUsd ?? input.tree_budget_usd;
  if (treeTokensRaw !== undefined) payload.treeBudgetTokens = fingerprintOptionalString(treeTokensRaw);
  if (treeUsdRaw !== undefined) payload.treeBudgetCostUsd = fingerprintOptionalString(treeUsdRaw);
  // Only recorded when explicitly disabled, so default patches keep their
  // existing fingerprint (no replay conflict for in-flight workflows).
  if (input.countReview === false) payload.countReview = false;
  if (input.unverifiedFindingsText != null) {
    payload.unverifiedFindingsHash = String(input.unverifiedFindingsHash || '').trim()
      || hashDelegationWorkflowFindings(String(input.unverifiedFindingsText));
  }
  if (input.clearUnverifiedFindings === true) payload.clearUnverifiedFindings = true;
  if (input.codeReviewAuditDone !== undefined) payload.codeReviewAuditDone = input.codeReviewAuditDone === true;
  if (input.codeReviewClosureCount !== undefined) {
    payload.codeReviewClosureCount = Math.max(0, Math.floor(Number(input.codeReviewClosureCount) || 0));
  }
  if (input.codeReviewAuditReviewer !== undefined) {
    payload.codeReviewAuditReviewer = String(input.codeReviewAuditReviewer || '').trim();
  }
  if (input.maxCodeReviewClosures !== undefined) {
    payload.maxCodeReviewClosures = Math.max(0, Math.floor(Number(input.maxCodeReviewClosures) || 0));
  }
  if (input.codeReviewLastClosureRoundKey !== undefined) {
    payload.codeReviewLastClosureRoundKey = String(input.codeReviewLastClosureRoundKey || '').trim();
  }
  if (input.codeReviewClosureEpoch !== undefined) {
    payload.codeReviewClosureEpoch = Math.max(0, Math.floor(Number(input.codeReviewClosureEpoch) || 0));
  }
  if (input.codeReviewPoolRound !== undefined) {
    payload.codeReviewPoolRound = normalizeCodeReviewPoolRound(input.codeReviewPoolRound);
  }
  // Only recorded when explicitly passed, so patches that let the server derive
  // the history keep their existing fingerprint (no replay conflict).
  if (input.codeReviewPoolHistory !== undefined) {
    payload.codeReviewPoolHistory = normalizeCodeReviewPoolHistory(input.codeReviewPoolHistory);
  }
  // Only recorded when a list was passed, so legacy patches keep their fingerprint.
  const rejectedRaw = input.rejectedFindings ?? input.rejected_findings;
  if (rejectedRaw !== undefined) payload.rejectedFindings = normalizeRejectedFindings(rejectedRaw);
  return createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
}

/**
 * @param {unknown} input
 * @returns {string}
 */
function readWorkflowIdempotencyKey(input) {
  if (!input || typeof input !== 'object') return '';
  const row = /** @type {Record<string, unknown>} */ (input);
  return String(row.idempotencyKey || row.eventId || row.reviewId || '').trim();
}

/**
 * @param {Record<string, any>} current
 * @returns {Record<string, string>}
 */
function readAppliedWorkflowPatches(current) {
  const source = current?.appliedPatches;
  if (!source || typeof source !== 'object' || Array.isArray(source)) return {};
  return source;
}

/**
 * Replay any previously applied key. Unkeyed patches replay only when they
 * match the last fingerprint (worker deadline/stop updates).
 *
 * @param {Record<string, any>} current
 * @param {string} key
 * @param {string} fingerprint
 * @returns {'apply' | 'replay'}
 */
function inspectWorkflowPatchReplay(current, key, fingerprint) {
  if (key) {
    const stored = String(readAppliedWorkflowPatches(current)[key] || '').trim();
    if (!stored) return 'apply';
    if (stored === fingerprint) return 'replay';
    throw new DelegationWorkflowConflictError(
      'Idempotency key was used with different workflow parameters.',
    );
  }
  const lastFingerprint = String(current.lastPatchFingerprint || '').trim();
  if (lastFingerprint && fingerprint === lastFingerprint) return 'replay';
  return 'apply';
}

/**
 * @param {{
 *   parentChatId?: unknown,
 *   workspaceFolder?: unknown,
 *   role?: unknown,
 *   round?: unknown,
 *   maxRounds?: unknown,
 *   lastImplementer?: unknown,
 *   lastModel?: unknown,
 *   findingsHash?: unknown,
 *   findingsText?: unknown,
 *   lastVerdict?: unknown,
 *   reportText?: unknown,
 *   fanoutVerdicts?: unknown[],
 *   stopReason?: unknown,
 *   deadlineAt?: unknown,
 *   materialRevision?: unknown,
 *   clearStop?: boolean,
 *   countReview?: boolean,
 *   idempotencyKey?: unknown,
 *   eventId?: unknown,
 *   reviewId?: unknown,
 *   leafId?: unknown,
 *   leaf_id?: unknown,
 *   todoId?: unknown,
 *   todo_id?: unknown,
 *   resumeRounds?: unknown,
 *   resume_rounds?: unknown,
 *   [key: string]: any,
 * }} input
 * @returns {Record<string, any>}
 */
export function applyDelegationWorkflowPatch(input = {}) {
  assertTakeoverWorkflowOwner(input.parentChatId, normalizeDelegationWorkflowLeafId(input));
  const parentChatId = String(input.parentChatId || '').trim();
  const leafId = normalizeDelegationWorkflowLeafId(input);
  const current = getDelegationWorkflow(parentChatId, leafId) || {
    parentChatId,
    leafId,
    workspaceFolder: '',
    role: '',
    round: 0,
    maxRounds: DELEGATION_WORKFLOW_DEFAULT_MAX_ROUNDS,
    lastImplementer: '',
    lastModel: '',
    lastReviewer: '',
    findingsHash: '',
    lastVerdict: 'unspecified',
    consecutiveSameFail: 0,
    stopReason: '',
    deadlineAt: '',
    budgetTokens: 0,
    budgetCostUsd: 0,
    treeBudgetTokens: 0,
    treeBudgetCostUsd: 0,
    deadlineCancelKey: '',
    materialRevision: '',
    findingsText: '',
    openFindingsText: '',
    lastReviewFindingsHash: '',
    lastReviewMaterialRevision: '',
    lastIdempotencyKey: '',
    lastPatchFingerprint: '',
    appliedPatches: {},
    reviewEventCount: 0,
    codeReviewAuditDone: false,
    codeReviewClosureCount: 0,
    codeReviewAuditReviewer: '',
    codeReviewLastClosureRoundKey: '',
    codeReviewClosureEpoch: 0,
    codeReviewPoolRound: null,
    codeReviewPoolHistory: [],
    maxCodeReviewClosures: undefined,
  };
  const key = readWorkflowIdempotencyKey(input);
  const fingerprint = fingerprintDelegationWorkflowPatch(input);
  if (inspectWorkflowPatchReplay(current, key, fingerprint) === 'replay') {
    return { ...current, replayed: true };
  }
  // `report_text` is the field the parent sends after every child report, so
  // derive findings from it when the explicit summary is missing. Without this
  // fallback the regression gate and `same_findings` never fire in the real
  // flow (the caller is not required to pass `findings_text`).
  // The machine-readable findings block is stripped first: hashes, same_findings
  // and the open-findings text must be identical with and without it.
  const reportFindingsText = input.reportText != null
    ? stripFindingsBlock(String(input.reportText)).trim().slice(-DELEGATION_OPEN_FINDINGS_MAX)
    : '';
  const findingsHash = String(input.findingsHash || '').trim()
    || hashDelegationWorkflowFindings(input.findingsText !== undefined
      ? stripFindingsBlock(String(input.findingsText ?? '')).trim()
      : reportFindingsText)
    || String(current.findingsHash || '').trim();
  const verdictProvided = input.lastVerdict !== undefined
    || input.reportText != null
    || (Array.isArray(input.fanoutVerdicts) && input.fanoutVerdicts.length > 0);
  const role = String(input.role || '').trim().toLowerCase();
  const hasReviewEvidence = verdictProvided;
  const isRoleTransition = role === 'fix' || role === 'implement';
  const isReviewEvent = hasReviewEvidence && role !== 'fix' && role !== 'implement';
  let lastVerdict = String(input.lastVerdict || '').trim();
  if (!lastVerdict && Array.isArray(input.fanoutVerdicts) && input.fanoutVerdicts.length > 0) {
    lastVerdict = aggregateReviewFanoutVerdicts(input.fanoutVerdicts);
  }
  if (!lastVerdict && input.reportText != null) {
    lastVerdict = parseDelegationVerdict(stripFindingsBlock(input.reportText));
  }
  if (!lastVerdict) lastVerdict = current.lastVerdict;
  const materialRevision = input.materialRevision !== undefined
    ? String(input.materialRevision || '').trim()
    : String(current.materialRevision || '').trim();
  let consecutiveSameFail = current.consecutiveSameFail;
  let stopReason = input.clearStop === true ? '' : current.stopReason;
  let lastReviewFindingsHash = String(current.lastReviewFindingsHash || '').trim();
  let lastReviewMaterialRevision = String(current.lastReviewMaterialRevision || '').trim();
  if (input.stopReason !== undefined && input.clearStop !== true) {
    stopReason = String(input.stopReason || '').trim();
  }
  const findingsTextInput = input.findingsText !== undefined
    ? stripFindingsBlock(String(input.findingsText || '')).trim()
    : undefined;
  let findingsText = findingsTextInput !== undefined
    ? findingsTextInput
    : String(current.findingsText || '').trim();
  let openFindingsText = String(current.openFindingsText || '').trim();
  // A history-sync patch (`countReview: false`) mirrors an already-recorded
  // verdict onto a fresh round; it must not count as a second review event or
  // a first fix would trip `same_findings` before any new failure.
  const countReview = input.countReview !== false;
  if (verdictProvided && lastVerdict === 'FAIL') {
    if (countReview && isReviewEvent) {
      const sameFindings = Boolean(findingsHash) && findingsHash === lastReviewFindingsHash;
      const sameMaterial = materialRevision === lastReviewMaterialRevision;
      if (sameFindings && sameMaterial) {
        consecutiveSameFail += 1;
      } else {
        consecutiveSameFail = 1;
      }
      if (consecutiveSameFail >= 2 && !stopReason) stopReason = 'same_findings';
      lastReviewFindingsHash = findingsHash;
      lastReviewMaterialRevision = materialRevision;
      const effectiveFindingsText = findingsTextInput !== undefined && findingsTextInput
        ? findingsTextInput
        : reportFindingsText;
      if (effectiveFindingsText) {
        findingsText = effectiveFindingsText;
        openFindingsText = mergeDelegationOpenFindings(openFindingsText, effectiveFindingsText, findingsHash);
      }
    }
  } else if (verdictProvided && (lastVerdict === 'PASS' || lastVerdict === 'BLOCKED')) {
    consecutiveSameFail = 0;
    if (lastVerdict === 'PASS') {
      // Unverified (no-verdict) findings survive a parent PASS: only the
      // server finish hook clears them, for a PASS from a reviewer whose
      // prompt carried them (`clearUnverifiedFindings`).
      openFindingsText = keepUnverifiedOpenFindings(openFindingsText);
      findingsText = '';
    }
  }
  // Findings of a review that ended without a verdict (`adapter_no_verdict`)
  // join the open findings under `[unverified finding <hash>]` so the next
  // reviewer has to confirm or refute them. They never count a review round,
  // change `lastVerdict` or feed `same_findings`.
  let unverifiedFindingsAt = String(current.unverifiedFindingsAt || '').trim();
  if (input.clearUnverifiedFindings === true) {
    openFindingsText = stripUnverifiedOpenFindings(openFindingsText);
  }
  const unverifiedFindingsInput = input.unverifiedFindingsText != null
    ? stripFindingsBlock(String(input.unverifiedFindingsText)).trim()
    : '';
  if (unverifiedFindingsInput) {
    const before = openFindingsText;
    openFindingsText = mergeDelegationUnverifiedFindings(
      openFindingsText,
      unverifiedFindingsInput,
      String(input.unverifiedFindingsHash || '').trim() || hashDelegationWorkflowFindings(unverifiedFindingsInput),
    );
    if (openFindingsText !== before) unverifiedFindingsAt = new Date().toISOString();
  }
  if (!hasUnverifiedOpenFindings(openFindingsText)) unverifiedFindingsAt = '';
  let codeReviewAuditDone = current.codeReviewAuditDone === true;
  let codeReviewClosureCount = Math.max(0, Math.floor(Number(current.codeReviewClosureCount) || 0));
  let codeReviewAuditReviewer = String(current.codeReviewAuditReviewer || '').trim();
  let codeReviewLastClosureRoundKey = String(current.codeReviewLastClosureRoundKey || '').trim();
  let codeReviewClosureEpoch = Math.max(0, Math.floor(Number(current.codeReviewClosureEpoch) || 0));
  if (input.codeReviewAuditDone !== undefined) {
    codeReviewAuditDone = input.codeReviewAuditDone === true;
  }
  if (input.codeReviewClosureCount !== undefined) {
    codeReviewClosureCount = Math.max(0, Math.floor(Number(input.codeReviewClosureCount) || 0));
  }
  if (input.codeReviewAuditReviewer !== undefined) {
    codeReviewAuditReviewer = String(input.codeReviewAuditReviewer || '').trim();
  }
  if (input.codeReviewLastClosureRoundKey !== undefined) {
    codeReviewLastClosureRoundKey = String(input.codeReviewLastClosureRoundKey || '').trim();
  }
  if (input.codeReviewClosureEpoch !== undefined) {
    codeReviewClosureEpoch = Math.max(0, Math.floor(Number(input.codeReviewClosureEpoch) || 0));
  }
  // `undefined` keeps the stored record, `null` clears it.
  let codeReviewPoolRound = input.codeReviewPoolRound !== undefined
    ? normalizeCodeReviewPoolRound(input.codeReviewPoolRound)
    : normalizeCodeReviewPoolRound(current.codeReviewPoolRound);
  if (verdictProvided && lastVerdict === 'PASS') {
    codeReviewPoolRound = null;
    codeReviewAuditDone = false;
    codeReviewClosureCount = 0;
    codeReviewAuditReviewer = '';
    codeReviewLastClosureRoundKey = '';
    codeReviewClosureEpoch += 1;
  }
  // A replaced or cleared round is archived (bounded) so historical stats can
  // still group its reviews by the original pool round. Extending the same
  // record (join / late sibling / results / resolved) is not a replacement.
  const previousPoolRound = normalizeCodeReviewPoolRound(current.codeReviewPoolRound);
  let codeReviewPoolHistory = input.codeReviewPoolHistory !== undefined
    ? normalizeCodeReviewPoolHistory(input.codeReviewPoolHistory)
    : normalizeCodeReviewPoolHistory(current.codeReviewPoolHistory);
  if (previousPoolRound && !continuesCodeReviewPoolRound(previousPoolRound, codeReviewPoolRound)) {
    // A parent PASS closes the live round; when its member results alone did not
    // resolve it, record the parent's verdict so stats still count the round.
    const archivedRound = verdictProvided && lastVerdict === 'PASS' && !previousPoolRound.resolved
      ? { ...previousPoolRound, resolved: 'PASS' }
      : previousPoolRound;
    codeReviewPoolHistory = archiveCodeReviewPoolRound(codeReviewPoolHistory, archivedRound);
  }
  const resumeRounds = input.resumeRounds === true || input.resume_rounds === true;
  const workflowEnv = resolveDelegationEnv(input.workspaceFolder || current.workspaceFolder);
  let maxCodeReviewClosures = input.maxCodeReviewClosures !== undefined
    ? Math.max(0, Math.floor(Number(input.maxCodeReviewClosures) || 0))
    : readMaxCodeReviewClosures(current, workflowEnv);
  if (verdictProvided && lastVerdict === 'BLOCKED' && !stopReason) stopReason = 'blocked';
  const hasExplicitMaxRounds = input.maxRounds !== undefined;
  let maxRounds = hasExplicitMaxRounds
    ? Number(input.maxRounds)
    : current.maxRounds;
  let round = input.round !== undefined ? Number(input.round) : current.round;
  if (verdictProvided && lastVerdict === 'PASS') {
    round = 0;
  }
  if (resumeRounds && !hasExplicitMaxRounds) {
    // A resume without an explicit cap must actually lift the soft gate, so
    // grant one more cycle above the highest round already reached.
    maxRounds = Math.max(Number(current.maxRounds) || 0, Number(round) || 0)
      + DELEGATION_WORKFLOW_RESUME_ROUND_STEP;
  }
  if (resumeRounds && (stopReason === 'rounds_exhausted_soft' || stopReason === 'rounds_exhausted'
    || stopReason === DELEGATION_WORKFLOW_STOP_CLOSURE_ROUNDS_EXHAUSTED
    || stopReason === DELEGATION_WORKFLOW_STOP_REVIEWER_POOL_DEGRADED)) {
    stopReason = '';
  }
  if (resumeRounds && (String(current.stopReason || '').trim() === DELEGATION_WORKFLOW_STOP_CLOSURE_ROUNDS_EXHAUSTED
    || codeReviewClosureCount >= readMaxCodeReviewClosures(current, workflowEnv))) {
    maxCodeReviewClosures = Math.max(maxCodeReviewClosures, codeReviewClosureCount)
      + DELEGATION_WORKFLOW_RESUME_ROUND_STEP;
  }
  if (Number(maxRounds) > 0 && Number(round) >= Number(maxRounds) && !stopReason) {
    stopReason = 'rounds_exhausted_soft';
  }
  if (Number(maxRounds) > 0 && Number(round) < Number(maxRounds)
    && (stopReason === 'rounds_exhausted_soft' || stopReason === 'rounds_exhausted')) {
    stopReason = '';
  }
  if (isDelegationWorkflowDeadlinePassed({
    deadlineAt: input.deadlineAt !== undefined ? input.deadlineAt : current.deadlineAt,
  }) && !stopReason) {
    stopReason = 'deadline';
  }
  const nextDeadlineAt = input.deadlineAt !== undefined
    ? String(input.deadlineAt || '').trim()
    : String(current.deadlineAt || '').trim();
  let deadlineCancelKey = input.deadlineCancelKey !== undefined || input.deadline_cancel_key !== undefined
    ? String(input.deadlineCancelKey ?? input.deadline_cancel_key ?? '').trim()
    : String(current.deadlineCancelKey || '').trim();
  if (nextDeadlineAt !== String(current.deadlineAt || '').trim() && input.deadlineCancelKey === undefined
    && input.deadline_cancel_key === undefined) {
    // A moved deadline invalidates the old cancel fence; the worker must be
    // able to request cancel for the new deadline once.
    deadlineCancelKey = '';
  }
  const readBudget = (value, fallback) => {
    if (value === undefined) return Number(fallback) || 0;
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  };
  const budgetTokens = readBudget(
    input.budgetTokens ?? input.budget_tokens,
    current.budgetTokens,
  );
  const budgetCostUsd = readBudget(
    input.budgetCostUsd ?? input.budget_cost_usd,
    current.budgetCostUsd,
  );
  // The tree budget is a property of the root chat, not of one leaf: it is
  // always stored on the chat-wide row so the start gate finds it regardless of
  // which leaf the patch addressed.
  const treeBudgetTokensInput = input.treeBudgetTokens ?? input.tree_budget_tokens;
  const treeBudgetCostInput = input.treeBudgetCostUsd ?? input.treeBudgetUsd ?? input.tree_budget_usd;
  const hasTreeBudget = treeBudgetTokensInput !== undefined || treeBudgetCostInput !== undefined;
  const treeBudgetBase = /** @type {Record<string, any>} */ (leafId ? getDelegationWorkflow(parentChatId, '') : current);
  const treeBudgetTokens = readBudget(treeBudgetTokensInput, treeBudgetBase?.treeBudgetTokens);
  const treeBudgetCostUsd = readBudget(treeBudgetCostInput, treeBudgetBase?.treeBudgetCostUsd);
  if (hasTreeBudget && leafId) {
    const chatWide = treeBudgetBase || { parentChatId, leafId: '' };
    upsertDelegationWorkflow({
      ...chatWide,
      parentChatId,
      leafId: '',
      treeBudgetTokens,
      treeBudgetCostUsd,
    });
  }
  const next = upsertDelegationWorkflow({
    ...current,
    ...(leafId ? {} : { treeBudgetTokens, treeBudgetCostUsd }),
    parentChatId,
    leafId,
    workspaceFolder: input.workspaceFolder !== undefined
      ? String(input.workspaceFolder || '').trim()
      : current.workspaceFolder,
    role: input.role !== undefined ? String(input.role || '').trim() : current.role,
    round,
    maxRounds,
    lastImplementer: input.lastImplementer !== undefined
      ? String(input.lastImplementer || '').trim()
      : current.lastImplementer,
    lastModel: input.lastModel !== undefined ? String(input.lastModel || '').trim() : current.lastModel,
    lastReviewer: input.lastReviewer !== undefined
      ? String(input.lastReviewer || '').trim()
      : current.lastReviewer,
    findingsHash,
    findingsText,
    openFindingsText,
    unverifiedFindingsAt,
    lastVerdict,
    consecutiveSameFail,
    stopReason,
    deadlineAt: nextDeadlineAt,
    budgetTokens,
    budgetCostUsd,
    deadlineCancelKey,
    materialRevision,
    lastReviewFindingsHash,
    lastReviewMaterialRevision,
    lastIdempotencyKey: key,
    lastPatchFingerprint: fingerprint,
    appliedPatches: key
      ? { ...readAppliedWorkflowPatches(current), [key]: fingerprint }
      : readAppliedWorkflowPatches(current),
    reviewEventCount: Number(current.reviewEventCount || 0) + (verdictProvided && countReview && isReviewEvent ? 1 : 0),
    codeReviewAuditDone,
    codeReviewClosureCount,
    codeReviewAuditReviewer,
    codeReviewLastClosureRoundKey,
    codeReviewClosureEpoch,
    codeReviewPoolRound,
    codeReviewPoolHistory,
    ...(input.maxCodeReviewClosures !== undefined || resumeRounds ? { maxCodeReviewClosures } : {}),
  });
  return { ...next, replayed: false };
}

/**
 * Server entry for parent-driven `workflow_update` (HTTP route and in-process
 * client). Applies the patch exactly like `applyDelegationWorkflowPatch` and
 * additionally announces a resolved code-review round when the patch records
 * PASS and the latest credible review on the leaf is a code review. The pending
 * pool state is read before the patch because a PASS clears it. A plan PASS on
 * the same leaf does not fire (`workflow_update` carries no review subject).
 *
 * @param {Record<string, unknown>} input same shape as `applyDelegationWorkflowPatch`
 * @returns {Record<string, any>}
 */
export function applyParentWorkflowUpdate(input = {}) {
  const parentChatId = String(input.parentChatId || '').trim();
  const leafId = normalizeDelegationWorkflowLeafId(input);
  const workflowBefore = getDelegationWorkflow(parentChatId, leafId);
  const workflow = applyDelegationWorkflowPatch(input);
  try {
    const round = evaluateReviewRoundOnParentUpdate({
      workflowBefore,
      delegations: listDelegationsForController(parentChatId),
      leafId,
      lastVerdict: input.lastVerdict ?? input.last_verdict,
      replayed: workflow?.replayed === true,
    });
    if (round) {
      const leafContext = {
        leafId,
        parentChatId,
        workspaceFolder: String(input.workspaceFolder || workflow?.workspaceFolder || '').trim(),
      };
      installLessonDistillation();
      installLessonFeedback();
      if (onReviewRoundResolved(leafContext, round) && round.verdict === 'PASS' && isReviewFindingsBlockEnabled(resolveDelegationEnv(leafContext.workspaceFolder))) {
        closeReviewFindingsCycle({
          workspaceFolder: leafContext.workspaceFolder,
          leafId,
          roundId: round.id,
          memberIds: round.memberIds,
        });
      }
    }
  } catch {
    // Observability must never fail a durable workflow write.
  }
  let rejectedFindingsResult = null;
  try {
    const rejected = input.rejectedFindings ?? input.rejected_findings;
    if (rejected !== undefined
      && isReviewFindingsBlockEnabled(resolveDelegationEnv(input.workspaceFolder || workflow?.workspaceFolder))) {
      // A replayed patch is classified read-only against the ledger, so it
      // returns the same applied/unknown shape without a second write.
      rejectedFindingsResult = applyRejectedReviewFindings({
        workspaceFolder: input.workspaceFolder || workflow?.workspaceFolder,
        leafId,
        rejected,
        actor: 'orchestrator',
        dryRun: workflow?.replayed === true,
      });
    }
  } catch {
    // The ledger is additive; a failed write must not fail the workflow update.
  }
  // `applied`/`unknown` are additive response metadata on the returned row; the
  // persisted workflow shape and callers that read only workflow fields are
  // unchanged. Unknown keys let the orchestrator correct a bad reference.
  return rejectedFindingsResult ? { ...workflow, rejectedFindings: rejectedFindingsResult } : workflow;
}

/**
 * Merge durable workflow with implement→review history when the parent omitted updates.
 *
 * @param {{ parentChatId?: unknown, leafId?: unknown, todoId?: unknown, todo_id?: unknown, leaf_id?: unknown }} input
 * @returns {Record<string, any> | null}
 */
export function resolveDelegationWorkflowRow(input = {}) {
  const parentChatId = String(input.parentChatId || '').trim();
  if (!parentChatId) return null;
  const leafId = normalizeDelegationWorkflowLeafId(input);
  let row = /** @type {Record<string, any>} */ (getDelegationWorkflow(parentChatId, leafId));
  const inferred = inferDelegationWorkflowFromHistory({
    parentChatId,
    leafId,
    delegations: listDelegationsForController(parentChatId),
  });
  const storedRound = Number(row?.round) || 0;
  const inferredRound = Number(inferred.round) || 0;
  // Sync up on a new implement/fix cycle, and sync down when the latest review
  // is a PASS: otherwise a stored round from before the PASS would survive
  // forever and the history path would never see the auto-reset. The verdict is
  // only written together with that change, so a parent's own aggregated
  // fan-out verdict is not overwritten while the round is unchanged.
  // A PASS only resets a stale stored round when the PASS is still the latest
  // history event. When a new implement/fix already followed it, inference has
  // moved the round above zero again, and treating that as a reset would make
  // resolve() toggle the round on every call (0 -> 1 -> 0 ...).
  const passReset = inferred.lastVerdict === 'PASS' && inferredRound === 0 && storedRound > 0;
  const upSync = inferredRound > storedRound;
  if (passReset || upSync) {
    /** @type {Record<string, unknown>} */
    const syncPatch = {
      parentChatId,
      leafId,
      round: inferredRound,
      idempotencyKey: `history-sync-${leafId || 'chat'}-r${inferredRound}-n${inferred.reviewEventCount}`,
      // Round/verdict mirror only: this is not a new review event, so it must
      // not increment consecutiveSameFail or rewrite the last-review snapshot.
      countReview: false,
    };
    // A PASS that is already recorded must not zero a freshly-inferred round
    // (the "new cycle after PASS" case), so only write it for a real reset.
    if (passReset || inferred.lastVerdict !== 'PASS') {
      syncPatch.lastVerdict = inferred.lastVerdict;
    }
    row = applyDelegationWorkflowPatch(syncPatch);
  }
  return row || getDelegationWorkflow(parentChatId, leafId);
}

/**
 * @param {{ parentChatId?: unknown, assignment?: unknown, now?: number, leafId?: unknown, todoId?: unknown, todo_id?: unknown, leaf_id?: unknown, resumeRounds?: unknown, resume_rounds?: unknown }} input
 * @returns {Promise<{ ok: true } | { ok: false, status: number, code: string, error: string }>}
 */
export async function inspectDelegationWorkflowStart(input = {}) {
  const parentChatId = String(input.parentChatId || '').trim();
  if (!parentChatId) return { ok: true };
  // The only await: the tree root is resolved up front so the gate below reads and patches the workflow rows synchronously.
  const rootChatId = await resolveDelegationTreeRootChatId(parentChatId);
  const leafId = normalizeDelegationWorkflowLeafId(input);
  if (input.resumeRounds === true || input.resume_rounds === true) {
    applyDelegationWorkflowPatch({
      parentChatId,
      leafId,
      resumeRounds: true,
      clearStop: true,
      maxRounds: input.maxRounds !== undefined ? Number(input.maxRounds) : undefined,
    });
  }
  const row = resolveDelegationWorkflowRow({ parentChatId, leafId });
  // A descendant chat has no workflow row of its own, but still inherits the
  // root chat's tree budget.
  if (!row) return inspectDelegationTreeBudgetForRoot(rootChatId, { now: input.now }) || { ok: true };
  if (isDelegationWorkflowDeadlinePassed(row, input.now)) {
    return {
      ok: false,
      status: 409,
      code: 'workflow_deadline',
      error: 'Workflow deadline has passed. Cancel was requested; wait until slot_occupied is false.',
    };
  }
  const maxRounds = Number(row.maxRounds) || 0;
  const round = Number(row.round) || 0;
  if (maxRounds > 0 && round >= maxRounds) {
    return {
      ok: false,
      status: 409,
      code: 'workflow_rounds_exhausted',
      error: `Workflow round ${round} reached max_rounds ${maxRounds}. Bump max_rounds or pass resume_rounds to continue.`,
    };
  }
  if (isDelegationWorkflowHardStopReason(row.stopReason)) {
    return {
      ok: false,
      status: 409,
      code: 'workflow_stopped',
      error: `Workflow is stopped (${row.stopReason}). Clear stop_reason to continue.`,
    };
  }
  const budgetBlock = inspectDelegationWorkflowBudget(row, { now: input.now });
  if (budgetBlock) return budgetBlock;
  return inspectDelegationTreeBudgetForRoot(rootChatId, { now: input.now }) || { ok: true };
}

/**
 * Root chat of the delegation tree a parent chat belongs to. A root chat is
 * its own root; a delegation child resolves through its recorded root.
 *
 * @param {string} parentChatId
 * @returns {Promise<string>}
 */
export async function resolveDelegationTreeRootChatId(parentChatId) {
  const id = String(parentChatId || '').trim();
  if (!id) return '';
  let chat = null;
  try {
    chat = await getChatByIdAsync(id);
  } catch {
    return id;
  }
  if (!chat || !String(chat.delegationParentChatId || '').trim()) return id;
  return String(chat.delegationRootChatId || '').trim()
    || String(chat.delegationParentChatId || '').trim();
}

/**
 * Shared token/USD budget of a whole delegation tree. The cap lives on the
 * root chat's chat-wide workflow row and is inherited by every descendant
 * (children can neither set nor raise it: `workflow_update` is parent-only).
 * Like the per-leaf gate it blocks only on measured spend at/above the cap, so
 * a missing ledger neither blocks nor under-counts into a pass.
 *
 * @param {string} parentChatId
 * @param {{ now?: unknown }} [options]
 * @returns {Promise<{ ok: false, status: number, code: string, error: string } | null>}
 */
export async function inspectDelegationTreeBudget(parentChatId, options = {}) {
  return inspectDelegationTreeBudgetForRoot(await resolveDelegationTreeRootChatId(parentChatId), options);
}

/**
 * Synchronous core of {@link inspectDelegationTreeBudget} over an already resolved root chat id.
 *
 * @param {string} rootChatId
 * @param {{ now?: unknown }} [options]
 * @returns {{ ok: false, status: number, code: string, error: string } | null}
 */
function inspectDelegationTreeBudgetForRoot(rootChatId, options = {}) {
  if (!rootChatId) return null;
  const rootRow = /** @type {Record<string, any>} */ (getDelegationWorkflow(rootChatId, ''));
  const budgetTokens = Number(rootRow?.treeBudgetTokens) || 0;
  const budgetCostUsd = Number(rootRow?.treeBudgetCostUsd) || 0;
  if (budgetTokens <= 0 && budgetCostUsd <= 0) return null;
  const usage = summarizeDelegationTreeUsage({ rootChatId, now: options.now });
  if (!usage.measured) return null;
  const tokensExceeded = budgetTokens > 0 && usage.tokens >= budgetTokens;
  const costExceeded = budgetCostUsd > 0 && usage.usd >= budgetCostUsd;
  if (!tokensExceeded && !costExceeded) return null;
  return {
    ok: false,
    status: 409,
    code: 'tree_budget_exceeded',
    error: `Delegation tree budget exhausted for root chat ${rootChatId} (tokens ${usage.tokens}/${budgetTokens || '-'}, usd ${usage.usd}/${budgetCostUsd || '-'}). The root chat must raise tree_budget_tokens/tree_budget_usd to continue.`,
  };
}

/**
 * Cost/token budget gate for one leaf. Only blocks when the ledger actually
 * measured spend at or above the configured cap, so a missing measurement never
 * fabricates a block. Raise or clear `budget_tokens`/`budget_cost_usd` to resume.
 *
 * @param {Record<string, any>} row
 * @param {{ now?: unknown }} [options]
 * @returns {{ ok: false, status: number, code: string, error: string } | null}
 */
function inspectDelegationWorkflowBudget(row, options = {}) {
  const budgetTokens = Number(row?.budgetTokens) || 0;
  const budgetCostUsd = Number(row?.budgetCostUsd) || 0;
  if (budgetTokens <= 0 && budgetCostUsd <= 0) return null;
  const leafId = String(row?.leafId || '').trim();
  if (!leafId) return null;
  const usage = summarizeDelegationWorkflowUsage({
    parentChatId: row.parentChatId,
    leafId,
    now: options.now,
  });
  if (!usage.measured) return null;
  const tokensExceeded = budgetTokens > 0 && usage.tokens >= budgetTokens;
  const costExceeded = budgetCostUsd > 0 && usage.usd >= budgetCostUsd;
  if (!tokensExceeded && !costExceeded) return null;
  return {
    ok: false,
    status: 409,
    code: 'workflow_budget_exhausted',
    error: `Workflow budget exhausted for leaf ${leafId} (tokens ${usage.tokens}/${budgetTokens || '-'}, usd ${usage.usd}/${budgetCostUsd || '-'}). Raise budget_tokens/budget_cost_usd to continue.`,
  };
}

/**
 * @param {number} [now]
 * @returns {Record<string, any>[]}
 */
export function listDelegationWorkflowsPastDeadline(now = Date.now()) {
  return loadDelegationWorkflows().filter((row) => isDelegationWorkflowDeadlinePassed(row, now));
}

/**
 * Past-deadline rows whose cancel was not requested yet. The worker marks
 * `deadlineCancelKey` with the deadline it fenced, so a still-expired leaf is
 * not cancelled again on every tick.
 *
 * @param {number} [now]
 * @returns {Record<string, any>[]}
 */
export function listDelegationWorkflowsPendingDeadlineCancel(now = Date.now()) {
  return listDelegationWorkflowsPastDeadline(now).filter((row) => {
    const deadlineAt = String(row?.deadlineAt || '').trim();
    const fence = String(row?.deadlineCancelKey || '').trim();
    return !deadlineAt || fence !== deadlineAt;
  });
}

export { getDelegationWorkflow };

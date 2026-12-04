/**
 * Two-phase code review per leaf: one scoped audit, then closure rounds that
 * re-check open findings and regressions only.
 */

/** @typedef {import('./shared-types/index.js').DelegationRecord} DelegationRecord */

import { resolveDelegationEnv, resolveReviewerPool } from './delegation-settings.js';
import { REVIEWER_POOL_EXPECTED_MEMBERS, normalizeCodeReviewPoolRound } from './delegation-pool-round.js';
import { canonicalReviewerIdentity } from './model-identity.js';
import { evaluateReviewerPairSatisfiability } from './reviewer-policy.js';
import { delegationController } from './delegation-control.js';
import { parseDelegationVerdict } from './delegation-verdict.js';
import { stripFindingsBlock, buildFindingsBlockExample } from './review-findings-parse.js';
import {
  REVIEW_FINDING_CATEGORIES,
  isReviewFindingsBlockEnabled,
} from './review-findings-taxonomy.js';
import { buildFindingKeysTable } from './persist/review-findings-ledger-persist.js';
import { isTerminalDelegationStatus } from './delegation-status.js';
import {
  delegationPersistedRole,
  isInfraDelegationOutcomeForCycle,
  isUserCancelledDelegation,
} from './delegation-cycle-classify.js';

/** Matches `DELEGATION_WORKFLOW_RESUME_ROUND_STEP` in delegation-workflow.js. */
const CODE_REVIEW_RESUME_CLOSURE_STEP = 1;

/**
 * Display/sticky key of a delegation (`harness/model`), effort suffix kept: the
 * audit-reviewer sticky preference and `lastReviewer` compare this exact string.
 *
 * @param {DelegationRecord | null | undefined} row
 * @returns {string}
 */
function readDelegationExecutorKey(row) {
  const transport = String(row?.executor?.transport || row?.harness || '').trim().toLowerCase();
  const model = String(row?.executor?.model || row?.model || '').trim();
  if (!transport || !model) return '';
  return `${transport}/${model}`;
}

/**
 * Canonical reviewer identity of a delegation for pool distinctness: effort is
 * stripped and a Claude moving alias is canonicalized, so the same reviewer at
 * two efforts (or via an alias) never counts as two distinct PASS members.
 *
 * @param {DelegationRecord | null | undefined} row
 * @returns {string}
 */
function readDelegationReviewerIdentityKey(row) {
  const transport = String(row?.executor?.transport || row?.harness || '').trim().toLowerCase();
  const model = String(row?.executor?.model || row?.model || '').trim();
  return canonicalReviewerIdentity(transport, model);
}

export const DELEGATION_CODE_REVIEW_MODES = Object.freeze(['audit', 'closure']);
export const DELEGATION_WORKFLOW_STOP_CLOSURE_ROUNDS_EXHAUSTED = 'closure_rounds_exhausted';
/**
 * A fixed-pair round that cannot obtain a second DISTINCT reviewer is stopped
 * with this reason instead of staying pending forever. The leaf is never
 * approved by the single reviewer; a human can clear it with `resume_rounds`.
 */
export const DELEGATION_WORKFLOW_STOP_REVIEWER_POOL_DEGRADED = 'reviewer_pool_degraded';
export const REVIEWER_POOL_DEGRADED_REASON_SINGLE = 'reviewer_pool_single_reviewer';
export const DEFAULT_MAX_CODE_REVIEW_CLOSURES = 2;

/**
 * Workspace-aware env for the code-review options: the explicit workspace of
 * the start input, else the workflow row's workspace, else `process.env`.
 *
 * @param {{ workspaceFolder?: unknown, workflow?: Record<string, any> | null }} input
 * @returns {Record<string, string | undefined>}
 */
function codeReviewEnvFor(input) {
  return resolveDelegationEnv(input?.workspaceFolder || input?.workflow?.workspaceFolder);
}

/**
 * @param {Record<string, string | undefined>} [env]
 * @returns {boolean}
 */
export function isDelegationCodeReviewPhaseEnabled(env = process.env) {
  const raw = String(env?.CRETLI_DELEGATION_CODE_REVIEW_PHASE || '').trim().toLowerCase();
  if (raw === '0' || raw === 'false' || raw === 'off') return false;
  return true;
}

/**
 * @param {unknown} value
 * @returns {'' | 'audit' | 'closure'}
 */
export function normalizeDelegationCodeReviewMode(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (raw === 'audit' || raw === 'closure') return raw;
  return '';
}

/**
 * @param {Record<string, any> | null | undefined} workflow
 * @param {Record<string, string | undefined>} [env]
 * @returns {number}
 */
export function readMaxCodeReviewClosures(workflow, env = resolveDelegationEnv(workflow?.workspaceFolder)) {
  const fromRow = Number(workflow?.maxCodeReviewClosures ?? workflow?.max_code_review_closures);
  if (Number.isFinite(fromRow) && fromRow >= 0) return Math.floor(fromRow);
  const fromEnv = Number(env?.CRETLI_DELEGATION_CODE_REVIEW_MAX_CLOSURES);
  if (Number.isFinite(fromEnv) && fromEnv >= 0) return Math.floor(fromEnv);
  return DEFAULT_MAX_CODE_REVIEW_CLOSURES;
}

/**
 * @param {Record<string, any> | null | undefined} workflow
 * @returns {{ auditDone: boolean, closureCount: number, auditReviewer: string }}
 */
export function readCodeReviewPhaseCounters(workflow) {
  return {
    auditDone: workflow?.codeReviewAuditDone === true,
    closureCount: Math.max(0, Math.floor(Number(workflow?.codeReviewClosureCount) || 0)),
    auditReviewer: String(workflow?.codeReviewAuditReviewer || workflow?.code_review_audit_reviewer || '').trim(),
  };
}

/**
 * Monotonic generation counter for closure workflow patches. Incremented when
 * audit completes or counters reset after PASS so idempotency keys do not replay
 * across audit cycles while round=0 degenerate slots repeat (`0::0`, `0::1`, …).
 *
 * @param {Record<string, any> | null | undefined} workflow
 * @returns {number}
 */
export function readCodeReviewClosureEpoch(workflow) {
  return Math.max(0, Math.floor(Number(workflow?.codeReviewClosureEpoch) || 0));
}

/**
 * @param {Record<string, any> | null | undefined} workflow
 * @returns {number}
 */
function bumpCodeReviewClosureEpoch(workflow) {
  return readCodeReviewClosureEpoch(workflow) + 1;
}

/**
 * Closure dedup key when workflow round and material revision are both absent.
 * Uses the next slot index (`0::${closureCount}`). A new closure pass clears
 * `codeReviewLastClosureRoundKey` so fanout finishes can still replay the prior slot.
 *
 * @param {Record<string, any> | null | undefined} workflow
 * @returns {string}
 */
function buildDegenerateClosureRoundKey(workflow) {
  const closureCount = readCodeReviewPhaseCounters(workflow).closureCount;
  const prior = String(workflow?.codeReviewLastClosureRoundKey || '').trim();
  const priorMatch = prior.match(/^0::(\d+)$/);
  if (priorMatch && closureCount > Number(priorMatch[1])) {
    return prior;
  }
  return `0::${closureCount}`;
}

/**
 * @param {Record<string, any> | null | undefined} workflow
 * @param {DelegationRecord | null | undefined} [delegation]
 * @returns {string}
 */
export function buildCodeReviewClosureRoundKey(workflow, delegation = null) {
  const round = Math.max(0, Math.floor(Number(workflow?.round) || 0));
  const material = String(
    delegation?.verifyResult?.materialRevision
    || delegation?.materialRevision
    || workflow?.materialRevision
    || '',
  ).trim();
  if (material) return `${round}:${material}`;
  if (round === 0) return buildDegenerateClosureRoundKey(workflow);
  return `${round}:`;
}

/**
 * @param {Record<string, any>} delegation
 * @param {Record<string, any> | null | undefined} [workflow]
 * @returns {string}
 */
export function resolveCodeReviewPhaseWorkflowIdempotencyKey(delegation, workflow = null) {
  const mode = normalizeDelegationCodeReviewMode(delegation?.reviewMode);
  // Every pool member finish mutates the round record, so it needs its own slot.
  if (findPoolRoundForDelegation(workflow, delegation?.id)) {
    return `code-review-phase-pool-${String(delegation?.id || '').trim()}`;
  }
  if (mode !== 'closure') {
    return `code-review-phase-${String(delegation?.id || '').trim()}`;
  }
  const roundKey = buildCodeReviewClosureRoundKey(workflow, delegation);
  const epoch = readCodeReviewClosureEpoch(workflow);
  return `code-review-phase-${epoch}-${roundKey}`;
}

/**
 * Clear stale closure round keys before a new closure delegation starts.
 *
 * @param {Record<string, any> | null | undefined} workflow
 * @returns {Record<string, unknown> | null}
 */
export function buildCodeReviewWorkflowPatchOnClosureStart(workflow) {
  if (!workflow || typeof workflow !== 'object') return null;
  const prior = String(workflow.codeReviewLastClosureRoundKey || '').trim();
  if (!prior) return null;
  return { codeReviewLastClosureRoundKey: '' };
}

/**
 * Pool round record the delegation belongs to (matching the current epoch), or
 * null. The record is captured when the round starts, so a settings flip or a
 * closure start in between cannot reclassify the round.
 *
 * @param {Record<string, any> | null | undefined} workflow
 * @param {unknown} delegationId
 * @returns {ReturnType<typeof normalizeCodeReviewPoolRound>}
 */
function findPoolRoundForDelegation(workflow, delegationId) {
  const id = String(delegationId || '').trim();
  if (!id) return null;
  const record = normalizeCodeReviewPoolRound(workflow?.codeReviewPoolRound);
  if (!record || record.epoch !== readCodeReviewClosureEpoch(workflow)) return null;
  return record.started.includes(id) ? record : null;
}

/**
 * Workflow patch applied when a code-review delegation (audit or closure) is
 * about to start. Without the opt-in pool this is exactly the closure-start
 * clearing of the last closure round key. With the pool on it opens (or joins)
 * the per-round record; an unresolved record is never cleared by a start.
 *
 * @param {Record<string, any> | null | undefined} workflow
 * @param {{ delegationId?: unknown, mode?: unknown, workspaceFolder?: unknown, parentChatId?: unknown, delegations?: Record<string, any>[], reviewer?: { transport?: unknown, model?: unknown }, todoReviewerPair?: Record<string, any> | null }} [input]
 * @returns {Record<string, unknown> | null}
 */
export function buildCodeReviewWorkflowPatchOnStart(workflow, input = {}) {
  const mode = normalizeDelegationCodeReviewMode(input.mode);
  if (!mode) return null;
  const legacy = mode === 'closure' ? buildCodeReviewWorkflowPatchOnClosureStart(workflow) : null;
  const delegationId = String(input.delegationId || '').trim();
  if (!delegationId) return legacy;
  const epoch = readCodeReviewClosureEpoch(workflow);
  const record = normalizeCodeReviewPoolRound(workflow?.codeReviewPoolRound);
  const key = buildCodeReviewClosureRoundKey(workflow);
  const degenerate = key.startsWith('0::');
  // Distinctness uses the canonical identity (effort/alias merged); the display
  // key keeps the effort for the audit-sticky preference.
  const reviewerKey = readDelegationReviewerIdentityKey({ executor: input.reviewer });
  if (record && record.epoch === epoch && record.key === key) {
    if (record.started.includes(delegationId)) return null;
    // A resolved record is joined only by a late sibling of the same
    // (round, material); without material info the next round is
    // indistinguishable, so it opens a new record.
    const joinable = record.resolved ? !degenerate && record.started.length < REVIEWER_POOL_EXPECTED_MEMBERS : true;
    if (joinable) {
      return {
        codeReviewPoolRound: {
          ...record,
          started: [...record.started, delegationId],
          reviewers: reviewerKey ? { ...record.reviewers, [delegationId]: reviewerKey } : record.reviewers,
        },
      };
    }
  }
  // The pool is resolved from the effective policy of this controller, so a
  // LEARNED fixed pair needs the chat id + its delegations: without them the
  // server cannot see the pair and would silently fall back to one reviewer.
  const pool = resolveReviewerPool(input.workspaceFolder || workflow?.workspaceFolder, {
    subject: 'code',
    parentChatId: input.parentChatId,
    delegations: input.delegations,
    todoReviewerPair: input.todoReviewerPair,
  });
  // A fixed pair still being learned (`incomplete`) opens the round too: a lone
  // member's PASS must stay pending until the second member reviews, instead of
  // closing the round as if only one reviewer had been selected.
  const poolExpected = pool.active || pool.incomplete === true;
  if (!poolExpected) {
    // Switch off at round start: drop any stale record; behaviour stays legacy.
    if (!record) return legacy;
    return { ...(legacy || {}), codeReviewPoolRound: null };
  }
  const superseded = record ? [...record.superseded, ...record.started].slice(-8) : [];
  return {
    ...(legacy || {}),
    codeReviewPoolRound: {
      key,
      epoch,
      mode,
      pool: true,
      started: [delegationId],
      results: {},
      reviewers: reviewerKey ? { [delegationId]: reviewerKey } : {},
      memberships: {},
      superseded,
      resolved: '',
      degradedReason: '',
    },
  };
}

/**
 * Membership recorded on the review delegation's policy snapshot at start.
 * `outside_pool` is a reviewer that is not a member of the complete fixed pair;
 * it must never satisfy the pair's two distinct PASS results. Missing (legacy
 * rows) defaults to an eligible member so old rounds keep their semantics.
 *
 * @param {DelegationRecord | null | undefined} delegation
 * @returns {'' | 'member' | 'learning' | 'outside_pool'}
 */
function readDelegationReviewerMembership(delegation) {
  const value = String(delegation?.reviewerPolicy?.membership || '').trim().toLowerCase();
  return value === 'member' || value === 'learning' || value === 'outside_pool' ? value : '';
}

/**
 * Pool member finish: record the result and apply the counter/audit/epoch
 * effect exactly once, when the round resolves (any FAIL, or two PASS).
 *
 * @param {NonNullable<ReturnType<typeof normalizeCodeReviewPoolRound>>} record
 * @param {DelegationRecord} delegation
 * @param {Record<string, any> | null | undefined} workflow
 * @param {Record<string, unknown>} patch
 * @param {string} verdict
 * @param {string} reviewerKey raw display key (`harness/model`) for the audit reviewer
 * @returns {Record<string, unknown> | null}
 */
function buildPoolRoundFinishPatch(record, delegation, workflow, patch, verdict, reviewerKey) {
  // Late sibling of an already resolved round: its result changes nothing.
  if (record.resolved) return null;
  const id = String(delegation.id).trim();
  const results = { ...record.results, [id]: verdict === 'PASS' ? 'PASS' : verdict || 'FAIL' };
  // Distinctness uses the canonical identity so one reviewer at two efforts (or
  // via a Claude alias) is ONE identity, never a two-reviewer approval.
  const identityKey = readDelegationReviewerIdentityKey(delegation) || reviewerKey;
  const reviewers = identityKey ? { ...record.reviewers, [id]: identityKey } : { ...record.reviewers };
  const membership = readDelegationReviewerMembership(delegation);
  const memberships = membership
    ? { ...record.memberships, [id]: membership }
    : { ...record.memberships };
  const failed = Object.values(results).some((value) => value !== 'PASS');
  // A round needs two DISTINCT eligible reviewer identities. Count distinct PASS
  // identities, not delegation rows, and never let an outside-pool reviewer
  // supply the fixed pair's second PASS. A PASS with no resolvable identity is
  // counted as a PASS attempt but never as an identity, so two identity-less
  // PASSes degrade instead of fabricating a two-reviewer approval.
  const passKeys = new Set();
  let eligiblePassDelegations = 0;
  for (const [resultId, resultVerdict] of Object.entries(results)) {
    if (resultVerdict !== 'PASS') continue;
    if (memberships[resultId] === 'outside_pool') continue;
    eligiblePassDelegations += 1;
    const key = reviewers[resultId];
    if (key) passKeys.add(key);
  }
  if (!failed && passKeys.size < REVIEWER_POOL_EXPECTED_MEMBERS) {
    // Two eligible PASS results from the SAME reviewer identity: the required
    // second distinct member never arrived. Block with a durable reason instead
    // of pending forever, and never count the duplicate as approval.
    if (eligiblePassDelegations >= REVIEWER_POOL_EXPECTED_MEMBERS) {
      return {
        ...patch,
        stopReason: DELEGATION_WORKFLOW_STOP_REVIEWER_POOL_DEGRADED,
        codeReviewPoolRound: {
          ...record,
          results,
          reviewers,
          memberships,
          resolved: 'DEGRADED',
          degradedReason: REVIEWER_POOL_DEGRADED_REASON_SINGLE,
        },
      };
    }
    return { ...patch, codeReviewPoolRound: { ...record, results, reviewers, memberships } };
  }
  const nextEpoch = bumpCodeReviewClosureEpoch(workflow);
  if (!failed) {
    return {
      ...patch,
      codeReviewAuditDone: false,
      codeReviewClosureCount: 0,
      codeReviewAuditReviewer: '',
      codeReviewLastClosureRoundKey: '',
      codeReviewClosureEpoch: nextEpoch,
      codeReviewPoolRound: { ...record, results, reviewers, memberships, resolved: 'PASS', epoch: nextEpoch },
    };
  }
  if (record.mode === 'audit') {
    return {
      ...patch,
      codeReviewAuditDone: true,
      codeReviewClosureCount: 0,
      codeReviewLastClosureRoundKey: '',
      codeReviewClosureEpoch: nextEpoch,
      ...(reviewerKey ? { codeReviewAuditReviewer: reviewerKey } : {}),
      codeReviewPoolRound: { ...record, results, reviewers, memberships, resolved: 'FAIL', epoch: nextEpoch },
    };
  }
  const nextClosureCount = readCodeReviewPhaseCounters(workflow).closureCount + 1;
  patch.codeReviewClosureCount = nextClosureCount;
  patch.codeReviewLastClosureRoundKey = record.key;
  patch.codeReviewPoolRound = { ...record, results, reviewers, memberships, resolved: 'FAIL' };
  const maxClosures = readMaxCodeReviewClosures(
    workflow,
    resolveDelegationEnv(delegation.workspaceFolder || workflow?.workspaceFolder),
  );
  if (Object.values(results).includes('FAIL') && nextClosureCount >= maxClosures) {
    patch.stopReason = DELEGATION_WORKFLOW_STOP_CLOSURE_ROUNDS_EXHAUSTED;
  }
  return patch;
}

/**
 * Terminal code-review finish that should advance audit/closure counters.
 *
 * @param {Record<string, any>} delegation
 * @returns {boolean}
 */
export function isCredibleCodeReviewTerminal(delegation) {
  if (!delegation || typeof delegation !== 'object') return false;
  if (!isTerminalDelegationStatus(delegation.status)) return false;
  if (isUserCancelledDelegation(delegation)) return false;
  const role = delegationPersistedRole(delegation);
  if (isInfraDelegationOutcomeForCycle(delegation, role)) return false;
  const verdict = resolveEffectiveCodeReviewReportVerdict(delegation);
  if (!verdict || verdict === 'unspecified' || verdict === 'conflict') return false;
  return true;
}

/**
 * @param {unknown} report
 * @returns {number}
 */
function readFollowUpSectionStart(report) {
  const text = String(report || '');
  // Bracketed marker, or an unbracketed heading line ("FOLLOW_UP:", "## FOLLOW_UP", "**FOLLOW_UP**:").
  const match = text.match(/\[FOLLOW[_\s-]?UP\]|^[ \t]*(?:#{1,6}[ \t]+)?(?:\*\*)?FOLLOW[_\s-]?UP(?:\*\*)?[ \t]*(?::|$)/im);
  if (!match || match.index == null) return -1;
  return match.index;
}

/**
 * True when a STILL_OPEN line outside FOLLOW_UP blocks PASS. Only an explicit
 * P3 (and no P1/P2) on the same line is non-blocking; a missing priority is
 * treated conservatively as blocking.
 *
 * @param {string} text
 * @returns {boolean}
 */
function hasBlockingStillOpen(text) {
  return String(text || '').split('\n').some((line) => {
    if (!/\bSTILL_OPEN\b/.test(line)) return false;
    return !(/\bP3\b/.test(line) && !/\bP[12]\b/.test(line));
  });
}

/**
 * Drop only the negated status token itself ("no STILL_OPEN", "0 NEW/REGRESSION",
 * "without REGRESSIONS"). Status tokens are matched case-sensitively and lines
 * are never removed, so a real finding line ("F2 (P1) STILL_OPEN: no new test")
 * keeps its status.
 *
 * @param {string} text
 * @returns {string}
 */
function dropNegatedStatusMentions(text) {
  const token = '(?:STILL_OPEN|NEW|REGRESSIONS?)';
  const negation = new RegExp(
    `\\b(?:[Nn]o|[Nn]ot|[Nn]one|[Zz]ero|[Ww]ithout|[Nn]othing|0|[Bb]rak|[Bb]ez)\\s+${token}(?:\\s*(?:[/,]|\\bor\\b|\\band\\b)\\s*${token})*`,
    'g',
  );
  return String(text || '').replace(negation, '');
}

/**
 * Server-side closure verdict contract: non-P1 items confined to FOLLOW_UP do
 * not block PASS when every reconciled finding is FIXED.
 *
 * @param {unknown} report
 * @param {unknown} verdict
 * @returns {string}
 */
export function reconcileClosureReviewVerdict(report, verdict) {
  // The machine-readable findings block must never influence the verdict.
  const text = stripFindingsBlock(String(report || ''));
  const normalized = String(verdict || '').trim().toUpperCase();
  if (!text || (normalized !== 'PASS' && normalized !== 'FAIL')) {
    return String(verdict || '').trim() || normalized;
  }
  const followUpStart = readFollowUpSectionStart(text);
  const reconciliation = dropNegatedStatusMentions(followUpStart >= 0 ? text.slice(0, followUpStart) : text);
  if (hasBlockingStillOpen(reconciliation)) return 'FAIL';
  const blockingP1 = /(?:^|\n)\s*(?:NEW|REGRESSION)\b[^\n]*(?:\(P1\)|\bP1\b)/m.test(reconciliation);
  if (blockingP1) return 'FAIL';
  if (followUpStart >= 0) {
    const followUp = dropNegatedStatusMentions(text.slice(followUpStart));
    // FOLLOW_UP may only hold non-P1 items; an open P1 there still blocks PASS.
    if (/[^\n]*(?:\(P1\)|\bP1\b)[^\n]*\bSTILL_OPEN\b|[^\n]*\bSTILL_OPEN\b[^\n]*(?:\(P1\)|\bP1\b)/.test(followUp)) return 'FAIL';
  }
  if (normalized === 'FAIL' && followUpStart >= 0) {
    const followUp = text.slice(followUpStart);
    const hasFollowUpNonP1 = /\(P2\)|\(P3\)|non-P1/i.test(followUp);
    const mainHasOpenP1 = /(?:\(P1\)|\bP1\b)/i.test(reconciliation) && /\bSTILL_OPEN\b/.test(reconciliation);
    if (hasFollowUpNonP1 && !mainHasOpenP1) return 'PASS';
  }
  return normalized;
}

/**
 * Persisted reportVerdict for a delegation row, including closure reconciliation.
 *
 * @param {Record<string, any>} delegation
 * @param {unknown} [rawVerdict] assessDelegationReport().verdict when finishing
 * @returns {string}
 */
export function resolveEffectiveCodeReviewReportVerdict(delegation, rawVerdict = '') {
  const report = String(delegation?.report || '');
  let verdict = String(rawVerdict || delegation?.reportVerdict || '').trim()
    || parseDelegationVerdict(stripFindingsBlock(report))
    || '';
  const mode = normalizeDelegationCodeReviewMode(delegation?.reviewMode);
  if (mode === 'closure' && String(delegation?.reviewSubject || '').trim() === 'code') {
    verdict = reconcileClosureReviewVerdict(report, verdict);
  }
  return verdict;
}

/**
 * Effective closure cap after an optional resume (mirrors workflow patch).
 *
 * @param {Record<string, any> | null | undefined} workflow
 * @param {boolean} [resumeRounds]
 * @param {Record<string, string | undefined>} [env] Defaults to the workflow workspace env.
 * @returns {number}
 */
export function readEffectiveMaxCodeReviewClosures(workflow, resumeRounds = false, env = undefined) {
  const maxClosures = readMaxCodeReviewClosures(workflow, env);
  if (!resumeRounds) return maxClosures;
  const { closureCount } = readCodeReviewPhaseCounters(workflow);
  const stop = String(workflow?.stopReason || '').trim();
  if (stop !== DELEGATION_WORKFLOW_STOP_CLOSURE_ROUNDS_EXHAUSTED && closureCount < maxClosures) {
    return maxClosures;
  }
  return Math.max(maxClosures, closureCount) + CODE_REVIEW_RESUME_CLOSURE_STEP;
}

/**
 * @param {{
 *   assignment?: unknown,
 *   reviewSubject?: unknown,
 *   leafId?: unknown,
 *   workflow?: object | null,
 *   workspaceFolder?: unknown,
 *   [key: string]: any,
 * }} input
 * @returns {'' | 'audit' | 'closure'}
 */
export function resolveDelegationCodeReviewMode(input = {}) {
  if (!isDelegationCodeReviewPhaseEnabled(codeReviewEnvFor(input))) return '';
  if (String(input.assignment || '').trim() !== 'review') return '';
  if (String(input.reviewSubject || '').trim() !== 'code') return '';
  if (!String(input.leafId || '').trim()) return '';
  const { auditDone } = readCodeReviewPhaseCounters(input.workflow);
  return auditDone ? 'closure' : 'audit';
}

/**
 * @param {{
 *   assignment?: unknown,
 *   reviewSubject?: unknown,
 *   leafId?: unknown,
 *   workflow?: object | null,
 *   workspaceFolder?: unknown,
 *   resumeRounds?: unknown,
 *   resume_rounds?: unknown,
 *   [key: string]: any,
 * }} input
 * @returns {{ ok: true, mode: '' | 'audit' | 'closure' } | { ok: false, status: number, code: string, error: string, mode: '' | 'audit' | 'closure' }}
 */
export function inspectDelegationCodeReviewStart(input = {}) {
  const mode = resolveDelegationCodeReviewMode(input);
  if (!mode) return { ok: true, mode: '' };
  const resumeRounds = input.resumeRounds === true || input.resume_rounds === true;
  const stop = String(input.workflow?.stopReason || '').trim();
  if (stop === DELEGATION_WORKFLOW_STOP_CLOSURE_ROUNDS_EXHAUSTED && !resumeRounds) {
    return {
      ok: false,
      status: 409,
      code: 'workflow_stopped',
      error: `Workflow is stopped (${DELEGATION_WORKFLOW_STOP_CLOSURE_ROUNDS_EXHAUSTED}). Pass resume_rounds on workflow_update to continue.`,
      mode,
    };
  }
  if (stop === DELEGATION_WORKFLOW_STOP_REVIEWER_POOL_DEGRADED && !resumeRounds) {
    return {
      ok: false,
      status: 409,
      code: DELEGATION_WORKFLOW_STOP_REVIEWER_POOL_DEGRADED,
      error: `Code review is blocked (${DELEGATION_WORKFLOW_STOP_REVIEWER_POOL_DEGRADED}): the fixed pair never got a second distinct reviewer, so the single-reviewer round was not approved. Restore reviewer eligibility or pass resume_rounds on workflow_update to retry.`,
      mode,
    };
  }
  const { closureCount } = readCodeReviewPhaseCounters(input.workflow);
  const maxClosures = readEffectiveMaxCodeReviewClosures(input.workflow, resumeRounds, codeReviewEnvFor(input));
  if (mode === 'closure' && maxClosures >= 0 && closureCount >= maxClosures && !resumeRounds) {
    return {
      ok: false,
      status: 409,
      code: 'closure_rounds_exhausted',
      error: `Code review closure cap reached (${closureCount}/${maxClosures}). Pass resume_rounds on workflow_update to continue.`,
      mode,
    };
  }
  return { ok: true, mode };
}

/**
 * @param {Record<string, any>} delegation
 * @param {Record<string, any> | null | undefined} [workflow]
 * @returns {Record<string, unknown> | null}
 */
export function buildCodeReviewWorkflowPatchOnFinish(delegation, workflow = null) {
  if (!delegation || typeof delegation !== 'object') return null;
  const mode = normalizeDelegationCodeReviewMode(delegation.reviewMode);
  if (!mode) return null;
  if (String(delegation.reviewSubject || '').trim() !== 'code') return null;
  if (!isTerminalDelegationStatus(delegation.status)) return null;
  const leafId = String(delegation.leafId || delegation.leaf_id || '').trim();
  if (!leafId) return null;
  if (!isCredibleCodeReviewTerminal(delegation)) return null;
  const verdict = resolveEffectiveCodeReviewReportVerdict(delegation);
  const reviewerKey = readDelegationExecutorKey(delegation);
  /** @type {Record<string, unknown>} */
  const patch = {
    parentChatId: delegationController(delegation),
    leafId,
    lastReviewer: reviewerKey || undefined,
  };
  const poolRecord = findPoolRoundForDelegation(workflow, delegation.id);
  if (poolRecord) return buildPoolRoundFinishPatch(poolRecord, delegation, workflow, patch, verdict, reviewerKey);
  if (verdict === 'PASS') {
    patch.codeReviewAuditDone = false;
    patch.codeReviewClosureCount = 0;
    patch.codeReviewAuditReviewer = '';
    patch.codeReviewLastClosureRoundKey = '';
    patch.codeReviewClosureEpoch = bumpCodeReviewClosureEpoch(workflow);
    return patch;
  }
  if (mode === 'audit') {
    patch.codeReviewAuditDone = true;
    patch.codeReviewClosureCount = 0;
    patch.codeReviewLastClosureRoundKey = '';
    patch.codeReviewClosureEpoch = bumpCodeReviewClosureEpoch(workflow);
    if (reviewerKey) patch.codeReviewAuditReviewer = reviewerKey;
    return patch;
  }
  const roundKey = buildCodeReviewClosureRoundKey(workflow, delegation);
  const priorRoundKey = String(workflow?.codeReviewLastClosureRoundKey || '').trim();
  if (priorRoundKey && priorRoundKey === roundKey) {
    return null;
  }
  const counters = readCodeReviewPhaseCounters(workflow);
  const nextClosureCount = counters.closureCount + 1;
  patch.codeReviewClosureCount = nextClosureCount;
  patch.codeReviewLastClosureRoundKey = roundKey;
  if (verdict === 'FAIL') {
    const maxClosures = readMaxCodeReviewClosures(
      workflow,
      resolveDelegationEnv(delegation.workspaceFolder || workflow?.workspaceFolder),
    );
    if (nextClosureCount >= maxClosures) {
      patch.stopReason = DELEGATION_WORKFLOW_STOP_CLOSURE_ROUNDS_EXHAUSTED;
    }
  }
  return patch;
}

/**
 * Request for one structured findings block before the TASK/VERDICT lines.
 * Empty when the feature flag is off, so legacy prompts stay byte-identical.
 *
 * @param {Record<string, string | undefined>} env
 * @param {{ useKeys?: boolean }} [options]
 * @returns {string}
 */
function buildFindingsBlockRequest(env, options = {}) {
  if (!isReviewFindingsBlockEnabled(env)) return '';
  return [
    '[FINDINGS BLOCK]',
    'Before the final TASK/VERDICT lines, emit exactly one fenced ```findings-json block with one object per finding (new findings and prior findings you re-checked). The prose report stays authoritative; the block is machine-readable metadata only.',
    `Fields: id, status (NEW | FIXED | STILL_OPEN | REGRESSION | OUT_OF_SCOPE | FOLLOW_UP), priority (P1|P2|P3), category (${REVIEW_FINDING_CATEGORIES.join(' | ')}), files (array of paths), summary.`,
    options.useKeys ? 'For prior findings use the canonical key from [FINDING KEYS] as id.' : '',
    'Example:',
    buildFindingsBlockExample(),
  ].filter(Boolean).join('\n');
}

/**
 * Acceptance checks that cannot run in the leaf material (a UI smoke while the
 * app serves the main checkout, a real browser or device, a human step) must
 * not hold a leaf in a review loop it can never pass.
 */
const POST_INTEGRATION_RULE = 'A check that needs the running app (served from the main checkout, not this leaf), a real browser or device, or a human step is POST_INTEGRATION: record it as FOLLOW_UP with priority P3 and a summary starting "POST_INTEGRATION:" (this also reclassifies such a prior finding); it never changes VERDICT.';

/**
 * @param {unknown} acceptanceText
 * @param {{ env?: Record<string, string | undefined> }} [options]
 * @returns {string}
 */
export function buildAuditReviewPromptBlock(acceptanceText, options = {}) {
  const acceptance = String(acceptanceText || '').trim();
  return [
    '[CODE REVIEW AUDIT]',
    'This is the first code review of this leaf. Perform a full scoped audit against the leaf acceptance criteria below.',
    'Record every in-scope finding with a stable ID (for example F1, F2) and a priority (P1 blocking, P2/P3 non-blocking).',
    'Mark observations outside this leaf scope as OUT_OF_SCOPE; they must not change your VERDICT.',
    POST_INTEGRATION_RULE,
    'Do not perform a closure-only pass; inspect the implementation and tests needed to judge the leaf criteria.',
    acceptance ? `[LEAF ACCEPTANCE CRITERIA]\n${acceptance}` : '',
    'Tell the orchestrator to create separate todos for any OUT_OF_SCOPE follow-ups instead of fixing them in this leaf.',
    buildFindingsBlockRequest(options.env || process.env),
  ].filter(Boolean).join('\n');
}

/**
 * @param {Record<string, any> | null | undefined} workflow
 * @param {unknown} [extraFindingsText]
 * @param {{ env?: Record<string, string | undefined>, ledgerFindings?: Record<string, any>[] }} [options]
 * @returns {string}
 */
export function buildClosureReviewPromptBlock(workflow, extraFindingsText = '', options = {}) {
  const env = options.env || process.env;
  const enabled = isReviewFindingsBlockEnabled(env);
  const keysTable = enabled ? buildFindingKeysTable(options.ledgerFindings) : '';
  const open = [
    stripFindingsBlock(String(workflow?.openFindingsText || workflow?.findingsText || '')).trim(),
    stripFindingsBlock(String(extraFindingsText || '')).trim(),
  ].filter(Boolean).join('\n\n');
  let openBlock = open
    ? ['[OPEN FINDINGS]', open].join('\n')
    : 'No open findings were recorded for this closure pass. Verify only regressions introduced by the fix; do not run a fresh full audit of the whole leaf.';
  if (keysTable) openBlock = open ? `${openBlock}\n\n${keysTable}` : keysTable;
  return [
    '[CODE REVIEW CLOSURE]',
    'This is a closure review after a fix. Do not run a fresh full audit of the whole leaf.',
    'Work only from the open findings table below: for each prior finding state FIXED or STILL_OPEN with file/test evidence.',
    'Re-check regressions introduced by the fix. New findings block VERDICT: PASS only when they are P1 or a regression caused by the fix.',
    'Other new findings belong in a FOLLOW_UP section and must not change VERDICT when all audit findings are FIXED.',
    'Record a non-blocking P3 as FOLLOW_UP, not STILL_OPEN; a STILL_OPEN P1/P2 (or STILL_OPEN with no priority) forces VERDICT: FAIL.',
    POST_INTEGRATION_RULE,
    'Tell the orchestrator to create separate todos for FOLLOW_UP and OUT_OF_SCOPE items instead of expanding this leaf.',
    openBlock,
    buildFindingsBlockRequest(env, { useKeys: Boolean(keysTable) }),
  ].filter(Boolean).join('\n');
}

/**
 * @param {string} auditReviewerKey
 * @returns {{ key: string, harness: string, model: string } | null}
 */
export function parseAuditReviewerStickyKey(auditReviewerKey) {
  const raw = String(auditReviewerKey || '').trim();
  if (!raw || !raw.includes('/')) return null;
  const slash = raw.indexOf('/');
  const harness = raw.slice(0, slash).trim().toLowerCase();
  const model = raw.slice(slash + 1).trim();
  if (!harness || !model) return null;
  return { key: `${harness}/${model}`, harness, model };
}

export const REVIEWER_PAIR_UNSATISFIABLE_CODE = 'reviewer_pair_unsatisfiable';

/**
 * Early check at review start for a complete fixed pair: can two distinct
 * canonical identities still be obtained? `candidatesFor` is only called when
 * the members alone do not give two (stand-ins are a fallback). The start is
 * refused only when this reviewer's identity already started in the same open
 * round; the first reviewer of a round starts with a warning.
 *
 * @param {{
 *   workflow: Record<string, any> | null | undefined,
 *   members: Array<{ harness?: unknown, model?: unknown }>,
 *   hardExcluded: Array<{ harness?: unknown, model?: unknown }>,
 *   isStartable: (member: { harness?: unknown, model?: unknown }) => boolean,
 *   candidatesFor: () => Array<{ harness?: unknown, model?: unknown }>,
 *   reviewer: { transport?: unknown, model?: unknown },
 * }} input
 * @returns {{ satisfiable: boolean, refuse: boolean, roundKey: string, missing: string, reason: string, evaluation: ReturnType<typeof evaluateReviewerPairSatisfiability> }}
 */
export function evaluateReviewerPairStartGate(input) {
  const members = input.members.map((member) => ({
    harness: member.harness,
    model: member.model,
    startable: input.isStartable(member) !== false,
  }));
  let evaluation = evaluateReviewerPairSatisfiability({ members, hardExcluded: input.hardExcluded, candidates: [] });
  if (!evaluation.satisfiable) {
    let candidates = [];
    try { candidates = input.candidatesFor() || []; } catch { candidates = []; }
    evaluation = evaluateReviewerPairSatisfiability({ members, hardExcluded: input.hardExcluded, candidates });
  }
  const roundKey = buildCodeReviewClosureRoundKey(input.workflow);
  if (evaluation.satisfiable) {
    return { satisfiable: true, refuse: false, roundKey, missing: '', reason: '', evaluation };
  }
  const gone = evaluation.missing[0];
  const missing = gone ? `${gone.harness}/${gone.model}` : 'a second distinct reviewer';
  const reasons = {
    excluded: 'is the implementer or orchestrator (independence)',
    unstartable: 'cannot be started (not an enabled review favorite)',
    same_identity: 'is the same harness and base model as the other member (effort is ignored)',
  };
  const reason = gone ? reasons[gone.reason] : 'no other eligible reviewer exists';
  const record = normalizeCodeReviewPoolRound(input.workflow?.codeReviewPoolRound);
  const own = canonicalReviewerIdentity(String(input.reviewer?.transport || '').trim().toLowerCase(), String(input.reviewer?.model || '').trim());
  const startedInRound = Boolean(record && !record.resolved
    && record.epoch === readCodeReviewClosureEpoch(input.workflow)
    && record.key === roundKey
    && Object.values(record.reviewers || {}).includes(own));
  return { satisfiable: false, refuse: startedInRound, roundKey, missing, reason, evaluation };
}

/**
 * Delegation workflow cycles, acceptance evidence, and cost-per-accepted metrics.
 */

/** @typedef {import('./shared-types/index.js').DelegationRecord} DelegationRecord */
/** @typedef {((range?: {from?: string, to?: string}) => any) & { isSharedUsageReader?: boolean, select?: (range: {from?: string, to?: string}, delegationIds: Set<string>, chatIds: Set<string>) => Record<string, any>[] }} SharedUsageReader */

import { delegationController } from './delegation-control.js';
import { resolveDelegationRecordVerdict } from './delegation-verdict.js';
import { isTerminalDelegationStatus } from './delegation-status.js';
import {
  delegationCycleRole,
  isInfraDelegationOutcomeForCycle,
  isUserCancelledDelegation,
} from './delegation-cycle-classify.js';
import {
  MODEL_PICK_REQUIRE_VERIFY_FOR_ACCEPTANCE,
  MODEL_PICK_USAGE_WINDOW_MS,
} from './model-pick-policy.js';
import { readUsageEvents } from './persist/usage-persist.js';
import { isHumanDelegationAckActor } from './delegation-ack-actor.js';

/**
 * @param {DelegationRecord} row
 * @returns {[number, number] | null} [start, end] in ms, or null without a usable range
 */
function readInterval(row) {
  const start = Date.parse(String(row?.startedAt || row?.createdAt || ''));
  const end = Date.parse(String(row?.finishedAt || row?.lastTransitionAt || ''));
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return [start, end];
}

/**
 * Wall time of a cycle: the length of the union of disjoint job intervals
 * (spec allows span min→max or this union; we use the union). A sequential
 * implement→review adds up (10 + 5 = 15 min); parallel overlapping reviews count
 * once; idle gaps between jobs (e.g. implement then review an hour later) are
 * not counted — unlike a single min-start→max-end span.
 *
 * @param {Record<string, any>[]} rows
 * @returns {number}
 */
export function unionWallMs(rows) {
  const intervals = rows.map(readInterval).filter(Boolean).sort((a, b) => a[0] - b[0]);
  let total = 0;
  let curStart = 0;
  let curEnd = 0;
  let open = false;
  for (const [start, end] of intervals) {
    if (!open) {
      curStart = start;
      curEnd = end;
      open = true;
    } else if (start <= curEnd) {
      curEnd = Math.max(curEnd, end);
    } else {
      total += curEnd - curStart;
      curStart = start;
      curEnd = end;
    }
  }
  if (open) total += curEnd - curStart;
  return total;
}

/**
 * @param {Record<string, any>[]} rows
 * @returns {Record<string, any>[]}
 */
function sortRows(rows) {
  return [...rows].sort(
    (left, right) => Date.parse(String(left?.createdAt || '')) - Date.parse(String(right?.createdAt || '')),
  );
}

/**
 * @param {Record<string, any>} row
 * @returns {string}
 */
function cycleCohortKey(row) {
  const parent = String(delegationController(row) || '').trim();
  const leaf = String(row?.leafId || '').trim();
  return `${parent}\0${leaf}`;
}

/**
 * Build implement/fix→review cycles on one sorted row list (single cohort).
 *
 * @param {Record<string, any>[]} rows
 * @param {boolean} includeOpen
 * @returns {Record<string, any>[]}
 */
function buildDelegationQualityCyclesForRows(rows, includeOpen) {
  /** @type {Record<string, any>[]} */
  const cycles = [];
  /** @type {Record<string, any> | null} */
  let openImplement = /** @type {Record<string, any>} */ (null);
  /** @type {'implement' | 'fix'} */
  let openRole = 'implement';
  /** @type {Record<string, any>[]} */
  let openReviews = [];
  const closeCycle = () => {
    if (!openImplement) return;
    const closed = isTerminalDelegationStatus(openImplement.status)
      && openReviews.every((/** @type {Record<string, any>} */ row) => isTerminalDelegationStatus(row?.status));
    cycles.push({
      implement: openImplement,
      implementRole: openRole,
      reviews: openReviews.slice(),
      closed,
      openedAt: String(openImplement.createdAt || ''),
      closedAt: closed && openReviews.length > 0
        ? String(openReviews[openReviews.length - 1]?.finishedAt || openReviews[openReviews.length - 1]?.createdAt || '')
        : String(openImplement.finishedAt || openImplement.createdAt || ''),
    });
    openImplement = null;
    openReviews = [];
    openRole = 'implement';
  };
  for (const row of rows) {
    const role = delegationCycleRole(row);
    if (role === 'implement' || role === 'fix') {
      closeCycle();
      openImplement = row;
      openRole = role;
      openReviews = [];
      continue;
    }
    if (role === 'review' && openImplement) {
      openReviews.push(row);
    }
  }
  closeCycle();
  return cycles.filter((/** @type {Record<string, any>} */ cycle) => includeOpen || cycle.closed);
}

/**
 * Build implement/fix→review cycles for one parent chat cohort.
 *
 * A cycle opens on an `implement`/`fix` job and collects the following review
 * fanout until the next implement/fix. `closed` is true only when the opener
 * and every collected review are terminal; running cycles are returned only
 * with `includeOpen: true` so their accrued usage stays visible without joining
 * the closed denominator.
 *
 * When `parentChatId` is omitted, rows are partitioned by `(parentChatId, leafId)`
 * so reviews from another leaf or chat never attach to a foreign implement.
 *
 * @param {{
 *   rows?: object[],
 *   parentChatId?: string,
 *   leafId?: string,
 *   includeOpen?: boolean,
 *   requireVerify?: boolean,
 *   now?: number,
 * }} [input]
 * @returns {Record<string, any>[]}
 */
export function buildDelegationQualityCycles(input = {}) {
  const parentChatId = String(input.parentChatId || '').trim();
  const leafId = String(input.leafId || '').trim();
  const includeOpen = input.includeOpen === true;
  const requireVerify = typeof input.requireVerify === 'boolean'
    ? input.requireVerify
    : MODEL_PICK_REQUIRE_VERIFY_FOR_ACCEPTANCE;
  const filtered = (Array.isArray(input.rows) ? input.rows : [])
    .filter((row) => !parentChatId || String(delegationController(row) || '').trim() === parentChatId)
    .filter((/** @type {Record<string, any>} */ row) => !leafId || String(row?.leafId || '').trim() === leafId);
  /** @type {Record<string, any>[][]} */
  const cohorts = [];
  if (parentChatId) {
    cohorts.push(sortRows(filtered));
  } else {
    /** @type {Map<string, Record<string, any>[]>} */
    const byCohort = new Map();
    for (const row of filtered) {
      const key = cycleCohortKey(row);
      if (!byCohort.has(key)) byCohort.set(key, []);
      byCohort.get(key).push(row);
    }
    for (const group of byCohort.values()) {
      cohorts.push(sortRows(group));
    }
  }
  /** @type {Record<string, any>[]} */
  const rawCycles = [];
  for (const cohortRows of cohorts) {
    rawCycles.push(...buildDelegationQualityCyclesForRows(cohortRows, includeOpen));
  }
  return rawCycles.map((cycle, index) => enrichDelegationCycle(cycle, index, { requireVerify }));
}

/**
 * @param {Record<string, any>} cycle
 * @param {number} index
 * @param {{ requireVerify?: boolean }} [options]
 * @returns {Record<string, any>}
 */
function enrichDelegationCycle(cycle, index, options = {}) {
  const implement = cycle.implement;
  const implementRole = cycle.implementRole || 'implement';
  const reviews = Array.isArray(cycle.reviews) ? cycle.reviews : [];
  const requireVerify = options.requireVerify === true;
  const reviewStatus = (row) => String(row?.status || '').trim().toLowerCase();
  const verdictOf = (row) => resolveDelegationRecordVerdict(row);
  // A review only counts as a credible verdict when it completed without an
  // infra failure; cancelled/infra/conflict/unspecified siblings are not usable.
  const credibleReview = (row) => isTerminalDelegationStatus(row?.status)
    && !isUserCancelledDelegation(row)
    && !isInfraDelegationOutcomeForCycle(row, 'review');
  const usable = reviews
    .filter(credibleReview)
    .map(verdictOf)
    .filter((verdict) => verdict === 'PASS' || verdict === 'FAIL' || verdict === 'BLOCKED');
  const everyReviewPass = reviews.length > 0
    && reviews.every((row) => credibleReview(row) && verdictOf(row) === 'PASS');
  const verifyStatusOf = (row) => (row?.verifyResult ? String(row.verifyResult.status || '').trim().toLowerCase() : '');
  // A review whose executor cannot run the host runner owes an explicit
  // `delegation_verify` (`verifyRequired` captured at start from the effective
  // `review_can_run_tests` trait). A PASS with no hard verify cannot accept.
  const verifyRequiredOf = (row) => row?.verifyRequired === true
    || (row?.verifyRequired === undefined && row?.reviewCanRunTests === false);
  const verifyBlocked = reviews.some((row) => {
    const status = verifyStatusOf(row);
    if (status) return status !== 'passed';
    return requireVerify || verifyRequiredOf(row);
  });
  const verifyAny = reviews.some((row) => row?.verifyResult != null);
  const verifyRequiredAny = reviews.some((row) => verifyRequiredOf(row));
  const verifyPassed = !verifyBlocked && (verifyAny || !requireVerify);
  const technicalSuccess = reviewStatus(implement) === 'completed'
    && !isUserCancelledDelegation(implement)
    && !isInfraDelegationOutcomeForCycle(implement, implementRole);
  // Acceptance needs a technically successful implementation, every final
  // sibling review PASS, and verify per policy.
  const acceptedByReview = technicalSuccess && everyReviewPass && !verifyBlocked;
  // `unreviewed` means no review job at all. A review that ran but produced no
  // credible verdict (infra, unparseable report) leaves the cycle undecided
  // instead of masquerading as "no review".
  const unreviewed = reviews.length === 0;
  const mixedSiblings = usable.some((verdict) => verdict === 'FAIL' || verdict === 'BLOCKED');
  let qualityOutcome = 'undecided';
  if (unreviewed) qualityOutcome = 'unreviewed';
  else if (acceptedByReview) qualityOutcome = 'accepted-by-review';
  else if (mixedSiblings) qualityOutcome = 'rejected-by-review';
  const infra = isInfraDelegationOutcomeForCycle(implement, implementRole)
    || reviews.some((row) => isInfraDelegationOutcomeForCycle(row, 'review'));
  const cancelled = isUserCancelledDelegation(implement) || reviews.some((row) => isUserCancelledDelegation(row));
  let runClass = 'quality';
  if (cancelled) runClass = 'cancel';
  else if (infra) runClass = 'infra';
  // Manual acceptance is an explicit human accept (`reason: 'accepted'`, actor
  // `human`) on a completed job. A plain ack (`reviewed`, `open_child`,
  // failed/interrupted attention) only dismisses a card, and an agent/MCP/widget
  // acceptance is not a human decision (`docs/todo-review-contract.md` §7.5).
  const acknowledgedJobs = [implement, ...reviews].filter((row) => (
    String(row?.acknowledgedAt || '').trim()
    && String(row?.acknowledgedReason || '').trim().toLowerCase() === 'accepted'
    && isHumanDelegationAckActor(row?.acknowledgedActor)
    && reviewStatus(row) === 'completed'
  ));
  const manualAccepted = acknowledgedJobs.length > 0;
  const manualAcceptedAt = acknowledgedJobs
    .map((row) => String(row?.acknowledgedAt || '').trim())
    .filter(Boolean)
    .sort()[0] || '';
  const wallMs = unionWallMs([implement, ...reviews]);
  const jobIds = [String(implement?.id || ''), ...reviews.map((row) => String(row?.id || ''))].filter(Boolean);
  const childChatIds = [String(implement?.childChatId || ''), ...reviews.map((row) => String(row?.childChatId || ''))].filter(Boolean);
  const closed = cycle.closed !== false;
  const parentChatId = String(delegationController(implement) || '').trim();
  const leafId = String(implement?.leafId || '').trim();
  // The task revision that was reviewed: plan revision/hash for a plan job,
  // the task-text hash otherwise.
  const taskRevision = String(implement?.planHash || implement?.sourceHash || '').trim();
  return {
    cycleIndex: index,
    parentChatId,
    leafId,
    workflowId: `${parentChatId}:${leafId || 'chat'}`,
    workflowTaskRevision: taskRevision,
    planRevision: Number(implement?.planRevision) || 0,
    qualityOutcome,
    decided: acceptedByReview || qualityOutcome === 'rejected-by-review',
    runClass,
    acceptedByReview,
    manualAccepted,
    manualAcceptedAt,
    manualAcceptedJobIds: acknowledgedJobs.map((row) => String(row?.id || '')).filter(Boolean),
    unreviewed,
    technicalSuccess,
    taskOutcome: String(implement?.taskOutcome || 'unspecified'),
    reviewVerdicts: usable,
    verifyPassed: verifyAny || requireVerify || verifyRequiredAny ? verifyPassed : null,
    implementRole: implementRole === 'fix' ? 'fix' : 'implement',
    closed,
    openedAt: String(cycle.openedAt || ''),
    wallTimeMs: wallMs,
    jobIds,
    childChatIds,
    implementId: String(implement?.id || ''),
  };
}

/**
 * Ledger read without per-event copies: the cost reports only read fields.
 *
 * @param {{ from?: string, to?: string }} range
 */
export function readSharedUsageEvents(range) {
  return readUsageEvents({ ...range, shared: true });
}

/**
 * Usage reader that reads the ledger once and hands the same rows to every
 * cohort of one report. Each read parses and checksums the whole window
 * (seconds on a busy week); a per-leaf report used to repeat it per leaf and
 * blocked the event loop for minutes. A failed read is remembered too, so it
 * is not retried per cohort.
 *
 * @param {Function | SharedUsageReader} [reader]
 * @returns {SharedUsageReader}
 */
export function createSharedUsageReader(reader = readSharedUsageEvents) {
  const source = /** @type {SharedUsageReader} */ (reader);
  if (source.isSharedUsageReader === true) return source;
  /** @type {{ key: string, events?: any, error?: unknown } | null} */
  let cached = null;
  /** @type {Map<string, Record<string, any>[]> | null} */
  let byDelegationId = null;
  /** @type {Map<string, Record<string, any>[]> | null} */
  let byChatId = null;
  const shared = /** @type {SharedUsageReader} */ ((/** @type {{ from?: string, to?: string }} */ range = {}) => {
    const key = `${range?.from || ''}|${range?.to || ''}`;
    if (!cached || cached.key !== key) {
      try {
        cached = { key, events: source(range) };
        byDelegationId = null;
        byChatId = null;
      } catch (error) {
        cached = { key, error };
        byDelegationId = null;
        byChatId = null;
      }
    }
    if (cached.error) throw cached.error;
    return cached.events;
  });
  Object.defineProperty(shared, 'isSharedUsageReader', { value: true });
  shared.select = (range, delegationIds, chatIds) => {
    const events = shared(range);
    if (!byDelegationId || !byChatId) {
      byDelegationId = new Map();
      byChatId = new Map();
      for (const event of Array.isArray(events) ? events : []) {
        if (!event || typeof event !== 'object') continue;
        const delegationId = String(event.delegationId || '').trim();
        const chatId = String(event.chatId || '').trim();
        if (delegationId) {
          if (!byDelegationId.has(delegationId)) byDelegationId.set(delegationId, []);
          byDelegationId.get(delegationId).push(event);
        }
        if (chatId) {
          if (!byChatId.has(chatId)) byChatId.set(chatId, []);
          byChatId.get(chatId).push(event);
        }
      }
    }
    const selected = new Set();
    for (const id of delegationIds || []) {
      for (const event of byDelegationId.get(id) || []) selected.add(event);
    }
    for (const id of chatIds || []) {
      for (const event of byChatId.get(id) || []) selected.add(event);
    }
    return [...selected];
  };
  return shared;
}

/**
 * @param {Record<string, any>[]} cycles
 * @param {{ now?: number, readUsageEvents?: Function }} [input]
 * @returns {{
 *   acceptedCount: number,
 *   manualAcceptedCount: number,
 *   rejectedCount: number,
 *   closedCycleCount: number,
 *   openCycleCount: number,
 *   undecidedCount: number,
 *   unreviewedCount: number,
 *   totalCostUsd: number | null,
 *   partialCostUsd: number,
 *   pricedEventShare: number | null,
 *   unknownUsageEventCount: number,
 *   subscriptionUsageEventCount: number,
 *   openCyclePartialCostUsd: number,
 *   openCyclePricedEventShare: number | null,
 *   effectiveCostPerAcceptedUsd: number | null,
 *   denominators: object,
 * }}
 */
export function summarizeDelegationCycleCostMetrics(cycles, input = {}) {
  const list = Array.isArray(cycles) ? cycles.filter(Boolean) : [];
  const closed = list.filter((row) => row?.closed === true);
  const open = list.filter((row) => row?.closed !== true);
  const accepted = closed.filter((row) => row.acceptedByReview === true);
  const manualAccepted = closed.filter((row) => row.manualAccepted === true);
  const rejected = closed.filter((row) => row.qualityOutcome === 'rejected-by-review');
  const undecided = closed.filter((row) => row.qualityOutcome === 'undecided').length;
  const unreviewed = closed.filter((row) => row.unreviewed === true).length;
  const shared = { ...input, now: Number.isFinite(Number(input.now)) ? Number(input.now) : Date.now(), readUsageEvents: createSharedUsageReader(typeof input.readUsageEvents === 'function' ? input.readUsageEvents : readSharedUsageEvents) };
  const closedUsage = sumCycleCohortUsage(closed, shared);
  const openUsage = sumCycleCohortUsage(open, shared);
  // Effective cost only divides the closed cohort's priced USD by accepted
  // cycles; running cycles stay visible through `openCyclePartialCostUsd` but
  // never join this denominator.
  const effectiveCostPerAcceptedUsd = accepted.length > 0 && closedUsage.totalCostUsd != null
    ? Number((closedUsage.totalCostUsd / accepted.length).toFixed(6))
    : null;
  return {
    acceptedCount: accepted.length,
    manualAcceptedCount: manualAccepted.length,
    rejectedCount: rejected.length,
    closedCycleCount: closed.length,
    openCycleCount: open.length,
    undecidedCount: undecided,
    unreviewedCount: unreviewed,
    totalCostUsd: closedUsage.totalCostUsd,
    partialCostUsd: closedUsage.partialCostUsd,
    pricedEventShare: closedUsage.pricedEventShare,
    pricedCycleCount: closedUsage.pricedCycleCount,
    pricedCycleShare: closedUsage.pricedCycleShare,
    usageRangeTruncated: closedUsage.usageRangeTruncated === true || openUsage.usageRangeTruncated === true,
    usageWindowMs: MODEL_PICK_USAGE_WINDOW_MS,
    unknownUsageEventCount: closedUsage.unknownEvents,
    subscriptionUsageEventCount: closedUsage.subscriptionEvents,
    openCyclePartialCostUsd: openUsage.partialCostUsd,
    openCyclePricedEventShare: openUsage.pricedEventShare,
    effectiveCostPerAcceptedUsd,
    denominators: {
      closedCycles: closed.length,
      openCycles: open.length,
      acceptedByReview: accepted.length,
      manualAccepted: manualAccepted.length,
      rejectedByReview: rejected.length,
      unreviewed,
      pricedEvents: closedUsage.pricedEvents,
      totalEvents: closedUsage.totalEvents,
      unknownUsageEvents: closedUsage.unknownEvents,
      subscriptionUsageEvents: closedUsage.subscriptionEvents,
    },
  };
}

/**
 * Sums the priced usage ledger over one cohort of cycles. Exported so the
 * per-leaf loop read-model (`lib/delegation-loop-report.js`) can cost a single
 * leaf without duplicating the window/billing-class rules.
 *
 * @param {Record<string, any>[]} cycles
 * @param {{ now?: number, readUsageEvents?: Function }} [input]
 * @returns {{
 *   totalCostUsd: number | null,
 *   partialCostUsd: number,
 *   pricedEvents: number,
 *   totalEvents: number,
 *   unknownEvents: number,
 *   subscriptionEvents: number,
 *   pricedEventShare: number | null,
 * }}
 */
export function sumCycleCohortUsage(cycles, input = {}) {
  const empty = {
    totalCostUsd: null,
    partialCostUsd: 0,
    pricedEvents: 0,
    totalEvents: 0,
    unknownEvents: 0,
    subscriptionEvents: 0,
    pricedEventShare: null,
    pricedCycleCount: 0,
    pricedCycleShare: cycles.length > 0 ? 0 : null,
    usageRangeTruncated: false,
  };
  const now = Number.isFinite(Number(input.now)) ? Number(input.now) : Date.now();
  const delegationIds = new Set();
  const childChatIds = new Set();
  /** @type {Map<string, number>} */
  const cycleByKey = new Map();
  cycles.forEach((cycle, index) => {
    for (const id of cycle.jobIds || []) {
      delegationIds.add(id);
      cycleByKey.set(`d:${id}`, index);
    }
    for (const id of cycle.childChatIds || []) {
      childChatIds.add(id);
      cycleByKey.set(`c:${id}`, index);
    }
  });
  if (delegationIds.size === 0 && childChatIds.size === 0) return empty;
  const reader = /** @type {SharedUsageReader} */ (
    typeof input.readUsageEvents === 'function' ? input.readUsageEvents : readUsageEvents
  );
  let events = [];
  try {
    const range = {
      from: new Date(now - MODEL_PICK_USAGE_WINDOW_MS).toISOString(),
      to: new Date(now).toISOString(),
    };
    events = typeof reader.select === 'function'
      ? reader.select(range, delegationIds, childChatIds)
      : reader(range);
  } catch {
    return empty;
  }
  let partialCostUsd = 0;
  let pricedEvents = 0;
  let totalEvents = 0;
  let unknownEvents = 0;
  let subscriptionEvents = 0;
  const pricedCycles = new Set();
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || typeof event !== 'object') continue;
    if (String(event.eventType || '') === 'run') continue;
    const delegationId = String(event.delegationId || '').trim();
    const chatId = String(event.chatId || '').trim();
    const matchKey = delegationId && delegationIds.has(delegationId)
      ? `d:${delegationId}`
      : (chatId && childChatIds.has(chatId) ? `c:${chatId}` : '');
    if (!matchKey) continue;
    totalEvents += 1;
    const usdValue = Number(event.usd);
    const billingClass = String(event.billingClass || event.billing_class || '').trim().toLowerCase();
    if (billingClass === 'unknown') {
      unknownEvents += 1;
      continue;
    }
    if (billingClass === 'subscription_quota') {
      subscriptionEvents += 1;
      continue;
    }
    if (!Number.isFinite(usdValue) || usdValue <= 0) continue;
    pricedEvents += 1;
    partialCostUsd += usdValue;
    if (cycleByKey.has(matchKey)) pricedCycles.add(cycleByKey.get(matchKey));
  }
  const pricedEventShare = totalEvents > 0 ? pricedEvents / totalEvents : null;
  // The cohort is summed over a bounded window; a cycle opened before it only
  // has a partial sum, which the caller must be able to see.
  const windowStart = now - MODEL_PICK_USAGE_WINDOW_MS;
  const usageRangeTruncated = cycles.some((cycle) => {
    const opened = Date.parse(String(cycle?.openedAt || ''));
    return Number.isFinite(opened) && opened < windowStart;
  });
  return {
    usageRangeTruncated,
    totalCostUsd: pricedEvents > 0 ? Number(partialCostUsd.toFixed(6)) : null,
    partialCostUsd: Number(partialCostUsd.toFixed(6)),
    pricedEvents,
    totalEvents,
    unknownEvents,
    subscriptionEvents,
    pricedEventShare: pricedEventShare == null ? null : Number(pricedEventShare.toFixed(4)),
    pricedCycleCount: pricedCycles.size,
    pricedCycleShare: cycles.length > 0 ? Number((pricedCycles.size / cycles.length).toFixed(4)) : null,
  };
}

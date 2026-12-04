/**
 * Shared-tree worktree integration: pure eligibility helpers.
 *
 * In shared-tree worktree mode every leaf of a tree works inside the tree
 * worktree owned by the tree root (the todo that owns the worktree record).
 * A leaf that passes review becomes `done` without an integration result of its
 * own; its work waits in the tree worktree until the root is integrated. The
 * Watcher tick prepares and auto-integrates such a root only when every leaf is
 * `done` and carries a passed, verified, independent and current code review
 * (`docs/todo-review-contract.md`). The root has no review of its own, so its
 * result records review evidence DERIVED from those leaf reviews.
 *
 * This module is dependency-light and side-effect free so the triage queue and
 * the integration path share one evaluation.
 */

import { todoReviewSubjectSnapshot } from './todo-review-state.js';

/**
 * Synthetic cycle id prefix of a root result prepared by the Watcher tick. It is
 * deliberately not the `manual-` prefix: the result carries derived review
 * evidence and is meant for the automatic path, not for a human decision.
 */
export const AUTO_TREE_INTEGRATION_CYCLE_PREFIX = 'auto-tree-';

/** `review.derivedFrom.kind` of a root result whose review comes from its leaves. */
export const TREE_LEAVES_REVIEW_KIND = 'tree_leaves';

/** `review.stateReason` of a derived root review. */
export const TREE_LEAVES_REVIEW_STATE_REASON = 'derived_from_tree_leaves';

/** Upper bound of leaf ids recorded on a derived review. */
export const TREE_LEAVES_REVIEW_MAX_IDS = 200;

/** @param {unknown} value */
function text(value) {
  return String(value ?? '').trim();
}

/**
 * @param {unknown} cycleId
 * @returns {boolean}
 */
export function isAutoTreeIntegrationCycleId(cycleId) {
  return text(cycleId).startsWith(AUTO_TREE_INTEGRATION_CYCLE_PREFIX);
}

/**
 * @param {string} rootId
 * @param {number | string | Date} [now]
 * @returns {string}
 */
export function buildAutoTreeIntegrationCycleId(rootId, now = Date.now()) {
  const at = now instanceof Date ? now.getTime() : (typeof now === 'string' ? Date.parse(now) : Number(now));
  return `${AUTO_TREE_INTEGRATION_CYCLE_PREFIX}${text(rootId)}-${Number.isFinite(at) ? at : Date.now()}`;
}

/**
 * True when a stored result's review was derived from the tree leaves.
 *
 * @param {Record<string, any> | null | undefined} result
 * @returns {boolean}
 */
export function isTreeLeavesDerivedResult(result) {
  return text(result?.review?.derivedFrom?.kind) === TREE_LEAVES_REVIEW_KIND;
}

/**
 * Why one leaf's code review does not count as a passed, verified review, or ''
 * when it does. `passed` already implies a satisfied verify obligation
 * (`docs/todo-review-contract.md` §5); the remaining checks mirror the leaf
 * auto-integration upgrade (`refreshResultReviewFromLiveTodo`).
 *
 * @param {Record<string, any> | null | undefined} leaf
 * @returns {string}
 */
export function treeLeafReviewBlocker(leaf) {
  if (text(leaf?.status) !== 'done') return 'leaf_not_done';
  const code = todoReviewSubjectSnapshot(leaf, 'code');
  if (!code) return 'no_code_review';
  const state = text(code.state) || 'unknown';
  if (state !== 'passed') return `review_${state}`;
  if (code.material?.current !== true) return 'material_not_current';
  if (code.independence?.independent !== true) return 'not_independent';
  const reviewers = Array.isArray(code.reviewers) ? code.reviewers : [];
  if (!reviewers.some((row) => row?.usable === true && text(row.verdict) === 'PASS')) return 'no_usable_pass';
  return '';
}

/**
 * Leaves (nodes without children) strictly below `rootId`, cycle-safe.
 *
 * @param {Record<string, any>[]} items
 * @param {string} rootId
 * @returns {Record<string, any>[]}
 */
export function collectTreeLeaves(items, rootId) {
  const list = Array.isArray(items) ? items : [];
  /** @type {Map<string, Record<string, any>[]>} */
  const children = new Map();
  for (const row of list) {
    const parent = text(row?.parentId);
    if (!parent) continue;
    const bucket = children.get(parent);
    if (bucket) bucket.push(row);
    else children.set(parent, [row]);
  }
  const leaves = [];
  const seen = new Set([text(rootId)]);
  const stack = [...(children.get(text(rootId)) || [])];
  while (stack.length) {
    const node = stack.pop();
    const id = text(node?.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const kids = children.get(id) || [];
    if (kids.length) stack.push(...kids);
    else leaves.push(node);
  }
  return leaves.sort((a, b) => text(a.id).localeCompare(text(b.id)));
}

/**
 * Evaluate whether every leaf of a tree carries a passed, verified code review.
 *
 * @param {Record<string, any>[]} items
 * @param {string} rootId
 * @returns {{
 *   eligible: boolean,
 *   reason: string,
 *   leafIds: string[],
 *   blockers: Array<{ todoId: string, reason: string }>,
 *   reviewerCount: number,
 * }}
 */
export function evaluateTreeLeafReviews(items, rootId) {
  const leaves = collectTreeLeaves(items, rootId);
  if (!leaves.length) return { eligible: false, reason: 'no_leaves', leafIds: [], blockers: [], reviewerCount: 0 };
  /** @type {Array<{ todoId: string, reason: string }>} */
  const blockers = [];
  let reviewerCount = 0;
  for (const leaf of leaves) {
    const reason = treeLeafReviewBlocker(leaf);
    if (reason) blockers.push({ todoId: text(leaf.id), reason });
    else {
      const code = todoReviewSubjectSnapshot(leaf, 'code');
      reviewerCount += Number.isInteger(code?.reviewerCount) ? code.reviewerCount : (Array.isArray(code?.reviewers) ? code.reviewers.length : 0);
    }
  }
  const leafIds = leaves.map((leaf) => text(leaf.id));
  if (blockers.length) {
    const notDone = blockers.some((entry) => entry.reason === 'leaf_not_done');
    return {
      eligible: false,
      reason: notDone ? 'leaves_not_done' : 'leaf_review_not_passed',
      leafIds,
      blockers,
      reviewerCount,
    };
  }
  return { eligible: true, reason: '', leafIds, blockers: [], reviewerCount };
}

/**
 * Review evidence for a root result derived from its leaves. Always a PASS:
 * callers build it only for an eligible evaluation.
 *
 * @param {{ leafIds: string[], reviewerCount: number }} evaluation
 * @returns {Record<string, any>}
 */
export function buildTreeLeavesReviewEvidence(evaluation) {
  return {
    outcome: 'PASS',
    reportedOutcome: 'passed',
    verified: true,
    delegationId: '',
    attemptId: '',
    implementerAttemptId: '',
    reviewerCount: Number.isInteger(evaluation.reviewerCount) ? evaluation.reviewerCount : 0,
    independence: 'derived',
    stateReason: TREE_LEAVES_REVIEW_STATE_REASON,
    derivedFrom: {
      kind: TREE_LEAVES_REVIEW_KIND,
      leafIds: (evaluation.leafIds || []).map(text).filter(Boolean).slice(0, TREE_LEAVES_REVIEW_MAX_IDS),
    },
  };
}

/**
 * ff0e842a: findings of a review that ended with `adapter_no_verdict` reach the
 * next reviewer as unverified findings (regression gate), without counting a
 * review round, and are cleared only by a PASS from a reviewer that saw them.
 */
import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyDelegationWorkflowPatch } from '../lib/delegation-workflow.js';
import { getDelegationWorkflow } from '../lib/persist/delegation-workflows-persist.js';
import {
  buildRegressionGatePromptBlock,
  buildUnverifiedFindingsWorkflowPatch,
  formatUnverifiedReviewFindings,
  hasUnverifiedOpenFindings,
  keepUnverifiedOpenFindings,
  mergeDelegationOpenFindings,
  mergeDelegationUnverifiedFindings,
  stripUnverifiedOpenFindings,
} from '../lib/delegation-review-gate.js';
import { buildDelegationExecutorPrompt } from '../lib/delegation-prompt.js';
import { syncCodeReviewWorkflowAfterFinish } from '../lib/delegation-service.js';

const LEAF = 'bbbbbbbb-2222-4222-8222-222222222222';
const P1_REPORT = [
  'I inspected the change.',
  'F1 (P1) race between finish and cancel in `lib/delegation-service.js` STILL_OPEN',
  'F2 (P3) naming nit FIXED',
].join('\n');

/**
 * @param {Record<string, any>} overrides
 * @returns {Record<string, any>}
 */
function noVerdictReview(overrides = {}) {
  return {
    id: `rev-${Math.random().toString(16).slice(2)}`,
    attemptId: `att-${Math.random().toString(16).slice(2)}`,
    assignment: 'review',
    reviewSubject: 'code',
    status: 'failed',
    error: '[adapter_no_verdict] Review report has no VERDICT line (no answer, not a FAIL); read the report and retry once.',
    report: P1_REPORT,
    reportVerdict: 'unspecified',
    leafId: LEAF,
    ...overrides,
  };
}

test('format keeps only open findings; merge marks and deduplicates them', () => {
  const text = formatUnverifiedReviewFindings([
    { id: 'F1', status: 'STILL_OPEN', priority: 'P1', files: ['lib/a.js'], summary: 'race' },
    { id: 'F2', status: 'FIXED', priority: 'P3', summary: 'nit' },
  ]);
  assert.equal(text, '- [P1] F1: race (lib/a.js)');
  assert.equal(formatUnverifiedReviewFindings([]), '');
  const merged = mergeDelegationUnverifiedFindings('[finding aaa]\nverified one', text, 'abcdef1234567890');
  assert.match(merged, /^\[finding aaa\]\nverified one\n\n\[unverified finding abcdef123456\]\n- \[P1\] F1/);
  assert.equal(mergeDelegationUnverifiedFindings(merged, text, 'abcdef1234567890'), merged);
  assert.equal(hasUnverifiedOpenFindings(merged), true);
  assert.equal(stripUnverifiedOpenFindings(merged), '[finding aaa]\nverified one');
  assert.match(keepUnverifiedOpenFindings(merged), /^\[unverified finding abcdef123456\]/);
  // A verified merge never collides with an unverified marker of the same hash.
  assert.match(mergeDelegationOpenFindings(merged, 'fail text', 'abcdef1234567890'), /\[finding abcdef123456\]\nfail text$/);
});

test('regression gate renders unverified findings in their own section', () => {
  const only = buildRegressionGatePromptBlock({ openFindingsText: '[unverified finding abc]\n- [P1] F1: race' });
  assert.match(only, /^\[REGRESSION GATE\]/);
  assert.match(only, /\[UNVERIFIED PRIOR FINDINGS \(previous reviewer gave no verdict\)\]/);
  assert.match(only, /VERDICT must be FAIL if any of them is still valid/);
  assert.match(only, /F1: race/);
  assert.doesNotMatch(only, /\[PRIOR FINDINGS\]/);
  const both = buildRegressionGatePromptBlock({ openFindingsText: '[finding x]\nold bug\n\n[unverified finding abc]\n- [P1] F1: race' });
  assert.match(both, /\[PRIOR FINDINGS\]\n\[finding x\]\nold bug\n\[UNVERIFIED PRIOR FINDINGS/);
  // Unchanged shape without unverified findings.
  assert.equal(buildRegressionGatePromptBlock({ openFindingsText: '' }), '');
  assert.doesNotMatch(buildRegressionGatePromptBlock({ openFindingsText: 'bug' }), /UNVERIFIED/);
  const prompt = buildDelegationExecutorPrompt(/** @type {any} */ ({
    sourceKind: 'text',
    taskText: 'Review the leaf',
    assignment: 'review',
    executionMode: 'agent',
    workflowRow: { openFindingsText: '[unverified finding abc]\n- [P1] F1: race' },
  }));
  assert.equal(prompt.ok, true);
  assert.match(/** @type {any} */ (prompt).prompt, /UNVERIFIED PRIOR FINDINGS/);
});

test('patch builder: no-verdict with findings adds, without findings or for plan reviews does nothing', () => {
  const row = noVerdictReview();
  const patch = buildUnverifiedFindingsWorkflowPatch(row, null);
  assert.ok(patch);
  assert.match(String(patch.unverifiedFindingsText), /\[P1\] F1: F1 \(P1\) race/);
  assert.doesNotMatch(String(patch.unverifiedFindingsText), /F2/);
  assert.equal(patch.idempotencyKey, `unverified-findings-${row.id}:${row.attemptId}`);
  assert.equal(buildUnverifiedFindingsWorkflowPatch(noVerdictReview({ report: 'Looked around, nothing parsed.' }), null), null);
  assert.equal(buildUnverifiedFindingsWorkflowPatch(noVerdictReview({ reviewSubject: 'plan' }), null), null);
  assert.equal(buildUnverifiedFindingsWorkflowPatch(noVerdictReview({ reportDegraded: true }), null), null);
  assert.equal(buildUnverifiedFindingsWorkflowPatch(noVerdictReview({ error: 'Transport not started' }), null), null);
});

test('patch builder: only a PASS queued after the findings were added clears them', () => {
  const workflow = { openFindingsText: '[unverified finding abc]\n- x', unverifiedFindingsAt: '2026-01-01T10:00:00.000Z' };
  const pass = (queuedAt) => ({
    id: 'rev-pass', attemptId: 'att-pass', assignment: 'review', reviewSubject: 'code',
    status: 'completed', reportVerdict: 'PASS', report: 'VERDICT: PASS', queuedAt,
  });
  assert.deepEqual(buildUnverifiedFindingsWorkflowPatch(pass('2026-01-01T10:05:00.000Z'), workflow), {
    clearUnverifiedFindings: true,
    idempotencyKey: 'unverified-findings-clear-rev-pass:att-pass',
  });
  assert.equal(buildUnverifiedFindingsWorkflowPatch(pass('2026-01-01T09:59:00.000Z'), workflow), null);
  assert.equal(buildUnverifiedFindingsWorkflowPatch(pass('2026-01-01T10:05:00.000Z'), { openFindingsText: 'bug' }), null);
  assert.equal(buildUnverifiedFindingsWorkflowPatch({ ...pass('2026-01-01T10:05:00.000Z'), reportVerdict: 'FAIL', report: 'VERDICT: FAIL' }, workflow), null);
});

test('workflow: unverified findings do not count a round; parent PASS keeps them; clear removes them', () => {
  const parentChatId = crypto.randomUUID();
  applyDelegationWorkflowPatch({ parentChatId, leafId: LEAF, lastVerdict: 'FAIL', findingsText: 'verified bug', idempotencyKey: 'f1' });
  const before = getDelegationWorkflow(parentChatId, LEAF);
  const added = applyDelegationWorkflowPatch({
    parentChatId, leafId: LEAF, countReview: false,
    unverifiedFindingsText: '- [P1] F1: race', idempotencyKey: 'u1',
  });
  assert.equal(added.lastVerdict, 'FAIL');
  assert.equal(added.consecutiveSameFail, before.consecutiveSameFail);
  assert.equal(added.reviewEventCount, before.reviewEventCount);
  assert.equal(added.round, before.round);
  assert.equal(added.stopReason, '');
  assert.match(added.openFindingsText, /verified bug[\s\S]*\[unverified finding [0-9a-f]{12}\]\n- \[P1\] F1: race/);
  assert.ok(added.unverifiedFindingsAt);
  // Replay of the same key is a no-op.
  const replay = applyDelegationWorkflowPatch({
    parentChatId, leafId: LEAF, countReview: false,
    unverifiedFindingsText: '- [P1] F1: race', idempotencyKey: 'u1',
  });
  assert.equal(replay.replayed, true);
  // A parent PASS clears verified findings only.
  const passed = applyDelegationWorkflowPatch({ parentChatId, leafId: LEAF, lastVerdict: 'PASS', idempotencyKey: 'p1' });
  assert.doesNotMatch(passed.openFindingsText, /verified bug/);
  assert.match(passed.openFindingsText, /^\[unverified finding [0-9a-f]{12}\]\n- \[P1\] F1: race$/);
  assert.equal(passed.unverifiedFindingsAt, added.unverifiedFindingsAt);
  const cleared = applyDelegationWorkflowPatch({ parentChatId, leafId: LEAF, countReview: false, clearUnverifiedFindings: true, idempotencyKey: 'c1' });
  assert.equal(cleared.openFindingsText, '');
  assert.equal(cleared.unverifiedFindingsAt, '');
  assert.equal(cleared.lastVerdict, 'PASS');
});

test('finish hook: no-verdict findings reach the workflow; a PASS from a reviewer who saw them clears them', () => {
  const parentChatId = crypto.randomUUID();
  syncCodeReviewWorkflowAfterFinish(noVerdictReview({ parentChatId, queuedAt: new Date(Date.now() - 60_000).toISOString() }));
  const afterNoVerdict = getDelegationWorkflow(parentChatId, LEAF);
  assert.ok(afterNoVerdict);
  assert.match(afterNoVerdict.openFindingsText, /\[unverified finding [0-9a-f]{12}\]\n- \[P1\] F1/);
  assert.equal(Number(afterNoVerdict.reviewEventCount || 0), 0);
  const gate = buildRegressionGatePromptBlock(afterNoVerdict);
  assert.match(gate, /UNVERIFIED PRIOR FINDINGS[\s\S]*race between finish and cancel/);
  const passRow = (queuedAt) => ({
    id: `rev-${Math.random().toString(16).slice(2)}`, attemptId: 'att', parentChatId, leafId: LEAF,
    assignment: 'review', reviewSubject: 'code', status: 'completed', reportVerdict: 'PASS',
    report: 'VERDICT: PASS', queuedAt,
  });
  // A PASS queued before the findings existed never saw them.
  syncCodeReviewWorkflowAfterFinish(passRow(new Date(Date.parse(afterNoVerdict.unverifiedFindingsAt) - 1000).toISOString()));
  assert.match(getDelegationWorkflow(parentChatId, LEAF).openFindingsText, /unverified finding/);
  syncCodeReviewWorkflowAfterFinish(passRow(new Date(Date.parse(afterNoVerdict.unverifiedFindingsAt) + 1000).toISOString()));
  assert.equal(getDelegationWorkflow(parentChatId, LEAF).openFindingsText, '');
});

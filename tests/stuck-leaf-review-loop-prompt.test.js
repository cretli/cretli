/**
 * A leaf must not be parked after a fix without a new review, and checks that
 * can only run after integration (UI smoke on the served app, real Chrome,
 * a human step) must not hold it in a review loop it can never pass.
 */
import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildWorkspaceWatcherCyclePromptPlan } from '../lib/workspace-watcher-prompt.js';
import { buildAuditReviewPromptBlock, buildClosureReviewPromptBlock } from '../lib/delegation-code-review-phase.js';

function cycleInput(policy = {}) {
  return {
    workspaceFolder: '/tmp/my-app',
    watcher: { policy: { requirePlanApproval: false, ...policy }, reviewWaits: {} },
    decision: { kind: 'start_cycle' },
    todo: { id: 'leaf', title: 'x' },
    orchestrator: { harness: 'mock', model: 'cheap', source: 'policy' },
    cycleId: 'c',
  };
}

test('cycle prompt: a failed review leads to fix + re-review, never straight to blocked', () => {
  const plan = buildWorkspaceWatcherCyclePromptPlan(cycleInput());
  assert.equal(plan.tooLong, false);
  assert.doesNotMatch(plan.prompt, /record_findings"[^\n]*then report the blocker/);
  assert.match(plan.prompt, /run a fix, then re-review the new material/);
  assert.match(plan.prompt, /Never report "blocked" right after a fix/);
  assert.match(plan.prompt, /POST_INTEGRATION criteria/);
});

test('cycle prompt with the enforced independent review gate still fits', () => {
  const plan = buildWorkspaceWatcherCyclePromptPlan(cycleInput({ requireReviewForDone: 'enforce', requireIndependentReview: true }));
  assert.equal(plan.tooLong, false);
  assert.match(plan.prompt, /POST_INTEGRATION criteria/);
});

test('audit and closure reviews classify post-integration checks as non-blocking FOLLOW_UP', () => {
  const audit = buildAuditReviewPromptBlock('3. Smoke via the built-in Browser.', { env: {} });
  const closure = buildClosureReviewPromptBlock({ openFindingsText: 'F2 P1: browser smoke not run' }, '', { env: {} });
  for (const block of [audit, closure]) {
    assert.match(block, /POST_INTEGRATION: record it as FOLLOW_UP with priority P3/);
    assert.match(block, /never changes VERDICT/);
  }
});

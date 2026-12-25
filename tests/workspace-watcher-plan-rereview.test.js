import './helpers/isolated-data-dir.js';
/**
 * Plan re-review: a stale plan review (`plan_edited_after_review`) behind a
 * closed plan gate gets exactly one Watcher-started review round per plan
 * version, and the Watcher never approves the plan.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  WORKSPACE_WATCHER_PLAN_REREVIEW_SUFFIX,
  evaluateWorkspaceWatcherGuardrails,
  evaluateWorkspaceWatcherPlanRereview,
} from '../lib/workspace-watcher-guardrails.js';
import { computeTodoPlanRevisionKey } from '../lib/plan-reviewer-cooperation.js';
import { buildWorkspaceWatcherPlanReviewResolver } from '../lib/workspace-watcher.js';
import { buildWorkspaceWatcherCyclePromptPlan } from '../lib/workspace-watcher-prompt.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STALE = () => ({ state: 'stale', stateReason: 'plan_edited_after_review' });

function fixture({ approvedAt = '', plan = '# plan v2', updatedAt = '2026-10-23T10:00:00Z' } = {}) {
  const leaf = { id: 'leaf', parentId: 'root', status: 'ready', title: 'leaf', updatedAt: 'x' };
  const rootTodo = {
    id: 'root', parentId: '', status: 'doing', title: 'root', track: 'sensitive',
    plan: { markdown: plan, updatedAt, ...(approvedAt ? { approvedAt } : {}) },
  };
  return { leaf, rootTodo, items: [rootTodo, leaf] };
}

function guard(over = {}) {
  const f = fixture(over.fixture);
  return {
    f,
    result: evaluateWorkspaceWatcherGuardrails({
      watcher: {
        policy: { requirePlanApproval: true, planApprovalScope: 'root', ...over.policy },
        planRequests: { root: '2026-10-23T11:00:00Z', ...over.planRequests },
      },
      pickedTodo: f.leaf,
      items: f.items,
      now: Date.parse('2026-10-24T12:00:00Z'),
      planReviewResolver: over.resolver === undefined ? STALE : over.resolver,
    }),
  };
}

test('stale plan review behind a closed gate starts one plan-only re-review', () => {
  const { f, result } = guard();
  assert.equal(result.allowed, true);
  assert.equal(result.planOnly, true);
  assert.equal(result.kind, 'plan_gate');
  assert.equal(result.reason, 'plan_rereview');
  assert.equal(result.planTargetId, 'root');
  assert.equal(result.planRereview.holderId, 'root');
  assert.equal(result.planRereview.planKey, computeTodoPlanRevisionKey(f.rootTodo));
  assert.equal(result.planRereview.markerKey, `root${WORKSPACE_WATCHER_PLAN_REREVIEW_SUFFIX}`);
});

test('once per plan version: marker for the current version blocks a second round', () => {
  const key = computeTodoPlanRevisionKey(fixture().rootTodo);
  const { result } = guard({ planRequests: { 'root#plan-review': key } });
  assert.equal(result.allowed, false);
  assert.equal(result.reason, 'awaiting_plan_approval');
});

test('a new plan edit (new version) allows a new round', () => {
  const oldKey = computeTodoPlanRevisionKey(fixture().rootTodo);
  const { result } = guard({
    planRequests: { 'root#plan-review': oldKey },
    fixture: { plan: '# plan v3', updatedAt: '2026-10-24T09:00:00Z' },
  });
  assert.equal(result.allowed, true);
  assert.equal(result.reason, 'plan_rereview');
});

test('not triggered when the review is fresh, missing or not edit-stale', () => {
  for (const review of [
    { state: 'passed', stateReason: 'fresh_review' },
    { state: 'none', stateReason: 'no_review' },
    { state: 'stale', stateReason: 'material_changed' },
    null,
  ]) {
    const { result } = guard({ resolver: () => review });
    assert.equal(result.allowed, false, JSON.stringify(review));
    assert.equal(result.reason, 'awaiting_plan_approval');
  }
  assert.equal(guard({ resolver: null }).result.reason, 'awaiting_plan_approval');
});

test('approved plan opens the gate normally and never asks for a re-review', () => {
  const { result } = guard({ fixture: { approvedAt: '2026-10-24T08:00:00Z' } });
  assert.equal(result.kind, 'allowed');
  assert.equal(result.planOnly, false);
  assert.equal(result.planRereview, undefined);
});

test('disabled review phase suppresses the re-review', () => {
  const { result } = guard({ policy: { phases: { review: false } } });
  assert.equal(result.allowed, false);
  assert.equal(result.reason, 'awaiting_plan_approval');
});

test('without a standing plan request the normal plan gate applies, not a re-review', () => {
  const f = fixture();
  const result = evaluateWorkspaceWatcherGuardrails({
    watcher: { policy: { requirePlanApproval: true, planApprovalScope: 'root' }, planRequests: {} },
    pickedTodo: f.leaf, items: f.items, now: Date.now(), planReviewResolver: STALE,
  });
  assert.equal(result.reason, 'plan_not_approved');
  assert.equal(result.planRereview, undefined);
});

test('pure evaluator reports why it is not due', () => {
  const f = fixture();
  const base = { watcher: { planRequests: {} }, items: f.items, pickedTodo: f.leaf };
  assert.equal(evaluateWorkspaceWatcherPlanRereview({ ...base }).reason, 'no_resolver');
  assert.equal(evaluateWorkspaceWatcherPlanRereview({ ...base, resolvePlanReview: () => null }).reason, 'review_not_stale');
  const noPlan = fixture({ plan: '' });
  assert.equal(evaluateWorkspaceWatcherPlanRereview({
    ...base, items: noPlan.items, pickedTodo: noPlan.leaf, resolvePlanReview: STALE,
  }).reason, 'no_saved_plan');
});

test('the re-review prompt forbids editing the plan and approving it', () => {
  const f = fixture();
  const { result } = guard();
  const plan = buildWorkspaceWatcherCyclePromptPlan({
    workspaceFolder: '/w',
    watcher: { policy: { requirePlanApproval: true } },
    decision: { kind: 'plan_gate', planOnly: true, planTargetId: 'root', planRereview: result.planRereview },
    todo: f.leaf,
  });
  const text = JSON.stringify(plan);
  assert.match(text, /PLAN RE-REVIEW ONLY/);
  assert.match(text, /NEVER set plan\.approvedAt/);
  assert.doesNotMatch(text, /save_plan/);
  assert.match(plan.prompt, /exactly ONE review round; do NOT edit or re-save the plan/);
  assert.match(plan.prompt, /widget_show \{ type: "todo", props: \{ todo_ids: \["root"\] \} \}/);
  assert.match(plan.prompt, /Waiting for approval is NOT needs_human/);
});

test('no Watcher code path sets plan.approvedAt', () => {
  for (const file of ['lib/workspace-watcher-guardrails.js', 'lib/workspace-watcher-cycle.js']) {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    assert.doesNotMatch(source, /approvedAt\s*[:=]\s*(new Date|Date\.now|at\b|now\b)/, file);
  }
});

test('default resolver reads the real plan-review snapshot (not null from a swallowed error)', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'watcher-rereview-'));
  try {
    const resolve = buildWorkspaceWatcherPlanReviewResolver({ workspaceFolder: '/w/my-app', dataDir });
    const review = resolve(fixture().rootTodo);
    // No delegation records exist: a working snapshot answers `none`, whereas a
    // missing import (swallowed ReferenceError) used to answer null.
    assert.ok(review, 'resolver must return the plan snapshot');
    assert.equal(review.state, 'none');
    assert.equal(review.subject, 'plan');
    // The resolver output plugs straight into the gate: no review -> no re-review.
    const f = fixture();
    const decision = evaluateWorkspaceWatcherPlanRereview({
      watcher: { planRequests: {} }, items: f.items, pickedTodo: f.leaf, resolvePlanReview: resolve,
    });
    assert.equal(decision.due, false);
    assert.equal(decision.reason, 'review_not_stale');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

for (const track of ['quick', 'standard', 'sensitive', 'feedback']) test(`plan re-review respects ${track}`, () => {
  const f = fixture();
  f.rootTodo.track = track === 'feedback' ? 'quick' : track;
  if (track === 'feedback') f.leaf.feedbackOrigin = { kind: 'extracted', reportId: 'report' };
  const result = evaluateWorkspaceWatcherGuardrails({
    watcher: { policy: { requirePlanApproval: true }, planRequests: { leaf: 'requested' } },
    pickedTodo: f.leaf, items: f.items, planReviewResolver: STALE,
  });
  assert.equal(Boolean(result.planRereview), ['sensitive', 'feedback'].includes(track));
});

test('plan-only prompt shows the todo instead of a needs_human approval card', () => {
  const result = buildWorkspaceWatcherCyclePromptPlan({ workspaceFolder: '/w', watcher: {},
    todo: { id: 'leaf' }, decision: { planOnly: true, planTargetId: 'root' },
  });
  assert.match(result.prompt, /Waiting for plan approval is NOT needs_human/);
  assert.match(result.prompt, /never call decision_request or report reason_code needs_human/);
  assert.match(result.prompt, /widget_show \{ type: "todo", props: \{ todo_ids: \["root"\]/);
  assert.match(result.prompt, /outside the plan_approval: namespace/);
});

for (const track of ['quick', 'standard', 'sensitive']) test(`${track} execution review prompt`, () => {
  const rootTodo = { id: 'root', track };
  const leaf = { id: 'leaf', parentId: 'root' };
  const decision = evaluateWorkspaceWatcherGuardrails({ items: [rootTodo, leaf], pickedTodo: leaf,
    watcher: { policy: { requirePlanApproval: false } },
  });
  // The actual cycle gets the effective track from the guardrail decision, without fetching a tree.
  const result = buildWorkspaceWatcherCyclePromptPlan({ workspaceFolder: '/w', watcher: {}, todo: leaf, decision });
  const steps = [...result.prompt.split('Required loop (cretli-watcher skill):')[1].matchAll(/^(\d+)\) /gm)]
    .map((match) => Number(match[1]));
  assert.deepEqual(steps, track === 'sensitive' ? [1, 2, 3, 4, 5] : [1, 2, 3, 4]);
  if (track === 'sensitive') {
    assert.match(result.prompt, /two independent code reviews from different models, both PASS/);
    assert.match(result.prompt, /all leaves of the subtree are done, run a final root code review/);
  } else {
    assert.doesNotMatch(result.prompt, /two independent code reviews|final root code review/);
  }
});

const ADOPTED_ID = 'aaaaaaaa-0000-0000-0000-000000000001';

function cyclePrompt({ todo = {}, ...extra } = {}) {
  return buildWorkspaceWatcherCyclePromptPlan({
    workspaceFolder: '/w',
    watcher: { policy: { requirePlanApproval: true } },
    decision: {},
    todo: { id: 'leaf', title: 'leaf', ...todo },
    ...extra,
  }).prompt;
}

test('every cycle variant names the owner report, the decision widget and forbids parent commits', () => {
  const variants = {
    implement: cyclePrompt(),
    planOnly: cyclePrompt({ decision: { kind: 'plan_gate', planOnly: true } }),
    rereview: cyclePrompt({ decision: { planOnly: true, planRereview: { holderId: 'root' } } }),
    worktree: cyclePrompt({ executionMode: 'worktree' }),
    adopted: cyclePrompt({ adoptedDelegations: [{ id: ADOPTED_ID }] }),
    checkingNone: cyclePrompt({ todo: { checking: 'none' } }),
  };
  for (const [name, prompt] of Object.entries(variants)) {
    assert.match(prompt, /Never commit, push, merge, rebase, cherry-pick, reset or clean\./, name);
    assert.match(prompt, /End the cycle with a durable report: `watcher_update` action "report"/, name);
    assert.match(prompt, /One cycle = exactly this chat run\. Never spawn another watcher cycle\./, name);
    assert.match(prompt, /widget_show \{ type: "decision", props: \{ decision_id \} \}/, name);
  }
});

test('the gated cycle prompt accepts an ancestor approval and never approves', () => {
  const prompt = cyclePrompt();
  assert.match(prompt, /a plan approved on any ancestor opens the subtree/);
  assert.match(prompt, /Never set `plan\.approvedAt`/);
});

for (const [name, todo] of [['single', {}], ['checking none', { checking: 'none' }]]) {
  test(`adopted delegation is waited on, not restarted (${name})`, () => {
    const prompt = cyclePrompt({ todo, adoptedDelegations: [{ id: ADOPTED_ID }] });
    assert.ok(prompt.includes(`ADOPTED: an earlier cycle left implement/fix delegation ${ADOPTED_ID}`));
    assert.match(prompt, /Do NOT `delegation_start` another implement: `delegation_wait`/);
    assert.match(prompt, /then continue with step 3\./);
    assert.doesNotMatch(prompt, /continue to review/);
    assert.doesNotMatch(prompt, /role "implement"/);
  });
}

test('checking none closes on verify with no code review instruction', () => {
  const prompt = cyclePrompt({
    todo: { checking: 'none' },
    watcher: { policy: { requireReviewForDone: 'enforce' } },
  });
  assert.match(prompt, /run `delegation_verify` on it; this todo has checking none, so do NOT start a code review/);
  assert.match(prompt, /After verify PASS, mark this todo done/);
  assert.match(prompt, /Never mark a todo done before `delegation_verify` passes/);
  assert.doesNotMatch(prompt, /Review gate \(|If review fails|before the review PASS/);
});

test('the worktree step separates individual integration from a tree leaf', () => {
  const prompt = cyclePrompt({ executionMode: 'worktree' });
  assert.match(prompt, /do NOT mark this todo done/);
  assert.match(prompt, /own worktree: `doing` until integrated/);
  assert.match(prompt, /tree leaf: `done` until root integration/);
  assert.match(prompt, /awaits manual human integration; never call `todo_integration`: the server integrates after the review PASS only with `autoIntegrate`\./);
  assert.doesNotMatch(prompt, /closed under checking none/);
  assert.doesNotMatch(cyclePrompt(), /autoIntegrate|root integration/);
});

test('a checking none worktree leaf never auto-integrates and a tree leaf is reported to a human', () => {
  const prompt = cyclePrompt({ todo: { checking: 'none' }, executionMode: 'worktree' });
  assert.match(prompt, /if the leaf has its own worktree, report "success" and stop/);
  assert.match(prompt, /if it is a tree leaf, report "blocked" \(needs_human\) instead and stop/);
  assert.doesNotMatch(prompt, /Report "success"|so report it "blocked"|tree leaf: `done`/);
  assert.match(prompt, /awaits manual human integration; never call `todo_integration`\./);
  assert.doesNotMatch(prompt, /autoIntegrate|review PASS/);
});

const REVIEW_STEP = /run a different-model `review`/;
const NO_REVIEW_STEP = /checking none, so do NOT start a code review/;

for (const [name, items, expected] of [
  ['without items', undefined, 'review'],
  ['with items missing the parent', [], 'review'],
  ['with a default root', [{ id: 'root' }], 'review'],
  ['with a single root', [{ id: 'root', checking: 'single' }], 'review'],
  ['with a none root', [{ id: 'root', checking: 'none' }], 'none'],
]) {
  test(`parented checking none leaf ${name} -> ${expected}`, () => {
    const todo = { id: 'leaf', title: 'leaf', parentId: 'root', checking: 'none' };
    const prompt = cyclePrompt({
      todo,
      items: items && [...items, todo],
      watcher: { policy: { requireReviewForDone: 'enforce' } },
    });
    assert.match(prompt, expected === 'none' ? NO_REVIEW_STEP : REVIEW_STEP);
    assert.doesNotMatch(prompt, expected === 'none' ? REVIEW_STEP : NO_REVIEW_STEP);
    assert.equal(prompt.includes('Review gate (enforced)'), expected === 'review');
    assert.equal(prompt.includes('Never mark a todo done before the review PASS'), expected === 'review');
  });
}

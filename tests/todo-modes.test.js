import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import { resolveTodoTrack } from '../lib/todo-track.js';
import { buildTodoFullOrchestratorPrompt } from '../lib/todo-agent.js';
import { FEEDBACK_ROOT_MARKER } from '../lib/feedback-marker.js';

// Two-axis modes: presets, inheritance, per-axis downgrade and prompts.
{
  const { resolveTodoMode, expandTodoPreset, assertNoTodoTrackDowngrade: guard } = await import('../lib/todo-track.js');
  const { resolveTodoPlanGateApproval } = await import('../lib/todo-plan-gate.js');
  const { buildTodoListRunnerPrompt } = await import('../lib/todo-agent.js');
  const { buildTodoCheckingInstruction } = await import('../lib/todo-execution-prompt.js');
  const { evaluateReviewGate } = await import('../lib/workspace-watcher-review-gate.js');
  assert.deepEqual(resolveTodoMode([], { id: 'x' }), { planning: 'approve', checking: 'single', planner: 'delegate', preset: 'standard' });
  assert.equal(resolveTodoMode([], { id: 'q', track: 'quick' }).planner, 'self');
  assert.equal(resolveTodoMode([], { id: 's', track: 'sensitive' }).checking, 'pair');
  const listRoot = { id: 'lr', ...expandTodoPreset('list') };
  const listChild = { id: 'lc', parentId: 'lr' };
  const listItems = [listRoot, listChild];
  assert.equal(resolveTodoMode(listItems, listChild).preset, 'list');
  assert.equal(resolveTodoTrack(listItems, listChild), 'standard');
  // A child cannot lower, only raise, each axis separately.
  const raised = { id: 'rc', parentId: 'lr', checking: 'pair' };
  assert.deepEqual(resolveTodoMode([listRoot, raised], raised), { planning: 'none', checking: 'pair', planner: 'delegate', preset: 'custom' });
  assert.throws(() => guard([{ id: 'r', planning: 'draft', checking: 'pair' }], [{ id: 'r', planning: 'draft', checking: 'none' }]), { code: 'track_downgrade_human_only' });
  assert.throws(() => guard([{ id: 'r', planning: 'approve', checking: 'none' }], [{ id: 'r', planning: 'none', checking: 'none' }]), { code: 'track_downgrade_human_only' });
  guard([{ id: 'r', planning: 'none', checking: 'none' }], [{ id: 'r', planning: 'approve', checking: 'single' }]);
  // Feedback-derived work stays approve + pair whatever its axes say.
  const fbRoot = { id: 'fb', body: FEEDBACK_ROOT_MARKER, ...expandTodoPreset('list') };
  const fbLeaf = { id: 'fl', parentId: 'fb', ...expandTodoPreset('list') };
  assert.equal(resolveTodoMode([fbRoot, fbLeaf], fbLeaf).checking, 'pair');
  // Plan gate: none/draft is not gated, approve is.
  assert.equal(resolveTodoPlanGateApproval(listItems, listChild, { requirePlanApproval: true }).gated, false);
  assert.equal(resolveTodoPlanGateApproval([{ id: 'p', planning: 'draft' }], { id: 'p', planning: 'draft' }, { requirePlanApproval: true }).gated, false);
  assert.equal(resolveTodoPlanGateApproval([{ id: 's' }], { id: 's' }, { requirePlanApproval: true }).gated, true);
  // Prompts.
  const listPrompt = buildTodoFullOrchestratorPrompt(listRoot, 'chat', { items: listItems });
  assert.match(listPrompt, /LIST/);
  assert.doesNotMatch(listPrompt, /ready for human approval|phase_disabled/);
  assert.match(listPrompt, /Checking none/);
  assert.match(buildTodoListRunnerPrompt(listRoot, 'chat', { checking: 'single' }), /assignment=review/);
  const planOnly = { id: 'po', ...expandTodoPreset('plan_only') };
  const planOnlyPrompt = buildTodoFullOrchestratorPrompt(planOnly, 'chat', { items: [planOnly], phases: { plan: false } });
  assert.match(planOnlyPrompt, /planning=draft/);
  assert.match(planOnlyPrompt, /Plan draft/);
  assert.match(planOnlyPrompt, /do NOT start code reviews/);
  assert.doesNotMatch(planOnlyPrompt, /phase_disabled:plan/);
  assert.match(buildTodoCheckingInstruction('pair', 'r'), /two independent code reviews/);
  assert.equal(buildTodoCheckingInstruction('single', 'r'), '');
  // Review gate: checking none needs no code review PASS.
  assert.equal(evaluateReviewGate({ todo: listChild, items: listItems }).satisfied, true);
  assert.equal(evaluateReviewGate({ todo: { id: 'z' }, items: [{ id: 'z' }] }).satisfied, false);
  console.log('todo-track: two-axis mode checks passed');
}

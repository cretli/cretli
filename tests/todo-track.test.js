import assert from 'node:assert/strict';
import { resolveTodoTrack, assertNoTodoTrackDowngrade, resolveTodoMode } from '../lib/todo-track.js';
import { buildTodoTreeIndex, resolveTodoPlanGateApproval } from '../lib/todo-plan-gate.js';
import { buildTodoFullOrchestratorPrompt, buildTodoPlanDraftPrompt } from '../lib/todo-agent.js';
import { FEEDBACK_ROOT_MARKER } from '../lib/feedback-marker.js';

assert.equal(resolveTodoTrack([], { id: 'empty' }), 'standard');
for (const track of ['quick', 'standard', 'sensitive']) {
  const root = { id: 'root', track };
  const child = { id: 'child', parentId: root.id };
  assert.equal(resolveTodoTrack([root, child], child), track);
}
const root = { id: 'root', track: 'sensitive' };
const child = { id: 'child', parentId: root.id, track: 'quick' };
assert.equal(resolveTodoTrack([root, child], child), 'sensitive');
assert.equal(resolveTodoTrack([{ ...root, track: 'quick' }, { ...child, track: 'sensitive' }], { ...child, track: 'sensitive' }), 'sensitive');
assert.equal(resolveTodoTrack([{ ...root, parentId: child.id }, child], child), 'sensitive');
assert.throws(() => assertNoTodoTrackDowngrade([root, child], [{ ...root, track: 'quick' }, child]), { code: 'track_downgrade_human_only' });

let cases = 0;
for (const track of ['quick', 'standard', 'sensitive']) {
  for (const planState of ['none', 'draft', 'passed']) {
    for (const review of [true, false]) {
      for (const feedback of [true, false]) {
        const todo = {
          id: 'todo', track,
          ...(feedback ? { feedbackOrigin: { kind: 'extracted', reportId: 'report' } } : {}),
          ...(planState === 'none' ? {} : { plan: { markdown: 'Draft' } }),
          ...(planState === 'passed' ? { review: { plan: { state: 'passed' } } } : {}),
        };
        const prompt = buildTodoFullOrchestratorPrompt(todo, 'chat', { phases: { review } });
        assert.equal(prompt.includes('@cretli-todo-refine-loop'), (track === 'sensitive' || feedback) && review && planState !== 'passed', JSON.stringify({ track, planState, review, feedback }));
        assert.match(prompt, /ready for human approval/);
        assert.match(buildTodoFullOrchestratorPrompt(todo, 'chat', { phases: { plan: false, review } }), /phase_disabled:plan/);
        cases++;
      }
    }
  }
  for (const review of [true, false]) {
    const prompt = buildTodoFullOrchestratorPrompt({ id: 'root', track, plan: { markdown: 'P', approvedAt: 'now' } }, 'chat', { phases: { review } });
    assert.equal(prompt.includes('two independent code reviews per leaf'), track === 'sensitive');
    assert.equal(prompt.includes('final root code review'), track === 'sensitive');
  }
}
const feedbackRoot = { id: 'feedback', body: FEEDBACK_ROOT_MARKER };
assert.equal(resolveTodoTrack([feedbackRoot, { id: 'report', parentId: feedbackRoot.id }], { id: 'report', parentId: feedbackRoot.id }), 'sensitive');
const draft = buildTodoPlanDraftPrompt({ id: 'draft' }, 'chat');
assert.doesNotMatch(draft, /cretli-todo-refine-loop|delegation_start/);
assert.match(draft, /Keep the todo status unchanged/);
assert.match(draft, /never set approvedAt/);
console.log(`todo-track: ${cases} plan combinations and policy checks passed`);

// An unset root is standard: an explicit quick child cannot lower its parent's default.
assert.equal(resolveTodoTrack([{ id: 'unset' }, { id: 'quick', parentId: 'unset', track: 'quick' }], { id: 'quick', parentId: 'unset', track: 'quick' }), 'standard');
assert.equal(resolveTodoTrack([{ id: 'quick-root', track: 'quick' }, { id: 'unset-middle', parentId: 'quick-root' }], { id: 'quick-leaf', parentId: 'unset-middle' }), 'quick');
const containerBefore = [{ id: 'strict', track: 'sensitive' }, { id: 'container', parentId: 'strict' }, { id: 'leaf', parentId: 'container', track: 'quick' }];
assert.throws(() => assertNoTodoTrackDowngrade(containerBefore, containerBefore.map((row) => row.id === 'container' ? { ...row, parentId: '' } : row)), { code: 'track_downgrade_human_only' });

// Indexed resolveTodoPlanGateApproval and WeakMap-cached resolveTodoMode agree with unindexed lookups.
const gateItems = [
  { id: 'r1', track: 'quick', plan: { markdown: 'Root plan', approvedAt: '2026-01-01T00:00:00Z' } },
  { id: 'c1', parentId: 'r1', status: 'ready' },
  { id: 'r2', body: FEEDBACK_ROOT_MARKER },
  { id: 'c2', parentId: 'r2', status: 'ready', track: 'quick' },
  { id: 'r3', mode: 'manual', track: 'standard' },
  { id: 'c3', parentId: 'r3', status: 'ready' },
];
const gateIndex = buildTodoTreeIndex(gateItems);
for (const row of gateItems) {
  assert.deepEqual(
    resolveTodoPlanGateApproval(gateItems, row, { index: gateIndex }),
    resolveTodoPlanGateApproval(gateItems, row),
    `indexed plan-gate approval matches unindexed for ${row.id}`,
  );
  assert.deepEqual(
    resolveTodoMode(gateItems, row),
    resolveTodoMode(gateItems.slice(), row),
    `WeakMap-cached resolveTodoMode matches fresh-array lookup for ${row.id}`,
  );
}
assert.equal(resolveTodoMode(gateItems, gateItems[1]).preset, 'quick');
assert.equal(resolveTodoMode(gateItems, gateItems[3]).preset, 'sensitive');
assert.equal(resolveTodoMode(gateItems, gateItems[5]).preset, 'standard');

// The plan-review start never asks for implementation, status changes or approval on any track.
{
  const { buildTodoRefineInitialPrompt } = await import('../lib/todo-agent.js');
  for (const track of ['quick', 'standard', 'sensitive']) {
    const prompt = buildTodoRefineInitialPrompt({ id: 'r', track, plan: { markdown: 'P' } }, 'chat');
    assert.match(prompt, /do not change the todo status, never set plan approval/);
    assert.match(prompt, /do not start any leaf/);
    assert.doesNotMatch(prompt, /code review/);
  }
  // Plan refinement and code review are separate phases of the same orchestrator.
  const full = buildTodoFullOrchestratorPrompt({ id: 'sens', track: 'sensitive', plan: { markdown: 'P', approvedAt: 'now' } }, 'chat', {});
  assert.doesNotMatch(full, /Run the skill @cretli-todo-refine-loop/);
  assert.match(full, /two independent code reviews per leaf/);
}

import assert from 'node:assert/strict';
import { resolveTodoTrack, assertNoTodoTrackDowngrade } from '../lib/todo-track.js';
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

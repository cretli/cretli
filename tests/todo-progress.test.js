import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTodoProgress } from '../app_front/features/todo/todoProgress.js';

test('progress counts nested work once, in sibling order, excluding deferred work from remaining', () => {
  const items = [
    { id: 'root' }, { id: 'other', status: 'done' },
    { id: 'branch', parentId: 'root', status: 'doing' },
    { id: 'a', parentId: 'branch', status: 'done', siblingIndex: 2 },
    { id: 'b', parentId: 'branch', status: 'done', siblingIndex: 1 },
    { id: 'c', parentId: 'root', status: 'deferred' },
    { id: 'd', parentId: 'root', status: 'doing' },
  ];
  const result = buildTodoProgress(items, 'root');
  assert.deepEqual([result.total, result.done, result.remaining], [4, 2, 1]);
  assert.deepEqual(result.groups.done.map(row => row.id), ['b', 'a']);
  assert.equal(buildTodoProgress(items, 'branch').remaining, 0);
  assert.equal(buildTodoProgress(items, 'a'), null);
  items[3].status = 'ready';
  assert.equal(buildTodoProgress(items, 'root').remaining, 2);
});

test('open problems are separated from ordinary work without double counting', () => {
  const items = [{ id: 'root' }, ...[
    { status: 'doing', blockedReason: 'Waiting' },
    { status: 'ready', review: { code: { state: 'failed' } } },
    { status: 'idea', scopeRequest: { files: ['example'] } },
    { status: 'doing' }, { status: 'ready' }, { status: 'idea' },
    { status: 'done', blockedReason: 'Historical' },
  ].map((row, i) => ({ ...row, id: String(i), parentId: 'root' }))];
  const { groups, remaining } = buildTodoProgress(items, 'root');
  assert.equal(remaining, 6);
  assert.deepEqual(groups.attention.map(row => row.id), ['0', '1', '2']);
  assert.equal(groups.doing.length, 1);
  assert.equal(groups.pending.length, 2);
});

test('nodes keep plan order and stages, and a stage takes its most urgent state', () => {
  const items = [
    { id: 'root' },
    { id: 'later', parentId: 'root', status: 'ready', siblingIndex: 1 },
    { id: 'stage', parentId: 'root', status: 'doing', siblingIndex: 0 },
    { id: 's2', parentId: 'stage', status: 'doing', siblingIndex: 1 },
    { id: 's1', parentId: 'stage', status: 'done', siblingIndex: 0 },
  ];
  const { nodes, states } = buildTodoProgress(items, 'root', () => 'active');
  assert.deepEqual(states, ['done', 'doing', 'pending']);
  assert.deepEqual(nodes.map(node => [node.row.id, node.state]), [['stage', 'doing'], ['later', 'pending']]);
  assert.deepEqual(nodes[0].nodes.map(node => [node.row.id, node.activity]), [['s1', ''], ['s2', 'active']]);
});

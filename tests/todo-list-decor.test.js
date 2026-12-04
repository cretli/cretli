import test from 'node:test';
import assert from 'node:assert/strict';
import { planTodoDaySeparators, todoSubtreeProgress } from '../app_front/features/todo/todoListDecor.js';

test('subtree progress counts done leaves under a parent', () => {
  const items = [
    { id: 'root' },
    { id: 'a', parentId: 'root', status: 'done' },
    { id: 'b', parentId: 'root' },
    { id: 'b1', parentId: 'b', status: 'done' },
    { id: 'b2', parentId: 'b', status: 'doing' },
  ];
  assert.deepEqual(todoSubtreeProgress(items, 'root'), { done: 2, total: 3 });
  assert.equal(todoSubtreeProgress(items, 'a'), null, 'a leaf has no progress');
});

test('day labels start each new day of a date-sorted root list only', () => {
  const day = (d, h) => new Date(2026, 11, d, h).toISOString();
  const items = [
    { id: 'r1', createdAt: day(4, 10) },
    { id: 'c1', parentId: 'r1', createdAt: day(1, 10) },
    { id: 'r2', createdAt: day(4, 8) },
    { id: 'r3', createdAt: day(2, 9) },
  ];
  const rows = [
    { item: items[0], level: 0 },
    { item: items[1], level: 1 },
    { item: items[2], level: 0 },
    { item: items[3], level: 0 },
  ];
  const now = new Date(2026, 11, 4, 15).getTime();
  const labels = planTodoDaySeparators(rows, items, 'created', now);
  assert.deepEqual([...labels.keys()], ['r1', 'r3']);
  assert.equal(planTodoDaySeparators(rows, items, 'manual', now).size, 0, 'manual order has no day labels');
});

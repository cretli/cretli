import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { passMemo, runTodoPaintPass } from '../app_front/features/todo/todoPassCache.js';
import { isTodoReviewedButOpen, resolveTodoStatusIcon } from '../app_front/features/todo/todoStatusIcon.js';
import {
  canAddTodoChild,
  readTodoRowBlockKind,
  readTodoRowPaintMark,
} from '../app_front/features/todo/todoTreeView.js';
import { hasApprovedAncestorPlan } from '../app_front/features/todo/state/todoStage.js';
import { todoSubtreeProgress } from '../app_front/features/todo/todoListDecor.js';
import { mergeScopedTodoPayload } from '../app_front/features/todo/todoWorkspaceScope.js';

test('a paint pass builds a derivation once per list and drops it afterwards', () => {
  const items = [];
  let builds = 0;
  const read = () => passMemo(items, 'k', () => { builds += 1; return builds; });
  runTodoPaintPass(() => {
    read();
    runTodoPaintPass(read);
    read();
  });
  assert.equal(builds, 1);
  read();
  read();
  assert.equal(builds, 3);
});

function buildItems() {
  return [
    { id: 'root', status: 'doing', title: 'Root', plan: { markdown: 'p', approvedAt: '2026-01-01' } },
    { id: 'a', parentId: 'root', status: 'done', title: 'A', siblingIndex: 0 },
    { id: 'b', parentId: 'root', status: 'ready', title: 'B', siblingIndex: 1 },
    { id: 'c', parentId: 'root', status: 'doing', title: 'C', siblingIndex: 2, agentChatIds: ['linked'] },
    { id: 'gate', status: 'ready', title: 'Gate', plan: { markdown: 'draft' } },
    { id: 'child', parentId: 'gate', status: 'ready', title: 'Child' },
    { id: 'solo', status: 'ready', title: 'Solo' },
    { id: 'reviewed', status: 'doing', title: 'Reviewed', review: { code: { state: 'passed' } } },
  ];
}

const CHATS = [
  { id: 'linked' },
  { id: 'direct', todoId: 'b' },
  { id: 'idle', todoId: 'solo' },
];
const TONES = { linked: 'approval', direct: 'active' };
const readState = (chat) => ({ tone: TONES[chat.id] || '' });

function readRows(items, policy) {
  return items.map((item) => ({
    icon: resolveTodoStatusIcon(item, items, CHATS, readState),
    reviewed: isTodoReviewedButOpen(item, items),
    mark: readTodoRowPaintMark(items, item, { policy }),
    kind: readTodoRowBlockKind(items, item),
    add: canAddTodoChild(items, item.id),
    plan: hasApprovedAncestorPlan(items, item),
    progress: todoSubtreeProgress(items, item.id),
  }));
}

test('row values are the same inside and outside a paint pass', () => {
  for (const policy of [null, { requirePlanApproval: true }]) {
    const outside = readRows(buildItems(), policy);
    const items = buildItems();
    assert.deepEqual(runTodoPaintPass(() => readRows(items, policy)), outside);
    assert.equal(outside[0].icon.title, 'B', 'the live descendant is reported on the parent');
    assert.equal(outside[3].icon.labelKey, 'todo.agentWaiting');
    assert.equal(outside[7].reviewed, true);
  }
});

test('a workspace slice never duplicates rows that carry no workspace stamp', () => {
  const unstamped = [{ id: 'a1' }, { id: 'a2' }];
  const merged = mergeScopedTodoPayload(unstamped, { cwd: '/ws/alpha', items: [{ id: 'a1' }, { id: 'a2' }] });
  assert.deepEqual(merged.map((row) => row.id), ['a1', 'a2']);
  assert.equal(merged[0].workspaceFolder, '/ws/alpha');
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { buildTodoStepperModel } from '../app_front/features/todo/todoPreviewSheetModel.js';
import { en } from '../app_front/i18n/en.js';
import { pl } from '../app_front/i18n/pl.js';

const ROOT = 'root-1';
const treeItems = [
  { id: ROOT, title: 'Parent epic', status: 'doing', runMode: 'sequential' },
  { id: 'step-2', parentId: ROOT, title: 'Second step', status: 'doing', siblingIndex: 1 },
  { id: 'step-1', parentId: ROOT, title: 'First step', status: 'done', siblingIndex: 0 },
  { id: 'step-3', parentId: ROOT, title: 'Third step', status: 'ready', siblingIndex: 2, blockedReason: 'waiting' },
  { id: 'standalone', title: 'Single task', status: 'ready' },
  { id: 'parked', title: 'Deferred task', status: 'deferred' },
];

test('buildTodoStepperModel builds ordered child steps when viewing a parent todo', () => {
  const model = buildTodoStepperModel(treeItems, ROOT);
  assert.equal(model.mode, 'steps');
  assert.equal(model.viewingParent, true);
  assert.equal(model.parent?.id, ROOT);
  assert.deepEqual(model.steps.map((s) => s.id), ['step-1', 'step-2', 'step-3']);
  assert.equal(model.steps[2].blocked, true);
});

test('buildTodoStepperModel highlights the active sibling and exposes the parent breadcrumb', () => {
  const model = buildTodoStepperModel(treeItems, 'step-2');
  assert.equal(model.mode, 'steps');
  assert.equal(model.viewingParent, false);
  assert.equal(model.parent?.id, ROOT);
  assert.equal(model.activeIndex, 1);
  assert.equal(model.steps[1].active, true);
  assert.equal(model.steps[0].active, false);
});

test('buildTodoStepperModel falls back to a 4-stage lifecycle track for standalone todos', () => {
  const ready = buildTodoStepperModel(treeItems, 'standalone');
  assert.equal(ready.mode, 'lifecycle');
  assert.equal(ready.activeIndex, 1);
  assert.equal(ready.steps[0].completed, true);
  assert.equal(ready.steps[1].active, true);
  assert.equal(ready.steps[2].active, false);

  const deferred = buildTodoStepperModel(treeItems, 'parked');
  assert.equal(deferred.mode, 'lifecycle');
  assert.equal(deferred.deferred, true);
  assert.equal(deferred.steps.some((s) => s.active), false);
});

test('cr-sheet and cr-todo-preview-sheet follow design tokens and have complete i18n keys', async () => {
  const sheetSrc = await readFile(new URL('../app_front/components/ui/cr-sheet.js', import.meta.url), 'utf8');
  const previewSrc = await readFile(new URL('../app_front/features/todo/cr-todo-preview-sheet.js', import.meta.url), 'utf8');
  assert.match(sheetSrc, /customElements\.define\('cr-sheet'/);
  assert.match(sheetSrc, /cr-sheet-close/);
  assert.match(previewSrc, /<cr-sheet/);
  assert.match(previewSrc, /data-todo-preview-stepper/);
  for (const dict of [en, pl]) {
    assert.ok(dict.chatWidgets.todo.previewClose);
    assert.ok(dict.chatWidgets.todo.openFullTodo);
    assert.ok(dict.chatWidgets.todo.stepOf);
    assert.ok(dict.chatWidgets.todo.description);
  }
});

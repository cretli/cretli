/**
 * An awaiting-integration todo always has exactly one visible next step, and a
 * manual preparation never leaves an awaiting result on a queued leaf (the
 * Watcher skips awaiting leaves, so `ready` + awaiting was stuck forever).
 */
import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveTodoIntegrationNextAction, TODO_INTEGRATION_NEXT_ACTIONS } from '../lib/todo-integration-state.js';
import { addTodo } from '../lib/persist/todos-legacy-adapter.js';
import { markTodoIntegrationPointer } from '../lib/workspace-watcher-integration.js';
import { en } from '../app_front/i18n/en.js';
import { pl } from '../app_front/i18n/pl.js';

const awaiting = (integration = {}, review = undefined) => ({
  status: 'doing',
  integration: { state: 'ready', ...integration },
  ...(review ? { review: { code: { state: review } } } : {}),
});

test('next action: review before merge, fix after a failed review, proof after apply', () => {
  assert.equal(resolveTodoIntegrationNextAction({ status: 'doing' }), '');
  assert.equal(resolveTodoIntegrationNextAction(awaiting({ reason: 'smart_merge_running' }, 'stale')), 'merge_running');
  assert.equal(resolveTodoIntegrationNextAction(awaiting({ reason: 'integration_conflict: CHANGELOG.md' }, 'failed')), 'fix');
  // The stuck case: stale review AND a conflict -> review first.
  assert.equal(resolveTodoIntegrationNextAction(awaiting({ reason: 'integration_conflict: CHANGELOG.md' }, 'stale')), 'review');
  assert.equal(resolveTodoIntegrationNextAction(awaiting({ reason: 'integration_conflict: CHANGELOG.md' }, 'passed')), 'smart_merge');
  assert.equal(resolveTodoIntegrationNextAction(awaiting({ appliedAt: '2026-11-27T00:00:00.000Z' }, 'passed')), 'confirm');
  assert.equal(resolveTodoIntegrationNextAction(awaiting({}, 'manual')), 'apply_or_confirm');
  assert.equal(resolveTodoIntegrationNextAction(awaiting({})), 'apply_or_confirm');
  // A tree root derives its review from the leaves.
  assert.equal(resolveTodoIntegrationNextAction({ ...awaiting({}, 'none'), review: { code: { state: 'none' }, derivedFrom: { kind: 'tree_leaves' } } }), 'apply_or_confirm');
});

test('every next action has en and pl text', () => {
  for (const action of TODO_INTEGRATION_NEXT_ACTIONS) {
    assert.ok(en.todo.integrationNext[action], `en ${action}`);
    assert.ok(pl.todo.integrationNext[action], `pl ${action}`);
  }
  assert.ok(en.todo.integrationNextLabel && pl.todo.integrationNextLabel);
});

test('manual pointer moves a queued leaf to doing, keeps done and containers', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-next-action-'));
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-next-action-ws-'));
  const leaf = addTodo(dataDir, ws, { title: 'queued leaf', status: 'ready' }).item;
  const done = addTodo(dataDir, ws, { title: 'done leaf', status: 'done' }).item;
  const integration = { state: 'ready', cycleId: 'manual-x', resultPath: '/tmp/x.patch' };

  const movedLeaf = await markTodoIntegrationPointer({ preserveStatus: true, todoId: leaf.id, workspaceFolder: ws, dataDir, integration });
  assert.equal(movedLeaf.status, 'doing');
  assert.equal(movedLeaf.integration.state, 'ready');

  const keptDone = await markTodoIntegrationPointer({ preserveStatus: true, todoId: done.id, workspaceFolder: ws, dataDir, integration });
  assert.equal(keptDone.status, 'done');
});

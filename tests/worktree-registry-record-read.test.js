import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readWorktreeRecord, readWorktreeRegistryShared, writeWorktreeRegistry } from '../lib/persist/worktree-registry-persist.js';
import { adoptDescendantWorktree, releaseCompletedDescendantWorktrees } from '../lib/worktree-manager.js';

const ID = '11111111-1111-4111-8111-111111111111';
const ROOT = '22222222-2222-4222-8222-222222222222';
const record = (todoId, extra = {}) => ({
  todoId, workspaceFolder: '/work/app', repoRoot: '/work/app', worktreePath: `/work/trees/${todoId}`, branch: `cretli/${todoId}`,
  baseCommit: 'a'.repeat(40), creationState: 'ready', executionState: 'active', integrationState: 'none', ...extra,
});

function registry(t, rows) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-record-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  writeWorktreeRegistry({ items: Object.fromEntries(rows.map((row) => [row.todoId, row])) }, { dataDir });
  return { dataDir };
}

test('a single record is a private copy and unknown ids give null', (t) => {
  const options = registry(t, [record(ID)]);
  const row = readWorktreeRecord(ID, options);
  row.branch = 'changed';
  assert.equal(readWorktreeRegistryShared(options).items[ID].branch, `cretli/${ID}`);
  assert.equal(readWorktreeRecord('constructor', options), null);
  assert.equal(readWorktreeRecord(ROOT, options), null);
});

test('completed descendants are released, others and the cached document stay as they were', (t) => {
  const done = record(ID, { executionState: 'execution_closed', integrationState: 'integrated' });
  const options = registry(t, [done]);
  const input = { workspaceFolder: '/work/app', registryOptions: options };
  const before = readWorktreeRegistryShared(options);
  const snapshot = JSON.stringify(before);
  assert.deepEqual(releaseCompletedDescendantWorktrees({ ...input, completedTodoIds: [ROOT], hasActiveAgent: () => false }), []);
  assert.deepEqual(releaseCompletedDescendantWorktrees({ ...input, completedTodoIds: [ID], hasActiveAgent: () => true }), []);
  assert.equal(readWorktreeRegistryShared(options), before, 'nothing was written');
  assert.deepEqual(releaseCompletedDescendantWorktrees({ ...input, completedTodoIds: [ID, ID], hasActiveAgent: () => false }), [ID]);
  assert.ok(readWorktreeRecord(ID, options).releasedAt);
  assert.equal(JSON.stringify(before), snapshot);
});

test('adoption still refuses without exactly one live descendant', (t) => {
  const options = registry(t, [record(ID)]);
  const adopt = (candidateTodoIds, hasActiveAgent) => adoptDescendantWorktree({ rootTodoId: ROOT, candidateTodoIds, registryOptions: options, hasActiveAgent });
  assert.equal(adopt([], () => false).reason, 'none');
  assert.equal(adopt([ID], () => true).reason, 'busy');
  assert.equal(adoptDescendantWorktree({ rootTodoId: ID, candidateTodoIds: [], registryOptions: options, hasActiveAgent: () => false }).reason, 'root_live');
});

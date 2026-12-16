/**
 * Retried leaf worktrees take the current HEAD in before the next execution
 * (76316c23), operator refresh of a stale/dirty worktree (4cde9a48, db4a9ba1),
 * a cleaned record whose directory and branch are gone is replaced, and the
 * project-mode dirty-tree gate of Watcher starts (6e9820f2).
 *
 * Every repository lives under os.tmpdir(); the real checkout is never touched.
 */

import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { addTodo, getTodoById, updateTodo } from '../lib/persist/todos-legacy-adapter.js';
import { getWorktreeRecord } from '../lib/persist/worktree-registry-persist.js';
import { saveExecutionSettings } from '../lib/persist/execution-settings-persist.js';
import { prepareWorkspaceWatcherExecution } from '../lib/workspace-watcher-worktree.js';
import {
  WORKTREE_TARGET_REFRESH_CONFLICT_CODE,
  discardWorktreeForRefresh,
  ensureWorktree,
  refreshWorktreeToTarget,
  removeWorktree,
  updateWorktreeState,
  verifyWorktreeRecord,
} from '../lib/worktree-manager.js';
import { WORKTREE_ERROR_CODES, WorktreeError } from '../lib/worktree/worktree-errors.ts';
import { commitFile, createTempRepo, git, tempDir, worktreeConfig } from './helpers/temp-git-repo.js';

const idle = () => false;

/**
 * @param {import('node:test').TestContext} t
 * @param {string} name
 */
function makeSuite(t, name) {
  const dataDir = tempDir(`cretli-wtr-data-${name}-`);
  const baseDir = tempDir(`cretli-wtr-base-${name}-`);
  const repo = createTempRepo().dir;
  t.after(() => {
    for (const dir of [dataDir, baseDir, repo]) fs.rmSync(dir, { recursive: true, force: true });
  });
  const config = worktreeConfig(baseDir);
  return { dataDir, baseDir, repo, config, registryOptions: { dataDir, lockTimeoutMs: 15_000 } };
}

/**
 * @param {ReturnType<typeof makeSuite>} suite
 * @param {string} todoId
 * @param {string} cycleId
 */
function prepare(suite, todoId, cycleId) {
  return prepareWorkspaceWatcherExecution({
    todoId,
    workspaceFolder: suite.repo,
    todo: { executionMode: 'worktree' },
    policy: { executionMode: 'worktree', worktree: suite.config },
    dataDir: suite.dataDir,
    cycleId,
    chatId: `chat-${cycleId}`,
    hasActiveAgent: idle,
  });
}

/** Mark the first cycle's run as finished so the next start is a retry. */
function closeExecution(suite, todoId) {
  updateWorktreeState({ todoId, registryOptions: suite.registryOptions, executionState: 'execution_closed' });
}

test('a retried clean worktree a few commits behind is reset to HEAD and its leaf baseline follows', async (t) => {
  const suite = makeSuite(t, 'clean');
  const todo = addTodo(suite.dataDir, suite.repo, { title: 'retried clean leaf', status: 'ready' }).item;
  const first = await prepare(suite, todo.id, 'cycle-1');
  const oldBase = first.record.baseCommit;
  updateTodo(suite.dataDir, suite.repo, todo.id, { leafMaterial: { mode: 'worktree', baseCommit: oldBase, baseCapturedAt: new Date().toISOString(), reviewRulesCommit: oldBase } });
  closeExecution(suite, todo.id);
  // Two dependency commits land on HEAD: far below the 50-commit stale threshold.
  commitFile(suite.repo, 'dep-a.txt');
  const head = commitFile(suite.repo, 'dep-b.txt');

  const second = await prepare(suite, todo.id, 'cycle-2');
  assert.equal(second.targetRefresh?.action, 'reset');
  assert.equal(second.record.baseCommit, head);
  assert.equal(git(second.record.worktreePath, ['rev-parse', 'HEAD']).trim(), head);
  assert.ok(fs.existsSync(path.join(second.record.worktreePath, 'dep-b.txt')), 'dependencies are visible');
  assert.equal(verifyWorktreeRecord(second.record).ok, true);
  const material = getTodoById(suite.dataDir, suite.repo, todo.id).leafMaterial;
  assert.equal(material.baseCommit, head, 'the review diff base moves with the worktree');
  assert.equal(material.reviewRulesCommit, head);
});

test('a re-prepare inside the same cycle does not refresh', async (t) => {
  const suite = makeSuite(t, 'same-cycle');
  const todoId = '0a0a0a0a-0a0a-0a0a-0a0a-0a0a0a0a0a0a';
  const first = await prepare(suite, todoId, 'cycle-1');
  closeExecution(suite, todoId);
  commitFile(suite.repo, 'later.txt');
  const again = await prepare(suite, todoId, 'cycle-1');
  assert.equal(again.targetRefresh, undefined);
  assert.equal(again.record.baseCommit, first.record.baseCommit);
});

test('uncommitted work is fast-forwarded onto HEAD and kept', async (t) => {
  const suite = makeSuite(t, 'ff');
  const todoId = '0b0b0b0b-0b0b-0b0b-0b0b-0b0b0b0b0b0b';
  const first = await prepare(suite, todoId, 'cycle-1');
  closeExecution(suite, todoId);
  fs.writeFileSync(path.join(first.record.worktreePath, 'work.txt'), 'half done\n');
  const head = commitFile(suite.repo, 'dep.txt');

  const second = await prepare(suite, todoId, 'cycle-2');
  assert.equal(second.targetRefresh?.action, 'fast_forward');
  assert.equal(second.record.baseCommit, head);
  assert.equal(fs.readFileSync(path.join(second.record.worktreePath, 'work.txt'), 'utf8'), 'half done\n');
  assert.ok(fs.existsSync(path.join(second.record.worktreePath, 'dep.txt')));
});

test('checkpoint commits are merged with HEAD when it merges cleanly; the record stays verifiable', async (t) => {
  const suite = makeSuite(t, 'merge');
  const todoId = '0c0c0c0c-0c0c-0c0c-0c0c-0c0c0c0c0c0c';
  const first = await prepare(suite, todoId, 'cycle-1');
  closeExecution(suite, todoId);
  fs.writeFileSync(path.join(first.record.worktreePath, 'leaf.txt'), 'leaf\n');
  git(first.record.worktreePath, ['add', 'leaf.txt']);
  git(first.record.worktreePath, ['commit', '-qm', `Cretli leaf checkpoint for ${todoId}`]);
  const head = commitFile(suite.repo, 'dep.txt');

  const second = await prepare(suite, todoId, 'cycle-2');
  assert.equal(second.targetRefresh?.action, 'merged');
  assert.equal(second.record.baseCommit, head);
  assert.equal(verifyWorktreeRecord(second.record).ok, true, 'the merge is a server commit, not an external change');
  assert.ok(fs.existsSync(path.join(second.record.worktreePath, 'leaf.txt')));
  assert.ok(fs.existsSync(path.join(second.record.worktreePath, 'dep.txt')));
  // The leaf delta against the new base is only the leaf's own work.
  assert.equal(git(second.record.worktreePath, ['diff', '--name-only', head, 'HEAD']).trim(), 'leaf.txt');
});

test('a conflicting merge keeps the base and HEAD, records the reason and starts the merge for a fix', async (t) => {
  const suite = makeSuite(t, 'conflict');
  const todoId = '0d0d0d0d-0d0d-0d0d-0d0d-0d0d0d0d0d0d';
  const first = await prepare(suite, todoId, 'cycle-1');
  closeExecution(suite, todoId);
  fs.writeFileSync(path.join(first.record.worktreePath, 'README.md'), 'leaf version\n');
  git(first.record.worktreePath, ['commit', '-qam', `Cretli leaf checkpoint for ${todoId}`]);
  const leafHead = git(first.record.worktreePath, ['rev-parse', 'HEAD']).trim();
  commitFile(suite.repo, 'README.md', 'target version\n');

  const second = await prepare(suite, todoId, 'cycle-2');
  assert.equal(second.targetRefresh?.action, 'kept');
  assert.equal(second.targetRefresh?.reason, 'merge_conflict');
  assert.deepEqual(second.targetRefresh?.conflicts, ['README.md']);
  assert.equal(second.record.baseCommit, first.record.baseCommit, 'the frozen base is kept');
  assert.equal(git(second.record.worktreePath, ['rev-parse', 'HEAD']).trim(), leafHead);
  assert.equal(getWorktreeRecord(todoId, suite.registryOptions).lastError?.code, WORKTREE_TARGET_REFRESH_CONFLICT_CODE);
  // The server leaves the merge in progress so a fix resolves the markers by editing.
  assert.deepEqual(second.targetMerge?.conflicts, ['README.md']);
  assert.ok(git(second.record.worktreePath, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).trim());
});

test('refreshWorktreeToTarget never moves a worktree an agent holds or without a liveness check', async (t) => {
  const suite = makeSuite(t, 'busy');
  const todoId = '0e0e0e0e-0e0e-0e0e-0e0e-0e0e0e0e0e0e';
  const { record } = ensureWorktree({ todoId, workspaceFolder: suite.repo, mode: 'worktree', config: suite.config, registryOptions: suite.registryOptions });
  commitFile(suite.repo, 'dep.txt');
  assert.equal((await refreshWorktreeToTarget({ todoId, registryOptions: suite.registryOptions, hasActiveAgent: () => true })).reason, 'agent_active');
  assert.equal((await refreshWorktreeToTarget({ todoId, registryOptions: suite.registryOptions, hasActiveAgent: /** @type {any} */ (undefined) })).reason, 'agent_check_unavailable');
  assert.equal(getWorktreeRecord(todoId, suite.registryOptions).baseCommit, record.baseCommit);
});

test('a cleaned record whose directory and branch are gone is replaced by a fresh worktree', (t) => {
  const suite = makeSuite(t, 'cleaned');
  const todoId = '0f0f0f0f-0f0f-0f0f-0f0f-0f0f0f0f0f0f';
  const { record } = ensureWorktree({ todoId, workspaceFolder: suite.repo, mode: 'worktree', config: suite.config, registryOptions: suite.registryOptions });
  updateWorktreeState({ todoId, registryOptions: suite.registryOptions, executionState: 'execution_closed', integrationState: 'integrated' });
  removeWorktree({ todoId, registryOptions: suite.registryOptions, hasActiveAgent: idle });
  // The branch is still there: the cleaned record keeps refusing (O9).
  assert.throws(
    () => ensureWorktree({ todoId, workspaceFolder: suite.repo, mode: 'worktree', config: suite.config, registryOptions: suite.registryOptions }),
    (error) => error instanceof WorktreeError && error.code === WORKTREE_ERROR_CODES.MISSING,
  );
  git(suite.repo, ['branch', '-D', record.branch]);
  const head = commitFile(suite.repo, 'later.txt');
  const fresh = ensureWorktree({ todoId, workspaceFolder: suite.repo, mode: 'worktree', config: suite.config, registryOptions: suite.registryOptions });
  assert.equal(fresh.created, true);
  assert.equal(fresh.record.baseCommit, head);
  assert.equal(fresh.record.cleanedAt, null);
});

test('discardWorktreeForRefresh archives the work, removes directory and branch, and the next start is fresh from HEAD', async (t) => {
  const suite = makeSuite(t, 'discard');
  const todoId = '1a1a1a1a-1a1a-1a1a-1a1a-1a1a1a1a1a1a';
  const { record } = ensureWorktree({ todoId, workspaceFolder: suite.repo, mode: 'worktree', config: suite.config, registryOptions: suite.registryOptions });
  fs.writeFileSync(path.join(record.worktreePath, 'rejected.txt'), 'rejected diff\n');
  fs.appendFileSync(path.join(record.worktreePath, 'README.md'), 'edited\n');
  const head = commitFile(suite.repo, 'dep.txt');

  await assert.rejects(
    () => discardWorktreeForRefresh({ todoId, registryOptions: suite.registryOptions, hasActiveAgent: () => true }),
    (error) => error instanceof WorktreeError && error.code === WORKTREE_ERROR_CODES.BUSY,
  );
  const out = await discardWorktreeForRefresh({ todoId, registryOptions: suite.registryOptions, hasActiveAgent: idle, now: Date.parse('2026-11-27T12:00:00.000Z') });
  assert.equal(out.archiveRef, `refs/tags/archive/${todoId}-stale-20261127`);
  assert.equal(git(suite.repo, ['rev-parse', out.archiveRef]).trim(), record.baseCommit);
  assert.ok(out.patchPath && fs.existsSync(out.patchPath));
  const patch = fs.readFileSync(out.patchPath, 'utf8');
  assert.match(patch, /rejected diff/);
  assert.match(patch, /edited/);
  assert.equal(fs.existsSync(record.worktreePath), false);
  assert.equal(git(suite.repo, ['branch', '--list', record.branch]).trim(), '');
  assert.ok(getWorktreeRecord(todoId, suite.registryOptions).releasedAt);

  const fresh = ensureWorktree({ todoId, workspaceFolder: suite.repo, mode: 'worktree', config: suite.config, registryOptions: suite.registryOptions });
  assert.equal(fresh.created, true);
  assert.equal(fresh.record.baseCommit, head);
  assert.equal(fs.existsSync(path.join(fresh.record.worktreePath, 'rejected.txt')), false);

  // A second refresh the same day gets a distinct tag instead of failing.
  const again = await discardWorktreeForRefresh({ todoId, registryOptions: suite.registryOptions, hasActiveAgent: idle, now: Date.parse('2026-11-27T13:14:15.000Z') });
  assert.equal(again.archiveRef, `refs/tags/archive/${todoId}-stale-20261127-131415`);
});

test('discardWorktreeForRefresh with archive false keeps no tag or patch', async (t) => {
  const suite = makeSuite(t, 'no-archive');
  const todoId = '1b1b1b1b-1b1b-1b1b-1b1b-1b1b1b1b1b1b';
  const { record } = ensureWorktree({ todoId, workspaceFolder: suite.repo, mode: 'worktree', config: suite.config, registryOptions: suite.registryOptions });
  fs.writeFileSync(path.join(record.worktreePath, 'scratch.txt'), 'x\n');
  const out = await discardWorktreeForRefresh({ todoId, registryOptions: suite.registryOptions, hasActiveAgent: idle, archive: false });
  assert.equal(out.archiveRef, '');
  assert.equal(out.patchPath, '');
  assert.equal(git(suite.repo, ['tag', '--list', 'archive/*']).trim(), '');
  assert.equal(out.removedDirectory, true);
  assert.equal(out.deletedBranch, true);
});

/**
 * @param {ReturnType<typeof makeSuite>} suite
 * @param {string} todoId
 * @param {Record<string, any>} [extra]
 */
function prepareProject(suite, todoId, extra = {}) {
  return prepareWorkspaceWatcherExecution({
    todoId,
    workspaceFolder: suite.repo,
    todo: getTodoById(suite.dataDir, suite.repo, todoId) || {},
    policy: { executionMode: 'project', executionModeExplicit: true, worktree: { dirtyPolicy: 'block' } },
    dataDir: suite.dataDir,
    cycleId: 'cycle-project',
    chatId: 'chat-project',
    ...extra,
  });
}

test('project mode: a Watcher start on a dirty checkout with dirtyPolicy block is refused with the file count', async (t) => {
  const suite = makeSuite(t, 'project-dirty');
  const leaf = addTodo(suite.dataDir, suite.repo, { title: 'first project leaf', status: 'ready' }).item;
  fs.writeFileSync(path.join(suite.repo, 'user-a.txt'), 'user\n');
  fs.appendFileSync(path.join(suite.repo, 'README.md'), 'user edit\n');
  // The normalized policy reports `block` by default; without an explicitly
  // saved `block` the gate stays off so default workspaces keep running.
  assert.equal((await prepareProject(suite, leaf.id)).mode, 'project', 'unsaved default block does not gate');
  saveExecutionSettings(suite.repo, { worktree: { dirtyPolicy: 'block' } }, { dataDir: suite.dataDir });
  await assert.rejects(
    () => prepareProject(suite, leaf.id),
    (error) => error instanceof WorktreeError
      && error.code === WORKTREE_ERROR_CODES.DIRTY
      && /2 uncommitted files/.test(error.message)
      && /needs_human/.test(error.message)
      && error.details?.dirtyCount === 2,
  );
  // head/snapshot policies and manual starts (no cycle) keep today's behaviour.
  const head = await prepareProject(suite, leaf.id, { dirtyPolicy: 'head' });
  assert.equal(head.mode, 'project');
  const manual = await prepareProject(suite, leaf.id, { cycleId: '' });
  assert.equal(manual.mode, 'project');
});

test('project mode: later leaves and retries of a started tree run on the tree\'s own uncommitted output', async (t) => {
  const suite = makeSuite(t, 'project-started');
  const root = addTodo(suite.dataDir, suite.repo, { title: 'project tree', status: 'ready' }).item;
  const first = addTodo(suite.dataDir, suite.repo, { title: 'leaf one', status: 'ready', parentId: root.id }).item;
  const second = addTodo(suite.dataDir, suite.repo, { title: 'leaf two', status: 'ready', parentId: root.id }).item;
  saveExecutionSettings(suite.repo, { worktree: { dirtyPolicy: 'block' } }, { dataDir: suite.dataDir });
  const clean = await prepareProject(suite, first.id);
  assert.equal(clean.mode, 'project', 'a clean checkout starts');
  // Leaf one ran and left its (uncommitted) output plus a material baseline.
  updateTodo(suite.dataDir, suite.repo, first.id, { leafMaterial: { mode: 'project', baseCapturedAt: new Date().toISOString(), baseManifest: { 'README.md': 'x' } } });
  fs.writeFileSync(path.join(suite.repo, 'leaf-one-output.txt'), 'agent\n');
  assert.equal((await prepareProject(suite, second.id)).mode, 'project');
  assert.equal((await prepareProject(suite, first.id)).mode, 'project');
});

test('project mode: a workspace that is not a Git repository is never refused', async (t) => {
  const dir = tempDir('cretli-wtr-nogit-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'file.txt'), 'x\n');
  const prepared = await prepareWorkspaceWatcherExecution({
    todoId: '1c1c1c1c-1c1c-1c1c-1c1c-1c1c1c1c1c1c',
    workspaceFolder: dir,
    todo: {},
    policy: { executionMode: 'project', executionModeExplicit: true, worktree: { dirtyPolicy: 'block' } },
    dataDir: dir,
    cycleId: 'cycle-nogit',
  });
  assert.equal(prepared.mode, 'project');
});


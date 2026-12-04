import { ISOLATED_DATA_DIR } from './helpers/isolated-data-dir.js';
import './fixtures/fake-transport.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { createTempRepo, git, tempDir } from './helpers/temp-git-repo.js';
import {
  AUTO_INTEGRATE_TREE_REVIEW,
  automaticallyIntegrateWorkspaceTodo,
  isManuallyPreparedDoneTodo,
  prepareAutomaticTreeIntegrations,
} from '../lib/workspace-watcher-integration.js';
import {
  AUTO_TREE_INTEGRATION_CYCLE_PREFIX,
  evaluateTreeLeafReviews,
  treeLeafReviewBlocker,
} from '../lib/workspace-watcher-tree-integration.js';
import { computeTriageSignals } from '../lib/workspace-watcher-triage-signals.js';
import { runWorkspaceWatcherAutopilot } from '../lib/workspace-watcher-cycle.js';
import { addTodo, getTodoById, loadTodosData, updateTodo, writeTodoReview } from '../lib/persist/todos-legacy-adapter.js';
import { getWorkspaceWatcher, mutateWorkspaceWatcherRow, upsertWorkspaceWatcher } from '../lib/persist/workspace-watchers-persist.js';
import { mutateWorktreeRegistry, readWorktreeRegistry } from '../lib/persist/worktree-registry-persist.js';

void ISOLATED_DATA_DIR;

function passedReviewSnapshot(tag) {
  return { code: {
    state: 'passed', stateReason: 'fresh_review', subject: 'code',
    independence: { independent: true, class: 'different_base_model', reference: 'implementer' },
    material: { current: true },
    reviewers: [{ delegationId: `d-${tag}`, attemptId: `a-${tag}`, usable: true, verdict: 'PASS' }],
    reviewerCount: 1, implementer: { delegationId: `di-${tag}`, attemptId: `impl-${tag}`, harness: 'codex', model: 'gpt-x' },
  } };
}

function writeReview(dataDir, repo, id, snapshot) {
  const current = getTodoById(dataDir, repo, id);
  writeTodoReview(dataDir, repo, id, snapshot, { expectedUpdatedAt: current.updatedAt, expectedGeneration: Number(current.review?.generation) || 0 });
}

/**
 * A shared-tree worktree: the root owns a real git worktree on its own branch
 * where both leaves left their (checkpointed and uncommitted) work.
 */
function treeFixture(t, { reviewLeafB = true } = {}) {
  const { dir: repo, baseCommit } = createTempRepo({ file: 'tree.txt', content: 'base\n' });
  const dataDir = tempDir('cretli-tree-auto-data-');
  const worktreeRoot = tempDir('cretli-tree-auto-wt-');
  const worktreePath = path.join(worktreeRoot, 'tree');
  t.after(() => {
    for (const dir of [repo, dataDir, worktreeRoot]) fs.rmSync(dir, { recursive: true, force: true });
  });
  git(repo, ['config', 'user.name', 'Cretli Test']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['worktree', 'add', '-q', '-b', 'cretli/todo/tree', worktreePath, baseCommit]);
  // Leaf A: a checkpoint commit on the tree branch. Leaf B: uncommitted work.
  fs.writeFileSync(path.join(worktreePath, 'a.txt'), 'leaf a\n');
  git(worktreePath, ['add', 'a.txt']);
  git(worktreePath, ['commit', '-qm', 'Cretli leaf checkpoint for leaf a']);
  fs.writeFileSync(path.join(worktreePath, 'b.txt'), 'leaf b\n');

  const root = addTodo(dataDir, repo, { title: 'Tree root', status: 'doing', executionMode: 'worktree' }).items.find((item) => item.title === 'Tree root');
  const leafA = addTodo(dataDir, repo, { title: 'Leaf A', parentId: root.id, status: 'done', siblingIndex: 0 }).items.find((item) => item.title === 'Leaf A');
  const leafB = addTodo(dataDir, repo, { title: 'Leaf B', parentId: root.id, status: 'done', siblingIndex: 1 }).items.find((item) => item.title === 'Leaf B');
  writeReview(dataDir, repo, leafA.id, passedReviewSnapshot('a'));
  if (reviewLeafB) writeReview(dataDir, repo, leafB.id, passedReviewSnapshot('b'));
  else writeReview(dataDir, repo, leafB.id, { code: { ...passedReviewSnapshot('b').code, state: 'pending', stateReason: 'verify_missing' } });
  mutateWorktreeRegistry((doc) => {
    doc.items[root.id] = { todoId: root.id, workspaceFolder: repo, repoRoot: repo, worktreePath, branch: 'cretli/todo/tree', baseCommit,
      creationState: 'ready', executionState: 'active', integrationState: 'not_applicable', results: {} };
    return { changed: true };
  }, { dataDir });
  return { repo, dataDir, worktreePath, baseCommit, root, leafA, leafB };
}

function enableAutopilot(f, policy = {}) {
  upsertWorkspaceWatcher(f.repo, { mode: 'autopilot', policy: { autoIntegrate: true, requirePlanApproval: false, ...policy } }, { dataDir: f.dataDir });
}

test('leaf review blockers name the missing verified PASS', () => {
  assert.equal(treeLeafReviewBlocker({ status: 'doing' }), 'leaf_not_done');
  assert.equal(treeLeafReviewBlocker({ status: 'done' }), 'no_code_review');
  assert.equal(treeLeafReviewBlocker({ status: 'done', review: { code: { state: 'manual' } } }), 'review_manual');
  const passed = passedReviewSnapshot('x');
  assert.equal(treeLeafReviewBlocker({ status: 'done', review: passed }), '');
  assert.equal(treeLeafReviewBlocker({ status: 'done', review: { code: { ...passed.code, material: { current: false } } } }), 'material_not_current');
  assert.equal(treeLeafReviewBlocker({ status: 'done', review: { code: { ...passed.code, independence: { independent: false } } } }), 'not_independent');
  assert.equal(treeLeafReviewBlocker({ status: 'done', review: { code: { ...passed.code, reviewers: [{ usable: false, verdict: 'PASS' }] } } }), 'no_usable_pass');
  const nested = evaluateTreeLeafReviews([
    { id: 'r' }, { id: 'm', parentId: 'r' }, { id: 'l1', parentId: 'm', status: 'done', review: passed }, { id: 'l2', parentId: 'r', status: 'done' },
  ], 'r');
  assert.deepEqual({ eligible: nested.eligible, reason: nested.reason, leafIds: nested.leafIds, blockers: nested.blockers },
    { eligible: false, reason: 'leaf_review_not_passed', leafIds: ['l1', 'l2'], blockers: [{ todoId: 'l2', reason: 'no_code_review' }] });
});

test('tick prepares a tree root whose two leaves are done with PASS and integrates it', async (t) => {
  const f = treeFixture(t);
  enableAutopilot(f);
  const outcome = await runWorkspaceWatcherAutopilot({ dataDir: f.dataDir });
  const root = getTodoById(f.dataDir, f.repo, f.root.id);
  assert.equal(root.integration?.state, 'integrated', JSON.stringify({ outcome, integration: root.integration }));
  assert.equal(root.status, 'done');
  assert.ok(root.integration.cycleId.startsWith(AUTO_TREE_INTEGRATION_CYCLE_PREFIX));
  assert.ok(root.integration.cycleId.startsWith(`${AUTO_TREE_INTEGRATION_CYCLE_PREFIX}${f.root.id}-`));
  assert.equal(isManuallyPreparedDoneTodo(root), false, 'an auto-tree result is never classified as manual');
  assert.equal(root.integration.evidence.source, 'auto_integrator');
  // Both leaves' work reached HEAD in one integration commit.
  assert.equal(git(f.repo, ['show', 'HEAD:a.txt']), 'leaf a\n');
  assert.equal(git(f.repo, ['show', 'HEAD:b.txt']), 'leaf b\n');
  // The root result records that its review was derived from the leaves.
  const record = readWorktreeRegistry({ dataDir: f.dataDir }).items[f.root.id];
  const result = record.results[root.integration.cycleId];
  assert.equal(result.review.outcome, 'PASS');
  assert.equal(result.review.verified, true);
  assert.equal(result.review.stateReason, 'derived_from_tree_leaves');
  assert.deepEqual(result.review.derivedFrom, { kind: 'tree_leaves', leafIds: [f.leafA.id, f.leafB.id].sort() });
  assert.ok(root.changelog.some((entry) => /derived from leaves/.test(String(entry.text || ''))));
  const row = getWorkspaceWatcher(f.repo, { dataDir: f.dataDir });
  assert.ok(row.decisions.some((entry) => entry.kind === 'tree_integration_prepared' && entry.nextTodoId === f.root.id));
  const audit = row.automaticIntegrations.filter((entry) => entry.todoId === f.root.id && entry.ok === true);
  assert.equal(audit.length, 1);
  // Leaves stay done and untouched.
  for (const leaf of [f.leafA, f.leafB]) assert.equal(getTodoById(f.dataDir, f.repo, leaf.id).status, 'done');
  // A second tick neither re-prepares nor commits again.
  const head = git(f.repo, ['rev-parse', 'HEAD']);
  await runWorkspaceWatcherAutopilot({ dataDir: f.dataDir });
  assert.equal(git(f.repo, ['rev-parse', 'HEAD']), head);
});

test('a leaf without a verified PASS blocks the tree: no prepare, triage keeps the reason', async (t) => {
  const f = treeFixture(t, { reviewLeafB: false });
  enableAutopilot(f);
  const head = git(f.repo, ['rev-parse', 'HEAD']);
  const prepared = await prepareAutomaticTreeIntegrations({ workspaceFolder: f.repo, dataDir: f.dataDir, policy: { autoIntegrate: true } });
  assert.deepEqual(prepared.prepared, []);
  assert.deepEqual(prepared.skipped, [{ rootId: f.root.id, reason: 'leaf_review_not_passed', blockers: [{ todoId: f.leafB.id, reason: 'review_pending' }] }]);
  await runWorkspaceWatcherAutopilot({ dataDir: f.dataDir });
  const root = getTodoById(f.dataDir, f.repo, f.root.id);
  assert.equal(root.integration?.state || '', '');
  assert.equal(git(f.repo, ['rev-parse', 'HEAD']), head);
  assert.equal(readWorktreeRegistry({ dataDir: f.dataDir }).items[f.root.id].executionState, 'active');
  // The triage signal still fires and names the blocking leaf.
  const items = (await loadTodosData(f.dataDir, f.repo)).items;
  const signals = computeTriageSignals({ items, now: Date.now() + 72 * 3600000, worktreeRecords: [{ todoId: f.root.id }] });
  const tree = signals.find((entry) => entry.signal === 'tree_done_unintegrated');
  assert.ok(tree, JSON.stringify(signals));
  assert.equal(tree.evidence.autoIntegration, 'leaf_review_not_passed');
  assert.deepEqual(tree.evidence.reviewBlockers, [{ todoId: f.leafB.id, reason: 'review_pending' }]);
});

test('an active Watcher cycle on a leaf blocks the tree prepare', async (t) => {
  const f = treeFixture(t);
  enableAutopilot(f);
  mutateWorkspaceWatcherRow(f.repo, () => ({
    activeCycles: [{ cycleId: 'cycle-live', chatId: 'chat-live', todoIds: [f.leafB.id], startedAt: new Date().toISOString(), phase: 'running' }],
  }), { dataDir: f.dataDir });
  const prepared = await prepareAutomaticTreeIntegrations({ workspaceFolder: f.repo, dataDir: f.dataDir, policy: { autoIntegrate: true } });
  assert.deepEqual(prepared.prepared, []);
  assert.equal(prepared.skipped[0]?.reason, 'watcher_cycle_active', JSON.stringify(prepared));
  assert.equal(getTodoById(f.dataDir, f.repo, f.root.id).integration?.state || '', '');
  assert.equal(readWorktreeRegistry({ dataDir: f.dataDir }).items[f.root.id].executionState, 'active');
});

test('autoIntegrate false does nothing for a finished tree', async (t) => {
  const f = treeFixture(t);
  enableAutopilot(f, { autoIntegrate: false });
  const head = git(f.repo, ['rev-parse', 'HEAD']);
  const direct = await prepareAutomaticTreeIntegrations({ workspaceFolder: f.repo, dataDir: f.dataDir, policy: { autoIntegrate: false } });
  assert.deepEqual(direct, { prepared: [], skipped: [] });
  await runWorkspaceWatcherAutopilot({ dataDir: f.dataDir });
  assert.equal(getTodoById(f.dataDir, f.repo, f.root.id).integration?.state || '', '');
  assert.equal(git(f.repo, ['rev-parse', 'HEAD']), head);
  assert.equal(readWorktreeRegistry({ dataDir: f.dataDir }).items[f.root.id].executionState, 'active');
});

test('a leaf reopened after the prepare stops the automatic root integration', async (t) => {
  const f = treeFixture(t);
  enableAutopilot(f);
  const prepared = await prepareAutomaticTreeIntegrations({ workspaceFolder: f.repo, dataDir: f.dataDir, policy: { autoIntegrate: true } });
  assert.equal(prepared.prepared.length, 1, JSON.stringify(prepared));
  const leaf = getTodoById(f.dataDir, f.repo, f.leafA.id);
  updateTodo(f.dataDir, f.repo, f.leafA.id, { status: 'ready', expectedUpdatedAt: leaf.updatedAt });
  const head = git(f.repo, ['rev-parse', 'HEAD']);
  const outcome = await automaticallyIntegrateWorkspaceTodo({ workspaceFolder: f.repo, dataDir: f.dataDir, todoId: f.root.id, policy: { autoIntegrate: true }, deps: { gates: () => {} } });
  assert.deepEqual({ ok: outcome.ok, reason: outcome.reason, skipped: outcome.skipped }, { ok: false, reason: AUTO_INTEGRATE_TREE_REVIEW, skipped: true });
  assert.equal(git(f.repo, ['rev-parse', 'HEAD']), head);
});

test('a conflicting tree patch is rejected with a reason and leaves stay done', async (t) => {
  const f = treeFixture(t);
  enableAutopilot(f);
  // HEAD moved on and touches the same new file differently.
  fs.writeFileSync(path.join(f.repo, 'a.txt'), 'someone else\n');
  git(f.repo, ['add', 'a.txt']);
  git(f.repo, ['commit', '-qm', 'conflicting change']);
  const prepared = await prepareAutomaticTreeIntegrations({ workspaceFolder: f.repo, dataDir: f.dataDir, policy: { autoIntegrate: true } });
  assert.equal(prepared.prepared.length, 1, JSON.stringify(prepared));
  const outcome = await automaticallyIntegrateWorkspaceTodo({ workspaceFolder: f.repo, dataDir: f.dataDir, todoId: f.root.id, policy: { autoIntegrate: true }, deps: { gates: () => {} } });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, 'integration_conflict', JSON.stringify(outcome));
  const root = getTodoById(f.dataDir, f.repo, f.root.id);
  assert.equal(root.integration.state, 'rejected');
  assert.match(root.integration.reason, /integration_conflict/);
  assert.match(root.body, /Automatic integration returned for correction: integration_conflict/);
  for (const leaf of [f.leafA, f.leafB]) assert.equal(getTodoById(f.dataDir, f.repo, leaf.id).status, 'done');
  // A rejected root is not prepared again by the next tick.
  const again = await prepareAutomaticTreeIntegrations({ workspaceFolder: f.repo, dataDir: f.dataDir, policy: { autoIntegrate: true } });
  assert.deepEqual(again, { prepared: [], skipped: [] });
});

test('an enforced review gate accepts the derived root result through its leaves', async (t) => {
  const f = treeFixture(t);
  enableAutopilot(f, { requireReviewForDone: 'enforce' });
  const statusBefore = getTodoById(f.dataDir, f.repo, f.root.id).status;
  const prepared = await prepareAutomaticTreeIntegrations({ workspaceFolder: f.repo, dataDir: f.dataDir, policy: { autoIntegrate: true } });
  assert.equal(prepared.prepared.length, 1, JSON.stringify(prepared));
  const root = getTodoById(f.dataDir, f.repo, f.root.id);
  assert.equal(root.integration.state, 'ready');
  assert.equal(root.status, statusBefore, 'the prepare preserves the root status');
});

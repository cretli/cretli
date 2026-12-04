/**
 * Worktree result persistence and manual integration (contract §8.3, §8.4,
 * §8.10, §8.13, §9.1).
 *
 * Every Git repository lives under os.tmpdir(). Covered here: the diff includes
 * new/untracked files, a worktree PASS records a result and keeps the todo
 * `doing`, selection/recovery gates exclude it, confirm unblocks a sequential
 * sibling, and reject/cleanup preserve the worktree.
 */

import './helpers/isolated-data-dir.js';
import './fixtures/fake-transport.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { addTodo, getTodoById, loadTodosData, updateTodo } from '../lib/persist/todos-legacy-adapter.js';
import { fingerprintTodoMaterial } from '../lib/todo-integration-proof.js';
import { createDelegationRecord, updateDelegationRecord } from '../lib/persist/delegations-persist.js';
import { getWorkspaceWatcher, upsertWorkspaceWatcher } from '../lib/persist/workspace-watchers-persist.js';
import {
  getWorktreeRecord,
  readWorktreeRegistry,
} from '../lib/persist/worktree-registry-persist.js';
import { listReadyTodoLeaves, isTodoNodeBlocked } from '../lib/todo-tree.js';
import { pickNextWorkspaceReadyTodo } from '../lib/workspace-watcher.js';
import { classifyWorkspaceDoingTodo } from '../lib/workspace-watcher-recovery.js';
import { recoverWorkspaceWatcherTodo } from '../lib/workspace-watcher-todo-recover.js';
import { startWorkspaceWatcherCycle, reportWorkspaceWatcherCycle } from '../lib/workspace-watcher-cycle.js';
import { acquireIntegrationLock } from '../lib/integration-lock.js';
import { releaseWorkspaceWatcherCycleTodoClaim } from '../lib/workspace-watcher-cycle-close.js';
import { prepareWorkspaceWatcherExecution } from '../lib/workspace-watcher-worktree.js';
import { applyWorktreeExecutionPatch, collectWorktreeExecutionDiff } from '../lib/worktree/git-worktree.ts';
import { ensureWorktree, removeWorktree } from '../lib/worktree-manager.js';
import { buildWorkspaceWatcherCyclePromptPlan } from '../lib/workspace-watcher-prompt.js';
import {
  confirmWorkspaceTodoIntegration,
  hasCurrentTodoIntegrationDecision,
  isManuallyPreparedDoneTodo,
  isTodoAwaitingIntegration,
  markTodoIntegrationReady,
  prepareWorktreeIntegrationResult,
  resolveIntegrationTargetFromItems,
  rejectWorkspaceTodoIntegration,
} from '../lib/workspace-watcher-integration.js';
import { WORKTREE_ERROR_CODES, WorktreeError } from '../lib/worktree/worktree-errors.ts';
import { createTempRepo, git, tempDir, worktreeConfig } from './helpers/temp-git-repo.js';

const T0 = Date.parse('2026-06-01T10:00:00.000Z');

/**
 * @param {string} name
 * @returns {{ dataDir: string, baseDir: string, repo: string, cleanup: () => void }}
 */
function makeSuite(name) {
  const dataDir = tempDir(`cretli-int-data-${name}-`);
  const baseDir = tempDir(`cretli-int-base-${name}-`);
  const repo = createTempRepo().dir;
  return {
    dataDir,
    baseDir,
    repo,
    cleanup: () => {
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(baseDir, { recursive: true, force: true });
      fs.rmSync(repo, { recursive: true, force: true });
    },
  };
}

/**
 * @param {string} dataDir
 * @param {string} repo
 * @param {object} [extra]
 * @returns {object}
 */
function addReadyTodo(dataDir, repo, title, extra = {}) {
  return addTodo(dataDir, repo, { title, status: 'ready', ...extra }).item;
}

/**
 * @param {string} repo
 * @param {string} dataDir
 * @param {boolean} [withLayout]
 * @returns {object}
 */
function setAutopilotWorktree(repo, dataDir, baseDir, options = {}) {
  return upsertWorkspaceWatcher(repo, {
    mode: 'autopilot',
    policy: {
      requirePlanApproval: false,
      cooldownMs: 0,
      maxCyclesPerDay: 25,
      maxParallel: options.maxParallel || 1,
      executionMode: 'worktree',
      worktree: worktreeConfig(baseDir),
    },
  }, { dataDir });
}

/**
 * @returns {object}
 */
function cycleDeps() {
  return {
    addChat: (_session, title, _wf, _folder, _model, extras) => ({ id: extras.id, title }),
    startChatRun: async () => ({ runId: 'run-1', accepted: true }),
    // Deterministic orchestrator seam: the ambient harness catalog / usage
    // ledger must not decide whether a worktree-preparation test can start.
    resolveWorkspaceWatcherOrchestrator: async () => ({ ok: true, harness: 'mock', model: 'cheap', source: 'policy' }),
    selectModelPick: () => ({ ok: true, pick: { harness: 'mock', model: 'cheap' } }),
    probeChatRunLiveness: () => ({ known: true, busy: true, reason: 'busy' }),
    notify: () => false,
  };
}

/**
 * Start one worktree cycle for the todo and return its chat id.
 *
 * @param {{ dataDir: string, repo: string }} suite
 * @param {object} todo
 * @returns {Promise<string>}
 */
async function startCycle(suite, todo) {
  const deps = cycleDeps();
  const tick = {
    watcher: getWorkspaceWatcher(suite.repo, { dataDir: suite.dataDir }),
    decision: { kind: 'start_cycle', planOnly: false, nextTodoId: todo.id },
    snapshot: {
      readyLeaves: [{
        id: todo.id,
        updatedAt: getTodoById(suite.dataDir, suite.repo, todo.id).updatedAt,
        title: todo.title,
      }],
    },
  };
  const started = await startWorkspaceWatcherCycle({
    workspaceFolder: suite.repo,
    dataDir: suite.dataDir,
    now: T0,
    tick,
    token: `lease-${todo.id.slice(0, 8)}`,
    deps,
  });
  assert.equal(started.started, true, JSON.stringify(started));
  return String(started.cycle.chatId);
}

/**
 * @param {{ dataDir: string, repo: string }} suite
 * @param {string} chatId
 * @param {object} todo
 * @param {object} [extra]
 * @returns {object}
 */
async function reportPass(suite, chatId, todo, extra = {}) {
  return await reportWorkspaceWatcherCycle({
    workspaceFolder: suite.repo,
    dataDir: suite.dataDir,
    now: T0 + 60_000,
    sourceChatId: chatId,
    outcome: 'success',
    todoIds: [todo.id],
    ...extra,
  });
}

test('listReadyTodoLeaves and the pick exclude an integration-ready leaf', () => {
  const items = [
    { id: 'parent', title: 'p', status: 'doing', runMode: 'sequential', siblingIndex: 0 },
    { id: 's1', title: 's1', status: 'doing', parentId: 'parent', siblingIndex: 0, integration: { state: 'ready' } },
    { id: 's2', title: 's2', status: 'ready', parentId: 'parent', siblingIndex: 1 },
  ];
  const ready = listReadyTodoLeaves(items);
  assert.equal(ready.length, 0, 'integration-ready s1 is excluded and s2 waits for it');
  assert.equal(isTodoNodeBlocked(items, items[2]), true);
  assert.equal(pickNextWorkspaceReadyTodo({ readyLeaves: ready }), null);
  // Defensive: even a forced `ready` status does not make it pickable.
  const forced = items.map((row) => (row.id === 's1' ? { ...row, status: 'ready' } : row));
  assert.equal(listReadyTodoLeaves(forced).length, 0);
});

test('resolveIntegrationTargetFromItems reuses list indexes and sees appended todos', () => {
  const items = [
    { id: 'root', title: 'root', status: 'doing' },
    { id: 'child', title: 'child', status: 'done', parentId: 'root' },
  ];
  const registry = { root: { id: 'root', worktreePath: '/tmp/live-worktree', integrationState: 'ready' } };
  const first = resolveIntegrationTargetFromItems(undefined, 'child', items, registry);
  const repeated = resolveIntegrationTargetFromItems(undefined, 'child', items, registry);
  assert.deepEqual(repeated, first);
  assert.equal(first.targetId, 'root');
  assert.equal(first.target, items[0]);

  items.push({ id: 'new-child', title: 'new child', status: 'done', parentId: 'root' });
  const appended = resolveIntegrationTargetFromItems(undefined, 'new-child', items, registry);
  assert.equal(appended.targetId, 'root');
  assert.equal(appended.target, items[0]);
  assert.equal(appended.items, items);
});

test('collectWorktreeExecutionDiff includes tracked changes and new files', async (t) => {
  const suite = makeSuite('diff');
  t.after(suite.cleanup);
  const todoId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const prepared = await prepareWorkspaceWatcherExecution({
    todoId,
    workspaceFolder: suite.repo,
    todo: { executionMode: 'worktree' },
    policy: { executionMode: 'worktree', worktree: worktreeConfig(suite.baseDir) },
    dataDir: suite.dataDir,
  });
  fs.writeFileSync(path.join(prepared.record.worktreePath, 'README.md'), '# changed\n');
  fs.writeFileSync(path.join(prepared.record.worktreePath, 'new-file.txt'), 'brand new\n');
  const diff = collectWorktreeExecutionDiff({
    worktreePath: prepared.record.worktreePath,
    baseCommit: prepared.record.baseCommit,
  });
  const paths = diff.changedFiles.map((entry) => entry.path).sort();
  assert.deepEqual(paths, ['README.md', 'new-file.txt']);
  assert.match(diff.patch, /new file mode/);
  assert.match(diff.patch, /new-file\.txt/);
});

test('snapshot integration applies a reviewed patch without changing the user index', (t) => {
  const suite = makeSuite('snapshot-apply');
  t.after(suite.cleanup);
  fs.appendFileSync(path.join(suite.repo, 'README.md'), 'local change\n');
  const created = ensureWorktree({ todoId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', workspaceFolder: suite.repo, mode: 'worktree', config: worktreeConfig(suite.baseDir), registryOptions: { dataDir: suite.dataDir }, dirtyPolicy: 'snapshot' });
  fs.writeFileSync(path.join(created.record.worktreePath, 'README.md'), '# agent result\n');
  const diff = collectWorktreeExecutionDiff({ worktreePath: created.record.worktreePath, baseCommit: created.record.baseCommit });
  const patchPath = path.join(suite.dataDir, 'snapshot.patch');
  fs.writeFileSync(patchPath, diff.patch);
  const indexBefore = git(suite.repo, ['write-tree']).trim();
  const applied = applyWorktreeExecutionPatch({ workspaceFolder: suite.repo, baseCommit: created.record.baseCommit, patchPath });
  assert.equal(applied.applied, true);
  assert.equal(fs.readFileSync(path.join(suite.repo, 'README.md'), 'utf8'), '# agent result\n');
  assert.equal(git(suite.repo, ['write-tree']).trim(), indexBefore);
});

test('snapshot integration refuses a same-path conflict without changing the workspace', (t) => {
  const suite = makeSuite('snapshot-conflict');
  t.after(suite.cleanup);
  fs.appendFileSync(path.join(suite.repo, 'README.md'), 'snapshot line\n');
  const created = ensureWorktree({ todoId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', workspaceFolder: suite.repo, mode: 'worktree', config: worktreeConfig(suite.baseDir), registryOptions: { dataDir: suite.dataDir }, dirtyPolicy: 'snapshot' });
  fs.writeFileSync(path.join(created.record.worktreePath, 'README.md'), '# agent result\n');
  const diff = collectWorktreeExecutionDiff({ worktreePath: created.record.worktreePath, baseCommit: created.record.baseCommit });
  const patchPath = path.join(suite.dataDir, 'snapshot.patch');
  fs.writeFileSync(patchPath, diff.patch);
  fs.writeFileSync(path.join(suite.repo, 'README.md'), '# user changed the same file\n');
  const before = fs.readFileSync(path.join(suite.repo, 'README.md'), 'utf8');
  assert.throws(
    () => applyWorktreeExecutionPatch({ workspaceFolder: suite.repo, baseCommit: created.record.baseCommit, patchPath }),
    (error) => error.code === WORKTREE_ERROR_CODES.INTEGRATION_CONFLICT
      && Array.isArray(error.details?.conflicts)
      && error.details.conflicts.includes('README.md'),
  );
  assert.equal(fs.readFileSync(path.join(suite.repo, 'README.md'), 'utf8'), before);
});

test('a worktree PASS records the result, keeps the todo doing and is replay-safe', async (t) => {
  const suite = makeSuite('pass');
  t.after(suite.cleanup);
  const todo = addReadyTodo(suite.dataDir, suite.repo, 'integrate me', { executionMode: 'worktree' });
  setAutopilotWorktree(suite.repo, suite.dataDir, suite.baseDir);
  const chatId = await startCycle(suite, todo);
  const record = getWorktreeRecord(todo.id, { dataDir: suite.dataDir });
  fs.writeFileSync(path.join(record.worktreePath, 'feature.js'), 'export const x = 1;\n');
  fs.writeFileSync(path.join(record.worktreePath, 'README.md'), '# integrated\n');

  const first = await reportPass(suite, chatId, todo, { cycleId: String(getWorkspaceWatcher(suite.repo, { dataDir: suite.dataDir }).activeCycles[0].cycleId), reportId: 'r-1' });
  assert.equal(first.ok, true, first.reason);
  assert.equal(first.closed, true);

  const after = getTodoById(suite.dataDir, suite.repo, todo.id);
  assert.equal(after.status, 'doing', 'a PASS in a worktree never returns the leaf to ready');
  assert.equal(isTodoAwaitingIntegration(after), true);
  assert.equal(after.claimedByChatId, undefined, 'the claim is released');
  assert.equal(String(after.integration?.cycleId || '').length > 0, true);
  assert.equal(getWorkspaceWatcher(suite.repo, { dataDir: suite.dataDir }).activeCycles.length, 0, 'the cycle is closed');

  const stored = getWorktreeRecord(todo.id, { dataDir: suite.dataDir });
  assert.equal(stored.integrationState, 'ready');
  assert.equal(stored.executionState, 'execution_closed');
  const cycleId = Object.keys(stored.results)[0];
  assert.ok(cycleId, 'the result is stored by cycle id');
  assert.equal(stored.results[cycleId].changedFiles.some((entry) => entry.path === 'feature.js'), true);
  assert.equal(fs.existsSync(stored.results[cycleId].patchPath), true);
  // No review job ran in this cycle, so the artifact is honest: no hardcoded PASS.
  assert.equal(stored.results[cycleId].review.outcome, 'unknown');
  assert.equal(stored.results[cycleId].review.verified, false);
  assert.equal(stored.results[cycleId].review.attemptId, '');
  assert.equal(after.integration?.reviewOutcome, 'unknown', 'the pointer carries the artifact outcome, not a PASS');
  const revision = readWorktreeRegistry({ dataDir: suite.dataDir }).revision;

  // A repeated report is a replay and must not double-count or lose the result.
  const replay = await reportPass(suite, chatId, todo, { cycleId, reportId: 'r-1' });
  assert.equal(replay.replayed, true);
  const reloaded = getWorktreeRecord(todo.id, { dataDir: suite.dataDir });
  assert.equal(Object.keys(reloaded.results).length, 1);
  assert.equal(readWorktreeRegistry({ dataDir: suite.dataDir }).revision, revision);
  assert.equal(fs.existsSync(reloaded.results[cycleId].patchPath), true);

  // A lost claim (already released, or owned by another chat) must not move the
  // integration-ready leaf back to ready or drop the result.
  const lostChatRelease = await releaseWorkspaceWatcherCycleTodoClaim({
    workspaceFolder: suite.repo,
    todoId: todo.id,
    chatId: 'some-other-chat',
    cycleId,
    dataDir: suite.dataDir,
    now: T0 + 90_000,
  });
  assert.equal(lostChatRelease, false);
  const afterLost = getTodoById(suite.dataDir, suite.repo, todo.id);
  assert.equal(afterLost.status, 'doing');
  assert.equal(isTodoAwaitingIntegration(afterLost), true);
  assert.equal(Object.keys(getWorktreeRecord(todo.id, { dataDir: suite.dataDir }).results).length, 1);
});

test('cycle close is not gated: an active integration lock on the same todo still prepares its result', async (t) => {
  const suite = makeSuite('locked-close');
  t.after(suite.cleanup);
  const todo = addReadyTodo(suite.dataDir, suite.repo, 'finish under lock', { executionMode: 'worktree' });
  setAutopilotWorktree(suite.repo, suite.dataDir, suite.baseDir);
  const chatId = await startCycle(suite, todo);
  const record = getWorktreeRecord(todo.id, { dataDir: suite.dataDir });
  fs.writeFileSync(path.join(record.worktreePath, 'feature.js'), 'export const x = 1;\n');
  // A flow is integrating THIS todo right now; the cycle close must still run.
  acquireIntegrationLock({ dataDir: suite.dataDir, workspaceFolder: suite.repo, owner: 'single', todoId: todo.id, chatId: 'chat-int' });

  const cycleId = String(getWorkspaceWatcher(suite.repo, { dataDir: suite.dataDir }).activeCycles[0].cycleId);
  const closed = await reportPass(suite, chatId, todo, { cycleId, reportId: 'r-lock' });
  assert.equal(closed.ok, true, closed.reason);
  assert.equal(closed.closed, true);

  const after = getTodoById(suite.dataDir, suite.repo, todo.id);
  assert.equal(after.status, 'doing', 'the leaf is not returned to ready for a paid re-run');
  assert.equal(isTodoAwaitingIntegration(after), true, 'the leaf stays eligible for smart-merge / bulk integrate');
  const stored = getWorktreeRecord(todo.id, { dataDir: suite.dataDir });
  assert.equal(stored.integrationState, 'ready');
  assert.equal(Object.keys(stored.results).length, 1);
  assert.equal(getWorkspaceWatcher(suite.repo, { dataDir: suite.dataDir }).activeCycles.length, 0);
});

test('a worktree integration result pins the cycle review evidence to the attempt', async (t) => {
  const suite = makeSuite('evidence');
  t.after(suite.cleanup);
  const todo = addReadyTodo(suite.dataDir, suite.repo, 'reviewed integration', { executionMode: 'worktree' });
  setAutopilotWorktree(suite.repo, suite.dataDir, suite.baseDir);
  const chatId = await startCycle(suite, todo);
  const record = getWorktreeRecord(todo.id, { dataDir: suite.dataDir });
  fs.writeFileSync(path.join(record.worktreePath, 'reviewed.js'), 'reviewed\n');

  // The cycle's own implement + independent review, keyed to the cycle chat and
  // this leaf. The integration result must record these concrete attempts.
  const impl = createDelegationRecord({
    parentChatId: chatId,
    workspaceFolder: suite.repo,
    executor: { transport: 'testfake', model: 'gpt-5' },
    assignment: 'implement',
    executionMode: 'agent',
    leafId: todo.id,
    queuedAt: '2026-06-01T10:00:01.000Z',
  });
  updateDelegationRecord(impl.id, {
    status: 'completed',
    startedAt: '2026-06-01T10:00:01.000Z',
    finishedAt: '2026-06-01T10:00:02.000Z',
  });
  const review = createDelegationRecord({
    parentChatId: chatId,
    workspaceFolder: suite.repo,
    executor: { transport: 'testfake', model: 'testfakeb-chat' },
    assignment: 'review',
    executionMode: 'agent',
    leafId: todo.id,
    reviewSubject: 'code',
    reviewSubjectSource: 'explicit',
    queuedAt: '2026-06-01T10:00:02.000Z',
  });
  updateDelegationRecord(review.id, {
    status: 'completed',
    startedAt: '2026-06-01T10:00:02.000Z',
    finishedAt: '2026-06-01T10:00:03.000Z',
    report: 'VERDICT: PASS',
    reportVerdict: 'PASS',
  });

  const cycleId = String(getWorkspaceWatcher(suite.repo, { dataDir: suite.dataDir }).activeCycles[0].cycleId);
  const reported = await reportPass(suite, chatId, todo, { cycleId, reportId: 'ev-1' });
  assert.equal(reported.ok, true, reported.reason);

  const stored = getWorktreeRecord(todo.id, { dataDir: suite.dataDir });
  const result = stored.results[cycleId];
  assert.equal(result.review.outcome, 'PASS');
  assert.equal(result.review.verified, true);
  assert.equal(result.review.attemptId, review.attemptId);
  assert.equal(result.review.delegationId, review.id);
  assert.equal(result.review.implementerAttemptId, impl.attemptId);
  assert.equal(result.review.independence, 'different_base_model');
  assert.equal(result.cycleId, cycleId, 'the evidence is pinned to this cycle');
  assert.ok(result.materialRevision, 'the evidence is pinned to the material revision');
});

test('a worktree PASS does not unblock the next sequential sibling; confirm does', async (t) => {
  const suite = makeSuite('sequential');
  t.after(suite.cleanup);
  const parent = addTodo(suite.dataDir, suite.repo, { title: 'parent', status: 'ready', runMode: 'sequential' }).item;
  const s1 = addReadyTodo(suite.dataDir, suite.repo, 'first', { parentId: parent.id, siblingIndex: 0, executionMode: 'worktree' });
  const s2 = addReadyTodo(suite.dataDir, suite.repo, 'second', { parentId: parent.id, siblingIndex: 1, executionMode: 'worktree' });
  setAutopilotWorktree(suite.repo, suite.dataDir, suite.baseDir);
  assert.deepEqual(listReadyTodoLeaves(loadTodosData(suite.dataDir, suite.repo).items).map((row) => row.id), [s1.id]);

  const chatId = await startCycle(suite, s1);
  const record = getWorktreeRecord(s1.id, { dataDir: suite.dataDir });
  fs.writeFileSync(path.join(record.worktreePath, 's1.js'), 's1\n');
  const cycleId = String(getWorkspaceWatcher(suite.repo, { dataDir: suite.dataDir }).activeCycles[0].cycleId);
  await reportPass(suite, chatId, s1, { cycleId, reportId: 'seq-1' });

  let items = loadTodosData(suite.dataDir, suite.repo).items;
  assert.equal(listReadyTodoLeaves(items).length, 0, 's2 stays blocked while s1 awaits integration');

  const sourceCommit = git(suite.repo, ['rev-parse', 'HEAD']).trim();
  fs.copyFileSync(path.join(record.worktreePath, 's1.js'), path.join(suite.repo, 's1.js'));
  git(suite.repo, ['add', 's1.js']);
  git(suite.repo, ['commit', '-qm', 'integrate sequential task']);
  const targetCommit = git(suite.repo, ['rev-parse', 'HEAD']).trim();

  const confirmed = await confirmWorkspaceTodoIntegration({
    todoId: s1.id,
    workspaceFolder: suite.repo,
    dataDir: suite.dataDir,
    expectedUpdatedAt: getTodoById(suite.dataDir, suite.repo, s1.id).updatedAt,
    now: T0 + 120_000,
    proof: {
      targetBranch: 'main',
      targetCommit,
      sourceCommit,
      materialRevision: getTodoById(suite.dataDir, suite.repo, s1.id).integration.materialRevision,
      changeRef: `TODO ${s1.id}: s1.js worktree result`,
      changeAttested: true,
    },
  });
  assert.equal(confirmed.ok, true, confirmed.reason);
  assert.equal(getTodoById(suite.dataDir, suite.repo, s1.id).status, 'done');
  items = loadTodosData(suite.dataDir, suite.repo).items;
  assert.deepEqual(listReadyTodoLeaves(items).map((row) => row.id), [s2.id]);
});

test('integration-ready recovery is user_action and never auto-releases', async (t) => {
  const suite = makeSuite('recovery');
  t.after(suite.cleanup);
  const todo = addReadyTodo(suite.dataDir, suite.repo, 'await', { executionMode: 'worktree' });
  setAutopilotWorktree(suite.repo, suite.dataDir, suite.baseDir);
  const chatId = await startCycle(suite, todo);
  const record = getWorktreeRecord(todo.id, { dataDir: suite.dataDir });
  fs.writeFileSync(path.join(record.worktreePath, 'x.js'), 'x\n');
  const cycleId = String(getWorkspaceWatcher(suite.repo, { dataDir: suite.dataDir }).activeCycles[0].cycleId);
  await reportPass(suite, chatId, todo, { cycleId, reportId: 'rec-1' });

  const item = getTodoById(suite.dataDir, suite.repo, todo.id);
  const state = classifyWorkspaceDoingTodo({
    item,
    items: [item],
    index: new Map([[item.id, item]]),
    childParentIds: new Set(),
    delegations: [],
    cycles: [],
    probe: () => ({ known: true, busy: false, reason: 'idle' }),
    isCycleChatAlive: () => false,
    getChat: () => null,
    now: T0 + 120_000,
  });
  assert.equal(state.state, 'user_action');
  assert.equal(state.reason, 'integration_ready');

  const recovered = await recoverWorkspaceWatcherTodo({
    workspaceFolder: suite.repo,
    dataDir: suite.dataDir,
    todoId: todo.id,
    expectedUpdatedAt: item.updatedAt,
    now: T0 + 130_000,
  });
  assert.equal(recovered.outcome, 'user-action');
  assert.equal(getTodoById(suite.dataDir, suite.repo, todo.id).status, 'doing');
});

test('reject returns the todo to ready and preserves worktree, patch and cleanup guard', async (t) => {
  const suite = makeSuite('reject');
  t.after(suite.cleanup);
  const todo = addReadyTodo(suite.dataDir, suite.repo, 'reject me', { executionMode: 'worktree' });
  setAutopilotWorktree(suite.repo, suite.dataDir, suite.baseDir);
  const chatId = await startCycle(suite, todo);
  const record = getWorktreeRecord(todo.id, { dataDir: suite.dataDir });
  fs.writeFileSync(path.join(record.worktreePath, 'work.js'), 'work\n');
  const cycleId = String(getWorkspaceWatcher(suite.repo, { dataDir: suite.dataDir }).activeCycles[0].cycleId);
  await reportPass(suite, chatId, todo, { cycleId, reportId: 'rej-1' });
  const patchPath = getWorktreeRecord(todo.id, { dataDir: suite.dataDir }).results[cycleId].patchPath;

  const rejected = await rejectWorkspaceTodoIntegration({
    todoId: todo.id,
    workspaceFolder: suite.repo,
    dataDir: suite.dataDir,
    expectedUpdatedAt: getTodoById(suite.dataDir, suite.repo, todo.id).updatedAt,
    reason: 'needs changes',
    now: T0 + 120_000,
  });
  assert.equal(rejected.ok, true, rejected.reason);
  const after = getTodoById(suite.dataDir, suite.repo, todo.id);
  assert.equal(after.status, 'ready');
  assert.equal(after.integration?.state, 'rejected');
  assert.equal(getWorktreeRecord(todo.id, { dataDir: suite.dataDir }).integrationState, 'rejected');
  assert.equal(fs.existsSync(record.worktreePath), true, 'the worktree is preserved');
  assert.equal(fs.existsSync(patchPath), true, 'the patch is preserved');

  // Cleanup refuses unaccepted work without an explicit discard confirmation.
  assert.throws(
    () => removeWorktree({
      todoId: todo.id,
      registryOptions: { dataDir: suite.dataDir },
      hasActiveAgent: () => false,
    }),
    (error) => error instanceof WorktreeError && error.code === WORKTREE_ERROR_CODES.UNACCEPTED,
  );
  const removed = removeWorktree({
    todoId: todo.id,
    registryOptions: { dataDir: suite.dataDir },
    hasActiveAgent: () => false,
    confirmation: { discard: true, worktreePath: record.worktreePath, branch: record.branch },
  });
  assert.equal(removed.removed, true);
});

test('the cycle prompt tells a worktree orchestrator not to mark the todo done', () => {
  const base = {
    workspaceFolder: '/tmp/ws',
    watcher: { policy: { requirePlanApproval: false } },
    decision: { planOnly: false },
    todo: { id: 'todo-1', title: 't' },
    cycleId: 'c1',
    chatId: 'ch1',
  };
  const worktree = buildWorkspaceWatcherCyclePromptPlan({ ...base, executionMode: 'worktree' });
  assert.match(worktree.prompt, /do NOT mark this todo done/i);
  assert.match(worktree.prompt, /manual human integration/);
  // Mid-cycle `todo_integration prepare` is refused (watcher_cycle_active); the prompt says why.
  assert.match(worktree.prompt, /never call `todo_integration`: the server integrates after the review PASS/);
  const project = buildWorkspaceWatcherCyclePromptPlan({ ...base, executionMode: 'project' });
  assert.doesNotMatch(project.prompt, /do NOT mark this todo done/i);
  assert.match(project.prompt, /mark this todo done with `todo_update`/);
});

test('prepareWorktreeIntegrationResult is idempotent-tagged and stores the material revision', async (t) => {
  const suite = makeSuite('prepare');
  t.after(suite.cleanup);
  const todoId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const prepared = await prepareWorkspaceWatcherExecution({
    todoId,
    workspaceFolder: suite.repo,
    todo: { executionMode: 'worktree' },
    policy: { executionMode: 'worktree', worktree: worktreeConfig(suite.baseDir) },
    dataDir: suite.dataDir,
  });
  fs.writeFileSync(path.join(prepared.record.worktreePath, 'a.js'), 'a\n');
  const record = getWorktreeRecord(todoId, { dataDir: suite.dataDir });
  const result = await prepareWorktreeIntegrationResult({
    todoId,
    cycleId: 'cycle-prep',
    workspaceFolder: suite.repo,
    dataDir: suite.dataDir,
    record,
    outcome: 'success',
    reviewVerified: true,
  });
  assert.equal(result.cycleId, 'cycle-prep');
  assert.equal(result.baseCommit, record.baseCommit);
  assert.match(result.materialRevision, /^[0-9a-f]{12}\+/);
  assert.equal(result.changedFiles.some((entry) => entry.path === 'a.js'), true);
  assert.equal(result.patchBytes > 0, true);
  const again = await prepareWorktreeIntegrationResult({
    todoId,
    cycleId: 'cycle-prep',
    workspaceFolder: suite.repo,
    dataDir: suite.dataDir,
    record,
    outcome: 'success',
    reviewVerified: true,
  });
  assert.equal(again.resultHash, result.resultHash, 'the same work hashes identically');
});

test('resolveIntegrationTargetFromItems index survives same-length in-place edits', () => {
  const items = [
    { id: 'root', title: 'root', status: 'doing' },
    { id: 'child', title: 'child', status: 'done', parentId: 'root' },
  ];
  const registry = { root: { id: 'root', worktreePath: '/tmp/live-worktree', integrationState: 'ready' } };
  assert.equal(resolveIntegrationTargetFromItems(undefined, 'child', items, registry).target, items[0]);
  const replacement = { id: 'root', title: 'root v2', status: 'doing' };
  items[0] = replacement;
  assert.equal(resolveIntegrationTargetFromItems(undefined, 'child', items, registry).target, replacement);
  items[1] = { id: 'other', title: 'other', status: 'done', parentId: 'root' };
  assert.equal(resolveIntegrationTargetFromItems(undefined, 'child', items, registry), null);
  assert.equal(resolveIntegrationTargetFromItems(undefined, 'other', items, registry).targetId, 'root');
});

test('readTodo reads one todo by id without listing the workspace', async () => {
  const { readTodo } = await import('../lib/workspace-watcher-integration.js');
  const { createLegacyJsonTodosBackend, setTodosBackend } = await import('../lib/persist/todos-store.js');
  const legacy = createLegacyJsonTodosBackend();
  const calls = { list: 0, get: [] };
  const previous = setTodosBackend({
    ...legacy,
    listTodos: () => { calls.list += 1; throw new Error('listTodos must not be called'); },
    getTodo: (_d, _c, id) => { calls.get.push(id); return id === 'a' ? { id: 'a' } : null; },
  });
  try {
    assert.deepEqual(await readTodo('/d', '/w', 'a'), { id: 'a' });
    assert.equal(await readTodo('/d', '/w', 'missing'), null);
    assert.equal(calls.list, 0);
    assert.deepEqual(calls.get, ['a', 'missing']);
  } finally {
    setTodosBackend(previous);
  }
});

test('a late cycle success never overwrites an integration confirmed while the cycle ran', async (t) => {
  const suite = makeSuite('late-success');
  t.after(suite.cleanup);
  const todo = addReadyTodo(suite.dataDir, suite.repo, 'confirmed mid-cycle', { executionMode: 'worktree' });
  setAutopilotWorktree(suite.repo, suite.dataDir, suite.baseDir);
  const chatId = await startCycle(suite, todo);
  const record = getWorktreeRecord(todo.id, { dataDir: suite.dataDir });
  fs.writeFileSync(path.join(record.worktreePath, 'feature.js'), 'export const x = 1;\n');
  // The operator lands the change and confirms it (operator_todo_integrated) before the report.
  const head = git(suite.repo, ['rev-parse', 'HEAD']).trim();
  const confirmed = await confirmWorkspaceTodoIntegration({
    workspaceFolder: suite.repo, dataDir: suite.dataDir, todoId: todo.id,
    expectedUpdatedAt: getTodoById(suite.dataDir, suite.repo, todo.id).updatedAt, proof: { commit: head },
  });
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
  assert.equal(confirmed.item.status, 'done');
  const closedRecord = getWorktreeRecord(todo.id, { dataDir: suite.dataDir });
  assert.equal(closedRecord.integrationState, 'integrated');
  assert.equal(closedRecord.executionState, 'execution_closed', 'confirm ends the execution');
  const evidence = getTodoById(suite.dataDir, suite.repo, todo.id).integration.evidence;

  const cycleId = String(getWorkspaceWatcher(suite.repo, { dataDir: suite.dataDir }).activeCycles[0].cycleId);
  const late = await reportPass(suite, chatId, todo, { cycleId, reportId: 'late-1' });
  assert.equal(late.ok, true, late.reason);
  assert.equal(late.closed, true);
  const after = getTodoById(suite.dataDir, suite.repo, todo.id);
  assert.equal(after.status, 'done', 'the late success does not force doing');
  assert.equal(after.integration.state, 'integrated');
  assert.deepEqual(after.integration.evidence, evidence);
  const stored = getWorktreeRecord(todo.id, { dataDir: suite.dataDir });
  assert.equal(stored.integrationState, 'integrated');
  assert.deepEqual(Object.keys(stored.results || {}), [], 'no new integration result is recorded');
  assert.equal(getWorkspaceWatcher(suite.repo, { dataDir: suite.dataDir }).activeCycles.length, 0);
});

test('markTodoIntegrationReady refuses a current decision but accepts a reopened todo', async (t) => {
  const suite = makeSuite('ready-guard');
  t.after(suite.cleanup);
  const todo = addTodo(suite.dataDir, suite.repo, { title: 'guarded', status: 'doing' }).item;
  const fingerprint = fingerprintTodoMaterial(getTodoById(suite.dataDir, suite.repo, todo.id));
  await updateTodo(suite.dataDir, suite.repo, todo.id, {
    integration: { state: 'integrated', cycleId: 'c-1', evidence: { confirmedAt: new Date(T0).toISOString(), todoMaterialFingerprint: fingerprint } },
  });
  const current = getTodoById(suite.dataDir, suite.repo, todo.id);
  assert.equal(hasCurrentTodoIntegrationDecision(current), true);
  const refused = await markTodoIntegrationReady({
    todoId: todo.id, workspaceFolder: suite.repo, dataDir: suite.dataDir, cycleId: 'c-2', result: { resultHash: 'h' },
  });
  assert.deepEqual({ ok: refused.ok, reason: refused.reason }, { ok: false, reason: 'already_integrated' });
  assert.equal(getTodoById(suite.dataDir, suite.repo, todo.id).integration.state, 'integrated');
  // A new Watcher claim changes the execution, so the old proof is no longer current.
  await updateTodo(suite.dataDir, suite.repo, todo.id, { execution: { attemptId: 'a-2', cycleId: 'c-2', source: 'watcher_claim', phase: 'claimed', at: new Date(T0).toISOString() } });
  assert.equal(hasCurrentTodoIntegrationDecision(getTodoById(suite.dataDir, suite.repo, todo.id)), false);
  // No-code decisions are current only for the material they were recorded on.
  assert.equal(hasCurrentTodoIntegrationDecision({ ...current, integration: { state: 'integrated', changeScope: 'none', noCodeMaterialFingerprint: fingerprint } }), true);
  assert.equal(hasCurrentTodoIntegrationDecision({ ...current, integration: { state: 'integrated', evidence: null } }), false);
});

test('isManuallyPreparedDoneTodo only matches a manual prepare on a done todo', () => {
  assert.equal(isManuallyPreparedDoneTodo({ status: 'done', integration: { state: 'ready', cycleId: 'manual-chat' } }), true);
  assert.equal(isManuallyPreparedDoneTodo({ status: 'doing', integration: { state: 'ready', cycleId: 'manual-chat' } }), false);
  assert.equal(isManuallyPreparedDoneTodo({ status: 'done', integration: { state: 'ready', cycleId: 'a1b2c3-cycle' } }), false);
});

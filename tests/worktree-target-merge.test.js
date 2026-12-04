/**
 * Server-started target merges in leaf worktrees: a leaf whose work conflicts
 * with the target never needs a human just to merge. The server starts
 * `git merge --no-commit <target>` (markers in the worktree), the agent
 * resolves by editing, and the server concludes the merge so the worktree diff
 * applies cleanly onto the target.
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
import {
  buildTargetMergePromptBlock,
  completeLeafTargetMerge,
  prepareWorkspaceWatcherExecution,
} from '../lib/workspace-watcher-worktree.js';
import {
  TARGET_MERGE_HUMAN_SKIP_LIMIT,
  adoptAdvancedTargetBase,
  WORKTREE_TARGET_REFRESH_CONFLICT_CODE,
  completeWorktreeTargetMerge,
  consumeTargetMergeHumanSkip,
  hasAutomaticTargetMergePath,
  listConflictMarkerFiles,
  startWorktreeTargetMerge,
  updateWorktreeState,
  verifyWorktreeRecord,
} from '../lib/worktree-manager.js';
import { buildTargetMergeOrchestratorLine, buildWorkspaceWatcherCyclePromptPlan } from '../lib/workspace-watcher-prompt.js';
import { commitFile, createTempRepo, git, tempDir, worktreeConfig } from './helpers/temp-git-repo.js';

const idle = () => false;

/**
 * @param {import('node:test').TestContext} t
 * @param {string} name
 */
function makeSuite(t, name) {
  const dataDir = tempDir(`cretli-wtm-data-${name}-`);
  const baseDir = tempDir(`cretli-wtm-base-${name}-`);
  const repo = createTempRepo({ file: 'story.js', content: 'export const a = 1;\n' }).dir;
  t.after(() => {
    for (const dir of [dataDir, baseDir, repo]) fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dataDir, baseDir, repo, config: worktreeConfig(baseDir), registryOptions: { dataDir, lockTimeoutMs: 15_000 } };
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

/** @param {ReturnType<typeof makeSuite>} suite @param {string} todoId */
function closeExecution(suite, todoId) {
  updateWorktreeState({ todoId, registryOptions: suite.registryOptions, executionState: 'execution_closed' });
}

/** Resolve the conflict the way an agent does: edit the file, keep both sides, no git. */
function resolveByEditing(file, content) {
  fs.writeFileSync(file, content);
}

/**
 * The worktree diff against its frozen base applies onto the repo HEAD.
 *
 * @param {ReturnType<typeof makeSuite>} suite
 * @param {Record<string, any>} record
 */
function assertDiffAppliesOnTarget(suite, record) {
  git(record.worktreePath, ['add', '-A']);
  const patch = git(record.worktreePath, ['diff', '--cached', '--binary', record.baseCommit]);
  git(record.worktreePath, ['reset', '-q']);
  const patchPath = path.join(suite.dataDir, 'leaf.patch');
  fs.writeFileSync(patchPath, patch);
  assert.equal(git(suite.repo, ['rev-parse', 'HEAD']).trim(), record.baseCommit, 'the base is the target');
  git(suite.repo, ['apply', '--check', patchPath]);
}

test('conflict -> merge started with markers -> agent edit -> server completes -> diff applies on target', async (t) => {
  const suite = makeSuite(t, 'flow');
  const todo = addTodo(suite.dataDir, suite.repo, { title: 'conflicting leaf', status: 'ready' }).item;
  const first = await prepare(suite, todo.id, 'cycle-1');
  const oldBase = first.record.baseCommit;
  updateTodo(suite.dataDir, suite.repo, todo.id, { leafMaterial: { mode: 'worktree', baseCommit: oldBase, baseCapturedAt: new Date().toISOString(), reviewRulesCommit: oldBase } });
  closeExecution(suite, todo.id);
  const wt = first.record.worktreePath;
  // Leaf work: uncommitted edit of a file the target also changes, plus an
  // add/add collision on a new stories file.
  fs.writeFileSync(path.join(wt, 'story.js'), 'export const a = 2; // leaf\n');
  fs.writeFileSync(path.join(wt, 'new.stories.js'), 'leaf stories\n');
  fs.writeFileSync(path.join(wt, 'leaf-only.js'), 'leaf only\n');
  commitFile(suite.repo, 'story.js', 'export const a = 3; // target\n');
  const target = commitFile(suite.repo, 'new.stories.js', 'target stories\n');

  const second = await prepare(suite, todo.id, 'cycle-2');
  assert.equal(second.targetRefresh?.action, 'kept');
  assert.deepEqual([...(second.targetMerge?.conflicts || [])].sort(), ['new.stories.js', 'story.js']);
  assert.equal(git(wt, ['rev-parse', 'MERGE_HEAD']).trim(), target, 'a merge of the target is in progress');
  assert.match(fs.readFileSync(path.join(wt, 'story.js'), 'utf8'), /^<{7} /m, 'conflict markers are in the worktree');
  const pending = getWorktreeRecord(todo.id, suite.registryOptions);
  assert.equal(pending.pendingTargetMerge?.target, target);
  assert.equal(pending.lastError?.code, WORKTREE_TARGET_REFRESH_CONFLICT_CODE);
  assert.equal(verifyWorktreeRecord(pending).ok, true, 'the checkpoint keeps the record verifiable');

  const unresolved = await completeWorktreeTargetMerge({ todoId: todo.id, registryOptions: suite.registryOptions });
  assert.equal(unresolved.action, 'unresolved');
  assert.deepEqual([...unresolved.files].sort(), ['new.stories.js', 'story.js']);

  resolveByEditing(path.join(wt, 'story.js'), 'export const a = 3; // target\nexport const b = 2; // leaf\n');
  resolveByEditing(path.join(wt, 'new.stories.js'), 'target stories\nleaf stories\n');
  const completed = await completeWorktreeTargetMerge({ todoId: todo.id, registryOptions: suite.registryOptions });
  assert.equal(completed.action, 'completed');
  assert.equal(git(wt, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { allowFailure: true }).trim(), '', 'the merge is concluded');

  const done = getWorktreeRecord(todo.id, suite.registryOptions);
  assert.equal(done.baseCommit, target, 'the frozen base moves to the merged target');
  assert.equal(done.pendingTargetMerge, undefined);
  assert.equal(done.lastError, null);
  assert.equal(verifyWorktreeRecord(done).ok, true, 'the merge commit is a server commit');
  assert.match(git(wt, ['log', '-1', '--format=%s']), /^Cretli target refresh: merge /);
  assert.equal(fs.readFileSync(path.join(wt, 'leaf-only.js'), 'utf8'), 'leaf only\n', 'leaf work is kept');
  assertDiffAppliesOnTarget(suite, done);
});

test('the next start concludes a resolved merge, or hands an unresolved one back without refreshing', async (t) => {
  const suite = makeSuite(t, 'restart');
  const todo = addTodo(suite.dataDir, suite.repo, { title: 'restart leaf', status: 'ready' }).item;
  const first = await prepare(suite, todo.id, 'cycle-1');
  updateTodo(suite.dataDir, suite.repo, todo.id, { leafMaterial: { mode: 'worktree', baseCommit: first.record.baseCommit, baseCapturedAt: new Date().toISOString(), reviewRulesCommit: first.record.baseCommit } });
  closeExecution(suite, todo.id);
  const wt = first.record.worktreePath;
  fs.writeFileSync(path.join(wt, 'story.js'), 'leaf\n');
  const target = commitFile(suite.repo, 'story.js', 'target\n');
  const second = await prepare(suite, todo.id, 'cycle-2');
  assert.deepEqual(second.targetMerge?.conflicts, ['story.js']);
  closeExecution(suite, todo.id);

  // Cycle 3 while markers remain: still pending, no second merge.
  const third = await prepare(suite, todo.id, 'cycle-3');
  assert.deepEqual(third.targetMerge?.conflicts, ['story.js']);
  assert.equal(third.targetRefresh, undefined);
  closeExecution(suite, todo.id);

  resolveByEditing(path.join(wt, 'story.js'), 'target\nleaf\n');
  const fourth = await prepare(suite, todo.id, 'cycle-4');
  assert.equal(fourth.targetMerge, undefined);
  assert.equal(fourth.record.baseCommit, target);
  assert.equal(getTodoById(suite.dataDir, suite.repo, todo.id).leafMaterial.baseCommit, target, 'the leaf baseline follows the merge');
  assertDiffAppliesOnTarget(suite, fourth.record);
});

test('uncommitted work that only overlaps without conflicting is checkpointed and merged at once', async (t) => {
  const suite = makeSuite(t, 'clean-merge');
  const todoId = '1a1a1a1a-1a1a-1a1a-1a1a-1a1a1a1a1a1a';
  const repoFile = path.join(suite.repo, 'story.js');
  fs.writeFileSync(repoFile, 'one\ntwo\nthree\nfour\nfive\nsix\n');
  git(suite.repo, ['commit', '-qam', 'six lines']);
  const first = await prepare(suite, todoId, 'cycle-1');
  closeExecution(suite, todoId);
  fs.writeFileSync(path.join(first.record.worktreePath, 'story.js'), 'ONE\ntwo\nthree\nfour\nfive\nsix\n');
  const target = commitFile(suite.repo, 'story.js', 'one\ntwo\nthree\nfour\nfive\nSIX\n');

  const second = await prepare(suite, todoId, 'cycle-2');
  assert.equal(second.targetRefresh?.reason, 'dirty_overlap', 'a fast-forward over the edit is refused');
  assert.equal(second.targetMerge, undefined, 'nothing left for an agent');
  assert.equal(second.record.baseCommit, target);
  assert.equal(fs.readFileSync(path.join(second.record.worktreePath, 'story.js'), 'utf8'), 'ONE\ntwo\nthree\nfour\nfive\nSIX\n');
  assert.equal(verifyWorktreeRecord(second.record).ok, true);
  assertDiffAppliesOnTarget(suite, second.record);
});

test('startWorktreeTargetMerge refuses while an agent holds the worktree and for an up-to-date one', async (t) => {
  const suite = makeSuite(t, 'guards');
  const todoId = '1b1b1b1b-1b1b-1b1b-1b1b-1b1b1b1b1b1b';
  await prepare(suite, todoId, 'cycle-1');
  assert.equal((await startWorktreeTargetMerge({ todoId, registryOptions: suite.registryOptions, hasActiveAgent: idle })).reason, 'up_to_date');
  commitFile(suite.repo, 'dep.txt');
  assert.equal((await startWorktreeTargetMerge({ todoId, registryOptions: suite.registryOptions, hasActiveAgent: () => true })).reason, 'agent_active');
  assert.equal((await startWorktreeTargetMerge({ todoId, registryOptions: suite.registryOptions, hasActiveAgent: /** @type {any} */ (undefined) })).reason, 'agent_check_unavailable');
  assert.equal((await completeWorktreeTargetMerge({ todoId, registryOptions: suite.registryOptions })).reason, 'no_merge_in_progress');
});

test('conflict marker scan ignores missing and binary files', (t) => {
  const dir = tempDir('cretli-wtm-markers-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'a.js'), 'x\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> abc\n');
  fs.writeFileSync(path.join(dir, 'b.md'), 'Title\n=======\n');
  fs.writeFileSync(path.join(dir, 'c.bin'), Buffer.from([0, 60, 60, 60, 60, 60, 60, 60, 32]));
  assert.deepEqual(listConflictMarkerFiles(dir, ['a.js', 'b.md', 'c.bin', 'gone.js', '../escape.js']), ['a.js']);
});

test('needs_human skips are bounded per worktree and the automatic path is detected', async (t) => {
  const suite = makeSuite(t, 'skips');
  const todoId = '1c1c1c1c-1c1c-1c1c-1c1c-1c1c1c1c1c1c';
  await prepare(suite, todoId, 'cycle-1');
  assert.equal(await hasAutomaticTargetMergePath(getWorktreeRecord(todoId, suite.registryOptions)), false, 'nothing to merge on HEAD');
  commitFile(suite.repo, 'dep.txt');
  assert.equal(await hasAutomaticTargetMergePath(getWorktreeRecord(todoId, suite.registryOptions)), true, 'behind the target');
  for (let i = 0; i < TARGET_MERGE_HUMAN_SKIP_LIMIT; i += 1) {
    assert.equal(consumeTargetMergeHumanSkip({ todoId, registryOptions: suite.registryOptions }), true);
  }
  assert.equal(consumeTargetMergeHumanSkip({ todoId, registryOptions: suite.registryOptions }), false, 'then a human decides');
});

test('watcher_report: success is refused while markers remain; a merge needs_human becomes a plain blocked', async (t) => {
  const { WATCHER_MCP_TOOLS } = await import('../lib/mcp/builtin/watcher-tools.js');
  const { setBuiltinMcpRuntimeDeps } = await import('../lib/mcp/builtin/runtime-deps.js');
  const suite = makeSuite(t, 'mcp');
  const todo = addTodo(suite.dataDir, suite.repo, { title: 'mcp leaf', status: 'ready' }).item;
  const first = await prepare(suite, todo.id, 'cycle-1');
  closeExecution(suite, todo.id);
  const wt = first.record.worktreePath;
  fs.writeFileSync(path.join(wt, 'story.js'), 'leaf\n');
  commitFile(suite.repo, 'story.js', 'target\n');
  await prepare(suite, todo.id, 'cycle-2');
  setBuiltinMcpRuntimeDeps({ dataDir: suite.dataDir });
  const report = WATCHER_MCP_TOOLS.find((tool) => tool.name === 'watcher_report');
  const calls = [];
  const client = {
    workspaceWatcherShow: async () => ({ watcher: { activeCycles: [{ cycleId: 'cycle-2', chatId: 'orch-1', todoIds: [todo.id] }] } }),
    workspaceWatcherUpdate: async (input) => { calls.push(input); return { ok: true, message: 'closed' }; },
  };
  const run = (args) => report.handler({ cycle_id: 'cycle-2', ...args }, { client, session: { chatId: 'orch-1', workspaceFolder: suite.repo } });

  await assert.rejects(run({ outcome: 'success', message: 'done' }), /conflict markers in story\.js/);
  assert.equal(calls.length, 0, 'the refused success is not forwarded');

  await run({ outcome: 'blocked', reason_code: 'needs_human', message: 'merge of the target conflicts; allow merge?', options: [{ label: 'Allow merge' }, { label: 'Defer' }] });
  assert.equal(calls.at(-1).reasonCode, undefined, 'no decision card');
  assert.equal(calls.at(-1).options, undefined);
  assert.match(calls.at(-1).message, /needs_human dropped/);

  await run({ outcome: 'blocked', reason_code: 'needs_human', message: 'needs a product decision on copy' });
  assert.equal(calls.at(-1).reasonCode, 'needs_human', 'an unrelated question still reaches a human');

  resolveByEditing(path.join(wt, 'story.js'), 'target\nleaf\n');
  await run({ outcome: 'success', message: 'done' });
  assert.equal(calls.at(-1).outcome, 'success');
  assert.equal(git(wt, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { allowFailure: true }).trim(), '', 'success concluded the merge');
});

test('prompt blocks: implementer, reviewer and orchestrator wording; default contract unchanged', async () => {
  assert.equal(buildTargetMergePromptBlock(null), '');
  const implement = buildTargetMergePromptBlock({ conflicts: ['a.js', 'b.js'] });
  assert.match(implement, /resolve the conflict markers in a\.js, b\.js by editing/);
  assert.match(implement, /do not run git commands — the server completes the merge/);
  assert.match(buildTargetMergePromptBlock({ conflicts: ['a.js'] }, 'review'), /VERDICT must be FAIL/);
  assert.equal(buildTargetMergeOrchestratorLine(null), '');
  const input = {
    workspaceFolder: '/tmp/ws',
    watcher: { policy: {} },
    decision: {},
    todo: { id: 'todo-1', title: 'leaf' },
    orchestrator: { harness: 'claude' },
    executionMode: 'worktree',
  };
  const plain = buildWorkspaceWatcherCyclePromptPlan(input);
  const merged = buildWorkspaceWatcherCyclePromptPlan({ ...input, targetMerge: { conflicts: ['a.js'] } });
  assert.equal(merged.tooLong, false);
  assert.match(merged.prompt, /TARGET MERGE: .*never needs_human/);
  assert.doesNotMatch(plain.prompt, /TARGET MERGE/);
  assert.equal(buildWorkspaceWatcherCyclePromptPlan({ ...input, decision: { planOnly: true }, targetMerge: { conflicts: ['a.js'] } }).prompt.includes('TARGET MERGE'), false);
});

test('completeLeafTargetMerge is a no-op without a merge', async (t) => {
  const suite = makeSuite(t, 'noop');
  const todoId = '1d1d1d1d-1d1d-1d1d-1d1d-1d1d1d1d1d1d';
  await prepare(suite, todoId, 'cycle-1');
  const out = await completeLeafTargetMerge({ todoId, workspaceFolder: suite.repo, dataDir: suite.dataDir });
  assert.equal(out.action, 'none');
});

test('a leaf branch fast-forwarded along the target adopts the newer base instead of looping on "frozen base"', async (t) => {
  const suite = makeSuite(t, 'adopt');
  const todo = addTodo(suite.dataDir, suite.repo, { title: 'fast-forwarded leaf', status: 'ready' }).item;
  const first = await prepare(suite, todo.id, 'cycle-1');
  const oldBase = first.record.baseCommit;
  closeExecution(suite, todo.id);
  const wt = first.record.worktreePath;
  fs.writeFileSync(path.join(wt, 'leaf-only.js'), 'leaf only\n');
  const mid = commitFile(suite.repo, 'other.js', 'other\n');
  commitFile(suite.repo, 'later.js', 'later\n');
  // Someone fast-forwards the leaf branch to an intermediate target commit.
  git(wt, ['merge', '--ff-only', '-q', mid]);
  assert.equal(verifyWorktreeRecord(getWorktreeRecord(todo.id, suite.registryOptions)).ok, false, 'the old base no longer verifies');

  const adopted = await adoptAdvancedTargetBase({ todoId: todo.id, registryOptions: suite.registryOptions });
  assert.equal(adopted.action, 'adopted');
  assert.equal(adopted.fromBase, oldBase);
  assert.equal(adopted.toBase, mid);
  const record = getWorktreeRecord(todo.id, suite.registryOptions);
  assert.equal(record.baseCommit, mid);
  assert.equal(verifyWorktreeRecord(record).ok, true);
  assert.equal(fs.readFileSync(path.join(wt, 'leaf-only.js'), 'utf8'), 'leaf only\n', 'leaf work is kept');

  const again = await prepare(suite, todo.id, 'cycle-2');
  assert.ok(again.record, 'the next start prepares the worktree instead of refusing it');
});

test('foreign commits on a leaf branch are not adopted as a base', async (t) => {
  const suite = makeSuite(t, 'foreign');
  const todo = addTodo(suite.dataDir, suite.repo, { title: 'foreign commit leaf', status: 'ready' }).item;
  const first = await prepare(suite, todo.id, 'cycle-1');
  closeExecution(suite, todo.id);
  const wt = first.record.worktreePath;
  commitFile(wt, 'foreign.js', 'foreign\n');
  const result = await adoptAdvancedTargetBase({ todoId: todo.id, registryOptions: suite.registryOptions });
  assert.equal(result.action, 'none');
  assert.equal(result.reason, 'not_on_target');
  assert.equal(getWorktreeRecord(todo.id, suite.registryOptions).baseCommit, first.record.baseCommit);
});

/**
 * Worktree janitor: strict cleanup classification, containment of dirty
 * integrated worktrees, activity detection and the periodic pass.
 * All repositories live under os.tmpdir().
 */

import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { addTodo, updateTodo } from '../lib/persist/todos-legacy-adapter.js';
import { getWorktreeRecord, mutateWorktreeRegistry } from '../lib/persist/worktree-registry-persist.js';
import { collectWorktreeExecutionDiffAsync } from '../lib/worktree/git-worktree.ts';
import { fingerprintTodoMaterial } from '../lib/todo-integration-proof.js';
import { prepareWorkspaceWatcherExecution } from '../lib/workspace-watcher-worktree.js';
import { updateWorktreeState } from '../lib/worktree-manager.js';
import {
  STALE_EXECUTION_MIN_AGE_MS,
  checkWorktreeChangesInIntegrationCommit,
  checkWorktreeContainedInWorkspace,
  checkWorktreeUnchangedSinceIntegration,
  classifyWorktreeForCleanup,
  cleanupWorktrees,
} from '../lib/worktree-deps.js';
import {
  buildWorktreeBusyCheck,
  resolveWorktreeJanitorMode,
  readWorktreeJanitorState,
  readWorktreeJanitorStatus,
  runWorktreeJanitorPass,
  startWorktreeJanitor,
  startWorktreeJanitorRun,
} from '../lib/worktree-janitor.js';
import { resolveWorktreeCleanupSettings } from '../lib/execution-settings.js';
import { getExecutionSettings, saveExecutionSettings } from '../lib/persist/execution-settings-persist.js';
import { pruneWorktreeResults } from '../lib/worktree-tree-leaf.js';
import { createTempRepo, tempDir, worktreeConfig } from './helpers/temp-git-repo.js';

const HOUR = 60 * 60 * 1000;

function makeSuite(name) {
  const dataDir = tempDir(`cretli-wtj-data-${name}-`);
  const baseDir = tempDir(`cretli-wtj-base-${name}-`);
  const repo = createTempRepo().dir;
  return {
    dataDir, baseDir, repo,
    opts: { dataDir },
    cleanup: () => { for (const d of [dataDir, baseDir, repo]) fs.rmSync(d, { recursive: true, force: true }); },
  };
}

function prep(suite, todoId) {
  return prepareWorkspaceWatcherExecution({
    todoId,
    workspaceFolder: suite.repo,
    todo: { executionMode: 'worktree' },
    policy: { executionMode: 'worktree', worktree: { ...worktreeConfig(suite.baseDir), minFreeGb: 0, sharedDeps: false } },
    dataDir: suite.dataDir,
  });
}

function makeTodo(suite, title, status = 'doing') {
  return addTodo(suite.dataDir, suite.repo, { title, status }).items.find((item) => item.title === title);
}

/** A todo finished without code changes: the janitor may drop its worktree. */
function finishTodo(suite, todo) {
  const integration = { state: 'integrated', changeScope: 'none', noCodeReason: 'docs only', noCodeMaterialFingerprint: fingerprintTodoMaterial(todo) };
  return updateTodo(suite.dataDir, suite.repo, todo.id, { status: 'done', integration });
}

const noCodeDone = (extra = {}) => ({
  status: 'done',
  integration: { state: 'integrated', changeScope: 'none', noCodeMaterialFingerprint: fingerprintTodoMaterial({}) },
  updatedAt: new Date(0).toISOString(),
  ...extra,
});

test('strict classification needs a done todo with a decided integration', () => {
  const record = { executionState: 'execution_closed', creationState: 'ready', integrationState: 'integrated' };
  const strict = { strict: true };
  assert.equal(classifyWorktreeForCleanup(record, null, strict).reason, 'todo_missing');
  // A reopened todo keeps its sticky `integrated` record flag but is not done.
  assert.equal(classifyWorktreeForCleanup(record, { status: 'ready', integration: { state: 'integrated' } }, strict).reason, 'todo_not_done');
  assert.equal(classifyWorktreeForCleanup(record, { status: 'done', integration: { state: 'integrated' } }, strict).reason, 'unintegrated');
  assert.equal(classifyWorktreeForCleanup(record, noCodeDone(), strict).category, 'removable');
  // A rejected result is never dropped unattended.
  assert.equal(classifyWorktreeForCleanup(record, { status: 'done', integration: { state: 'rejected' } }, strict).reason, 'rejected_needs_human');
  // The manual route still trusts the record flag.
  assert.equal(classifyWorktreeForCleanup(record, null).category, 'removable');
  assert.equal(classifyWorktreeForCleanup(record, noCodeDone(), { ...strict, openDescendants: true }).reason, 'open_descendants');
  assert.equal(classifyWorktreeForCleanup(record, noCodeDone(), { liveLeaves: true }).reason, 'leaf_worktrees_live');
});

test('a stale active execution is removable only in strict mode after the quiet window', () => {
  const now = Date.parse('2026-11-27T12:00:00Z');
  const old = new Date(now - STALE_EXECUTION_MIN_AGE_MS - 1).toISOString();
  const fresh = new Date(now - 60_000).toISOString();
  const record = { executionState: 'active', creationState: 'ready', integrationState: 'integrated', updatedAt: old };
  const verdict = classifyWorktreeForCleanup(record, noCodeDone({ updatedAt: old }), { strict: true, now });
  assert.deepEqual([verdict.category, verdict.reason, verdict.closeExecution], ['removable', 'stale_execution', true]);
  assert.equal(classifyWorktreeForCleanup({ ...record, updatedAt: fresh }, noCodeDone({ updatedAt: old }), { strict: true, now }).reason, 'execution_active');
  assert.equal(classifyWorktreeForCleanup(record, noCodeDone({ updatedAt: fresh }), { strict: true, now }).reason, 'execution_active');
  assert.equal(classifyWorktreeForCleanup(record, noCodeDone({ updatedAt: old }), { now }).reason, 'execution_active');
});

test('strict cleanup closes a stale execution and removes the worktree', async (t) => {
  const suite = makeSuite('stale');
  t.after(suite.cleanup);
  const todo = makeTodo(suite, 'Stale');
  await prep(suite, todo.id);
  finishTodo(suite, todo);
  const later = Date.now() + 2 * HOUR;
  const busy = await cleanupWorktrees({ ...suite.opts, workspaceFolder: suite.repo, apply: true, strict: true, now: later, hasActiveAgent: () => true });
  assert.equal(busy.removed.length, 0);
  assert.equal(getWorktreeRecord(todo.id, suite.opts).executionState, 'active', 'a busy worktree keeps its execution');
  const result = await cleanupWorktrees({ ...suite.opts, workspaceFolder: suite.repo, apply: true, strict: true, now: later });
  assert.deepEqual(result.removed.map((r) => r.reason), ['stale_execution'], JSON.stringify(result.failed));
  const record = getWorktreeRecord(todo.id, suite.opts);
  assert.equal(record.executionState, 'execution_closed');
  assert.ok(record.cleanedAt);
  assert.equal(fs.existsSync(record.worktreePath), false);
});

test('strict cleanup re-checks the todo and fresh activity right before removal', async (t) => {
  const suite = makeSuite('recheck');
  t.after(suite.cleanup);
  const todo = makeTodo(suite, 'Recheck');
  await prep(suite, todo.id);
  updateWorktreeState({ todoId: todo.id, registryOptions: suite.opts, executionState: 'execution_closed', integrationState: 'integrated' });
  finishTodo(suite, todo);
  const base = { ...suite.opts, workspaceFolder: suite.repo, apply: true, strict: true };
  // Reopened between the report and the removal.
  const reopened = await cleanupWorktrees({ ...base, getTodoFn: async () => ({ ...todo, status: 'ready' }) });
  assert.deepEqual(reopened.failed.map((r) => r.error), ['state_changed']);
  // A run started after the report: the refreshed busy check sees it.
  const busy = await cleanupWorktrees({ ...base, refreshActivity: async () => () => true });
  assert.equal(busy.removed.length, 0);
  assert.equal(busy.failed.length, 1);
  assert.equal(fs.existsSync(getWorktreeRecord(todo.id, suite.opts).worktreePath), true);
  const ok = await cleanupWorktrees({ ...base, refreshActivity: async () => () => false });
  assert.equal(ok.removed.length, 1, JSON.stringify(ok.failed));
});

test('cleanup keeps a reopened todo (strict) and a parent with open children', async (t) => {
  const suite = makeSuite('open');
  t.after(suite.cleanup);
  const reopened = makeTodo(suite, 'Reopened');
  const parent = makeTodo(suite, 'Parent');
  addTodo(suite.dataDir, suite.repo, { title: 'Child', status: 'ready', parentId: parent.id });
  for (const todo of [reopened, parent]) {
    await prep(suite, todo.id);
    updateWorktreeState({ todoId: todo.id, registryOptions: suite.opts, executionState: 'execution_closed', integrationState: 'integrated' });
  }
  const strict = await cleanupWorktrees({ ...suite.opts, workspaceFolder: suite.repo, apply: true, strict: true });
  assert.equal(strict.removed.length, 0);
  assert.equal(strict.kept.find((r) => r.todoId === reopened.id).reason, 'todo_not_done');
  // The manual route trusts the integrated flag, but never under open children.
  const manual = await cleanupWorktrees({ ...suite.opts, workspaceFolder: suite.repo });
  assert.equal(manual.kept.find((r) => r.todoId === parent.id).reason, 'open_descendants');
  assert.deepEqual(manual.candidates.map((r) => r.todoId), [reopened.id]);
});

test('strict cleanup refuses when the todo store cannot be read', async (t) => {
  const suite = makeSuite('todos-fail');
  t.after(suite.cleanup);
  const todo = makeTodo(suite, 'Any');
  await prep(suite, todo.id);
  const listTodosFn = async () => { throw new Error('store down'); };
  await assert.rejects(cleanupWorktrees({ ...suite.opts, workspaceFolder: suite.repo, apply: true, strict: true, listTodosFn }), /store down/);
  const manual = await cleanupWorktrees({ ...suite.opts, workspaceFolder: suite.repo, listTodosFn });
  assert.equal(manual.candidates.length, 0);
});

test('a dirty integrated worktree is removed only when its changes are in the workspace', async (t) => {
  const suite = makeSuite('contained');
  t.after(suite.cleanup);
  const ids = ['ddddddd1-0000-0000-0000-000000000001', 'ddddddd2-0000-0000-0000-000000000002', 'ddddddd3-0000-0000-0000-000000000003'];
  const paths = {};
  for (const id of ids) {
    const p = await prep(suite, id);
    paths[id] = p.record.worktreePath;
    updateWorktreeState({ todoId: id, registryOptions: suite.opts, executionState: 'execution_closed', integrationState: 'integrated' });
  }
  const [contained, missing, different] = ids;
  // Contained: the same edit and new file exist in the workspace checkout.
  fs.appendFileSync(path.join(paths[contained], 'README.md'), 'integrated line\n');
  fs.writeFileSync(path.join(paths[contained], 'new.txt'), 'same bytes\n');
  fs.appendFileSync(path.join(suite.repo, 'README.md'), 'integrated line\n');
  fs.writeFileSync(path.join(suite.repo, 'new.txt'), 'same bytes\n');
  // Missing: the change never reached the workspace.
  fs.writeFileSync(path.join(paths[missing], 'lost.txt'), 'only here\n');
  // Different: the untracked file exists in the workspace with other bytes.
  fs.writeFileSync(path.join(paths[different], 'new.txt'), 'other bytes\n');

  const dry = await cleanupWorktrees({ ...suite.opts, workspaceFolder: suite.repo });
  assert.deepEqual(dry.candidates.map((r) => [r.todoId, r.reason]), [[contained, 'integrated_contained']]);
  assert.deepEqual(dry.kept.map((r) => r.reason), ['uncommitted_changes', 'uncommitted_changes']);

  const real = await cleanupWorktrees({ ...suite.opts, workspaceFolder: suite.repo, apply: true });
  assert.deepEqual(real.removed.map((r) => r.todoId), [contained], JSON.stringify(real.failed));
  assert.equal(fs.existsSync(paths[contained]), false);
  assert.equal(fs.readFileSync(path.join(paths[missing], 'lost.txt'), 'utf8'), 'only here\n');
  const carry = fs.readdirSync(path.join(suite.dataDir, 'worktree-results', '_carry'));
  assert.equal(carry.length, 1);
  assert.match(fs.readFileSync(path.join(suite.dataDir, 'worktree-results', '_carry', carry[0]), 'utf8'), /integrated line/);
});

/** Record an integrated result for `todo` whose patch is the worktree's current diff. */
async function recordIntegratedResult(suite, todo, worktreePath, cycleId) {
  const record = getWorktreeRecord(todo.id, suite.opts);
  const diff = await collectWorktreeExecutionDiffAsync({ worktreePath, baseCommit: record.baseCommit });
  const patchSha256 = crypto.createHash('sha256').update(String(diff.patch), 'utf8').digest('hex');
  mutateWorktreeRegistry((doc) => {
    doc.items[todo.id].results = { [cycleId]: { cycleId, baseCommit: record.baseCommit, patchSha256 } };
    return { result: null };
  }, suite.opts);
  const fresh = updateTodo(suite.dataDir, suite.repo, todo.id, { status: 'done' }).items.find((item) => item.id === todo.id);
  const evidence = {
    targetBranch: 'main', targetCommit: 'a'.repeat(40), sourceCommit: 'b'.repeat(40), materialRevision: 'm-1', cycleId,
    source: 'human_worktree', confirmedAt: new Date().toISOString(), changeRef: `TODO ${todo.id}`,
    branchVerified: true, changeAttested: true, todoMaterialFingerprint: fingerprintTodoMaterial(fresh),
  };
  updateTodo(suite.dataDir, suite.repo, todo.id, { integration: { state: 'integrated', cycleId, materialRevision: 'm-1', evidence } });
}

test('a dirty worktree identical to its integrated result is removed with a long-kept patch', async (t) => {
  const suite = makeSuite('unchanged');
  t.after(suite.cleanup);
  const names = ['Stable', 'Edited later', 'File deleted later', 'Evidence revoked', 'Other version staged'];
  const todos = names.map((name) => makeTodo(suite, name));
  const paths = {};
  for (const [index, todo] of todos.entries()) {
    const p = await prep(suite, todo.id);
    paths[todo.id] = p.record.worktreePath;
    updateWorktreeState({ todoId: todo.id, registryOptions: suite.opts, executionState: 'execution_closed', integrationState: 'integrated' });
    fs.appendFileSync(path.join(p.record.worktreePath, 'README.md'), 'integrated line\n');
    fs.writeFileSync(path.join(p.record.worktreePath, 'nowy plik ä.txt'), 'quoted header\n');
    await recordIntegratedResult(suite, todo, p.record.worktreePath, `cycle-${index}`);
  }
  // The workspace rewrote the line later, so the patch no longer reverse-applies.
  fs.appendFileSync(path.join(suite.repo, 'README.md'), 'rewritten later\n');
  const [stable, edited, deleted, revoked, staged] = todos;
  // Stage another version, then restore the integrated bytes on disk: the
  // diff against the base is unchanged, the staged version is not in it.
  const stagedFile = path.join(paths[staged.id], 'README.md');
  const integratedBytes = fs.readFileSync(stagedFile);
  fs.appendFileSync(stagedFile, 'staged only\n');
  execFileSync('git', ['add', 'README.md'], { cwd: paths[staged.id] });
  fs.writeFileSync(stagedFile, integratedBytes);
  // Changes after the result was recorded, with the original file times kept.
  const readme = path.join(paths[edited.id], 'README.md');
  const { atime, mtime } = fs.statSync(readme);
  fs.appendFileSync(readme, 'one more line\n');
  fs.utimesSync(readme, atime, mtime);
  fs.rmSync(path.join(paths[deleted.id], 'nowy plik ä.txt'));
  // An invalidated proof keeps the record flag and the stored cycle only.
  updateTodo(suite.dataDir, suite.repo, revoked.id, { integration: { state: 'integrated', cycleId: 'cycle-3' } });

  for (const strict of [true, false]) {
    const dry = await cleanupWorktrees({ ...suite.opts, workspaceFolder: suite.repo, strict });
    assert.deepEqual(dry.candidates.map((r) => [r.todoId, r.reason]), [[stable.id, 'integrated_unchanged']], `strict=${strict}`);
  }

  // A proof invalidated between the report and the removal stops it.
  const revokedAtRemoval = await cleanupWorktrees({
    ...suite.opts, workspaceFolder: suite.repo, apply: true,
    getTodoFn: async () => ({ ...stable, status: 'done', integration: { state: 'integrated', cycleId: 'cycle-0' } }),
  });
  assert.deepEqual(revokedAtRemoval.failed.map((r) => [r.todoId, r.error]), [[stable.id, 'containment_changed']]);
  assert.equal(fs.existsSync(paths[stable.id]), true);

  const real = await cleanupWorktrees({ ...suite.opts, workspaceFolder: suite.repo, apply: true, strict: true });
  assert.deepEqual(real.removed.map((r) => r.todoId), [stable.id], JSON.stringify(real.failed));
  assert.equal(fs.existsSync(paths[stable.id]), false);
  for (const todo of [edited, deleted, revoked, staged]) assert.equal(fs.existsSync(paths[todo.id]), true);
  const longDir = path.join(suite.dataDir, 'worktree-results', '_carry', 'long');
  const carry = fs.readdirSync(longDir);
  assert.equal(carry.length, 1);
  assert.match(fs.readFileSync(path.join(longDir, carry[0]), 'utf8'), /integrated line/);
});

test('the unchanged-since-integration check fails closed', async () => {
  const patch = 'diff --git a/a.txt b/a.txt\n+x\n';
  const hash = crypto.createHash('sha256').update(patch, 'utf8').digest('hex');
  const record = { baseCommit: 'base', worktreePath: '/wt', results: { c1: { baseCommit: 'base', patchSha256: hash } } };
  const base = { id: 't1', title: 'T', status: 'done' };
  const evidence = {
    targetBranch: 'main', targetCommit: 'a'.repeat(40), sourceCommit: 'b'.repeat(40), materialRevision: 'm', cycleId: 'c1',
    source: 'human_worktree', confirmedAt: '2026-11-01T00:00:00Z', changeRef: 'TODO t1', branchVerified: true, changeAttested: true,
    todoMaterialFingerprint: fingerprintTodoMaterial(base),
  };
  const todo = { ...base, integration: { state: 'integrated', cycleId: 'c1', materialRevision: 'm', evidence } };
  const collectDiff = async () => ({ patch, changedFiles: [{ path: 'a.txt' }] });
  const gitOk = async () => ({ status: 0, stdout: '', stderr: '' });
  const check = (r, t, diff = collectDiff, runGit = gitOk) => checkWorktreeUnchangedSinceIntegration(r, t, { collectDiff: diff, runGit }).then((out) => out.reason);
  assert.equal(await check(record, todo), 'unchanged');
  assert.equal(await check({ ...record, baseCommit: '' }, todo), 'record_incomplete');
  assert.equal(await check(record, { ...todo, integration: { ...todo.integration, state: 'ready' } }), 'not_integrated');
  // An invalidated proof keeps the state and the cycle but drops the evidence.
  assert.equal(await check(record, { ...base, integration: { state: 'integrated', cycleId: 'c1' } }), 'not_integrated');
  assert.equal(await check(record, null), 'not_integrated');
  const otherCycle = { ...todo, integration: { ...todo.integration, cycleId: 'other', evidence: { ...evidence, cycleId: 'other' } } };
  assert.equal(await check(record, otherCycle), 'no_integration_result');
  assert.equal(await check({ ...record, results: { c1: { baseCommit: 'older', patchSha256: hash } } }, todo), 'base_changed');
  assert.equal(await check(record, todo, async () => { throw new Error('x'); }), 'diff_failed');
  assert.equal(await check(record, todo, async () => ({ patch: '', changedFiles: [] })), 'empty_patch');
  assert.equal(await check(record, todo, async () => ({ patch, changedFiles: [{ path: 'a.txt' }, { path: 'gone.txt' }] })), 'path_not_in_patch');
  // A content line quoting a header does not count as the header of that path.
  const quoting = 'diff --git a/a.txt b/a.txt\n+see diff --git a/gone.txt b/gone.txt\n';
  assert.equal(await check(record, todo, async () => ({ patch: quoting, changedFiles: [{ path: 'a.txt' }, { path: 'gone.txt' }] })), 'path_not_in_patch');
  assert.equal(await check(record, todo, async () => ({ patch: `${patch}+y\n`, changedFiles: [{ path: 'a.txt' }] })), 'differs_from_result');
  // A staged version that differs from the file on disk is not in the patch.
  const stagedOther = async (args) => ({ status: 0, stdout: args.includes('--cached') ? 'a.txt\0' : 'a.txt\0', stderr: '' });
  assert.equal(await check(record, todo, collectDiff, stagedOther), 'index_differs');
  assert.equal(await check(record, todo, collectDiff, async () => ({ status: 128, stdout: '', stderr: 'x' })), 'index_differs');
  // Git quotes non-ASCII and special characters in headers.
  const quoted = 'diff --git "a/\\303\\244 \\"q\\".txt" "b/\\303\\244 \\"q\\".txt"\n+x\n';
  const quotedRecord = { ...record, results: { c1: { baseCommit: 'base', patchSha256: crypto.createHash('sha256').update(quoted, 'utf8').digest('hex') } } };
  assert.equal(await check(quotedRecord, todo, async () => ({ patch: quoted, changedFiles: [{ path: 'ä "q".txt' }] })), 'unchanged');
});

/** Mark `todo` done and integrated into `targetCommit`, without a recorded result. */
function recordIntegratedAt(suite, todo, targetCommit, cycleId) {
  const fresh = updateTodo(suite.dataDir, suite.repo, todo.id, { status: 'done' }).items.find((item) => item.id === todo.id);
  const evidence = {
    targetBranch: 'main', targetCommit, sourceCommit: 'b'.repeat(40), materialRevision: 'm-1', cycleId,
    source: 'human_worktree', confirmedAt: new Date().toISOString(), changeRef: `TODO ${todo.id}`,
    branchVerified: true, changeAttested: true, todoMaterialFingerprint: fingerprintTodoMaterial(fresh),
  };
  updateTodo(suite.dataDir, suite.repo, todo.id, { integration: { state: 'integrated', cycleId, materialRevision: 'm-1', evidence } });
}

function gitIn(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, encoding: 'utf8' }).trim();
}

test('a dirty worktree whose files are all in the integration commit is removed with a long-kept patch', async (t) => {
  const suite = makeSuite('in-target');
  t.after(suite.cleanup);
  const names = ['Stable', 'Edited later', 'File deleted later', 'Evidence revoked', 'Other version staged', 'Target unreachable', 'Extra file'];
  const todos = names.map((name) => makeTodo(suite, name));
  const paths = {};
  for (const todo of todos) {
    const p = await prep(suite, todo.id);
    paths[todo.id] = p.record.worktreePath;
    updateWorktreeState({ todoId: todo.id, registryOptions: suite.opts, executionState: 'execution_closed', integrationState: 'integrated' });
    fs.appendFileSync(path.join(p.record.worktreePath, 'README.md'), 'integrated line\n');
    fs.writeFileSync(path.join(p.record.worktreePath, 'nowy plik ä.txt'), 'quoted header\n');
  }
  // The integration commit holds the same bytes; the workspace rewrote the
  // file afterwards, so neither containment nor a recorded result applies.
  fs.appendFileSync(path.join(suite.repo, 'README.md'), 'integrated line\n');
  fs.writeFileSync(path.join(suite.repo, 'nowy plik ä.txt'), 'quoted header\n');
  gitIn(suite.repo, 'add', '-A');
  gitIn(suite.repo, 'commit', '-qm', 'integration');
  const target = gitIn(suite.repo, 'rev-parse', 'HEAD');
  fs.appendFileSync(path.join(suite.repo, 'README.md'), 'rewritten later\n');
  gitIn(suite.repo, 'commit', '-qam', 'later');
  const dangling = gitIn(suite.repo, 'commit-tree', `${target}^{tree}`, '-p', target, '-m', 'dangling');
  const [stable, edited, deleted, revoked, staged, unreachable, extra] = todos;
  for (const todo of todos) recordIntegratedAt(suite, todo, todo === unreachable ? dangling : target, `cycle-${todo.id}`);
  const stagedFile = path.join(paths[staged.id], 'README.md');
  const integratedBytes = fs.readFileSync(stagedFile);
  fs.appendFileSync(stagedFile, 'staged only\n');
  execFileSync('git', ['add', 'README.md'], { cwd: paths[staged.id] });
  fs.writeFileSync(stagedFile, integratedBytes);
  fs.appendFileSync(path.join(paths[edited.id], 'README.md'), 'one more line\n');
  // A tracked file deleted here still exists in the integration commit. (A
  // dropped untracked file leaves a subset of the commit and stays removable.)
  fs.rmSync(path.join(paths[deleted.id], 'README.md'));
  fs.writeFileSync(path.join(paths[extra.id], 'not integrated.txt'), 'only here\n');
  updateTodo(suite.dataDir, suite.repo, revoked.id, { integration: { state: 'integrated', cycleId: `cycle-${revoked.id}` } });

  for (const strict of [true, false]) {
    const dry = await cleanupWorktrees({ ...suite.opts, workspaceFolder: suite.repo, strict });
    assert.deepEqual(dry.candidates.map((r) => [todos.find((x) => x.id === r.todoId)?.title, r.reason]), [['Stable', 'integrated_in_target']], `strict=${strict}`);
  }
  const revokedAtRemoval = await cleanupWorktrees({
    ...suite.opts, workspaceFolder: suite.repo, apply: true,
    getTodoFn: async () => ({ ...stable, status: 'done', integration: { state: 'integrated', cycleId: `cycle-${stable.id}` } }),
  });
  assert.deepEqual(revokedAtRemoval.failed.map((r) => [r.todoId, r.error]), [[stable.id, 'containment_changed']]);
  assert.equal(fs.existsSync(paths[stable.id]), true);

  const real = await cleanupWorktrees({ ...suite.opts, workspaceFolder: suite.repo, apply: true, strict: true });
  assert.deepEqual(real.removed.map((r) => r.todoId), [stable.id], JSON.stringify(real.failed));
  assert.equal(fs.existsSync(paths[stable.id]), false);
  for (const todo of [edited, deleted, revoked, staged, unreachable, extra]) assert.equal(fs.existsSync(paths[todo.id]), true);
  const longDir = path.join(suite.dataDir, 'worktree-results', '_carry', 'long');
  const carry = fs.readdirSync(longDir);
  assert.equal(carry.length, 1);
  assert.match(fs.readFileSync(path.join(longDir, carry[0]), 'utf8'), /integrated line/);
});

test('the integration-commit check fails closed', async (t) => {
  const suite = makeSuite('in-target-unit');
  t.after(suite.cleanup);
  const todo = makeTodo(suite, 'Unit');
  const p = await prep(suite, todo.id);
  const wt = p.record.worktreePath;
  fs.appendFileSync(path.join(wt, 'README.md'), 'x\n');
  fs.appendFileSync(path.join(suite.repo, 'README.md'), 'x\n');
  gitIn(suite.repo, 'commit', '-qam', 'integration');
  const target = gitIn(suite.repo, 'rev-parse', 'HEAD');
  recordIntegratedAt(suite, todo, target, 'c1');
  const record = getWorktreeRecord(todo.id, suite.opts);
  const done = (await import('../lib/persist/todos-store.js')).getTodo;
  const fresh = await done(suite.dataDir, suite.repo, todo.id);
  const reason = (r, td, deps) => checkWorktreeChangesInIntegrationCommit(r, td, deps).then((out) => out.reason);
  assert.equal(await reason(record, fresh), 'in_target');
  assert.equal(await reason({ ...record, baseCommit: '' }, fresh), 'record_incomplete');
  assert.equal(await reason(record, null), 'not_integrated');
  assert.equal(await reason(record, { ...fresh, integration: { state: 'integrated', cycleId: 'c1' } }), 'not_integrated');
  const withTarget = (value) => ({ ...fresh, integration: { ...fresh.integration, evidence: { ...fresh.integration.evidence, targetCommit: value } } });
  assert.equal(await reason(record, withTarget('f'.repeat(40))), 'target_missing');
  assert.equal(await reason(record, withTarget(`${target}abc`)), 'no_target_commit');
  // Only the integration branch keeps the commit; a worktree branch is deleted later.
  const withBranch = (value) => ({ ...fresh, integration: { ...fresh.integration, evidence: { ...fresh.integration.evidence, targetBranch: value } } });
  assert.equal(await reason(record, withBranch('gone')), 'target_unreachable');
  assert.equal(await reason(record, withBranch(record.branch)), 'target_unreachable');
  const otherLeaf = `${record.branch.slice(0, record.branch.lastIndexOf('/') + 1)}other`;
  gitIn(suite.repo, 'branch', otherLeaf, target);
  assert.equal(await reason(record, withBranch(otherLeaf)), 'target_unreachable');
  // A branch prefix without a slash still identifies sibling worktree branches.
  const dashed = { ...record, branch: `todo-${record.todoId}` };
  gitIn(suite.repo, 'branch', 'todo-other', target);
  assert.equal(await reason(dashed, withBranch('todo-other')), 'target_unreachable');
  // An executable bit that is not in the integration commit.
  fs.chmodSync(path.join(wt, 'README.md'), 0o755);
  assert.equal(await reason(record, fresh), 'differs_from_target');
  // Git reads only the owner execute bit: 0645 is stored as 100644.
  fs.chmodSync(path.join(wt, 'README.md'), 0o645);
  assert.equal(await reason(record, fresh), 'in_target');
  fs.chmodSync(path.join(wt, 'README.md'), 0o644);
  assert.equal(await reason(record, fresh, { collectDiff: async () => { throw new Error('x'); } }), 'diff_failed');
  assert.equal(await reason(record, fresh, { collectDiff: async () => ({ patch: 'diff --git a/README.md b/README.md\n', changedFiles: [{ path: 'README.md' }, { path: 'gone.txt' }] }) }), 'path_not_in_patch');
  assert.equal(await reason(record, fresh, { runGit: async () => ({ status: 128, stdout: '', stderr: 'x' }) }), 'target_missing');
  // A symlink is never compared by content.
  fs.symlinkSync('README.md', path.join(wt, 'link'));
  assert.equal(await reason(record, fresh), 'unsupported_path');
  fs.rmSync(path.join(wt, 'link'));
  // Untracked names hash-object would unquote are refused.
  fs.writeFileSync(path.join(wt, '"q"'), 'x\n');
  assert.equal(await reason(record, fresh), 'unsupported_path');
  fs.rmSync(path.join(wt, '"q"'));
  // A file changed between the report and the removal changes the pinned hash.
  const pinned = await checkWorktreeChangesInIntegrationCommit(record, fresh);
  fs.appendFileSync(path.join(wt, 'README.md'), 'late\n');
  fs.appendFileSync(path.join(suite.repo, 'README.md'), 'late\n');
  gitIn(suite.repo, 'commit', '-qam', 'late');
  const moved = withTarget(gitIn(suite.repo, 'rev-parse', 'HEAD'));
  const repinned = await checkWorktreeChangesInIntegrationCommit(record, moved);
  assert.equal(repinned.inTarget, true);
  assert.notEqual(repinned.hash, pinned.hash);
  // A clean worktree has nothing to compare.
  execFileSync('git', ['checkout', '--', 'README.md'], { cwd: wt });
  assert.equal(await reason(record, fresh), 'empty_patch');
});

test('a tracked file deleted in the worktree and absent from the integration commit counts as integrated', async (t) => {
  const suite = makeSuite('in-target-delete');
  t.after(suite.cleanup);
  const todo = makeTodo(suite, 'Delete');
  const p = await prep(suite, todo.id);
  fs.rmSync(path.join(p.record.worktreePath, 'README.md'));
  gitIn(suite.repo, 'rm', '-q', 'README.md');
  gitIn(suite.repo, 'commit', '-qm', 'drop readme');
  recordIntegratedAt(suite, todo, gitIn(suite.repo, 'rev-parse', 'HEAD'), 'c1');
  const { getTodo } = await import('../lib/persist/todos-store.js');
  const out = await checkWorktreeChangesInIntegrationCommit(getWorktreeRecord(todo.id, suite.opts), await getTodo(suite.dataDir, suite.repo, todo.id));
  assert.equal(out.reason, 'in_target');
  assert.match(out.patch, /deleted file mode/);
});

test('containment fails closed on an empty patch, git errors and missing paths', async () => {
  const record = { baseCommit: 'abc', repoRoot: '/repo', worktreePath: '/wt' };
  assert.equal((await checkWorktreeContainedInWorkspace({ ...record, baseCommit: '' })).reason, 'record_incomplete');
  const ok = async () => ({ status: 0, stdout: '', stderr: '' });
  assert.equal((await checkWorktreeContainedInWorkspace(record, { collectDiff: async () => ({ patch: '', changedFiles: [] }), runGit: ok })).reason, 'empty_patch');
  assert.equal((await checkWorktreeContainedInWorkspace(record, { collectDiff: async () => { throw new Error('x'); }, runGit: ok })).reason, 'diff_failed');
  const patch = 'diff --git a/a.txt b/a.txt\n+x\n';
  assert.equal((await checkWorktreeContainedInWorkspace(record, {
    collectDiff: async () => ({ patch, changedFiles: [{ path: 'a.txt' }, { path: 'dropped.txt' }] }), runGit: ok,
  })).reason, 'path_not_in_patch');
  assert.equal((await checkWorktreeContainedInWorkspace(record, {
    collectDiff: async () => ({ patch, changedFiles: [{ path: 'a.txt' }] }),
    runGit: async (args) => (args[0] === 'apply' ? { status: 1, stdout: '', stderr: 'no' } : { status: 0, stdout: '', stderr: '' }),
  })).reason, 'not_in_workspace');
  assert.equal((await checkWorktreeContainedInWorkspace(record, {
    collectDiff: async () => ({ patch, changedFiles: [{ path: 'a.txt' }] }), runGit: ok,
  })).contained, true);
});

test('cleanup stops when the integration lock appears and honours maxRemovals', async (t) => {
  const suite = makeSuite('lock');
  t.after(suite.cleanup);
  const ids = ['eeeeeee1-0000-0000-0000-000000000001', 'eeeeeee2-0000-0000-0000-000000000002'];
  for (const id of ids) {
    await prep(suite, id);
    updateWorktreeState({ todoId: id, registryOptions: suite.opts, executionState: 'execution_closed', integrationState: 'integrated' });
  }
  let checks = 0;
  const locked = await cleanupWorktrees({ ...suite.opts, workspaceFolder: suite.repo, apply: true, isIntegrationLocked: () => (checks += 1) > 1 });
  assert.equal(locked.removed.length, 1);
  assert.equal(locked.stopped, 'integration_locked');
  const capped = await cleanupWorktrees({ ...suite.opts, workspaceFolder: suite.repo, apply: true, maxRemovals: 0 });
  assert.equal(capped.removed.length, 0);
  assert.equal(capped.stopped, 'max_removals');
});

test('busy check sees unlinked chats, unknown probes and active delegations', () => {
  const record = { todoId: 't1', worktreePath: '/wt/t1', chats: [] };
  const idle = { known: false, busy: false, reason: 'state_missing' };
  const probeBy = (map) => ({ chatId }) => map[chatId] || idle;
  const chats = [{ id: 'c1', executionFolder: '/wt/t1/sub' }, { id: 'c2', executionFolder: '/elsewhere' }];
  assert.equal(buildWorktreeBusyCheck({ chats, delegations: [], probe: probeBy({}) })(record), false);
  assert.equal(buildWorktreeBusyCheck({ chats, delegations: [], probe: probeBy({ c1: { known: true, busy: true } }) })(record), true);
  assert.equal(buildWorktreeBusyCheck({ chats, delegations: [], probe: probeBy({ c2: { known: true, busy: true } }) })(record), false);
  assert.equal(buildWorktreeBusyCheck({ chats, delegations: [], probe: probeBy({ c1: { known: false, reason: 'probe_failed' } }) })(record), true);
  assert.equal(buildWorktreeBusyCheck({ chats: [{ id: 'c3', todoId: 't1' }], delegations: [], probe: probeBy({ c3: { known: true, busy: true } }) })(record), true);
  assert.equal(buildWorktreeBusyCheck({ chats: [], delegations: [{ status: 'running', leafId: 't1' }], probe: probeBy({}) })(record), true);
  assert.equal(buildWorktreeBusyCheck({ chats: [], delegations: [{ status: 'running', executionFolder: '/wt/t1' }], probe: probeBy({}) })(record), true);
  assert.equal(buildWorktreeBusyCheck({ chats: [], delegations: [{ status: 'completed', leafId: 't1' }], probe: probeBy({}) })(record), false);
  // Sources read at call time (under the registry lock) see late arrivals.
  let late = [];
  const check = buildWorktreeBusyCheck({ chats: [], delegations: [], liveChats: () => late, liveDelegations: () => [], probe: probeBy({ c9: { known: true, busy: true } }) });
  assert.equal(check(record), false);
  late = [{ id: 'c9', executionFolder: '/wt/t1' }];
  assert.equal(check(record), true);
  assert.equal(buildWorktreeBusyCheck({ chats: [], delegations: [], liveDelegations: () => [{ status: 'running', todoId: 't1' }], probe: probeBy({}) })(record), true);
  assert.equal(buildWorktreeBusyCheck({ chats: [], delegations: [], liveChats: () => { throw new Error('x'); }, probe: probeBy({}) })(record), true);
});

test('janitor pass skips locked workspaces and failing ones, logs sweeps', async (t) => {
  const suite = makeSuite('pass');
  t.after(suite.cleanup);
  await prep(suite, 'fffffff1-0000-0000-0000-000000000001');
  const logs = [];
  const base = {
    loadChats: async () => [], liveChats: () => [], listDelegations: () => [], log: (event, extra) => logs.push([event, extra]),
    resolveSettings: () => ({ mode: 'apply', intervalMinutes: 30, maxRemovals: 20 }),
  };
  const run = (deps, extra = {}) => runWorktreeJanitorPass({ dataDir: suite.dataDir, envMode: 'apply', deps: { ...base, ...deps }, ...extra });
  const locked = await run({ isLocked: () => true });
  assert.deepEqual(locked.workspaces.map((w) => w.skipped), ['integration_locked']);
  const failing = await run({ isLocked: () => false, cleanup: async () => { throw new Error('todo read failed'); } });
  assert.equal(failing.workspaces[0].skipped, 'error');
  const noActivity = await run({ isLocked: () => false, loadChats: async () => { throw new Error('down'); } });
  assert.equal(noActivity.workspaces[0].skipped, 'activity_unavailable');
  let seen = null;
  await run({
    isLocked: () => false,
    cleanup: async (args) => {
      seen = args;
      const candidates = [
        { todoId: 'gone', exists: false, sizeBytes: 0 },
        { todoId: 'small', exists: true, sizeBytes: 10 },
        { todoId: 'x', exists: true, sizeBytes: 500 },
      ];
      return { dryRun: true, candidates, removed: [], failed: [], kept: [], freedBytes: 0 };
    },
  }, { apply: false });
  assert.equal(seen.strict, true);
  assert.equal(seen.apply, false);
  assert.equal(seen.maxRemovals, 20);
  assert.ok(logs.some(([event]) => event === 'worktree-janitor-swept'));
  const status = readWorktreeJanitorState(suite.dataDir);
  const entry = Object.values(status.items)[0];
  assert.equal(entry.lastRunAt, undefined, 'a forced dry run does not move the schedule');
  assert.equal(entry.lastPass.mode, 'dry-run');
  assert.equal(entry.lastPass.candidates, 3);
  assert.equal(entry.lastPass.candidateDirs, 2);
  assert.equal(entry.lastPass.candidateBytes, 510);
  // Existing directories first, largest first.
  assert.deepEqual(entry.lastPass.candidateRows.map((row) => row.todoId), ['x', 'small', 'gone']);
});

test('janitor follows per-workspace settings: mode, interval, cap and env ceiling', async (t) => {
  const suite = makeSuite('settings');
  t.after(suite.cleanup);
  await prep(suite, 'fffffff2-0000-0000-0000-000000000002');
  const calls = [];
  let settings = { mode: 'off', intervalMinutes: 60, maxRemovals: 7 };
  const deps = {
    loadChats: async () => [], liveChats: () => [], listDelegations: () => [], log: () => {}, isLocked: () => false,
    resolveSettings: () => settings,
    cleanup: async (args) => { calls.push(args); return { dryRun: !args.apply, candidates: [], removed: [], failed: [], kept: [], freedBytes: 0 }; },
  };
  const now = Date.parse('2026-11-28T10:00:00Z');
  const run = (extra = {}) => runWorktreeJanitorPass({ dataDir: suite.dataDir, envMode: 'apply', now, deps, ...extra });
  assert.equal((await run()).workspaces[0].skipped, 'disabled');
  settings = { ...settings, mode: 'apply' };
  await run();
  assert.deepEqual([calls.at(-1).apply, calls.at(-1).maxRemovals], [true, 7]);
  // Within the interval the scheduled run waits; a manual (forced) run does not.
  assert.equal((await run({ now: now + 30 * 60_000 })).workspaces[0].skipped, 'not_due');
  await run({ now: now + 30 * 60_000, force: true });
  assert.equal(calls.length, 2);
  await run({ now: now + 2 * 60 * 60_000 });
  assert.equal(calls.length, 3);
  // The env kill switch is a ceiling over the saved mode.
  await run({ now: now + 4 * 60 * 60_000, envMode: 'dry-run' });
  assert.equal(calls.at(-1).apply, false);
  assert.equal((await run({ now: now + 6 * 60 * 60_000, envMode: 'off' })).workspaces[0].skipped, 'disabled');
});

test('only a completed scheduled-mode run moves the schedule (lastRunAt)', async (t) => {
  const suite = makeSuite('schedule');
  t.after(suite.cleanup);
  await prep(suite, 'fffffff4-0000-0000-0000-000000000004');
  const calls = [];
  let stopped = '';
  const deps = {
    loadChats: async () => [], liveChats: () => [], listDelegations: () => [], log: () => {},
    resolveSettings: () => ({ mode: 'apply', intervalMinutes: 60, maxRemovals: 20 }),
    cleanup: async (args) => {
      calls.push(args);
      return { dryRun: !args.apply, candidates: [], removed: [], failed: [], kept: [], freedBytes: 0, ...(stopped ? { stopped } : {}) };
    },
  };
  let locked = true;
  const now = Date.parse('2026-11-28T12:00:00Z');
  const run = (extra = {}) => runWorktreeJanitorPass({ dataDir: suite.dataDir, envMode: 'apply', now, deps: { ...deps, isLocked: () => locked }, ...extra });
  const lastRunAt = () => Object.values(readWorktreeJanitorState(suite.dataDir).items)[0]?.lastRunAt;
  // Skipped before the run by the integration lock: no lastRunAt, retried next tick.
  assert.equal((await run()).workspaces[0].skipped, 'integration_locked');
  assert.equal(lastRunAt(), undefined);
  locked = false;
  // A manual preview on an apply workspace runs as a dry run and leaves the schedule alone.
  await run({ apply: false, force: true, trigger: 'manual' });
  assert.equal(calls.at(-1).apply, false);
  assert.equal(lastRunAt(), undefined);
  // A run cut short by the lock mid-way does not count either.
  stopped = 'integration_locked';
  await run();
  assert.equal(lastRunAt(), undefined);
  stopped = '';
  await run();
  assert.equal(lastRunAt(), new Date(now).toISOString());
  assert.equal((await run({ now: now + 10 * 60_000 })).workspaces[0].skipped, 'not_due');
});

test('a background run refuses a second start until it ends', async (t) => {
  const suite = makeSuite('background');
  t.after(suite.cleanup);
  await prep(suite, 'fffffff3-0000-0000-0000-000000000003');
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const deps = {
    loadChats: async () => [], liveChats: () => [], listDelegations: () => [], log: () => {}, isLocked: () => false,
    resolveSettings: () => ({ mode: 'apply', intervalMinutes: 30, maxRemovals: 20 }),
    cleanup: async () => { await gate; return { dryRun: false, candidates: [], removed: [], failed: [], kept: [], freedBytes: 0 }; },
  };
  const input = { dataDir: suite.dataDir, envMode: 'apply', force: true, trigger: 'manual', deps };
  assert.equal(startWorktreeJanitorRun(input), true);
  assert.equal(readWorktreeJanitorStatus({ dataDir: suite.dataDir, workspaceFolder: suite.repo, envMode: 'apply' }).running, true);
  assert.equal(startWorktreeJanitorRun(input), false, 'busy while the first run is in flight');
  release();
  for (let i = 0; i < 50 && readWorktreeJanitorStatus({ dataDir: suite.dataDir, workspaceFolder: suite.repo, envMode: 'apply' }).running; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const status = readWorktreeJanitorStatus({ dataDir: suite.dataDir, workspaceFolder: suite.repo, envMode: 'apply' });
  assert.equal(status.running, false);
  assert.equal(status.lastPass.trigger, 'manual');
  assert.equal(startWorktreeJanitorRun(input), true, 'free again after the run');
});

test('execution settings store validates and merges the cleanup block', (t) => {
  const dataDir = tempDir('cretli-wtj-exec-');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const ws = '/tmp/wtj-workspace';
  assert.deepEqual(resolveWorktreeCleanupSettings(ws, dataDir), { mode: 'apply', intervalMinutes: 30, maxRemovals: 20 });
  saveExecutionSettings(ws, { cleanup: { mode: 'dry-run', intervalMinutes: 15 } }, { dataDir });
  saveExecutionSettings(ws, { executionMode: 'worktree' }, { dataDir });
  assert.deepEqual(resolveWorktreeCleanupSettings(ws, dataDir), { mode: 'dry-run', intervalMinutes: 15, maxRemovals: 20 });
  assert.throws(() => saveExecutionSettings(ws, { cleanup: { mode: 'sometimes' } }, { dataDir }), /cleanup.mode/);
  assert.throws(() => saveExecutionSettings(ws, { cleanup: { intervalMinutes: 1 } }, { dataDir }), /cleanup.intervalMinutes/);
  assert.throws(() => saveExecutionSettings(ws, { cleanup: { maxRemovals: 1.5 } }, { dataDir }), /cleanup.maxRemovals/);
  saveExecutionSettings(ws, { cleanup: { intervalMinutes: '' } }, { dataDir });
  assert.equal(resolveWorktreeCleanupSettings(ws, dataDir).intervalMinutes, 30, 'empty resets to the default');
  assert.equal(getExecutionSettings(ws, { dataDir }).executionMode, 'worktree');
});

test('startWorktreeJanitor is off on request and one per data dir', () => {
  assert.equal(startWorktreeJanitor({ dataDir: '/tmp/wtj-off', mode: 'off' }), null);
  const first = startWorktreeJanitor({ dataDir: '/tmp/wtj-once', mode: 'dry-run', initialDelayMs: 60_000 });
  try {
    assert.ok(first);
    assert.equal(startWorktreeJanitor({ dataDir: '/tmp/wtj-once', mode: 'dry-run' }), first);
  } finally {
    first?.stop();
  }
  const again = startWorktreeJanitor({ dataDir: '/tmp/wtj-once', mode: 'dry-run', initialDelayMs: 60_000 });
  assert.notEqual(again, first, 'stop() frees the slot');
  again?.stop();
});

test('next run is the first tick at or after the workspace is due', (t) => {
  const dataDir = tempDir('cretli-wtj-next-');
  const janitor = startWorktreeJanitor({ dataDir, mode: 'apply', initialDelayMs: 5 * 60_000, tickMs: 5 * 60_000 });
  t.after(() => { janitor?.stop(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const before = Date.now();
  const status = readWorktreeJanitorStatus({ dataDir, workspaceFolder: '/tmp/wtj-next', envMode: 'apply' });
  const next = Date.parse(status.nextDueAt);
  // Never run: due now, but the first tick is only after the initial delay.
  assert.ok(next >= before + 5 * 60_000 - 1000 && next <= Date.now() + 5 * 60_000, status.nextDueAt);
  assert.equal(readWorktreeJanitorStatus({ dataDir, workspaceFolder: '/tmp/wtj-next', envMode: 'off' }).nextDueAt, '');
});

test('janitor mode env parsing', () => {
  assert.equal(resolveWorktreeJanitorMode('0'), 'off');
  assert.equal(resolveWorktreeJanitorMode('dry-run'), 'dry-run');
  assert.equal(resolveWorktreeJanitorMode(''), 'apply');
});

test('carry patches age out per file on the longer window', (t) => {
  const dataDir = tempDir('cretli-wtj-carry-');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const carry = path.join(dataDir, 'worktree-results', '_carry');
  fs.mkdirSync(carry, { recursive: true });
  const now = Date.now();
  const write = (name, ageMs) => {
    const file = path.join(carry, name);
    fs.writeFileSync(file, 'patch');
    fs.utimesSync(file, new Date(now - ageMs), new Date(now - ageMs));
  };
  write('recent.patch', 2 * 24 * HOUR);
  write('old.patch', 8 * 24 * HOUR);
  // Patches of the "unchanged since integration" rule stay 30 days.
  fs.mkdirSync(path.join(carry, 'long'));
  write('long/kept.patch', 20 * 24 * HOUR);
  write('long/expired.patch', 31 * 24 * HOUR);
  fs.utimesSync(carry, new Date(now - 3 * 24 * HOUR), new Date(now - 3 * 24 * HOUR));
  const pruned = pruneWorktreeResults({ dataDir, now });
  assert.deepEqual(pruned.removed, ['_carry/old.patch', '_carry/long/expired.patch']);
  assert.deepEqual(fs.readdirSync(carry).sort(), ['long', 'recent.patch']);
  assert.deepEqual(fs.readdirSync(path.join(carry, 'long')), ['kept.patch']);
});

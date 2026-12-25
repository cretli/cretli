/**
 * Git-level worktree merge: preflight, outcome verification, the worktree list
 * read model and the report -> integration confirmation path.
 *
 * Every repository lives under os.tmpdir(); nothing touches the real repo.
 */

import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { addTodo, getTodoById, todosDocumentPath, updateTodo } from '../lib/persist/todos-legacy-adapter.js';
import { getWorktreeRecord, mutateWorktreeRegistry } from '../lib/persist/worktree-registry-persist.js';
import { ensureWorktree } from '../lib/worktree-manager.js';
import {
  buildSmartMergeRequest,
  buildVerifyIntegrationRequest,
  reportSmartMergeOutcome,
  confirmWorkspaceTodoIntegration,
  markTodoIntegrationNoCode,
  INTEGRATION_GUARD_NO_LOCAL_CHANGE_DESTRUCTIVE_ACTIONS,
  INTEGRATION_GUARD_CHANGE_IN_HEAD,
} from '../lib/workspace-watcher-integration.js';
import {
  GIT_BRANCH_MERGE_MODE,
  preflightGitBranchMerge,
  verifyGitBranchMerge,
} from '../lib/worktree-merge.js';
import { writePatchScope } from '../lib/worktree/patch-scope.ts';
import { listWorkspaceWorktrees, readWorktreeDiff } from '../lib/worktree-list.js';
import { createTempRepo, git, tempDir, worktreeConfig } from './helpers/temp-git-repo.js';

const NO_ACTIVITY = { collectWorkspaceGitActivity: () => ({ busy: false, runningChats: 0, runningDelegations: 0, watcherCycles: 0 }) };

/**
 * @param {string} name
 * @returns {{ dataDir: string, baseDir: string, repo: string, todo: object, record: object, cleanup: () => void }}
 */
function makeSuite(name) {
  const dataDir = tempDir(`cretli-wm-data-${name}-`);
  const baseDir = tempDir(`cretli-wm-base-${name}-`);
  const repo = createTempRepo().dir;
  const todo = addTodo(dataDir, repo, { title: `merge ${name}`, status: 'doing', executionMode: 'worktree' }).item;
  const created = ensureWorktree({
    todoId: todo.id,
    workspaceFolder: repo,
    mode: 'worktree',
    config: worktreeConfig(baseDir),
    registryOptions: { dataDir },
  });
  fs.writeFileSync(path.join(created.record.worktreePath, 'feature.txt'), 'feature\n');
  return {
    dataDir,
    baseDir,
    repo,
    todo,
    record: getWorktreeRecord(todo.id, { dataDir }),
    cleanup: () => {
      for (const dir of [dataDir, baseDir, repo]) fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Do what the merge agent is asked to do: commit in the worktree, merge in the main tree.
 *
 * @param {{ repo: string, record: object }} suite
 */
function runAgentMerge(suite) {
  git(suite.record.worktreePath, ['add', '-A']);
  git(suite.record.worktreePath, ['commit', '-qm', 'task work']);
  git(suite.repo, ['merge', '--no-ff', '-m', 'merge task', suite.record.branch]);
}

test('preflight passes on a clean main tree and reports uncommitted worktree files', async (t) => {
  const suite = makeSuite('pre-ok');
  t.after(suite.cleanup);
  const result = await preflightGitBranchMerge({ workspaceFolder: suite.repo, record: suite.record, deps: NO_ACTIVITY });
  assert.equal(result.ok, true, JSON.stringify(result.blockers));
  assert.equal(result.targetBranch, 'main');
  assert.equal(result.branch, suite.record.branch);
  assert.equal(result.ahead, false);
  assert.equal(result.uncommittedFiles, 1);
});

test('preflight blocks a dirty main tree, listing the files', async (t) => {
  const suite = makeSuite('pre-dirty');
  t.after(suite.cleanup);
  fs.writeFileSync(path.join(suite.repo, 'local.txt'), 'wip\n');
  const result = await preflightGitBranchMerge({ workspaceFolder: suite.repo, record: suite.record, deps: NO_ACTIVITY });
  assert.equal(result.ok, false);
  const blocker = result.blockers.find((row) => row.code === 'dirty_workspace');
  assert.ok(blocker);
  assert.deepEqual(blocker.paths, ['local.txt']);
});

test('preflight blocks while work is live in the main tree', async (t) => {
  const suite = makeSuite('pre-busy');
  t.after(suite.cleanup);
  const busy = { collectWorkspaceGitActivity: () => ({ busy: true, runningChats: 1, runningDelegations: 0, watcherCycles: 0 }) };
  const result = await preflightGitBranchMerge({ workspaceFolder: suite.repo, record: suite.record, deps: busy });
  assert.equal(result.ok, false);
  assert.ok(result.blockers.some((row) => row.code === 'workspace_busy'));
});

test('preflight blocks a detached HEAD', async (t) => {
  const suite = makeSuite('pre-state');
  t.after(suite.cleanup);
  git(suite.repo, ['checkout', '-q', '--detach']);
  const detached = await preflightGitBranchMerge({ workspaceFolder: suite.repo, record: suite.record, deps: NO_ACTIVITY });
  assert.ok(detached.blockers.some((row) => row.code === 'detached_head'));
});

test('verification refuses a worktree that was never committed', (t) => {
  const suite = makeSuite('verify-uncommitted');
  t.after(suite.cleanup);
  const result = verifyGitBranchMerge({ workspaceFolder: suite.repo, record: suite.record, targetBranch: 'main' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'nothing_committed');
});

test('verification refuses a committed branch that is not merged yet', (t) => {
  const suite = makeSuite('verify-not-merged');
  t.after(suite.cleanup);
  git(suite.record.worktreePath, ['add', '-A']);
  git(suite.record.worktreePath, ['commit', '-qm', 'task work']);
  const result = verifyGitBranchMerge({ workspaceFolder: suite.repo, record: suite.record, targetBranch: 'main' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'not_merged');
});

test('verification accepts a merged branch and returns the proof commits', (t) => {
  const suite = makeSuite('verify-ok');
  t.after(suite.cleanup);
  runAgentMerge(suite);
  const result = verifyGitBranchMerge({ workspaceFolder: suite.repo, record: suite.record, targetBranch: 'main' });
  assert.equal(result.ok, true);
  assert.equal(result.targetCommit, git(suite.repo, ['rev-parse', 'main']).trim());
  assert.equal(result.sourceCommit, git(suite.repo, ['rev-parse', suite.record.branch]).trim());
});

test('workspace smart merge asks the agent to commit listed paths and record proof', async (t) => {
  const suite = makeSuite('workspace-prompt');
  t.after(suite.cleanup);
  const started = await buildSmartMergeRequest({
    todoId: suite.todo.id, workspaceFolder: suite.repo, dataDir: suite.dataDir,
    baseUrl: 'https://127.0.0.1:3011', insecureTls: true,
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  for (const guard of ['@cretli-integrate', 'smart-merge', 'Workspace (merge target', 'Worktree path:', 'Worktree branch:', 'Base commit', 'Prepared patch', 'Authorization scope file:', 'Commit only paths from the scope', 'do not stage any other path', 'Never push, reset, stash or discard local changes', 'Do not confirm when the change is not in HEAD', 'todo_show for expected_updated_at', 'proof.simple true', 'curl -sS -X POST', suite.todo.id, suite.repo]) assert.ok(started.prompt.includes(guard), guard);
  assert.ok(started.prompt.indexOf('2. Report') < started.prompt.indexOf('3. On "merged" only'));
  assert.match(started.prompt, /todo_integration action confirm/);
  assert.match(started.prompt, /Do not push/);
  assert.doesNotMatch(started.prompt, /Do NOT commit/);
  const todo = getTodoById(suite.dataDir, suite.repo, suite.todo.id);
  assert.equal(todo.integration.reason, 'smart_merge_running');
  assert.notEqual(todo.integration.mergeMode, GIT_BRANCH_MERGE_MODE);
});

test('git-branch merge request: refused untouched when blocked, started with a marker when clear', async (t) => {
  const suite = makeSuite('request');
  t.after(suite.cleanup);
  fs.writeFileSync(path.join(suite.repo, 'local.txt'), 'wip\n');
  const blocked = await buildSmartMergeRequest({
    todoId: suite.todo.id, workspaceFolder: suite.repo, dataDir: suite.dataDir, mode: GIT_BRANCH_MERGE_MODE,
    baseUrl: 'https://127.0.0.1:3011', insecureTls: true,
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'dirty_workspace');
  assert.equal(getTodoById(suite.dataDir, suite.repo, suite.todo.id).integration, undefined);
  fs.rmSync(path.join(suite.repo, 'local.txt'));
  const started = await buildSmartMergeRequest({
    todoId: suite.todo.id, workspaceFolder: suite.repo, dataDir: suite.dataDir, mode: GIT_BRANCH_MERGE_MODE,
    instructions: 'prefer small commits', baseUrl: 'https://127.0.0.1:3011', insecureTls: true,
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  for (const guard of ['@cretli-integrate', 'git-branch', 'git diff --stat <base>', 'git merge --no-ff', 'Do NOT push, reset --hard, force anything, stash', 'delete the worktree or the branch', 'switch the main tree to another branch', 'REPORT THE OUTCOME', 'smart-merge-report-from-agent']) assert.ok(started.prompt.includes(guard), guard);
  assert.match(started.prompt, /prefer small commits/);
  assert.match(started.prompt, /smart-merge-report-from-agent/);
  const todo = getTodoById(suite.dataDir, suite.repo, suite.todo.id);
  assert.equal(todo.integration.mergeMode, GIT_BRANCH_MERGE_MODE);
  assert.equal(todo.integration.targetBranch, 'main');
  assert.equal(todo.integration.reason, 'smart_merge_running');
});

test('a verified merged report confirms the integration and marks the todo done', async (t) => {
  const suite = makeSuite('report-ok');
  t.after(suite.cleanup);
  const started = await buildSmartMergeRequest({
    todoId: suite.todo.id, workspaceFolder: suite.repo, dataDir: suite.dataDir, mode: GIT_BRANCH_MERGE_MODE,
    baseUrl: 'https://127.0.0.1:3011', insecureTls: true,
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  runAgentMerge(suite);
  const reported = await reportSmartMergeOutcome({
    todoId: suite.todo.id, workspaceFolder: suite.repo, dataDir: suite.dataDir, outcome: 'merged', summary: 'done',
  });
  assert.equal(reported.ok, true, JSON.stringify(reported));
  assert.equal(reported.confirmed, true);
  const todo = getTodoById(suite.dataDir, suite.repo, suite.todo.id);
  assert.equal(todo.status, 'done');
  assert.equal(todo.integration.state, 'integrated');
  assert.equal(todo.integration.evidence.targetBranch, 'main');
  assert.equal(getWorktreeRecord(suite.todo.id, { dataDir: suite.dataDir }).integrationState, 'integrated');
});

test('a merged report that Git cannot prove stays unconfirmed with a reason', async (t) => {
  const suite = makeSuite('report-lie');
  t.after(suite.cleanup);
  const started = await buildSmartMergeRequest({
    todoId: suite.todo.id, workspaceFolder: suite.repo, dataDir: suite.dataDir, mode: GIT_BRANCH_MERGE_MODE,
    baseUrl: 'https://127.0.0.1:3011', insecureTls: true,
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  const reported = await reportSmartMergeOutcome({
    todoId: suite.todo.id, workspaceFolder: suite.repo, dataDir: suite.dataDir, outcome: 'merged',
  });
  assert.equal(reported.ok, false);
  assert.equal(reported.reason, 'merge_unverified');
  const todo = getTodoById(suite.dataDir, suite.repo, suite.todo.id);
  assert.notEqual(todo.status, 'done');
  assert.match(todo.integration.reason, /^git_merge_unverified: nothing_committed/);
});

test('a failed report keeps the todo awaiting integration with the reason', async (t) => {
  const suite = makeSuite('report-failed');
  t.after(suite.cleanup);
  const started = await buildSmartMergeRequest({
    todoId: suite.todo.id, workspaceFolder: suite.repo, dataDir: suite.dataDir, mode: GIT_BRANCH_MERGE_MODE,
    baseUrl: 'https://127.0.0.1:3011', insecureTls: true,
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  const reported = await reportSmartMergeOutcome({
    todoId: suite.todo.id, workspaceFolder: suite.repo, dataDir: suite.dataDir, outcome: 'failed', summary: 'conflict in a.js',
  });
  assert.equal(reported.ok, true);
  const todo = getTodoById(suite.dataDir, suite.repo, suite.todo.id);
  assert.equal(todo.integration.state, 'ready');
  assert.match(todo.integration.reason, /smart_merge_failed: conflict in a\.js/);
});

test('the worktree list reconciles the registry with Git and derives states', async (t) => {
  const suite = makeSuite('list');
  t.after(suite.cleanup);
  const listed = await listWorkspaceWorktrees({ dataDir: suite.dataDir, workspaceFolder: suite.repo });
  assert.equal(listed.rows.length, 1);
  const [row] = listed.rows;
  assert.equal(row.todoId, suite.todo.id);
  assert.equal(row.branch, suite.record.branch);
  assert.equal(row.exists, true);
  assert.equal(row.state, 'active');
  assert.equal(row.uncommittedFiles, 1);
  assert.equal(row.title, suite.todo.title);
  fs.rmSync(suite.record.worktreePath, { recursive: true, force: true });
  const afterRemoval = await listWorkspaceWorktrees({ dataDir: suite.dataDir, workspaceFolder: suite.repo });
  assert.equal(afterRemoval.rows[0].state, 'missing');
  assert.equal(afterRemoval.rows[0].exists, false);
  assert.equal(afterRemoval.rows[0].actions.merge, false);
});

test('the list only exposes records of the requested workspace', async (t) => {
  const suite = makeSuite('list-scope');
  t.after(suite.cleanup);
  const other = createTempRepo().dir;
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  assert.equal((await listWorkspaceWorktrees({ dataDir: suite.dataDir, workspaceFolder: other })).rows.length, 0);
});

test('the diff is read from the record path and refuses a foreign workspace', (t) => {
  const suite = makeSuite('diff');
  t.after(suite.cleanup);
  git(suite.record.worktreePath, ['add', '-A']);
  git(suite.record.worktreePath, ['commit', '-qm', 'task work']);
  const diff = readWorktreeDiff({ dataDir: suite.dataDir, workspaceFolder: suite.repo, todoId: suite.todo.id });
  assert.equal(diff.ok, true);
  assert.match(diff.patch, /feature\.txt/);
  const other = createTempRepo().dir;
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  assert.equal(readWorktreeDiff({ dataDir: suite.dataDir, workspaceFolder: other, todoId: suite.todo.id }).reason, 'not_found');
});

for (const cause of ['missing', 'unreadable', 'hash mismatch']) test(`smart merge fallback: ${cause}`, async (t) => {
  const suite = makeSuite(`fallback-${cause.replaceAll(' ', '-')}`);
  t.after(suite.cleanup);
  const input = { todoId: suite.todo.id, workspaceFolder: suite.repo, dataDir: suite.dataDir };
  assert.equal((await buildSmartMergeRequest(input)).ok, true);
  const todo = getTodoById(suite.dataDir, suite.repo, suite.todo.id);
  const result = getWorktreeRecord(suite.todo.id, { dataDir: suite.dataDir }).results[todo.integration.cycleId];
  fs.unlinkSync(result.patchPath);
  if (cause === 'unreadable') fs.mkdirSync(result.patchPath);
  if (cause === 'hash mismatch') fs.writeFileSync(result.patchPath, 'different patch');
  const conflicts = Array.from({ length: 60 }, (_, index) => `conflict-${index}`);
  const prompt = (await buildSmartMergeRequest({ ...input, conflicts })).prompt;
  const sidecar = JSON.parse(fs.readFileSync(`${result.patchPath}.files.json`));
  assert.equal(sidecar.scopeUnavailable, true);
  assert.deepEqual(sidecar.conflicts, conflicts);
  assert.ok(prompt.includes('this file does not authorize paths'));
  for (const text of ['Patch missing, unreadable or hash mismatch', 'git diff --name-status -z -M <base>', 'git ls-files --others --exclude-standard', 'best effort', 'worktree is gone, stop and report failure']) assert.ok(prompt.includes(text), text);
  assert.ok(!prompt.includes('Authorization scope file:'));
});

test('smart merge size is independent of file count; conflicts spill after fifty', async (t) => {
  const suite = makeSuite('sixty-files');
  t.after(suite.cleanup);
  const input = { todoId: suite.todo.id, workspaceFolder: suite.repo, dataDir: suite.dataDir };
  const first = (await buildSmartMergeRequest(input)).prompt;
  const todo = getTodoById(suite.dataDir, suite.repo, suite.todo.id);
  const result = getWorktreeRecord(suite.todo.id, { dataDir: suite.dataDir }).results[todo.integration.cycleId];
  // Keep paths/ids fixed to isolate the file-count effect from parameter lengths.
  const patch = Array.from({ length: 60 }, (_, index) => `diff --git a/file-${index}.txt b/file-${index}.txt\nnew file mode 100644\nindex 0000000..587be6b\n--- /dev/null\n+++ b/file-${index}.txt\n@@ -0,0 +1 @@\n+x\n`).join('');
  fs.writeFileSync(result.patchPath, patch);
  const patchSha256 = createHash('sha256').update(patch).digest('hex');
  mutateWorktreeRegistry((doc) => {
    const stored = doc.items[suite.todo.id].results[todo.integration.cycleId];
    stored.patchSha256 = patchSha256;
    stored.changedFiles = Array.from({ length: 60 }, (_, index) => ({ path: `file-${index}.txt`, status: 'A' }));
    return { changed: true };
  }, { dataDir: suite.dataDir });
  const next = (await buildSmartMergeRequest(input)).prompt;
  assert.equal(next, first);
  const conflicts = Array.from({ length: 60 }, (_, index) => `conflict-${String(index).padStart(2, '0')}`);
  const conflictPrompt = (await buildSmartMergeRequest({ ...input, conflicts })).prompt;
  assert.ok(conflictPrompt.includes('conflict-49'));
  assert.ok(!conflictPrompt.includes('conflict-50'));
  assert.deepEqual(JSON.parse(fs.readFileSync(`${result.patchPath}.files.json`)).conflicts, conflicts);
  assert.equal(JSON.parse(fs.readFileSync(`${result.patchPath}.files.json`)).files.length, 60);
});


test('verify integration retains search, repair, commit and proof guards', async (t) => {
  const suite = makeSuite('verify-prompt');
  t.after(suite.cleanup);
  const todo = addTodo(suite.dataDir, suite.repo, { title: 'finished task', status: 'done' }).item;
  const prompt = (await buildVerifyIntegrationRequest({ todoId: todo.id, workspaceFolder: suite.repo, dataDir: suite.dataDir })).prompt;
  for (const guard of ['@cretli-integrate', 'mode verify', 'Never push, reset, stash or discard local changes', 'leave them untouched', 'Do not confirm when the change is not in HEAD']) assert.ok(prompt.includes(guard), guard);
});

test('verify integration adds bounded server hints and shares guard core', async (t) => {
  const suite = makeSuite('verify-hints');
  t.after(suite.cleanup);
  const linkedChatIds = Array.from({ length: 3 }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`);
  const todo = addTodo(suite.dataDir, suite.repo, {
    title: 'finished task', status: 'done', chatId: linkedChatIds[0],
    plan: { sourceChatId: linkedChatIds[1] },
  }).item;
  for (const linkedChatId of linkedChatIds.slice(2)) updateTodo(suite.dataDir, suite.repo, todo.id, { linkedChatId });
  const storedPath = todosDocumentPath(suite.dataDir, suite.repo);
  const stored = JSON.parse(fs.readFileSync(storedPath, 'utf8'));
  const storedTodo = stored.items.find((item) => item.id === todo.id);
  storedTodo.chatId = linkedChatIds[0];
  storedTodo.linkedChatIds = linkedChatIds.slice(1);
  storedTodo.plan = { ...storedTodo.plan, sourceChatId: linkedChatIds[1] };
  storedTodo.leafMaterial = { mode: 'worktree', lastCheckpoint: { commit: 'a'.repeat(40) } };
  storedTodo.integration = { ...storedTodo.integration, resultPath: '/tmp/result.patch' };
  fs.writeFileSync(storedPath, JSON.stringify(stored));
  updateTodo(suite.dataDir, suite.repo, todo.id, { leafMaterial: { mode: 'worktree', lastCheckpoint: { commit: 'a'.repeat(40) } } });
  const verifyPrompt = (await buildVerifyIntegrationRequest({ todoId: todo.id, workspaceFolder: suite.repo, dataDir: suite.dataDir })).prompt;
  assert.ok(verifyPrompt.includes('Hints from the server, unverified; check HEAD and behaviour yourself.'));
  assert.ok(verifyPrompt.includes(`${linkedChatIds[0]}: executor`));
  assert.ok(verifyPrompt.includes('Checkpoint commit'));
  assert.ok(verifyPrompt.includes('NOT proof of presence in HEAD'));
  assert.equal((verifyPrompt.match(/- Chat /g) || []).length, 3);
  const hintBlock = verifyPrompt.split('Hints from the server, unverified; check HEAD and behaviour yourself.')[1].trim();
  assert.ok(Buffer.byteLength(`Hints from the server, unverified; check HEAD and behaviour yourself.${hintBlock ? `\n${hintBlock}` : ''}`, 'utf8') <= 600);
  assert.ok(verifyPrompt.includes('@cretli-integrate'));
  const smartPrompt = (await buildSmartMergeRequest({ todoId: suite.todo.id, workspaceFolder: suite.repo, dataDir: suite.dataDir })).prompt;
  assert.ok(verifyPrompt.includes(INTEGRATION_GUARD_NO_LOCAL_CHANGE_DESTRUCTIVE_ACTIONS));
  assert.ok(smartPrompt.includes(INTEGRATION_GUARD_NO_LOCAL_CHANGE_DESTRUCTIVE_ACTIONS));
  assert.ok(verifyPrompt.includes(INTEGRATION_GUARD_CHANGE_IN_HEAD));
  assert.ok(smartPrompt.includes(INTEGRATION_GUARD_CHANGE_IN_HEAD));
  const manyChatTodo = addTodo(suite.dataDir, suite.repo, { title: 'many chats', status: 'done' }).item;
  const manyChatDoc = JSON.parse(fs.readFileSync(storedPath, 'utf8'));
  manyChatDoc.items.find((item) => item.id === manyChatTodo.id).linkedChatIds = Array.from({ length: 7 }, (_, index) => `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`);
  fs.writeFileSync(storedPath, JSON.stringify(manyChatDoc));
  const manyChatPrompt = (await buildVerifyIntegrationRequest({ todoId: manyChatTodo.id, workspaceFolder: suite.repo, dataDir: suite.dataDir })).prompt;
  assert.equal((manyChatPrompt.match(/- Chat /g) || []).length, 5);
  // Newest linkedChatIds entries win ties; none of the 7 is filtered as deleted (empty chat index).
  const manyChatHint = manyChatPrompt.split('Hints from the server')[1];
  assert.ok(manyChatHint.includes('10000000-0000-4000-8000-000000000006'));
  assert.ok(!manyChatHint.includes('10000000-0000-4000-8000-000000000000'));
  const unicodeTodo = addTodo(suite.dataDir, suite.repo, { title: 'unicode patch', status: 'done' }).item;
  const unicodeDoc = JSON.parse(fs.readFileSync(storedPath, 'utf8'));
  const unicodeRow = unicodeDoc.items.find((item) => item.id === unicodeTodo.id);
  unicodeRow.chatId = linkedChatIds[0];
  unicodeRow.integration = { resultPath: `/tmp/${'zażółć-'.repeat(60)}.patch` };
  fs.writeFileSync(storedPath, JSON.stringify(unicodeDoc));
  const unicodeHint = (await buildVerifyIntegrationRequest({ todoId: unicodeTodo.id, workspaceFolder: suite.repo, dataDir: suite.dataDir })).prompt.split('Hints from the server')[1];
  assert.ok(Buffer.byteLength(`Hints from the server${unicodeHint}`, 'utf8') <= 600 + 1);
  assert.ok(!unicodeHint.includes('zażółć-zażółć-zażółć-zażółć-zażółć-zażółć-zażółć-zażółć'));
  assert.ok(unicodeHint.includes(linkedChatIds[0]));
  const unknown = addTodo(suite.dataDir, suite.repo, { title: 'no hints', status: 'done' }).item;
  const unknownPrompt = (await buildVerifyIntegrationRequest({ todoId: unknown.id, workspaceFolder: suite.repo, dataDir: suite.dataDir })).prompt;
  assert.ok(!unknownPrompt.includes('Hints from the server'));
});

// ---------------------------------------------------------------------------
// cretli-integrate: the commit procedure the skill documents, run on temporary
// repos. The shell commands are taken from the code blocks of the reference
// files (placeholders filled in), so a doc that drifts breaks these tests.
// Every repo carries `* text=auto eol=lf`, the attributes of this repository.
// ---------------------------------------------------------------------------

const SKILL_REFERENCES = path.resolve(import.meta.dirname, '..', '.agents', 'skills', 'cretli-integrate', 'references');
const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Cretli Test', GIT_AUTHOR_EMAIL: 'cretli-test@example.com',
  GIT_COMMITTER_NAME: 'Cretli Test', GIT_COMMITTER_EMAIL: 'cretli-test@example.com',
};

/**
 * Step "hashes": the scope file authorizes paths only while its patchSha256
 * equals the SHA-256 of the prepared patch.
 */
function readTrustedScope(patchPath, scopePath) {
  const scope = JSON.parse(fs.readFileSync(scopePath, 'utf8'));
  const actual = createHash('sha256').update(fs.readFileSync(patchPath)).digest('hex');
  return scope.patchSha256 === actual ? scope : null;
}

/** Runs a shell snippet in the repo; `env` can prepend a PATH shim. */
function bash(repo, script, env = {}) {
  const run = spawnSync('bash', ['-c', script], { cwd: repo, encoding: 'utf8', timeout: 30000, env: { ...process.env, ...GIT_IDENTITY, LC_ALL: 'C', ...env } });
  return { code: run.status, out: `${run.stdout}${run.stderr}` };
}

/** The fenced code block of a reference file that starts with `startsWith`. */
function docBlock(file, startsWith) {
  const text = fs.readFileSync(path.join(SKILL_REFERENCES, file), 'utf8');
  const block = [...text.matchAll(/```\n([\s\S]*?)```/g)].map((match) => match[1]).find((body) => body.startsWith(startsWith));
  assert.ok(block, `${file} has no code block starting with ${startsWith}`);
  return block;
}

const PREFLIGHT_DOC = () => docBlock('common-rules.md', 'for f in MERGE_HEAD');
const APPLY_DOC = () => docBlock('common-rules.md', 'git apply --include=');
const VERIFY_DOC = () => docBlock('verify.md', 'for f in MERGE_HEAD');
const CHECK_DOC = () => docBlock('common-rules.md', 'git apply --check');
const RENAME_DOC = () => docBlock('common-rules.md', 'for P in RENAME_TARGETS');
const THREE_WAY_DOC = () => docBlock('common-rules.md', 'git apply --3way');
const GATE_DOC = () => docBlock('common-rules.md', 'git --literal-pathspecs ls-files -u');
const COMMIT_DOC = () => docBlock('common-rules.md', 'git --literal-pathspecs commit');

/** Fills the placeholders the docs use. */
function fillDoc(block, { paths, patch, message = 'task commit' }) {
  return block
    .replace('--include=P1 --include=P2 ...', paths.map((p) => `--include=${p}`).join(' '))
    .replace(/\bPATHS\b/g, paths.map((p) => `'${p}'`).join(' '))
    .replace(/\bPATCH\b/g, `'${patch}'`)
    .replace('<message>', message);
}

/** Every path a task touches: `path` and `oldPath` of each scope entry. */
const scopePaths = (entries) => [...new Set(entries.flatMap((entry) => [entry.path, entry.oldPath].filter(Boolean)))];

/** The documented preflight; anything it prints means STOP. */
function preflight(f, entries) {
  return bash(f.repo, fillDoc(PREFLIGHT_DOC(), { paths: scopePaths(entries), patch: f.patchPath })).out.replace(/\s+$/, '');
}

/** Runs one documented block for the entries of a fixture. */
function runDoc(f, block) {
  return bash(f.repo, fillDoc(block, { paths: scopePaths(f.entries), patch: f.patchPath }));
}

/** The documented add / rm --cached / commit lines for the entries (`apply` runs the git apply line too). */
function applyAndCommit(f, entries, { apply = true, message = 'task commit', env = {} } = {}) {
  const added = entries.filter((entry) => entry.status === 'A' || entry.status === 'R').map((entry) => entry.path);
  const removed = entries.flatMap((entry) => (entry.status === 'D' ? [entry.path] : entry.status === 'R' ? [entry.oldPath] : []));
  const lines = fillDoc(APPLY_DOC(), { paths: scopePaths(entries), patch: f.patchPath, message }).split('\n').filter((line) => {
    if (line.startsWith('git apply')) return apply;
    if (line.includes('add --')) return added.length > 0;
    if (line.includes('rm -q --cached')) return removed.length > 0;
    return line.trim() !== '';
  }).map((line) => line
    .replace(/<added paths[^>]*>/, added.map((p) => `'${p}'`).join(' '))
    .replace(/<deleted paths[^>]*>/, removed.map((p) => `'${p}'`).join(' ')));
  return bash(f.repo, `set -e\n${lines.join('\n')}`, env);
}

/**
 * A snapshot of everything a refused or read-only step must leave alone: HEAD,
 * the raw index, `git status`, and every working-tree entry (type, mode,
 * content or link target) plus the files under `.git` that mark a state.
 */
function repoState(repo) {
  const entries = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      if (dir === repo && name === '.git') continue;
      const full = path.join(dir, name);
      const stat = fs.lstatSync(full);
      const rel = path.relative(repo, full);
      if (stat.isSymbolicLink()) entries.push([rel, 'link', fs.readlinkSync(full)]);
      else if (stat.isDirectory()) { entries.push([rel, 'dir', stat.mode & 0o777]); walk(full); }
      else entries.push([rel, 'file', stat.mode & 0o777, fs.readFileSync(full).toString('hex')]);
    }
  };
  walk(repo);
  return {
    head: git(repo, ['rev-parse', 'HEAD']),
    refs: git(repo, ['for-each-ref']),
    index: fs.readFileSync(path.join(repo, '.git', 'index')).toString('hex'),
    status: git(repo, ['status', '--porcelain']),
    gitDir: fs.readdirSync(path.join(repo, '.git')).filter((name) => /HEAD$|^rebase|^MERGE|^index\.lock$/.test(name)).sort(),
    entries,
  };
}

const TEN_LINES = Array.from({ length: 10 }, (_, index) => `l${index + 1}\n`);
const joinLines = (lines) => lines.join('');
const withLine = (lines, number, text) => lines.map((line, index) => (index === number - 1 ? `${text}\n` : line));

/**
 * A repo (with `* text=auto eol=lf`) plus the patch a task worktree would have
 * produced against its base commit.
 *
 * @param {import('node:test').TestContext} t
 * @param {{ file: string, task: (clone: string) => void, files?: Record<string, string> }} options
 */
function integrationFixture(t, { file, task, files = {} }) {
  const { dir: repo } = createTempRepo({ file, content: joinLines(TEN_LINES) });
  const clone = tempDir('cretli-int-clone-');
  const out = tempDir('cretli-int-out-');
  t.after(() => { for (const dir of [repo, clone, out]) fs.rmSync(dir, { recursive: true, force: true }); });
  git(repo, ['config', 'user.name', 'Cretli Test']);
  git(repo, ['config', 'user.email', 'cretli-test@example.com']);
  fs.writeFileSync(path.join(repo, '.gitattributes'), '* text=auto eol=lf\n');
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(repo, name), content);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'attributes and fixtures']);
  const base = git(repo, ['rev-parse', 'HEAD']).trim();
  fs.rmSync(clone, { recursive: true, force: true });
  git(path.dirname(clone), ['clone', '-q', repo, clone]);
  git(clone, ['config', 'user.name', 'Cretli Test']);
  git(clone, ['config', 'user.email', 'cretli-test@example.com']);
  task(clone);
  git(clone, ['add', '-A']);
  git(clone, ['commit', '-qm', 'task']);
  const patchPath = path.join(out, 'result.patch');
  fs.writeFileSync(patchPath, git(clone, ['diff', '-M', '--binary', base, 'HEAD']));
  const patchSha256 = createHash('sha256').update(fs.readFileSync(patchPath)).digest('hex');
  const scopePath = writePatchScope({ patchPath, patchSha256 });
  assert.ok(scopePath, 'the server helper writes the scope for a matching hash');
  const entries = readTrustedScope(patchPath, scopePath).files;
  return { repo, base, patchPath, scopePath, out, entries };
}

const docTask = (clone) => fs.writeFileSync(path.join(clone, 'doc.txt'), joinLines(withLine(TEN_LINES, 1, 'TASK1')));
const TASK1_DOC = joinLines(withLine(TEN_LINES, 1, 'TASK1'));
const changedLines = (diff) => diff.split('\n').filter((line) => /^[+-]/.test(line) && !/^(\+\+\+|---)/.test(line));

/** A task with a modified, a new, a deleted and a renamed path. */
function mixedTaskFixture(t) {
  return integrationFixture(t, {
    file: 'doc.txt',
    files: { 'del.txt': joinLines(TEN_LINES.map((line) => `del-${line}`)), 'old.txt': joinLines(TEN_LINES) },
    task: (clone) => {
      docTask(clone);
      fs.writeFileSync(path.join(clone, 'new.txt'), 'new file\n');
      fs.rmSync(path.join(clone, 'del.txt'));
      git(clone, ['mv', 'old.txt', 'moved.txt']);
      fs.writeFileSync(path.join(clone, 'moved.txt'), joinLines(withLine(TEN_LINES, 10, 'TASK10')));
    },
  });
}

test('integrate commit: a clean modified path with a foreign staged file commits only the task path (text=auto eol=lf)', (t) => {
  const f = integrationFixture(t, { file: 'doc.txt', task: docTask });
  assert.deepEqual(f.entries.map((entry) => entry.path), ['doc.txt']);
  fs.writeFileSync(path.join(f.repo, 'other.txt'), 'staged by someone else\n');
  git(f.repo, ['add', 'other.txt']);
  fs.writeFileSync(path.join(f.repo, 'untracked.txt'), 'untracked\n');
  assert.equal(preflight(f, f.entries), '', 'foreign work in other files does not stop the preflight');
  const outcome = applyAndCommit(f, f.entries);
  assert.equal(outcome.code, 0, outcome.out);
  assert.equal(git(f.repo, ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD']), 'doc.txt\n');
  assert.equal(git(f.repo, ['show', 'HEAD:doc.txt']), TASK1_DOC);
  assert.equal(fs.readFileSync(path.join(f.repo, 'doc.txt'), 'utf8'), TASK1_DOC);
  assert.equal(git(f.repo, ['status', '--porcelain']), 'A  other.txt\n?? untracked.txt\n');
  assert.equal(git(f.repo, ['stash', 'list']), '');
  assert.equal(git(f.repo, ['remote']), '');
});

test('integrate commit: new, deleted and renamed paths are committed as A, D and R; a foreign staged file and a landed commit survive', (t) => {
  const f = mixedTaskFixture(t);
  assert.deepEqual(f.entries.map((entry) => `${entry.status}:${entry.path}`).sort(), ['A:new.txt', 'D:del.txt', 'M:doc.txt', 'R:moved.txt']);
  assert.equal(f.entries.find((entry) => entry.status === 'R').oldPath, 'old.txt');
  // A commit that landed after the base on an unrelated file, and a staged foreign file.
  fs.writeFileSync(path.join(f.repo, 'landed.txt'), 'landed\n');
  git(f.repo, ['add', 'landed.txt']);
  git(f.repo, ['commit', '-qm', 'landed']);
  fs.writeFileSync(path.join(f.repo, 'other.txt'), 'staged by someone else\n');
  git(f.repo, ['add', 'other.txt']);
  assert.equal(preflight(f, f.entries), '');
  const landedHead = git(f.repo, ['rev-parse', 'HEAD']).trim();
  const outcome = applyAndCommit(f, f.entries);
  assert.equal(outcome.code, 0, outcome.out);
  assert.equal(git(f.repo, ['rev-parse', 'HEAD~1']).trim(), landedHead, 'one commit on top of what landed');
  const names = git(f.repo, ['show', '--name-status', '-M', '--format=', 'HEAD']).trim().split('\n').sort();
  assert.deepEqual(names.map((line) => line.replace(/^R\d+/, 'R')), ['A\tnew.txt', 'D\tdel.txt', 'M\tdoc.txt', 'R\told.txt\tmoved.txt']);
  assert.equal(git(f.repo, ['show', 'HEAD:landed.txt']), 'landed\n');
  assert.equal(git(f.repo, ['status', '--porcelain']), 'A  other.txt\n');
  assert.equal(fs.existsSync(path.join(f.repo, 'del.txt')) || fs.existsSync(path.join(f.repo, 'old.txt')), false);
  assert.equal(fs.readFileSync(path.join(f.repo, 'moved.txt'), 'utf8'), joinLines(withLine(TEN_LINES, 10, 'TASK10')));
});

test('integrate commit: a deleted path and a rename each commit on their own', (t) => {
  const del = integrationFixture(t, { file: 'doc.txt', task: (clone) => fs.rmSync(path.join(clone, 'doc.txt')) });
  assert.equal(del.entries[0].status, 'D');
  assert.equal(preflight(del, del.entries), '');
  assert.equal(applyAndCommit(del, del.entries).code, 0);
  assert.equal(git(del.repo, ['ls-tree', '-r', '--name-only', 'HEAD']), '.gitattributes\n');
  const rename = integrationFixture(t, { file: 'a.txt', task: (clone) => { git(clone, ['mv', 'a.txt', 'b.txt']); fs.appendFileSync(path.join(clone, 'b.txt'), 'task line\n'); } });
  assert.equal(applyAndCommit(rename, rename.entries).code, 0);
  assert.match(git(rename.repo, ['diff-tree', '-M', '--name-status', '-r', 'HEAD~1', 'HEAD']), /^R\d+\ta\.txt\tb\.txt\n$/);
  assert.equal(git(rename.repo, ['status', '--porcelain']), '');
});

/** Asserts the preflight stops and (being read-only) leaves the whole repo state as it was. */
function assertStops(f, expectedPattern, label) {
  const before = repoState(f.repo);
  const printed = preflight(f, f.entries);
  assert.notEqual(printed, '', `${label}: the preflight must print a reason`);
  if (expectedPattern) assert.match(printed, expectedPattern, label);
  assert.deepEqual(repoState(f.repo), before, `${label}: nothing may change`);
}

test('integrate stop: every kind of foreign content on a task path stops the preflight and changes nothing', (t) => {
  const staged = integrationFixture(t, { file: 'doc.txt', task: docTask });
  fs.writeFileSync(path.join(staged.repo, 'doc.txt'), joinLines(withLine(TEN_LINES, 10, 'STAGED10')));
  git(staged.repo, ['add', 'doc.txt']);
  fs.writeFileSync(path.join(staged.repo, 'doc.txt'), joinLines(TEN_LINES));
  assertStops(staged, /^MM? doc\.txt|^M. doc\.txt|^MM doc\.txt/m, 'foreign staged edit (clean working file)');

  const unstaged = integrationFixture(t, { file: 'doc.txt', task: docTask });
  fs.writeFileSync(path.join(unstaged.repo, 'doc.txt'), joinLines(withLine(TEN_LINES, 10, 'UNSTAGED10')));
  assertStops(unstaged, /^ M doc\.txt/m, 'mixed file: the task hunk is not overlapped, the file still holds foreign content');

  const mixed = integrationFixture(t, { file: 'doc.txt', task: docTask });
  fs.writeFileSync(path.join(mixed.repo, 'doc.txt'), joinLines(withLine(TEN_LINES, 5, 'STAGED5')));
  git(mixed.repo, ['add', 'doc.txt']);
  fs.writeFileSync(path.join(mixed.repo, 'doc.txt'), joinLines(withLine(withLine(TEN_LINES, 5, 'STAGED5'), 8, 'UNSTAGED8')));
  assertStops(mixed, /^MM doc\.txt/m, 'mixed file with staged and unstaged edits');

  const untracked = integrationFixture(t, { file: 'doc.txt', task: (clone) => fs.writeFileSync(path.join(clone, 'new.txt'), 'task\n') });
  fs.writeFileSync(path.join(untracked.repo, 'new.txt'), 'foreign untracked\n');
  assertStops(untracked, /^\?\? new\.txt/m, 'untracked obstacle at a new path');

  const dirObstacle = integrationFixture(t, { file: 'doc.txt', task: (clone) => fs.writeFileSync(path.join(clone, 'new.txt'), 'task\n') });
  fs.mkdirSync(path.join(dirObstacle.repo, 'new.txt'));
  fs.writeFileSync(path.join(dirObstacle.repo, 'new.txt', 'inner.txt'), 'x\n');
  assertStops(dirObstacle, /new\.txt\/inner\.txt/, 'untracked directory at a new path');

  const ignored = integrationFixture(t, { file: 'doc.txt', task: (clone) => fs.writeFileSync(path.join(clone, 'new.txt'), 'task\n') });
  fs.writeFileSync(path.join(ignored.repo, '.git', 'info', 'exclude'), 'new.txt\n');
  fs.writeFileSync(path.join(ignored.repo, 'new.txt'), 'ignored foreign\n');
  assertStops(ignored, /^!! new\.txt/m, 'ignored obstacle at a new path');
});

test('integrate stop: a rename stops on foreign content on EITHER side', (t) => {
  const make = () => integrationFixture(t, { file: 'a.txt', task: (clone) => { git(clone, ['mv', 'a.txt', 'b.txt']); fs.appendFileSync(path.join(clone, 'b.txt'), 'task line\n'); } });
  const oldSide = make();
  assert.deepEqual(scopePaths(oldSide.entries).sort(), ['a.txt', 'b.txt']);
  fs.writeFileSync(path.join(oldSide.repo, 'a.txt'), joinLines(withLine(TEN_LINES, 5, 'FOREIGN5')));
  assertStops(oldSide, /^ M a\.txt/m, 'foreign unstaged edit on the old side');
  const oldIndex = make();
  fs.writeFileSync(path.join(oldIndex.repo, 'a.txt'), joinLines(withLine(TEN_LINES, 5, 'FOREIGN5')));
  git(oldIndex.repo, ['add', 'a.txt']);
  assertStops(oldIndex, /^M\s+a\.txt/m, 'foreign index entry on the old side');
  const newSide = make();
  fs.writeFileSync(path.join(newSide.repo, 'b.txt'), 'foreign b\n');
  git(newSide.repo, ['add', 'b.txt']);
  assertStops(newSide, /^A\s+b\.txt/m, 'foreign index entry on the new side');
});

test('integrate stop: merge, rebase, cherry-pick and revert states and hidden index flags', (t) => {
  for (const marker of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD']) {
    const f = integrationFixture(t, { file: 'doc.txt', task: docTask });
    fs.writeFileSync(path.join(f.repo, '.git', marker), `${git(f.repo, ['rev-parse', 'HEAD']).trim()}\n`);
    assertStops(f, new RegExp(`in progress: ${marker}`), marker);
  }
  for (const dirName of ['rebase-merge', 'rebase-apply']) {
    const f = integrationFixture(t, { file: 'doc.txt', task: docTask });
    fs.mkdirSync(path.join(f.repo, '.git', dirName));
    assertStops(f, new RegExp(`in progress: ${dirName}`), dirName);
  }
  const real = integrationFixture(t, { file: 'doc.txt', task: docTask });
  git(real.repo, ['checkout', '-qb', 'side']);
  fs.writeFileSync(path.join(real.repo, 'doc.txt'), joinLines(withLine(TEN_LINES, 1, 'SIDE1')));
  git(real.repo, ['commit', '-qam', 'side']);
  git(real.repo, ['checkout', '-q', 'main']);
  fs.writeFileSync(path.join(real.repo, 'doc.txt'), joinLines(withLine(TEN_LINES, 1, 'MAIN1')));
  git(real.repo, ['commit', '-qam', 'main']);
  git(real.repo, ['merge', 'side'], { allowFailure: true });
  assertStops(real, /in progress: MERGE_HEAD/, 'a real conflicting merge');

  const hidden = integrationFixture(t, { file: 'doc.txt', task: docTask });
  git(hidden.repo, ['update-index', '--assume-unchanged', 'doc.txt']);
  assertStops(hidden, /^h doc\.txt/m, 'assume-unchanged');
  const skip = integrationFixture(t, { file: 'doc.txt', task: docTask });
  git(skip.repo, ['update-index', '--skip-worktree', 'doc.txt']);
  assertStops(skip, /^S doc\.txt/m, 'skip-worktree');

});

/**
 * Appends an exit-status report to every top-level command of a block. The
 * status of the whole block is not enough: `set -e` ignores a failing `&&` list
 * and a later command (for example `rm`) replaces its status.
 */
function reportEachExit(block) {
  const commands = [];
  let pending = '';
  for (const line of block.split('\n')) {
    pending += pending ? `\n${line}` : line;
    if (!pending.trim() || line.endsWith('\\') || spawnSync('bash', ['-n', '-c', pending]).status !== 0) continue;
    commands.push(pending);
    pending = '';
  }
  assert.equal(pending.trim(), '', 'the block ends with a complete command');
  return commands.map((command, index) => `${command}\nrc=$?; [ $rc = 0 ] || echo "exit $rc from command ${index + 1}"`).join('\n');
}

test('integrate preflight: on clean paths every documented command prints nothing and exits 0', (t) => {
  const f = mixedTaskFixture(t);
  fs.writeFileSync(path.join(f.repo, 'other.txt'), 'staged\n');
  git(f.repo, ['add', 'other.txt']);
  for (const [label, block] of [['preflight', PREFLIGHT_DOC()], ['gate', GATE_DOC()]]) {
    const script = `set -o pipefail\n${reportEachExit(fillDoc(block, { paths: scopePaths(f.entries), patch: f.patchPath }))}`;
    assert.deepEqual(bash(f.repo, script), { code: 0, out: '' }, label);
  }
  const single = integrationFixture(t, { file: 'doc.txt', task: docTask });
  leaveTaskInWorkingTree(single);
  const verify = bash(single.repo, `set -o pipefail\n${reportEachExit(fillDoc(VERIFY_DOC(), { paths: ['doc.txt'], patch: single.patchPath }))}`);
  assert.deepEqual(verify, { code: 0, out: '' }, 'verify check');
});

/** A commit lands after the base on the line the task changes; a foreign file is staged. */
function landedFixture(t, options, file, landedContent) {
  const f = integrationFixture(t, options);
  fs.writeFileSync(path.join(f.repo, file), landedContent);
  git(f.repo, ['commit', '-qam', 'landed on the same line']);
  fs.writeFileSync(path.join(f.repo, 'other.txt'), 'staged\n');
  git(f.repo, ['add', 'other.txt']);
  assert.equal(preflight(f, f.entries), '', 'a landed commit does not stop the preflight');
  assert.notEqual(runDoc(f, CHECK_DOC()).code, 0, 'the plain apply is refused');
  return f;
}

test('integrate three-way: a landed commit on a clean task path is merged by the documented commands; only scope paths are committed', (t) => {
  const task = (clone) => {
    docTask(clone);
    fs.writeFileSync(path.join(clone, 'new.txt'), 'new file\n');
    fs.rmSync(path.join(clone, 'del.txt'));
  };
  const files = { 'del.txt': 'del\n' };
  const f = landedFixture(t, { file: 'doc.txt', files, task }, 'doc.txt', joinLines(withLine(TEN_LINES, 1, 'LANDED1')));
  const merge = runDoc(f, THREE_WAY_DOC());
  assert.equal(merge.code, 1, merge.out);
  assert.match(merge.out, /with conflicts/);

  // Unresolved: the gate reports it, so nothing may be committed.
  const head = git(f.repo, ['rev-parse', 'HEAD']);
  assert.match(runDoc(f, GATE_DOC()).out, /doc\.txt:\d+:<<<<<<< /);
  // The working file holds both sides between markers; HEAD did not move.
  const unresolved = fs.readFileSync(path.join(f.repo, 'doc.txt'), 'utf8');
  assert.match(unresolved, /LANDED1[\s\S]*TASK1/);
  assert.equal(git(f.repo, ['rev-parse', 'HEAD']), head);

  // Resolved by intent: both changes stay.
  const resolved = `LANDED1\nTASK1\n${TEN_LINES.slice(1).join('')}`;
  fs.writeFileSync(path.join(f.repo, 'doc.txt'), resolved);
  git(f.repo, ['add', '--', 'doc.txt']);
  assert.equal(runDoc(f, GATE_DOC()).out, '');
  const commit = runDoc(f, COMMIT_DOC());
  assert.equal(commit.code, 0, commit.out);
  assert.equal(git(f.repo, ['show', 'HEAD:doc.txt']), resolved);
  assert.equal(git(f.repo, ['show', '--name-status', '--format=', 'HEAD']), 'D\tdel.txt\nM\tdoc.txt\nA\tnew.txt\n');
  assert.equal(git(f.repo, ['status', '--porcelain']), 'A  other.txt\n', 'the foreign staged file stays staged');
});

test('integrate three-way: a conflict with no safe resolution is not committed and nothing is cleaned up', (t) => {
  const f = landedFixture(t, { file: 'doc.txt', task: docTask }, 'doc.txt', joinLines(withLine(TEN_LINES, 1, 'LANDED1')));
  const head = git(f.repo, ['rev-parse', 'HEAD']);
  assert.equal(runDoc(f, THREE_WAY_DOC()).code, 1);
  const gate = runDoc(f, GATE_DOC()).out;
  assert.match(gate, /^100644 [0-9a-f]+ [123]\tdoc\.txt$/m, 'unmerged entries are reported');
  assert.match(gate, /doc\.txt:\d+:>>>>>>> /, 'markers are reported');
  assert.equal(git(f.repo, ['rev-parse', 'HEAD']), head);
  assert.equal(git(f.repo, ['status', '--porcelain']), 'UU doc.txt\nA  other.txt\n');
});

test('integrate three-way: a refusal writes nothing, and a rename target that exists in HEAD is caught first', (t) => {
  const gone = integrationFixture(t, { file: 'doc.txt', task: docTask });
  git(gone.repo, ['mv', 'doc.txt', 'elsewhere.txt']);
  git(gone.repo, ['commit', '-qm', 'renamed after the base']);
  const before = repoState(gone.repo);
  const refused = runDoc(gone, THREE_WAY_DOC());
  assert.notEqual(refused.code, 0);
  assert.match(refused.out, /does not exist in index/);
  assert.deepEqual(repoState(gone.repo), before);

  const taken = integrationFixture(t, { file: 'a.txt', task: (clone) => git(clone, ['mv', 'a.txt', 'b.txt']) });
  const script = RENAME_DOC().replace('RENAME_TARGETS', "'b.txt'");
  assert.equal(bash(taken.repo, script).out, '');
  fs.writeFileSync(path.join(taken.repo, 'b.txt'), 'landed\n');
  git(taken.repo, ['add', 'b.txt']);
  git(taken.repo, ['commit', '-qm', 'target created after the base']);
  assert.match(bash(taken.repo, script).out, /rename target exists in HEAD: b\.txt/);
});

test('integrate fallback: without a trusted patch the documented merge-file lines combine a worktree change with a landed one', (t) => {
  const smart = (start) => docBlock('smart-merge.md', start);
  const f = integrationFixture(t, { file: 'doc.txt', task: docTask });
  const worktree = tempDir('cretli-int-wt-');
  t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
  fs.writeFileSync(path.join(worktree, 'doc.txt'), TASK1_DOC);
  fs.writeFileSync(path.join(f.repo, 'doc.txt'), joinLines(withLine(TEN_LINES, 10, 'LANDED10')));
  git(f.repo, ['commit', '-qam', 'landed on another line']);
  const script = smart('B=$(mktemp)').replace(/\bBASE\b/g, f.base).replace('W/P', `'${worktree}/doc.txt'`)
    .replace(/:P\b/, ':doc.txt').replace(' P "$B"', ' doc.txt "$B"');
  const merged = bash(f.repo, script);
  assert.equal(merged.code, 0, merged.out);
  assert.equal(fs.readFileSync(path.join(f.repo, 'doc.txt'), 'utf8'), joinLines(withLine(withLine(TEN_LINES, 10, 'LANDED10'), 1, 'TASK1')));
});

test('integrate commit: a commit that landed after the base on other lines still applies; the foreign index entry is untouched', (t) => {
  const f = integrationFixture(t, { file: 'doc.txt', task: docTask });
  fs.writeFileSync(path.join(f.repo, 'doc.txt'), joinLines(withLine(TEN_LINES, 10, 'LANDED10')));
  git(f.repo, ['commit', '-qam', 'landed on another line']);
  fs.writeFileSync(path.join(f.repo, 'other.txt'), 'staged\n');
  git(f.repo, ['add', 'other.txt']);
  assert.equal(preflight(f, f.entries), '');
  assert.equal(applyAndCommit(f, f.entries).code, 0);
  assert.equal(git(f.repo, ['show', 'HEAD:doc.txt']), joinLines(withLine(withLine(TEN_LINES, 10, 'LANDED10'), 1, 'TASK1')));
  assert.equal(git(f.repo, ['status', '--porcelain']), 'A  other.txt\n');
});

test('integrate failure: when a step fails after files changed nothing is undone and foreign work stays', (t) => {
  const f = integrationFixture(t, { file: 'doc.txt', task: docTask });
  fs.writeFileSync(path.join(f.repo, 'other.txt'), 'staged\n');
  git(f.repo, ['add', 'other.txt']);
  const shim = tempDir('cretli-shim-');
  t.after(() => fs.rmSync(shim, { recursive: true, force: true }));
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(shim, 'git'), `#!/usr/bin/env bash
for arg in "$@"; do if [ "$arg" = commit ]; then echo "fatal: simulated commit failure" >&2; exit 1; fi; done
exec ${realGit} "$@"
`, { mode: 0o755 });
  const head = git(f.repo, ['rev-parse', 'HEAD']);
  const outcome = applyAndCommit(f, f.entries, { env: { PATH: `${shim}${path.delimiter}${process.env.PATH}` } });
  assert.notEqual(outcome.code, 0);
  assert.match(outcome.out, /simulated commit failure/);
  assert.equal(git(f.repo, ['rev-parse', 'HEAD']), head, 'no commit');
  assert.equal(fs.readFileSync(path.join(f.repo, 'doc.txt'), 'utf8'), TASK1_DOC, 'the applied change is left for the report');
  assert.equal(git(f.repo, ['status', '--porcelain']), ' M doc.txt\nA  other.txt\n', 'the foreign entry is untouched');
  // The report material the docs ask for is available.
  assert.equal(bash(f.repo, "git status --porcelain -- 'doc.txt' && git log -1 --format=%H").code, 0);
});

// ---- verify mode: a change that exists only in the working tree -------------

/** Puts the task result into the working tree without staging or committing (what an earlier run left behind). */
function leaveTaskInWorkingTree(f) {
  assert.equal(bash(f.repo, `git apply '${f.patchPath}'`).code, 0);
}
const verifyCheck = (f, entries = f.entries) => bash(f.repo, fillDoc(VERIFY_DOC(), { paths: scopePaths(entries), patch: f.patchPath })).out.replace(/\s+$/, '');

test('integrate verify: a working-tree-only task result equal to the patch is committed; a foreign staged file stays', (t) => {
  const f = mixedTaskFixture(t);
  leaveTaskInWorkingTree(f);
  fs.writeFileSync(path.join(f.repo, 'other.txt'), 'staged by someone else\n');
  git(f.repo, ['add', 'other.txt']);
  const before = repoState(f.repo);
  assert.equal(verifyCheck(f), '', 'the content equals what the patch produces from HEAD');
  assert.deepEqual(repoState(f.repo), before, 'the check is read-only');
  const outcome = applyAndCommit(f, f.entries, { apply: false, message: 'verify: task' });
  assert.equal(outcome.code, 0, outcome.out);
  const names = git(f.repo, ['show', '--name-status', '-M', '--format=', 'HEAD']).trim().split('\n').map((line) => line.replace(/^R\d+/, 'R')).sort();
  assert.deepEqual(names, ['A\tnew.txt', 'D\tdel.txt', 'M\tdoc.txt', 'R\told.txt\tmoved.txt']);
  assert.equal(git(f.repo, ['status', '--porcelain']), 'A  other.txt\n');
});

test('integrate verify R1C4-M2: a path deleted only in the working tree is committed as a deletion (no exit 11)', (t) => {
  const f = integrationFixture(t, { file: 'doc.txt', task: (clone) => fs.rmSync(path.join(clone, 'doc.txt')) });
  fs.rmSync(path.join(f.repo, 'doc.txt'));
  assert.equal(git(f.repo, ['status', '--porcelain']), ' D doc.txt\n');
  assert.equal(verifyCheck(f), '');
  const outcome = applyAndCommit(f, f.entries, { apply: false, message: 'verify: delete' });
  assert.equal(outcome.code, 0, outcome.out);
  assert.equal(git(f.repo, ['ls-tree', '-r', '--name-only', 'HEAD']), '.gitattributes\n');
  assert.equal(git(f.repo, ['status', '--porcelain']), '');
});

test('integrate verify: anything but exactly the patch result stops and changes nothing', (t) => {
  const stops = (f, pattern, label) => {
    const before = repoState(f.repo);
    const printed = verifyCheck(f);
    assert.match(printed, pattern, label);
    assert.deepEqual(repoState(f.repo), before, label);
  };
  const mixed = integrationFixture(t, { file: 'doc.txt', task: docTask });
  leaveTaskInWorkingTree(mixed);
  fs.appendFileSync(path.join(mixed.repo, 'doc.txt'), 'foreign line\n');
  stops(mixed, /differs: doc\.txt/, 'a foreign line in the same file');

  const wrong = integrationFixture(t, { file: 'doc.txt', task: docTask });
  fs.writeFileSync(path.join(wrong.repo, 'doc.txt'), joinLines(withLine(TEN_LINES, 1, 'SOMETHING ELSE')));
  stops(wrong, /differs: doc\.txt/, 'different content at the task hunk');

  const untouched = integrationFixture(t, { file: 'doc.txt', task: docTask });
  stops(untouched, /differs: doc\.txt/, 'task result not in the working tree at all');

  const staged = integrationFixture(t, { file: 'doc.txt', task: docTask });
  leaveTaskInWorkingTree(staged);
  git(staged.repo, ['add', 'doc.txt']);
  stops(staged, /^M\s+doc\.txt/m, 'the task path is staged');

  const newMissing = integrationFixture(t, { file: 'doc.txt', task: (clone) => fs.writeFileSync(path.join(clone, 'new.txt'), 'task\n') });
  fs.writeFileSync(path.join(newMissing.repo, 'new.txt'), 'other content\n');
  stops(newMissing, /differs: new\.txt/, 'an untracked file with other content at a new path');

  const link = integrationFixture(t, { file: 'doc.txt', task: (clone) => fs.writeFileSync(path.join(clone, 'new.txt'), 'task\n') });
  fs.writeFileSync(path.join(link.repo, 'target.txt'), 'task\n');
  fs.symlinkSync('target.txt', path.join(link.repo, 'new.txt'));
  stops(link, /symlink: new\.txt/, 'a symlink at the path');

  const landed = integrationFixture(t, { file: 'doc.txt', task: docTask });
  leaveTaskInWorkingTree(landed);
  git(landed.repo, ['stash', '-q']);
  fs.writeFileSync(path.join(landed.repo, 'doc.txt'), joinLines(withLine(TEN_LINES, 1, 'LANDED1')));
  git(landed.repo, ['commit', '-qam', 'landed']);
  fs.writeFileSync(path.join(landed.repo, 'doc.txt'), TASK1_DOC);
  stops(landed, /patch does not apply to HEAD/, 'HEAD moved in a way the patch no longer applies to');
});

test('integrate verify: the result already in HEAD needs no commit (clean paths print nothing from the preflight)', (t) => {
  const f = integrationFixture(t, { file: 'doc.txt', task: docTask });
  leaveTaskInWorkingTree(f);
  git(f.repo, ['commit', '-qam', 'someone committed the task']);
  assert.equal(preflight(f, f.entries), '');
  assert.notEqual(runDoc(f, CHECK_DOC()).code, 0, 'the patch no longer applies to HEAD: the work is already there');
  assert.equal(git(f.repo, ['show', 'HEAD:doc.txt']), TASK1_DOC);
});

test('integrate delivery: the script is gone and no reference tells the agent to rebuild the index or move refs', () => {
  assert.equal(fs.existsSync(path.join(SKILL_REFERENCES, 'isolated-commit.sh')), false);
  const dir = path.join(SKILL_REFERENCES, '..');
  const files = [path.join(dir, 'SKILL.md'), ...fs.readdirSync(SKILL_REFERENCES).map((name) => path.join(SKILL_REFERENCES, name))];
  assert.deepEqual(fs.readdirSync(SKILL_REFERENCES).filter((name) => !name.endsWith('.md')), [], 'only Markdown references');
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(/isolated-commit|commit-tree|update-ref|read-tree|GIT_INDEX_FILE|scratch index/.test(text), false, `${path.basename(file)} still names the script or plumbing`);
    for (const line of text.split('\n').filter((entry) => /^\s*(git|\$) /.test(entry))) {
      assert.equal(/git (add -A|add \.|commit -a|stash|reset|push|checkout -- |restore)/.test(line), false, `${path.basename(file)} runs a forbidden command: ${line}`);
    }
  }
});

test('integrate scenario: a patch that changed after the scope was written authorizes nothing', (t) => {
  const f = integrationFixture(t, { file: 'doc.txt', task: docTask });
  assert.ok(readTrustedScope(f.patchPath, f.scopePath));
  const head = git(f.repo, ['rev-parse', 'HEAD']);
  fs.appendFileSync(f.patchPath, '\n');
  assert.equal(readTrustedScope(f.patchPath, f.scopePath), null);
  // The server itself refuses to write a scope for a patch whose hash it does not know.
  assert.equal(writePatchScope({ patchPath: f.patchPath, patchSha256: 'f'.repeat(64) }), null);
  assert.equal(git(f.repo, ['rev-parse', 'HEAD']), head);
  assert.equal(git(f.repo, ['status', '--porcelain']), '');
});

test('integrate flow: confirm is refused until the change is in HEAD, the report comes first, and a settled todo takes no second report', async (t) => {
  const suite = makeSuite('smart-order');
  t.after(suite.cleanup);
  const started = await buildSmartMergeRequest({ todoId: suite.todo.id, workspaceFolder: suite.repo, dataDir: suite.dataDir });
  assert.equal(started.ok, true, JSON.stringify(started));
  const confirm = () => confirmWorkspaceTodoIntegration({
    todoId: suite.todo.id, workspaceFolder: suite.repo, dataDir: suite.dataDir, proof: { simple: true },
    expectedUpdatedAt: getTodoById(suite.dataDir, suite.repo, suite.todo.id).updatedAt,
  });
  // Nothing committed yet: the live worktree still holds an unintegrated path.
  const early = await confirm();
  assert.equal(early.ok, false);
  assert.equal(early.reason, 'worktree_changes_not_integrated');
  assert.equal(getTodoById(suite.dataDir, suite.repo, suite.todo.id).status, 'doing');

  fs.copyFileSync(path.join(suite.record.worktreePath, 'feature.txt'), path.join(suite.repo, 'feature.txt'));
  git(suite.repo, ['add', '--', 'feature.txt']);
  git(suite.repo, ['commit', '-qm', 'task: feature']);
  const reported = await reportSmartMergeOutcome({ todoId: suite.todo.id, workspaceFolder: suite.repo, dataDir: suite.dataDir, outcome: 'merged', summary: 'done' });
  assert.equal(reported.ok, true, JSON.stringify(reported));
  assert.equal(getTodoById(suite.dataDir, suite.repo, suite.todo.id).integration.state === 'integrated', false, 'a report alone confirms nothing');
  const confirmed = await confirm();
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
  const todo = getTodoById(suite.dataDir, suite.repo, suite.todo.id);
  assert.equal(todo.integration.state, 'integrated');
  assert.equal(todo.integration.evidence.targetCommit, git(suite.repo, ['rev-parse', 'HEAD']).trim());
  assert.equal(git(suite.repo, ['show', 'HEAD:feature.txt']), 'feature\n');
  const late = await reportSmartMergeOutcome({ todoId: suite.todo.id, workspaceFolder: suite.repo, dataDir: suite.dataDir, outcome: 'merged', summary: 'again' });
  assert.deepEqual({ ok: late.ok, reason: late.reason }, { ok: false, reason: 'not_ready' });
});

test('integrate flow: no_code needs a reason and is refused while the prepared result has changed files', async (t) => {
  const suite = makeSuite('no-code');
  t.after(suite.cleanup);
  const started = await buildSmartMergeRequest({ todoId: suite.todo.id, workspaceFolder: suite.repo, dataDir: suite.dataDir });
  assert.equal(started.ok, true, JSON.stringify(started));
  const noCode = (todoId, extra = {}) => markTodoIntegrationNoCode({
    todoId, workspaceFolder: suite.repo, dataDir: suite.dataDir,
    expectedUpdatedAt: getTodoById(suite.dataDir, suite.repo, todoId).updatedAt, ...extra,
  });
  assert.equal((await noCode(suite.todo.id, { reason: 'nothing to change' })).reason, 'not_done');
  updateTodo(suite.dataDir, suite.repo, suite.todo.id, { status: 'done' });
  const refused = await noCode(suite.todo.id, { reason: 'nothing to change' });
  assert.equal(refused.reason, 'integration_ready', JSON.stringify(refused));
  assert.equal(getTodoById(suite.dataDir, suite.repo, suite.todo.id).integration.noCodeReason || '', '');
  const plain = addTodo(suite.dataDir, suite.repo, { title: 'analysis only', status: 'done' }).item;
  assert.equal((await noCode(plain.id)).reason, 'reason_required');
  const recorded = await noCode(plain.id, { reason: 'analysis only, no files changed' });
  assert.equal(recorded.ok, true, JSON.stringify(recorded));
  assert.equal(getTodoById(suite.dataDir, suite.repo, plain.id).integration.noCodeReason, 'analysis only, no files changed');
});

test('integrate prompts name only modes that have a reference, report before confirm and carry the HEAD guard', async (t) => {
  const suite = makeSuite('modes');
  t.after(suite.cleanup);
  const smart = await buildSmartMergeRequest({ todoId: suite.todo.id, workspaceFolder: suite.repo, dataDir: suite.dataDir });
  assert.equal(smart.ok, true, JSON.stringify(smart));
  const done = addTodo(suite.dataDir, suite.repo, { title: 'finished', status: 'done' }).item;
  const verify = await buildVerifyIntegrationRequest({ todoId: done.id, workspaceFolder: suite.repo, dataDir: suite.dataDir });
  assert.equal(verify.ok, true, JSON.stringify(verify));
  const modes = [smart.prompt, verify.prompt].map((prompt) => prompt.match(/Run the skill @cretli-integrate in mode ([a-z-]+)/)?.[1]);
  assert.deepEqual(modes, ['smart-merge', 'verify']);
  for (const mode of [...modes, 'git-branch', 'batch', 'common-rules', 'limits']) {
    assert.ok(fs.existsSync(path.join(SKILL_REFERENCES, `${mode}.md`)), `references/${mode}.md`);
  }
  assert.ok(smart.prompt.indexOf('2. Report the outcome') < smart.prompt.indexOf('3. On "merged" only'));
  assert.ok(verify.prompt.includes(INTEGRATION_GUARD_CHANGE_IN_HEAD));
});

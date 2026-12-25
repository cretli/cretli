import { ISOLATED_DATA_DIR } from './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test, after } from 'node:test';
import { createTempRepo, tempDir, worktreeConfig, git } from './helpers/temp-git-repo.js';

const dataDir = ISOLATED_DATA_DIR;
const { addTodo, updateTodo, listTodos } = await import('../lib/persist/todos-store.js');
const { attachTodoIntegrationReadModels, todoIntegrationMatchesFilter } = await import('../lib/todo-integration-read.js');
const { fingerprintTodoMaterial } = await import('../lib/todo-integration-proof.js');
const { matchesTodoIntegrationFilter } = await import('../app_front/features/todo/todoTreeView.js');
const { getTodoRepository } = await import('../lib/persist/todo-repository.js');
const { markTodoIntegrationNoCode, confirmWorkspaceTodoIntegration } = await import('../lib/workspace-watcher-integration.js');
const { ensureWorktree, updateWorktreeState } = await import('../lib/worktree-manager.js');
const { TODO_MCP_TOOLS } = await import('../lib/mcp/builtin/todo-tools.js');
const { callExternalOperatorTool } = await import('../lib/mcp/mcp-external-operator-tools.js');
const { setBuiltinMcpRuntimeDeps } = await import('../lib/mcp/builtin/runtime-deps.js');
setBuiltinMcpRuntimeDeps({ dataDir });
after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const PENDING = ['unconfirmed', 'awaiting', 'partial', 'rejected', 'conflict'];
const isPending = (/** @type {any} */ row) => PENDING.some((filter) => todoIntegrationMatchesFilter(row.integrationSummary, filter));

/** A todo row whose own integration carries current target-branch evidence. */
function integrated(row, branch = 'next') {
  const evidence = {
    targetBranch: branch,
    targetCommit: 'a'.repeat(40),
    sourceCommit: 'a'.repeat(40),
    materialRevision: 'rev',
    source: 'human_project',
    confirmedAt: '2026-01-01T00:00:00.000Z',
    changeRef: 'example change',
    branchVerified: true,
    changeAttested: true,
  };
  return { ...row, integration: { state: 'integrated', evidence: { ...evidence, todoMaterialFingerprint: fingerprintTodoMaterial(row) } } };
}

/** A todo row recorded as having no code changes. */
function noCode(row) {
  return { ...row, integration: { state: 'integrated', changeScope: 'none', noCodeReason: 'docs only', noCodeMaterialFingerprint: fingerprintTodoMaterial(row) } };
}

const summaryOf = (rows, id) => rows.find((row) => row.id === id).integrationSummary;

test('a done source is integrated via its integrated follower and leaves the pending filter', () => {
  const rows = attachTodoIntegrationReadModels([
    { id: 'report', status: 'done', body: 'report' },
    integrated({ id: 'leaf', status: 'done', body: 'leaf', sourceTodoId: 'report' }),
  ]);
  const summary = summaryOf(rows, 'report');
  assert.equal(summary.state, 'integrated');
  assert.deepEqual(summary.integratedVia, ['leaf']);
  assert.equal(summary.targetBranch, 'next');
  assert.equal(summary.hasCurrentEvidence, false, 'the source keeps no evidence of its own');
  assert.equal(isPending(rows.find((row) => row.id === 'report')), false);
  assert.equal(todoIntegrationMatchesFilter(summary, 'integrated'), true);
});

test('every code-carrying follower must be integrated; no-code followers do not count', () => {
  const base = [
    { id: 'report', status: 'done', body: 'report' },
    integrated({ id: 'first', status: 'done', body: 'first', sourceTodoId: 'report' }),
  ];
  const open = attachTodoIntegrationReadModels([...base, { id: 'second', status: 'done', body: 'second', sourceTodoId: 'report' }]);
  assert.equal(summaryOf(open, 'report').state, 'unconfirmed');
  assert.equal(summaryOf(open, 'report').integratedVia, undefined);
  const settled = attachTodoIntegrationReadModels([...base, noCode({ id: 'second', status: 'done', body: 'second', sourceTodoId: 'report' })]);
  assert.equal(summaryOf(settled, 'report').state, 'integrated');
  assert.deepEqual(summaryOf(settled, 'report').integratedVia, ['first']);
  const onlyNoCode = attachTodoIntegrationReadModels([
    { id: 'report', status: 'done', body: 'report' },
    noCode({ id: 'second', status: 'done', body: 'second', sourceTodoId: 'report' }),
  ]);
  assert.equal(summaryOf(onlyNoCode, 'report').state, 'unconfirmed', 'at least one follower must be integrated');
});

test('an open source, an awaiting source and a rejected source are never settled by followers', () => {
  const follower = integrated({ id: 'leaf', status: 'done', body: 'leaf', sourceTodoId: 'report' });
  for (const source of [
    { id: 'report', status: 'doing', body: 'report' },
    { id: 'report', status: 'done', body: 'report', integration: { state: 'ready' } },
    { id: 'report', status: 'done', body: 'report', integration: { state: 'rejected', reason: 'no' } },
  ]) {
    const rows = attachTodoIntegrationReadModels([source, follower]);
    assert.notEqual(summaryOf(rows, 'report').state, 'integrated', JSON.stringify(source));
  }
});

test('follower chains and container followers settle the source; its parent aggregate follows', () => {
  const rows = attachTodoIntegrationReadModels([
    { id: 'group', status: 'done', body: 'group' },
    { id: 'report', parentId: 'group', status: 'done', body: 'report' },
    { id: 'middle', status: 'done', body: 'middle', sourceTodoId: 'report' },
    { id: 'tree', status: 'done', body: 'tree', sourceTodoId: 'middle' },
    integrated({ id: 'tree-leaf', parentId: 'tree', status: 'done', body: 'tree-leaf' }),
  ]);
  assert.equal(summaryOf(rows, 'tree').state, 'integrated');
  assert.deepEqual(summaryOf(rows, 'middle').integratedVia, ['tree']);
  assert.deepEqual(summaryOf(rows, 'report').integratedVia, ['middle']);
  assert.equal(summaryOf(rows, 'group').state, 'integrated');
  assert.deepEqual(summaryOf(rows, 'group').aggregate, { confirmed: 1, required: 1, rejected: 0, conflicts: 0, missing: 0 });
});

test('a follower cycle terminates and settles nothing on its own', () => {
  const rows = attachTodoIntegrationReadModels([
    { id: 'a', status: 'done', body: 'a', sourceTodoId: 'b' },
    { id: 'b', status: 'done', body: 'b', sourceTodoId: 'a' },
  ]);
  assert.equal(summaryOf(rows, 'a').state, 'unconfirmed');
  assert.equal(summaryOf(rows, 'b').state, 'unconfirmed');
});

test('containers are not unconfirmed on their own; no-code results are settled (panel and server agree)', () => {
  const rows = attachTodoIntegrationReadModels([
    { id: 'open-tree', status: 'doing', body: 'open-tree' },
    { id: 'open-leaf', parentId: 'open-tree', status: 'done', body: 'open-leaf' },
    { id: 'docs-tree', status: 'done', body: 'docs-tree' },
    noCode({ id: 'docs-leaf', parentId: 'docs-tree', status: 'done', body: 'docs-leaf' }),
    noCode({ id: 'lone', status: 'done', body: 'lone' }),
  ]);
  for (const row of rows) {
    for (const filter of [...PENDING, 'integrated', 'no_code_changes']) {
      assert.equal(matchesTodoIntegrationFilter(row, filter), todoIntegrationMatchesFilter(row.integrationSummary, filter), `${row.id} ${filter}`);
    }
  }
  const pending = rows.filter(isPending).map((row) => row.id);
  assert.deepEqual(pending, ['open-leaf'], 'only the leaf that really waits is listed');
  assert.equal(summaryOf(rows, 'docs-tree').detail, 'no_code_changes');
  assert.equal(todoIntegrationMatchesFilter(summaryOf(rows, 'lone'), 'unconfirmed'), false);
  assert.equal(todoIntegrationMatchesFilter(summaryOf(rows, 'lone'), 'no_code_changes'), true);
});

/** A tree whose root owns a live worktree and still has an open leaf; one leaf is done. */
async function openTreeFixture(t) {
  const repo = createTempRepo();
  const base = tempDir('cretli-followers-worktrees-');
  t.after(() => {
    fs.rmSync(repo.dir, { recursive: true, force: true });
    fs.rmSync(base, { recursive: true, force: true });
  });
  const root = (await addTodo(dataDir, repo.dir, { title: 'Tree', status: 'idea' })).item;
  const done = (await addTodo(dataDir, repo.dir, { title: 'Report', parentId: root.id, status: 'done' })).item;
  await addTodo(dataDir, repo.dir, { title: 'Open', parentId: root.id, status: 'ready' });
  ensureWorktree({ todoId: root.id, workspaceFolder: repo.dir, mode: 'worktree', config: worktreeConfig(base), registryOptions: { dataDir } });
  updateWorktreeState({ todoId: root.id, registryOptions: { dataDir }, executionState: 'active' });
  const read = async (id) => (await listTodos(dataDir, repo.dir)).items.find((row) => row.id === id);
  assert.notEqual((await read(root.id)).status, 'done');
  return { repo, root, done: await read(done.id), read };
}

test('no_code on a done todo under an open worktree-owning ancestor settles the todo itself', async (t) => {
  const { repo, root, done, read } = await openTreeFixture(t);
  const result = await markTodoIntegrationNoCode({
    todoId: done.id, workspaceFolder: repo.dir, dataDir, expectedUpdatedAt: done.updatedAt, reason: 'implemented elsewhere',
  });
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.item.id, done.id);
  assert.equal((await read(done.id)).integration.changeScope, 'none');
  assert.equal((await read(root.id)).integration?.changeScope, undefined, 'the open tree is untouched');
  const page = await getTodoRepository(dataDir).listWindow(repo.dir, { integration: 'unconfirmed' }, { limit: 50 });
  assert.equal(page.entries.some((entry) => entry.raw.id === done.id), false, 'todo_list integration=unconfirmed drops it');
  const settled = await getTodoRepository(dataDir).listWindow(repo.dir, { integration: 'no_code_changes' }, { limit: 50 });
  assert.equal(settled.entries.some((entry) => entry.raw.id === done.id), true);
});

test('an explicit proof for a done todo under an open owner attests the todo; simple keeps the owner guard', async (t) => {
  const { repo, root, done, read } = await openTreeFixture(t);
  const head = git(repo.dir, ['rev-parse', 'HEAD']).trim();
  const simple = await confirmWorkspaceTodoIntegration({
    todoId: done.id, workspaceFolder: repo.dir, dataDir, expectedUpdatedAt: done.updatedAt, proof: { simple: true },
  });
  if (!simple.ok) assert.equal(simple.targetTodoId || root.id, root.id);
  assert.equal((await read(done.id)).integration, undefined, 'simple never writes on the leaf');
  const explicit = await confirmWorkspaceTodoIntegration({
    todoId: done.id, workspaceFolder: repo.dir, dataDir, expectedUpdatedAt: (await read(done.id)).updatedAt,
    proof: { targetBranch: 'main', targetCommit: head, sourceCommit: head, materialRevision: head, changeRef: 'example change', changeAttested: true },
  });
  assert.equal(explicit.ok, true, explicit.reason);
  assert.equal(explicit.item.id, done.id);
  assert.equal((await read(done.id)).integration.state, 'integrated');
  assert.notEqual((await read(root.id)).integration?.state, 'integrated', 'the open tree is not attested');
});

test('todo_integration todo_ids settles each id independently with per-id results', async () => {
  const rows = [
    { id: 'aaaaaaaa-0001', title: 'One', status: 'done', updatedAt: 'r1' },
    { id: 'aaaaaaaa-0002', title: 'Two', status: 'done', updatedAt: 'r2' },
    { id: 'aaaaaaaa-0003', title: 'Three', status: 'doing', updatedAt: 'r3' },
  ];
  let yieldedBetweenWrites = false;
  const calls = [];
  const tool = TODO_MCP_TOOLS.find((row) => row.name === 'todo_integration');
  const client = {
    listTodos: async () => rows,
    recordTodoIntegration: async (input) => {
      if (calls.length === 0) setImmediate(() => { yieldedBetweenWrites = true; });
      else assert.equal(yieldedBetweenWrites, true);
      calls.push(input);
      const row = rows.find((item) => item.id === input.todoId);
      if (row.status !== 'done') return { ok: false, reason: 'not_done' };
      if (input.expectedUpdatedAt !== row.updatedAt) return { ok: false, reason: 'conflict', currentUpdatedAt: row.updatedAt };
      return { ok: true, item: { ...row, updatedAt: `${row.updatedAt}+` } };
    },
  };
  const ctx = { client, session: { workspaceFolder: '/tmp/acme', chatId: 'chat-test' } };
  const result = await tool.handler({
    action: 'no_code', reason: 'shared reason',
    todo_ids: ['aaaaaaaa-0001', 'aaaaaaaa-0002', 'aaaaaaaa-0002', 'aaaaaaaa-0003', 'missing-id'],
    expected_updated_at_by_id: { 'aaaaaaaa-0002': 'stale' },
  }, ctx);
  const out = result.structuredContent;
  assert.equal(out.ok_count, 1);
  assert.equal(out.failed_count, 3);
  assert.deepEqual(out.results.map((row) => [row.todo_id, row.ok, row.reason || '']), [
    ['aaaaaaaa-0001', true, ''],
    ['aaaaaaaa-0002', false, 'conflict'],
    ['aaaaaaaa-0003', false, 'not_done'],
    ['missing-id', false, 'not_found'],
  ]);
  assert.equal(out.results[1].current_updated_at, 'r2');
  assert.deepEqual(calls.map((row) => [row.todoId, row.expectedUpdatedAt, row.reason, row.action]), [
    ['aaaaaaaa-0001', 'r1', 'shared reason', 'no_code'],
    ['aaaaaaaa-0002', 'stale', 'shared reason', 'no_code'],
    ['aaaaaaaa-0003', 'r3', 'shared reason', 'no_code'],
  ]);
  await assert.rejects(tool.handler({ action: 'reject', todo_ids: ['aaaaaaaa-0001'], reason: 'x' }, ctx), /no_code or confirm/);
  await assert.rejects(tool.handler({ action: 'no_code', todo_ids: Array.from({ length: 51 }, (_, i) => `id-${i}`), reason: 'x' }, ctx), /1 to 50/);
  await assert.rejects(tool.handler({ action: 'no_code', todo_ids: ['aaaaaaaa-0001'] }, ctx), /reason/);
  await assert.rejects(tool.handler({ action: 'confirm', todo_id: 'aaaaaaaa-0001', todo_ids: ['aaaaaaaa-0002'] }, ctx), /not both/);
});

test('operator_todo_integrated bulk no_code journals each id and reports refusals per id', async (t) => {
  const repo = createTempRepo();
  t.after(() => fs.rmSync(repo.dir, { recursive: true, force: true }));
  const client = { id: 'operator-followers', name: 'Test operator', mode: 'operator', workspaceFolder: repo.dir };
  const handoff = await callExternalOperatorTool(client, 'operator_handoff', {});
  assert.equal(handoff.isError, false, handoff.content[0].text);
  const first = (await addTodo(dataDir, repo.dir, { title: 'First', status: 'done' })).item;
  const second = (await addTodo(dataDir, repo.dir, { title: 'Second', status: 'done' })).item;
  const open = (await addTodo(dataDir, repo.dir, { title: 'Open', status: 'doing' })).item;
  const response = await callExternalOperatorTool(client, 'operator_todo_integrated', {
    action: 'no_code', reason: 'configuration only', todo_ids: [first.id, second.id.slice(0, 8), open.id],
  });
  assert.equal(response.isError, false, response.content[0].text);
  const out = JSON.parse(response.content[0].text);
  assert.equal(out.ok_count, 2);
  assert.deepEqual(out.results.map((row) => row.ok), [true, true, false]);
  assert.match(out.results[2].message, /not_done/);
  const items = (await listTodos(dataDir, repo.dir)).items;
  assert.equal(items.find((row) => row.id === second.id).integration.noCodeReason, 'configuration only');
  assert.equal(items.find((row) => row.id === open.id).integration, undefined);
  await updateTodo(dataDir, repo.dir, open.id, { status: 'done' });
  const missingReason = await callExternalOperatorTool(client, 'operator_todo_integrated', { action: 'no_code', todo_ids: [open.id] });
  assert.equal(missingReason.isError, true);
});

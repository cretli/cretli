import { ISOLATED_DATA_DIR } from './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, after } from 'node:test';
import { commitFile, createTempRepo, git, tempDir } from './helpers/temp-git-repo.js';

const dataDir = ISOLATED_DATA_DIR;
const { addTodo, getTodo } = await import('../lib/persist/todos-store.js');
const { attachTodoIntegrationReadModels } = await import('../lib/todo-integration-read.js');
const { confirmWorkspaceTodoIntegration } = await import('../lib/workspace-watcher-integration.js');
const { listWorkspaceRepoFolders, resolveWorkspaceRepoFolder } = await import('../lib/todo-integration-repo.js');
const { TODO_MCP_TOOLS } = await import('../lib/mcp/builtin/todo-tools.js');
const { callExternalOperatorTool } = await import('../lib/mcp/mcp-external-operator-tools.js');
const { setBuiltinMcpRuntimeDeps } = await import('../lib/mcp/builtin/runtime-deps.js');
setBuiltinMcpRuntimeDeps({ dataDir });

/** Workspace "acme" with two independent repositories: shop (storage) and engine. */
function makeWorkspace() {
  const shop = createTempRepo();
  const engine = createTempRepo({ file: 'engine.txt', content: 'engine\n' });
  const outside = createTempRepo({ file: 'other.txt' });
  const wsDir = tempDir('cretli-multi-repo-ws-');
  const workspaceFile = path.join(wsDir, 'acme.code-workspace');
  fs.writeFileSync(workspaceFile, JSON.stringify({
    folders: [{ name: 'shop', path: shop.dir }, { name: 'engine', path: engine.dir }],
  }));
  const cleanup = () => [shop.dir, engine.dir, outside.dir, wsDir].forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
  return { shop: shop.dir, engine: engine.dir, outside: outside.dir, workspaceFile, cleanup };
}

const ws = makeWorkspace();
after(() => {
  ws.cleanup();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const head = (/** @type {string} */ dir) => git(dir, ['rev-parse', 'HEAD']).trim();
const readItem = async (/** @type {string} */ id) => getTodo(dataDir, ws.shop, id);
// Single root todos: the read model of the row alone equals the workspace one.
const readSummary = async (/** @type {string} */ id) => attachTodoIntegrationReadModels([await readItem(id)])[0].integrationSummary;
const base = (/** @type {any} */ todo) => ({
  workspaceFolder: ws.shop, workspaceFile: ws.workspaceFile, dataDir, todoId: todo.id, expectedUpdatedAt: todo.updatedAt,
});

test('repo_folder resolves only to folders of the workspace', () => {
  const { folders } = listWorkspaceRepoFolders({ workspaceFolder: ws.shop, workspaceFile: ws.workspaceFile });
  assert.deepEqual(folders.map((row) => row.name).sort(), ['engine', 'shop']);
  const byName = resolveWorkspaceRepoFolder('engine', folders);
  assert.equal(byName.ok, true);
  assert.equal(fs.realpathSync(byName.folder.path), fs.realpathSync(ws.engine));
  assert.equal(resolveWorkspaceRepoFolder(ws.engine, folders).ok, true);
  assert.equal(resolveWorkspaceRepoFolder(path.basename(ws.engine), folders).ok, true, 'basename alias');
  const outside = resolveWorkspaceRepoFolder(ws.outside, folders);
  assert.equal(outside.ok, false);
  assert.equal(outside.reason, 'repo_folder_not_in_workspace');
  const sub = resolveWorkspaceRepoFolder(path.join(ws.engine, 'sub'), folders);
  assert.equal(sub.reason, 'repo_folder_not_in_workspace', 'a subdirectory is not a workspace folder');
  assert.equal(resolveWorkspaceRepoFolder('../engine', folders).reason, 'repo_folder_invalid');
  const twin = [...folders, { path: ws.outside, name: 'engine' }];
  assert.equal(resolveWorkspaceRepoFolder('engine', twin).reason, 'repo_folder_ambiguous');
  // Without a workspace file only the storage folder is a member.
  const single = listWorkspaceRepoFolders({ workspaceFolder: ws.shop });
  assert.equal(single.folders.length, 1);
});

test('simple proof with repo_folder reads HEAD of the selected repository', async () => {
  const engineHead = commitFile(ws.engine, 'feature.txt');
  const todo = (await addTodo(dataDir, ws.shop, { title: 'Engine change', status: 'done' })).item;
  const result = await confirmWorkspaceTodoIntegration({ ...base(todo), proof: { simple: true, repoFolder: 'engine' } });
  assert.equal(result.ok, true, `${result.reason} ${result.detail || ''}`);
  const evidence = (await readItem(todo.id)).integration.evidence;
  assert.equal(evidence.targetCommit, engineHead);
  assert.notEqual(evidence.targetCommit, head(ws.shop), 'never the HEAD of the storage repo');
  assert.equal(evidence.repositories.length, 1);
  assert.equal(evidence.repositories[0].folder, 'engine');
  assert.equal(evidence.repositories[0].targetBranch, 'main');
  assert.match(evidence.repositories[0].id, /^[a-f0-9]{16}$/);
  assert.ok(!path.isAbsolute(evidence.repositories[0].path), 'no absolute path stored');
  const summary = await readSummary(todo.id);
  assert.equal(summary.state, 'integrated');
  assert.equal(summary.repoFolder, 'engine');
  assert.equal(summary.targetCommit, engineHead);
});

test('explicit commit proof is verified in the selected repository only', async () => {
  const engineCommit = commitFile(ws.engine, 'explicit.txt');
  const todo = (await addTodo(dataDir, ws.shop, { title: 'Explicit', status: 'done' })).item;
  const inShop = await confirmWorkspaceTodoIntegration({ ...base(todo), proof: { commit: engineCommit } });
  assert.equal(inShop.ok, false, 'the engine commit does not exist in the storage repo');
  const inEngine = await confirmWorkspaceTodoIntegration({ ...base(todo), proof: { commit: engineCommit.slice(0, 12), repoFolder: ws.engine } });
  assert.equal(inEngine.ok, true, `${inEngine.reason} ${inEngine.detail || ''}`);
  assert.equal((await readItem(todo.id)).integration.evidence.repositories[0].targetCommit, engineCommit);

  const full = (await addTodo(dataDir, ws.shop, { title: 'Full proof', status: 'done' })).item;
  const explicit = await confirmWorkspaceTodoIntegration({ ...base(full), proof: {
    repoFolder: 'engine', targetBranch: 'main', targetCommit: engineCommit, sourceCommit: engineCommit,
    materialRevision: engineCommit, changeRef: 'acme change', changeAttested: true,
  } });
  assert.equal(explicit.ok, true, `${explicit.reason} ${explicit.detail || ''}`);
});

test('a repository outside the workspace is refused and nothing is written', async () => {
  const todo = (await addTodo(dataDir, ws.shop, { title: 'Outside', status: 'done' })).item;
  const result = await confirmWorkspaceTodoIntegration({ ...base(todo), proof: { simple: true, repoFolder: ws.outside } });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'repo_folder_not_in_workspace');
  assert.match(result.detail, /repo "/);
  assert.equal((await readItem(todo.id)).integration, undefined);
});

test('proofs[] verifies every repository; one failure writes nothing and names the repo', async () => {
  const shopHead = commitFile(ws.shop, 'shop-side.txt');
  const engineHead = commitFile(ws.engine, 'engine-side.txt');
  const todo = (await addTodo(dataDir, ws.shop, { title: 'Both repos', status: 'done' })).item;
  const bad = await confirmWorkspaceTodoIntegration({ ...base(todo), proofs: [
    { repoFolder: 'shop', commit: shopHead },
    { repoFolder: 'engine', commit: shopHead },
  ] });
  assert.equal(bad.ok, false);
  assert.equal(bad.repoFolder, 'engine');
  assert.match(bad.detail, /repo "engine" \(proofs\[1\]\)/);
  assert.equal((await readItem(todo.id)).integration, undefined, 'no partial write');

  const duplicate = await confirmWorkspaceTodoIntegration({ ...base(todo), proofs: [
    { repoFolder: 'engine', commit: engineHead },
    { repoFolder: ws.engine, commit: engineHead },
  ] });
  assert.equal(duplicate.reason, 'repo_proof_duplicate');
  const both = await confirmWorkspaceTodoIntegration({ ...base(todo), proofs: [
    { repoFolder: 'shop', commit: shopHead },
    { repoFolder: 'engine', simple: true },
  ] });
  assert.equal(both.ok, true, `${both.reason} ${both.detail || ''}`);
  const summary = await readSummary(todo.id);
  assert.equal(summary.state, 'integrated');
  assert.deepEqual(summary.repositories.map((row) => [row.folder, row.targetCommit]), [['shop', shopHead], ['engine', engineHead]]);
  assert.equal(summary.targetBranch, '', 'several repositories have no single branch');
  assert.equal(summary.repoFolder, 'shop, engine');
  const tooMany = await confirmWorkspaceTodoIntegration({ ...base(todo), proofs: Array.from({ length: 9 }, () => ({ repoFolder: 'shop', simple: true })) });
  assert.equal(tooMany.reason, 'proofs_invalid');
});

test('legacy confirmation without repo_folder keeps the storage repository and no repositories field', async () => {
  const todo = (await addTodo(dataDir, ws.shop, { title: 'Legacy', status: 'done' })).item;
  const result = await confirmWorkspaceTodoIntegration({ ...base(todo), proof: { simple: true } });
  assert.equal(result.ok, true, result.reason);
  const evidence = (await readItem(todo.id)).integration.evidence;
  assert.equal(evidence.targetCommit, head(ws.shop));
  assert.equal(evidence.repositories, undefined);
  assert.equal((await readSummary(todo.id)).repositories, undefined);
});

test('parent aggregate never merges main of two independent repositories', async () => {
  const { fingerprintTodoMaterial } = await import('../lib/todo-integration-proof.js');
  const proof = (/** @type {string} */ repo, /** @type {string} */ commit) => ({
    targetBranch: 'main', targetCommit: commit, sourceCommit: commit, materialRevision: 'rev', source: 'human_project',
    confirmedAt: '2026-01-01T00:00:00.000Z', changeRef: 'x', changeAttested: true, branchVerified: true,
    repositories: [{ folder: repo, path: repo, name: repo, id: repo.repeat(16).slice(0, 16), targetBranch: 'main', targetCommit: commit, branchVerified: true }],
  });
  const leaf = (/** @type {string} */ id, /** @type {any} */ evidence) => {
    const row = { id, parentId: 'root', status: 'done', title: id, body: '', integration: { state: 'integrated', evidence } };
    row.integration.evidence.todoMaterialFingerprint = fingerprintTodoMaterial(row);
    return row;
  };
  const root = { id: 'root', title: 'root', body: '', status: 'done' };
  const rootSummary = (/** @type {any[]} */ leaves) => attachTodoIntegrationReadModels([root, ...leaves]).find((row) => row.id === 'root').integrationSummary;
  const a = leaf('a', proof('a', 'a'.repeat(40)));
  assert.equal(rootSummary([a, leaf('b', proof('b', 'b'.repeat(40)))]).state, 'partial');
  const same = rootSummary([a, leaf('d', proof('a', 'd'.repeat(40)))]);
  assert.equal(same.state, 'integrated');
  assert.equal(same.repoFolder, 'a');
  const { repositories: _drop, ...legacyEvidence } = proof('c', 'c'.repeat(40));
  assert.equal(rootSummary([a, leaf('c', legacyEvidence)]).state, 'partial', 'a legacy proof never matches a repository-scoped one');
  // A malformed repository list makes the evidence stale instead of trusted.
  const broken = leaf('e', { ...proof('e', 'e'.repeat(40)), repositories: [{ folder: 'e' }] });
  assert.equal(attachTodoIntegrationReadModels([broken])[0].integrationSummary.detail, 'stale_evidence');
});

test('todo_integration passes repo_folder, proofs and the workspace scope to the client (single and bulk)', async () => {
  const rows = [
    { id: 'bbbbbbbb-0001', title: 'One', status: 'done', updatedAt: 'r1' },
    { id: 'bbbbbbbb-0002', title: 'Two', status: 'done', updatedAt: 'r2' },
  ];
  /** @type {any[]} */
  const calls = [];
  const tool = TODO_MCP_TOOLS.find((row) => row.name === 'todo_integration');
  const client = {
    listTodos: async () => rows,
    recordTodoIntegration: async (/** @type {any} */ input) => {
      calls.push(input);
      if (input.proof?.repoFolder === 'missing') return { ok: false, reason: 'repo_folder_not_in_workspace', detail: 'repo "missing" is not a folder of this workspace' };
      const row = rows.find((item) => item.id === input.todoId);
      return { ok: true, item: { ...row, integration: { state: 'integrated' } } };
    },
  };
  const ctx = { client, session: { workspaceFolder: '/tmp/acme', workspaceFile: '/tmp/acme.code-workspace', chatId: 'chat-test' } };
  await tool.handler({ action: 'confirm', todo_id: 'bbbbbbbb-0001', expected_updated_at: 'r1', repo_folder: 'engine', proof: { simple: true } }, ctx);
  assert.equal(calls[0].proof.repoFolder, 'engine');
  assert.equal(calls[0].proof.simple, true);
  assert.equal(calls[0].workspaceFile, '/tmp/acme.code-workspace');
  await tool.handler({ action: 'confirm', todo_ids: ['bbbbbbbb-0001', 'bbbbbbbb-0002'], proofs: [{ repo_folder: 'shop', commit: 'abcd1234' }, { repo_folder: 'engine', simple: true }] }, ctx);
  assert.equal(calls.length, 3);
  for (const call of calls.slice(1)) {
    assert.deepEqual(call.proofs.map((/** @type {any} */ row) => row.repoFolder), ['shop', 'engine']);
    assert.equal(call.proofs[0].commit, 'abcd1234');
  }
  await assert.rejects(
    tool.handler({ action: 'confirm', todo_id: 'bbbbbbbb-0001', expected_updated_at: 'r1', proof: { repo_folder: 'missing', simple: true } }, ctx),
    /repo_folder_not_in_workspace: repo "missing"/,
  );
  await assert.rejects(tool.handler({ action: 'confirm', todo_id: 'bbbbbbbb-0001', expected_updated_at: 'r1', proof: { simple: true }, proofs: [{ repo_folder: 'a', simple: true }] }, ctx), /not both/);
  await assert.rejects(tool.handler({ action: 'confirm', todo_id: 'bbbbbbbb-0001', expected_updated_at: 'r1', proofs: [{ simple: true }] }, ctx), /proofs\[0\] needs repo_folder/);
  await assert.rejects(tool.handler({ action: 'no_code', todo_id: 'bbbbbbbb-0001', expected_updated_at: 'r1', reason: 'x', proofs: [{ repo_folder: 'a' }] }, ctx), /only with action confirm/);
});

test('operator_todo_integrated verifies the commit in repo_folder and refuses mixed arguments', async () => {
  const client = { id: 'operator-multi-repo', name: 'Test operator', mode: 'operator', workspaceFolder: ws.shop };
  const handoff = await callExternalOperatorTool(client, 'operator_handoff', {});
  assert.equal(handoff.isError, false, handoff.content[0].text);
  const shopCommit = commitFile(ws.shop, 'operator.txt');
  const todo = (await addTodo(dataDir, ws.shop, { title: 'Operator', status: 'done' })).item;
  // The storage folder itself is always a member, so it can be named explicitly.
  const ok = await callExternalOperatorTool(client, 'operator_todo_integrated', { todo_id: todo.id, commit: shopCommit, repo_folder: ws.shop });
  assert.equal(ok.isError, false, ok.content[0].text);
  assert.equal(JSON.parse(ok.content[0].text).evidence.repositories[0].targetCommit, shopCommit);
  const other = (await addTodo(dataDir, ws.shop, { title: 'Operator outside', status: 'done' })).item;
  const refused = await callExternalOperatorTool(client, 'operator_todo_integrated', { todo_id: other.id, commit: shopCommit, repo_folder: ws.outside });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /repo_folder_not_in_workspace/);
  const mixed = await callExternalOperatorTool(client, 'operator_todo_integrated', { todo_id: other.id, commit: shopCommit, proofs: [{ repo_folder: 'shop', commit: shopCommit }] });
  assert.equal(mixed.isError, true);
  assert.match(mixed.content[0].text, /not both/);
});

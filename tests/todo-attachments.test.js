/**
 * Todo image attachments: file store + persistence (stage 1), REST routes (stage 2),
 * MCP todo_show/todo_create/todo_update fields (stage 3) and the executor prompt block (stage 4).
 */
import { ISOLATED_DATA_DIR as dataDir } from './helpers/isolated-data-dir.js';
import './fixtures/fake-transport.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import sharp from 'sharp';
import { useChatsBackendFromEnv } from './helpers/chats-backends.js';

await useChatsBackendFromEnv();
const { addChatAsync } = await import('../lib/persist/chats-persist.js');
const { addTodo, loadTodosData } = await import('../lib/persist/todos-legacy-adapter.js');
const { deleteTodo, getTodo } = await import('../lib/persist/todos-store.js');
const attachments = await import('../lib/todo-attachments.js');
const { addTodoAttachments, removeTodoAttachments, readAttachmentSourcePath } = await import('../lib/todo-attachments-service.js');
const { registerTodoAttachmentRoutes } = await import('../lib/routes/todo-attachments-routes.js');
const { setBuiltinMcpRuntimeDeps } = await import('../lib/mcp/builtin/runtime-deps.js');
const { createInProcessMcpClient } = await import('../lib/mcp/mcp-inprocess-client.js');
const { createCretliMcpToolHandlers } = await import('../lib/mcp/mcp-builtin-tools.js');
const { TODO_MCP_TOOLS } = await import('../lib/mcp/builtin/todo-tools.js');
const { buildDelegationExecutorPrompt, buildTodoAttachmentsPromptBlock } = await import('../lib/delegation-prompt.js');

setBuiltinMcpRuntimeDeps({ dataDir });

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-todo-att-'));
const ws = path.join(root, 'ws');
fs.mkdirSync(ws, { recursive: true });

/** @param {number} w @param {number} h @param {'png'|'jpeg'|'webp'} format */
async function makeImage(w, h, format = 'png') {
  return sharp({ create: { width: w, height: h, channels: 3, background: { r: 200, g: 30, b: 30 } } }).toFormat(format).toBuffer();
}

function newTodo(title = 'Attach') {
  return addTodo(dataDir, ws, { title }).item;
}

test('sniffImageMime accepts png/jpeg/webp only and ignores the declared type', async () => {
  assert.equal(attachments.sniffImageMime(await makeImage(4, 4, 'png')), 'image/png');
  assert.equal(attachments.sniffImageMime(await makeImage(4, 4, 'jpeg')), 'image/jpeg');
  assert.equal(attachments.sniffImageMime(await makeImage(4, 4, 'webp')), 'image/webp');
  assert.equal(attachments.sniffImageMime(Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00')), null);
  assert.equal(attachments.sniffImageMime(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), null);
});

test('paths are UUID-only and guarded against traversal', () => {
  assert.throws(() => attachments.todoAttachmentsDir(dataDir, '../etc'), /Invalid todo id/);
  assert.throws(() => attachments.todoAttachmentsDir(dataDir, 'a/b'), /Invalid todo id/);
  assert.throws(() => attachments.todoAttachmentFilePath(dataDir, 'todo1', { id: '../../passwd', mime: 'image/png' }), /Invalid attachment id/);
  assert.throws(() => attachments.todoAttachmentFilePath(dataDir, 'todo1', { id: '11111111-1111-4111-8111-111111111111', mime: 'image/svg+xml' }), /Unsupported/);
  const file = attachments.todoAttachmentFilePath(dataDir, 'todo1', { id: '11111111-1111-4111-8111-111111111111', mime: 'image/png' });
  assert.equal(file, path.join(path.resolve(dataDir), 'todo-attachments', 'todo1', '11111111-1111-4111-8111-111111111111.png'));
  assert.equal(attachments.sanitizeAttachmentFilename('../../evil"<x>.png', 'png'), 'evilx.png');
  // Persisted rows with a forged id or mime are dropped by the normalizer.
  assert.deepEqual(attachments.normalizeTodoAttachments([{ id: '../x', mime: 'image/png' }, { id: '11111111-1111-4111-8111-111111111111', mime: 'text/html' }]), []);
});

test('add keeps the original format, persists metadata and writes the file', async () => {
  const todo = newTodo();
  const png = await makeImage(40, 30, 'png');
  const result = await addTodoAttachments({ dataDir, cwd: ws, todoId: todo.id, inputs: [{ buffer: png, filename: 'shot.png' }], createdBy: 'ui' });
  assert.equal(result.added.length, 1);
  const meta = result.added[0];
  assert.equal(meta.mime, 'image/png');
  assert.equal(meta.width, 40);
  assert.equal(meta.height, 30);
  assert.equal(meta.filename, 'shot.png');
  assert.equal(meta.createdBy, 'ui');
  const filePath = attachments.todoAttachmentFilePath(dataDir, todo.id, meta);
  assert.deepEqual(fs.readFileSync(filePath), png, 'small images are stored byte-exact');
  const saved = loadTodosData(dataDir, ws).items.find((row) => row.id === todo.id);
  assert.equal(saved.attachments.length, 1);
  assert.equal(saved.attachments[0].id, meta.id);
  assert.ok(saved.changelog.some((entry) => /attachments: added shot\.png/.test(entry.text)));
  assert.notEqual(saved.updatedAt, todo.updatedAt, 'updatedAt is bumped');
});

test('oversized images are scaled down without changing the format', async () => {
  const todo = newTodo();
  const big = await makeImage(attachments.TODO_ATTACHMENT_MAX_DIMENSION_PX + 400, 100, 'webp');
  const { added } = await addTodoAttachments({ dataDir, cwd: ws, todoId: todo.id, inputs: [{ buffer: big }] });
  assert.equal(added[0].mime, 'image/webp');
  assert.equal(added[0].width, attachments.TODO_ATTACHMENT_MAX_DIMENSION_PX);
  assert.equal(added[0].filename, 'image.webp');
});

test('invalid format, oversized input and the per-todo limit are refused without leftovers', async () => {
  const todo = newTodo();
  await assert.rejects(
    addTodoAttachments({ dataDir, cwd: ws, todoId: todo.id, inputs: [{ buffer: Buffer.from('GIF89a-not-supported-at-all') }] }),
    (err) => err.code === 'VALIDATION' && err.status === 415,
  );
  await assert.rejects(
    addTodoAttachments({ dataDir, cwd: ws, todoId: todo.id, inputs: [{ buffer: Buffer.alloc(attachments.TODO_ATTACHMENT_MAX_BYTES + 1) }] }),
    (err) => err.status === 413,
  );
  const png = await makeImage(8, 8, 'png');
  const inputs = Array.from({ length: attachments.TODO_ATTACHMENTS_MAX_PER_TODO }, () => ({ buffer: png }));
  await addTodoAttachments({ dataDir, cwd: ws, todoId: todo.id, inputs });
  await assert.rejects(
    addTodoAttachments({ dataDir, cwd: ws, todoId: todo.id, inputs: [{ buffer: png }] }),
    (err) => err.code === 'VALIDATION' && err.status === 422,
  );
  const dir = attachments.todoAttachmentsDir(dataDir, todo.id);
  assert.equal(fs.readdirSync(dir).length, attachments.TODO_ATTACHMENTS_MAX_PER_TODO, 'refused adds leave no files behind');
});

test('a stale expectedUpdatedAt is a CONFLICT and removes the written files', async () => {
  const todo = newTodo();
  await assert.rejects(
    addTodoAttachments({ dataDir, cwd: ws, todoId: todo.id, inputs: [{ buffer: await makeImage(4, 4) }], expectedUpdatedAt: '1999-01-01T00:00:00.000Z' }),
    (err) => err.code === 'CONFLICT',
  );
  assert.equal(fs.existsSync(attachments.todoAttachmentsDir(dataDir, todo.id)), false);
});

test('remove drops metadata and the file; unknown ids are NOT_FOUND', async () => {
  const todo = newTodo();
  const { added } = await addTodoAttachments({ dataDir, cwd: ws, todoId: todo.id, inputs: [{ buffer: await makeImage(4, 4) }, { buffer: await makeImage(5, 5) }] });
  const filePath = attachments.todoAttachmentFilePath(dataDir, todo.id, added[0]);
  const result = await removeTodoAttachments({ dataDir, cwd: ws, todoId: todo.id, ids: [added[0].id] });
  assert.deepEqual(result.removed.map((m) => m.id), [added[0].id]);
  assert.equal(fs.existsSync(filePath), false);
  assert.deepEqual((await getTodo(dataDir, ws, todo.id)).attachments.map((m) => m.id), [added[1].id]);
  await assert.rejects(removeTodoAttachments({ dataDir, cwd: ws, todoId: todo.id, ids: [added[0].id] }), (err) => err.code === 'NOT_FOUND');
});

test('deleting a todo removes the attachment directories of its whole subtree', async () => {
  const parent = newTodo('Parent');
  const child = addTodo(dataDir, ws, { title: 'Child', parentId: parent.id }).item;
  await addTodoAttachments({ dataDir, cwd: ws, todoId: parent.id, inputs: [{ buffer: await makeImage(4, 4) }] });
  await addTodoAttachments({ dataDir, cwd: ws, todoId: child.id, inputs: [{ buffer: await makeImage(4, 4) }] });
  assert.ok(fs.existsSync(attachments.todoAttachmentsDir(dataDir, child.id)));
  await deleteTodo(dataDir, ws, parent.id);
  assert.equal(fs.existsSync(attachments.todoAttachmentsDir(dataDir, parent.id)), false);
  assert.equal(fs.existsSync(attachments.todoAttachmentsDir(dataDir, child.id)), false);
});

test('source paths are accepted only inside the allowed roots (realpath)', async () => {
  const inside = path.join(ws, 'ref.png');
  fs.writeFileSync(inside, await makeImage(4, 4));
  assert.equal(readAttachmentSourcePath(inside, { allowedRoots: [ws] }).filename, 'ref.png');
  assert.throws(() => readAttachmentSourcePath('/etc/passwd', { allowedRoots: [ws] }), (err) => err.status === 403);
  assert.throws(() => readAttachmentSourcePath(path.join(ws, '..', 'outside.png'), { allowedRoots: [ws] }), (err) => err.code === 'NOT_FOUND' || err.status === 403);
  assert.throws(() => readAttachmentSourcePath('relative.png', { allowedRoots: [ws] }), /absolute/);
  const link = path.join(ws, 'escape.png');
  fs.symlinkSync('/etc/hostname', link);
  assert.throws(() => readAttachmentSourcePath(link, { allowedRoots: [ws] }), (err) => err.status === 403, 'a symlink out of the workspace is refused');
});

test('REST: upload raw + base64, serve with safe headers, delete', async () => {
  const todo = newTodo('REST');
  const app = express();
  app.use((req, res, next) => (req.method === 'GET' ? next() : express.json({ limit: '8mb' })(req, res, next)));
  registerTodoAttachmentRoutes(app, { dataDir, todosCwd: () => ws });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api/todos/${todo.id}/attachments`;
  try {
    const png = await makeImage(12, 10, 'png');
    const raw = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'image/png', 'X-Filename': encodeURIComponent('zrzut ekranu.png') }, body: png });
    const rawBody = await raw.json();
    assert.equal(raw.status, 200, JSON.stringify(rawBody));
    assert.equal(rawBody.added[0].filename, 'zrzut ekranu.png');
    assert.ok(path.isAbsolute(rawBody.added[0].path));

    const jpeg = await makeImage(6, 6, 'jpeg');
    const json = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ base64: `data:image/jpeg;base64,${jpeg.toString('base64')}`, filename: 'b.jpg' }) });
    const jsonBody = await json.json();
    assert.equal(json.status, 200, JSON.stringify(jsonBody));
    assert.equal(jsonBody.attachments.length, 2);

    const bad = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ base64: Buffer.from('<svg/> not an image').toString('base64') }) });
    assert.equal(bad.status, 415);

    const attId = rawBody.added[0].id;
    const got = await fetch(`${base}/${attId}`);
    assert.equal(got.status, 200);
    assert.equal(got.headers.get('content-type'), 'image/png');
    assert.equal(got.headers.get('x-content-type-options'), 'nosniff');
    assert.match(String(got.headers.get('cache-control')), /private/);
    assert.deepEqual(Buffer.from(await got.arrayBuffer()), png);

    assert.equal((await fetch(`${base}/not-a-uuid`)).status, 400);
    assert.equal((await fetch(`${base}/11111111-1111-4111-8111-111111111111`)).status, 404);

    const del = await fetch(`${base}/${attId}`, { method: 'DELETE' });
    const delBody = await del.json();
    assert.equal(del.status, 200);
    assert.deepEqual(delBody.removed, [attId]);
    assert.equal(delBody.attachments.length, 1);
    assert.equal((await fetch(`${base}/${attId}`)).status, 404);

    // A todo of another workspace is not visible through this workspace's routes.
    const otherWs = path.join(root, 'other');
    fs.mkdirSync(otherWs, { recursive: true });
    const foreign = addTodo(dataDir, otherWs, { title: 'Foreign' }).item;
    const foreignRes = await fetch(`http://127.0.0.1:${server.address().port}/api/todos/${foreign.id}/attachments`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png });
    assert.equal(foreignRes.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('MCP: todo_create/todo_update attach and remove, todo_show lists metadata with paths', async () => {
  const chat = await addChatAsync('sess-att', 'Attachments chat', null, ws, 'model', { agentTransport: 'testfake', sdkMode: 'agent' });
  const client = createInProcessMcpClient({ harness: 'testfake', chatId: chat.id, workspaceFolder: ws });
  const tools = createCretliMcpToolHandlers(client, { chatId: chat.id, workspaceFolder: ws, harness: 'testfake', mode: 'agent', builtinClient: client });
  const refPath = path.join(ws, 'mcp-ref.png');
  fs.writeFileSync(refPath, await makeImage(9, 7));

  const created = await tools.todo_create({ title: 'MCP attach', idempotency_key: 'mcp-attach-2026-11-28', attachments_add: [{ path: refPath }] });
  assert.equal(created.isError, false, JSON.stringify(created.structuredContent));
  assert.equal(created.structuredContent.attachments_added, 1);
  const todoId = created.structuredContent.item.id;

  const shown = await tools.todo_show({ todo_id: todoId });
  const listed = shown.structuredContent.item.attachments;
  assert.equal(listed.length, 1);
  assert.equal(listed[0].filename, 'mcp-ref.png');
  assert.ok(path.isAbsolute(listed[0].path) && fs.existsSync(listed[0].path));
  assert.match(listed[0].url, new RegExp(`/api/todos/${todoId}/attachments/${listed[0].id}$`));
  assert.equal(listed[0].base64, undefined, 'never bytes');
  assert.match(shown.content[0].text, /attachments: 1/);

  const compact = await tools.todo_show({ todo_id: todoId, compact: true });
  assert.equal(compact.structuredContent.item.attachments_count, 1);

  const refused = await tools.todo_update({ todo_id: todoId, expected_updated_at: shown.structuredContent.revision, patch: { attachments_add: [{ path: '/etc/hostname' }] } });
  assert.equal(refused.isError, true);

  const b64 = (await makeImage(3, 3, 'webp')).toString('base64');
  const updated = await tools.todo_update({
    todo_id: todoId,
    expected_updated_at: shown.structuredContent.revision,
    patch: { title: 'MCP attach (renamed)', attachments_add: [{ base64: b64, filename: 'w.webp' }], attachments_remove: [listed[0].id] },
  });
  assert.equal(updated.isError, false, JSON.stringify(updated.structuredContent));
  assert.equal(updated.structuredContent.attachments_added.length, 1);
  assert.deepEqual(updated.structuredContent.attachments_removed, [listed[0].id]);
  const after = await getTodo(dataDir, ws, todoId);
  assert.equal(after.title, 'MCP attach (renamed)');
  assert.deepEqual(after.attachments.map((m) => m.filename), ['w.webp']);

  const onlyAttachments = await tools.todo_update({ todo_id: todoId, expected_updated_at: after.updatedAt, patch: { attachments_remove: [after.attachments[0].id] } });
  assert.equal(onlyAttachments.isError, false, JSON.stringify(onlyAttachments.structuredContent));
  assert.equal((await getTodo(dataDir, ws, todoId)).attachments, undefined);

  const badShape = await tools.todo_update({ todo_id: todoId, expected_updated_at: after.updatedAt, patch: { attachments_add: [{ path: refPath, base64: b64 }] } });
  assert.equal(badShape.isError, true);
});

test('MCP schemas expose attachments_add / attachments_remove', () => {
  const create = TODO_MCP_TOOLS.find((tool) => tool.name === 'todo_create');
  const update = TODO_MCP_TOOLS.find((tool) => tool.name === 'todo_update');
  assert.equal(create.inputSchema.properties.attachments_add.type, 'array');
  assert.equal(update.inputSchema.properties.patch.properties.attachments_add.type, 'array');
  assert.equal(update.inputSchema.properties.patch.properties.attachments_remove.type, 'array');
});

test('prompt block appears only when the todo has attachments', () => {
  assert.equal(buildTodoAttachmentsPromptBlock([]), '');
  assert.equal(buildTodoAttachmentsPromptBlock(undefined), '');
  const block = buildTodoAttachmentsPromptBlock([{ path: '/data/todo-attachments/t/1.png', filename: 'a.png', width: 10, height: 5 }]);
  assert.match(block, /\[ATTACHMENTS \(REFERENCE IMAGES\)\]/);
  assert.match(block, /- \/data\/todo-attachments\/t\/1\.png — a\.png \(10x5\)/);
  assert.match(block, /Read\/view tool/);
  const base = { sourceKind: 'text', taskText: 'Do it', executionMode: 'agent', assignment: 'implement' };
  const without = buildDelegationExecutorPrompt({ ...base, leafMaterialText: '' });
  const withBlock = buildDelegationExecutorPrompt({ ...base, leafMaterialText: block });
  assert.ok(without.ok && withBlock.ok);
  assert.doesNotMatch(without.prompt, /ATTACHMENTS \(REFERENCE IMAGES\)/);
  assert.match(withBlock.prompt, /ATTACHMENTS \(REFERENCE IMAGES\)/);
  assert.equal(without.stablePrefix, withBlock.stablePrefix, 'the cached prefix is unchanged');
});

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

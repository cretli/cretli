import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BUILTIN_TOOLS, listCretliMcpToolDefs } from '../lib/mcp/builtin/catalog.js';
import { MCP_ALWAYS_LOADED_TOOLS } from '../lib/mcp/mcp-deferred-tools.js';
import { MCP_PLAN_MODE_OPEN_TOOLS } from '../lib/mcp/mcp-tool-names.js';

/**
 * "Approve plan" stays human: the builtin tools exposed to Cretli agent chats (the
 * `cretli_bridge` / builtincretl catalog) contain no tool that can set `plan.approvedAt`.
 * The todo widget adds no such tool either. (The external `operator` mode is a separate catalog.)
 */
const tools = listCretliMcpToolDefs();
assert.ok(tools.length > 10, 'the builtin catalog is loaded');

for (const tool of tools) {
  assert.doesNotMatch(String(tool.name), /approv/i, `${tool.name}: no approval tool in the agent catalog`);
}

/**
 * Every property key reachable in an input schema.
 * @param {any} schema
 * @param {string} trail
 * @param {Array<{ key: string, trail: string, schema: any }>} out
 */
function walkProperties(schema, trail, out) {
  if (!schema || typeof schema !== 'object') return out;
  for (const [key, child] of Object.entries(schema.properties || {})) {
    out.push({ key, trail: `${trail}.${key}`, schema: child });
    walkProperties(child, `${trail}.${key}`, out);
  }
  if (schema.items) walkProperties(schema.items, `${trail}[]`, out);
  return out;
}

for (const tool of tools) {
  for (const entry of walkProperties(tool.inputSchema, tool.name, [])) {
    assert.ok(!/^approved_?at$/i.test(entry.key), `${entry.trail}: a schema must not accept approvedAt`);
    if (entry.key === 'plan' && entry.schema?.properties) {
      assert.deepEqual(Object.keys(entry.schema.properties), ['markdown'], `${entry.trail}: a plan patch is markdown only`);
    }
  }
}

// The widget tool itself never takes plan data, is eagerly loaded, works in Plan/Ask modes,
// and instructs agents to emit the returned cretli-widget marker line verbatim.
const widgetShow = tools.find((tool) => tool.name === 'widget_show');
assert.ok(widgetShow, 'widget_show is in the catalog');
assert.ok(!JSON.stringify(widgetShow.inputSchema).includes('approved'));
assert.ok(MCP_ALWAYS_LOADED_TOOLS.has('widget_show'), 'widget_show is eagerly loaded (not deferred)');
assert.ok(MCP_PLAN_MODE_OPEN_TOOLS.includes('widget_show'), 'widget_show stays callable in Plan/Ask modes');
assert.match(String(widgetShow.description || ''), /cretli-widget id=/, 'description documents the marker line');

// Behaviour, not only schema: todo_update refuses plan.approvedAt before any write.
const todoUpdate = BUILTIN_TOOLS.find((/** @type {any} */ tool) => tool.name === 'todo_update');
assert.ok(todoUpdate, 'todo_update is in the catalog');
const workspaceFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'widget-todo-mcp-'));
try {
  let writes = 0;
  const client = { async updateTodo() { writes += 1; return {}; }, async listTodos() { return []; } };
  await assert.rejects(
    todoUpdate.handler(
      { todo_id: 'aaaaaaaa', expected_updated_at: '2026-11-28T00:00:00.000Z', patch: { plan: { markdown: 'x', approvedAt: '2026-11-28T00:00:00.000Z' } } },
      { client, session: { chatId: 'chat-1', workspaceFolder } },
    ),
    /approvedAt/,
  );
  assert.equal(writes, 0);
} finally {
  fs.rmSync(workspaceFolder, { recursive: true, force: true });
}
console.log('chat-widget-todo-mcp: ok');

// Exercise the real MCP client and persistence, including structural aliases.
const { createInProcessMcpClient } = await import('../lib/mcp/mcp-inprocess-client.js');
const { removeIsolatedDataDir } = await import('./helpers/isolated-data-dir.js');
const { resolveTodoTrack } = await import('../lib/todo-track.js');
const trackFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'todo-track-mcp-'));
try {
  const client = createInProcessMcpClient({});
  const session = { workspaceFolder: trackFolder };
  const create = BUILTIN_TOOLS.find((tool) => tool.name === 'todo_create');
  const make = async (title, track, parent_id) => {
    const result = await create.handler({ title, track, idempotency_key: title, ...(parent_id ? { parent_id } : {}) }, { client, session });
    return result.structuredContent.item;
  };
  const sensitive = await make('Sensitive', 'sensitive');
  const standard = await make('Standard', 'standard');
  const leaf = await make('Child quick', 'quick', sensitive.id);
  const list = await client.listTodos({ workspaceFolder: trackFolder });
  assert.equal(resolveTodoTrack(list, list.find((row) => row.id === leaf.id)), 'sensitive');
  const patch = (item, changes) => todoUpdate.handler({ todo_id: item.id, expected_updated_at: item.updated_at, patch: changes }, { client, session });
  await assert.rejects(patch(sensitive, { track: 'standard' }), { code: 'track_downgrade_human_only' });
  await assert.rejects(patch(sensitive, { track: '' }), { code: 'VALIDATION_ERROR' });
  await assert.rejects(patch(leaf, { parent_id: standard.id }), { code: 'track_downgrade_human_only' });
  await assert.rejects(patch(leaf, { source_todo_id: standard.id, restore_to_tree: true }), { code: 'track_downgrade_human_only' });
  const after = await client.getTodo({ workspaceFolder: trackFolder, todoId: leaf.id });
  assert.equal(after.status, 'idea');
  assert.equal(after.parentId, sensitive.id);
  // Two-axis modes: create with a preset, agents may raise but never lower either axis.
  const listRoot = (await create.handler({ title: 'List root', preset: 'list', idempotency_key: 'list-root' }, { client, session })).structuredContent.item;
  assert.equal(listRoot.planning, 'none');
  assert.equal(listRoot.checking, 'none');
  await assert.rejects(create.handler({ title: 'Bad axis', planning: 'sometimes', idempotency_key: 'bad-axis' }, { client, session }), { code: 'VALIDATION' });
  const raisedMode = await patch(listRoot, { checking: 'single' });
  assert.equal(raisedMode.structuredContent.item.checking, 'single');
  await assert.rejects(patch(raisedMode.structuredContent.item, { preset: 'list' }), { code: 'track_downgrade_human_only' });
  const move = BUILTIN_TOOLS.find((tool) => tool.name === 'todo_move');
  await assert.rejects(move.handler({ todo_id: leaf.id, expected_updated_at: leaf.updated_at, target_workspace_folder: os.tmpdir() }, { client, session }), { code: 'track_downgrade_human_only' });
  const parked = await patch(leaf, { status: 'deferred', move_to_later: true });
  assert.equal(parked.structuredContent.item.track, 'sensitive');
  const parkedList = await client.listTodos({ workspaceFolder: trackFolder });
  const parkedLeaf = parkedList.find((row) => row.id === leaf.id);
  const later = parkedList.find((row) => row.id === parkedLeaf.parentId);
  const { TODO_LATER_ROOT_TITLE } = await import('../lib/todo-tree.js');
  assert.equal(later.title, TODO_LATER_ROOT_TITLE);
  assert.ok(!later.parentId);
  assert.equal(parkedLeaf.status, 'deferred');
  assert.equal(parkedLeaf.sourceTodoId, sensitive.id);
  assert.equal(resolveTodoTrack(parkedList, parkedLeaf), 'sensitive');
  for (const [title, target] of [['Reuse later', true], ['Named later', standard.id]]) {
    const another = await make(title, 'quick', sensitive.id);
    await patch(another, { status: 'deferred', move_to_later: target });
    const items = await client.listTodos({ workspaceFolder: trackFolder });
    const saved = items.find((row) => row.id === another.id);
    assert.equal(saved.parentId, target === true ? later.id : standard.id);
    assert.equal(saved.track, 'sensitive');
    assert.equal(resolveTodoTrack(items, saved), 'sensitive');
  }
  const currentStandard = await client.getTodo({ workspaceFolder: trackFolder, todoId: standard.id });
  const raised = await patch({ ...standard, updated_at: currentStandard.updatedAt }, { track: 'sensitive' });
  assert.equal(raised.structuredContent.item.track, 'sensitive');
  await assert.rejects(make('Invalid track', 'invalid'), /track must/);
  console.log('chat-widget-todo-mcp: track create, upgrade, downgrade and move checks passed');
} finally {
  fs.rmSync(trackFolder, { recursive: true, force: true });
  removeIsolatedDataDir();
}

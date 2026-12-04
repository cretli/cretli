import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describeTodoWidgetFallback, describeTodoWidgetLine, hasApprovedTodoAncestor, resolveTodoPlanState } from '../lib/chat-widgets/types/todo.js';
import { WIDGET_MCP_TOOLS } from '../lib/mcp/builtin/widget-tools.js';
import { createChatWidgetStore } from '../lib/chat-widgets/store.js';
import { setBuiltinMcpRuntimeDeps } from '../lib/mcp/builtin/runtime-deps.js';

const ROOT = 'aaaaaaaa-0000-4000-8000-000000000001';
const items = [
  { id: ROOT, title: 'Root', status: 'doing', plan: { markdown: '# plan', approvedAt: '2026-11-01T00:00:00.000Z' } },
  { id: 'bbbbbbbb-0000-4000-8000-000000000002', parentId: ROOT, title: 'Leaf done', status: 'done', siblingIndex: 0 },
  { id: 'cccccccc-0000-4000-8000-000000000003', parentId: ROOT, title: 'Leaf draft', status: 'ready', siblingIndex: 1, plan: { markdown: 'own draft' } },
  { id: 'dddddddd-0000-4000-8000-000000000004', title: 'Lonely draft', status: 'idea', plan: { markdown: 'draft' } },
  { id: 'eeeeeeee-0000-4000-8000-000000000005', title: 'No plan', status: 'deferred' },
  { id: 'gggggggg-0000-4000-8000-000000000007', parentId: 'bbbbbbbb-0000-4000-8000-000000000002', title: 'Grandchild', status: 'idea' },
];

// Plan state: own approval, inherited approval, own draft, none.
assert.equal(resolveTodoPlanState(items, items[0]), 'approved');
// An own unapproved plan stays a draft under an approved ancestor (it awaits its own approval).
assert.equal(resolveTodoPlanState(items, items[2]), 'draft');
// Without an own plan, the approved ancestor plan applies (inherited).
assert.equal(resolveTodoPlanState(items, items[5]), 'approved', 'an approved ancestor plan unblocks the subtree');
assert.equal(hasApprovedTodoAncestor(items, items[2]), true);
assert.equal(hasApprovedTodoAncestor(items, items[3]), false);
assert.equal(resolveTodoPlanState(items, items[3]), 'draft');
assert.equal(resolveTodoPlanState(items, items[4]), 'none');

// Exact fallback format: "<title> — <status>, plan: <state>, <done>/<total>".
assert.equal(describeTodoWidgetLine(items, ROOT), 'Root — doing, plan: approved, 1/2');
assert.equal(describeTodoWidgetLine(items, 'dddddddd'), 'Lonely draft — idea, plan: draft, 0/0', 'a unique 8-char prefix resolves');
assert.equal(describeTodoWidgetLine(items, 'eeeeeeee-0000-4000-8000-000000000005'), 'No plan — deferred, plan: none, 0/0');
assert.equal(describeTodoWidgetLine(items, 'cccccccc-0000-4000-8000-000000000003'), 'Leaf draft — ready, plan: draft, 0/0');
assert.equal(describeTodoWidgetLine(items, 'gggggggg-0000-4000-8000-000000000007'), 'Grandchild — idea, plan: approved, 0/0');
// A deleted todo is an explicit not-found line, never an exception.
assert.match(describeTodoWidgetLine(items, 'ffffffff-dead'), /^Todo ffffffff-dead — not found/);
assert.equal(
  describeTodoWidgetFallback(items, { todo_ids: [ROOT, 'missing-id'] }).split('\n').length,
  2,
);
assert.equal(describeTodoWidgetFallback(null, { todo_ids: ['x'] }), 'Todo x — not found (deleted or not in this workspace)');

// widget_show returns the fallback above the marker; a failing list read never fails the tool.
const handler = WIDGET_MCP_TOOLS[0].handler;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-widget-todo-'));
try {
  setBuiltinMcpRuntimeDeps({ dataDir, chatWidgetStore: createChatWidgetStore({ dataDir }) });
  const session = { chatId: 'chat-1', workspaceFolder: dataDir };
  /** @type {any[]} */
  const calls = [];
  const client = { async listTodos(/** @type {any} */ args) { calls.push(args); return items; } };
  const result = await handler({ type: 'todo', props: { todo_ids: [ROOT, 'gone'], mode: 'list' } }, { session, client });
  const lines = result.content.map((/** @type {any} */ part) => part.text || '').join('\n').split('\n');
  assert.equal(lines[0], 'Chat widget todo (live)');
  assert.equal(lines[1], 'Root — doing, plan: approved, 1/2');
  assert.match(lines[2], /^Todo gone — not found/);
  assert.match(lines[3], /^cretli-widget id=/);
  assert.equal(calls[0].workspaceFolder, path.resolve(dataDir));

  const broken = { async listTodos() { throw new Error('disk gone'); } };
  const degraded = await handler({ type: 'todo', props: { todo_ids: [ROOT] } }, { session, client: broken });
  const text = degraded.content.map((/** @type {any} */ part) => part.text || '').join('\n');
  assert.match(text, /Todo details unavailable/);
  assert.match(text, /cretli-widget id=/);

  // Invalid props are rejected before any instance is stored.
  await assert.rejects(handler({ type: 'todo', props: { todo_ids: [] } }, { session, client }), /invalid_widget_props/);
  await assert.rejects(handler({ type: 'todo', props: { todo_ids: ['x'], mode: 'tile' } }, { session, client }), /invalid_widget_props/);
  assert.equal(createChatWidgetStore({ dataDir }).list('chat-1').length, 2);
} finally {
  fs.rmSync(dataDir, { recursive: true, force: true });
}
console.log('chat-widget-todo-fallback: ok');

import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createChatWidgetStore } from '../lib/chat-widgets/store.js';
import { registerChatWidgetRoutes } from '../lib/chat-widgets/routes.js';
import { resolveDecisionWidgetRef, resolveTodoWidgetRefs } from '../lib/chat-widgets/cross-workspace.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'copied-widget-'));
try {
  const workspaceFolder = path.join(dir, 'project');
  const otherFolder = path.join(dir, 'other');
  fs.mkdirSync(workspaceFolder);
  fs.mkdirSync(otherFolder);
  const store = createChatWidgetStore({ dataDir: dir });
  const todoId = 'aaaaaaaa-0000-4000-8000-000000000001';
  const decisions = new Map([
    ['decision-a', { id: 'decision-a', workspaceFolder, status: 'pending' }],
    ['decision-b', { id: 'decision-b', workspaceFolder: otherFolder, status: 'pending' }],
  ]);
  const deps = {
    loadSettings: () => ({
      workspaces: [{ id: 'cretli:ws:b', kind: 'folders', label: 'Other' }],
      workspaceSidebarConfig: { 'cretli:ws:b': { folder: otherFolder, folders: { [otherFolder]: { enabled: true } } } },
    }),
    getChat: async (id) => id === 'receiving-chat' ? { id, workspaceFolder } : null,
  };
  const routes = {};
  let syncs = 0;
  registerChatWidgetRoutes({ get(route, handler) { routes[route] = handler; } }, {
    store,
    consent: null,
    getSessionId: (req) => req.sessionId,
    syncItem: (item) => { syncs++; return item; },
    resolveTodoRefs: (input) => resolveTodoWidgetRefs(input, {
      ...deps,
      listWorkspaceTodos: async (folder) => folder === workspaceFolder ? [{ id: todoId, title: 'Task' }] : folder === otherFolder ? [{ id: 'bbbbbbbb-0000-4000-8000-000000000002', title: 'Private' }] : [],
    }),
    resolveDecisionRef: (input) => resolveDecisionWidgetRef(input, {
      ...deps,
      getDecision: async (id) => decisions.get(id),
      presentDecision: async (card) => card,
    }),
  });
  const create = (type, props) => store.create({ chatId: 'source-chat', type, props });
  const decision = create('decision', { decision_id: 'decision-a' });
  const foreignDecision = create('decision', { decision_id: 'decision-b' });
  const missingDecision = create('decision', { decision_id: 'deleted' });
  const todo = create('todo', { todo_ids: [todoId], mode: 'tree' });
  const mixedTodo = create('todo', { mode: 'list', todo_ids: [todoId, 'bbbbbbbb-0000-4000-8000-000000000002'] });
  const usage = create('usage', {});
  const consent = store.create({ chatId: 'source-chat', type: 'consent', props: { kind: 'port_expose', consent_id: 'consent-a' }, createdBy: 'server' });
  async function read(id, overrides = {}) {
    const req = { sessionId: 'human', params: { id }, query: { chatId: 'receiving-chat' }, ...overrides };
    const res = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
    await routes['/api/chat-widgets/:id'](req, res);
    return res;
  }

  for (const widget of [mixedTodo, foreignDecision]) {
    const query = { chatId: 'receiving-chat', includeData: '1', crossWorkspace: 'ask', reveal: '1' };
    const locked = await read(widget.id, { query });
    assert.equal(locked.statusCode, 200);
    const data = locked.body.resolved;
    const entry = data.entries?.[1] || data;
    assert.equal(entry.state, 'cross_workspace_locked');
    assert.equal(entry.items, undefined);
    assert.equal(entry.decision, undefined);
    assert.deepEqual(locked.body.item.props, widget.props);
    query.crossWorkspace = 'allow';
    const allowed = await read(widget.id, { query });
    assert.equal(allowed.statusCode, 200);
    const body = allowed.body.resolved;
    assert.equal((body.entries?.[1] || body).state, 'found');
    assert.equal((await read(widget.id, { query, widgetAccess: true })).statusCode, 404);
    assert.equal((await read(widget.id, { query, mcpIntegration: {} })).statusCode, 404);
    query.crossWorkspace = 'block';
    assert.equal((await read(widget.id, { query })).statusCode, 404);
  }
  const copied = await read(decision.id);
  assert.equal(copied.statusCode, 200);
  assert.deepEqual(copied.body.item, { id: decision.id, chatId: 'receiving-chat', type: 'decision', props: decision.props, state: 'live' });
  assert.deepEqual(store.get(decision.id), decision, 'reading a copied marker never changes its source');
  assert.deepEqual(store.list('receiving-chat'), [], 'projection does not persist another instance');
  const combinedDecision = await read(decision.id, { query: { chatId: 'receiving-chat', includeData: '1' } });
  assert.equal(combinedDecision.body.resolved.decision.id, 'decision-a');
  decisions.get('decision-a').status = 'decided';
  assert.equal((await read(decision.id)).body.item.state, 'done', 'copied decision follows its current status');
  decisions.get('decision-a').status = 'expired';
  assert.equal((await read(decision.id)).body.item.state, 'expired');
  const copiedTodo = await read(todo.id);
  assert.equal(copiedTodo.statusCode, 200);
  assert.equal(copiedTodo.body.item.chatId, 'receiving-chat');
  assert.deepEqual(copiedTodo.body.item.props, todo.props);
  const combined = await read(todo.id, { query: { chatId: 'receiving-chat', includeData: '1' } });
  assert.equal(combined.body.resolved.entries[0].ref, todoId);
  assert.equal(combined.body.resolved.entries[0].workspaceFolder, workspaceFolder);
  for (const widget of [foreignDecision, missingDecision, mixedTodo, usage, consent]) {
    assert.equal((await read(widget.id)).statusCode, 404, widget.type);
  }
  assert.equal((await read('missing-widget')).statusCode, 404);
  assert.equal((await read(decision.id, { sessionId: '' })).statusCode, 401);
  for (const restriction of [{ mcpIntegration: {} }, { widgetAccess: true }]) {
    assert.equal((await read(decision.id, restriction)).statusCode, 404, 'restricted callers cannot reuse another chat widget');
  }
  assert.equal((await read(decision.id, { query: { chatId: 'unknown-chat', workspaceFolder } })).statusCode, 404, 'a supplied folder cannot replace a real receiving chat');
  assert.equal(syncs, 0, 'copied references never run source instance sync');
  assert.equal((await read(decision.id, { query: { chatId: 'source-chat' } })).statusCode, 200);
  assert.equal(syncs, 1, 'original chat reads retain the existing sync path');

  const local = { query: { chatId: 'source-chat', includeData: '1' } };
  const shorten = (id) => id.slice(0, 25) + id.slice(29);
  for (const card of [decision, todo]) {
    const marker = shorten(card.id);
    const recovered = await read(marker, local);
    assert.deepEqual(recovered.body.item, card);
    assert.equal(store.get(marker), null);
    assert.equal((await read(marker)).statusCode, 404);
    assert.equal((await read(marker, { ...local, widgetAccess: true })).statusCode, 404);
    assert.equal((await read(marker, { ...local, mcpIntegration: {} })).statusCode, 404);
    assert.equal((await read(card.id.slice(0, -5), local)).statusCode, 404);
  }
  for (const card of [usage, consent]) {
    assert.equal((await read(shorten(card.id), local)).statusCode, 404);
  }
  const twin = { ...decision, id: decision.id.slice(0, 25) + (decision.id[25] === 'a' ? 'b' : 'a') + decision.id.slice(26) };
  registerChatWidgetRoutes({ get(route, handler) { routes[route] = handler; } }, {
    store: { get: () => null, list: () => [decision, twin] },
    getSessionId: (req) => req.sessionId,
  });
  assert.equal((await read(shorten(decision.id), local)).statusCode, 404, 'ambiguous markers stay unresolved');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log('chat-widget-copied-reference: ok');

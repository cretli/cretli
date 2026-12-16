import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createWidgetStartBlockLoader,
  normalizeCrossWorkspaceMode,
  resolveDecisionWidgetRef,
  resolveTodoWidgetRefs,
} from '../lib/chat-widgets/cross-workspace.js';
import { registerChatWidgetRoutes } from '../lib/chat-widgets/routes.js';
import {
  buildTodoWidgetCardFromEntry,
  resolveTodoWidgetFlow,
  shouldShowWorkspaceBadge,
} from '../app_front/features/chat/widgets/todo/todoWidgetModel.js';
import { renderTodoWidgetBody } from '../app_front/features/chat/widgets/todo/todoWidgetView.js';
import { renderTodoWidget } from '../app_front/features/chat/widgets/todo/index.js';
import { resolveDecisionWidgetView } from '../app_front/features/chat/widgets/decision/decisionWidgetModel.js';
import {
  CHAT_WIDGET_CROSS_WORKSPACE_KEY,
  getChatWidgetCrossWorkspaceMode,
  normalizeChatWidgetCrossWorkspaceMode,
  setChatWidgetCrossWorkspaceMode,
} from '../app_front/features/chat/chatSettingsPrefs.js';
import { flattenLit } from './helpers/flatten-lit.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-cw-test-'));
const WS_A = path.join(tmpRoot, 'project-a');
const WS_B = path.join(tmpRoot, 'project-b');
const WS_UNREGISTERED = path.join(tmpRoot, 'unregistered');
fs.mkdirSync(WS_A, { recursive: true });
fs.mkdirSync(WS_B, { recursive: true });
fs.mkdirSync(WS_UNREGISTERED, { recursive: true });

const settings = {
  workspaces: [
    { id: 'cretli:ws:a', kind: 'folders', label: 'Project A' },
    { id: 'cretli:ws:b', kind: 'folders', label: 'Project B' },
  ],
  workspaceSidebarConfig: {
    'cretli:ws:a': { folder: WS_A, folders: { [WS_A]: { enabled: true } } },
    'cretli:ws:b': { folder: WS_B, folders: { [WS_B]: { enabled: true } } },
  },
};

const TODO_A1 = 'aaaaaaaa-0000-4000-8000-000000000001';
const TODO_B1 = 'bbbbbbbb-0000-4000-8000-000000000001';
const TODO_B2 = 'bbbbbbbb-0000-4000-8000-000000000002';

const todosByFolder = new Map([
  [WS_A, [
    { id: TODO_A1, title: 'Task in A', status: 'ready', updatedAt: '2026-11-28T10:00:00.000Z' },
  ]],
  [WS_B, [
    { id: TODO_B1, title: 'Parent in B', status: 'doing', plan: { markdown: '# Plan B', approvedAt: '2026-11-28T09:00:00.000Z' } },
    { id: TODO_B2, parentId: TODO_B1, title: 'Child in B', status: 'ready', siblingIndex: 0 },
  ]],
]);

const chatsById = new Map([
  ['chat-a', { id: 'chat-a', workspaceId: 'cretli:ws:a', workspaceFolder: WS_A }],
]);

const todoDeps = {
  loadSettings: () => settings,
  getChat: async (/** @type {string} */ id) => chatsById.get(id) || null,
  listWorkspaceTodos: async (/** @type {string} */ folder) => todosByFolder.get(path.resolve(folder)) || [],
};

{
  await assert.rejects(resolveTodoWidgetRefs({ refs: ['aaaaaaaa'], chatId: 'chat-a' }, {
    ...todoDeps,
    listWorkspaceTodos: async () => { const error = new Error('todo repository unavailable'); error.code = 'DOCUMENT_API_UNSUPPORTED'; throw error; },
  }), { code: 'DOCUMENT_API_UNSUPPORTED' });
}

{
  const result = await resolveTodoWidgetRefs({ refs: [TODO_A1], chatId: 'chat-a', crossWorkspace: 'block' }, {
    ...todoDeps,
    listWorkspaceTodos: async (folder) => path.resolve(folder) === WS_A
      ? [{ ...todosByFolder.get(WS_A)[0], activeStart: { mode: 'plan', chatId: 'ended-chat', startedAt: new Date(Date.now() - 6 * 60 * 1000).toISOString() } }]
      : [],
    getActiveStartChat: async (id) => ({ id }),
    probeChatRunLiveness: () => ({ known: true, busy: false, reason: 'idle' }),
  });
  const entry = result.entries[0];
  assert.equal(entry.items[0].activeStart, undefined);
  const card = buildTodoWidgetCardFromEntry(entry);
  assert.equal(card.found && resolveTodoWidgetFlow(card).startLocked, false);
}

// 1. Chat's own workspace wins over a different header/client workspace.
{
  const result = await resolveTodoWidgetRefs({
    refs: ['aaaaaaaa'],
    chatId: 'chat-a',
    workspaceFolder: WS_B,
    crossWorkspace: 'block',
  }, todoDeps);
  assert.equal(result.ok, true);
  assert.equal(result.primaryWorkspace.workspaceFolder, WS_A);
  assert.equal(result.primaryWorkspace.source, 'chat');
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].state, 'found');
  assert.equal(result.entries[0].id, TODO_A1);
  assert.equal(result.entries[0].workspaceName, 'Project A');
  assert.equal(result.entries[0].crossWorkspace, false);
}

// 2. Cross-workspace `allow` mode resolves a todo from another registered workspace with ancestors/subtree.
{
  const result = await resolveTodoWidgetRefs({
    refs: ['bbbbbbbb-0000-4000-8000-000000000002'],
    chatId: 'chat-a',
    crossWorkspace: 'allow',
  }, todoDeps);
  assert.equal(result.entries[0].state, 'found');
  assert.equal(result.entries[0].id, TODO_B2);
  assert.equal(result.entries[0].workspaceName, 'Project B');
  assert.equal(result.entries[0].workspaceFolder, WS_B);
  assert.equal(result.entries[0].crossWorkspace, true);
  // Ancestor TODO_B1 is included so inherited plan approval is computed accurately.
  assert.ok(result.entries[0].items.some((row) => row.id === TODO_B1));
  const card = buildTodoWidgetCardFromEntry(result.entries[0]);
  assert.equal(card.found, true);
  if (card.found) {
    assert.equal(card.plan, 'approved');
    assert.equal(card.planInherited, true);
    assert.equal(card.workspaceName, 'Project B');
    assert.equal(card.crossWorkspace, true);
  }
}

// 3. Cross-workspace `ask` mode returns locked placeholder without todo data until revealed.
{
  const locked = await resolveTodoWidgetRefs({
    refs: [TODO_B2],
    chatId: 'chat-a',
    crossWorkspace: 'ask',
  }, todoDeps);
  assert.equal(locked.entries[0].state, 'cross_workspace_locked');
  assert.equal(locked.entries[0].workspaceName, 'Project B');
  assert.equal(locked.entries[0].items, undefined);

  const revealed = await resolveTodoWidgetRefs({
    refs: [TODO_B2],
    chatId: 'chat-a',
    crossWorkspace: 'ask',
    reveal: [TODO_B2],
  }, todoDeps);
  assert.equal(revealed.entries[0].state, 'found');
  assert.equal(revealed.entries[0].id, TODO_B2);
  assert.equal(revealed.entries[0].crossWorkspace, true);
}

// 4. Cross-workspace `block` mode hides todos from other workspaces.
{
  const blocked = await resolveTodoWidgetRefs({
    refs: [TODO_B2],
    chatId: 'chat-a',
    crossWorkspace: 'block',
  }, todoDeps);
  assert.equal(blocked.entries[0].state, 'missing');
}

// 5. Decision resolution: chat workspace first, then cross-workspace modes, never unregistered.
{
  const decisions = new Map([
    ['dec-a', { id: 'dec-a', status: 'pending', title: 'Decision A', workspaceFolder: WS_A }],
    ['dec-b', { id: 'dec-b', status: 'pending', title: 'Decision B', workspaceFolder: WS_B }],
    ['dec-u', { id: 'dec-u', status: 'pending', title: 'Decision U', workspaceFolder: WS_UNREGISTERED }],
  ]);
  const decDeps = {
    loadSettings: () => settings,
    getChat: async (/** @type {string} */ id) => chatsById.get(id) || null,
    getDecision: async (/** @type {string} */ id) => decisions.get(id) || null,
    presentDecision: async (/** @type {any} */ card) => ({ ...card, presented: true }),
  };

  // Same workspace as chat even when client header workspace is WS_B.
  const own = await resolveDecisionWidgetRef({
    decisionId: 'dec-a', chatId: 'chat-a', workspaceFolder: WS_B, crossWorkspace: 'block',
  }, decDeps);
  assert.equal(own.state, 'found');
  assert.equal(own.crossWorkspace, false);
  assert.equal(own.workspaceName, 'Project A');

  // Cross-workspace allow / ask / reveal / block.
  const allow = await resolveDecisionWidgetRef({ decisionId: 'dec-b', chatId: 'chat-a', crossWorkspace: 'allow' }, decDeps);
  assert.equal(allow.state, 'found');
  assert.equal(allow.crossWorkspace, true);
  assert.equal(allow.workspaceName, 'Project B');

  const ask = await resolveDecisionWidgetRef({ decisionId: 'dec-b', chatId: 'chat-a', crossWorkspace: 'ask' }, decDeps);
  assert.equal(ask.state, 'cross_workspace_locked');
  assert.equal(ask.decision, undefined);
  assert.equal(ask.workspaceName, 'Project B');

  const revealed = await resolveDecisionWidgetRef({ decisionId: 'dec-b', chatId: 'chat-a', crossWorkspace: 'ask', reveal: true }, decDeps);
  assert.equal(revealed.state, 'found');
  assert.equal(revealed.crossWorkspace, true);

  const blocked = await resolveDecisionWidgetRef({ decisionId: 'dec-b', chatId: 'chat-a', crossWorkspace: 'block' }, decDeps);
  assert.equal(blocked.state, 'missing');

  // Unregistered workspace is never exposed cross-workspace.
  const unreg = await resolveDecisionWidgetRef({ decisionId: 'dec-u', chatId: 'chat-a', crossWorkspace: 'allow' }, decDeps);
  assert.equal(unreg.state, 'missing');
}

// 6. Route guards: MCP and embedded widget callers are refused (403); unauthenticated is 401.
{
  /** @type {Record<string, Function>} */
  const routes = {};
  const app = { get(/** @type {string} */ route, /** @type {Function} */ fn) { routes[route] = fn; } };
  registerChatWidgetRoutes(app, {
    store: { list: () => [], get: () => ({ type: 'todo', props: { todo_ids: [TODO_A1, TODO_B2] } }) },
    getSessionId: (req) => req.sessionId || '',
    resolveTodoRefs: async (input) => resolveTodoWidgetRefs(input, todoDeps),
    resolveDecisionRef: async () => ({ ok: true, state: 'missing' }),
  });
  const call = async (/** @type {string} */ route, /** @type {any} */ req) => {
    /** @type {any} */
    const res = {
      statusCode: 200,
      body: null,
      status(/** @type {number} */ code) { this.statusCode = code; return this; },
      json(/** @type {any} */ body) { this.body = body; return this; },
    };
    await routes[route](req, res);
    return res;
  };

  assert.equal((await call('/api/chat-widgets/todo-resolve', { query: { ids: 'aaaaaaaa' } })).statusCode, 401);
  assert.equal((await call('/api/chat-widgets/todo-resolve', { sessionId: 's', mcpIntegration: { chatId: 'chat-a' }, query: { ids: 'aaaaaaaa' } })).statusCode, 403);
  assert.equal((await call('/api/chat-widgets/todo-resolve', { sessionId: 's', widgetAccess: true, query: { ids: 'aaaaaaaa' } })).statusCode, 403);
  const okTodo = await call('/api/chat-widgets/todo-resolve', { sessionId: 's', query: { ids: 'aaaaaaaa', chatId: 'chat-a' } });
  assert.equal(okTodo.statusCode, 200);
  assert.equal(okTodo.body.entries[0].state, 'found');

  const req = {
    sessionId: 's', params: { id: 'todo-card' },
    query: { chatId: 'chat-a', includeData: '1', crossWorkspace: 'ask', reveal: TODO_B2, ids: TODO_B1 },
  };
  const inline = (await call('/api/chat-widgets/:id', req)).body;
  assert.deepEqual(inline.resolved.entries.map((row) => row.ref), [TODO_A1, TODO_B2]);
  assert.equal(inline.resolved.entries[0].state, 'found');
  assert.equal(inline.resolved.entries[1].state, 'cross_workspace_locked');
  assert.equal(inline.resolved.entries[1].items, undefined);
  for (const extra of [{ mcpIntegration: {} }, { widgetAccess: true }, { query: { chatId: 'chat-a' } }]) {
    assert.equal((await call('/api/chat-widgets/:id', { ...req, ...extra })).body.resolved, undefined);
  }

  assert.equal((await call('/api/chat-widgets/decision-resolve/:id', { params: { id: 'dec-a' }, query: {} })).statusCode, 401);
  assert.equal((await call('/api/chat-widgets/decision-resolve/:id', { sessionId: 's', mcpIntegration: { chatId: 'chat-a' }, params: { id: 'dec-a' }, query: {} })).statusCode, 403);
  assert.equal((await call('/api/chat-widgets/decision-resolve/:id', { sessionId: 's', params: { id: 'dec-a' }, query: {} })).statusCode, 200);
}

// Repeated sibling checks share one snapshot per folder, only within a single request.
{
  let calls = 0;
  const list = async (folder) => {
    calls++;
    return { items: todosByFolder.get(folder) };
  };
  const check = createWidgetStartBlockLoader(list);
  await Promise.all([check(WS_B, TODO_B2), check(WS_B, TODO_B1), check(WS_A, TODO_A1)]);
  assert.equal(calls, 2);
  await createWidgetStartBlockLoader(list)(WS_B, TODO_B2);
  assert.equal(calls, 3);
}

// 7. Frontend view model, badge visibility, locked card rendering, chat-id forwarding, and prefs.
{
  assert.equal(normalizeCrossWorkspaceMode('ask'), 'ask');
  assert.equal(normalizeCrossWorkspaceMode('block'), 'block');
  assert.equal(normalizeCrossWorkspaceMode('invalid'), 'allow');
  assert.equal(normalizeChatWidgetCrossWorkspaceMode('ask'), 'ask');
  assert.equal(normalizeChatWidgetCrossWorkspaceMode('other'), 'allow');

  assert.match(
    flattenLit(renderTodoWidget({ chatId: 'chat-a', props: { todo_ids: [TODO_A1], mode: 'list' } })),
    /<cr-todo-widget .*chat-id="chat-a"/,
  );

  const sameWsCard = buildTodoWidgetCardFromEntry({
    ref: TODO_A1, state: 'found', id: TODO_A1, workspaceName: 'Project A', workspaceFolder: WS_A, crossWorkspace: false,
    items: todosByFolder.get(WS_A),
  });
  assert.equal(sameWsCard.found, true);
  if (sameWsCard.found) {
    assert.equal(shouldShowWorkspaceBadge(sameWsCard, WS_A), false, 'same workspace as header needs no badge');
    assert.equal(shouldShowWorkspaceBadge(sameWsCard, WS_B), true, 'different from header workspace shows badge');
  }

  const markup = flattenLit(renderTodoWidgetBody({
    entries: [
      {
        ref: TODO_B2, state: 'found', id: TODO_B2, workspaceName: 'Project B', workspaceFolder: WS_B, crossWorkspace: true,
        items: todosByFolder.get(WS_B),
      },
      {
        ref: 'cccccccc', state: 'cross_workspace_locked', workspaceName: 'Project C', workspaceFolder: '/tmp/c', crossWorkspace: true,
      },
    ],
    loadError: false,
    todoIds: [TODO_B2, 'cccccccc'],
    mode: 'list',
    ctx: { activeWorkspaceFolder: WS_A },
  }));
  assert.match(markup, /data-workspace-badge="Project B"/);
  assert.match(markup, /data-todo-state="cross-workspace-locked"/);
  assert.match(markup, /data-action="reveal"/);
  assert.ok(markup.includes('Project C'));

  assert.deepEqual(
    resolveDecisionWidgetView(null, 'cross_workspace_locked', { workspaceName: 'Project B' }),
    { kind: 'locked', workspaceName: 'Project B' },
  );

  // Preference storage round-trip.
  const memory = new Map();
  const prevStorage = globalThis.localStorage;
  /** @type {any} */ (globalThis).localStorage = {
    getItem: (/** @type {string} */ k) => (memory.has(k) ? memory.get(k) : null),
    setItem: (/** @type {string} */ k, /** @type {string} */ v) => { memory.set(k, String(v)); },
  };
  try {
    assert.equal(getChatWidgetCrossWorkspaceMode(), 'allow');
    setChatWidgetCrossWorkspaceMode('ask');
    assert.equal(memory.get(CHAT_WIDGET_CROSS_WORKSPACE_KEY), 'ask');
    assert.equal(getChatWidgetCrossWorkspaceMode(), 'ask');
    setChatWidgetCrossWorkspaceMode('block');
    assert.equal(getChatWidgetCrossWorkspaceMode(), 'block');
    setChatWidgetCrossWorkspaceMode('bogus');
    assert.equal(getChatWidgetCrossWorkspaceMode(), 'allow');
  } finally {
    if (prevStorage === undefined) delete /** @type {any} */ (globalThis).localStorage;
    else /** @type {any} */ (globalThis).localStorage = prevStorage;
  }
}

fs.rmSync(tmpRoot, { recursive: true, force: true });
console.log('chat-widget-cross-workspace.test.js: ok');

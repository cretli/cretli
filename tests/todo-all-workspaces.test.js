import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as api from '../app_front/core/api/index.js';
import {
  mergeScopedTodoPayload,
  resolveTodoItemWorkspace,
  sameTodoItemWorkspace,
} from '../app_front/features/todo/todoWorkspaceScope.js';
import {
  filterTodosByHiddenWorkspaces,
  groupTodoItemsByWorkspace,
} from '../app_front/features/todo/todoWorkspaceGroups.js';
import { addTodo } from '../lib/persist/todos-store.js';
import { loadSettings, saveSettings } from '../lib/persist/settings.js';
import { registerTodosRoutes } from '../lib/routes/todos-routes.js';

test('api.getTodos with scope=all calls /api/todos?scope=all without workspaceFolder', async () => {
  const previousFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(url);
    return { status: 200, json: async () => ({ ok: true, scope: 'all', items: [] }) };
  };
  try {
    api.invalidateTodoListCache();
    await api.getTodos('/ignored', { scope: 'all', slim: true });
    assert.equal(calls[0], '/api/todos?scope=all&slim=1');
    api.invalidateTodoListCache();
    await api.getTodos('/ignored', { scope: 'all', slim: false });
    assert.equal(calls[1], '/api/todos?scope=all');
  } finally {
    globalThis.fetch = previousFetch;
    api.invalidateTodoListCache();
  }
});

test('mergeScopedTodoPayload replaces only the mutated workspace slice in all-workspaces mode', () => {
  const current = [
    { id: 'a1', title: 'Alpha old', workspaceFolder: '/ws/alpha', workspaceId: 'cretli:ws:a', workspaceFile: '/ws/alpha.code-workspace' },
    { id: 'b1', title: 'Beta keep', workspaceFolder: '/ws/beta', workspaceId: 'cretli:ws:b', workspaceFile: '/ws/beta.code-workspace' },
  ];
  const merged = mergeScopedTodoPayload(current, {
    ok: true,
    cwd: '/ws/alpha',
    items: [{ id: 'a1', title: 'Alpha updated' }, { id: 'a2', title: 'Alpha new' }],
  });
  assert.deepEqual(merged.map((i) => i.id), ['b1', 'a1', 'a2']);
  assert.equal(merged.find((i) => i.id === 'a2')?.workspaceFolder, '/ws/alpha');
  assert.equal(merged.find((i) => i.id === 'a2')?.workspaceId, 'cretli:ws:a');
  assert.equal(merged.find((i) => i.id === 'b1')?.title, 'Beta keep');
});

test('resolveTodoItemWorkspace and sameTodoItemWorkspace respect item workspace metadata', () => {
  const a = { id: '1', workspaceFolder: '/ws/a/', workspaceFile: '/ws/a.code-workspace', workspaceId: 'id-a' };
  const a2 = { id: '2', workspaceFolder: '/ws/a' };
  const b = { id: '3', workspaceFolder: '/ws/b' };
  assert.equal(resolveTodoItemWorkspace(a).explicitWorkspace, true);
  assert.equal(resolveTodoItemWorkspace(a).workspaceFolder, '/ws/a/');
  assert.equal(sameTodoItemWorkspace(a, a2), true);
  assert.equal(sameTodoItemWorkspace(a, b), false);
});

test('filterTodosByHiddenWorkspaces drops hidden workspaces unless searching', () => {
  const workspaces = [
    { id: 'ws-a', sidebarKey: '/ws/a.code-workspace', workspaceFile: '/ws/a.code-workspace', workspaceDir: '/ws/a', name: 'Alpha' },
    { id: 'ws-b', sidebarKey: '/ws/b.code-workspace', workspaceFile: '/ws/b.code-workspace', workspaceDir: '/ws/b', name: 'Beta' },
  ];
  const items = [
    { id: '1', workspaceFolder: '/ws/a', workspaceFile: '/ws/a.code-workspace', workspaceId: 'ws-a' },
    { id: '2', workspaceFolder: '/ws/b', workspaceFile: '/ws/b.code-workspace', workspaceId: 'ws-b' },
  ];
  const hidden = new Set(['/ws/b.code-workspace']);
  const filtered = filterTodosByHiddenWorkspaces(items, {
    searching: false,
    hiddenKeys: hidden,
    workspaces,
    getPreferredFolder: () => '',
  });
  assert.deepEqual(filtered.map((i) => i.id), ['1']);

  const whileSearching = filterTodosByHiddenWorkspaces(items, {
    searching: true,
    hiddenKeys: hidden,
    workspaces,
    getPreferredFolder: () => '',
  });
  assert.deepEqual(whileSearching.map((i) => i.id), ['1', '2']);
});

test('groupTodoItemsByWorkspace groups and orders workspaces matching sidebar order', () => {
  const workspaces = [
    { id: 'ws-a', sidebarKey: '/ws/a.code-workspace', workspaceFile: '/ws/a.code-workspace', workspaceDir: '/ws/a', name: 'Alpha', icon: '🚀', color: 'blue' },
    { id: 'ws-b', sidebarKey: '/ws/b.code-workspace', workspaceFile: '/ws/b.code-workspace', workspaceDir: '/ws/b', name: 'Beta', icon: '📦', color: 'green' },
  ];
  const items = [
    { id: 'a1', title: 'Task A', workspaceFolder: '/ws/a', workspaceFile: '/ws/a.code-workspace', workspaceId: 'ws-a' },
    { id: 'b1', title: 'Task B', workspaceFolder: '/ws/b', workspaceFile: '/ws/b.code-workspace', workspaceId: 'ws-b' },
  ];
  const groups = groupTodoItemsByWorkspace(items, {
    workspaces,
    getPreferredFolder: () => '',
    activeWorkspaceFile: '/ws/b.code-workspace',
    activeWorkspaceFolder: '/ws/b',
    pinActiveOnTop: true,
    order: [],
    locale: 'en',
  });
  assert.equal(groups.length, 2);
  assert.equal(groups[0].name, 'Beta');
  assert.equal(groups[0].isActive, true);
  assert.equal(groups[0].icon, '📦');
  assert.equal(groups[1].name, 'Alpha');
  assert.equal(groups[1].isActive, false);
});

test('GET /api/todos?scope=all aggregates todos from enabled registered workspaces', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-todos-all-'));
  const dataDir = path.join(tmpDir, 'data');
  const wsA = path.join(tmpDir, 'ws-a');
  const wsB = path.join(tmpDir, 'ws-b');
  const wsDisabled = path.join(tmpDir, 'ws-disabled');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });
  fs.mkdirSync(wsDisabled, { recursive: true });

  const previousSettings = loadSettings();
  try {
    await addTodo(dataDir, wsA, { title: 'From A' });
    await addTodo(dataDir, wsB, { title: 'From B' });
    await addTodo(dataDir, wsDisabled, { title: 'From Disabled' });

    const idA = 'cretli:ws:test-all-a';
    const idB = 'cretli:ws:test-all-b';
    const idDisabled = 'cretli:ws:test-all-disabled';
    saveSettings({
      ...previousSettings,
      workspaces: [
        { id: idA, kind: 'folders', label: 'WS A' },
        { id: idB, kind: 'folders', label: 'WS B' },
        { id: idDisabled, kind: 'folders', label: 'WS Disabled' },
      ],
      workspaceSidebarConfig: {
        [idA]: { enabled: true, folder: wsA },
        [idB]: { enabled: true, folder: wsB },
        [idDisabled]: { enabled: false, folder: wsDisabled },
      },
    });

    const routes = new Map();
    const fakeApp = {
      use() {},
      get(route, handler) { routes.set(`GET ${route}`, handler); },
      post(route, handler) { routes.set(`POST ${route}`, handler); },
      patch(route, handler) { routes.set(`PATCH ${route}`, handler); },
      delete(route, handler) { routes.set(`DELETE ${route}`, handler); },
    };
    registerTodosRoutes(fakeApp, {
      dataDir,
      getCurrentCwd: () => wsA,
      getCurrentWorkspaceFile: () => idA,
      agentModel: '',
      getLocalCallbackBaseUrl: () => 'http://127.0.0.1:3011',
      useHttps: false,
    });

    const handler = routes.get('GET /api/todos');
    assert.equal(typeof handler, 'function');

    let jsonBody = null;
    await handler(
      { method: 'GET', query: { scope: 'all', slim: '1' } },
      { json(payload) { jsonBody = payload; return payload; }, status() { return this; } },
    );

    assert.equal(jsonBody?.ok, true);
    assert.equal(jsonBody?.scope, 'all');
    assert.equal(typeof jsonBody?.rev, 'string');
    const titles = (jsonBody?.items || []).map((item) => item.title).sort();
    assert.deepEqual(titles, ['From A', 'From B']);
    const itemA = jsonBody.items.find((item) => item.title === 'From A');
    assert.equal(itemA.workspaceFolder, path.resolve(wsA));
    assert.equal(itemA.workspaceId, idA);
  } finally {
    saveSettings(previousSettings);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('lean lists and opening another task leave checkpoint material unread', async () => {
  const { setTodosBackend } = await import('../lib/persist/todos-store.js');
  const { getTodoRepository } = await import('../lib/persist/todo-repository.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'todo-lazy-'));
  let reads = 0;
  const items = [
    { id: 'old-task', title: 'Closed', status: 'done', get leafMaterial() { reads++; return {}; } },
    { id: 'new-task', title: 'Current', status: 'idea' },
  ];
  const previous = setTodosBackend({
    getRevision: () => 'fixture',
    listTodos: () => ({ version: 1, items }),
  });
  try {
    let list;
    const app = {
      use() {}, post() {}, patch() {}, delete() {},
      get(route, handler) { if (route === '/api/todos') list = handler; },
    };
    registerTodosRoutes(app, { dataDir: tmp, getCurrentCwd: () => tmp });
    let payload;
    await list({ query: { scope: 'all', slim: '1' } }, { json(body) { payload = body; } });
    assert.ok(payload.items.some((row) => row.id === 'old-task' && row.listSlim));
    assert.equal(reads, 0);
    const repo = getTodoRepository(tmp);
    assert.equal((await repo.getDetail(tmp, 'new-task')).title, 'Current');
    assert.equal(reads, 0);
    assert.deepEqual((await repo.getDetail(tmp, 'old-task')).leafMaterial, {});
    assert.equal(reads, 1);
  } finally {
    setTodosBackend(previous);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('shared chat groups retain store order across aliases and exclude unrelated chats', async () => {
  const { buildTodoChatIndex, getSharedTodoChatIndex } = await import('../lib/todo-source-chat.js');
  const folder = path.resolve(os.tmpdir(), 'todo-group');
  const rows = [folder, folder + path.sep, folder, folder + '-other'].map((workspaceFolder, i) => ({
    id: String(i), todoId: 'task', workspaceFolder, workspaceFile: i === 1 ? 'alternate' : 'primary',
  }));
  for (const scope of [{ workspaceFolder: folder }, { workspaceFile: 'alternate' }, { workspaceFolder: folder + '-other' }]) {
    const expected = buildTodoChatIndex(rows, scope);
    const actual = getSharedTodoChatIndex(rows, scope);
    assert.deepEqual([...actual.byId.keys()], [...expected.byId.keys()]);
    assert.deepEqual(actual.byTodoId, expected.byTodoId);
  }
});

test('concurrent all-project reads share a build until a write invalidates it', async () => {
  const { setTodosBackend } = await import('../lib/persist/todos-store.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'todo-concurrent-'));
  let reads = 0;
  const previous = setTodosBackend({
    getRevision: () => 'fixed',
    async listTodos() {
      reads++;
      await new Promise((resolve) => setTimeout(resolve, 15));
      return { version: 1, items: [{ id: 'task', title: 'Current', status: 'idea' }] };
    },
  });
  try {
    let list, invalidate;
    registerTodosRoutes({
      use(route, fn) { if (route === '/api/todos') invalidate = fn; },
      post() {}, patch() {}, delete() {},
      get(route, fn) { if (route === '/api/todos') list = fn; },
    }, { dataDir: tmp, getCurrentCwd: () => tmp });
    const read = () => list({ query: { scope: 'all', slim: '1' } }, { json: (body) => body });
    const [first, second] = await Promise.all([read(), read()]);
    assert.ok(first.items.length);
    assert.deepEqual(first, second);
    assert.equal(reads, first.items.length);
    invalidate({ method: 'PATCH' }, {}, () => {});
    await read();
    assert.equal(reads, first.items.length * 2);
  } finally {
    setTodosBackend(previous);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

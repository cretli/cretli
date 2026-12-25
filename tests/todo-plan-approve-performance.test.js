/**
 * Performance and payload-size tests for todo plan approval and `PATCH /api/todos/:id?itemOnly=1`.
 *
 * Ensures that:
 * 1. `PATCH /api/todos/:id?slim=1&itemOnly=1` returns only the updated item and its bounded
 *    neighborhood (ancestors + direct children) instead of serializing the whole workspace list.
 * 2. Approval-only writes (`{ plan: { approvedAt } }` without modifying `plan.markdown`) skip
 *    `afterTodoPlanWrite` review recomputation so they never scan the workspace delegation store.
 * 3. `afterTodoPlanWrite` with `markdownChanged: false` is an immediate no-op.
 */
import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { saveSettings } from '../lib/persist/settings.js';
import { addTodo, updateTodo } from '../lib/persist/todos-legacy-adapter.js';
import { registerTodosRoutes } from '../lib/routes/todos-routes.js';
import { afterTodoPlanWrite } from '../lib/decisions/todo-plan-approval.js';
import { removeIsolatedDataDir } from './helpers/isolated-data-dir.js';
import { budgetMs } from './helpers/time-budget.js';

const cwd = mkdtempSync(path.join(os.tmpdir(), 'cr-todo-approve-perf-'));
const dataDir = path.join(cwd, 'data');
const workspaceFile = path.join(cwd, 'proj.code-workspace');
saveSettings({
  workspaces: [{ id: workspaceFile, kind: 'file', workspaceFile }],
  workspaceSidebarConfig: { [workspaceFile]: { folders: { [cwd]: { enabled: true } } } },
});

function makeApp() {
  /** @type {Map<string, Function>} */
  const handlers = new Map();
  const app = {
    use() {},
    get(route, handler) { handlers.set(`GET ${route}`, handler); },
    post(route, handler) { handlers.set(`POST ${route}`, handler); },
    patch(route, handler) { handlers.set(`PATCH ${route}`, handler); },
    delete(route, handler) { handlers.set(`DELETE ${route}`, handler); },
  };
  registerTodosRoutes(app, {
    dataDir,
    getCurrentCwd: () => cwd,
    getCurrentWorkspaceFile: () => workspaceFile,
    agentModel: 'auto',
    getLocalCallbackBaseUrl: () => 'http://127.0.0.1:9999',
    useHttps: false,
  });
  return {
    async invoke(method, route, req = {}) {
      const handler = handlers.get(`${method} ${route}`);
      assert.ok(handler, `missing route ${method} ${route}`);
      let status = 200;
      let body = null;
      const res = {
        status(code) { status = code; return res; },
        set() { return res; },
        type() { return res; },
        end() { return res; },
        send(payload) { body = typeof payload === 'string' ? JSON.parse(payload) : payload; return res; },
        json(payload) { body = payload; return res; },
      };
      await handler({ params: {}, query: {}, body: {}, headers: {}, ...req }, res, () => {});
      return { status, body };
    },
  };
}

try {
  // Seed a workspace with a parent, a target leaf with a draft plan, a child, and 150 unrelated todos.
  const parentRes = addTodo(dataDir, cwd, { title: 'Parent', status: 'idea', body: 'P'.repeat(2000) });
  const targetCreated = addTodo(dataDir, cwd, {
    title: 'Target with draft plan',
    parentId: parentRes.item.id,
    status: 'idea',
  });
  const targetUpdated = updateTodo(dataDir, cwd, targetCreated.item.id, {
    plan: { markdown: '# Plan\n\nStep 1\nStep 2' },
  });
  const targetItem = targetUpdated.items.find((row) => row.id === targetCreated.item.id);
  const childRes = addTodo(dataDir, cwd, {
    title: 'Child of target',
    parentId: targetItem.id,
    status: 'idea',
  });
  for (let i = 0; i < 150; i += 1) {
    addTodo(dataDir, cwd, {
      title: `Unrelated todo ${i}`,
      status: 'idea',
      body: `Body ${i} ${'x'.repeat(800)}`,
    });
  }

  const app = makeApp();
  const t0 = performance.now();
  const patchRes = await app.invoke('PATCH', '/api/todos/:id', {
    params: { id: targetItem.id },
    query: { slim: '1', itemOnly: '1' },
    body: {
      plan: { approvedAt: '2026-11-28T18:30:00.000Z' },
      expectedUpdatedAt: targetItem.updatedAt,
    },
  });
  const elapsedMs = performance.now() - t0;

  assert.equal(patchRes.status, 200);
  assert.equal(patchRes.body.ok, true);
  assert.equal(patchRes.body.items, undefined, 'itemOnly=1 omits the full workspace items array');
  assert.equal(patchRes.body.item.id, targetItem.id);
  assert.equal(patchRes.body.item.plan.approvedAt, '2026-11-28T18:30:00.000Z');
  assert.ok(Array.isArray(patchRes.body.affectedItems), 'itemOnly=1 returns bounded affectedItems');
  const affectedIds = new Set(patchRes.body.affectedItems.map((row) => row.id));
  assert.deepEqual(
    affectedIds,
    new Set([parentRes.item.id, targetItem.id, childRes.item.id]),
    'affectedItems contains only the target, its ancestors and its direct children',
  );

  // Compare payload size against the full slim list response.
  const fullListRes = await app.invoke('GET', '/api/todos', { query: { slim: '1' } });
  const itemOnlyBytes = JSON.stringify(patchRes.body).length;
  const fullListBytes = JSON.stringify(fullListRes.body).length;
  assert.ok(
    itemOnlyBytes < fullListBytes / 5,
    `expected itemOnly payload (${itemOnlyBytes} B) to be much smaller than full list (${fullListBytes} B)`,
  );

  // `afterTodoPlanWrite` with `markdownChanged: false` returns immediately without touching storage.
  const noopStart = performance.now();
  await afterTodoPlanWrite({ dataDir: '/nonexistent-dir', workspaceFolder: cwd, todoId: targetItem.id, markdownChanged: false });
  assert.ok(performance.now() - noopStart < budgetMs(50), 'approval-only afterTodoPlanWrite is an instant no-op');

  console.log(`todo-plan-approve-performance: ok (${elapsedMs.toFixed(1)}ms, itemOnly=${itemOnlyBytes}B vs full=${fullListBytes}B)`);
} finally {
  rmSync(cwd, { recursive: true, force: true });
  removeIsolatedDataDir();
}

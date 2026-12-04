import './helpers/isolated-data-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { makeTempDir } from './helpers/temp-dir.js';
import { ISOLATED_DATA_DIR as dataDir } from './helpers/isolated-data-dir.js';
import { addTodo, getTodo, listTodos, updateTodo } from '../lib/persist/todos-store.js';
import { createDecision, getDecision, changeDecision, listDecisions, closeDecisionStores } from '../lib/decisions/decision-store.js';
import { afterTodoPlanWrite, approveTodoPlanFromDecision, closeApprovedPlanDecisions } from '../lib/decisions/todo-plan-approval.js';
import { registerTodosRoutes } from '../lib/routes/todos-routes.js';
import { registerDecisionsRoutes } from '../lib/routes/decisions-routes.js';
import { callExternalOperatorTool } from '../lib/mcp/mcp-external-operator-tools.js';
import { setBuiltinMcpRuntimeDeps } from '../lib/mcp/builtin/runtime-deps.js';
import { TODO_MCP_TOOLS } from '../lib/mcp/builtin/todo-tools.js';
import { upsertWorkspaceWatcher } from '../lib/persist/workspace-watchers-persist.js';
import { snapshotWorkspaceWatcher, decideWorkspaceWatcherAction } from '../lib/workspace-watcher.js';
import { setPassword, createSession, getCsrfTokenForSessionToken, AUTH_CSRF_HEADER } from '../lib/auth.js';
import { FEEDBACK_ROOT_MARKER } from '../lib/feedback-marker.js';

setBuiltinMcpRuntimeDeps({ dataDir });
setPassword('test-plan-approval');
const session = createSession();
const headers = { cookie: `cr_session=${encodeURIComponent(session)}`, [AUTH_CSRF_HEADER]: getCsrfTokenForSessionToken(session) };
after(closeDecisionStores);
const options = [{ id: 'approve', label: 'Approve', effect: 'Approve plan' }, { id: 'reject', label: 'Reject', effect: 'Request changes' }];
const future = () => new Date(Date.now() + 1000).toISOString();
async function fixture() {
  const workspaceFolder = `/tmp/plan-decisions-${randomUUID()}`;
  const todo = (await addTodo(dataDir, workspaceFolder, { title: 'Leaf', status: 'ready' })).item;
  await updateTodo(dataDir, workspaceFolder, todo.id, { plan: { markdown: '# Plan' } });
  upsertWorkspaceWatcher(workspaceFolder, { mode: 'autopilot', policy: { requirePlanApproval: true, cooldownMs: 0 } }, { dataDir });
  return { workspaceFolder, todo: await getTodo(dataDir, workspaceFolder, todo.id) };
}
async function card(workspaceFolder, todo, extra = {}) {
  return createDecision(dataDir, { workspaceFolder, kind: 'needs_human', title: 'Plan approval',
    subject: { chatId: randomUUID(), todoIds: [todo.id], updatedAt: todo.updatedAt },
    blockerKey: `plan_approval:${todo.id}`, options, dedupeKey: randomUUID(), ...extra });
}
function routes(register, workspaceFolder) {
  const handlers = new Map();
  const app = Object.fromEntries(['get', 'post', 'patch', 'delete', 'put'].map((method) => [method, (url, fn) => handlers.set(`${method}:${url}`, fn)]));
  register(app, { dataDir, getCurrentCwd: () => workspaceFolder, getCurrentWorkspaceFile: () => '' });
  return async (method, url, req) => {
    let status = 200;
    let body;
    const res = { status(code) { status = code; return this; }, json(value) { body = value; }, set() { return this; }, type() { return this; }, send(value) { body = JSON.parse(value); } };
    await handlers.get(`${method}:${url}`)({ query: {}, params: {}, body: {}, ...req }, res);
    assert.equal(status, 200, JSON.stringify(body));
    return body;
  };
}
async function pending(workspaceFolder, todoId) {
  const show = TODO_MCP_TOOLS.find((tool) => tool.name === 'todo_show');
  const result = await show.handler({ todo_id: todoId }, { client: { listTodos: async () => (await listTodos(dataDir, workspaceFolder)).items }, session: { workspaceFolder } });
  return result.structuredContent.item.pending_decision;
}

for (const path of ['UI PATCH', 'operator MCP', 'plan_approval card']) test(`${path} closes plan questions and removes todo_show.pending_decision`, async () => {
  const { workspaceFolder, todo } = await fixture();
  const question = await card(workspaceFolder, todo);
  assert.equal((await pending(workspaceFolder, todo.id)).id, question.id);
  // Ensure the card precedes the server-generated approval timestamp as the contract requires.
  await new Promise((resolve) => setTimeout(resolve, 5));
  let approval;
  if (path === 'UI PATCH') {
    await routes(registerTodosRoutes, workspaceFolder)('patch', '/api/todos/:id', {
      params: { id: todo.id }, body: { expectedUpdatedAt: todo.updatedAt, plan: { approvedAt: future() } },
    });
  } else if (path === 'operator MCP') {
    const result = await callExternalOperatorTool({ mode: 'operator', id: 'test', name: 'Test', workspaceFolder }, 'operator_plan_approve', { todo_id: todo.id, expected_updated_at: todo.updatedAt });
    assert.equal(result.isError, false, JSON.stringify(result));
  } else {
    approval = await card(workspaceFolder, todo, { kind: 'plan_approval', subject: { todoId: todo.id, updatedAt: todo.updatedAt } });
    await routes(registerDecisionsRoutes, workspaceFolder)('post', '/api/decisions/:id', {
      params: { id: approval.id }, body: { expectedRevision: approval.revision, optionId: 'approve' },
      headers, authChannel: 'session', session: { agentSession: false },
    });
  }
  const stored = await getDecision(dataDir, question.id);
  assert.equal(stored.status, 'stale');
  assert.equal(stored.staleReason, 'plan_approved');
  assert.deepEqual(stored.archivedBy, { kind: 'plan-approval' });
  if (approval) assert.equal((await getDecision(dataDir, approval.id)).status, 'decided');
  assert.equal(await pending(workspaceFolder, todo.id), undefined);
  const snapshot = await snapshotWorkspaceWatcher({ dataDir, workspaceFolder, deps: { loadDelegations: () => [] } });
  assert.equal(snapshot.pendingDecisionsByTodo[todo.id], undefined);
  const decision = decideWorkspaceWatcherAction({ watcher: { mode: 'autopilot', enabled: true, policy: { requirePlanApproval: true } }, snapshot });
  assert.notEqual(decision.reason, 'awaiting_human_decision');
});

test('ancestor approval respects feedback, non-plan keys, deciding cards and creation time', async () => {
  const { workspaceFolder, todo: root } = await fixture();
  const child = (await addTodo(dataDir, workspaceFolder, { title: 'Child', parentId: root.id })).item;
  const feedbackRoot = (await addTodo(dataDir, workspaceFolder, { title: 'Feedback root', body: FEEDBACK_ROOT_MARKER })).item;
  const feedback = (await addTodo(dataDir, workspaceFolder, { title: 'Feedback', parentId: feedbackRoot.id })).item;
  await updateTodo(dataDir, workspaceFolder, feedback.id, { parentId: root.id });
  const good = await card(workspaceFolder, child);
  const untouched = [];
  untouched.push(await card(workspaceFolder, feedback));
  untouched.push(await card(workspaceFolder, child, { blockerKey: `fix_base:${child.id}` }));
  untouched.push(await card(workspaceFolder, child, { blockerKey: `scope:${child.id}` }));
  untouched.push(await card(workspaceFolder, child, { subject: { chatId: randomUUID(), todoIds: [child.id, feedback.id], updatedAt: '1' } }));
  const deciding = await card(workspaceFolder, child);
  await changeDecision(dataDir, deciding.id, deciding.revision, 'deciding');
  const approvedAt = future();
  const newer = await card(workspaceFolder, child);
  await changeDecision(dataDir, newer.id, newer.revision, 'pending', { createdAt: new Date(Date.parse(approvedAt) + 1).toISOString() });
  const equal = await card(workspaceFolder, child);
  await changeDecision(dataDir, equal.id, equal.revision, 'pending', { createdAt: approvedAt });
  await updateTodo(dataDir, workspaceFolder, root.id, { plan: { approvedAt } });
  await afterTodoPlanWrite({ dataDir, workspaceFolder, todoId: root.id, markdownChanged: false });
  assert.equal((await getDecision(dataDir, good.id)).status, 'stale');
  for (const row of untouched) assert.deepEqual(await getDecision(dataDir, row.id), row);
  assert.equal((await getDecision(dataDir, deciding.id)).status, 'deciding');
  assert.equal((await getDecision(dataDir, newer.id)).status, 'pending');
  assert.equal((await getDecision(dataDir, equal.id)).status, 'pending');
});

test('missing, closed and lost-CAS cards are silent no-ops', async () => {
  const { workspaceFolder, todo } = await fixture();
  await updateTodo(dataDir, workspaceFolder, todo.id, { plan: { approvedAt: future() } });
  await closeApprovedPlanDecisions({ dataDir, workspaceFolder, todoId: todo.id });
  assert.deepEqual(await listDecisions(dataDir, workspaceFolder), []);
  const closed = await card(workspaceFolder, todo);
  await changeDecision(dataDir, closed.id, closed.revision, 'decided');
  const racing = await card(workspaceFolder, todo);
  let cas = 0;
  await closeApprovedPlanDecisions({ dataDir, workspaceFolder, todoId: todo.id }, { change: async (...args) => {
    cas++;
    await changeDecision(dataDir, racing.id, racing.revision, 'deciding');
    assert.equal(await changeDecision(...args), null);
  } });
  assert.equal(cas, 1);
  assert.equal((await getDecision(dataDir, closed.id)).status, 'decided');
  assert.equal((await getDecision(dataDir, racing.id)).status, 'deciding');
  assert.equal((await listDecisions(dataDir, workspaceFolder)).length, 2);
});

test('approval archives moot plan cards with the gate disabled, while feedback still requires approval', async () => {
  const { workspaceFolder, todo: root } = await fixture();
  let child = (await addTodo(dataDir, workspaceFolder, { title: 'Child', parentId: root.id })).item;
  await updateTodo(dataDir, workspaceFolder, child.id, { plan: { markdown: '# Child plan' } });
  child = await getTodo(dataDir, workspaceFolder, child.id);
  const feedbackRoot = (await addTodo(dataDir, workspaceFolder, { title: 'Feedback root', body: FEEDBACK_ROOT_MARKER })).item;
  const feedback = (await addTodo(dataDir, workspaceFolder, { title: 'Feedback', parentId: feedbackRoot.id })).item;
  await updateTodo(dataDir, workspaceFolder, feedback.id, { parentId: root.id });
  const ordinary = await card(workspaceFolder, child);
  const approval = await card(workspaceFolder, child, { kind: 'plan_approval', subject: { todoId: child.id, updatedAt: child.updatedAt } });
  const held = await card(workspaceFolder, feedback);
  const mixed = await card(workspaceFolder, child, { subject: { chatId: randomUUID(), todoIds: [child.id, feedback.id], updatedAt: child.updatedAt } });
  upsertWorkspaceWatcher(workspaceFolder, { policy: { requirePlanApproval: false } }, { dataDir });
  // An approval write still makes older plan cards moot when the ordinary gate is inactive.
  await updateTodo(dataDir, workspaceFolder, root.id, { plan: { approvedAt: future() } });
  await afterTodoPlanWrite({ dataDir, workspaceFolder, todoId: root.id, markdownChanged: false });
  for (const question of [ordinary, approval]) {
    const stored = await getDecision(dataDir, question.id);
    assert.equal(stored.status, 'stale');
    assert.equal(stored.staleReason, 'plan_approved');
    assert.ok(stored.archivedAt);
  }
  for (const question of [held, mixed]) assert.deepEqual(await getDecision(dataDir, question.id), question);
  assert.equal((await pending(workspaceFolder, child.id)).id, mixed.id);
});

test('approval succeeds and remains saved when the decision store throws', async () => {
  const failingDataDir = makeTempDir('cretli-plan-decision-failure-');
  const workspaceFolder = `/tmp/plan-decisions-${randomUUID()}`;
  const { item } = await addTodo(failingDataDir, workspaceFolder, { title: 'Leaf', status: 'ready' });
  await updateTodo(failingDataDir, workspaceFolder, item.id, { plan: { markdown: '# Plan' } });
  const todo = await getTodo(failingDataDir, workspaceFolder, item.id);
  // A file in place of the store directory forces a real decision-store open failure.
  writeFileSync(path.join(failingDataDir, 'decisions'), 'unavailable');
  await assert.rejects(listDecisions(failingDataDir, workspaceFolder));
  const result = await approveTodoPlanFromDecision({ dataDir: failingDataDir, workspaceFolder, todo });
  const saved = await getTodo(failingDataDir, workspaceFolder, item.id);
  assert.ok(saved.plan.approvedAt);
  assert.equal(result.items.find((row) => row.id === item.id).plan.approvedAt, saved.plan.approvedAt);
  assert.equal(saved.plan.markdown, '# Plan');
});

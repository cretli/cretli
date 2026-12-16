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
import { createWatcherHumanDecision } from '../lib/decisions/decision-request.js';
import { listPendingDecisionsByTodo } from '../lib/decisions/decision-continuation.js';
import { computeDecisionFreshness, loadDecisionFreshness } from '../lib/decisions/decision-explain.js';
import { sweepStaleDecisions } from '../lib/decisions/decision-stale-archive-worker.js';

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

// --- plan_approved for needs_human cards raised while the plan was unapproved (todo 8fed455d) ---

const watcherOptions = [
  { id: 'approve_plan', label: 'Approve', effect: 'Approve the plan', continuation: 'resume' },
  { id: 'park', label: 'Park', effect: 'Defer the task', continuation: 'defer' },
];
async function watcherCard(workspaceFolder, todoIds, blockerKey, extra = {}) {
  const { decision } = await createWatcherHumanDecision(dataDir, workspaceFolder, {
    chatId: `cycle-chat-${randomUUID()}`, cycleId: `cycle-${randomUUID()}`, reportId: randomUUID(), todoIds,
    message: 'blocked', options: watcherOptions, recommended: 'approve_plan', why: 'The draft is ready',
    blockerKey, question: 'Approve the draft plan?', ...extra,
  });
  return decision;
}

for (const path of ['UI PATCH', 'operator MCP']) test(`(a) ${path}: approval stales a needs_human card raised before it`, async () => {
  const { workspaceFolder, todo } = await fixture();
  const question = await watcherCard(workspaceFolder, [todo.id], `plan_draft:${todo.id}`);
  assert.equal(question.relations.planUnapprovedAtCreation, true);
  assert.equal((await listPendingDecisionsByTodo(dataDir, workspaceFolder))[todo.id].id, question.id);
  assert.equal((await loadDecisionFreshness(dataDir, question)).freshness.stale, false);
  await new Promise((resolve) => setTimeout(resolve, 5));
  if (path === 'UI PATCH') {
    await routes(registerTodosRoutes, workspaceFolder)('patch', '/api/todos/:id', {
      params: { id: todo.id }, body: { expectedUpdatedAt: todo.updatedAt, plan: { approvedAt: future() } },
    });
  } else {
    const result = await callExternalOperatorTool({ mode: 'operator', id: 'test', name: 'Test', workspaceFolder }, 'operator_plan_approve', { todo_id: todo.id, expected_updated_at: todo.updatedAt });
    assert.equal(result.isError, false, JSON.stringify(result));
  }
  const stored = await getDecision(dataDir, question.id);
  assert.equal(stored.status, 'stale');
  assert.equal(stored.staleReason, 'plan_approved');
  assert.deepEqual(stored.archivedBy, { kind: 'plan-approval' });
  assert.equal((await listPendingDecisionsByTodo(dataDir, workspaceFolder))[todo.id], undefined);
});

test('afterTodoPlanWrite nudges the Watcher only when it archived a card', async () => {
  for (const withCard of [false, true]) {
    const { workspaceFolder, todo } = await fixture();
    if (withCard) await watcherCard(workspaceFolder, [todo.id], `plan_draft:${todo.id}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await updateTodo(dataDir, workspaceFolder, todo.id, { plan: { approvedAt: new Date().toISOString() } });
    // The todo adapter may raise its own plan_approval card for the wait; close it so "no card" holds.
    if (!withCard) {
      for (const row of await listDecisions(dataDir, workspaceFolder)) await changeDecision(dataDir, row.id, row.revision, 'decided');
    }
    const nudges = [];
    await afterTodoPlanWrite({ dataDir, workspaceFolder, todoId: todo.id, markdownChanged: false }, { schedule: (input) => nudges.push(input) });
    assert.deepEqual(nudges, withCard ? [{ workspaceFolder, dataDir }] : [], `withCard=${withCard}`);
  }
});

test('(b)(c) a card raised after approval and a card of another todo stay pending', async () => {
  const { workspaceFolder, todo } = await fixture();
  const other = (await addTodo(dataDir, workspaceFolder, { title: 'Other', status: 'ready' })).item;
  await updateTodo(dataDir, workspaceFolder, other.id, { plan: { markdown: '# Other plan' } });
  const otherCard = await watcherCard(workspaceFolder, [other.id], `plan_draft:${other.id}`);
  await new Promise((resolve) => setTimeout(resolve, 5));
  await updateTodo(dataDir, workspaceFolder, todo.id, { plan: { approvedAt: new Date().toISOString() } });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const after = await watcherCard(workspaceFolder, [todo.id], `fix_base:${todo.id}`);
  assert.equal(after.relations.planUnapprovedAtCreation, false);
  // A later approval write (e.g. a re-save) must not close a question raised after the first approval.
  await updateTodo(dataDir, workspaceFolder, todo.id, { plan: { approvedAt: future() } });
  await afterTodoPlanWrite({ dataDir, workspaceFolder, todoId: todo.id, markdownChanged: false });
  const swept = await sweepStaleDecisions({ dataDir, listWorkspaces: async () => [workspaceFolder] });
  assert.equal(swept.archived, 0);
  assert.equal((await getDecision(dataDir, after.id)).status, 'pending');
  assert.equal((await getDecision(dataDir, otherCard.id)).status, 'pending');
  const byTodo = await listPendingDecisionsByTodo(dataDir, workspaceFolder);
  assert.equal(byTodo[todo.id].id, after.id);
  assert.equal(byTodo[other.id].id, otherCard.id);
});

test('periodic worker archives a pre-approval card with plan_approved when approval bypassed the helper', async () => {
  const { workspaceFolder, todo } = await fixture();
  const question = await watcherCard(workspaceFolder, [todo.id], `plan_draft:${todo.id}`);
  // Compare logical timestamps even when the host clock has coarse resolution.
  const approvedAt = new Date(Date.parse(question.createdAt) + 1000).toISOString();
  await updateTodo(dataDir, workspaceFolder, todo.id, { plan: { approvedAt } });
  const { freshness } = await loadDecisionFreshness(dataDir, question);
  assert.equal(freshness.reason, 'plan_approved');
  assert.deepEqual(freshness.reasons[0], { code: 'plan_approved', todoId: todo.id });
  const first = await sweepStaleDecisions({ dataDir, listWorkspaces: async () => [workspaceFolder] });
  // A `plan_approval` card the Watcher adapter may have raised for the same wait is archived too.
  assert.ok(first.archived >= 1);
  for (const row of await listDecisions(dataDir, workspaceFolder, { includeStale: true })) assert.equal(row.staleReason, 'plan_approved');
  const stored = await getDecision(dataDir, question.id);
  assert.equal(stored.status, 'stale');
  assert.equal(stored.staleReason, 'plan_approved');
  assert.deepEqual(stored.archivedBy, { kind: 'periodic-worker' });
  const second = await sweepStaleDecisions({ dataDir, listWorkspaces: async () => [workspaceFolder] });
  assert.equal(second.archived, 0);
  assert.equal((await listPendingDecisionsByTodo(dataDir, workspaceFolder))[todo.id], undefined);
});

test('legacy cards: only a plan-only cycle origin makes a keyless card plan-bound', async () => {
  const { workspaceFolder, todo } = await fixture();
  const planCycle = `cycle-${randomUUID()}`;
  upsertWorkspaceWatcher(workspaceFolder, { cycleChats: [{ id: 'plan-chat', cycleId: planCycle, mode: 'plan' }] }, { dataDir });
  const legacy = (extra) => createDecision(dataDir, { workspaceFolder, kind: 'needs_human', title: 'Legacy',
    subject: { chatId: randomUUID(), todoIds: [todo.id], updatedAt: '1' }, options, dedupeKey: randomUUID(), ...extra });
  const fromPlanCycle = await legacy({ origin: { kind: 'watcher_report', cycleId: planCycle }, relations: { todoIds: [todo.id], cycleId: planCycle } });
  const fromOtherCycle = await legacy({ origin: { kind: 'watcher_report', cycleId: 'cycle-impl' }, relations: { todoIds: [todo.id], cycleId: 'cycle-impl' } });
  await new Promise((resolve) => setTimeout(resolve, 5));
  await updateTodo(dataDir, workspaceFolder, todo.id, { plan: { approvedAt: future() } });
  await afterTodoPlanWrite({ dataDir, workspaceFolder, todoId: todo.id, markdownChanged: false });
  assert.equal((await getDecision(dataDir, fromPlanCycle.id)).staleReason, 'plan_approved');
  assert.equal((await getDecision(dataDir, fromOtherCycle.id)).status, 'pending');
});

test('computeDecisionFreshness: plan_approved needs plan-bound cards, approval after creation and every gate open', () => {
  const createdAt = '2026-12-01T10:00:00.000Z';
  const card = { kind: 'needs_human', status: 'pending', createdAt, relations: { todoIds: ['a', 'b'], planUnapprovedAtCreation: true } };
  const todos = { a: { status: 'ready' }, b: { status: 'ready' } };
  const later = '2026-12-01T11:00:00.000Z';
  const gates = (a, b) => new Map([['a', { gated: true, approvedAt: a }], ['b', { gated: true, approvedAt: b }]]);
  assert.deepEqual(computeDecisionFreshness(card, { todos, planGates: gates(later, later) }).reasons.map((r) => r.code), ['plan_approved', 'plan_approved']);
  assert.equal(computeDecisionFreshness(card, { todos, planGates: gates(later, '') }).stale, false, 'one gate still closed');
  assert.equal(computeDecisionFreshness(card, { todos, planGates: gates(later, createdAt) }).stale, false, 'approved at creation');
  assert.equal(computeDecisionFreshness(card, { todos }).stale, false, 'no gate state passed');
  const after = { ...card, relations: { ...card.relations, planUnapprovedAtCreation: false } };
  assert.equal(computeDecisionFreshness(after, { todos, planGates: gates(later, later) }).stale, false, 'raised after approval');
  assert.equal(computeDecisionFreshness({ ...card, kind: 'question' }, { todos, planGates: gates(later, later) }).stale, false);
  // Feedback leaves: the chain approval of an ancestor does not open a gated todo.
  const feedback = new Map([['a', { gated: true, approvedAt: '', chainApprovedAt: later }], ['b', { gated: true, approvedAt: later }]]);
  assert.equal(computeDecisionFreshness(card, { todos, planGates: feedback }).stale, false);
  // Gate disabled: the chain approval written after the card still counts as the approval event.
  const ungated = new Map([['a', { gated: false, approvedAt: '', chainApprovedAt: later }], ['b', { gated: false, approvedAt: '', chainApprovedAt: '' }]]);
  assert.equal(computeDecisionFreshness(card, { todos, planGates: ungated }).reason, 'plan_approved');
});

test('(d) Watcher names the card when an approved leaf is held and the rest waits for plan approval', () => {
  const approved = { id: 'leaf-approved', status: 'ready', title: 'approved', updatedAt: 'u1', plan: { markdown: '# A', approvedAt: '2026-12-01T00:00:00.000Z' } };
  const waiting = { id: 'leaf-waiting', status: 'ready', title: 'waiting', updatedAt: 'u2', plan: { markdown: '# B' } };
  const ref = { id: 'dec-1', title: 'Approve the draft plan?', recommended: 'approve_plan', createdByChatId: 'cycle-chat' };
  // The draft of the waiting leaf was already requested, so it waits for a human instead of a new plan cycle.
  const watcher = { mode: 'autopilot', enabled: true, policy: { requirePlanApproval: true, cooldownMs: 0 }, planRequests: { [waiting.id]: '2026-12-01T00:00:00.000Z' } };
  const snapshot = (held) => ({
    items: [approved, waiting], readyLeaves: [approved, waiting], readyTodoIds: [approved.id, waiting.id], readyTodoCount: 2,
    pendingDecisionTodoIds: held ? [approved.id] : [], pendingDecisionsByTodo: held ? { [approved.id]: ref } : {},
  });
  const heldDecision = decideWorkspaceWatcherAction({ watcher, snapshot: snapshot(true), now: Date.now() });
  assert.equal(heldDecision.kind, 'wait_plan_approval');
  assert.equal(heldDecision.reason, 'awaiting_human_decision');
  assert.equal(heldDecision.pendingDecisionId, ref.id);
  assert.deepEqual(heldDecision.rejections.find((row) => row.id === approved.id), { id: approved.id, filter: 'awaiting_human_decision', pending_decision: ref });
  assert.equal(heldDecision.rejections.find((row) => row.id === waiting.id).filter, 'awaiting_plan_approval');
  // A genuinely closed gate with no card holding an approved leaf keeps the plan-approval reason.
  const waitDecision = decideWorkspaceWatcherAction({
    watcher, snapshot: { ...snapshot(false), items: [waiting], readyLeaves: [waiting], readyTodoIds: [waiting.id], readyTodoCount: 1 }, now: Date.now(),
  });
  assert.equal(waitDecision.reason, 'awaiting_plan_approval');
  assert.equal(waitDecision.pendingDecisionId, undefined);
});

import './helpers/isolated-data-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { makeTempDir } from './helpers/temp-dir.js';
import express from 'express';
import { ISOLATED_DATA_DIR as dataDir } from './helpers/isolated-data-dir.js';
import { setPassword, createSession, getCsrfTokenForSessionToken, AUTH_CSRF_HEADER, requireAuth } from '../lib/auth.js';
import { mintMcpIntegrationToken } from '../lib/mcp/mcp-integration-token.js';
import { createWidgetInstallation, createWidgetAccessToken } from '../lib/widget/widget-installations.ts';
import { addTodo, getTodo, updateTodo, getActiveTodosBackend, setTodosBackend, withTodoChangeNotificationsSuppressed } from '../lib/persist/todos-store.js';
import { upsertWorkspaceWatcher, getWorkspaceWatcher, mutateWorkspaceWatcherRow } from '../lib/persist/workspace-watchers-persist.js';
import { createDecision, changeDecision, getDecision, getDecisionHistorySummary, listPendingDecisions, closeDecisionStores } from '../lib/decisions/decision-store.js';
import { createWatcherHumanDecision } from '../lib/decisions/decision-request.js';
import { DECISION_SYNC_SUMMARY, syncDecisionCards } from '../lib/decisions/decision-adapters.js';
import { antiReflexFromSummary, evaluatePolicyUpgrades, readAutonomyState, writeAutonomyState } from '../lib/decisions/decision-autonomy.js';
import { registerDecisionsRoutes } from '../lib/routes/decisions-routes.js';
import { CretliApiClient } from '../lib/remote-api-client.js';
import { subscribeChatListUpdates, unsubscribeChatListUpdates } from '../lib/chat-list-updates.js';

const cwd = makeTempDir('cretli-decisions-');
setPassword('decision-test-password');
const session = createSession();
const agentSession = createSession({ agentSession: true });
const cookie = (token) => `cr_session=${encodeURIComponent(token)}`;
const humanHeaders = { cookie: cookie(session), [AUTH_CSRF_HEADER]: getCsrfTokenForSessionToken(session) };
const app = express();
app.use(express.json());
app.use(requireAuth);
const lease = { ms: 60_000 };
registerDecisionsRoutes(app, { dataDir, getCurrentCwd: () => cwd, get claimLeaseMs() { return lease.ms; } });
const server = await new Promise((resolve) => {
  const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await closeDecisionStores();
});
const base = `http://127.0.0.1:${server.address().port}`;
async function request(method, url, headers = {}, body) {
  const response = await fetch(base + url, {
    method, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() };
}
function payload(card, optionId = 'approve', extra = {}) {
  return { optionId, expectedRevision: card.revision, ...extra };
}

test('server classification cannot be lowered and timeout recommendation is refused', async () => {
  const options = [
    { id: 'approve', label: 'Approve', effect: 'Approve', risk: 'low', reversible: true },
    { id: 'reject', label: 'Reject', effect: 'Reject' },
  ];
  const input = { kind: 'plan_approval', risk: 'low', reversible: true, subject: { todoId: 'classification', updatedAt: '1' }, workspaceFolder: cwd,
    title: 'Plan', dedupeKey: 'classification', options };
  const card = await createDecision(dataDir, input);
  assert.equal(card.risk, 'high');
  assert.equal(card.humanOnly, true);
  assert.equal(card.reversible, false);
  assert.equal(card.options[0].risk, 'high');
  assert.equal(card.options[0].reversible, false);
  assert.equal((await createDecision(dataDir, input)).id, card.id);
  assert.equal((await listPendingDecisions(dataDir, cwd)).items.filter((item) => item.dedupeKey === 'classification').length, 1);
  const replacement = await createDecision(dataDir, { ...input, subject: { todoId: 'classification', updatedAt: '2' } });
  assert.notEqual(replacement.id, card.id);
  assert.equal((await listPendingDecisions(dataDir, cwd)).items.filter((item) => item.dedupeKey === 'classification').length, 1);
  for (const kind of ['plan_approval', 'integration', 'policy_upgrade', 'needs_human']) {
    await assert.rejects(() => createDecision(dataDir, { ...input, kind, dedupeKey: kind, onTimeout: 'recommended' }), /Recommended timeout/);
  }
});

test('decision read route accepts a symlink alias of its workspace and refuses another workspace', async () => {
  const alias = path.join(dataDir, `decision-workspace-alias-${randomUUID()}`);
  const otherWorkspace = makeTempDir('cretli-decisions-other-');
  fs.symlinkSync(cwd, alias, 'dir');
  const card = await createDecision(dataDir, {
    kind: 'question', workspaceFolder: cwd, subject: { chatId: 'route-symlink', updatedAt: '1' },
    title: 'Read through an alias', dedupeKey: `route-symlink:${randomUUID()}`,
    options: [{ id: 'a', label: 'A', effect: 'A' }, { id: 'b', label: 'B', effect: 'B' }],
  });
  const aliased = await request('GET', `/api/decisions/${card.id}?workspaceFolder=${encodeURIComponent(alias)}`, humanHeaders);
  assert.equal(aliased.status, 200);
  assert.equal(aliased.body.decision.id, card.id);
  const agentAliased = await request('GET', `/api/decisions/${card.id}?workspaceFolder=${encodeURIComponent(alias)}`, {
    cookie: cookie(agentSession),
  });
  assert.equal(agentAliased.status, 200);
  assert.equal(agentAliased.body.decision.id, card.id);

  const foreign = await request('GET', `/api/decisions/${card.id}?workspaceFolder=${encodeURIComponent(otherWorkspace)}`, humanHeaders);
  assert.equal(foreign.status, 404);
  const agentForeign = await request('GET', `/api/decisions/${card.id}?workspaceFolder=${encodeURIComponent(otherWorkspace)}`, {
    cookie: cookie(agentSession),
  });
  assert.equal(agentForeign.status, 404);

  const client = new CretliApiClient({ baseUrl: base });
  client.sessionCookie = cookie(agentSession);
  assert.equal((await client.decisionReadInWorkspace({ decisionId: card.id, workspaceFolder: alias })).decision.id, card.id);
  await assert.rejects(client.decisionReadInWorkspace({ decisionId: card.id, workspaceFolder: otherWorkspace }),
    (error) => error.code === 'OUT_OF_SCOPE');

  for (const [workspaceFolder, status] of [[alias, 200], [otherWorkspace, 404]]) {
    const events = await request('GET', `/api/decisions/${card.id}/events?workspaceFolder=${encodeURIComponent(workspaceFolder)}`, humanHeaders);
    assert.equal(events.status, status);
  }
});

test('human channel codes, stale CAS, and plan approval share the todo update path', async () => {
  const created = await addTodo(dataDir, cwd, { title: 'Review plan' });
  const todo = created.item;
  await updateTodo(dataDir, cwd, todo.id, { plan: { markdown: 'Approved plan', updatedAt: new Date().toISOString() } });
  const listed = await request('GET', '/api/decisions', humanHeaders);
  assert.equal(listed.status, 200);
  const card = listed.body.items.find((item) => item.subject.todoId === todo.id);
  assert.ok(card);
  assert.equal(card.kind, 'plan_approval');
  const id = card.id;
  const url = `/api/decisions/${id}`;
  assert.equal((await request('POST', url, {}, payload(card))).status, 401);
  assert.equal((await request('POST', url, { cookie: cookie(session) }, payload(card))).status, 403);
  assert.equal((await request('POST', url, { cookie: cookie(session), [AUTH_CSRF_HEADER]: 'wrong' }, payload(card))).status, 403);
  const mcp = mintMcpIntegrationToken({ sessionId: 'test', chatId: 'test', workspaceFolder: cwd, harness: 'test', incarnation: 'test' });
  assert.equal((await request('POST', url, { authorization: `Bearer ${mcp}` }, payload(card))).status, 403);
  const widget = createWidgetInstallation({ name: 'Decision test', workspaceFolder: cwd, workspaceFile: null, model: null,
    allowedOrigins: ['https://example.com'], permissions: [], enabled: true });
  const widgetToken = createWidgetAccessToken({ installationId: widget.id, origin: 'https://example.com', pageSessionId: 'test' });
  assert.equal((await request('POST', url, { authorization: `Bearer ${widgetToken}` }, payload(card))).status, 403);
  assert.equal((await request('POST', url, { cookie: cookie(agentSession), [AUTH_CSRF_HEADER]: getCsrfTokenForSessionToken(agentSession) }, payload(card))).status, 403);
  assert.equal((await request('POST', url, humanHeaders, payload(card, 'unknown'))).status, 400);
  const approved = await request('POST', url, humanHeaders, payload(card, 'approve', { decidedBy: { kind: 'agent' } }));
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.deepEqual(approved.body.decision.decidedBy, { kind: 'human-session' });
  assert.ok((await getTodo(dataDir, cwd, todo.id)).plan.approvedAt);
  assert.equal((await request('POST', url, humanHeaders, payload(card))).status, 409);
  const audit = fs.readFileSync(path.join(dataDir, 'approvals', 'decisions-audit.jsonl'), 'utf8');
  assert.match(audit, /"kind":"plan_approval"/);
  assert.equal(fs.existsSync(path.join(dataDir, 'approvals', 'approval-audit.jsonl')), false);

  const second = await addTodo(dataDir, cwd, { title: 'Stale plan' });
  await updateTodo(dataDir, cwd, second.item.id, { plan: { markdown: 'Draft', updatedAt: new Date().toISOString() } });
  const next = await request('GET', '/api/decisions', humanHeaders);
  const stale = next.body.items.find((item) => item.subject.todoId === second.item.id);
  assert.ok(stale);
  await updateTodo(dataDir, cwd, second.item.id, { body: 'Changed after card creation' });
  const conflict = await request('POST', `/api/decisions/${stale.id}`, humanHeaders, payload(stale));
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, 'CONFLICT');
  const afterStale = await request('GET', '/api/decisions', humanHeaders);
  assert.ok(!afterStale.body.items.some((item) => item.id === stale.id));
});

test('decisionsChanged carries revision to session websocket clients', async () => {
  const messages = [];
  const ws = { readyState: 1, bufferedAmount: 0, once() {}, send(message) { messages.push(JSON.parse(message)); } };
  subscribeChatListUpdates(ws, { kind: 'session' });
  try {
    await createDecision(dataDir, { kind: 'question', subject: { todoId: 'ws', updatedAt: '1' }, workspaceFolder: cwd,
      title: 'Question', dedupeKey: 'ws', options: [{ id: 'a', label: 'A', effect: 'A' }, { id: 'b', label: 'B', effect: 'B' }] });
    assert.ok(messages.some((message) => message.type === 'decisionsChanged' && Number.isSafeInteger(message.revision)));
  } finally { unsubscribeChatListUpdates(ws); }
});

test('integration card rejects through the existing integration service and becomes stale', async () => {
  const created = await addTodo(dataDir, cwd, { title: 'Integrate change', status: 'ready' });
  await updateTodo(dataDir, cwd, created.item.id, { status: 'doing', integration: { state: 'ready' } });
  const listed = await request('GET', '/api/decisions', humanHeaders);
  const card = listed.body.items.find((item) => item.subject.todoId === created.item.id && item.kind === 'integration');
  assert.ok(card);
  assert.deepEqual(card.options.map((option) => option.id), ['confirm', 'reject', 'no_code']);
  const resolved = await request('POST', `/api/decisions/${card.id}`, humanHeaders, payload(card, 'reject'));
  assert.equal(resolved.status, 200, JSON.stringify(resolved.body));
  const todo = await getTodo(dataDir, cwd, created.item.id);
  assert.equal(todo.status, 'ready');
  assert.equal(todo.integration.state, 'rejected');
  const current = await request('GET', '/api/decisions', humanHeaders);
  assert.ok(!current.body.items.some((item) => item.id === card.id));
});

test('no-code integration decision passes the human attestation through the service', async () => {
  const created = await addTodo(dataDir, cwd, { title: 'No code integration', status: 'ready' });
  const emptyPatch = path.join(cwd, 'empty-result.patch');
  fs.writeFileSync(emptyPatch, '');
  await updateTodo(dataDir, cwd, created.item.id, { status: 'done', integration: { state: 'ready', resultPath: emptyPatch } });
  const listed = await request('GET', '/api/decisions', humanHeaders);
  const card = listed.body.items.find((item) => item.subject.todoId === created.item.id && item.kind === 'integration');
  assert.ok(card);
  const result = await request('POST', `/api/decisions/${card.id}`, humanHeaders, payload(card, 'no_code'));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const todo = await getTodo(dataDir, cwd, created.item.id);
  assert.equal(todo.integration.changeScope, 'none');
  assert.equal(todo.integration.noCodeReason, 'No code changes required.');
});

test('rejecting a plan records the reason and waits for a new plan revision', async () => {
  const created = await addTodo(dataDir, cwd, { title: 'Revise plan' });
  await updateTodo(dataDir, cwd, created.item.id, { plan: { markdown: 'First draft', updatedAt: new Date().toISOString() } });
  const before = await request('GET', '/api/decisions', humanHeaders);
  const card = before.body.items.find((item) => item.subject.todoId === created.item.id);
  const rejected = await request('POST', `/api/decisions/${card.id}`, humanHeaders,
    { ...payload(card, 'reject'), reason: 'Please clarify rollback.' });
  assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
  const todo = await getTodo(dataDir, cwd, created.item.id);
  assert.equal(todo.plan.approvedAt, undefined);
  assert.ok(todo.changelog.some((event) => String(event.text).includes('Please clarify rollback.')));
  const unchanged = await request('GET', '/api/decisions', humanHeaders);
  assert.ok(!unchanged.body.items.some((item) => item.subject.todoId === created.item.id));
  await updateTodo(dataDir, cwd, created.item.id, { plan: { markdown: 'Second draft', updatedAt: new Date().toISOString() } });
  const revised = await request('GET', '/api/decisions', humanHeaders);
  assert.ok(revised.body.items.some((item) => item.subject.todoId === created.item.id));
});

test('todo change hook publishes a card without a decisions GET', async () => {
  const created = await addTodo(dataDir, cwd, { title: 'Hooked plan' });
  await updateTodo(dataDir, cwd, created.item.id, { plan: { markdown: 'Hook plan', updatedAt: new Date().toISOString() } });
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if ((await listPendingDecisions(dataDir, cwd)).items.some((item) => item.subject.todoId === created.item.id)) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail('todo change did not publish a decision card');
});

test('a chat-subject card survives todo adapter synchronization', async () => {
  const card = await createDecision(dataDir, { kind: 'question', subject: { chatId: 'chat-1', updatedAt: 'chat-rev-1' }, workspaceFolder: cwd,
    title: 'Choose', dedupeKey: 'chat-question', options: [{ id: 'a', label: 'A', effect: 'A' }, { id: 'b', label: 'B', effect: 'B' }] });
  const listed = await request('GET', '/api/decisions', humanHeaders);
  assert.ok(listed.body.items.some((item) => item.id === card.id));
});

test('cards live in the storage worker database and survive a worker restart', async () => {
  const card = await createDecision(dataDir, { kind: 'question', subject: { chatId: 'chat-persist', updatedAt: 'rev-1' }, workspaceFolder: cwd,
    title: 'Persist', dedupeKey: 'persist-question', options: [{ id: 'a', label: 'A', effect: 'A' }, { id: 'b', label: 'B', effect: 'B' }] });
  assert.ok(fs.existsSync(path.join(dataDir, 'decisions', 'decisions.sqlite')));
  assert.equal(fs.existsSync(path.join(dataDir, 'decisions', 'decisions.json')), false);
  await closeDecisionStores();
  const reopened = await listPendingDecisions(dataDir, cwd);
  assert.ok(reopened.items.some((item) => item.id === card.id));
  assert.ok(Number.isSafeInteger(reopened.revision) && reopened.revision > 0);
});

test('parallel POSTs on one card run the effect once and the losers get 409', async () => {
  const created = await addTodo(dataDir, cwd, { title: 'Race plan' });
  await updateTodo(dataDir, cwd, created.item.id, { plan: { markdown: 'Race', updatedAt: new Date().toISOString() } });
  const listed = await request('GET', '/api/decisions', humanHeaders);
  const card = listed.body.items.find((item) => item.subject.todoId === created.item.id);
  assert.ok(card);
  const polling = Promise.all(Array.from({ length: 4 }, () => request('GET', '/api/decisions', humanHeaders)));
  const results = await Promise.all(Array.from({ length: 5 }, () => request('POST', `/api/decisions/${card.id}`, humanHeaders, payload(card, 'reject', { reason: 'race-marker' }))));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409, 409, 409]);
  assert.ok((await polling).every((r) => r.status === 200));
  const fresh = await request('GET', '/api/decisions', humanHeaders);
  assert.ok(fresh.body.revision > listed.body.revision);
  assert.equal(fresh.body.items.some((item) => item.id === card.id), false);
  assert.equal((await request('GET', '/api/decisions?scope=all', { cookie: cookie(agentSession) })).status, 403);
  const todo = await getTodo(dataDir, cwd, created.item.id);
  assert.equal(todo.changelog.filter((event) => String(event.text).includes('race-marker')).length, 1);
});

test('a stale effect leaves the claim as stale', async () => {
  const { changeDecision, listDecisions } = await import('../lib/decisions/decision-store.js');
  const orphan = await createDecision(dataDir, { kind: 'question', subject: { todoId: 'missing-todo', updatedAt: 'c1' }, workspaceFolder: cwd,
    title: 'Claim', dedupeKey: 'claim-question', options: [{ id: 'a', label: 'A', effect: 'A' }, { id: 'b', label: 'B', effect: 'B' }] });
  // A missing todo makes the effect stale and must release the claim.
  const refused = await request('POST', `/api/decisions/${orphan.id}`, humanHeaders, payload(orphan, 'a'));
  assert.equal(refused.status, 409);
  assert.equal((await listDecisions(dataDir, cwd, { includeStale: true })).find((item) => item.id === orphan.id).status, 'stale');
  // The default list leaves closed history out (reply budget of the storage worker).
  assert.equal((await listDecisions(dataDir, cwd)).some((item) => item.id === orphan.id), false);

});

test('an active claim survives GET sync and a worker restart; only an explicit human reopen after the lease releases it', async () => {
  const { changeDecision, listDecisions } = await import('../lib/decisions/decision-store.js');
  const created = await addTodo(dataDir, cwd, { title: 'Stranded claim plan' });
  await updateTodo(dataDir, cwd, created.item.id, { plan: { markdown: 'Strand', updatedAt: new Date().toISOString() } });
  const card = (await request('GET', '/api/decisions', humanHeaders)).body.items.find((item) => item.subject.todoId === created.item.id);
  const claimed = await changeDecision(dataDir, card.id, card.revision, 'deciding', { claimedAt: new Date().toISOString() });
  assert.equal(claimed.status, 'deciding');
  const status = async () => (await listDecisions(dataDir, cwd)).find((item) => item.id === card.id).status;
  // Concurrent GETs while the effect would be running must not touch the claim.
  await Promise.all([1, 2, 3].map(() => request('GET', '/api/decisions', humanHeaders)));
  assert.equal(await status(), 'deciding');
  // The claim is persistent: a different server process (modelled by a fresh worker) sees it and does not reset it.
  await closeDecisionStores();
  await request('GET', '/api/decisions', humanHeaders);
  assert.equal(await status(), 'deciding');
  const reopen = (headers = humanHeaders) => request('POST', `/api/decisions/${card.id}/reopen`, headers, { expectedRevision: claimed.revision });
  assert.equal((await reopen({})).status, 401);
  assert.equal((await reopen({ cookie: cookie(agentSession), [AUTH_CSRF_HEADER]: getCsrfTokenForSessionToken(agentSession) })).status, 403);
  assert.equal((await reopen()).status, 409, 'still inside the lease');
  lease.ms = 0;
  try {
    const reopened = await reopen();
    assert.equal(reopened.status, 200, JSON.stringify(reopened.body));
  } finally { lease.ms = 60_000; }
  assert.equal(await status(), 'pending');
});

test('needs_human choices and Other answer reach the source chat as readable notices', async () => {
  const { randomUUID } = await import('node:crypto');
  const { createWatcherHumanDecision } = await import('../lib/decisions/decision-request.js');
  const { loadChatHistory } = await import('../lib/persist/chat-history-service.js');
  const chatId = randomUUID();
  for (const other of [false, true]) {
    const { decision } = await createWatcherHumanDecision(dataDir, cwd, {
      chatId, reportId: randomUUID(), cycleId: randomUUID(), todoIds: ['leaf'], message: 'Choose next step',
      options: [{ id: 'retry', label: 'Retry', effect: 'Retry task' }, { id: 'defer', label: 'Defer', effect: 'Postpone task' }],
      recommended: 'retry', why: 'Retry may recover the task.',
    });
    const answer = await request('POST', `/api/decisions/${decision.id}`, humanHeaders,
      payload(decision, other ? '__other__' : 'retry', { reason: other ? 'Use another approach' : '' }));
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(answer.body.decision.response.optionId, other ? '__other__' : 'retry');
    const history = await loadChatHistory(chatId);
    const notice = JSON.parse(history.events.at(-1).rec.payload);
    assert.equal(notice.action, 'decision_response');
    assert.ok(notice.text.includes(other ? 'Use another approach' : 'Retry'), notice.text);
    assert.ok(!notice.text.trim().startsWith('{'), 'notice is prose, not raw JSON');
    const response = answer.body.decision.response;
    assert.equal(response.decisionId, decision.id);
    assert.deepEqual(response.todoIds, ['leaf']);
    assert.equal(response.text, other ? 'Use another approach' : '');
  }
});

test('agent HTTP request creates and reads its own card, but cannot resolve it or spoof the source chat', async () => {
  const chatId = 'agent-request-source';
  const token = mintMcpIntegrationToken({ sessionId: 'decision-request', chatId, workspaceFolder: cwd, harness: 'test', incarnation: 'request' });
  const headers = { authorization: `Bearer ${token}` };
  const body = { workspaceFolder: cwd, chatId: 'spoofed', idempotencyKey: 'http-request', title: 'Choose next step',
    options: [{ label: 'Retry', effect: 'Retry task' }, { label: 'Defer', effect: 'Postpone task' }],
    recommended: 'option_1', why: 'Retry may recover the task.' };
  const created = await request('POST', '/api/decisions/request', headers, body);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.decision.subject.chatId, chatId);
  assert.equal(created.body.decision.status, 'pending');
  const read = await request('POST', '/api/decisions/request', headers, { workspaceFolder: cwd, decisionId: created.body.decision.id, waitMs: 10 });
  assert.equal(read.status, 200);
  assert.equal(read.body.pending, true);
  assert.equal((await request('POST', `/api/decisions/${created.body.decision.id}`, headers, payload(created.body.decision, 'option_1'))).status, 403);
  for (const kind of ['plan_approval', 'integration', 'policy_upgrade']) {
    assert.equal((await request('POST', '/api/decisions/request', headers, { ...body, kind, onTimeout: 'recommended' })).status, 400);
  }
});

test('GET /api/decisions/metrics returns median, agreement and 7 daily counts', async () => {
  const result = await request('GET', '/api/decisions/metrics', humanHeaders);
  assert.equal(result.status, 200);
  assert.equal(result.body.metrics.cardsPerDay.length, 7);
  assert.ok('medianTimeToDecisionMs' in result.body.metrics && 'recommendationAgreement' in result.body.metrics);
  assert.ok(Array.isArray(result.body.stats));
});

test('policy writes and undo need a human session', async () => {
  assert.equal((await request('PUT', '/api/decisions/policy', { cookie: cookie(agentSession) }, { dailyGestureLimit: 1 })).status, 403);
  assert.equal((await request('POST', '/api/decisions/x/undo', { cookie: cookie(agentSession) }, {})).status, 403);
});

async function planCard(title) {
  const created = await addTodo(dataDir, cwd, { title });
  await updateTodo(dataDir, cwd, created.item.id, { plan: { markdown: title, updatedAt: new Date().toISOString() } });
  const listed = await request('GET', '/api/decisions', humanHeaders);
  return listed.body.items.find((item) => item.subject.todoId === created.item.id);
}

test('concurrent resolves cannot exceed the daily gesture cap or skip a control card', async () => {
  const original = (await request('GET', '/api/decisions/policy', humanHeaders)).body.policy;
  try {
    // Boundary: exactly one gesture left, two gestures race.
    const history = (await request('GET', '/api/decisions/history', humanHeaders)).body.items;
    const used = history.filter((c) => c.decisionMeta?.gesture === true).length;
    await request('PUT', '/api/decisions/policy', humanHeaders, { dailyGestureLimit: used + 1, controlEvery: 1000 });
    const [a, b] = [await planCard('Gesture A'), await planCard('Gesture B')];
    const results = await Promise.all([a, b].map((c) => request('POST', `/api/decisions/${c.id}`, humanHeaders, payload(c, 'reject', { gesture: true }))));
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 429]);
    // Boundary: the next human decision is a control card; only the request that opened the details may take it.
    const humanCount = (await request('GET', '/api/decisions/history', humanHeaders)).body.items.filter((c) => c.decidedBy?.kind === 'human-session').length;
    await request('PUT', '/api/decisions/policy', humanHeaders, { dailyGestureLimit: 1000, controlEvery: humanCount + 1 });
    const [c, d] = [await planCard('Control C'), await planCard('Control D')];
    const first = request('POST', `/api/decisions/${c.id}`, humanHeaders, payload(c, 'reject', { detailsOpened: true }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = request('POST', `/api/decisions/${d.id}`, humanHeaders, payload(d, 'reject', { detailsOpened: false }));
    assert.deepEqual([(await first).status, (await second).status], [200, 200]);
  } finally {
    await request('PUT', '/api/decisions/policy', humanHeaders, original);
  }
});

test('parallel review polls return the oldest local triage card and consistent counts', async () => {
  const create = (workspaceFolder) => createDecision(dataDir, {
    kind: 'triage_proposal', workspaceFolder, subject: { findingId: randomUUID(), updatedAt: '1' },
    title: 'Review', dedupeKey: randomUUID(),
    options: [{ id: 'a', label: 'A', effect: 'A' }, { id: 'b', label: 'B', effect: 'B' }],
  });
  await create(makeTempDir('cretli-other-review-'));
  const oldest = await create(cwd);
  await create(cwd);
  const responses = await Promise.all(Array.from({ length: 3 }, () => request('GET', '/api/decisions?review=1', humanHeaders)));
  for (const { body } of responses) {
    assert.deepEqual(body.review, { headId: oldest.id, pending: 2 });
    assert.deepEqual(body.items.map((row) => row.id), [oldest.id]);
  }
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/**
 * Intercepts storage worker requests on `Worker.prototype.postMessage` until `restore()` is called,
 * providing both a per-workspace `decisions.summary` read counter and deterministic reply barriers.
 */
function instrumentWorkerQueries(targetWorkspace) {
  const origPostMessage = Worker.prototype.postMessage;
  let summaryReads = 0;
  const waiters = [];
  Worker.prototype.postMessage = function wrappedPostMessage(message, ...rest) {
    if (message && message.type === 'request') {
      let payload = null;
      try { payload = typeof message.payloadJson === 'string' ? JSON.parse(message.payloadJson) : null; } catch { /* ignore */ }
      if (message.kind === 'query' && message.name === 'decisions.summary'
        && (!targetWorkspace || payload?.workspaceFolder === targetWorkspace)) {
        summaryReads += 1;
      }
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const waiter = waiters[i];
        if (!waiter.predicate(message, payload)) continue;
        waiters.splice(i, 1);
        const onMessage = (reply) => {
          if (reply?.id !== message.id) return;
          this.off('message', onMessage);
          setImmediate(() => waiter.resolve({ message, payload, reply }));
        };
        this.on('message', onMessage);
      }
    }
    return origPostMessage.call(this, message, ...rest);
  };
  return {
    getSummaryReads: () => summaryReads,
    resetSummaryReads: () => { summaryReads = 0; },
    waitForReply: (predicate) => new Promise((resolve) => { waiters.push({ predicate, resolve }); }),
    restore: () => { Worker.prototype.postMessage = origPostMessage; },
  };
}

test('F2-ROUTE-BARRIER: overlapping POST /continuation/retry and GET /api/decisions reconcile apply once (saved and after failure)', async () => {
  const ws = makeTempDir('cretli-decisions-f2-route-');
  const qs = `?workspaceFolder=${encodeURIComponent(ws)}`;
  const contOptions = [
    { id: 'go', label: 'Go on', effect: 'Resume the task', continuation: 'resume' },
    { id: 'park', label: 'Park', effect: 'Defer the task', continuation: 'defer' },
  ];
  const makeDecidedCard = async (title, blockerKey) => {
    const todo = (await withTodoChangeNotificationsSuppressed(() => addTodo(dataDir, ws, { title, status: 'idea' }))).item;
    await withTodoChangeNotificationsSuppressed(() => updateTodo(dataDir, ws, todo.id, { blockedReason: `needs_human: ${title}` }));
    upsertWorkspaceWatcher(ws, { mode: 'autopilot' }, { dataDir });
    mutateWorkspaceWatcherRow(ws, () => ({
      blockedBackoff: { [todo.id]: { count: 2, until: new Date(Date.now() + 60_000).toISOString() } },
      failures: { [todo.id]: 2 },
    }), { dataDir });
    const card = (await createWatcherHumanDecision(dataDir, ws, {
      chatId: `chat-${blockerKey}`, cycleId: `cycle-${randomUUID()}`, reportId: `r-${randomUUID()}`, todoIds: [todo.id],
      message: 'blocked', options: contOptions, recommended: 'go', why: 'because', blockerKey, question: `Question ${title}?`,
    })).decision;
    const claimed = await changeDecision(dataDir, card.id, card.revision, 'deciding');
    const decided = await changeDecision(dataDir, card.id, claimed.revision, 'decided', {
      optionId: 'go',
      decidedAt: new Date().toISOString(),
      decidedBy: { kind: 'human-session' },
      continuation: {
        status: 'saved', intent: 'resume', todoIds: card.relations.todoIds, scopeVersion: card.relations.scopeVersion,
        answer: { optionId: 'go', label: 'Go on', effect: 'Resume the task', text: '' },
      },
    }, 'deciding');
    return { todo, card: decided };
  };

  // Part 1: GET reconcile holds the barrier on a `saved` continuation while POST /continuation/retry overlaps.
  const first = await makeDecidedCard('Route overlap saved', 'f2-route-saved');
  const entered1 = deferred();
  const release1 = deferred();
  let calls1 = 0;
  const previousBackend = getActiveTodosBackend();
  const spy = instrumentWorkerQueries(ws);
  setTodosBackend({
    ...previousBackend,
    async updateTodo(dir, folder, id, patch) {
      if (folder === ws && id === first.todo.id && patch?.status === 'ready') {
        calls1 += 1;
        entered1.resolve();
        await release1.promise;
      }
      return previousBackend.updateTodo(dir, folder, id, patch);
    },
  });
  try {
    const getPromise = request('GET', `/api/decisions${qs}`, humanHeaders);
    await entered1.promise;
    const retrySawCard = spy.waitForReply((msg, p) => msg.name === 'decisions.get' && p?.id === first.card.id);
    const retryPromise = request('POST', `/api/decisions/${first.card.id}/continuation/retry${qs}`, humanHeaders, {});
    await retrySawCard;
    release1.resolve();
    const [getRes, retryRes] = await Promise.all([getPromise, retryPromise]);
    assert.equal(getRes.status, 200);
    assert.equal(retryRes.status, 200);
    assert.equal(retryRes.body.decision.continuationState.status, 'waiting');
    assert.equal(calls1, 1);
  } finally {
    release1.resolve();
    setTodosBackend(previousBackend);
  }
  const todo1 = await getTodo(dataDir, ws, first.todo.id);
  assert.equal(todo1.status, 'ready');
  assert.equal(todo1.blockedReason ?? null, null);
  assert.equal((todo1.changelog || []).filter((e) => String(e.text || '').includes(`Resumed by human decision ${first.card.id}.`)).length, 1);
  assert.equal(getWorkspaceWatcher(ws, { dataDir }).blockedBackoff?.[first.todo.id], undefined);
  assert.equal((await getDecision(dataDir, first.card.id)).continuation.status, 'waiting');
  const events1 = await request('GET', `/api/decisions/${first.card.id}/events${qs}`, humanHeaders);
  assert.equal(events1.status, 200);
  assert.equal(events1.body.items.filter((e) => e.type === 'continuation_waiting').length, 1);

  // Part 2: after an earlier failure (`failed`), POST /continuation/retry holds the barrier while GET reconcile overlaps.
  const second = await makeDecidedCard('Route overlap after failure', 'f2-route-failed');
  let failOnce = true;
  let calls2 = 0;
  const entered2 = deferred();
  const release2 = deferred();
  setTodosBackend({
    ...previousBackend,
    async updateTodo(dir, folder, id, patch) {
      if (folder === ws && id === second.todo.id && patch?.status === 'ready') {
        calls2 += 1;
        if (failOnce) {
          failOnce = false;
          throw new Error('simulated route retry failure');
        }
        entered2.resolve();
        await release2.promise;
      }
      return previousBackend.updateTodo(dir, folder, id, patch);
    },
  });
  try {
    const failedRes = await request('POST', `/api/decisions/${second.card.id}/continuation/retry${qs}`, humanHeaders, {});
    assert.equal(failedRes.status, 200);
    assert.equal(failedRes.body.decision.continuationState.status, 'failed');
    assert.equal((await getTodo(dataDir, ws, second.todo.id)).status, 'idea');

    const retryPromise = request('POST', `/api/decisions/${second.card.id}/continuation/retry${qs}`, humanHeaders, {});
    await entered2.promise;
    const reconcileRead = spy.waitForReply(
      (msg, p) => msg.name === 'decisions.list' && p?.workspaceFolder === ws && p?.status === 'decided',
    );
    const getPromise = request('GET', `/api/decisions${qs}`, humanHeaders);
    await reconcileRead;
    release2.resolve();
    const [retryRes, getRes] = await Promise.all([retryPromise, getPromise]);
    assert.equal(retryRes.status, 200);
    assert.equal(getRes.status, 200);
    assert.equal(retryRes.body.decision.continuationState.status, 'waiting');
    assert.equal(calls2, 2);
  } finally {
    release2.resolve();
    spy.restore();
    setTodosBackend(previousBackend);
  }
  const todo2 = await getTodo(dataDir, ws, second.todo.id);
  assert.equal(todo2.status, 'ready');
  assert.equal(todo2.blockedReason ?? null, null);
  assert.equal((todo2.changelog || []).filter((e) => String(e.text || '').includes(`Resumed by human decision ${second.card.id}.`)).length, 1);
  assert.equal(getWorkspaceWatcher(ws, { dataDir }).blockedBackoff?.[second.todo.id], undefined);
  assert.equal((await getDecision(dataDir, second.card.id)).continuation.status, 'waiting');
  const events2 = await request('GET', `/api/decisions/${second.card.id}/events${qs}`, humanHeaders);
  assert.equal(events2.status, 200);
  assert.equal(events2.body.items.filter((e) => e.type === 'continuation_failed').length, 1);
  assert.equal(events2.body.items.filter((e) => e.type === 'continuation_waiting').length, 1);
});

test('F2-SYNC-SUMMARY: DECISION_SYNC_SUMMARY avoids repeat reads when unchanged and refreshes on revision, auto-decision, or streak reset', async () => {
  const ws = makeTempDir('cretli-decisions-summary-reuse-');
  const qs = `?workspaceFolder=${encodeURIComponent(ws)}`;
  const originalAutonomy = readAutonomyState(dataDir);
  const opts = [{ id: 'yes', label: 'Yes', effect: 'Yes', risk: 'low', reversible: true }, { id: 'no', label: 'No', effect: 'No' }];
  const spy = instrumentWorkerQueries(ws);

  try {
    writeAutonomyState(dataDir, {
      policy: { ...originalAutonomy.policy, upgradeThreshold: 5, dailyGestureLimit: 20, controlEvery: 5, autoDecideKinds: [] },
      streakResetAt: {},
    });
    // Seed 2 human-decided scout_finding cards (one gesture today) and 1 pending question card.
    for (let i = 0; i < 2; i += 1) {
      const c = await createDecision(dataDir, {
        kind: 'scout_finding', workspaceFolder: ws, title: `Decided ${i}`,
        subject: { findingId: `sf-${i}`, updatedAt: '1' }, dedupeKey: `sf-${i}`, options: opts, recommended: 'yes',
      });
      const claimed = await changeDecision(dataDir, c.id, c.revision, 'deciding', {});
      await changeDecision(dataDir, c.id, claimed.revision, 'decided', {
        optionId: 'yes', decidedAt: new Date().toISOString(), decidedBy: { kind: 'human-session' },
        decisionMeta: { gesture: i === 0, detailsOpened: true },
      }, 'deciding');
    }
    const openQuestion = await createDecision(dataDir, {
      kind: 'question', workspaceFolder: ws, title: 'Open Q',
      subject: { chatId: `q-chat-${randomUUID()}`, updatedAt: '1' }, dedupeKey: `q-${randomUUID()}`, options: opts, recommended: 'yes',
    });

    // 1. Adapter + evaluatePolicyUpgrades: unchanged revision & streakResetAt => 1 summary read total, non-enumerable symbol.
    spy.resetSummaryReads();
    const synced = await syncDecisionCards(dataDir, ws);
    assert.equal(spy.getSummaryReads(), 1);
    assert.ok(synced[DECISION_SYNC_SUMMARY]);
    assert.equal(synced[DECISION_SYNC_SUMMARY].summary.revision, synced.revision);
    assert.equal(Object.prototype.propertyIsEnumerable.call(synced, DECISION_SYNC_SUMMARY), false);
    const evaluated = await evaluatePolicyUpgrades(dataDir, ws, { preloadedSummary: synced[DECISION_SYNC_SUMMARY] });
    assert.equal(spy.getSummaryReads(), 1, 'evaluatePolicyUpgrades must reuse DECISION_SYNC_SUMMARY without a second read');
    const independent1 = await getDecisionHistorySummary(dataDir, ws, { since: readAutonomyState(dataDir).streakResetAt });
    assert.equal(evaluated.summary.revision, independent1.revision);
    assert.equal(evaluated.summary.humanDecided, independent1.humanDecided);
    assert.equal(evaluated.summary.gesturesToday, independent1.gesturesToday);
    assert.deepEqual(evaluated.summary.streaks, independent1.streaks);

    // 2. Route GET /api/decisions: 1 summary read per unchanged request, API contract preserved.
    spy.resetSummaryReads();
    const get1 = await request('GET', `/api/decisions${qs}`, humanHeaders);
    assert.equal(get1.status, 200);
    assert.equal(spy.getSummaryReads(), 1, 'GET /api/decisions must reuse DECISION_SYNC_SUMMARY on unchanged revision and streakResetAt');
    assert.deepEqual(Object.keys(get1.body).sort(), ['autonomy', 'items', 'revision']);
    assert.deepEqual(get1.body.autonomy, antiReflexFromSummary(independent1, readAutonomyState(dataDir).policy));
    assert.equal(get1.body.revision, independent1.revision);
    assert.ok(get1.body.items.some((item) => item.id === openQuestion.id));

    spy.resetSummaryReads();
    const get2 = await request('GET', `/api/decisions${qs}`, humanHeaders);
    assert.equal(get2.status, 200);
    assert.equal(spy.getSummaryReads(), 1);
    assert.deepEqual(get2.body.autonomy, get1.body.autonomy);
    assert.equal(get2.body.revision, get1.body.revision);

    // 3. Revision change during sync (new plan_approval card created): DECISION_SYNC_SUMMARY omitted, route re-reads fresh summary.
    const planTodo = (await withTodoChangeNotificationsSuppressed(() => addTodo(dataDir, ws, { title: 'Plan rev bump' }))).item;
    await withTodoChangeNotificationsSuppressed(() => updateTodo(dataDir, ws, planTodo.id, {
      plan: { markdown: 'Draft v1', updatedAt: new Date().toISOString() },
    }));
    spy.resetSummaryReads();
    const syncedWithWrite = await syncDecisionCards(dataDir, ws);
    assert.equal(syncedWithWrite[DECISION_SYNC_SUMMARY], undefined, 'sync must not attach stale summary after writing cards');
    assert.equal(spy.getSummaryReads(), 1);

    const planTodo2 = (await withTodoChangeNotificationsSuppressed(() => addTodo(dataDir, ws, { title: 'Plan rev bump 2' }))).item;
    await withTodoChangeNotificationsSuppressed(() => updateTodo(dataDir, ws, planTodo2.id, {
      plan: { markdown: 'Draft v2', updatedAt: new Date().toISOString() },
    }));
    spy.resetSummaryReads();
    const afterRevChange = await request('GET', `/api/decisions${qs}`, humanHeaders);
    assert.equal(afterRevChange.status, 200);
    assert.equal(spy.getSummaryReads(), 2, 'GET /api/decisions must perform a fresh summary read when sync bumped revision');
    const independentAfterRev = await getDecisionHistorySummary(dataDir, ws, { since: readAutonomyState(dataDir).streakResetAt });
    const pendingAfterRev = await listPendingDecisions(dataDir, ws);
    assert.equal(afterRevChange.body.revision, pendingAfterRev.revision);
    assert.deepEqual(afterRevChange.body.autonomy, antiReflexFromSummary(independentAfterRev, readAutonomyState(dataDir).policy));

    // Also verify freshness after a human resolve (gesture) bumps revision and updates anti-reflex counts.
    const resolved = await request('POST', `/api/decisions/${openQuestion.id}${qs}`, humanHeaders,
      payload(openQuestion, 'yes', { gesture: true, detailsOpened: true }));
    assert.equal(resolved.status, 200);
    spy.resetSummaryReads();
    const afterResolve = await request('GET', `/api/decisions${qs}`, humanHeaders);
    assert.equal(afterResolve.status, 200);
    assert.equal(spy.getSummaryReads(), 1);
    const independentAfterResolve = await getDecisionHistorySummary(dataDir, ws, { since: readAutonomyState(dataDir).streakResetAt });
    assert.equal(afterResolve.body.revision, independentAfterResolve.revision);
    assert.equal(afterResolve.body.autonomy.gesturesLeft, get1.body.autonomy.gesturesLeft - 1);
    assert.deepEqual(afterResolve.body.autonomy, antiReflexFromSummary(independentAfterResolve, readAutonomyState(dataDir).policy));

    // 4a. Successful automatic decision during GET /api/decisions invalidates preloaded summary and returns fresh state.
    writeAutonomyState(dataDir, {
      policy: { ...readAutonomyState(dataDir).policy, autoDecideKinds: ['question'] },
      streakResetAt: {},
    });
    const autoBase = await createDecision(dataDir, {
      kind: 'question', workspaceFolder: ws, title: 'Auto low risk',
      subject: { chatId: `auto-chat-${randomUUID()}`, updatedAt: '1' }, dedupeKey: `auto-ok-${randomUUID()}`, options: opts, recommended: 'yes',
    });
    await changeDecision(dataDir, autoBase.id, autoBase.revision, 'pending', {
      risk: 'low', reversible: true, humanOnly: false,
      options: [{ id: 'yes', label: 'Yes', effect: 'Yes', risk: 'low', reversible: true }, { id: 'no', label: 'No', effect: 'No', risk: 'low', reversible: true }],
    });
    spy.resetSummaryReads();
    const afterAuto = await request('GET', `/api/decisions${qs}`, humanHeaders);
    assert.equal(afterAuto.status, 200);
    assert.equal(spy.getSummaryReads(), 2, 'auto-decision must discard preloaded summary and trigger a fresh read');
    assert.equal(afterAuto.body.items.some((item) => item.id === autoBase.id), false);
    const storedAuto = await getDecision(dataDir, autoBase.id);
    assert.equal(storedAuto.status, 'decided');
    assert.equal(storedAuto.decidedBy.kind, 'auto');
    const independentAfterAuto = await getDecisionHistorySummary(dataDir, ws, { since: readAutonomyState(dataDir).streakResetAt });
    assert.equal(afterAuto.body.revision, independentAfterAuto.revision);
    assert.deepEqual(afterAuto.body.autonomy, antiReflexFromSummary(independentAfterAuto, readAutonomyState(dataDir).policy));

    // 4b. Failed automatic decision (reverted deciding -> pending) also bumps store & card revision; GET must return fresh state.
    const autoFailChat = await createDecision(dataDir, {
      kind: 'question', workspaceFolder: ws, title: 'Auto fail chat',
      subject: { chatId: `auto-fail-chat-${randomUUID()}`, updatedAt: '1' }, dedupeKey: `auto-fail-chat-${randomUUID()}`, options: opts, recommended: 'yes',
    });
    await changeDecision(dataDir, autoFailChat.id, autoFailChat.revision, 'pending', {
      risk: 'low', reversible: true, humanOnly: false,
      options: [{ id: 'yes', label: 'Yes', effect: 'Yes', risk: 'low', reversible: true }, { id: 'no', label: 'No', effect: 'No', risk: 'low', reversible: true }],
    });
    const { setChatHistoryAdapterForTests } = await import('../lib/persist/chat-history-service.js');
    setChatHistoryAdapterForTests({ backendKind: 'test', appendChatNotice: async () => { throw new Error('chat backend down'); } });
    let afterFailedAuto;
    try {
      spy.resetSummaryReads();
      afterFailedAuto = await request('GET', `/api/decisions${qs}`, humanHeaders);
    } finally {
      setChatHistoryAdapterForTests(null);
    }
    assert.equal(afterFailedAuto.status, 200);
    const independentAfterFailedAuto = await listPendingDecisions(dataDir, ws);
    const storedFailedAuto = await getDecision(dataDir, autoFailChat.id);
    assert.equal(storedFailedAuto.status, 'pending');
    assert.equal(afterFailedAuto.body.revision, independentAfterFailedAuto.revision, 'GET must return fresh store revision after a reverted auto-decision');
    const returnedFailedCard = afterFailedAuto.body.items.find((item) => item.id === autoFailChat.id);
    assert.ok(returnedFailedCard);
    assert.equal(returnedFailedCard.revision, storedFailedAuto.revision, 'GET must return fresh card revision after a reverted auto-decision');
    assert.equal(spy.getSummaryReads(), 2, 'reverted auto-decision must invalidate preloaded summary');

    // 5. streakResetAt reset invalidates DECISION_SYNC_SUMMARY (both adapter and mid-request route).
    writeAutonomyState(dataDir, {
      policy: { ...readAutonomyState(dataDir).policy, upgradeThreshold: 2, autoDecideKinds: [] },
      streakResetAt: {},
    });
    const syncedBeforeReset = await syncDecisionCards(dataDir, ws);
    assert.equal(syncedBeforeReset[DECISION_SYNC_SUMMARY].summary.streaks.scout_finding, 2);
    const resetIso = new Date(Date.now() + 60_000).toISOString();
    writeAutonomyState(dataDir, {
      policy: readAutonomyState(dataDir).policy,
      streakResetAt: { scout_finding: resetIso },
    });
    spy.resetSummaryReads();
    const afterResetEval = await evaluatePolicyUpgrades(dataDir, ws, { preloadedSummary: syncedBeforeReset[DECISION_SYNC_SUMMARY] });
    assert.equal(spy.getSummaryReads(), 1, 'streakResetAt change must reject preloadedSummary and re-read');
    assert.deepEqual(afterResetEval.created, []);
    const independentAfterReset = await getDecisionHistorySummary(dataDir, ws, { since: readAutonomyState(dataDir).streakResetAt });
    assert.equal(afterResetEval.summary.streaks.scout_finding, 0);
    assert.deepEqual(afterResetEval.summary.streaks, independentAfterReset.streaks);

    // Mid-request streakResetAt change between syncDecisionCards and evaluatePolicyUpgrades on GET /api/decisions.
    writeAutonomyState(dataDir, {
      policy: { ...readAutonomyState(dataDir).policy, upgradeThreshold: 2, autoDecideKinds: [] },
      streakResetAt: {},
    });
    const resetApp = express();
    resetApp.use(express.json());
    resetApp.use(requireAuth);
    registerDecisionsRoutes(resetApp, {
      dataDir,
      getCurrentCwd: () => ws,
      // A new server replays unsettled effects on its first request. Earlier tests closed the stores, which stops
      // the main server's runner, so their answers are still unsettled here and a replay would bump the shared
      // store revision between the response and the read below.
      decisionEffects: { replayPending: async () => 0, stop() {}, idle: async () => {}, isRunning: () => false },
      syncDecisionCards: async (dir, folder) => {
        const res = await syncDecisionCards(dir, folder);
        writeAutonomyState(dir, {
          policy: readAutonomyState(dir).policy,
          streakResetAt: { scout_finding: resetIso },
        });
        return res;
      },
    });
    const resetServer = await new Promise((resolve) => { const s = resetApp.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
      spy.resetSummaryReads();
      const response = await fetch(`http://127.0.0.1:${resetServer.address().port}/api/decisions${qs}`, { headers: humanHeaders });
      const body = await response.json();
      assert.equal(response.status, 200);
      assert.equal(spy.getSummaryReads(), 2, 'mid-request streakResetAt reset must force a fresh summary read');
      assert.equal(body.items.some((item) => item.kind === 'policy_upgrade' && item.subject?.findingId === 'scout_finding'), false);
      const independentMidReset = await getDecisionHistorySummary(dataDir, ws, { since: readAutonomyState(dataDir).streakResetAt });
      assert.equal(body.revision, independentMidReset.revision);
      assert.deepEqual(body.autonomy, antiReflexFromSummary(independentMidReset, readAutonomyState(dataDir).policy));
    } finally {
      await new Promise((resolve) => resetServer.close(resolve));
    }
  } finally {
    spy.restore();
    writeAutonomyState(dataDir, originalAutonomy);
  }
});

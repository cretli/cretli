import { removeIsolatedDataDir } from './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import express from 'express';
import { bumpChatHistoryRevision, clearChatHistoryRevision } from '../lib/persist/chat-history-revisions.js';
import { appendChatHistoryEvents, deleteChatHistory } from '../lib/persist/chat-history-persist.js';
import {
  addChatAsync,
  deleteChatAsync,
  markChatReadStateAsync,
  updateChatAsync,
} from '../lib/persist/chats-persist.js';
import {
  __resetAgentPresenceHooksForTest,
  setBrowserConsentPending,
} from '../lib/agent-presence-hooks.js';
import { buildUnscopedAgentStatesHttpBody } from '../lib/agent-run-state.js';
import {
  getChatRunAdapter,
  registerChatRunAdapter,
  unregisterChatRunAdapter,
} from '../lib/chat-run-service.js';
import { createRecoveryIds } from '../lib/recovery/recovery-ids.ts';
import {
  closeRecoveryStore,
  getRun,
  openRecoveryStore,
  transitionRun,
  writeRunIntent,
} from '../lib/recovery/recovery-store.ts';
import { registerChatsRoutes } from '../lib/routes/chats-routes.js';
import { widgetChatListScope } from '../lib/widget/widget-chat-scope.ts';
import { __stopHistoryRevisionPushForTest } from '../lib/ws/history-revision-push.js';
import { useChatsBackendFromEnv, registerChatsBackendTeardown, seedChatRows } from './helpers/chats-backends.js';
import { makeTempDir } from './helpers/temp-dir.js';

await useChatsBackendFromEnv();

const ownChat = {
  id: 'chat-own',
  title: 'Own',
  widgetInstallationId: 'inst-1',
  widgetPageSessionId: 'page-1',
  workspaceFile: '/work/project.code-workspace',
  workspaceFolder: '/work/project',
  agentTransport: 'sdk',
};
const foreignChat = {
  id: 'chat-foreign',
  title: 'Foreign',
  widgetInstallationId: 'inst-2',
  widgetPageSessionId: 'page-2',
  workspaceFile: '/work/other.code-workspace',
  workspaceFolder: '/work/other',
  agentTransport: 'sdk',
};
await seedChatRows([ownChat, foreignChat]);
bumpChatHistoryRevision(ownChat.id, 3);
bumpChatHistoryRevision(foreignChat.id, 9);

const access = {
  installationId: 'inst-1',
  pageSessionId: 'page-1',
  workspaceFile: '/work/project.code-workspace',
  workspaceFolder: '/work/project',
};

const app = express();
app.use((req, _res, next) => {
  if (req.headers['x-test-widget'] === '1') req.widgetAccess = access;
  next();
});
registerChatsRoutes(app, {
  widgetChatListScope,
  dataDir: '',
  agentSessions: new Map(),
  agentCmd: '',
  agentModel: '',
  workspaceDirForAgent: () => '/tmp',
  getCurrentWorkspaceFile: () => null,
  getCurrentCwd: () => '/tmp',
  buildAgentSpawnEnv: () => ({}),
});

const server = await new Promise((resolve) => {
  const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
});
const port = server.address().port;

/**
 * @param {string} path
 * @param {Record<string, string>} [headers]
 */
async function getJson(path, headers = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { headers });
  return { status: response.status, body: await response.json() };
}

/**
 * @param {string} path
 * @param {Record<string, string>} [headers]
 */
async function getWithEtag(path, headers = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { headers });
  const text = await response.text();
  return {
    status: response.status,
    etag: response.headers.get('etag') || '',
    text,
    body: text ? JSON.parse(text) : null,
  };
}

/**
 * @param {string} path
 * @param {object} body
 * @param {Record<string, string>} [headers]
 */
async function postJson(path, body, headers = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

const recoveryDir = makeTempDir('chat-list-poll-recovery-');
let recoveryStore = null;
const previousSdkAdapter = getChatRunAdapter('sdk');
/** @type {Map<string, { runId: string, busy: boolean, waitingForInput?: boolean } | null>} */
const liveRunStates = new Map();

/**
 * Seeds a recovery run in `interrupted` state in the isolated recovery store.
 *
 * @param {string} chatId
 * @param {Record<string, any>} store
 * @param {{ reason?: string }} [options]
 */
function seedInterruptedRecoveryRun(chatId, store, { reason = 'server_restart' } = {}) {
  const ids = createRecoveryIds();
  writeRunIntent({
    logicalRunId: ids.logicalRunId,
    attemptId: ids.attemptId,
    requestId: ids.requestId,
    family: 'chat',
    owner: 'chat-run-service',
    chatId,
    sessionId: `sess-${chatId}`,
    harness: 'sdk',
  }, store);
  let run = getRun(ids.logicalRunId, store);
  run = transitionRun({ logicalRunId: ids.logicalRunId, expectedRevision: run.revision, to: 'running' }, store).run;
  run = transitionRun({
    logicalRunId: ids.logicalRunId,
    expectedRevision: run.revision,
    to: 'interrupted',
    reason,
  }, store).run;
  return { ids, run };
}

try {
const widgetOmit = await getJson('/api/chats/history-revisions', { 'x-test-widget': '1' });
assert.equal(widgetOmit.status, 200);
assert.equal(widgetOmit.body.ok, true);
assert.equal(widgetOmit.body.revisions[ownChat.id].headSeq, 3);
assert.equal(widgetOmit.body.revisions[foreignChat.id], undefined);

const widgetLeakAttempt = await getJson(
  `/api/chats/history-revisions?ids=${ownChat.id},${foreignChat.id}`,
  { 'x-test-widget': '1' },
);
assert.equal(widgetLeakAttempt.body.revisions[foreignChat.id], undefined);
assert.equal(widgetLeakAttempt.body.revisions[ownChat.id].headSeq, 3);

const emptyRevisionsBatch = await postJson('/api/chats/history-revisions-batch', {}, { 'x-test-widget': '1' });
assert.equal(emptyRevisionsBatch.status, 400);
assert.equal(emptyRevisionsBatch.body.ok, false);

const widgetRevisionsBatch = await postJson(
  '/api/chats/history-revisions-batch',
  { ids: [ownChat.id, foreignChat.id] },
  { 'x-test-widget': '1' },
);
assert.equal(widgetRevisionsBatch.status, 200);
assert.equal(widgetRevisionsBatch.body.revisions[ownChat.id].headSeq, 3);
assert.equal(widgetRevisionsBatch.body.revisions[foreignChat.id], undefined);

const mainOmit = await getJson('/api/chats/history-revisions');
assert.equal(mainOmit.body.revisions[ownChat.id].headSeq, 3);
assert.equal(mainOmit.body.revisions[foreignChat.id].headSeq, 9);

setBrowserConsentPending(foreignChat.id, true);
const unscoped = await getJson('/api/chats/agent-states');
assert.equal(unscoped.body.states[foreignChat.id].state, 'waiting');
// Unscoped agent-states serves a weak ETag and responds 304 when nothing changes,
// while immediately invalidating when live presence hooks change.
const etagResp1 = await fetch(`http://127.0.0.1:${port}/api/chats/agent-states`);
assert.equal(etagResp1.status, 200);
const agentStatesEtag = etagResp1.headers.get('etag');
assert.ok(agentStatesEtag, 'unscoped agent-states returns an ETag');
const etagResp304 = await fetch(`http://127.0.0.1:${port}/api/chats/agent-states`, {
  headers: { 'If-None-Match': agentStatesEtag },
});
assert.equal(etagResp304.status, 304);
const denied = await getJson('/api/chats/agent-states?ids=chat-foreign', { 'x-test-widget': '1' });
assert.deepEqual(denied.body.states, {}, 'an empty intersection cannot expand to every chat');
const agentOmit = await getJson('/api/chats/agent-states', { 'x-test-widget': '1' });
setBrowserConsentPending(foreignChat.id, false);
const etagRespAfterToggle = await fetch(`http://127.0.0.1:${port}/api/chats/agent-states`, {
  headers: { 'If-None-Match': agentStatesEtag },
});
assert.equal(etagRespAfterToggle.status, 200, 'toggling live consent invalidates cached ETag');
const afterToggleBody = await etagRespAfterToggle.json();
assert.equal(afterToggleBody.states[foreignChat.id], undefined);
assert.equal(agentOmit.body.ok, true);
assert.equal(agentOmit.body.states[foreignChat.id], undefined);
for (const row of Object.values(agentOmit.body.states || {})) {
  assert.notEqual(row.state, 'idle');
}

appendChatHistoryEvents(ownChat.id, 'sess-own', [
  { rec: { kind: 'localUser', text: 'hello own' } },
]);
appendChatHistoryEvents(foreignChat.id, 'sess-foreign', [
  { rec: { kind: 'localUser', text: 'hello foreign' } },
]);

const emptyBatch = await postJson('/api/chats/history-batch', {}, { 'x-test-widget': '1' });
assert.equal(emptyBatch.status, 400);
assert.equal(emptyBatch.body.ok, false);

const widgetBatch = await postJson(
  '/api/chats/history-batch',
  {
    chats: [
      { id: ownChat.id, since: 0, limit: 10 },
      { id: ownChat.id, since: 99 },
      { id: 'missing-chat', since: 0 },
      { id: foreignChat.id, since: 0, limit: 10 },
    ],
  },
  { 'x-test-widget': '1' },
);
assert.equal(widgetBatch.status, 200);
assert.equal(widgetBatch.body.ok, true);
assert.ok(widgetBatch.body.histories[ownChat.id]);
assert.equal(widgetBatch.body.histories[ownChat.id].events.length, 1);
assert.equal(widgetBatch.body.histories[foreignChat.id], undefined);

assert.deepEqual(Object.keys(widgetBatch.body.histories), [ownChat.id]);
assert.equal(widgetBatch.body.histories[ownChat.id].events.length, 1);

const mainBatch = await postJson('/api/chats/history-batch', {
  chats: [
    { id: ownChat.id, since: 0, limit: 10 },
    { id: foreignChat.id, since: 0, limit: 10 },
  ],
});
assert.equal(mainBatch.body.histories[ownChat.id].events.length, 1);
assert.equal(mainBatch.body.histories[foreignChat.id].events.length, 1);

const singleGet = await getJson(`/api/chats/${ownChat.id}/history?since=0&limit=10`);
assert.equal(singleGet.status, 200);
assert.equal(singleGet.body.ok, true);
assert.equal(singleGet.body.events.length, 1);

ownChat.summaries = [{ summary: 'heavy', at: '2026-01-01T00:00:00.000Z' }];
await seedChatRows([ownChat, foreignChat]);
const listSlim = await getJson('/api/chats');
assert.equal(listSlim.status, 200);
assert.equal(listSlim.body.chats.find((row) => row.id === ownChat.id)?.summaries, undefined);
assert.equal(typeof listSlim.body.archivedCounts, 'object');
assert.deepEqual((await getJson('/api/chats?workspaceFolder=example')).body, listSlim.body);
assert.deepEqual((await getJson('/api/chats', { 'x-test-widget': '1' })).body.chats.map((row) => row.id), [ownChat.id]);
const listFull = await getJson('/api/chats?includeSummaries=1');
assert.equal(listFull.body.chats.find((row) => row.id === ownChat.id)?.summaries?.length, 1);

assert.equal(listSlim.body.fullIndex, false, 'boot list is not an authoritative full index');
const mainArchive = await getJson('/api/chats?includeArchived=1');
assert.equal(mainArchive.body.fullIndex, true, 'main app archive load is full index');
const widgetArchive = await getJson('/api/chats?includeArchived=1', { 'x-test-widget': '1' });
assert.equal(widgetArchive.body.fullIndex, false, 'widget-scoped list is never full index');

// --- Freshness of sidebarBodies (/api/chats) and agent-states (/api/chats/agent-states) ---
registerChatRunAdapter({
  transport: 'sdk',
  start: async () => ({ runId: 'run-unused', accepted: true }),
  cancel: async () => {},
  getState: ({ chat }) => liveRunStates.get(chat.id) || null,
});

  // 1. sidebarBodies (/api/chats): warm cache, 304 on identical representation,
  // 200 + updated payload + new ETag on revision change, add and delete, while
  // keeping widget scope isolated from the warm unscoped cache.
  const list0 = await getWithEtag('/api/chats');
  assert.equal(list0.status, 200);
  assert.ok(list0.etag, '/api/chats returns an ETag');
  const list0WarmHit = await getWithEtag('/api/chats');
  assert.equal(list0WarmHit.status, 200);
  assert.equal(list0WarmHit.etag, list0.etag);
  assert.deepEqual(list0WarmHit.body, list0.body);
  const list0Reval = await getWithEtag('/api/chats', { 'If-None-Match': list0.etag });
  assert.equal(list0Reval.status, 304);
  assert.equal(list0Reval.text, '');

  const widgetList0 = await getWithEtag('/api/chats', {
    'x-test-widget': '1',
    'If-None-Match': list0.etag,
  });
  assert.equal(widgetList0.status, 200, 'unscoped list ETag must not satisfy widget-scoped request');
  assert.ok(widgetList0.etag);
  assert.notEqual(widgetList0.etag, list0.etag);
  assert.deepEqual(
    widgetList0.body.chats.map((row) => row.id),
    [ownChat.id],
    'warm sidebarBodies must never leak foreign chats to widget scope',
  );
  const widgetList0Reval = await getWithEtag('/api/chats', {
    'x-test-widget': '1',
    'If-None-Match': widgetList0.etag,
  });
  assert.equal(widgetList0Reval.status, 304);
  const mainWithWidgetEtag = await getWithEtag('/api/chats', { 'If-None-Match': widgetList0.etag });
  assert.equal(mainWithWidgetEtag.status, 200, 'widget list ETag must not satisfy unscoped request');
  assert.equal(mainWithWidgetEtag.etag, list0.etag);
  assert.deepEqual(mainWithWidgetEtag.body.chats.map((row) => row.id).sort(), [foreignChat.id, ownChat.id]);

  // Revision change via read-mark update (deferred on legacy JSON, immediate in SQLite).
  const seenAt = '2026-06-01T12:00:00.000Z';
  await markChatReadStateAsync(ownChat.id, { seenAt });
  const listAfterReadMark = await getWithEtag('/api/chats', { 'If-None-Match': list0.etag });
  assert.equal(listAfterReadMark.status, 200, 'read-mark revision change invalidates /api/chats');
  assert.notEqual(listAfterReadMark.etag, list0.etag);
  assert.equal(listAfterReadMark.body.chats.find((row) => row.id === ownChat.id)?.lastSeenAt, seenAt);
  const listAfterReadMarkReval = await getWithEtag('/api/chats', { 'If-None-Match': listAfterReadMark.etag });
  assert.equal(listAfterReadMarkReval.status, 304);

  // Add chat: warm cache before mutation, then expect 200 + new row + new ETag, then 304.
  assert.equal((await getWithEtag('/api/chats')).etag, listAfterReadMark.etag);
  const addedChat = await addChatAsync(
    'sess-added',
    'Added chat',
    '/work/project.code-workspace',
    '/work/project',
    undefined,
    { agentTransport: 'sdk' },
  );
  const listAfterAdd = await getWithEtag('/api/chats', { 'If-None-Match': listAfterReadMark.etag });
  assert.equal(listAfterAdd.status, 200, 'adding a chat invalidates /api/chats');
  assert.notEqual(listAfterAdd.etag, listAfterReadMark.etag);
  assert.equal(listAfterAdd.body.chats.find((row) => row.id === addedChat.id)?.title, 'Added chat');
  const listAfterAddReval = await getWithEtag('/api/chats', { 'If-None-Match': listAfterAdd.etag });
  assert.equal(listAfterAddReval.status, 304);
  const widgetAfterAdd = await getWithEtag('/api/chats', { 'x-test-widget': '1' });
  assert.deepEqual(widgetAfterAdd.body.chats.map((row) => row.id), [ownChat.id]);

  // Delete chat: warm cache before mutation, then expect 200 + row removed + new ETag, then 304.
  assert.equal((await getWithEtag('/api/chats')).etag, listAfterAdd.etag);
  await deleteChatAsync(addedChat.id);
  const listAfterDelete = await getWithEtag('/api/chats', { 'If-None-Match': listAfterAdd.etag });
  assert.equal(listAfterDelete.status, 200, 'deleting a chat invalidates /api/chats');
  assert.notEqual(listAfterDelete.etag, listAfterAdd.etag);
  assert.equal(listAfterDelete.body.chats.find((row) => row.id === addedChat.id), undefined);
  const listAfterDeleteReval = await getWithEtag('/api/chats', { 'If-None-Match': listAfterDelete.etag });
  assert.equal(listAfterDeleteReval.status, 304);

  // 2. agent-states recovery transitions: interrupted -> recovering -> waiting -> completed.
  recoveryStore = openRecoveryStore({ dataDir: recoveryDir });
  const recIdle0 = await getWithEtag('/api/chats/agent-states');
  assert.equal(recIdle0.status, 200);
  assert.ok(recIdle0.etag);
  assert.deepEqual(recIdle0.body.states, {});
  assert.equal((await getWithEtag('/api/chats/agent-states', { 'If-None-Match': recIdle0.etag })).status, 304);

  const ownRecovery = seedInterruptedRecoveryRun(ownChat.id, recoveryStore, { reason: 'server_restart' });
  const recInterrupted = await getWithEtag('/api/chats/agent-states', { 'If-None-Match': recIdle0.etag });
  assert.equal(recInterrupted.status, 200, 'interrupted recovery run invalidates cached agent-states');
  assert.notEqual(recInterrupted.etag, recIdle0.etag);
  assert.equal(recInterrupted.body.states[ownChat.id]?.state, 'attention');
  assert.equal(recInterrupted.body.states[ownChat.id]?.recoveryStatus, 'interrupted_restart');
  assert.equal(recInterrupted.body.states[ownChat.id]?.attention, true);
  assert.equal((await getWithEtag('/api/chats/agent-states', { 'If-None-Match': recInterrupted.etag })).status, 304);

  // Isolation for recovery presence with warm unscoped cache, ids filter and widget scope.
  const foreignRecovery = seedInterruptedRecoveryRun(foreignChat.id, recoveryStore, { reason: 'process_gone' });
  const recBoth = await getWithEtag('/api/chats/agent-states', { 'If-None-Match': recInterrupted.etag });
  assert.equal(recBoth.status, 200);
  assert.notEqual(recBoth.etag, recInterrupted.etag);
  assert.equal(recBoth.body.states[foreignChat.id]?.recoveryStatus, 'interrupted');
  assert.equal((await getWithEtag('/api/chats/agent-states', { 'If-None-Match': recBoth.etag })).status, 304);

  const recIdsOwn = await getWithEtag(`/api/chats/agent-states?ids=${ownChat.id}`, {
    'If-None-Match': recBoth.etag,
  });
  assert.equal(recIdsOwn.status, 200);
  assert.deepEqual(Object.keys(recIdsOwn.body.states), [ownChat.id]);
  const recWidget = await getWithEtag('/api/chats/agent-states', {
    'x-test-widget': '1',
    'If-None-Match': recBoth.etag,
  });
  assert.equal(recWidget.status, 200);
  assert.deepEqual(Object.keys(recWidget.body.states), [ownChat.id]);
  const recWidgetForeign = await getWithEtag(`/api/chats/agent-states?ids=${foreignChat.id}`, {
    'x-test-widget': '1',
  });
  assert.equal(recWidgetForeign.status, 200);
  assert.deepEqual(recWidgetForeign.body.states, {});
  const recWidgetBoth = await getWithEtag(`/api/chats/agent-states?ids=${ownChat.id},${foreignChat.id}`, {
    'x-test-widget': '1',
  });
  assert.equal(recWidgetBoth.status, 200);
  assert.deepEqual(Object.keys(recWidgetBoth.body.states), [ownChat.id]);

  transitionRun({
    logicalRunId: foreignRecovery.ids.logicalRunId,
    expectedRevision: foreignRecovery.run.revision,
    to: 'completed',
  }, recoveryStore);
  const recForeignResolved = await getWithEtag('/api/chats/agent-states', { 'If-None-Match': recBoth.etag });
  assert.equal(recForeignResolved.status, 200);
  assert.notEqual(recForeignResolved.etag, recBoth.etag);
  assert.equal(recForeignResolved.body.states[foreignChat.id], undefined);
  assert.equal(recForeignResolved.body.states[ownChat.id]?.recoveryStatus, 'interrupted_restart');
  assert.equal(
    (await getWithEtag('/api/chats/agent-states', { 'If-None-Match': recForeignResolved.etag })).status,
    304,
  );

  let ownRecRun = transitionRun({
    logicalRunId: ownRecovery.ids.logicalRunId,
    expectedRevision: ownRecovery.run.revision,
    to: 'recovering',
  }, recoveryStore).run;
  const recResuming = await getWithEtag('/api/chats/agent-states', { 'If-None-Match': recForeignResolved.etag });
  assert.equal(recResuming.status, 200, 'interrupted -> recovering invalidates cached agent-states');
  assert.notEqual(recResuming.etag, recForeignResolved.etag);
  assert.equal(recResuming.body.states[ownChat.id]?.state, 'busy');
  assert.equal(recResuming.body.states[ownChat.id]?.recoveryStatus, 'resuming');
  assert.equal(recResuming.body.states[ownChat.id]?.attention, false);
  assert.equal((await getWithEtag('/api/chats/agent-states', { 'If-None-Match': recResuming.etag })).status, 304);

  ownRecRun = transitionRun({
    logicalRunId: ownRecovery.ids.logicalRunId,
    expectedRevision: ownRecRun.revision,
    to: 'waiting',
  }, recoveryStore).run;
  const recWaiting = await getWithEtag('/api/chats/agent-states', { 'If-None-Match': recResuming.etag });
  assert.equal(recWaiting.status, 200, 'recovering -> waiting invalidates cached agent-states');
  assert.notEqual(recWaiting.etag, recResuming.etag);
  assert.equal(recWaiting.body.states[ownChat.id]?.state, 'waiting');
  assert.equal(recWaiting.body.states[ownChat.id]?.recoveryStatus, 'waiting');
  assert.equal(recWaiting.body.states[ownChat.id]?.attention, true);
  assert.equal(recWaiting.body.states[ownChat.id]?.inputRequested, true);
  assert.equal((await getWithEtag('/api/chats/agent-states', { 'If-None-Match': recWaiting.etag })).status, 304);

  transitionRun({
    logicalRunId: ownRecovery.ids.logicalRunId,
    expectedRevision: ownRecRun.revision,
    to: 'completed',
  }, recoveryStore);
  const recDone = await getWithEtag('/api/chats/agent-states', { 'If-None-Match': recWaiting.etag });
  assert.equal(recDone.status, 200, 'waiting -> completed invalidates cached agent-states');
  assert.notEqual(recDone.etag, recWaiting.etag);
  assert.equal(recDone.etag, recIdle0.etag, 'returning to empty states restores the idle ETag');
  assert.deepEqual(recDone.body.states, {});
  assert.equal((await getWithEtag('/api/chats/agent-states', { 'If-None-Match': recDone.etag })).status, 304);

  // 3. agent-states live run transitions: idle -> busy -> waiting -> idle, plus ids/widget isolation.
  const liveIdle0 = await getWithEtag('/api/chats/agent-states');
  assert.equal(liveIdle0.status, 200);
  assert.deepEqual(liveIdle0.body.states, {});
  assert.equal((await getWithEtag('/api/chats/agent-states', { 'If-None-Match': liveIdle0.etag })).status, 304);

  liveRunStates.set(ownChat.id, { runId: 'run-live-1', busy: true, waitingForInput: false });
  const liveBusy = await getWithEtag('/api/chats/agent-states', { 'If-None-Match': liveIdle0.etag });
  assert.equal(liveBusy.status, 200, 'idle -> busy invalidates cached agent-states');
  assert.notEqual(liveBusy.etag, liveIdle0.etag);
  assert.equal(liveBusy.body.states[ownChat.id]?.state, 'busy');
  assert.equal(liveBusy.body.states[ownChat.id]?.runId, 'run-live-1');
  assert.equal(liveBusy.body.states[ownChat.id]?.attention, false);
  assert.equal(liveBusy.body.states[ownChat.id]?.inputRequested, undefined);
  assert.equal((await getWithEtag('/api/chats/agent-states', { 'If-None-Match': liveBusy.etag })).status, 304);

  liveRunStates.set(ownChat.id, { runId: 'run-live-1', busy: true, waitingForInput: true });
  const liveWaiting = await getWithEtag('/api/chats/agent-states', { 'If-None-Match': liveBusy.etag });
  assert.equal(liveWaiting.status, 200, 'busy -> waiting invalidates cached agent-states');
  assert.notEqual(liveWaiting.etag, liveBusy.etag);
  assert.equal(liveWaiting.body.states[ownChat.id]?.state, 'waiting');
  assert.equal(liveWaiting.body.states[ownChat.id]?.runId, 'run-live-1');
  assert.equal(liveWaiting.body.states[ownChat.id]?.attention, true);
  assert.equal(liveWaiting.body.states[ownChat.id]?.inputRequested, true);
  assert.equal((await getWithEtag('/api/chats/agent-states', { 'If-None-Match': liveWaiting.etag })).status, 304);
  // Clearing busy while waitingForInput stays true yields the identical representation -> 304.
  liveRunStates.set(ownChat.id, { runId: 'run-live-1', busy: false, waitingForInput: true });
  assert.equal((await getWithEtag('/api/chats/agent-states', { 'If-None-Match': liveWaiting.etag })).status, 304);

  // Scoped ids and widget access stay isolated from the warm unscoped live-run cache.
  liveRunStates.set(foreignChat.id, { runId: 'run-foreign-1', busy: true, waitingForInput: false });
  const liveBoth = await getWithEtag('/api/chats/agent-states', { 'If-None-Match': liveWaiting.etag });
  assert.equal(liveBoth.status, 200);
  assert.notEqual(liveBoth.etag, liveWaiting.etag);
  assert.equal(liveBoth.body.states[ownChat.id]?.state, 'waiting');
  assert.equal(liveBoth.body.states[foreignChat.id]?.state, 'busy');
  assert.equal((await getWithEtag('/api/chats/agent-states', { 'If-None-Match': liveBoth.etag })).status, 304);

  const idsOwnLive = await getWithEtag(`/api/chats/agent-states?ids=${ownChat.id}`, {
    'If-None-Match': liveBoth.etag,
  });
  assert.equal(idsOwnLive.status, 200);
  assert.deepEqual(Object.keys(idsOwnLive.body.states), [ownChat.id]);
  assert.equal(idsOwnLive.body.states[ownChat.id]?.state, 'waiting');

  const idsForeignLive = await getWithEtag(`/api/chats/agent-states?ids=${foreignChat.id}`, {
    'If-None-Match': liveBoth.etag,
  });
  assert.equal(idsForeignLive.status, 200);
  assert.deepEqual(Object.keys(idsForeignLive.body.states), [foreignChat.id]);
  assert.equal(idsForeignLive.body.states[foreignChat.id]?.state, 'busy');

  const idsUnknownLive = await getWithEtag('/api/chats/agent-states?ids=missing-chat');
  assert.equal(idsUnknownLive.status, 200);
  assert.deepEqual(idsUnknownLive.body.states, {});

  const widgetLive = await getWithEtag('/api/chats/agent-states', {
    'x-test-widget': '1',
    'If-None-Match': liveBoth.etag,
  });
  assert.equal(widgetLive.status, 200);
  assert.deepEqual(Object.keys(widgetLive.body.states), [ownChat.id]);
  assert.equal(widgetLive.body.states[ownChat.id]?.state, 'waiting');

  const widgetIdsBothLive = await getWithEtag(`/api/chats/agent-states?ids=${ownChat.id},${foreignChat.id}`, {
    'x-test-widget': '1',
  });
  assert.equal(widgetIdsBothLive.status, 200);
  assert.deepEqual(Object.keys(widgetIdsBothLive.body.states), [ownChat.id]);

  const widgetIdsForeignLive = await getWithEtag(`/api/chats/agent-states?ids=${foreignChat.id}`, {
    'x-test-widget': '1',
  });
  assert.equal(widgetIdsForeignLive.status, 200);
  assert.deepEqual(widgetIdsForeignLive.body.states, {});

  liveRunStates.delete(foreignChat.id);
  const liveOwnOnly = await getWithEtag('/api/chats/agent-states', { 'If-None-Match': liveBoth.etag });
  assert.equal(liveOwnOnly.status, 200);
  assert.equal(liveOwnOnly.etag, liveWaiting.etag);
  assert.deepEqual(Object.keys(liveOwnOnly.body.states), [ownChat.id]);

  liveRunStates.set(ownChat.id, { runId: 'run-live-1', busy: false, waitingForInput: false });
  const liveIdle1 = await getWithEtag('/api/chats/agent-states', { 'If-None-Match': liveOwnOnly.etag });
  assert.equal(liveIdle1.status, 200, 'waiting -> idle invalidates cached agent-states');
  assert.notEqual(liveIdle1.etag, liveOwnOnly.etag);
  assert.equal(liveIdle1.etag, liveIdle0.etag);
  assert.deepEqual(liveIdle1.body.states, {});
  assert.equal((await getWithEtag('/api/chats/agent-states', { 'If-None-Match': liveIdle1.etag })).status, 304);

  // Dropping the idle run record keeps the representation identical -> 304.
  liveRunStates.delete(ownChat.id);
  assert.equal((await getWithEtag('/api/chats/agent-states', { 'If-None-Match': liveIdle1.etag })).status, 304);

  // 4. Title-only change: check /api/chats and /api/chats/agent-states separately.
  liveRunStates.set(ownChat.id, { runId: 'run-title-check', busy: true, waitingForInput: false });
  const titleListBefore = await getWithEtag('/api/chats');
  assert.equal(titleListBefore.status, 200);
  assert.equal((await getWithEtag('/api/chats', { 'If-None-Match': titleListBefore.etag })).status, 304);
  const titleWidgetBefore = await getWithEtag('/api/chats', { 'x-test-widget': '1' });
  assert.equal(titleWidgetBefore.status, 200);
  assert.equal(
    (await getWithEtag('/api/chats', { 'x-test-widget': '1', 'If-None-Match': titleWidgetBefore.etag })).status,
    304,
  );
  const titleStatesBefore = await getWithEtag('/api/chats/agent-states');
  assert.equal(titleStatesBefore.status, 200);
  assert.equal(titleStatesBefore.body.states[ownChat.id]?.state, 'busy');
  assert.equal(
    (await getWithEtag('/api/chats/agent-states', { 'If-None-Match': titleStatesBefore.etag })).status,
    304,
  );

  await updateChatAsync(ownChat.id, { title: 'Own Title Only' });

  const titleListAfter = await getWithEtag('/api/chats', { 'If-None-Match': titleListBefore.etag });
  assert.equal(titleListAfter.status, 200, 'title-only change must refresh /api/chats');
  assert.notEqual(titleListAfter.etag, titleListBefore.etag);
  assert.equal(titleListAfter.body.chats.find((row) => row.id === ownChat.id)?.title, 'Own Title Only');
  assert.equal((await getWithEtag('/api/chats', { 'If-None-Match': titleListAfter.etag })).status, 304);

  const titleWidgetAfter = await getWithEtag('/api/chats', {
    'x-test-widget': '1',
    'If-None-Match': titleWidgetBefore.etag,
  });
  assert.equal(titleWidgetAfter.status, 200, 'title-only change must refresh widget /api/chats');
  assert.notEqual(titleWidgetAfter.etag, titleWidgetBefore.etag);
  assert.deepEqual(titleWidgetAfter.body.chats.map((row) => row.id), [ownChat.id]);
  assert.equal(titleWidgetAfter.body.chats[0].title, 'Own Title Only');

  // agent-states does not carry titles; its representation is unchanged -> 304 + same ETag.
  const titleStatesReval = await getWithEtag('/api/chats/agent-states', {
    'If-None-Match': titleStatesBefore.etag,
  });
  assert.equal(titleStatesReval.status, 304, 'title-only change keeps agent-states representation identical');
  const titleStatesFresh = await getWithEtag('/api/chats/agent-states');
  assert.equal(titleStatesFresh.status, 200);
  assert.equal(titleStatesFresh.etag, titleStatesBefore.etag);
  assert.equal(titleStatesFresh.body.states[ownChat.id]?.state, 'busy');

  // 5. Chat add/delete effect on agent-states: identical representation -> 304, changed -> 200 + new ETag.
  liveRunStates.delete(ownChat.id);
  const statesIdleBeforeAdd = await getWithEtag('/api/chats/agent-states');
  assert.equal(statesIdleBeforeAdd.status, 200);
  assert.deepEqual(statesIdleBeforeAdd.body.states, {});
  assert.equal(
    (await getWithEtag('/api/chats/agent-states', { 'If-None-Match': statesIdleBeforeAdd.etag })).status,
    304,
  );

  const ephemeralChat = await addChatAsync(
    'sess-ephemeral',
    'Ephemeral chat',
    '/work/project.code-workspace',
    '/work/project',
    undefined,
    { agentTransport: 'sdk' },
  );
  // Adding an idle chat does not change the agent-states representation -> 304.
  assert.equal(
    (await getWithEtag('/api/chats/agent-states', { 'If-None-Match': statesIdleBeforeAdd.etag })).status,
    304,
  );

  liveRunStates.set(ephemeralChat.id, { runId: 'run-ephemeral-1', busy: true, waitingForInput: false });
  const statesEphemeralBusy = await getWithEtag('/api/chats/agent-states', {
    'If-None-Match': statesIdleBeforeAdd.etag,
  });
  assert.equal(statesEphemeralBusy.status, 200);
  assert.notEqual(statesEphemeralBusy.etag, statesIdleBeforeAdd.etag);
  assert.equal(statesEphemeralBusy.body.states[ephemeralChat.id]?.state, 'busy');
  assert.equal(
    (await getWithEtag('/api/chats/agent-states', { 'If-None-Match': statesEphemeralBusy.etag })).status,
    304,
  );

  // Deleting an active chat removes it from agent-states even while the adapter map still holds it.
  await deleteChatAsync(ephemeralChat.id);
  const statesAfterDelete = await getWithEtag('/api/chats/agent-states', {
    'If-None-Match': statesEphemeralBusy.etag,
  });
  assert.equal(statesAfterDelete.status, 200, 'deleting an active chat invalidates cached agent-states');
  assert.notEqual(statesAfterDelete.etag, statesEphemeralBusy.etag);
  assert.equal(statesAfterDelete.body.states[ephemeralChat.id], undefined);
  assert.equal(
    (await getWithEtag('/api/chats/agent-states', { 'If-None-Match': statesAfterDelete.etag })).status,
    304,
  );
  liveRunStates.delete(ephemeralChat.id);

  // 6. Large-list (>= 64 chats) unscoped path of buildUnscopedAgentStatesHttpBody.
  const largeChats = [
    ownChat,
    ...Array.from({ length: 64 }, (_, index) => ({
      id: `chat-bulk-${index}`,
      title: `Bulk ${index}`,
      agentTransport: 'sdk',
    })),
  ];
  const largeIdle0 = buildUnscopedAgentStatesHttpBody(largeChats);
  const largeIdleHit = buildUnscopedAgentStatesHttpBody(largeChats);
  assert.equal(largeIdleHit.body, largeIdle0.body, 'unchanged inputs reuse cached large-list buffer');
  assert.equal(largeIdleHit.etag, largeIdle0.etag);
  assert.deepEqual(JSON.parse(largeIdle0.body.toString('utf8')).states, {});

  liveRunStates.set(ownChat.id, { runId: 'run-large-1', busy: true, waitingForInput: false });
  const largeBusy = buildUnscopedAgentStatesHttpBody(largeChats);
  assert.notEqual(largeBusy.etag, largeIdle0.etag);
  assert.equal(JSON.parse(largeBusy.body.toString('utf8')).states[ownChat.id]?.state, 'busy');

  liveRunStates.set(ownChat.id, { runId: 'run-large-1', busy: true, waitingForInput: true });
  const largeWaiting = buildUnscopedAgentStatesHttpBody(largeChats);
  assert.notEqual(largeWaiting.etag, largeBusy.etag);
  assert.equal(JSON.parse(largeWaiting.body.toString('utf8')).states[ownChat.id]?.state, 'waiting');
  assert.equal(JSON.parse(largeWaiting.body.toString('utf8')).states[ownChat.id]?.inputRequested, true);

  liveRunStates.delete(ownChat.id);
  const largeIdle1 = buildUnscopedAgentStatesHttpBody(largeChats);
  assert.equal(largeIdle1.etag, largeIdle0.etag);
  assert.deepEqual(JSON.parse(largeIdle1.body.toString('utf8')).states, {});

  const largeRecovery = seedInterruptedRecoveryRun(ownChat.id, recoveryStore, { reason: 'server_restart' });
  const largeRecInterrupted = buildUnscopedAgentStatesHttpBody(largeChats);
  assert.notEqual(largeRecInterrupted.etag, largeIdle0.etag);
  assert.equal(
    JSON.parse(largeRecInterrupted.body.toString('utf8')).states[ownChat.id]?.recoveryStatus,
    'interrupted_restart',
  );
  transitionRun({
    logicalRunId: largeRecovery.ids.logicalRunId,
    expectedRevision: largeRecovery.run.revision,
    to: 'completed',
  }, recoveryStore);
  const largeRecDone = buildUnscopedAgentStatesHttpBody(largeChats);
  assert.equal(largeRecDone.etag, largeIdle0.etag);
  assert.deepEqual(JSON.parse(largeRecDone.body.toString('utf8')).states, {});
} finally {
  liveRunStates.clear();
  if (previousSdkAdapter) registerChatRunAdapter(previousSdkAdapter);
  else unregisterChatRunAdapter('sdk');
  __resetAgentPresenceHooksForTest();
  if (recoveryStore) closeRecoveryStore(recoveryStore);
  fs.rmSync(recoveryDir, { recursive: true, force: true });
  __stopHistoryRevisionPushForTest();
  await new Promise((resolve) => server.close(resolve));
  clearChatHistoryRevision(ownChat.id);
  clearChatHistoryRevision(foreignChat.id);
  deleteChatHistory(ownChat.id);
  deleteChatHistory(foreignChat.id);
  removeIsolatedDataDir();
}
console.log('chat-list-poll-http.test.js OK');

registerChatsBackendTeardown();

import { ISOLATED_DATA_DIR } from './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import { createSession } from '../lib/auth.js';
import { setClaudeSdkForTests } from '../lib/claude/claude-sdk.ts';
import { registerChatsRoutes } from '../lib/routes/chats-routes.js';
import {
  getMockChatRunStartCount,
  registerMockChatRunAdapter,
  resetMockChatRuns,
  seedMockChatRun,
} from '../lib/chat-run/mock-adapter.ts';
import { getChatRunAdapter, registerChatRunAdapter, unregisterChatRunAdapter } from '../lib/chat-run-service.js';
import {
  deleteChatAsync,
  getChatByIdAsync,
  peekChatsAsync,
  removeChatAsync,
  updateChatAsync,
} from '../lib/persist/chats-persist.js';
import { resetServerInstanceIdForTests } from '../lib/sdk/sdk-instance-id.ts';
import {
  CHAT_OPERATIONS_DB_FILENAME,
  closeChatOperationStores,
  pruneChatOperations,
  updateChatOperation,
} from '../lib/chat-operations/chat-operations-store.js';
import { isPermanentRefusal, MAX_INTENT_AGE_MS, OPERATION_RETENTION_MS } from '../lib/chat-operations/chat-operations-service.js';
import { useChatsBackendFromEnv, registerChatsBackendTeardown } from './helpers/chats-backends.js';

// Creation readiness only needs the harness to look configured; no real run happens.
process.env.ANTHROPIC_API_KEY = 'test-key';
setClaudeSdkForTests({ query() { throw new Error('No real runs allowed'); } });

await useChatsBackendFromEnv();
registerChatsBackendTeardown();

const app = express();
app.use(express.json());
registerChatsRoutes(app, {
  dataDir: ISOLATED_DATA_DIR,
  agentModel: 'test-model',
  workspaceDirForAgent: () => '/tmp',
});
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
test.after(() => server.close());

const ownerCookie = `cr_session_http=${encodeURIComponent(createSession())}`;
const agentCookie = `cr_session_http=${encodeURIComponent(createSession({ agentSession: true }))}`;

async function call(url, body, cookie = ownerCookie) {
  const response = await fetch(origin + url, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, retryAfter: response.headers.get('retry-after'), ...await response.json() };
}

const intent = (fields) => ({ operationId: randomUUID(), intentCreatedAt: Date.now(), ...fields });
const createBody = (fields = {}) => intent({ agentTransport: 'claude', title: 'Outbox', workspaceFolder: '/tmp', ...fields });
const chatCount = async () => (await peekChatsAsync()).length;

function freshMock() {
  resetMockChatRuns();
  registerMockChatRunAdapter('claude');
}

function diskState(operationId) {
  const db = new DatabaseSync(path.join(ISOLATED_DATA_DIR, CHAT_OPERATIONS_DB_FILENAME), { readOnly: true });
  try {
    return db.prepare('SELECT principal, state, chat_id FROM chat_operations WHERE operation_id = ?').get(operationId);
  } finally {
    db.close();
  }
}

test('two concurrent creates give one chat and one accepted message', async () => {
  freshMock();
  const before = await chatCount();
  const body = createBody({ initialMessage: 'hello' });
  const [first, second] = await Promise.all([call('/api/chats', body), call('/api/chats', body)]);
  assert.equal(first.status, 200, JSON.stringify(first));
  assert.equal(second.status, 200, JSON.stringify(second));
  assert.equal(first.chat.id, second.chat.id);
  assert.equal(first.operation.state, 'accepted');
  assert.equal(second.initialRun.runId, first.initialRun.runId);
  assert.equal(await chatCount(), before + 1);
  assert.equal(getMockChatRunStartCount(), 1);
});

test('two concurrent message sends give one acceptance', async () => {
  freshMock();
  const { chat } = await call('/api/chats', createBody());
  const body = intent({ prompt: 'ping' });
  const url = `/api/chats/${chat.id}/messages`;
  const [first, second] = await Promise.all([call(url, body), call(url, body)]);
  assert.equal(first.operation.state, 'accepted', JSON.stringify(first));
  assert.equal(second.operation.runId, first.operation.runId);
  assert.equal(getMockChatRunStartCount(), 1);
});

test('same operationId and content returns the previous result; other content conflicts', async () => {
  freshMock();
  const create = createBody();
  const created = await call('/api/chats', create);
  const replay = await call('/api/chats', create);
  assert.equal(replay.chat.id, created.chat.id);
  assert.equal(replay.replayed, true);
  const conflict = await call('/api/chats', { ...create, title: 'Other' });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.code, 'operation_conflict');

  const url = `/api/chats/${created.chat.id}/messages`;
  const send = intent({ prompt: 'one' });
  const accepted = await call(url, send);
  const again = await call(url, send);
  assert.equal(again.operation.runId, accepted.operation.runId);
  assert.equal((await call(url, { ...send, prompt: 'two' })).code, 'operation_conflict');
  const otherChat = await call('/api/chats', createBody());
  assert.equal((await call(`/api/chats/${otherChat.chat.id}/messages`, send)).code, 'operation_conflict');
  assert.equal(getMockChatRunStartCount(), 1);
});

test('restart after the chat write and a lost response create no duplicate', async () => {
  freshMock();
  const body = createBody();
  const created = await call('/api/chats', body);
  const before = await chatCount();
  // Crash window: the chat row is on disk, the operation was not advanced yet.
  updateChatOperation(diskState(body.operationId).principal, body.operationId, { state: 'pending' });
  closeChatOperationStores();
  const retry = await call('/api/chats', body);
  assert.equal(retry.chat.id, created.chat.id);
  assert.equal(retry.operation.state, 'accepted');
  assert.equal(await chatCount(), before);

  // The same window with a first message: the retry only sends, into the same chat.
  const withMessage = createBody({ initialMessage: 'first' });
  seedMockChatRun('unused');
  registerFailing('recipient_busy');
  const failed = await call('/api/chats', withMessage);
  assert.equal(failed.operation.state, 'chat_created', JSON.stringify(failed));
  assert.deepEqual([failed.initialRun.started, failed.initialRun.code], [false, 'recipient_busy']);
  const count = await chatCount();
  updateChatOperation(diskState(withMessage.operationId).principal, withMessage.operationId, { state: 'pending' });
  closeChatOperationStores();
  freshMock();
  const sent = await call('/api/chats', withMessage);
  assert.equal(sent.chat.id, failed.chat.id);
  assert.equal(sent.operation.state, 'accepted');
  assert.equal(await chatCount(), count);
  assert.equal(getMockChatRunStartCount(), 1);
});

test('a removed chat is never created again by a retry', async () => {
  freshMock();
  registerFailing('recipient_busy');
  const body = createBody({ initialMessage: 'first' });
  const failed = await call('/api/chats', body);
  await removeChatAsync(failed.chat.id);
  freshMock();
  const count = await chatCount();
  const retry = await call('/api/chats', body);
  assert.deepEqual([retry.status, retry.ok, retry.code], [404, false, 'chat_not_found']);
  assert.equal(retry.operation.state, 'rejected');
  assert.equal(retry.operation.retryable, false);
  assert.equal(await chatCount(), count);
  assert.equal(getMockChatRunStartCount(), 0);
});

/** Replaces the adapter with one whose start fails with `code`. */
function registerFailing(code, onStart = () => {}) {
  const base = getChatRunAdapter('claude');
  unregisterChatRunAdapter('claude');
  registerChatRunAdapter({
    ...base,
    async start(input) {
      onStart(input);
      throw Object.assign(new Error(code), { code });
    },
  });
}

test('a failure after the executor start marks the operation for review and never resends', async () => {
  freshMock();
  const { chat } = await call('/api/chats', createBody());
  const url = `/api/chats/${chat.id}/messages`;
  const body = intent({ prompt: 'risky' });
  let stateAtStart = '';
  let starts = 0;
  registerFailing('executor_crashed', () => {
    starts += 1;
    stateAtStart = diskState(body.operationId).state;
  });
  const result = await call(url, body);
  // `starting` is durable before the executor can see the prompt.
  assert.equal(stateAtStart, 'starting');
  assert.equal(result.operation.state, 'needs_review', JSON.stringify(result));
  assert.equal(result.operation.retryable, false);
  assert.deepEqual([result.status, result.ok, result.code], [409, false, 'needs_review']);
  assert.equal(result.retryAfter, null);
  const replayed = await call(url, body);
  assert.deepEqual([replayed.ok, replayed.operation.state], [false, 'needs_review']);
  assert.equal(starts, 1);

  // Process death between executor start and the result write.
  updateChatOperation(diskState(body.operationId).principal, body.operationId, { state: 'starting' });
  closeChatOperationStores();
  freshMock();
  const status = await call(`/api/chat-operations/${body.operationId}`);
  assert.equal(status.operation.state, 'needs_review');
  assert.equal((await call(url, body)).operation.state, 'needs_review');
  assert.equal(getMockChatRunStartCount(), 0);
});

test('a lost result write is settled from the executor\'s durable proof', async () => {
  freshMock();
  const { chat } = await call('/api/chats', createBody());
  const url = `/api/chats/${chat.id}/messages`;
  const body = intent({ prompt: 'proven' });
  const sent = await call(url, body);
  updateChatOperation(diskState(body.operationId).principal, body.operationId, { state: 'starting', runId: '' });
  closeChatOperationStores();
  const retry = await call(url, body);
  assert.equal(retry.operation.state, 'accepted', JSON.stringify(retry));
  assert.equal(retry.operation.runId, sent.operation.runId);
  assert.equal(getMockChatRunStartCount(), 1);
});

test('a message for an unknown chat is a persisted final refusal', async () => {
  freshMock();
  const body = intent({ prompt: 'nobody' });
  const url = `/api/chats/${randomUUID()}/messages`;
  for (const attempt of [await call(url, body), await call(url, body)]) {
    assert.deepEqual([attempt.status, attempt.code, attempt.retryAfter], [404, 'chat_not_found', null]);
    assert.deepEqual([attempt.operation.state, attempt.operation.retryable], ['rejected', false]);
  }
  const status = await call(`/api/chat-operations/${body.operationId}`);
  assert.deepEqual([status.operation.state, status.operation.errorCode], ['rejected', 'chat_not_found']);
  assert.equal(getMockChatRunStartCount(), 0);
});

test('an archived chat refuses permanently', async () => {
  freshMock();
  const { chat } = await call('/api/chats', createBody());
  await updateChatAsync(chat.id, { archived: true });
  const body = intent({ prompt: 'archived' });
  const url = `/api/chats/${chat.id}/messages`;
  const refused = await call(url, body);
  assert.deepEqual([refused.status, refused.code, refused.retryAfter], [409, 'chat_archived', null]);
  assert.deepEqual([refused.operation.state, refused.operation.retryable], ['rejected', false]);
  await updateChatAsync(chat.id, { archived: false });
  assert.equal((await call(url, body)).operation.state, 'rejected');
  assert.equal(getMockChatRunStartCount(), 0);
});

test('a permanently refused first message keeps the chat and finalizes the create', async () => {
  freshMock();
  registerFailing('chat_archived');
  const body = createBody({ initialMessage: 'refused' });
  const count = await chatCount();
  for (const attempt of [await call('/api/chats', body), await call('/api/chats', body)]) {
    assert.equal(attempt.status, 200, JSON.stringify(attempt));
    assert.deepEqual(attempt.initialRun, { started: false, code: 'chat_archived' });
    assert.deepEqual([attempt.operation.state, attempt.operation.retryable], ['rejected', false]);
  }
  assert.equal(await chatCount(), count + 1);
});

test('permanent and transient refusal codes are told apart', () => {
  for (const code of ['chat_archived', 'chat_not_found', 'profile_disabled', 'integration_profiles_disabled']) {
    assert.equal(isPermanentRefusal(code), true, code);
  }
  for (const code of ['recipient_busy', 'adapter_unavailable', 'update_in_progress', 'profile_registry_unavailable']) {
    assert.equal(isPermanentRefusal(code), false, code);
  }
});

test('a refused credential profile rejects the create and persists it', async () => {
  freshMock();
  const count = await chatCount();
  const body = createBody({ credentialProfileId: 'missing-profile', credentialProfileGeneration: 1 });
  for (const attempt of [await call('/api/chats', body), await call('/api/chats', body)]) {
    assert.equal(attempt.ok, false, JSON.stringify(attempt));
    assert.match(attempt.code, /^(profile_|integration_profiles_)/);
    assert.deepEqual([attempt.operation.state, attempt.operation.retryable], ['rejected', false]);
  }
  assert.equal(await chatCount(), count);
});

test('reusing a pinned chat never claims the first message was sent', async () => {
  freshMock();
  const widgetPinnedUrl = 'https://example.test/pinned-page';
  const { chat } = await call('/api/chats', createBody({ widgetPinnedUrl }));
  const body = createBody({ widgetPinnedUrl, initialMessage: 'not sent' });
  for (const attempt of [await call('/api/chats', body), await call('/api/chats', body)]) {
    assert.equal(attempt.chat.id, chat.id, JSON.stringify(attempt));
    assert.equal(attempt.reused, true);
    assert.deepEqual(attempt.initialRun, { started: false, code: 'initial_message_not_sent' });
    assert.deepEqual([attempt.operation.state, attempt.operation.retryable], ['rejected', false]);
  }
  const plain = await call('/api/chats', createBody({ widgetPinnedUrl }));
  assert.deepEqual([plain.operation.state, plain.initialRun], ['accepted', undefined]);
  assert.equal(getMockChatRunStartCount(), 0);
});

test('a chat removed after a crash behind its write is not created again', async () => {
  freshMock();
  const body = createBody();
  const created = await call('/api/chats', body);
  updateChatOperation(diskState(body.operationId).principal, body.operationId, { state: 'pending' });
  await deleteChatAsync(created.chat.id);
  const count = await chatCount();
  const retry = await call('/api/chats', body);
  assert.deepEqual([retry.status, retry.code, retry.operation.state], [404, 'chat_not_found', 'rejected']);
  assert.equal(await chatCount(), count);
});

test('the message mode is limited to the known conversation modes', async () => {
  freshMock();
  const { chat } = await call('/api/chats', createBody());
  const url = `/api/chats/${chat.id}/messages`;
  for (const mode of ['root', 5]) {
    const body = intent({ prompt: 'mode', mode });
    const refused = await call(url, body);
    assert.deepEqual([refused.status, refused.code], [400, 'invalid_mode']);
    assert.equal(diskState(body.operationId), undefined);
  }
  assert.equal((await call(url, intent({ prompt: 'mode', mode: 'ask' }))).operation.state, 'accepted');
});

test('a busy agent is not acknowledged and the same operation can be retried', async () => {
  freshMock();
  const { chat } = await call('/api/chats', createBody());
  const url = `/api/chats/${chat.id}/messages`;
  seedMockChatRun(chat.id);
  const body = intent({ prompt: 'wait' });
  const busy = await call(url, body);
  assert.equal(busy.status, 409);
  assert.equal(busy.ok, false);
  assert.equal(busy.code, 'recipient_busy');
  assert.equal(busy.retryAfter, '5');
  assert.equal(busy.operation.state, 'pending');
  assert.equal(diskState(body.operationId).state, 'pending');
  freshMock();
  const sent = await call(url, body);
  assert.equal(sent.operation.state, 'accepted', JSON.stringify(sent));
  assert.equal(diskState(body.operationId).state, 'accepted');
});

test('reading an operation requires a signed-in owner session', async () => {
  freshMock();
  const body = createBody();
  await call('/api/chats', body);
  const url = `/api/chat-operations/${body.operationId}`;
  assert.equal((await call(url)).operation.state, 'accepted');
  for (const cookie of ['', agentCookie]) {
    const denied = await call(url, null, cookie);
    assert.equal(denied.status, 403);
    assert.equal(denied.operation, undefined);
    assert.equal((await call('/api/chats', createBody(), cookie)).status, 403);
    assert.equal((await call('/api/chat-operations/scope', null, cookie)).status, 403);
  }
  assert.equal((await call(`/api/chat-operations/${randomUUID()}`)).status, 404);
});

test('the scope identifier is stable per session and a mismatch refuses the send', async () => {
  freshMock();
  const scope = await call('/api/chat-operations/scope');
  assert.equal(scope.version, 1);
  assert.ok(scope.messageTransports.includes('claude'));
  assert.equal((await call('/api/chat-operations/scope')).scopeId, scope.scopeId);
  const other = `cr_session_http=${encodeURIComponent(createSession())}`;
  const next = await call('/api/chat-operations/scope', null, other);
  assert.equal(next.installationId, scope.installationId);
  assert.notEqual(next.scopeId, scope.scopeId);
  // A server restart: new process instance id, reopened store, same login session.
  resetServerInstanceIdForTests();
  closeChatOperationStores();
  const restarted = await call('/api/chat-operations/scope');
  assert.deepEqual([restarted.installationId, restarted.scopeId], [scope.installationId, scope.scopeId]);
  const accepted = await call('/api/chats', createBody({ operationScopeId: scope.scopeId }));
  assert.equal(accepted.operation.state, 'accepted', JSON.stringify(accepted));
  const refused = await call('/api/chats', createBody({ operationScopeId: scope.scopeId }), other);
  assert.equal(refused.code, 'operation_scope_mismatch');
});

test('old, malformed and future intents are refused without side effects; records outlive the intent window', async () => {
  freshMock();
  const count = await chatCount();
  const old = await call('/api/chats', createBody({ intentCreatedAt: Date.now() - MAX_INTENT_AGE_MS - 1000 }));
  assert.equal(old.status, 410);
  assert.equal(old.code, 'intent_expired');
  assert.equal((await call('/api/chats', createBody({ intentCreatedAt: Date.now() + 3600_000 }))).code, 'intent_in_future');
  assert.equal((await call('/api/chats', createBody({ intentCreatedAt: undefined }))).code, 'intent_created_at_required');
  assert.equal((await call('/api/chats', createBody({ operationId: 'x' }))).code, 'invalid_operation_id');
  assert.equal(await chatCount(), count);

  assert.ok(MAX_INTENT_AGE_MS >= 7 * 24 * 3600_000);
  assert.ok(OPERATION_RETENTION_MS > MAX_INTENT_AGE_MS);
  const body = createBody();
  await call('/api/chats', body);
  pruneChatOperations(Date.now() - OPERATION_RETENTION_MS);
  assert.equal(diskState(body.operationId).state, 'accepted');
  assert.ok(pruneChatOperations(Date.now() + 1000) > 0);
  assert.equal(diskState(body.operationId), undefined);
});

test('an older client without operationId behaves as before', async () => {
  freshMock();
  const before = await chatCount();
  const body = { agentTransport: 'claude', title: 'Legacy', workspaceFolder: '/tmp', initialMessage: 'hi' };
  const first = await call('/api/chats', body, '');
  const second = await call('/api/chats', body, '');
  assert.equal(first.status, 200);
  assert.deepEqual(Object.keys(first).sort(), ['chat', 'initialRun', 'ok', 'retryAfter', 'status']);
  assert.equal(first.initialRun.started, true);
  assert.notEqual(first.chat.id, second.chat.id);
  assert.equal(await chatCount(), before + 2);
  assert.equal((await getChatByIdAsync(first.chat.id)).title, 'Legacy');
});

test('history user records of chat operations carry operationId and messageId', async () => {
  const { withOperationIds } = await import('../lib/chat-operations/operation-request-id.js');
  const requestId = 'chatop:0123456789abcdef:op-abcdef12';
  const item = withOperationIds({ rec: { kind: 'localUser', text: 'hi', requestId } });
  assert.equal(item.rec.operationId, 'op-abcdef12');
  assert.equal(item.rec.messageId, requestId);
  const other = { rec: { kind: 'localUser', text: 'hi', requestId: 'delegation:1' } };
  assert.equal(withOperationIds(other), other);
  const { appendChatHistoryEvents, getChatHistorySince } = await import('../lib/persist/chat-history-service.js');
  await appendChatHistoryEvents('outbox-history-ids', '', [{ rec: { kind: 'localUser', text: 'hi', requestId } }]);
  const stored = await getChatHistorySince('outbox-history-ids', 0);
  assert.equal(stored.events[0].rec.operationId, 'op-abcdef12');
});

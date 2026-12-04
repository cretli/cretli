/**
 * MCP todo tools through both clients (in-process and remote HTTP), plus chat
 * history (`chats[]`) and id-prefix resolution.
 */
import { ISOLATED_DATA_DIR as dataDir } from './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import './fixtures/fake-transport.js';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { useChatsBackendFromEnv, registerChatsBackendTeardown } from './helpers/chats-backends.js';


await useChatsBackendFromEnv();
const { addChatAsync, loadChatsAsync } = await import('../lib/persist/chats-persist.js');
const { addTodo, loadTodosData, saveTodosData, updateTodo, writeTodoReview } = await import('../lib/persist/todos-legacy-adapter.js');
const { FEEDBACK_ROOT_MARKER } = await import('../lib/feedback-marker.js');
const { setBuiltinMcpRuntimeDeps } = await import('../lib/mcp/builtin/runtime-deps.js');
const { createInProcessMcpClient } = await import('../lib/mcp/mcp-inprocess-client.js');
const { createCretliMcpToolHandlers } = await import('../lib/mcp/mcp-builtin-tools.js');
const { TODO_MCP_TOOLS } = await import('../lib/mcp/builtin/todo-tools.js');
const { buildTodoChatIndex, enrichTodoItemsWithSourceChat } = await import('../lib/todo-source-chat.js');
const { CretliApiClient } = await import('../lib/remote-api-client.js');

let failed = 0;
function check(name, fn) {
  try {
    fn();
    console.log('OK:', name);
  } catch (err) {
    failed += 1;
    console.error('FAIL:', name);
    console.error(err && err.stack ? err.stack : String(err));
  }
}

// todo_start re-picks server-side for a freshly created orchestrator chat; the
// fake picker records each call and honours the preferred executor unless a
// test overrides `fakeStartPick.impl`.
const fakeStartPick = {
  calls: [],
  impl: null,
};
setBuiltinMcpRuntimeDeps({
  dataDir,
  workspaceDirForAgent: () => '',
  taskRuns: new Map(),
  todoStartModelPick: async (args, context) => {
    fakeStartPick.calls.push({ args, chatId: context?.session?.chatId });
    if (typeof fakeStartPick.impl === 'function') return fakeStartPick.impl(args, context);
    const preferred = args.prefer_models?.[0] || {};
    return {
      isError: false,
      content: [{ type: 'text', text: 'pick' }],
      structuredContent: { pick: { harness: preferred.harness, model: preferred.model, reason: 'pool member' }, pickId: `server-pick-${args.chat_id}` },
    };
  },
});

const root = mkdtempSync(path.join(os.tmpdir(), 'cr-todo-tools-ws-'));
const wsInProcess = path.join(root, 'in-process');
const wsPrefix = path.join(root, 'prefix');
const wsRemote = path.join(root, 'remote');
const wsRemotePrefix = path.join(root, 'remote-prefix');
const wsReview = path.join(root, 'review');
for (const dir of [wsInProcess, wsPrefix, wsRemote, wsRemotePrefix, wsReview]) mkdirSync(dir, { recursive: true });

const chatIp = await addChatAsync('sess-ip', 'In-process chat', null, wsInProcess, 'model-ip', { agentTransport: 'testfake', sdkMode: 'agent' });
const chatRemote = await addChatAsync('sess-remote', 'Remote chat', null, wsRemote, 'model-r', { agentTransport: 'sdk', sdkMode: 'agent' });

function handlersFor(client, chatId, workspaceFolder, harness) {
  return createCretliMcpToolHandlers(client, {
    chatId,
    workspaceFolder,
    harness,
    mode: 'agent',
    builtinClient: client,
  });
}

{
  const startTool = TODO_MCP_TOOLS.find((tool) => tool.name === 'todo_start');
  const record = { id: 'todo-start-cleanup-0001', title: 'First start', status: 'ready', updatedAt: '1' };
  let current = { ...record };
  const client = {
    async listTodos() { return [current]; },
    async startTodoAgent() {
      current = { ...current, status: 'doing', chatId: 'orchestrator-chat', updatedAt: '2' };
      return { chat: { id: 'orchestrator-chat' }, initialPrompt: 'start', todo: current };
    },
    async startDelegation() { return { ok: false, error: 'blocked' }; },
    async updateTodo({ status, expectedUpdatedAt }) {
      assert.equal(expectedUpdatedAt, current.updatedAt);
      current = { ...current, status, updatedAt: '3' };
      return current;
    },
  };
  await assert.rejects(() => startTool.handler({
    todo_id: record.id, harness: 'testfake', model: 'testfake/test', pick_id: 'pick', idempotency_key: 'cleanup-start',
  }, { client, session: { workspaceFolder: wsInProcess, chatId: chatIp.id, harness: 'testfake', mode: 'agent' } }));
  check('todo_start restores prior ready status when its first delegation fails', () => {
    assert.equal(current.status, 'ready');
  });
}

{
  // Regression: a failed todo_start must not leave a new orchestrator chat linked,
  // and must never delete a chat that may own a delegation record.
  const startTool = TODO_MCP_TOOLS.find((tool) => tool.name === 'todo_start');
  const session = { workspaceFolder: wsInProcess, chatId: chatIp.id, harness: 'testfake', mode: 'agent' };
  async function runScenario({ reused = false, delegation, throws = false, failUpdate = false }) {
    let current = { id: 'todo-start-rollback-0001', title: 'Rollback', status: 'ready', updatedAt: '1' };
    const deleted = [];
    const client = {
      async listTodos() { return [current]; },
      async startTodoAgent() {
        current = { ...current, status: 'doing', chatId: 'new-chat', orchestratorChatId: 'new-chat', updatedAt: '2' };
        return { chat: { id: 'new-chat' }, reused, initialPrompt: 'start', todo: current };
      },
      async startDelegation() {
        if (throws) throw new Error('transport lost');
        return delegation;
      },
      async updateTodo(patch) {
        if (patch.chatId !== undefined && failUpdate) throw new Error('cas conflict');
        current = { ...current, status: patch.status ?? current.status, updatedAt: '3' };
        if (patch.chatId !== undefined) current.chatId = patch.chatId || undefined;
        if (patch.orchestratorChatId !== undefined) current.orchestratorChatId = patch.orchestratorChatId || undefined;
        return current;
      },
      async deleteChat(id) { deleted.push(id); return { ok: true }; },
    };
    let error;
    try {
      await startTool.handler({ todo_id: current.id, harness: 'testfake', model: 'testfake/test', pick_id: 'pick', idempotency_key: 'rb' }, { client, session });
    } catch (err) { error = err; }
    return { current, deleted, error };
  }
  const noRecord = await runScenario({ delegation: { ok: false, error: 'chat_mismatch' } });
  check('todo_start rolls back the new chat link and deletes the chat when no delegation exists', () => {
    assert.ok(noRecord.error);
    assert.equal(noRecord.current.status, 'ready');
    assert.equal(noRecord.current.chatId, undefined);
    assert.equal(noRecord.current.orchestratorChatId, undefined);
    assert.deepEqual(noRecord.deleted, ['new-chat']);
  });
  const reusedRun = await runScenario({ reused: true, delegation: { ok: false, error: 'x' } });
  check('todo_start never deletes a reused chat', () => {
    assert.ok(reusedRun.error);
    assert.deepEqual(reusedRun.deleted, []);
  });
  const withRecord = await runScenario({ delegation: { ok: false, error: 'x', delegation: { id: 'd1' } } });
  check('todo_start keeps the chat when a delegation record exists', () => {
    assert.deepEqual(withRecord.deleted, []);
    assert.equal(withRecord.error.details?.orphan_chat_id, 'new-chat');
  });
  const thrown = await runScenario({ throws: true });
  check('todo_start keeps the chat but unlinks the todo when startDelegation throws', () => {
    assert.deepEqual(thrown.deleted, []);
    assert.equal(thrown.error.orphanChatId, 'new-chat');
    assert.equal(thrown.current.chatId, undefined);
  });
  const unlinkFails = await runScenario({ delegation: { ok: false, error: 'x' }, failUpdate: true });
  check('todo_start keeps the chat and reports it when the unlink fails', () => {
    assert.deepEqual(unlinkFails.deleted, []);
    assert.equal(unlinkFails.error.details?.orphan_chat_id, 'new-chat');
  });
}

{
  // Reports af1be650 / 83a3c9b7 / 61aae3d6: a caller cannot know the id of the
  // chat todo_start creates, so its pick_id must not gate a fresh chat.
  const startTool = TODO_MCP_TOOLS.find((tool) => tool.name === 'todo_start');
  const session = { workspaceFolder: wsInProcess, chatId: chatIp.id, harness: 'testfake', mode: 'agent' };
  async function runStart({ reused = false, args = {}, todo = {}, delegation = { ok: true, delegation: { id: 'deleg-x' } } } = {}) {
    let current = { id: 'todo-start-repick-0001', title: 'Repick', status: 'ready', updatedAt: '1', ...todo };
    const starts = [];
    const delegations = [];
    const deleted = [];
    fakeStartPick.calls = [];
    const client = {
      async listTodos() { return [current]; },
      async startTodoAgent(input) {
        starts.push(input);
        const id = reused ? (current.chatId || 'linked-chat') : `fresh-chat-${starts.length}`;
        current = { ...current, status: 'doing', chatId: id, updatedAt: '2' };
        return { chat: { id }, reused, initialPrompt: 'start', todo: current };
      },
      async startDelegation(input) { delegations.push(input); return typeof delegation === 'function' ? delegation(input) : delegation; },
      async updateTodo(patch) {
        current = { ...current, status: patch.status ?? current.status, updatedAt: '3' };
        if (patch.chatId !== undefined) current.chatId = patch.chatId || undefined;
        return current;
      },
      async deleteChat(id) { deleted.push(id); return { ok: true }; },
    };
    let result;
    let error;
    try {
      result = await startTool.handler({
        todo_id: current.id, harness: 'testfake', model: 'testfake/test', idempotency_key: 'repick', ...args,
      }, { client, session });
    } catch (err) { error = err; }
    return { result, error, starts, delegations, deleted, picks: fakeStartPick.calls.slice(), current };
  }

  const fresh = await runStart({ args: { pick_id: 'pick-for-other-chat' } });
  check('todo_start on a fresh todo re-picks for the new chat instead of chat_mismatch', () => {
    assert.equal(fresh.error, undefined);
    assert.equal(fresh.picks.length, 1);
    assert.equal(fresh.picks[0].args.chat_id, 'fresh-chat-1');
    assert.equal(fresh.picks[0].chatId, 'fresh-chat-1');
    assert.equal(fresh.picks[0].args.todo_id, 'todo-start-repick-0001');
    assert.equal(fresh.picks[0].args.role, 'implement');
    assert.deepEqual(fresh.picks[0].args.prefer_models, [{ harness: 'testfake', model: 'testfake/test' }]);
    assert.equal(fresh.delegations.length, 1);
    assert.equal(fresh.delegations[0].chatId, 'fresh-chat-1');
    assert.equal(fresh.delegations[0].pickId, 'server-pick-fresh-chat-1');
    assert.equal(fresh.delegations[0].harness, 'testfake');
    assert.equal(fresh.delegations[0].model, 'testfake/test');
    const pick = fresh.result.structuredContent.pick;
    assert.equal(pick.source, 'server');
    assert.equal(pick.reason, 'fresh_orchestrator_chat');
    assert.equal(pick.caller_pick_id, 'pick-for-other-chat');
    assert.equal(pick.requested_honoured, true);
    assert.match(fresh.result.content[0].text, /server-side pick server-pick-fresh-chat-1/);
  });

  const deletedOrch = await runStart({ todo: { orchestratorChatId: 'deleted-orch', chatId: 'deleted-orch' }, args: { pick_id: 'pick-for-deleted-orch' } });
  check('todo_start with a deleted orchestrator re-picks for the replacement chat', () => {
    assert.equal(deletedOrch.error, undefined);
    assert.equal(deletedOrch.delegations[0].chatId, 'fresh-chat-1');
    assert.equal(deletedOrch.delegations[0].pickId, 'server-pick-fresh-chat-1');
    assert.equal(deletedOrch.result.structuredContent.chat_reused, false);
  });

  const forced = await runStart({ todo: { chatId: 'linked-chat' }, args: { pick_id: 'pick-linked', force_new: true } });
  check('todo_start force_new re-picks for the fresh chat', () => {
    assert.equal(forced.error, undefined);
    assert.equal(forced.starts[0].body.forceNew, true);
    assert.equal(forced.picks.length, 1);
    assert.equal(forced.delegations[0].pickId, 'server-pick-fresh-chat-1');
  });

  const omitted = await runStart({});
  check('todo_start without pick_id picks server-side', () => {
    assert.equal(omitted.error, undefined);
    assert.equal(omitted.picks.length, 1);
    assert.equal(omitted.delegations[0].pickId, 'server-pick-fresh-chat-1');
    assert.equal(omitted.result.structuredContent.pick.caller_pick_id, null);
  });

  const omittedReused = await runStart({ reused: true, todo: { chatId: 'linked-chat' } });
  check('todo_start without pick_id on a reused chat picks server-side for that chat', () => {
    assert.equal(omittedReused.error, undefined);
    assert.equal(omittedReused.picks[0].args.chat_id, 'linked-chat');
    assert.equal(omittedReused.delegations[0].pickId, 'server-pick-linked-chat');
    assert.equal(omittedReused.result.structuredContent.pick.reason, 'pick_id_omitted');
  });

  const reusedOwnPick = await runStart({ reused: true, todo: { chatId: 'linked-chat' }, args: { pick_id: 'caller-pick' } });
  check('todo_start on a reused chat keeps the caller pick_id (no server re-pick)', () => {
    assert.equal(reusedOwnPick.error, undefined);
    assert.equal(reusedOwnPick.picks.length, 0);
    assert.equal(reusedOwnPick.delegations[0].pickId, 'caller-pick');
    assert.equal(reusedOwnPick.result.structuredContent.pick, undefined);
  });

  const reusedMismatch = await runStart({
    reused: true,
    todo: { chatId: 'linked-chat' },
    args: { pick_id: 'foreign-pick' },
    delegation: { ok: false, error: 'pick_id cannot back this start (chat_mismatch)' },
  });
  check('todo_start on a reused chat keeps chat_mismatch and names the chat to pick for', () => {
    assert.ok(reusedMismatch.error);
    assert.equal(reusedMismatch.error.code, 'CONFLICT');
    assert.match(reusedMismatch.error.message, /chat_mismatch/);
    assert.match(reusedMismatch.error.message, /chat_id=linked-chat/);
    assert.equal(reusedMismatch.error.details?.chat_id, 'linked-chat');
    assert.deepEqual(reusedMismatch.deleted, []);
  });

  fakeStartPick.impl = async () => ({
    isError: false,
    content: [{ type: 'text', text: 'pick' }],
    structuredContent: { pick: { harness: 'claude', model: 'claude-sonnet', reason: 'pool degraded' }, pickId: 'server-pick-alt' },
  });
  const substituted = await runStart({ args: { pick_id: 'old' } });
  check('todo_start uses the server pick and says so when the requested executor is not eligible', () => {
    assert.equal(substituted.error, undefined);
    assert.equal(substituted.delegations[0].harness, 'claude');
    assert.equal(substituted.delegations[0].model, 'claude-sonnet');
    assert.equal(substituted.delegations[0].pickId, 'server-pick-alt');
    assert.equal(substituted.result.structuredContent.pick.requested_honoured, false);
    assert.deepEqual(substituted.result.structuredContent.pick.used, { harness: 'claude', model: 'claude-sonnet' });
    assert.match(substituted.result.content[0].text, /NOTE: requested testfake\/testfake\/test was not eligible/);
  });

  fakeStartPick.impl = async () => ({
    isError: true,
    content: [{ type: 'text', text: 'MODEL_UNAVAILABLE: no candidate' }],
    structuredContent: { ok: false, code: 'MODEL_UNAVAILABLE', error: 'no candidate' },
  });
  const noPick = await runStart({});
  check('todo_start rolls back the fresh chat when the server-side pick fails', () => {
    assert.ok(noPick.error);
    assert.equal(noPick.error.code, 'MODEL_UNAVAILABLE');
    assert.match(noPick.error.message, /no candidate/);
    assert.equal(noPick.delegations.length, 0);
    assert.deepEqual(noPick.deleted, ['fresh-chat-1']);
    assert.equal(noPick.current.status, 'ready');
  });
  fakeStartPick.impl = null;
}

const ipClient = createInProcessMcpClient({ harness: 'testfake', chatId: chatIp.id, workspaceFolder: wsInProcess });
const ip = handlersFor(ipClient, chatIp.id, wsInProcess, 'testfake');

const feedbackContainer = addTodo(dataDir, wsInProcess, { title: 'Feedback root', body: FEEDBACK_ROOT_MARKER }).item;
const feedbackReport = addTodo(dataDir, wsInProcess, { title: 'Feedback report', parentId: feedbackContainer.id }).item;
const extractedFeedback = addTodo(dataDir, wsInProcess, { title: 'Extracted report', sourceTodoId: feedbackReport.id }).item;
const clearSource = await ip.todo_update({ todo_id: extractedFeedback.id, expected_updated_at: extractedFeedback.updatedAt,
  patch: { source_todo_id: '' } });
check('MCP source detachment retains server-owned feedback provenance', () => {
  assert.equal(clearSource.isError, false);
  const saved = loadTodosData(dataDir, wsInProcess).items.find((row) => row.id === extractedFeedback.id);
  assert.equal(saved.sourceTodoId, undefined);
  assert.deepEqual(saved.feedbackOrigin, { kind: 'extracted', rootId: feedbackContainer.id, reportId: feedbackReport.id });
});
const forgedCreate = await ip.todo_create({ title: 'Forged feedback', idempotency_key: 'forged-feedback', feedbackOrigin: {} });
const forgedUpdate = await ip.todo_update({ todo_id: extractedFeedback.id,
  expected_updated_at: loadTodosData(dataDir, wsInProcess).items.find((row) => row.id === extractedFeedback.id).updatedAt,
  patch: { feedback_origin: null } });
check('MCP create and update reject client feedback provenance', () => {
  assert.equal(forgedCreate.isError, true);
  assert.equal(forgedUpdate.isError, true);
  assert.deepEqual(loadTodosData(dataDir, wsInProcess).items.find((row) => row.id === extractedFeedback.id).feedbackOrigin,
    { kind: 'extracted', rootId: feedbackContainer.id, reportId: feedbackReport.id });
});

// --- In-process: createdByChatId + chats[] ---
const ipCreated = await ip.todo_create({ title: 'In-process task', status: 'ready', idempotency_key: 'ip-1' });
check('in-process todo_create succeeds and records the creator', () => {
  assert.equal(ipCreated.isError, false);
  assert.equal(ipCreated.structuredContent.item.created_by_chat_id, chatIp.id);
});
const ipId = ipCreated.structuredContent.item.id;

const perfCreated = await ip.todo_create({ title: 'Perf regression', body: 'Fix tagged perf issue', idempotency_key: 'perf-priority' });
check('perf-tagged todos default to high priority through MCP', () => {
  assert.equal(perfCreated.isError, false);
  assert.equal(loadTodosData(dataDir, wsInProcess).items.find((row) => row.id === perfCreated.structuredContent.item.id).priority, 'high');
});
const priorityChanged = await ip.todo_update({ todo_id: perfCreated.structuredContent.item.id,
  expected_updated_at: perfCreated.structuredContent.item.updated_at, patch: { priority: 'urgent' } });
check('MCP todo_update accepts and persists priority', () => {
  assert.equal(priorityChanged.isError, false);
  assert.equal(loadTodosData(dataDir, wsInProcess).items.find((row) => row.id === perfCreated.structuredContent.item.id).priority, 'urgent');
});
check('todo_update schema permits clearing priority with an empty string', () => {
  const updateTool = TODO_MCP_TOOLS.find((tool) => tool.name === 'todo_update');
  const prioritySchema = updateTool.inputSchema.properties.patch.properties.priority;
  assert.equal(prioritySchema.type, 'string');
  assert.ok(!prioritySchema.enum?.includes(''), 'Gemini rejects empty enum entries');
  const allowed = new RegExp(prioritySchema.pattern);
  for (const value of ['', 'urgent', 'high', 'normal', 'low', 'background']) {
    assert.ok(allowed.test(value), `Priority schema must accept ${JSON.stringify(value)}`);
  }
  for (const value of ['invalid', 'URGENT', 'urgent,high']) {
    assert.ok(!allowed.test(value), `Priority schema must reject ${JSON.stringify(value)}`);
  }
});
const priorityCleared = await ip.todo_update({ todo_id: perfCreated.structuredContent.item.id,
  expected_updated_at: priorityChanged.structuredContent.item.updated_at, patch: { priority: '' } });
check('MCP todo_update clears the persisted priority with an empty string', () => {
  assert.equal(priorityCleared.isError, false);
  assert.equal(loadTodosData(dataDir, wsInProcess).items.find((row) => row.id === perfCreated.structuredContent.item.id).priority, undefined);
});

// Report 564522a7: an over-long plan used to be cut silently on save.
const longPlanTodo = await ip.todo_create({ title: 'Long plan', body: 'Plan length limit', idempotency_key: 'long-plan-limit' });
const longPlanRejected = await ip.todo_update({ todo_id: longPlanTodo.structuredContent.item.id,
  expected_updated_at: longPlanTodo.structuredContent.item.updated_at, patch: { plan: { markdown: 'z'.repeat(32010) } } });
check('MCP todo_update rejects plan.markdown over the limit with the limit and the length', () => {
  assert.equal(longPlanRejected.isError, true);
  assert.match(longPlanRejected.content[0].text, /VALIDATION_ERROR/);
  assert.match(longPlanRejected.content[0].text, /32010 chars; the limit is 32000/);
  assert.equal(loadTodosData(dataDir, wsInProcess).items.find((row) => row.id === longPlanTodo.structuredContent.item.id).plan, undefined);
});
{
  const { WATCHER_MCP_TOOLS } = await import('../lib/mcp/builtin/watcher-tools.js');
  const watcherUpdate = WATCHER_MCP_TOOLS.find((tool) => tool.name === 'watcher_update');
  let forwarded = 0;
  const client = { async workspaceWatcherUpdate() { forwarded += 1; return { ok: true }; } };
  let error;
  try {
    await watcherUpdate.handler(
      { action: 'save_plan', todo_id: 'whatever-0001', expected_updated_at: '1', plan_markdown: 'q'.repeat(40000) },
      { client, session: { workspaceFolder: wsInProcess, chatId: chatIp.id, harness: 'testfake', mode: 'agent' } },
    );
  } catch (err) { error = err; }
  check('MCP watcher_update save_plan rejects plan_markdown over the limit', () => {
    assert.ok(error);
    assert.equal(error.code, 'VALIDATION_ERROR');
    assert.match(error.message, /40000 chars; the limit is 32000/);
    assert.equal(error.details?.length, 40000);
    assert.equal(forwarded, 0);
  });
}

const ipShown = await ip.todo_show({ todo_id: ipId });
check('in-process todo_show returns chats[] with the creator role', () => {
  const item = ipShown.structuredContent.item;
  const creator = item.chats.find((row) => row.id === chatIp.id);
  assert.ok(creator, 'chat missing from chats[]');
  assert.ok(creator.roles.includes('creator'));
  assert.equal(creator.deleted, false);
  const protocolPath = ipShown.structuredContent.execution_protocol_path;
  assert.ok(path.isAbsolute(protocolPath));
  assert.match(readFileSync(protocolPath, 'utf8'), /export const TODO_EXECUTION_WORKFLOW/);
  assert.ok(ipShown.content[0].text.includes(`execution_protocol_path: ${protocolPath}`));
});

// Commit assertions must reach the shared integration service unchanged.
{
  const integrationTool = TODO_MCP_TOOLS.find((tool) => tool.name === 'todo_integration');
  let recorded;
  const todo = { id: 'integration-commit-task', title: 'Integrated task', updatedAt: 'revision' };
  await integrationTool.handler({ todo_id: todo.id, action: 'confirm', expected_updated_at: 'revision', proof: { commit: 'abc1234' } }, {
    client: {
      listTodos: async () => [todo],
      recordTodoIntegration: async (input) => { recorded = input; return { ok: true, item: todo }; },
    },
    session: { workspaceFolder: wsInProcess, chatId: 'chat-test' },
  });
  check('todo_integration forwards abbreviated commit assertions', () => {
    assert.equal(recorded.proof.commit, 'abc1234');
    assert.equal(recorded.expectedUpdatedAt, 'revision');
  });
}

// --- Hierarchy through the real MCP client and persistence ---
const hierarchyRoot = await ip.todo_create({ title: 'Hierarchy root', status: 'ready', idempotency_key: 'hierarchy-root' });
const hierarchyId = hierarchyRoot.structuredContent.item.id;
const hierarchyFirst = await ip.todo_create({ title: 'First', status: 'ready', parent_id: hierarchyId, idempotency_key: 'hierarchy-first' });
const hierarchyLast = await ip.todo_create({ title: 'Last', status: 'ready', parent_id: hierarchyId, idempotency_key: 'hierarchy-last' });
const hierarchyShown = await ip.todo_show({ todo_id: hierarchyId });
check('todo_show exposes ordered direct children without claiming them', () => {
  const item = hierarchyShown.structuredContent.item;
  assert.equal(item.children_count, 2);
  assert.deepEqual(item.children.map((child) => child.id), [hierarchyFirst.structuredContent.item.id, hierarchyLast.structuredContent.item.id]);
  assert.deepEqual(item.children.map((child) => child.status), ['ready', 'ready']);
  assert.equal(item.has_plan, false);
  assert.equal(item.plan_approved_at, '');
  assert.equal(hierarchyShown.structuredContent.next_children_cursor, '');
  assert.match(hierarchyShown.content[0].text, /When the user requests execution/);
  assert.match(hierarchyShown.content[0].text, /read execution_protocol_path/);
  assert.match(hierarchyShown.content[0].text, /Inspection or planning alone does not authorize execution/);
  assert.doesNotMatch(hierarchyShown.content[0].text, /assignment=review|At the soft checkpoint/);
  assert.ok(hierarchyShown.content[0].text.length < 2500);
  assert.equal(hierarchyShown.structuredContent.execution_protocol_path, ipShown.structuredContent.execution_protocol_path);
});

const paginationRoot = await ip.todo_create({ title: 'Paged tree', idempotency_key: 'paged-tree' });
const paginationId = paginationRoot.structuredContent.item.id;
for (let i = 0; i < 22; i += 1) {
  await ip.todo_create({ title: `Step ${i}`, parent_id: paginationId, idempotency_key: `paged-child-${i}` });
}
const childrenPage1 = await ip.todo_show({ todo_id: paginationId });
const childrenPage2 = await ip.todo_show({ todo_id: paginationId, children_cursor: childrenPage1.structuredContent.next_children_cursor });
check('todo_show pages children independently of body', () => {
  assert.equal(childrenPage1.structuredContent.item.children_count, 22);
  assert.equal(childrenPage1.structuredContent.item.children.length, 20);
  assert.equal(childrenPage1.structuredContent.next_children_cursor, '20');
  assert.deepEqual(childrenPage2.structuredContent.item.children.map((child) => child.title), ['Step 20', 'Step 21']);
  assert.equal(childrenPage2.structuredContent.next_children_cursor, '');
  assert.equal(childrenPage1.structuredContent.revision, childrenPage2.structuredContent.revision);
});
await ip.todo_update({ todo_id: paginationId, expected_updated_at: childrenPage1.structuredContent.item.updated_at, patch: { plan: { markdown: 'Plan for all descendants' } } });
const draftParent = await ip.todo_show({ todo_id: paginationId, field: 'plan' });
check('todo_show exposes draft plan approval state', () => {
  assert.equal(draftParent.structuredContent.item.has_plan, true);
  assert.equal(draftParent.structuredContent.item.plan_approved_at, '');
  assert.equal(draftParent.structuredContent.item.plan, 'Plan for all descendants');
  assert.match(draftParent.content[0].text, /awaiting approval/);
});

async function setHierarchyStatus(id, status) {
  const shown = await ip.todo_show({ todo_id: id });
  return ip.todo_update({ todo_id: id, expected_updated_at: shown.structuredContent.item.updated_at, patch: { status } });
}
const premature = await setHierarchyStatus(hierarchyId, 'done');
const outOfOrder = await setHierarchyStatus(hierarchyLast.structuredContent.item.id, 'doing');
await setHierarchyStatus(hierarchyFirst.structuredContent.item.id, 'done');
const partialParent = await ip.todo_show({ todo_id: hierarchyId });
await setHierarchyStatus(hierarchyLast.structuredContent.item.id, 'done');
const completedParent = await ip.todo_show({ todo_id: hierarchyId });
check('MCP enforces sibling order and completes parents only after all children', () => {
  assert.equal(premature.isError, true);
  assert.match(premature.content[0].text, /VALIDATION_ERROR/);
  assert.equal(outOfOrder.isError, true);
  assert.equal(partialParent.structuredContent.item.status, 'doing');
  assert.equal(completedParent.structuredContent.item.status, 'done');
  assert.equal(completedParent.structuredContent.item.run_mode, 'sequential');
});

// --- In-process: id prefix + update links the calling chat ---
const ipPrefix = ipId.slice(0, 8);
const ipUpdated = await ip.todo_update({
  todo_id: ipPrefix,
  expected_updated_at: ipShown.structuredContent.item.updated_at,
  patch: { status: 'doing' },
});
check('in-process todo_update accepts an id prefix', () => {
  assert.equal(ipUpdated.isError, false);
  assert.equal(ipUpdated.structuredContent.item.id, ipId);
  assert.equal(ipUpdated.structuredContent.item.status, 'doing');
});

const ipShown2 = await ip.todo_show({ todo_id: ipId });
check('in-process todo_update links the caller and logs the status change', () => {
  const item = ipShown2.structuredContent.item;
  const linked = item.chats.find((row) => row.id === chatIp.id);
  assert.ok(linked.roles.includes('linked'));
  assert.ok(item.changelog.some((entry) => String(entry.text).includes('ready→doing')));
});

// --- Review is server-owned: an agent patch must be rejected ---
const ipReviewPatch = await ip.todo_update({
  todo_id: ipId,
  expected_updated_at: ipShown2.structuredContent.item.updated_at,
  patch: { review: { code: { state: 'passed' } } },
});
check('in-process todo_update rejects a review patch', () => {
  assert.equal(ipReviewPatch.isError, true);
  assert.match(ipReviewPatch.content[0].text, /VALIDATION_ERROR/);
  assert.match(ipReviewPatch.content[0].text, /review/);
});

const ipReviewSubjectPatch = await ip.todo_update({
  todo_id: ipId,
  expected_updated_at: ipShown2.structuredContent.item.updated_at,
  patch: { review_subject: 'code' },
});
check('in-process todo_update rejects a review_subject patch', () => {
  assert.equal(ipReviewSubjectPatch.isError, true);
  assert.match(ipReviewSubjectPatch.content[0].text, /VALIDATION_ERROR/);
  assert.match(ipReviewSubjectPatch.content[0].text, /review_subject/);
});

const ipCreateWithReview = await ip.todo_create({
  title: 'Review cannot be created',
  idempotency_key: 'ip-review-create',
  review: { code: { state: 'passed' } },
});
check('in-process todo_create never persists a review', () => {
  const created = ipCreateWithReview.structuredContent.item;
  const stored = loadTodosData(dataDir, wsInProcess).items.find((row) => row.id === created.id);
  assert.equal(stored.review, undefined);
});

// --- Review read surface: list fields, filter, show block, aggregate ---
const chatReview = await addChatAsync('sess-review', 'Review chat', null, wsReview, 'model-rv', { agentTransport: 'sdk', sdkMode: 'agent' });
const reviewClient = createInProcessMcpClient({ harness: 'sdk', chatId: chatReview.id, workspaceFolder: wsReview });
const reviewMcp = handlersFor(reviewClient, chatReview.id, wsReview, 'sdk');
const reviewParent = addTodo(dataDir, wsReview, { title: 'Review parent', status: 'doing' }).item;
const reviewLeaf = addTodo(dataDir, wsReview, { title: 'Review leaf', status: 'doing', parentId: reviewParent.id }).item;
const reviewEmpty = addTodo(dataDir, wsReview, { title: 'No review leaf', status: 'doing', parentId: reviewParent.id }).item;
const integrationAwaiting = addTodo(dataDir, wsReview, { title: 'Awaiting integration', status: 'done' }).item;
updateTodo(dataDir, wsReview, integrationAwaiting.id, { integration: { state: 'ready', appliedAt: '2026-10-11T00:00:00.000Z' } });
const integrationLegacy = addTodo(dataDir, wsReview, { title: 'Legacy confirmation', status: 'done' }).item;
updateTodo(dataDir, wsReview, integrationLegacy.id, { integration: { state: 'integrated' } });
writeTodoReview(dataDir, wsReview, reviewLeaf.id, {
  code: {
    state: 'passed',
    stateReason: 'fresh_review',
    subject: 'code',
    subjectSource: 'explicit',
    reviewerCount: 2,
    reviewers: [
      { delegationId: 'd1', attemptId: 'a1', harness: 'testfakeb', model: 'flash', status: 'completed', verdict: 'PASS', usable: true, independence: 'different_base_model' },
      { delegationId: 'd2', attemptId: 'a2', harness: 'claude', model: 'sonnet', status: 'completed', verdict: 'PASS', usable: true, independence: 'different_base_model' },
    ],
    independence: { independent: true, class: 'different_base_model', reference: 'implementer' },
    implementer: { delegationId: 'impl', attemptId: 'ia', role: 'implement', harness: 'codex', model: 'gpt' },
    material: { current: true, kind: 'trusted', reason: 'fresh_review' },
  },
  plan: { state: 'none', stateReason: 'no_review', subject: 'plan', subjectSource: 'default' },
});

const reviewList = await reviewMcp.todo_list({ limit: 100 });
check('todo_list exposes the four review fields on a leaf', () => {
  const row = reviewList.structuredContent.items.find((item) => item.id === reviewLeaf.id);
  assert.ok(row, 'review leaf missing from list');
  assert.equal(row.review_state, 'passed');
  assert.equal(row.review_plan_state, 'none');
  assert.deepEqual(row.review_reviewer, { harness: 'testfakeb', model: 'flash', count: 2 });
  assert.equal(row.review_independence, 'different_base_model');
});

check('todo_list reports none for a missing snapshot and empty fields for a container', () => {
  const rows = reviewList.structuredContent.items;
  const emptyLeaf = rows.find((item) => item.id === reviewEmpty.id);
  assert.equal(emptyLeaf.review_state, 'none');
  assert.equal(emptyLeaf.review_reviewer, null);
  const parent = rows.find((item) => item.id === reviewParent.id);
  assert.equal(parent.review_state, '', 'a container has no own leaf state');
  assert.equal(parent.review_reviewer, null);
});

const integrationFiltered = await reviewMcp.todo_list({ integration: 'awaiting', limit: 100 });
check('MCP TODO list exposes and filters derived integration summaries', () => {
  const awaiting = reviewList.structuredContent.items.find((item) => item.id === integrationAwaiting.id);
  const legacy = reviewList.structuredContent.items.find((item) => item.id === integrationLegacy.id);
  assert.equal(awaiting.integration_summary.state, 'awaiting');
  assert.equal(awaiting.integration_summary.detail, 'working_directory_applied');
  assert.equal(legacy.integration_summary.state, 'unconfirmed');
  assert.equal(legacy.integration_summary.detail, 'legacy_confirmation');
  assert.deepEqual(integrationFiltered.structuredContent.items.map((item) => item.id), [integrationAwaiting.id]);
});

const reviewFiltered = await reviewMcp.todo_list({ review: 'passed', limit: 100 });
const reviewPlanNone = await reviewMcp.todo_list({ review: 'plan:none', limit: 100 });
const reviewInvalid = await reviewMcp.todo_list({ review: 'banana' });
check('todo_list review filter matches leaves only', () => {
  const passedIds = reviewFiltered.structuredContent.items.map((item) => item.id);
  assert.ok(passedIds.includes(reviewLeaf.id));
  assert.equal(passedIds.includes(reviewParent.id), false);
  assert.equal(passedIds.includes(reviewEmpty.id), false);
  assert.ok(reviewPlanNone.structuredContent.items.some((item) => item.id === reviewEmpty.id));
  assert.equal(reviewInvalid.isError, true);
  assert.match(reviewInvalid.content[0].text, /VALIDATION_ERROR/);
});

const compactList = await reviewMcp.todo_list({ compact: true, limit: 100 });
const fieldsList = await reviewMcp.todo_list({ fields: ['status', 'parent_id'], limit: 100 });
const tinyPage = await reviewMcp.todo_list({ max_chars: 500, limit: 100 });
const tinyPage2 = tinyPage.structuredContent.next_cursor
  ? await reviewMcp.todo_list({ max_chars: 500, limit: 100, cursor: tinyPage.structuredContent.next_cursor })
  : null;
check('todo_list compact/fields project rows and keep dedicated fields available explicitly', () => {
  const row = compactList.structuredContent.items[0];
  assert.deepEqual(Object.keys(row).sort(), ['id', 'status', 'title']);
  assert.ok(compactList.structuredContent.items.every((item) => item.title.length <= 80));
  assert.deepEqual(Object.keys(fieldsList.structuredContent.items[0]).sort(), ['id', 'parent_id', 'status']);
  assert.ok('body_preview' in reviewList.structuredContent.items[0], 'default rows keep the full fields');
});
check('todo_list max_chars ends the page early with a cursor that continues without gaps', () => {
  const total = reviewList.structuredContent.items.length;
  assert.ok(total >= 3, 'fixture has several todos');
  assert.ok(tinyPage.structuredContent.items.length >= 1);
  assert.ok(tinyPage.structuredContent.items.length < total, 'size cap shortened the page');
  assert.equal(tinyPage.structuredContent.truncated_by_size, true);
  assert.equal(tinyPage2.structuredContent.items[0].id, reviewList.structuredContent.items[tinyPage.structuredContent.items.length].id);
});

const reviewShown = await reviewMcp.todo_show({ todo_id: reviewLeaf.id });
check('todo_show returns the full review block with reviewer, subject and independence', () => {
  const review = reviewShown.structuredContent.item.review;
  assert.equal(review.code.state, 'passed');
  assert.equal(review.code.subject, 'code');
  assert.equal(review.code.reviewers.length, 2);
  assert.equal(review.code.reviewers[0].harness, 'testfakeb');
  assert.equal(review.code.independence.class, 'different_base_model');
  assert.equal(review.code.implementer.model, 'gpt');
  assert.equal(review.plan.state, 'none');
  assert.equal(reviewShown.structuredContent.item.review_state, 'passed');
  assert.match(reviewShown.content[0].text, /review: code=passed/);
});

const parentShown = await reviewMcp.todo_show({ todo_id: reviewParent.id });
check('todo_show on a container derives the aggregate from direct children', () => {
  const review = parentShown.structuredContent.item.review;
  assert.equal(review.aggregate.source, 'children');
  assert.equal(review.aggregate.code.passed, 1);
  assert.equal(review.aggregate.code.none, 1);
  assert.equal(review.aggregate.plan.none, 2);
  assert.equal(parentShown.structuredContent.item.review_state, '');
});

// --- Prefix resolution: unique / collision / missing (in-process) ---
function seedWorkspace(workspaceFolder, items) {
  saveTodosData(dataDir, workspaceFolder, {
    version: 3,
    updatedAt: '2026-01-01T00:00:00.000Z',
    items: items.map((item) => ({
      status: 'idea',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      ...item,
    })),
    idempotency: {},
  });
}
seedWorkspace(wsPrefix, [
  { id: 'abcdef12-0000-4000-8000-000000000001', title: 'One' },
  { id: 'abcdef12-0000-4000-8000-000000000002', title: 'Two' },
  { id: 'ffffffff-0000-4000-8000-000000000003', title: 'Three' },
]);
const chatPrefix = await addChatAsync('sess-prefix', 'Prefix chat', null, wsPrefix, 'model-p', { agentTransport: 'sdk', sdkMode: 'agent' });
const prefixClient = createInProcessMcpClient({ harness: 'sdk', chatId: chatPrefix.id, workspaceFolder: wsPrefix });
const prefix = handlersFor(prefixClient, chatPrefix.id, wsPrefix, 'sdk');

const prefixUnique = await prefix.todo_show({ todo_id: 'ffffffff' });
check('in-process prefix: a unique 8-char prefix resolves', () => {
  assert.equal(prefixUnique.isError, false);
  assert.equal(prefixUnique.structuredContent.item.id, 'ffffffff-0000-4000-8000-000000000003');
});

const prefixCollision = await prefix.todo_show({ todo_id: 'abcdef12' });
check('in-process prefix: a colliding prefix is VALIDATION_ERROR with candidates', () => {
  assert.equal(prefixCollision.isError, true);
  assert.match(prefixCollision.content[0].text, /VALIDATION_ERROR/);
  assert.match(prefixCollision.content[0].text, /abcdef12-0000-4000-8000-000000000001/);
  assert.match(prefixCollision.content[0].text, /abcdef12-0000-4000-8000-000000000002/);
});

const prefixMissing = await prefix.todo_show({ todo_id: '99999999' });
check('in-process prefix: no match is NOT_FOUND', () => {
  assert.equal(prefixMissing.isError, true);
  assert.match(prefixMissing.content[0].text, /NOT_FOUND/);
});

const prefixTooShort = await prefix.todo_show({ todo_id: 'abc' });
check('in-process prefix: shorter than 8 chars is NOT_FOUND, not a collision', () => {
  assert.equal(prefixTooShort.isError, true);
  assert.match(prefixTooShort.content[0].text, /NOT_FOUND/);
});

// --- Remote client over HTTP ---
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const send = (status, body, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
  const readBody = () => new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => resolve(JSON.parse(raw || '{}')));
  });
  const todosPayload = async (cwd) => {
    const data = loadTodosData(dataDir, cwd);
    const index = buildTodoChatIndex(await loadChatsAsync(), { workspaceFolder: cwd });
    return {
      ok: true,
      cwd,
      version: data.version,
      updatedAt: data.updatedAt,
      items: enrichTodoItemsWithSourceChat(data.items, index, cwd),
    };
  };
  if (req.method === 'POST' && url.pathname === '/api/login') {
    send(200, { ok: true, csrfToken: 'csrf-tools' }, { 'Set-Cookie': 'cr_session=tools; Path=/; HttpOnly' });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/todos') {
    send(200, await todosPayload(url.searchParams.get('workspaceFolder')));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/todos') {
    readBody().then((body) => {
      const cwd = body.workspaceFolder;
      const saved = addTodo(dataDir, cwd, { ...body, strictStatus: body.strictStatus === true });
      send(200, { ...todosPayload(cwd), item: saved.item, replayed: saved.replayed === true });
    });
    return;
  }
  if (req.method === 'PATCH' && url.pathname.startsWith('/api/todos/')) {
    const todoId = decodeURIComponent(url.pathname.slice('/api/todos/'.length));
    readBody().then((body) => {
      const cwd = body.workspaceFolder;
      const saved = updateTodo(dataDir, cwd, todoId, { ...body, strictStatus: body.strictStatus === true });
      send(200, { ...todosPayload(cwd), item: saved.items.find((row) => row.id === todoId) || null });
    });
    return;
  }
  send(404, { ok: false, error: 'Not found' });
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

try {
  const remoteClient = new CretliApiClient({ baseUrl, password: 'tools' });
  const remote = handlersFor(remoteClient, chatRemote.id, wsRemote, 'sdk');

  const rCreated = await remote.todo_create({ title: 'Remote task', status: 'ready', idempotency_key: 'r-1' });
  check('remote todo_create succeeds and records the creator', () => {
    assert.equal(rCreated.isError, false);
    assert.equal(rCreated.structuredContent.item.created_by_chat_id, chatRemote.id);
  });
  const rId = rCreated.structuredContent.item.id;

  const rShown = await remote.todo_show({ todo_id: rId });
  check('remote todo_show returns chats[] with the creator role', () => {
    const item = rShown.structuredContent.item;
    const creator = item.chats.find((row) => row.id === chatRemote.id);
    assert.ok(creator, 'chat missing from chats[]');
    assert.ok(creator.roles.includes('creator'));
  });

  const rUpdated = await remote.todo_update({
    todo_id: rId.slice(0, 8),
    expected_updated_at: rShown.structuredContent.item.updated_at,
    patch: { status: 'doing' },
  });
  check('remote todo_update accepts an id prefix and links the caller', () => {
    assert.equal(rUpdated.isError, false);
    assert.equal(rUpdated.structuredContent.item.id, rId);
    assert.equal(rUpdated.structuredContent.item.status, 'doing');
  });

  const rShown2 = await remote.todo_show({ todo_id: rId });
  check('remote todo_show reports the linked caller and the status changelog', () => {
    const item = rShown2.structuredContent.item;
    const linked = item.chats.find((row) => row.id === chatRemote.id);
    assert.ok(linked.roles.includes('linked'));
    assert.ok(item.changelog.some((entry) => String(entry.text).includes('ready→doing')));
  });

  const rReviewPatch = await remote.todo_update({
    todo_id: rId,
    expected_updated_at: rShown2.structuredContent.item.updated_at,
    patch: { review: { code: { state: 'passed' } } },
  });
  check('remote todo_update rejects a review patch', () => {
    assert.equal(rReviewPatch.isError, true);
    assert.match(rReviewPatch.content[0].text, /VALIDATION_ERROR/);
    assert.match(rReviewPatch.content[0].text, /review/);
  });

  seedWorkspace(wsRemotePrefix, [
    { id: 'abcdef12-1111-4000-8000-000000000001', title: 'Remote one' },
    { id: 'abcdef12-1111-4000-8000-000000000002', title: 'Remote two' },
    { id: 'ffffffff-1111-4000-8000-000000000003', title: 'Remote three' },
  ]);
  const chatRemotePrefix = await addChatAsync('sess-rp', 'Remote prefix chat', null, wsRemotePrefix, 'model-rp', { agentTransport: 'sdk', sdkMode: 'agent' });
  const remotePrefix = handlersFor(remoteClient, chatRemotePrefix.id, wsRemotePrefix, 'sdk');

  const rUnique = await remotePrefix.todo_show({ todo_id: 'ffffffff' });
  check('remote prefix: a unique 8-char prefix resolves', () => {
    assert.equal(rUnique.isError, false);
    assert.equal(rUnique.structuredContent.item.id, 'ffffffff-1111-4000-8000-000000000003');
  });

  const rCollision = await remotePrefix.todo_show({ todo_id: 'abcdef12' });
  check('remote prefix: a colliding prefix is VALIDATION_ERROR with candidates', () => {
    assert.equal(rCollision.isError, true);
    assert.match(rCollision.content[0].text, /VALIDATION_ERROR/);
    assert.match(rCollision.content[0].text, /abcdef12-1111-4000-8000-000000000001/);
  });

  const rMissing = await remotePrefix.todo_show({ todo_id: '99999999' });
  check('remote prefix: no match is NOT_FOUND', () => {
    assert.equal(rMissing.isError, true);
    assert.match(rMissing.content[0].text, /NOT_FOUND/);
  });

// --- todo_start: tree-root orchestrator vs delegation depth ---
{
  const startTool = TODO_MCP_TOOLS.find((tool) => tool.name === 'todo_start');
  const wsStart = path.join(root, 'ws-start-depth');
  mkdirSync(wsStart, { recursive: true });
  const items = [
    { id: 'aaaaaaaa-0000-4000-8000-000000000001', title: 'Root', parentId: '' },
    { id: 'aaaaaaaa-0000-4000-8000-000000000002', title: 'Child', parentId: 'aaaaaaaa-0000-4000-8000-000000000001' },
  ];
  const makeClient = (calls) => ({
    listTodos: async () => items,
    startTodoAgent: async () => ({ chat: { id: 'orch-chat' }, initialPrompt: 'You orchestrate the entire subtree', todo: null, reused: false, worktree: false }),
    startDelegation: async (input) => { calls.push(input); return { ok: true, delegation: { id: 'deleg-1' } }; },
  });
  const run = (client, todoId) => startTool.handler(
    { todo_id: todoId, harness: 'claude', model: 'm', pick_id: 'p1', idempotency_key: 'k1' },
    { client, session: { chatId: 'c1', workspaceFolder: wsStart, harness: 'testfake', mode: 'agent' } },
  );
  const prevDepth = process.env.CRETLI_DELEGATION_MAX_DEPTH;
  try {
    delete process.env.CRETLI_DELEGATION_MAX_DEPTH;
    const calls1 = [];
    const r1 = await run(makeClient(calls1), items[0].id);
    check('todo_start tree root with max depth 1 starts no delegation and returns the orchestrator fallback', () => {
      assert.equal(calls1.length, 0);
      const sc = r1.structuredContent;
      assert.equal(sc.orchestrator, true);
      assert.equal(sc.chat_id, 'orch-chat');
      assert.equal(sc.delegation, null);
      assert.equal(sc.initial_prompt, 'You orchestrate the entire subtree');
      assert.equal(sc.max_depth, 1);
      assert.ok(sc.warning && sc.next_step);
      assert.doesNotMatch(r1.content[0].text, /^Started TODO/);
    });
    const runs = [];
    const runClient = {
      ...makeClient([]),
      startTodoOrchestratorRun: async (input) => { runs.push(input); return { runId: 'run-1', accepted: true }; },
    };
    const r1b = await run(runClient, items[0].id);
    check('todo_start tree root with max depth 1 sends the initial prompt as a depth-0 chat run', () => {
      assert.equal(runs.length, 1);
      assert.equal(runs[0].chatId, 'orch-chat');
      assert.equal(runs[0].prompt, 'You orchestrate the entire subtree');
      assert.equal(runs[0].requestId, `todo_start:${items[0].id}:k1`);
      const sc = r1b.structuredContent;
      assert.equal(sc.orchestrator, true);
      assert.equal(sc.delegation, null);
      assert.deepEqual(sc.run, { run_id: 'run-1', accepted: true, depth: 0 });
      assert.equal(sc.depth, 0);
      assert.equal(sc.warning, undefined);
      assert.match(r1b.content[0].text, /^Started TODO/);
    });
    const busyClient = {
      ...makeClient([]),
      startTodoOrchestratorRun: async () => { throw Object.assign(new Error('busy'), { code: 'recipient_busy' }); },
    };
    const r1c = await run(busyClient, items[0].id);
    check('todo_start tree root falls back to warning + next_step when the chat run cannot start', () => {
      const sc = r1c.structuredContent;
      assert.equal(sc.initial_prompt, 'You orchestrate the entire subtree');
      assert.match(sc.warning, /recipient_busy/);
      assert.ok(sc.next_step);
    });
    process.env.CRETLI_DELEGATION_MAX_DEPTH = '2';
    const calls2 = [];
    const r2 = await run(makeClient(calls2), items[0].id);
    check('todo_start tree root with max depth 2 starts the delegation with a child grant', () => {
      assert.equal(calls2.length, 1);
      assert.equal(calls2[0].allowChildDelegations, true);
      assert.equal(r2.structuredContent.orchestrator, true);
      assert.equal(r2.structuredContent.max_depth, 2);
      assert.equal(r2.structuredContent.remaining_depth, 1);
    });
    delete process.env.CRETLI_DELEGATION_MAX_DEPTH;
    const calls3 = [];
    const r3 = await run(makeClient(calls3), items[1].id);
    check('todo_start leaf is unchanged at max depth 1', () => {
      assert.equal(calls3.length, 1);
      assert.equal(calls3[0].allowChildDelegations, true);
      assert.match(r3.content[0].text, /^Started TODO/);
      assert.equal(r3.structuredContent.orchestrator, undefined);
    });
  } finally {
    if (prevDepth === undefined) delete process.env.CRETLI_DELEGATION_MAX_DEPTH;
    else process.env.CRETLI_DELEGATION_MAX_DEPTH = prevDepth;
  }
}
} finally {
  server.close();
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}

process.exit(failed ? 1 : 0);

registerChatsBackendTeardown();

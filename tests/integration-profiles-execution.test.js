/**
 * Credential profile pinning with the rollout gate ON
 * (`CRETLI_INTEGRATION_PROFILES_ENABLED=1`): chat runs, delegations (same and
 * cross harness), recovery resume and watcher cycles resolve one profile before
 * anything is queued, persist it, and never fall back to another profile or a
 * default changed after enqueue.
 */
import { ISOLATED_DATA_DIR } from './helpers/isolated-data-dir.js';
import './fixtures/fake-transport.js';
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { addChat, getChatById } from '../lib/persist/chats-legacy-store.js';
import { createDelegationService, finishDelegation, releaseDelegationRunSlot } from '../lib/delegation-service.js';
import { getDelegationById } from '../lib/persist/delegations-persist.js';
import { registerMockChatRunAdapter, patchMockChatRun, listMockChatRunChatIds } from '../lib/chat-run/mock-adapter.ts';
import { conversationForkArgs } from '../lib/persist/chats-backend-domain.js';
import { findPairResumeSource } from '../lib/delegation-session-resume.js';
import { registerChatsRoutes } from '../lib/routes/chats-routes.js';
import { updateChatAsync } from '../lib/persist/chats-persist.js';
import { startChatRun } from '../lib/chat-run-service.js';
import { INTEGRATION_PROFILE_ADAPTERS } from '../lib/integration-profiles/contract.js';
import { pinNewChatProfile } from '../lib/integration-profiles/execution.js';
import { loadProfileRegistry, saveProfileRegistry } from '../lib/integration-profiles/registry.js';
import { defaultCheckCredentialProfile } from '../lib/recovery/recovery-resume.ts';
import { addTodo, getTodoById } from '../lib/persist/todos-legacy-adapter.js';
import { getWorkspaceWatcher, upsertWorkspaceWatcher } from '../lib/persist/workspace-watchers-persist.js';
import { startWorkspaceWatcherCycle } from '../lib/workspace-watcher-cycle.js';
import { findDelegationByChildChatId } from '../lib/persist/delegations-persist.js';
import { isTerminalDelegationStatus } from '../lib/delegation-status.js';

const A = 'testfake';
const B = 'testfakeb';
const GATE = 'CRETLI_INTEGRATION_PROFILES_ENABLED';

// Test-only adapters for the fake transports; production registers none.
INTEGRATION_PROFILE_ADAPTERS.registerAdapter({ harness: A, isolation: 'profile' });
INTEGRATION_PROFILE_ADAPTERS.registerAdapter({ harness: B, isolation: 'profile' });
registerMockChatRunAdapter(A);
registerMockChatRunAdapter(B);

const profile = (id, harness, extra = {}) => ({ id, harness, label: id, isolation: 'profile', status: 'active', authMethod: 'oauth', identityGeneration: 1, ...extra });

function seedRegistry(extra = {}) {
  saveProfileRegistry({
    profiles: [
      profile('profile:a1', A),
      profile('profile:b1', B, { endpoint: 'https://api.example.test/v1', billingAccountId: 'acct-confirmed' }),
      profile('profile:b2', B),
      ...(extra.profiles || []),
    ],
    defaults: { [A]: 'profile:a1', [B]: 'profile:b1', ...(extra.defaults || {}) },
  });
}

function setRegistryProfile(id, patch) {
  const doc = loadProfileRegistry();
  doc.profiles = doc.profiles.map(row => (row.id === id ? { ...row, ...patch } : row));
  // A default must point at an active profile; drop it when the profile is retired.
  if (patch.status && patch.status !== 'active') {
    doc.defaults = Object.fromEntries(Object.entries(doc.defaults).filter(([, value]) => value !== id));
  }
  saveProfileRegistry(doc);
}

function newPinnedChat(harness = A, extras = {}) {
  const pin = pinNewChatProfile({ harness, registry: loadProfileRegistry() });
  return addChat(crypto.randomUUID(), 'Parent', null, ISOLATED_DATA_DIR, `${harness}/model`, {
    agentTransport: harness, sdkMode: 'agent', ...pin, ...extras,
  });
}

function service() {
  return createDelegationService({
    workspaceDirForAgent: () => ISOLATED_DATA_DIR,
    dataDir: ISOLATED_DATA_DIR,
    isModelAvailable: () => true,
  });
}

async function waitFor(check, timeout = 3000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error('waitFor timed out');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

const startChild = (svc, parent, executor, key) => svc.createAndStart({
  parentChatId: parent.id, sourceKind: 'text', taskText: 'Do the work.',
  assignment: 'implement', executionMode: 'agent',
  executor: { model: `${executor.transport}/model`, ...executor },
  idempotencyKey: key,
});

afterEach(() => {
  for (const chatId of listMockChatRunChatIds()) {
    const row = findDelegationByChildChatId(chatId);
    if (row && !isTerminalDelegationStatus(row.status)) finishDelegation(row, { status: 'completed', report: 'TASK: implement\nVERDICT: PASS' });
    const latest = row ? getDelegationById(row.id) : null;
    if (latest) releaseDelegationRunSlot(latest);
    patchMockChatRun(chatId, { busy: false, waitingForInput: false });
  }
  delete process.env[GATE];
});

test('the gate is off by default and leaves chat creation without a pin', () => {
  delete process.env[GATE];
  const chat = addChat(crypto.randomUUID(), 'Plain', null, ISOLATED_DATA_DIR, `${A}/model`, { agentTransport: A });
  assert.equal(chat.credentialProfileId, undefined);
});

test('a chat run persists the full profile snapshot and refuses a stale native session generation', async () => {
  process.env[GATE] = '1';
  seedRegistry();
  const chat = newPinnedChat(B);
  assert.equal(chat.credentialProfileId, 'profile:b1');
  assert.deepEqual(chat.credentialProfileMap, { [A]: 'profile:a1', [B]: 'profile:b1' });
  const started = await startChatRun({ chatId: chat.id, prompt: 'hello', requestId: `req-${chat.id}` });
  assert.equal(started.accepted, true);
  // B mirrors the deepseek profile: its native session id lives in deepseekSessionId.
  const withSession = newPinnedChat(B, { deepseekSessionId: 'native-1' });
  setRegistryProfile('profile:b1', { identityGeneration: 2 });
  await assert.rejects(startChatRun({ chatId: withSession.id, prompt: 'again', requestId: `req-${withSession.id}` }), { code: 'profile_identity_generation_stale' });
  // Without a native session the chat simply adopts the new generation.
  const fresh = newPinnedChat(B);
  patchMockChatRun(chat.id, { busy: false, waitingForInput: false });
  await startChatRun({ chatId: fresh.id, prompt: 'go', requestId: `req-${fresh.id}` });
  assert.equal(getChatById(fresh.id).credentialProfileGeneration, 2);
  setRegistryProfile('profile:b1', { status: 'archived' });
  await assert.rejects(startChatRun({ chatId: fresh.id, prompt: 'no fallback', requestId: `req2-${fresh.id}` }), { code: 'profile_unavailable' });
});

test('delegations: same harness inherits, cross harness uses the frozen map, and a default changed after enqueue is ignored', async () => {
  process.env[GATE] = '1';
  seedRegistry();
  const parent = newPinnedChat(A);
  const svc = service();

  const same = await startChild(svc, parent, { transport: A }, 'same-harness');
  assert.equal(same.ok, true, JSON.stringify(same));
  const sameRow = getDelegationById(same.delegation.id);
  assert.equal(sameRow.executor.credentialProfileId, 'profile:a1');
  assert.equal(getChatById(sameRow.childChatId).credentialProfileId, 'profile:a1');

  // The parent's slot is busy, so this job is QUEUED with its profile already resolved.
  const cross = await startChild(svc, parent, { transport: B }, 'cross-harness');
  assert.equal(cross.ok, true, JSON.stringify(cross));
  const queued = getDelegationById(cross.delegation.id);
  assert.equal(queued.status, 'queued');
  assert.equal(queued.executor.credentialProfileId, 'profile:b1', 'resolved before the queue');

  // The default for B changes AFTER enqueue; the drained job keeps profile:b1.
  const doc = loadProfileRegistry();
  saveProfileRegistry({ ...doc, defaults: { ...doc.defaults, [B]: 'profile:b2' } });
  finishDelegation(sameRow, { status: 'completed', report: 'TASK: implement\nVERDICT: PASS' });
  releaseDelegationRunSlot(getDelegationById(sameRow.id));
  patchMockChatRun(sameRow.childChatId, { busy: false, waitingForInput: false });
  await svc.drainQueue?.(parent.id);
  const started = await waitFor(() => {
    const row = getDelegationById(cross.delegation.id);
    return row.childChatId && getChatById(row.childChatId) ? row : null;
  });
  assert.equal(started.executor.credentialProfileId, 'profile:b1');
  const child = getChatById(started.childChatId);
  assert.equal(child.credentialProfileId, 'profile:b1', 'frozen map, not the newer default');
  assert.deepEqual(child.credentialProfileMap, parent.credentialProfileMap, 'nested starts resolve the same way');

  // Replaying the same idempotency key returns the stored job, not a re-resolution.
  const replay = await startChild(svc, parent, { transport: B }, 'cross-harness');
  assert.equal(replay.delegation.id, cross.delegation.id);
  assert.equal(getDelegationById(replay.delegation.id).executor.credentialProfileId, 'profile:b1');
});

test('delegations fail closed: foreign-harness, unavailable, conflicting and unmapped profiles', async () => {
  process.env[GATE] = '1';
  seedRegistry();
  const parent = newPinnedChat(A);
  const svc = service();
  const foreign = await startChild(svc, parent, { transport: B, credentialProfileId: 'profile:a1' }, 'foreign');
  assert.equal(foreign.code, 'profile_harness_mismatch');
  const conflict = await startChild(svc, parent, { transport: A, credentialProfileId: 'profile:a-other' }, 'conflict');
  assert.equal(conflict.code, 'profile_pin_conflict');
  setRegistryProfile('profile:b1', { status: 'archived' });
  const archived = await startChild(svc, parent, { transport: B }, 'archived');
  assert.equal(archived.code, 'profile_unavailable', 'never falls back to profile:b2');
  // A parent created while B had no usable default has no map entry for B.
  const doc = loadProfileRegistry();
  const { [B]: _dropped, ...defaults } = doc.defaults;
  saveProfileRegistry({ ...doc, defaults });
  const unmappedParent = newPinnedChat(A);
  const unmapped = await startChild(svc, unmappedParent, { transport: B }, 'unmapped');
  assert.equal(unmapped.code, 'profile_cross_harness_unmapped');
});

test('a legacy-pinned parent delegates cross-harness to the legacy profile of that harness', async () => {
  process.env[GATE] = '1';
  seedRegistry();
  // Created before the rollout: no pin at all.
  delete process.env[GATE];
  const legacyParent = addChat(crypto.randomUUID(), 'Old', null, ISOLATED_DATA_DIR, `${A}/model`, { agentTransport: A, sdkMode: 'agent' });
  process.env[GATE] = '1';
  const result = await startChild(service(), legacyParent, { transport: B }, 'legacy-cross');
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(getChatById(legacyParent.id).credentialProfileId, `legacy:${A}`);
  assert.equal(getDelegationById(result.delegation.id).executor.credentialProfileId, `legacy:${B}`);
});

test('recovery resume is gated on the run snapshot profile and generation', () => {
  const dir = ISOLATED_DATA_DIR;
  assert.ok(fs.existsSync(dir));
  process.env[GATE] = '1';
  seedRegistry();
  const snapshot = { id: 'profile:b1', harness: B, identityGeneration: 1, authMethod: 'oauth', endpoint: 'https://api.example.test/v1', accountId: 'acct-confirmed' };
  assert.deepEqual(defaultCheckCredentialProfile({ run: { credentialProfile: snapshot } }), { allowed: true });
  setRegistryProfile('profile:b1', { identityGeneration: 3 });
  assert.deepEqual(defaultCheckCredentialProfile({ run: { credentialProfile: snapshot } }), { allowed: false, reason: 'profile_identity_generation_stale' });
  assert.deepEqual(defaultCheckCredentialProfile({ run: { credentialProfile: { ...snapshot, id: 'profile:gone' } } }), { allowed: false, reason: 'profile_unavailable' });
  assert.equal(defaultCheckCredentialProfile({ run: { credentialProfile: snapshot } }, {}).allowed, true, 'gate off: unchanged behaviour');
});

test('watcher cycle stores orchestrator and executor profiles before the chat exists and fails closed without a default', async () => {
  process.env[GATE] = '1';
  seedRegistry();
  const run = async (name, overrides = {}) => {
    const cwd = path.join(ISOLATED_DATA_DIR, `ws-profile-${name}`);
    fs.mkdirSync(cwd, { recursive: true });
    const todo = addTodo(ISOLATED_DATA_DIR, cwd, { title: `leaf ${name}`, status: 'ready' }).item;
    const watcher = upsertWorkspaceWatcher(cwd, {
      mode: 'autopilot',
      policy: { requirePlanApproval: false, cooldownMs: 0, maxCyclesPerDay: 50, maxParallel: 5, maxConsecutiveFailures: 3 },
    }, { dataDir: ISOLATED_DATA_DIR });
    const chats = [];
    let cycleAtChat = null;
    const deps = {
      resolveWorkspaceWatcherOrchestrator: async () => ({ ok: true, harness: A, model: `${A}/model`, source: 'policy' }),
      startStartingLeaseRenewal: () => () => {},
      addChat: (_s, title, _wf, _folder, _m, extras) => {
        cycleAtChat = getWorkspaceWatcher(cwd, { dataDir: ISOLATED_DATA_DIR }).activeCycles[0];
        chats.push(extras);
        return { id: extras.id, title };
      },
      startChatRun: async () => ({ runId: `run-${name}`, accepted: true }),
      probeChatRunLiveness: () => ({ known: false, busy: false, reason: 'chat_missing' }),
      notify: () => false,
      ...overrides,
    };
    const tick = {
      watcher,
      decision: { kind: 'start_cycle', planOnly: false, nextTodoId: todo.id },
      snapshot: { readyLeaves: [{ id: todo.id, updatedAt: getTodoById(ISOLATED_DATA_DIR, cwd, todo.id).updatedAt, title: todo.title }] },
    };
    const result = await startWorkspaceWatcherCycle({ workspaceFolder: cwd, dataDir: ISOLATED_DATA_DIR, tick, token: `tok-${name}`, deps });
    return { result, chats, cycleAtChat, cwd, todoId: todo.id };
  };
  const ok = await run('ok');
  assert.equal(ok.result.started, true, JSON.stringify(ok.result));
  assert.equal(ok.chats[0].credentialProfileId, 'profile:a1');
  assert.deepEqual(ok.chats[0].credentialProfileMap, { [A]: 'profile:a1', [B]: 'profile:b1' });
  assert.equal(ok.cycleAtChat.credentialProfileId, 'profile:a1', 'persisted on the cycle before the chat');
  assert.deepEqual(ok.cycleAtChat.credentialProfileMap, { [A]: 'profile:a1', [B]: 'profile:b1' });

  const expired = await run('expired-pin', {
    mutateWorkspaceWatcherRow: (folder, mutate, options) => {
      upsertWorkspaceWatcher(folder, { activeCycle: null, activeCycles: [] }, options);
      return { ok: false, reason: 'cas_conflict' };
    },
  });
  assert.equal(expired.result.reason, 'cycle_vanished');
  assert.equal(expired.chats.length, 0);
  assert.equal(getWorkspaceWatcher(expired.cwd, { dataDir: ISOLATED_DATA_DIR }).stopReason, '');
  assert.equal(getTodoById(ISOLATED_DATA_DIR, expired.cwd, expired.todoId).status, 'ready');

  const failedPin = await run('failed-pin', { mutateWorkspaceWatcherRow: () => ({ ok: false, reason: 'cas_conflict' }) });
  assert.equal(failedPin.result.error.code, 'profile_cycle_pin_failed');
  assert.equal(failedPin.chats.length, 0);
  assert.equal(getWorkspaceWatcher(failedPin.cwd, { dataDir: ISOLATED_DATA_DIR }).activeCycles.length, 0);

  const doc = loadProfileRegistry();
  saveProfileRegistry({ ...doc, defaults: { [B]: 'profile:b1' } });
  const missing = await run('missing');
  assert.equal(missing.result.started, false);
  assert.equal(missing.result.reason, 'needs_human');
  const blocked = getWorkspaceWatcher(missing.cwd, { dataDir: ISOLATED_DATA_DIR });
  assert.equal(blocked.activeCycles.length, 0);
  assert.equal(blocked.stopReason, 'profile_configuration_required');
  assert.equal(blocked.failures && Object.values(blocked.failures).some(Boolean), false);
  assert.ok(!blocked.infraBackoffUntil);
  assert.deepEqual(blocked.infraStreaks || {}, {});
  assert.deepEqual(blocked.orchestratorCooldowns, []);
  assert.equal((blocked.cycleChats || []).length, 0);
  const released = getTodoById(ISOLATED_DATA_DIR, missing.cwd, missing.todoId);
  assert.equal(released.status, 'ready');
  assert.ok(!released.claimedByChatId);
  assert.ok(!released.claimLeaseUntil);
  assert.equal(missing.chats.length, 0, 'no orchestrator chat without a usable profile');
});


test('A2: public PATCH cannot set profile metadata with either flag or bypass the native-session generation gate', async () => {
  seedRegistry();
  const handlers = new Map();
  const app = Object.fromEntries(['get', 'post', 'patch', 'delete'].map(method => [method, (url, handler) => handlers.set(`${method} ${url}`, handler)]));
  registerChatsRoutes(app, {});
  const handler = handlers.get('patch /api/chats/:id');
  for (const flag of ['0', '1']) {
    process.env[GATE] = flag;
    const chat = newPinnedChat(B, { deepseekSessionId: 'native-patch' });
    const invoke = async (id, body) => {
      let response;
      const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(value) { response = { status: this.statusCode, ...value }; } };
      await handler({ params: { id }, body }, res);
      return response;
    };
    assert.equal((await invoke(chat.id, { credentialProfileId: 'profile:b2', credentialProfileGeneration: 99, credentialProfileMap: { [B]: 'profile:b2' }, credentialProfileMigration: true })).status, 200);
    assert.equal(getChatById(chat.id).credentialProfileId, 'profile:b1');
    assert.equal(getChatById(chat.id).credentialProfileGeneration, 1);
    assert.equal(getChatById(chat.id).credentialProfileMap[B], 'profile:b1');
    delete process.env[GATE];
    const unpinned = addChat(crypto.randomUUID(), 'Unpinned', null, ISOLATED_DATA_DIR);
    process.env[GATE] = flag;
    await invoke(unpinned.id, { credentialProfileId: 'profile:b2', credentialProfileGeneration: 99, credentialProfileMap: { [B]: 'profile:b2' } });
    assert.equal(getChatById(unpinned.id).credentialProfileId, undefined);
    // Authorized internal generation updates still work.
    await updateChatAsync(chat.id, { credentialProfileGeneration: 2 });
    assert.equal(getChatById(chat.id).credentialProfileGeneration, 2);
    await updateChatAsync(chat.id, { credentialProfileGeneration: 1 });
    process.env[GATE] = '1';
    setRegistryProfile('profile:b1', { identityGeneration: 2 });
    await assert.rejects(startChatRun({ chatId: chat.id, prompt: 'blocked', requestId: crypto.randomUUID() }), { code: 'profile_identity_generation_stale' });
    setRegistryProfile('profile:b1', { identityGeneration: 1 });
  }
});

test('A3: shared creation pins non-HTTP chats to defaults and refuses an unmapped nonlegacy fork before persistence', () => {
  process.env[GATE] = '1';
  seedRegistry();
  const parent = addChat(crypto.randomUUID(), 'MCP-style creation', null, ISOLATED_DATA_DIR, `${A}/model`, { agentTransport: A });
  assert.equal(parent.credentialProfileId, 'profile:a1');
  const same = addChat(...conversationForkArgs(parent));
  assert.equal(same.credentialProfileId, parent.credentialProfileId);
  const mapped = addChat(...conversationForkArgs(parent, { agentTransport: B }));
  assert.equal(mapped.credentialProfileId, 'profile:b1');
  const noMap = newPinnedChat(A, { credentialProfileMap: { [A]: 'profile:a1' } });
  assert.throws(() => conversationForkArgs(noMap, { agentTransport: B }), { code: 'profile_cross_harness_unmapped' });
  delete process.env[GATE];
  const intermediate = addChat(crypto.randomUUID(), 'Intermediate', null, ISOLATED_DATA_DIR, `${B}/model`, { agentTransport: B, forkParentChatId: noMap.id });
  process.env[GATE] = '1';
  assert.throws(() => addChat(...conversationForkArgs(intermediate)), { code: 'profile_cross_harness_unmapped' });
  assert.throws(() => addChat(crypto.randomUUID(), 'Direct child', null, ISOLATED_DATA_DIR, `${B}/model`, { agentTransport: B, forkParentChatId: noMap.id }), { code: 'profile_cross_harness_unmapped' });
});

test('A8: reauthorization skips a prior native session and queues the current profile generation', async () => {
  process.env[GATE] = '1';
  seedRegistry();
  const executor = { transport: B, model: `${B}/model`, credentialProfileId: 'profile:b1', credentialProfileGeneration: 1 };
  const source = { id: 'old-review', parentChatId: 'controller', assignment: 'review', status: 'completed', childChatId: 'old-child', executor, reviewSubject: 'code', leafId: 'leaf' };
  assert.equal(findPairResumeSource({ parentChatId: 'controller', reviewSubject: 'code', leafId: 'leaf', delegations: [source], executor }), 'old-review');
  assert.equal(findPairResumeSource({ parentChatId: 'controller', reviewSubject: 'code', leafId: 'leaf', delegations: [source], executor: { ...executor, credentialProfileGeneration: 2 } }), '');
  const parent = newPinnedChat(A);
  setRegistryProfile('profile:b1', { identityGeneration: 2 });
  const result = await startChild(service(), parent, { transport: B }, 'generation-new-session');
  assert.equal(result.ok, true, JSON.stringify(result));
  const job = getDelegationById(result.delegation.id);
  assert.equal(job.executor.credentialProfileGeneration, 2);
  const child = getChatById(job.childChatId);
  assert.equal(child.credentialProfileGeneration, 2);
  assert.ok(!child.deepseekSessionId);
});


test('A1: flag-on creation and run accept every built-in legacy transport and preserve verified local identity', async () => {
  const { VALID_TRANSPORTS, getChatAgentTransport } = await import('../lib/agent-transport.js');
  process.env[GATE] = '1';
  seedRegistry();
  for (const transport of VALID_TRANSPORTS) {
    registerMockChatRunAdapter(transport);
    const chat = addChat(crypto.randomUUID(), transport, null, ISOLATED_DATA_DIR, `${transport}/model`, { agentTransport: transport });
    assert.equal(chat.credentialProfileId, `legacy:${transport}`);
    const result = await startChatRun({ chatId: chat.id, prompt: 'legacy run', requestId: crypto.randomUUID() });
    assert.equal(result.accepted, true, transport);
  }
  const local = addChat(crypto.randomUUID(), 'Local', null, ISOLATED_DATA_DIR, 'model', { agentTransport: 'local-demo', localHarnessTransport: true });
  assert.equal(local.credentialProfileId, 'legacy:local-demo');
  assert.equal(getChatAgentTransport(local), 'local-demo');
  await assert.rejects(startChatRun({ chatId: local.id, prompt: 'no SDK fallback', requestId: crypto.randomUUID() }), { code: 'adapter_unavailable' });
});

test('A8: a queued delegation retains its generation and cannot run under a reauthorized identity', async () => {
  process.env[GATE] = '1';
  seedRegistry();
  const parent = newPinnedChat(A);
  const svc = service();
  const first = await startChild(svc, parent, { transport: A }, 'generation-block-slot');
  const firstJob = getDelegationById(first.delegation.id);
  const next = await startChild(svc, parent, { transport: B }, 'generation-queued');
  assert.equal(next.ok, true, JSON.stringify(next));
  const queued = getDelegationById(next.delegation.id);
  assert.equal(queued.status, 'queued');
  assert.equal(queued.executor.credentialProfileGeneration, 1);
  setRegistryProfile('profile:b1', { identityGeneration: 2 });
  finishDelegation(firstJob, { status: 'completed', report: 'TASK: implement\nVERDICT: PASS' });
  releaseDelegationRunSlot(getDelegationById(firstJob.id));
  patchMockChatRun(firstJob.childChatId, { busy: false, waitingForInput: false });
  await svc.drainQueue?.(parent.id);
  const failed = await waitFor(() => {
    const job = getDelegationById(queued.id);
    return job.status === 'failed' ? job : null;
  });
  assert.equal(failed.executor.credentialProfileGeneration, 1);
  assert.ok(!listMockChatRunChatIds().includes(failed.childChatId));
});


test('A3: public analysis-fork route inherits mapped profiles and refuses an unmapped harness', async () => {
  process.env[GATE] = '1';
  saveProfileRegistry({ profiles: [profile('profile:c', 'claude'), profile('profile:x', 'codex')], defaults: { claude: 'profile:c', codex: 'profile:x' } });
  const parent = newPinnedChat('claude');
  const unmapped = newPinnedChat('claude', { credentialProfileMap: { claude: 'profile:c' } });
  const handlers = new Map();
  const app = Object.fromEntries(['get', 'post', 'patch', 'delete'].map(method => [method, (url, handler) => handlers.set(`${method} ${url}`, handler)]));
  registerChatsRoutes(app, {});
  const invoke = async (id, body) => {
    let response;
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(value) { response = { status: this.statusCode, ...value }; } };
    await handlers.get('post /api/chats/:id/fork')({ params: { id }, body, headers: {} }, res);
    return response;
  };
  const inherited = await invoke(parent.id, { analyze: true });
  assert.equal(inherited.status, 200, JSON.stringify(inherited));
  assert.equal(inherited.chat.credentialProfileId, 'profile:c');
  const mapped = await invoke(parent.id, { analyze: true, agentTransport: 'codex' });
  assert.equal(mapped.status, 200, JSON.stringify(mapped));
  assert.equal(mapped.chat.credentialProfileId, 'profile:x');
  const denied = await invoke(unmapped.id, { analyze: true, agentTransport: 'codex' });
  assert.equal(denied.status, 409);
  assert.equal(denied.code, 'profile_cross_harness_unmapped');
});

test('auto selects cross-harness quota before enqueue and leaves the parent map intact', async () => {
  process.env[GATE] = '1';
  seedRegistry();
  const { noteHarnessPlanLimit } = await import('../lib/usage/harness-health.ts');
  const parent = newPinnedChat(A);
  const svc = service();
  for (const [credentialProfileId, accountId, utilization] of [
    ['profile:b1', 'acct-confirmed', 85], ['profile:b2', '', 20],
  ]) noteHarnessPlanLimit({
    harness:B, rateLimitType:'five_hour', utilization, credentialProfileId, accountId,
    credentialProfileGeneration:1, authMethod:'oauth', dataDir:ISOLATED_DATA_DIR,
    resetsAt:new Date(Date.now()+3600000).toISOString(),
  });
  const result = await startChild(svc, parent, {transport:B, credentialProfileId:'auto'}, 'quota-auto');
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(getDelegationById(result.delegation.id).executor.credentialProfileId,'profile:b2');
  assert.equal(getChatById(parent.id).credentialProfileMap[B],'profile:b1');
  const conflict = await startChild(svc, parent, {transport:B, credentialProfileId:'profile:b1'}, 'quota-auto');
  assert.equal(conflict.code,'idempotency_conflict');
});

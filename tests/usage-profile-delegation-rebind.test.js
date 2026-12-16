import './helpers/isolated-data-dir.js';
import './fixtures/fake-transport.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ISOLATED_DATA_DIR } from './helpers/isolated-data-dir.js';
import { addChatAsync, getChatByIdAsync } from '../lib/persist/chats-persist.js';
import { INTEGRATION_PROFILE_ADAPTERS, buildCredentialProfileSnapshot } from '../lib/integration-profiles/contract.js';
import { loadProfileRegistry, saveProfileRegistry } from '../lib/integration-profiles/registry.js';
import { createDelegationService } from '../lib/delegation-service.js';
import { getDelegationById } from '../lib/persist/delegations-persist.js';
import { registerFakeTransportAdapter } from './fixtures/fake-transport.js';
import { resetMockChatRuns, getMockChatRunStartCount } from '../lib/chat-run/mock-adapter.ts';
import { upsertWorkspaceWatcher, mutateWorkspaceWatcherRow } from '../lib/persist/workspace-watchers-persist.js';
import { noteHarnessUsageLimit, clearHarnessUsageLimit } from '../lib/harness-usage-limits.js';
import { validateWorkspaceWatcherParentDelegation } from '../lib/workspace-watcher-delegation-guard.js';
import { CATALOG_MCP_TOOLS } from '../lib/mcp/builtin/catalog-tools.js';
import { setBuiltinMcpRuntimeDeps } from '../lib/mcp/builtin/runtime-deps.js';
import { startChatRun, cancelChatRun } from '../lib/chat-run-service.js';
import { stopDelegationRuntimeWorker } from '../lib/delegation-runtime-worker.js';

test('real delegation enqueue, watcher guard and MCP picker preserve parent account A after registry rebind B', async () => {
  const previous = loadProfileRegistry();
  const flag = process.env.CRETLI_INTEGRATION_PROFILES_ENABLED;
  const adapter = INTEGRATION_PROFILE_ADAPTERS.getAdapter('testfake');
  const service = createDelegationService({ workspaceDirForAgent: () => ISOLATED_DATA_DIR, dataDir: ISOLATED_DATA_DIR, isModelAvailable: () => true });
  let first;
  let second;
  try {
    resetMockChatRuns();
    registerFakeTransportAdapter();
    INTEGRATION_PROFILE_ADAPTERS.registerAdapter({ harness: 'testfake', isolation: 'profile' });
    process.env.CRETLI_INTEGRATION_PROFILES_ENABLED = '1';
    const profile = { id: 'profile-frozen', harness: 'testfake', isolation: 'profile', status: 'active', identityGeneration: 1, authMethod: 'controlled-mock', billingAccountId: 'acct-A' };
    saveProfileRegistry({ profiles: [profile], defaults: { testfake: profile.id } });
    const parent = await addChatAsync(randomUUID(), 'frozen account parent', null, ISOLATED_DATA_DIR, 'testfake/orchestrator', { agentTransport: 'testfake', sdkMode: 'agent' });
    assert.equal(parent.credentialProfileSnapshot.accountId, 'acct-A');
    const input = () => ({ parentChatId: parent.id, sourceKind: 'text', taskText: 'mock executor only', assignment: 'implement', executionMode: 'agent', executor: { transport: 'testfake', model: 'testfake/test', credentialProfileId: profile.id }, idempotencyKey: randomUUID() });
    first = await service.createAndStart(input());
    assert.equal(first.ok, true, JSON.stringify(first));
    upsertWorkspaceWatcher(ISOLATED_DATA_DIR, { mode: 'autopilot', policy: { requirePlanApproval: false, allowedHarnesses: ['testfake'] } }, { dataDir: ISOLATED_DATA_DIR });
    mutateWorkspaceWatcherRow(ISOLATED_DATA_DIR, () => ({ activeCycle: { cycleId: 'rebind-cycle', chatId: parent.id, todoIds: [], phase: 'running', planOnly: false } }), { dataDir: ISOLATED_DATA_DIR });
    saveProfileRegistry({ profiles: [{ ...profile, billingAccountId: 'acct-B' }], defaults: { testfake: profile.id } });
    noteHarnessUsageLimit({ harness: 'testfake', source: 'rate-limit-event', status: 'rejected', rateLimitType: 'five_hour', resetAt: new Date(Date.now() + 3600000).toISOString(), credentialProfileId: 'other-profile-b', accountId: 'acct-B', dataDir: ISOLATED_DATA_DIR });
    const guard = await validateWorkspaceWatcherParentDelegation({ parentChatId: parent.id, executor: input().executor, assignment: 'implement', dataDir: ISOLATED_DATA_DIR });
    assert.equal(guard.ok, true, JSON.stringify(guard));
    setBuiltinMcpRuntimeDeps({ dataDir: ISOLATED_DATA_DIR });
    const picker = CATALOG_MCP_TOOLS.find((tool) => tool.name === 'model_pick');
    const picked = await picker.handler({ role: 'implement', explore: false, shadow: false }, {
      session: { chatId: parent.id, workspaceFolder: ISOLATED_DATA_DIR },
      client: { listHarnessCatalog: async () => [{ id: 'testfake', enabled: true, ready: true, can_delegate: true }], listHarnessModels: async () => ({ favorites_configured: true, items: [{ id: 'testfake/test', roles: ['implement'], cost_tier: 1, quality_tier: 3, speed_tier: 3 }] }) },
    });
    assert.equal(picked.structuredContent?.pick?.harness, 'testfake', JSON.stringify(picked));
    second = await service.createAndStart({ ...input(), pickId: picked.structuredContent.pickId });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.queued, true, JSON.stringify(second));
    const record = getDelegationById(second.delegation.id);
    assert.equal(record.executor.accountId, 'acct-A');
    assert.equal(record.executor.authMethod, 'controlled-mock');
    assert.equal(record.executor.credentialProfileId, profile.id);
    assert.equal((await getChatByIdAsync(parent.id)).credentialProfileSnapshot.accountId, 'acct-A');
    assert.equal(buildCredentialProfileSnapshot(loadProfileRegistry().profiles[0]).accountId, 'acct-B');
    noteHarnessUsageLimit({ harness: 'testfake', source: 'rate-limit-event', status: 'rejected', rateLimitType: 'five_hour', resetAt: new Date(Date.now() + 3600000).toISOString(), credentialProfileId: 'other-profile-a', accountId: 'acct-A', dataDir: ISOLATED_DATA_DIR });
    const blocked = await service.createAndStart(input());
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'watcher_usage_limit', 'the frozen A wallet still blocks A after rebind; no rotation to B');
    clearHarnessUsageLimit('testfake', '', ISOLATED_DATA_DIR);
    await service.cancel(first.delegation.id);
    await service.drainQueue({ parentChatId: parent.id });
    const drained = getDelegationById(second.delegation.id);
    assert.equal(drained.status, 'failed', JSON.stringify(drained));
    assert.match(drained.error, /profile_billing_identity_changed/);
    assert.equal(getMockChatRunStartCount(), 1, 'a queued A job cannot start under the later B identity');
    const fresh = await startChatRun({ chatId: parent.id, prompt: 'explicit new interactive run', origin: { kind: 'operator' } });
    assert.equal(fresh.accepted, true);
    assert.equal((await getChatByIdAsync(parent.id)).credentialProfileSnapshot.accountId, 'acct-B', 'a new interactive run can confirm the new binding');
    await cancelChatRun({ chatId: parent.id, runId: fresh.runId });
  } finally {
    // Cancel the queued job before releasing the running mock, so no queue drain starts it.
    if (second?.delegation?.id) await service.cancel(second.delegation.id);
    if (first?.delegation?.id) await service.cancel(first.delegation.id);
    clearHarnessUsageLimit('testfake', '', ISOLATED_DATA_DIR);
    stopDelegationRuntimeWorker();
    resetMockChatRuns();
    saveProfileRegistry(previous);
    if (adapter) INTEGRATION_PROFILE_ADAPTERS.registerAdapter(adapter);
    if (flag === undefined) delete process.env.CRETLI_INTEGRATION_PROFILES_ENABLED;
    else process.env.CRETLI_INTEGRATION_PROFILES_ENABLED = flag;
  }
});

import './helpers/isolated-data-dir.js';
import './fixtures/fake-transport.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { ISOLATED_DATA_DIR } from './helpers/isolated-data-dir.js';
import { addChat } from '../lib/persist/chats-legacy-store.js';
import { createDelegationService, finishDelegation, settleDelegationHistoryTasks } from '../lib/delegation-service.js';
import { getDelegationById, updateDelegationRecord } from '../lib/persist/delegations-persist.js';
import { registerMockChatRunAdapter } from '../lib/chat-run/mock-adapter.ts';
import { stopDelegationRuntimeWorker } from '../lib/delegation-runtime-worker.js';
import { buildModelPickHistory } from '../lib/model-pick-history.js';
import { pickModelForPurpose } from '../lib/model-pick-service.js';
import { clearHarnessUsageLimit, readHarnessUsageLimitHistory } from '../lib/harness-usage-limits.js';

// Exercise legacy behavior independently of the host's profile registry.
process.env.CRETLI_INTEGRATION_PROFILES_ENABLED = '0';

stopDelegationRuntimeWorker();
registerMockChatRunAdapter('testfake');
const service = createDelegationService({ workspaceDirForAgent: () => ISOLATED_DATA_DIR, isModelAvailable: () => true });
const MODEL = 'testfake/test';

async function quotaFailure(executorProfile) {
  const parent = addChat(crypto.randomUUID(), 'g10', null, ISOLATED_DATA_DIR, MODEL, { agentTransport: 'testfake', sdkMode: 'agent' });
  const { delegation } = await service.createAndStart({
    parentChatId: parent.id, sourceKind: 'text', taskText: 'g10 quota', idempotencyKey: crypto.randomUUID(),
    executor: { transport: 'testfake', model: MODEL },
  });
  // Frozen executor snapshot as delegation start stores it.
  const row = getDelegationById(delegation.id);
  updateDelegationRecord(row.id, { executor: { ...row.executor, ...executorProfile } });
  finishDelegation(getDelegationById(row.id), { status: 'failed', error: 'Usage limit reached. Try again later.' });
  await settleDelegationHistoryTasks();
  // Only the persisted fresh-limit history may matter: drop the active lockout.
  clearHarnessUsageLimit('testfake', MODEL, undefined);
}
const queryProfile = (profile) => ({ role: 'implement', dataDir: ISOLATED_DATA_DIR, profiles: { testfake: profile }, delegations: [], planLimits: [], outcomes: { roles: {} } });
const hits = (profile) => buildModelPickHistory(queryProfile(profile)).freshLimitHits;

test('G10 finishDelegation writes the full frozen scope; picker history separates generations, auth methods and wallets', async () => {
  const gen1 = { credentialProfileId: 'g10-p', credentialProfileGeneration: 1, authMethod: 'method-one' };
  await quotaFailure(gen1);
  const row = readHarnessUsageLimitHistory({ dataDir: ISOLATED_DATA_DIR }).filter((r) => r.credentialProfileId === 'g10-p').at(-1);
  assert.equal(row.credentialProfileGeneration, 1);
  assert.equal(row.authMethod, 'method-one');
  // Same pending profile identity still carries the penalty; no account is guessed.
  assert.ok(hits({ ...gen1, accountId: '' }).testfake, 'gen1 pending keeps its own penalty');
  // Next generation / other auth method of the same profile: no stale penalty.
  assert.deepEqual(hits({ ...gen1, credentialProfileGeneration: 2, accountId: '' }), {});
  assert.deepEqual(hits({ ...gen1, authMethod: 'method-two', accountId: '' }), {});
  // Independent profile/account: not penalised.
  assert.deepEqual(hits({ credentialProfileId: 'g10-other', credentialProfileGeneration: 1, authMethod: 'method-one', accountId: 'wallet-z' }), {});
  // Real picker ranking: gen2 is not steered away from the model that hit the limit.
  const rank = (profile) => pickModelForPurpose({
    ...queryProfile(profile), credentialProfiles: { testfake: profile },
    harnesses: [{ id: 'testfake', enabled: true, ready: true, can_delegate: true }],
    modelsByHarness: { testfake: { favorites_configured: true, items: [MODEL].map((id) => ({ id, roles: ['implement'], cost_tier: 1, quality_tier: 3, speed_tier: 3 })) } },
    costPolicy: false, explore: false, overrides: false, shadow: false, planLimitsRefresh: false,
  });
  const gen2Pick = rank({ ...gen1, credentialProfileGeneration: 2, accountId: '' });
  assert.equal(gen2Pick.pick?.model, MODEL);
});

test('G10 a confirmed wallet is shared across profiles through the production writer; unscoped legacy stays conservative', async () => {
  await quotaFailure({ credentialProfileId: 'g10-w1', credentialProfileGeneration: 1, authMethod: 'm', accountId: 'wallet-shared' });
  const shared = { credentialProfileId: 'g10-w2', credentialProfileGeneration: 5, authMethod: 'other', accountId: 'wallet-shared' };
  assert.ok(hits(shared).testfake, 'same confirmed account shares the penalty regardless of generation/method');
  assert.deepEqual(hits({ ...shared, accountId: 'wallet-independent' }), {});
  // Unscoped (legacy / no profile on the executor) rows apply to every profile.
  await quotaFailure({});
  assert.ok(hits({ credentialProfileId: 'g10-fresh', credentialProfileGeneration: 1, authMethod: 'x', accountId: 'wallet-new' }).testfake);
});

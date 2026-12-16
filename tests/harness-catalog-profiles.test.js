import { ISOLATED_DATA_DIR } from './helpers/isolated-data-dir.js';
import './helpers/default-optional-harnesses.js';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import express from 'express';
import { registerHarnessCatalogRoutes } from '../lib/routes/harness-catalog-routes.js';
import { MANAGED_PROFILE_ADAPTERS, createManagedProfile, resolveSelectedProfilePin } from '../lib/integration-profiles/management.js';
import { loadProfileRegistry, saveProfileRegistry } from '../lib/integration-profiles/registry.js';
import { addChatAsync } from '../lib/persist/chats-persist.js';
import { saveSettings } from '../lib/persist/settings.js';
import { noteHarnessUsageLimit } from '../lib/harness-usage-limits.js';
import { noteHarnessPlanLimit } from '../lib/usage/harness-health.ts';
import { writeHarnessModelsSnapshot } from '../lib/harness-models-snapshot.js';
import { setClaudeSessionModelCatalog } from '../lib/claude/claude-models.ts';
import { registerMockChatRunAdapter } from '../lib/chat-run/mock-adapter.ts';

// Real HTTP routes, persistence and provider model reader; only sign-in/capabilities are mocked.
test('catalog and quota health use explicit/pinned profiles, shared wallets and isolated model caches', async () => {
  process.env.CRETLI_INTEGRATION_PROFILES_ENABLED = '1';
  process.env.CRETLI_DELEGATION_EMPTY_FAVORITES = 'all';
  const original = MANAGED_PROFILE_ADAPTERS.claude;
  let modelsAllowed = true;
  MANAGED_PROFILE_ADAPTERS.claude = { methods: ['claude-cli-config-dir'], capabilities: () => ({ run: true, status: true, models: modelsAllowed }), signedIn: () => true };
  registerMockChatRunAdapter('claude');
  saveSettings({ enabledHarnesses: ['claude'], claudeChatEnabledModels: [] });
  const a = createManagedProfile({ harness: 'claude', label: 'A' });
  const b = createManagedProfile({ harness: 'claude', label: 'B' });
  const c = createManagedProfile({ harness: 'claude', label: 'C' });
  let registry = loadProfileRegistry();
  for (const row of registry.profiles) {
    if ([a.id, c.id].includes(row.id)) row.billingAccountId = 'confirmed-wallet-A';
    if (row.id === b.id) row.billingAccountId = 'confirmed-wallet-B';
  }
  saveProfileRegistry(registry);
  const pin = resolveSelectedProfilePin({ harness: 'claude', profileId: b.id, generation: 1 });
  const chat = await addChatAsync('catalog-profile-session', 'Pinned B', null, ISOLATED_DATA_DIR, 'claude-sonnet-4-6', { agentTransport: 'claude', ...pin });
  const future = new Date(Date.now() + 3600000).toISOString();
  noteHarnessUsageLimit({ harness: 'claude', source: 'rate-limit-event', status: 'rejected', rateLimitType: 'five_hour', resetAt: future, credentialProfileId: a.id, accountId: 'confirmed-wallet-A' });
  noteHarnessPlanLimit({ harness: 'claude', authMode: 'subscription', authMethod: 'claude-cli-config-dir', status: 'rejected', utilization: 100, resetsAt: future, rateLimitType: 'five_hour', credentialProfileId: a.id, credentialProfileGeneration: 1, accountId: 'confirmed-wallet-A' });
  writeHarnessModelsSnapshot({ harnesses: { claude: { entries: [{ value: 'host-only-model', label: 'Host inventory' }], source: 'host-fixture' } } });
  assert.equal(setClaudeSessionModelCatalog([{ value: 'host-session-only', displayName: 'Host session model' }]), true);
  const readFile = fs.readFileSync;
  let hostSnapshotReads = 0;
  fs.readFileSync = function (file, ...args) {
    if (path.basename(String(file)) === 'harness-models-catalog.json') hostSnapshotReads++;
    return readFile.call(this, file, ...args);
  };
  const app = express();
  registerHarnessCatalogRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const selector = (id, generation = 1) => new URLSearchParams({ harness: 'claude', credentialProfileId: id, credentialProfileGeneration: generation });
  const get = async (route, query) => { const response = await fetch(`${origin}${route}?${query}`); return { status: response.status, ...await response.json() }; };
  const models = query => get('/api/harness-catalog/models', query);
  try {
    const forA = await models(selector(a.id));
    const forB = await models(selector(b.id));
    const forC = await models(selector(c.id));
    assert.equal(forA.status, 200);
    assert.ok(forA.items.length);
    assert.ok(forA.items.every(row => row.usage_limited && row.available === false));
    assert.ok(forC.items.every(row => row.usage_limited && row.available === false));
    assert.ok(forB.items.some(row => row.available && !row.usage_limited));
    assert.equal(forB.items.some(row => /host-only|host-session/.test(row.id)), false, 'managed catalog never consumes host disk or session cache');
    const healthA = await get('/api/harnesses/health', selector(a.id));
    const healthB = await get('/api/harnesses/health', selector(b.id));
    const healthC = await get('/api/harnesses/health', selector(c.id));
    assert.ok(healthA.harnesses.claude.activeLimit);
    assert.ok(healthC.harnesses.claude.activeLimit);
    assert.equal(healthB.harnesses.claude.activeLimit, null);
    assert.deepEqual(healthB.harnesses.claude.planLimits, []);
    assert.equal(healthB.harnesses.claude.limitHistory.count, 0);
    assert.equal(healthB.harnesses.claude.planLimitHistory.count, 0);
    assert.ok(healthC.harnesses.claude.planLimits.length);
    const harnessesB = await get('/api/harness-catalog/harnesses', selector(b.id));
    assert.equal(harnessesB.items.find(row => row.id === 'claude').ready, true, 'signed-out host cannot make B unready');
    assert.equal(harnessesB.items.find(row => row.id === 'claude').usage_limit, null);
    // Change the mutable default; the chat continues to read the frozen B pin/wallet.
    registry = loadProfileRegistry(); registry.defaults.claude = a.id; saveProfileRegistry(registry);
    assert.ok((await models(new URLSearchParams({ harness: 'claude', chatId: chat.id }))).items.some(row => row.available));
    assert.equal((await get('/api/harnesses/health', new URLSearchParams({ chatId: chat.id }))).harnesses.claude.activeLimit, null);
    registry = loadProfileRegistry(); registry.profiles.find(row => row.id === b.id).billingAccountId = 'confirmed-wallet-A'; saveProfileRegistry(registry);
    assert.ok((await get('/api/harnesses/health', selector(b.id))).harnesses.claude.activeLimit);
    assert.equal((await get('/api/harnesses/health', new URLSearchParams({ chatId: chat.id }))).harnesses.claude.activeLimit, null, 'the chat uses its frozen wallet snapshot, never rebinds from mutable registry metadata');
    registry.profiles.find(row => row.id === b.id).billingAccountId = 'confirmed-wallet-B'; saveProfileRegistry(registry);

    modelsAllowed = false;
    assert.deepEqual((await models(selector(b.id))).items, [], 'missing model capability cannot fall back to host inventory');
    modelsAllowed = true;
    registry = loadProfileRegistry(); registry.profiles.find(row => row.id === b.id).identityGeneration = 2; saveProfileRegistry(registry);
    for (const route of ['/api/harness-catalog/models', '/api/harness-catalog/harnesses', '/api/harnesses/health']) {
      for (const query of [selector(b.id), selector('profile:missing'), new URLSearchParams({ harness: 'codex', credentialProfileId: a.id, credentialProfileGeneration: 1 }), new URLSearchParams({ credentialProfileId: a.id }), new URLSearchParams({ credentialProfileId: a.id, credentialProfileGeneration: 'true' }), new URLSearchParams({ chatId: chat.id }), new URLSearchParams({ chatId: chat.id, credentialProfileId: a.id, credentialProfileGeneration: 1 }), new URLSearchParams([['credentialProfileId', a.id], ['credentialProfileId', b.id], ['credentialProfileGeneration', '1']])]) {
        const result = await get(route, query);
        assert.equal(result.status, 409, `${route} ${query}: ${JSON.stringify(result)}`);
        assert.equal('items' in result || 'harnesses' in result, false);
      }
    }
    const freshB = await models(selector(b.id, 2));
    assert.ok(freshB.items.some(row => row.available), 'new identity generation has its own provider/cache context');
    registry = loadProfileRegistry(); registry.profiles.find(row => row.id === b.id).status = 'archived'; saveProfileRegistry(registry);
    for (const route of ['/api/harness-catalog/models', '/api/harness-catalog/harnesses', '/api/harnesses/health']) assert.equal((await get(route, selector(b.id, 2))).status, 409);
    assert.equal(hostSnapshotReads, 0, 'managed and rejected reads must not consult the host inventory');
    assert.equal((await models(new URLSearchParams({ harness: 'antigravity', credentialProfileId: 'legacy:antigravity', credentialProfileGeneration: 1 }))).status, 200);
    delete process.env.CRETLI_INTEGRATION_PROFILES_ENABLED;
    assert.equal((await models(selector(a.id))).code, 'integration_profiles_disabled');
    assert.equal((await models(selector('legacy:claude'))).status, 200);
    assert.equal((await models(new URLSearchParams({ harness: 'antigravity' }))).status, 200);
    assert.equal((await models(new URLSearchParams({ harness: 'claude' }))).source, 'host-fixture', 'unselected legacy catalog is unchanged');
  } finally {
    fs.readFileSync = readFile;
    MANAGED_PROFILE_ADAPTERS.claude = original;
    delete process.env.CRETLI_INTEGRATION_PROFILES_ENABLED;
    await new Promise(resolve => server.close(resolve));
  }
});

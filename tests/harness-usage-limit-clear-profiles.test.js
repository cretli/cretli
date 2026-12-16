import './helpers/isolated-data-dir.js';
import './helpers/default-optional-harnesses.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { registerHarnessCatalogRoutes } from '../lib/routes/harness-catalog-routes.js';
import { MANAGED_PROFILE_ADAPTERS, createManagedProfile } from '../lib/integration-profiles/management.js';
import { saveSettings } from '../lib/persist/settings.js';
import { getHarnessUsageLimit, noteHarnessUsageLimit } from '../lib/harness-usage-limits.js';
import { registerMockChatRunAdapter } from '../lib/chat-run/mock-adapter.ts';

test('usage-limit/clear is profile scoped, legacy-safe and fail-closed on bad selectors', async () => {
  process.env.CRETLI_INTEGRATION_PROFILES_ENABLED = '1';
  const original = MANAGED_PROFILE_ADAPTERS.claude;
  MANAGED_PROFILE_ADAPTERS.claude = { methods: ['claude-cli-config-dir'], capabilities: () => ({ run: true, status: true, models: true }), signedIn: () => true };
  registerMockChatRunAdapter('claude');
  saveSettings({ enabledHarnesses: ['claude'] });
  const a = createManagedProfile({ harness: 'claude', label: 'A' });
  const b = createManagedProfile({ harness: 'claude', label: 'B' });
  const future = new Date(Date.now() + 3600000).toISOString();
  const note = (credentialProfileId) => noteHarnessUsageLimit({ harness: 'claude', source: 'rate-limit-event', status: 'rejected', rateLimitType: 'five_hour', resetAt: future, ...(credentialProfileId ? { credentialProfileId } : {}) });
  const limited = (id) => getHarnessUsageLimit({ harness: 'claude', credentialProfile: { id, identityGeneration: 1 } });
  const app = express();
  app.use(express.json());
  registerHarnessCatalogRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const post = async (body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/harnesses/claude/usage-limit/clear`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, ...await response.json() };
  };
  try {
    note(a.id);
    note(b.id);
    assert.ok(limited(a.id));
    assert.ok(limited(b.id));

    // Legacy call without a selector must not remove managed quota.
    const legacy = await post({});
    assert.equal(legacy.status, 200);
    assert.equal(legacy.removed, 0);
    assert.ok(limited(a.id));
    assert.ok(limited(b.id));

    // Malformed / stale / unknown selectors fail closed and remove nothing.
    for (const body of [
      { credentialProfileId: a.id },
      { credentialProfileGeneration: 1 },
      { credentialProfileId: '', credentialProfileGeneration: 1 },
      { credentialProfileId: a.id, credentialProfileGeneration: 'x' },
      { credentialProfileId: a.id, credentialProfileGeneration: 0 },
      { credentialProfileId: a.id, credentialProfileGeneration: 99 },
      { credentialProfileId: 'profile:missing', credentialProfileGeneration: 1 },
    ]) {
      const result = await post(body);
      assert.ok([400, 409].includes(result.status), JSON.stringify([body, result]));
      assert.equal(result.ok, false);
    }
    assert.equal((await post({ model: 5 })).status, 400);
    assert.ok(limited(a.id));
    assert.ok(limited(b.id));

    // Explicit selector clears A only; B keeps its quota.
    const clearA = await post({ credentialProfileId: a.id, credentialProfileGeneration: 1 });
    assert.equal(clearA.status, 200);
    assert.equal(clearA.removed, 1);
    assert.equal(limited(a.id), null);
    assert.ok(limited(b.id));
  } finally {
    MANAGED_PROFILE_ADAPTERS.claude = original;
    delete process.env.CRETLI_INTEGRATION_PROFILES_ENABLED;
    await new Promise((resolve) => server.close(resolve));
  }
});

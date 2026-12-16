import { ISOLATED_DATA_DIR } from './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { registerChatsRoutes } from '../lib/routes/chats-routes.js';
import { registerIntegrationProfilesRoutes } from '../lib/routes/integration-profiles-routes.js';
import { MANAGED_PROFILE_ADAPTERS } from '../lib/integration-profiles/management.js';
import { setClaudeSdkForTests, resetClaudeSdkForTests } from '../lib/claude/claude-sdk.ts';
import { loadChatsAsync, getChatByIdAsync, updateChatAsync } from '../lib/persist/chats-persist.js';
import { appendChatHistoryEvents, loadChatHistory } from '../lib/persist/chat-history-service.js';
import { useChatsBackendFromEnv, registerChatsBackendTeardown } from './helpers/chats-backends.js';

await useChatsBackendFromEnv();
registerChatsBackendTeardown();

test('production HTTP create/default/fork preserve account identity and reject invalid selections before writes', async () => {
  process.env.CRETLI_INTEGRATION_PROFILES_ENABLED = '1';
  const original = MANAGED_PROFILE_ADAPTERS.claude;
  const signedIn = new Set();
  let capable = true;
  MANAGED_PROFILE_ADAPTERS.claude = {
    methods: ['claude-cli-config-dir'],
    capabilities: () => ({ login: capable, status: capable, run: capable, models: capable, logout: capable }),
    signedIn: (profile) => signedIn.has(profile.id),
  };
  setClaudeSdkForTests({ query() { throw new Error('No real runs allowed'); } });
  const app = express();
  app.use(express.json());
  registerIntegrationProfilesRoutes(app);
  registerChatsRoutes(app, { dataDir: ISOLATED_DATA_DIR, agentModel: 'test-model' });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function post(url, body, method = 'POST') {
    const response = await fetch(origin + url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, ...await response.json() };
  }
  const select = p => ({ credentialProfileId: p.id, credentialProfileGeneration: 1 });
  const create = fields => post('/api/chats', { agentTransport: 'claude', title: 'Account route test', ...fields });
  try {
    const a = (await post('/api/integration-profiles', { harness: 'claude', label: 'A' })).profile;
    const b = (await post('/api/integration-profiles', { harness: 'claude', label: 'B' })).profile;
    signedIn.add(a.id); signedIn.add(b.id);
    // Host auth is absent: the managed account must not depend on host readiness.
    const explicit = await create(select(a));
    assert.equal(explicit.status, 200, JSON.stringify(explicit));
    assert.equal(explicit.chat.credentialProfileId, a.id);
    assert.equal((await post('/api/integration-profiles/defaults/claude', select(b), 'PUT')).ok, true);
    const defaultB = await create({});
    assert.equal(defaultB.status, 200, JSON.stringify(defaultB));
    assert.equal(defaultB.chat.credentialProfileId, b.id);
    assert.equal((await getChatByIdAsync(explicit.chat.id)).credentialProfileId, a.id);
    await updateChatAsync(explicit.chat.id, { claudeSessionId: 'native-session-A', codexThreadId: 'native-thread-A' });
    await appendChatHistoryEvents(explicit.chat.id, explicit.chat.cursorSessionId, [{ rec: { kind: 'localUser', text: 'History from A' } }]);
    const forkUrl = `/api/chats/${explicit.chat.id}/fork`;
    const fork = await post(forkUrl, select(b));
    assert.equal(fork.status, 200, JSON.stringify(fork));
    assert.equal(fork.chat.credentialProfileId, b.id);
    assert.equal(fork.chat.forkParentChatId, explicit.chat.id);
    assert.equal(fork.chat.claudeSessionId, undefined);
    assert.equal(fork.chat.codexThreadId, undefined);
    assert.notEqual(fork.chat.cursorSessionId, explicit.chat.cursorSessionId);
    assert.ok((await loadChatHistory(fork.chat.id)).events.some(e => e.rec?.text === 'History from A'));
    const unchanged = await getChatByIdAsync(explicit.chat.id);
    assert.equal(unchanged.credentialProfileId, a.id);
    assert.equal(unchanged.claudeSessionId, 'native-session-A');
    assert.equal(unchanged.credentialProfileSnapshot.id, a.id);
    assert.equal((await getChatByIdAsync(fork.chat.id)).credentialProfileMap.claude, b.id);
    const page = await fetch(origin + '/api/chats/page?view=list&limit=100').then(response => response.json());
    const listed = page.chats.find(row => row.id === explicit.chat.id);
    assert.equal(listed.credentialProfileId, a.id);
    assert.equal(listed.credentialProfileGeneration, 1);
    assert.equal('credentialProfileSnapshot' in listed, false);
    assert.equal('claudeSessionId' in listed, false);
    async function rejected(fields, code) {
      const count = (await loadChatsAsync()).length;
      for (const url of ['/api/chats', forkUrl]) {
        const result = await post(url, { agentTransport: 'claude', ...fields });
        assert.equal(result.status, 409, JSON.stringify(result));
        assert.equal(result.code, code);
        assert.equal((await loadChatsAsync()).length, count, 'failed request cannot create or repin a chat');
        assert.equal((await getChatByIdAsync(explicit.chat.id)).credentialProfileId, a.id);
      }
    }
    for (const fields of [{ credentialProfileId: [] }, { credentialProfileId: null }, { credentialProfileId: 7 }, { credentialProfileId: '' }, { credentialProfileGeneration: 1 }, { ...select(b), credentialProfileGeneration: {} }, { ...select(b), credentialProfileGeneration: true }, { ...select(b), credentialProfileGeneration: null }]) await rejected(fields, 'profile_selector_invalid');
    await rejected({ ...select(b), credentialProfileGeneration: 99 }, 'profile_identity_generation_stale');
    signedIn.delete(b.id);
    await rejected(select(b), 'profile_disconnected');
    assert.equal((await create({})).code, 'profile_disconnected', 'default account is validated too');
    signedIn.add(b.id); capable = false;
    await rejected(select(b), 'profile_capability_unverified');
    capable = true;
    await post(`/api/integration-profiles/${encodeURIComponent(b.id)}/archive`, { credentialProfileGeneration: 1 });
    await rejected(select(b), 'profile_unavailable');
    await rejected({ credentialProfileId: 'profile:missing' }, 'profile_unavailable');
    // Explicit legacy selection ignores the previous managed default.
    process.env.ANTHROPIC_API_KEY = 'synthetic-host-placeholder';
    const legacy = await create({ credentialProfileId: 'legacy:claude' });
    assert.equal(legacy.status, 200, JSON.stringify(legacy));
    assert.equal(legacy.chat.credentialProfileId, 'legacy:claude');
    delete process.env.CRETLI_INTEGRATION_PROFILES_ENABLED;
    await rejected(select(a), 'integration_profiles_disabled');
    const off = await create({});
    assert.equal(off.status, 200, JSON.stringify(off));
    assert.equal(off.chat.credentialProfileId, undefined);
  } finally {
    MANAGED_PROFILE_ADAPTERS.claude = original;
    resetClaudeSdkForTests();
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.CRETLI_INTEGRATION_PROFILES_ENABLED;
    await new Promise(resolve => server.close(resolve));
  }
});

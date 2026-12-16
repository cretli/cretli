import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import {
  INTEGRATION_PROFILE_ADAPTERS,
  assertCredentialProfileSnapshotCurrent,
  buildCredentialProfileSnapshot,
  createIntegrationProfileRegistry,
  createLegacyProfile,
  isIntegrationProfilesEnabled,
  normalizeCredentialProfile,
  profileSnapshotFields,
  resolveDelegationCredentialProfile,
  validateCredentialProfile,
} from '../lib/integration-profiles/contract.js';
import { pinNewChatProfile, resolveChatRunProfile } from '../lib/integration-profiles/execution.js';
import { runOnChatsBackends } from './helpers/chats-backends.js';
import { addChatAsync, getChatByIdAsync, migrateChatCredentialProfilesAsync, peekChatsAsync, updateChatAsync } from '../lib/persist/chats-persist.js';
import { getWriteStats, resetWriteStats } from '../lib/persist/atomic-write.js';
import { conversationForkArgs } from '../lib/persist/chats-backend-domain.js';
import { loadProfileRegistry, saveProfileRegistry } from '../lib/integration-profiles/registry.js';
import { migrateLegacyChatProfiles } from '../lib/integration-profiles/migrate.js';
import { appendWorkspaceWatcherCycle, getWorkspaceWatcherActiveCycles } from '../lib/persist/workspace-watchers-persist.js';
import { applyChatUpdates } from '../lib/persist/chats-backend-domain.js';

// The flag leaks in from a live server shell; tests that need it set it themselves.
delete process.env.CRETLI_INTEGRATION_PROFILES_ENABLED;

test('profile and singleton adapters reject harness and isolation mismatches', () => {
  const registry = createIntegrationProfileRegistry([
    { harness: 'claude', isolation: 'profile', capabilities: { resume: true } },
    { harness: 'antigravity', isolation: 'singleton' },
  ]);
  assert.equal(registry.validate(createLegacyProfile('claude')).adapter.harness, 'claude');
  assert.throws(() => registry.validate({ ...createLegacyProfile('claude'), harness: 'codex' }), { code: 'profile_harness_unavailable' });
  assert.throws(() => registry.validate({ ...createLegacyProfile('antigravity'), isolation: 'profile' }), { code: 'profile_harness_mismatch' });
  assert.throws(() => validateCredentialProfile({ ...createLegacyProfile('claude'), status: 'unavailable' }, registry), { code: 'profile_unavailable' });
});

test('registry metadata is secret-free and validates new-chat defaults', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-profile-registry-'));
  const filePath = path.join(dir, 'profiles.json');
  try {
    const profile = { ...createLegacyProfile('claude'), label: 'Work account', secretRef: 'vault:claude:work', accessToken: 'must-not-persist' };
    saveProfileRegistry({ profiles: [profile], defaults: { claude: profile.id } }, { filePath });
    const raw = fs.readFileSync(filePath, 'utf8');
    assert.equal(raw.includes('accessToken'), false);
    assert.equal(raw.includes('refreshToken'), false);
    assert.equal(raw.includes('must-not-persist'), false);
    assert.deepEqual(loadProfileRegistry({ filePath }).defaults, { claude: profile.id });
    assert.throws(() => saveProfileRegistry({ profiles: [], defaults: { claude: profile.id } }, { filePath }), { code: 'profile_default_invalid' });
    assert.throws(() => saveProfileRegistry({ profiles: [{ ...profile, secretRef: 'Bearer abcdefghijklmnop' }] }, { filePath }), { code: 'profile_secret_metadata_rejected' });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('legacy migration is idempotent and preserves chat and session identifiers', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-profile-migration-'));
  const filePath = path.join(dir, 'profiles.json');
  const chats = [
    { id: 'chat-a', cursorSessionId: 'session-a', agentTransport: 'claude' },
    { id: 'chat-b', cursorSessionId: 'session-b', agentTransport: 'claude' },
  ];
  const api = {
    loadChatsAsync: async () => chats.map(row => ({ ...row })),
    updateChatAsync: async (id, patch) => {
      const row = chats.find(item => item.id === id);
      if (!row) return null;
      Object.assign(row, patch);
      return { ...row };
    },
  };
  try {
    const first = await migrateLegacyChatProfiles({ chats: api, registry: { filePath } });
    const second = await migrateLegacyChatProfiles({ chats: api, registry: { filePath } });
    assert.deepEqual(first, { profiles: 1, pinned: 2 });
    assert.deepEqual(second, { profiles: 1, pinned: 0 });
    assert.deepEqual(chats.map(row => [row.id, row.cursorSessionId, row.credentialProfileId]), [
      ['chat-a', 'session-a', 'legacy:claude'], ['chat-b', 'session-b', 'legacy:claude'],
    ]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('N legacy chats migrate with exactly one chats.json write and retain concurrent metadata', async () => {
  await runOnChatsBackends(async (kind) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `cretli-profile-bulk-${kind}-`));
    const filePath = path.join(dir, 'profiles.json');
    try {
      const ids = [];
      for (let i = 0; i < 12; i += 1) {
        const row = await addChatAsync(`bulk-${kind}-${i}`, `Chat ${i}`, null, '/ws', 'm', { agentTransport: 'claude' });
        ids.push(row.id);
      }
      const chats = {
        loadChatsAsync: () => peekChatsAsync(),
        updateChatAsync,
        migrateChatCredentialProfilesAsync: async (targets) => {
          await updateChatAsync(ids[0], { title: 'Edited during migration' });
          resetWriteStats();
          return migrateChatCredentialProfilesAsync(targets);
        },
      };
      const result = await migrateLegacyChatProfiles({ chats, registry: { filePath } });
      assert.equal(result.pinned, 12, kind);
      assert.equal((await getChatByIdAsync(ids[0])).title, 'Edited during migration', kind);
      if (kind === 'legacy') {
        assert.equal(getWriteStats().rows.find((row) => row.key === 'chats.json')?.writes, 1);
      }
      const replay = await migrateLegacyChatProfiles({ chats: {
        loadChatsAsync: () => peekChatsAsync(), updateChatAsync, migrateChatCredentialProfilesAsync,
      }, registry: { filePath } });
      assert.equal(replay.pinned, 0, kind);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

test('bulk migration resumes after registry commit and failed chat write', async () => {
  await runOnChatsBackends(async (kind) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `cretli-profile-bulk-resume-${kind}-`));
    const filePath = path.join(dir, 'profiles.json');
    try {
      const created = await addChatAsync(`resume-${kind}`, 'Resume', null, '/ws', 'm', { agentTransport: 'codex' });
      let interrupted = false;
      const chats = { loadChatsAsync: () => peekChatsAsync(), updateChatAsync,
        migrateChatCredentialProfilesAsync: async (targets) => {
          if (!interrupted) {
            interrupted = true;
            assert.equal(loadProfileRegistry({ filePath }).profiles[0].id, 'legacy:codex');
            throw new Error('injected bulk write failure');
          }
          return migrateChatCredentialProfilesAsync(targets);
        },
      };
      await assert.rejects(migrateLegacyChatProfiles({ chats, registry: { filePath } }), /injected bulk write failure/);
      assert.equal((await getChatByIdAsync(created.id)).credentialProfileId, undefined);
      assert.equal((await migrateLegacyChatProfiles({ chats, registry: { filePath } })).pinned, 1);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

test('legacy migration resumes after an interrupted chat-row write', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-profile-resume-'));
  const filePath = path.join(dir, 'profiles.json');
  const chats = [
    { id: 'one', cursorSessionId: 'native-one', agentTransport: 'codex' },
    { id: 'two', cursorSessionId: 'native-two', agentTransport: 'codex' },
  ];
  let interrupted = false;
  const api = {
    loadChatsAsync: async () => chats.map(row => ({ ...row })),
    updateChatAsync: async (id, patch) => {
      if (id === 'two' && !interrupted) {
        interrupted = true;
        throw new Error('simulated interruption');
      }
      const row = chats.find(item => item.id === id);
      Object.assign(row, patch);
      return { ...row };
    },
  };
  try {
    await assert.rejects(migrateLegacyChatProfiles({ chats: api, registry: { filePath } }), /simulated interruption/);
    const resumed = await migrateLegacyChatProfiles({ chats: api, registry: { filePath } });
    assert.deepEqual(resumed, { profiles: 1, pinned: 1 });
    assert.deepEqual(chats.map(row => [row.id, row.cursorSessionId, row.credentialProfileId]), [
      ['one', 'native-one', 'legacy:codex'], ['two', 'native-two', 'legacy:codex'],
    ]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('watcher active cycle keeps its credential profile snapshot', () => {
  const row = { activeCycles: [] };
  const patch = appendWorkspaceWatcherCycle(row, {
    cycleId: 'cycle-1', todoIds: ['todo-1'], startedAt: '2026-01-01T00:00:00.000Z',
    chatId: 'chat-1', credentialProfileId: 'profile:watcher',
  });
  assert.equal(getWorkspaceWatcherActiveCycles({ ...row, ...patch })[0].credentialProfileId, 'profile:watcher');
});

test('a chat profile pin cannot be changed after it is set', () => {
  const chats = [{ id: 'chat-1', credentialProfileId: 'legacy:claude' }];
  assert.throws(() => applyChatUpdates(chats, 0, 'chat-1', { credentialProfileId: 'profile:other' }), { code: 'profile_pin_immutable' });
  assert.equal(chats[0].credentialProfileId, 'legacy:claude');
});

const adapters = createIntegrationProfileRegistry([
  { harness: 'claude', isolation: 'profile' },
  { harness: 'codex', isolation: 'profile' },
  { harness: 'antigravity', isolation: 'singleton' },
]);
const row = (id, harness, extra = {}) => ({ id, harness, label: id, isolation: harness === 'antigravity' ? 'singleton' : 'profile', status: 'active', authMethod: 'oauth', identityGeneration: 1, ...extra });

test('the rollout gate is off unless explicitly enabled', () => {
  assert.equal(isIntegrationProfilesEnabled({}), false);
  assert.equal(isIntegrationProfilesEnabled({ CRETLI_INTEGRATION_PROFILES_ENABLED: 'true' }), false);
  assert.equal(isIntegrationProfilesEnabled({ CRETLI_INTEGRATION_PROFILES_ENABLED: '1' }), true);
});

test('singleton adapters accept only their legacy profile', () => {
  assert.equal(adapters.validate(createLegacyProfile('antigravity')).adapter.isolation, 'singleton');
  assert.throws(() => adapters.validate(row('profile:ag-2', 'antigravity')), { code: 'profile_singleton_only' });
});

test('run snapshot carries harness, generation, auth method, endpoint and confirmed account only', () => {
  const profile = normalizeCredentialProfile(row('profile:w', 'claude', { endpoint: 'https://api.example.test/v1/', billingAccountId: 'acct-1', secretRef: 'vault:w', identityGeneration: 4 }));
  const snapshot = buildCredentialProfileSnapshot(profile);
  assert.deepEqual(snapshot, { id: 'profile:w', harness: 'claude', identityGeneration: 4, authMethod: 'oauth', endpoint: 'https://api.example.test/v1/', accountId: 'acct-1' });
  assert.equal(JSON.stringify(snapshot).includes('vault:'), false, 'no protected-store reference in run records');
  assert.equal(buildCredentialProfileSnapshot(createLegacyProfile('codex')).accountId, '', 'legacy billing identity stays unknown');
  assert.deepEqual(profileSnapshotFields(null), {}, 'records without a snapshot keep their old shape');
  assert.equal(profileSnapshotFields(snapshot).credentialProfileId, 'profile:w');
  for (const endpoint of ['https://user:pass@api.example.test', 'https://api.example.test/?key=abc', 'Bearer abcdefghijklmnopqrstuvwxyz']) {
    assert.throws(() => normalizeCredentialProfile(row('profile:e', 'claude', { endpoint })), { code: /profile_(secret_metadata_rejected|invalid)/ });
  }
});

test('snapshot gate refuses a missing profile, a foreign harness and a stale identity generation', () => {
  const registry = { profiles: [row('profile:w', 'claude', { identityGeneration: 2 })] };
  const snapshot = { id: 'profile:w', harness: 'claude', identityGeneration: 2 };
  assert.equal(assertCredentialProfileSnapshotCurrent(snapshot, registry, adapters).id, 'profile:w');
  assert.throws(() => assertCredentialProfileSnapshotCurrent({ ...snapshot, identityGeneration: 1 }, registry, adapters), { code: 'profile_identity_generation_stale' });
  assert.throws(() => assertCredentialProfileSnapshotCurrent({ ...snapshot, harness: 'codex' }, registry, adapters), { code: 'profile_harness_mismatch' });
  assert.throws(() => assertCredentialProfileSnapshotCurrent({ ...snapshot, id: 'profile:gone' }, registry, adapters), { code: 'profile_unavailable' });
  assert.throws(() => assertCredentialProfileSnapshotCurrent(null, registry, adapters), { code: 'profile_snapshot_missing' });
});

test('chat run profile: stale generation with a native session is refused, without one it is adopted', () => {
  const registry = { profiles: [row('profile:w', 'claude', { identityGeneration: 3 })] };
  const chat = { credentialProfileId: 'profile:w', credentialProfileGeneration: 2 };
  assert.throws(() => resolveChatRunProfile({ chat, transport: 'claude', nativeSessionId: 'native', registry, adapters }), { code: 'profile_identity_generation_stale' });
  const fresh = resolveChatRunProfile({ chat, transport: 'claude', nativeSessionId: '', registry, adapters });
  assert.deepEqual(fresh.generationPatch, { credentialProfileGeneration: 3 });
  assert.equal(fresh.snapshot.identityGeneration, 3);
  assert.throws(() => resolveChatRunProfile({ chat, transport: 'codex', registry, adapters }), { code: 'profile_harness_mismatch' });
  assert.throws(() => resolveChatRunProfile({ chat: {}, transport: 'claude', registry, adapters }), { code: 'profile_chat_unpinned' });
});

test('delegation profile resolution: inherit, explicit, frozen map, legacy, and fail-closed cases', () => {
  const registry = {
    profiles: [row('profile:c1', 'claude'), row('profile:x1', 'codex'), row('profile:x2', 'codex'), createLegacyProfile('codex'), row('profile:x3', 'codex', { status: 'archived' })],
    defaults: { claude: 'profile:c1', codex: 'profile:x2' },
  };
  const parent = { credentialProfileId: 'profile:c1', credentialProfileMap: { codex: 'profile:x1' } };
  const resolve = (extra) => resolveDelegationCredentialProfile({ parent, parentTransport: 'claude', registry, adapters, ...extra });
  assert.deepEqual([resolve({ childTransport: 'claude' }).profile.id, resolve({ childTransport: 'claude' }).source], ['profile:c1', 'inherited']);
  assert.throws(() => resolve({ childTransport: 'claude', explicitProfileId: 'profile:other' }), { code: 'profile_pin_conflict' });
  assert.equal(resolve({ childTransport: 'codex' }).profile.id, 'profile:x1', 'the map wins over the current default');
  assert.equal(resolve({ childTransport: 'codex', explicitProfileId: 'profile:x2' }).source, 'explicit');
  assert.throws(() => resolve({ childTransport: 'codex', explicitProfileId: 'profile:c1' }), { code: 'profile_harness_mismatch' });
  assert.throws(() => resolve({ childTransport: 'codex', explicitProfileId: 'profile:x3' }), { code: 'profile_unavailable' });
  assert.throws(() => resolve({ childTransport: 'codex', parent: { credentialProfileId: 'profile:c1' } }), { code: 'profile_cross_harness_unmapped' });
  assert.equal(resolve({ childTransport: 'codex', parent: { credentialProfileId: 'legacy:claude' } }).source, 'legacy');
  assert.throws(() => resolve({ childTransport: 'codex', parent: {} }), { code: 'profile_chat_unpinned' });
});

test('new-chat pin reads defaults once and freezes a map of usable defaults only', () => {
  const registry = {
    profiles: [row('profile:c1', 'claude', { identityGeneration: 2 }), row('profile:x1', 'codex', { status: 'archived' })],
    defaults: { claude: 'profile:c1', codex: 'profile:x1' },
  };
  const pin = pinNewChatProfile({ harness: 'claude', registry, adapters });
  // The pin also freezes the safe account/auth-method snapshot of the profile.
  const { credentialProfileSnapshot, ...ids } = pin;
  assert.deepEqual(ids, {
    credentialProfileId: 'profile:c1', credentialProfileGeneration: 2, credentialProfileMap: { claude: 'profile:c1' },
  });
  assert.equal(credentialProfileSnapshot.id, 'profile:c1');
  assert.equal(credentialProfileSnapshot.identityGeneration, 2);
  assert.throws(() => pinNewChatProfile({ harness: 'codex', registry, adapters }), { code: 'profile_default_unavailable' });
});

test('legacy and SQLite chats: migration twice and after interruption keeps ids, sessions and pins; pins and maps are immutable; forks inherit', async () => {
  await runOnChatsBackends(async (kind) => {
    const filePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), `cretli-profile-${kind}-`)), 'profiles.json');
    const one = await addChatAsync('native-one', 'One', null, '/ws', 'm', { agentTransport: 'claude' });
    const two = await addChatAsync('native-two', 'Two', null, '/ws', 'm', { agentTransport: 'codex' });
    await updateChatAsync(two.id, { codexThreadId: 'thread-two' });
    const before = await getChatByIdAsync(two.id);
    let failOnce = true;
    const chats = {
      loadChatsAsync: () => peekChatsAsync(),
      updateChatAsync: async (id, patch) => {
        if (id === two.id && failOnce) { failOnce = false; throw new Error(`interrupted on ${kind}`); }
        return updateChatAsync(id, patch);
      },
    };
    await assert.rejects(migrateLegacyChatProfiles({ chats, registry: { filePath } }), /interrupted/);
    assert.equal((await getChatByIdAsync(one.id)).credentialProfileId, 'legacy:claude', `${kind}: the first row was committed`);
    const resumed = await migrateLegacyChatProfiles({ chats, registry: { filePath } });
    assert.equal(resumed.pinned, 1, `${kind}: only the interrupted row is pinned on replay`);
    const again = await migrateLegacyChatProfiles({ chats, registry: { filePath } });
    assert.equal(again.pinned, 0, `${kind}: idempotent`);
    const after = await getChatByIdAsync(two.id);
    assert.equal(after.id, two.id);
    assert.equal(after.updatedAt, before.updatedAt);
    assert.equal(after.createdAt, before.createdAt);
    assert.equal(after.cursorSessionId, 'native-two');
    assert.equal(after.codexThreadId, 'thread-two');
    assert.equal(after.credentialProfileId, 'legacy:codex');
    assert.equal(after.credentialProfileGeneration, 1);
    assert.deepEqual(loadProfileRegistry({ filePath }).profiles.map(p => [p.id, p.billingAccountId, p.secretRef]).sort(), [['legacy:claude', '', ''], ['legacy:codex', '', '']]);
    await assert.rejects(updateChatAsync(two.id, { credentialProfileId: 'profile:other' }), { code: 'profile_pin_immutable' });

    const pinned = await addChatAsync('native-three', 'Three', null, '/ws', 'm', {
      agentTransport: 'claude', credentialProfileId: 'profile:c1', credentialProfileGeneration: 2, credentialProfileMap: { codex: 'profile:x1' },
    });
    assert.deepEqual((await getChatByIdAsync(pinned.id)).credentialProfileMap, { codex: 'profile:x1' }, `${kind}: map survives the backend`);
    await assert.rejects(updateChatAsync(pinned.id, { credentialProfileMap: { codex: 'profile:x2' } }), { code: 'profile_pin_immutable' });
    const forkExtras = conversationForkArgs(await getChatByIdAsync(pinned.id)).at(-1);
    assert.equal(forkExtras.credentialProfileId, 'profile:c1');
    assert.deepEqual(forkExtras.credentialProfileMap, { codex: 'profile:x1' });
    const crossFork = conversationForkArgs(await getChatByIdAsync(pinned.id), { agentTransport: 'codex' }).at(-1);
    assert.equal(crossFork.credentialProfileId, 'profile:x1', 'a fork onto another harness uses the frozen map');
    process.env.CRETLI_INTEGRATION_PROFILES_ENABLED = '1';
    try { assert.throws(() => conversationForkArgs(pinned, { agentTransport: 'qwen' }), { code: 'profile_cross_harness_unmapped' }); }
    finally { delete process.env.CRETLI_INTEGRATION_PROFILES_ENABLED; }
    fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
  });
});


test('A1: every built-in transport and verified local harness has a legacy contract; unknown history uses runtime normalization', async () => {
  const { VALID_TRANSPORTS, getChatAgentTransport } = await import('../lib/agent-transport.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'profiles-transports-'));
  const filePath = path.join(dir, 'registry.json');
  const chats = [...VALID_TRANSPORTS.map(agentTransport => ({ id: agentTransport, agentTransport })),
    { id: 'unknown', agentTransport: 'old/invalid value' },
    { id: 'alias', agentTransport: 'cursor' },
    { id: 'local', agentTransport: 'local-demo', localHarnessTransport: true }];
  try {
    await migrateLegacyChatProfiles({ registry: { filePath }, chats: {
      loadChatsAsync: async () => chats,
      updateChatAsync: async (id, patch) => Object.assign(chats.find(row => row.id === id), patch),
    } });
    const registry = loadProfileRegistry({ filePath });
    for (const chat of chats) {
      const harness = getChatAgentTransport(chat);
      assert.equal(chat.credentialProfileId, `legacy:${harness}`);
      assert.equal(resolveChatRunProfile({ chat, transport: harness, registry }).profile.id, chat.credentialProfileId);
      assert.equal(pinNewChatProfile({ harness, registry }).credentialProfileId, chat.credentialProfileId);
      assert.ok(Object.values(INTEGRATION_PROFILE_ADAPTERS.getAdapter(harness).capabilities).every(value => value === false));
    }
    assert.equal(chats.find(row => row.id === 'unknown').credentialProfileId, 'legacy:sdk');
    assert.equal(INTEGRATION_PROFILE_ADAPTERS.getAdapter('local-demo').isolation, 'singleton');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('A5: migration upgrades an existing registry with legacy defaults and preserves explicit defaults', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'profiles-defaults-'));
  const filePath = path.join(dir, 'registry.json');
  try {
    saveProfileRegistry({ profiles: [createLegacyProfile('codex'), createLegacyProfile('claude'), row('profile:c', 'claude')], defaults: { claude: 'profile:c' } }, { filePath });
    const input = { registry: { filePath }, chats: { loadChatsAsync: async () => [], updateChatAsync: async () => null } };
    await migrateLegacyChatProfiles(input);
    await migrateLegacyChatProfiles(input);
    assert.deepEqual(loadProfileRegistry({ filePath }).defaults, { claude: 'profile:c', codex: 'legacy:codex' });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('A9: secret-like ids, billing identities and auth methods never enter metadata or snapshots', () => {
  const token = 'sk-' + 'syntheticNeverStored';
  for (const key of ['id', 'billingAccountId', 'authMethod']) {
    assert.throws(() => normalizeCredentialProfile({ ...createLegacyProfile('codex'), [key]: token }), { code: 'profile_secret_metadata_rejected' });
    assert.throws(() => normalizeCredentialProfile({ ...createLegacyProfile('codex'), [key]: {} }), { code: 'profile_invalid' });
  }
  for (const key of ['authMethod', 'accountId', 'id']) {
    assert.deepEqual(profileSnapshotFields({ id: 'profile:c', harness: 'claude', [key]: token }), {});
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'profiles-corrupt-'));
  try {
    const filePath = path.join(dir, 'registry.json');
    fs.writeFileSync(filePath, '{ broken');
    assert.throws(() => loadProfileRegistry({ filePath }), { code: 'profile_registry_unavailable', message: 'profile_registry_unavailable' });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('A3: a parentless chat created later is pinned legacy; unmapped nonlegacy descendants stay unpinned', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'profiles-cutoff-'));
  const filePath = path.join(dir, 'registry.json');
  const chats = [{ id: 'old', agentTransport: 'claude', createdAt: '2020-01-01T00:00:00Z' }];
  const input = { registry: { filePath }, chats: {
    loadChatsAsync: async () => chats,
    updateChatAsync: async (id, patch) => Object.assign(chats.find(row => row.id === id), patch),
  } };
  try {
    await migrateLegacyChatProfiles(input);
    chats.push({ id: 'later', agentTransport: 'claude', createdAt: '2099-01-01T00:00:00Z' });
    const registry = loadProfileRegistry({ filePath });
    saveProfileRegistry({ ...registry, profiles: [...registry.profiles, row('profile:c', 'claude')] }, { filePath });
    chats.push({ id: 'parent', agentTransport: 'claude', credentialProfileId: 'profile:c' });
    chats.push({ id: 'unmapped', agentTransport: 'codex', forkParentChatId: 'parent' });
    chats.unshift({ id: 'nested', agentTransport: 'codex', forkParentChatId: 'unmapped' });
    chats.push({ id: 'mapped-missing-parent', agentTransport: 'claude', credentialProfileId: 'profile:c', credentialProfileMap: { codex: 'profile:missing' } });
    chats.push({ id: 'mapped-missing', agentTransport: 'codex', forkParentChatId: 'mapped-missing-parent' });
    await migrateLegacyChatProfiles(input);
    assert.equal(chats.find(row => row.id === 'later').credentialProfileId, 'legacy:claude');
    assert.equal(chats.find(row => row.id === 'unmapped').credentialProfileId, undefined);
    assert.equal(chats.find(row => row.id === 'nested').credentialProfileId, undefined);
    assert.equal(chats.find(row => row.id === 'mapped-missing').credentialProfileId, undefined);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('N1: flag on -> off -> new chat -> on pins the chat to legacy on both backends; fork works; unmapped cross-harness child stays rejected', async () => {
  const prev = process.env.CRETLI_INTEGRATION_PROFILES_ENABLED;
  try {
    await runOnChatsBackends(async (kind) => {
      const filePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), `cretli-n1-${kind}-`)), 'profiles.json');
      const chats = { loadChatsAsync: () => peekChatsAsync(), updateChatAsync };
      process.env.CRETLI_INTEGRATION_PROFILES_ENABLED = '1';
      await migrateLegacyChatProfiles({ chats, registry: { filePath } });
      process.env.CRETLI_INTEGRATION_PROFILES_ENABLED = '0';
      const created = await addChatAsync(`n1-${kind}`, 'Created while off', null, '/ws', 'm', { agentTransport: 'claude' });
      assert.equal((await getChatByIdAsync(created.id)).credentialProfileId, undefined, `${kind}: no pin while off`);
      process.env.CRETLI_INTEGRATION_PROFILES_ENABLED = '1';
      await migrateLegacyChatProfiles({ chats, registry: { filePath } });
      const after = await getChatByIdAsync(created.id);
      assert.equal(after.credentialProfileId, 'legacy:claude', `${kind}: re-enable pins legacy`);
      assert.doesNotThrow(() => conversationForkArgs(after), `${kind}: fork of the repinned chat`);
      // Unmapped cross-harness child of a non-legacy parent is still refused.
      const parent = await addChatAsync(`n1p-${kind}`, 'p', null, '/ws', 'm', { agentTransport: 'claude', credentialProfileId: 'profile:c1', credentialProfileGeneration: 1 });
      const parentRow = await getChatByIdAsync(parent.id);
      assert.throws(() => conversationForkArgs(parentRow, { agentTransport: 'codex' }), { code: 'profile_cross_harness_unmapped' });
      fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
    });
  } finally {
    if (prev === undefined) delete process.env.CRETLI_INTEGRATION_PROFILES_ENABLED; else process.env.CRETLI_INTEGRATION_PROFILES_ENABLED = prev;
  }
});

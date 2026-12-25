/**
 * Account management API and pinning: two profiles per harness, default for new chats only,
 * explicit selection, fork-with-another-account (no native session carried over), archive,
 * disconnected/unverified capability states, legacy-only Antigravity and the HTTP boundary.
 * Capabilities and sign-in are MOCK adapters; this is not evidence of a real provider
 * isolation (real attestations are separate, see docs/integration-accounts.md).
 */
import { ISOLATED_DATA_DIR } from './helpers/isolated-data-dir.js';
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { addChat, getChatById } from '../lib/persist/chats-legacy-store.js';
import { conversationForkArgs } from '../lib/persist/chats-backend-domain.js';
import { loadProfileRegistry, saveProfileRegistry } from '../lib/integration-profiles/registry.js';
import { pinNewChatProfile, resolveChatRunProfile } from '../lib/integration-profiles/execution.js';
import { resolveSelectedProfilePin, describeAdapters } from '../lib/integration-profiles/management.js';
import { registerIntegrationProfilesRoutes } from '../lib/routes/integration-profiles-routes.js';

const GATE = 'CRETLI_INTEGRATION_PROFILES_ENABLED';
const signedIn = new Set();
const verified = { claude: true, codex: true };
const mockAdapters = {
  claude: {
    methods: ['claude-cli-config-dir'],
    capabilities: () => ({ login: verified.claude, status: verified.claude, run: verified.claude, models: verified.claude, logout: verified.claude }),
    signedIn: (profile) => signedIn.has(profile.id),
  },
  codex: {
    methods: ['codex-cli-chatgpt', 'codex-cli-api-key'],
    capabilities: () => ({ login: verified.codex, status: verified.codex, run: verified.codex, models: verified.codex, logout: verified.codex }),
    signedIn: (profile) => signedIn.has(profile.id),
  },
};

const handlers = new Map();
const app = new Proxy({}, { get: (_t, method) => (route, handler) => handlers.set(`${String(method).toUpperCase()} ${route}`, handler) });
registerIntegrationProfilesRoutes(app, { adapters: mockAdapters, readClaudeLoginEmail: async () => 'home@example.com' });
async function call(method, route, { body = {}, params = {}, extra = {} } = {}) {
  const out = { status: 200, json: null };
  const res = { status(code) { out.status = code; return res; }, json(value) { out.json = value; return res; } };
  const key = [...handlers.keys()].find(k => k.startsWith(`${method} `) && matches(k.slice(method.length + 1), route));
  await handlers.get(key)({ body, params: { ...pathParams(key.slice(method.length + 1), route), ...params }, query: {}, ...extra }, res);
  return out;
}
const split = (p) => p.split('/');
function matches(pattern, route) {
  const a = split(pattern); const b = split(route);
  return a.length === b.length && a.every((seg, i) => seg.startsWith(':') || seg === b[i]);
}
function pathParams(pattern, route) {
  const b = split(route);
  return Object.fromEntries(split(pattern).map((seg, i) => [seg.slice(1), decodeURIComponent(b[i])]).filter((_, i) => split(pattern)[i].startsWith(':')));
}

beforeEach(() => {
  process.env[GATE] = '1';
  signedIn.clear();
  verified.claude = true; verified.codex = true;
  fs.rmSync(path.join(ISOLATED_DATA_DIR, 'integration-profiles.json'), { force: true });
});

async function create(harness, label, extra = {}) {
  const res = await call('POST', '/api/integration-profiles', { body: { harness, label, ...extra } });
  assert.equal(res.json.ok, true, JSON.stringify(res.json));
  return res.json.profile;
}

test('gate off: listing says disabled and every mutation is refused', async () => {
  delete process.env[GATE];
  const listing = await call('GET', '/api/integration-profiles');
  assert.equal(listing.json.enabled, false);
  assert.equal((await call('POST', '/api/integration-profiles', { body: { harness: 'claude', label: 'Work' } })).json.error, 'integration_profiles_disabled');
  assert.equal((await call('PUT', '/api/integration-profiles/defaults/claude', { body: { credentialProfileId: 'legacy:claude', credentialProfileGeneration: 1 } })).json.error, 'integration_profiles_disabled');
});

test('two profiles per harness, labels, states and no secret fields', async () => {
  const work = await create('claude', 'Work');
  const home = await create('claude', 'Home');
  assert.equal((await call('POST', '/api/integration-profiles', { body: { harness: 'claude', label: ' work ' } })).json.error, 'profile_label_duplicate');
  assert.equal((await call('POST', '/api/integration-profiles', { body: { harness: 'claude', label: '' } })).json.error, 'profile_label_invalid');
  signedIn.add(work.id);
  const listing = (await call('GET', '/api/integration-profiles')).json;
  const byId = Object.fromEntries(listing.profiles.map(p => [p.id, p]));
  assert.equal(byId[work.id].state, 'ready');
  assert.equal(byId[home.id].state, 'disconnected');
  assert.equal(byId['legacy:claude'].state, 'legacy');
  assert.equal(byId['legacy:claude'].loginEmail, 'home@example.com');
  assert.equal(byId[home.id].loginEmail, undefined);
  assert.equal(JSON.stringify(loadProfileRegistry()).includes('home@example.com'), false);
  assert.equal(listing.defaults.claude, 'legacy:claude');
  const serialized = JSON.stringify(listing);
  for (const forbidden of ['secretRef', 'endpoint', 'apiKey', 'token', ISOLATED_DATA_DIR]) assert.equal(serialized.includes(forbidden), false, forbidden);
  const renamed = await call('PATCH', `/api/integration-profiles/${encodeURIComponent(home.id)}`, { body: { label: 'Private' } });
  assert.equal(renamed.json.profile.label, 'Private');
  assert.equal((await call('PATCH', '/api/integration-profiles/legacy:claude', { body: { label: 'x' } })).json.error, 'profile_legacy_immutable');
});

test('capabilities: unverified adapter blocks selection; antigravity is legacy-only and not creatable', async () => {
  const work = await create('claude', 'Work');
  signedIn.add(work.id);
  verified.claude = false;
  const listing = (await call('GET', '/api/integration-profiles')).json;
  assert.equal(listing.profiles.find(p => p.id === work.id).state, 'unverified');
  assert.equal(listing.profiles.find(p => p.id === work.id).usable, false);
  assert.throws(() => resolveSelectedProfilePin({ harness: 'claude', profileId: work.id, adapters: mockAdapters }), { code: 'profile_capability_unverified' });
  assert.equal((await call('PUT', '/api/integration-profiles/defaults/claude', { body: { credentialProfileId: work.id, credentialProfileGeneration: 1 } })).json.error, 'profile_capability_unverified');
  assert.equal(describeAdapters(mockAdapters).antigravity.managed, false);
  assert.equal(listing.adapters.antigravity.managed, false);
  assert.equal((await call('POST', '/api/integration-profiles', { body: { harness: 'antigravity', label: 'Second' } })).json.error, 'profile_harness_unmanaged');
  assert.equal(listing.profiles.find(p => p.id === 'legacy:antigravity').usable, true);
});

test('default is for NEW chats only; an existing chat and its run profile do not move', async () => {
  const a = await create('claude', 'A');
  const b = await create('claude', 'B');
  signedIn.add(a.id); signedIn.add(b.id);
  assert.equal((await call('PUT', '/api/integration-profiles/defaults/claude', { body: { credentialProfileId: a.id, credentialProfileGeneration: 1 } })).json.defaults.claude, a.id);
  const pin = pinNewChatProfile({ harness: 'claude', registry: loadProfileRegistry() });
  const chat = addChat(crypto.randomUUID(), 'Pinned', null, ISOLATED_DATA_DIR, 'm', { agentTransport: 'claude', ...pin });
  assert.equal(chat.credentialProfileId, a.id);
  await call('PUT', '/api/integration-profiles/defaults/claude', { body: { credentialProfileId: b.id, credentialProfileGeneration: 1 } });
  assert.equal(getChatById(chat.id).credentialProfileId, a.id);
  assert.equal(resolveChatRunProfile({ chat: getChatById(chat.id), transport: 'claude', registry: loadProfileRegistry() }).profile.id, a.id);
  // Stale generation and a foreign harness are rejected.
  assert.equal((await call('PUT', '/api/integration-profiles/defaults/claude', { body: { credentialProfileId: a.id, credentialProfileGeneration: 7 } })).json.error, 'profile_identity_generation_stale');
  assert.equal((await call('PUT', '/api/integration-profiles/defaults/codex', { body: { credentialProfileId: a.id, credentialProfileGeneration: 1 } })).json.error, 'profile_harness_mismatch');
});

test('explicit selection pins the chosen account; disconnected and stale are readable refusals', async () => {
  const a = await create('codex', 'Plus');
  const pin = () => resolveSelectedProfilePin({ harness: 'codex', profileId: a.id, generation: 1, adapters: mockAdapters });
  assert.throws(pin, { code: 'profile_disconnected' });
  signedIn.add(a.id);
  const picked = pin();
  assert.equal(picked.credentialProfileId, a.id);
  assert.equal(picked.credentialProfileMap.codex, a.id);
  assert.equal(picked.credentialProfileSnapshot.id, a.id);
  assert.throws(() => resolveSelectedProfilePin({ harness: 'codex', profileId: a.id, generation: 2, adapters: mockAdapters }), { code: 'profile_identity_generation_stale' });
  assert.throws(() => resolveSelectedProfilePin({ harness: 'claude', profileId: a.id, generation: 1, adapters: mockAdapters }), { code: 'profile_harness_mismatch' });
  delete process.env[GATE];
  assert.throws(pin, { code: 'integration_profiles_disabled' });
  assert.equal(resolveSelectedProfilePin({ harness: 'codex', profileId: 'legacy:codex' }), null, 'gate off + legacy => nothing pinned');
});

test('fork with another account: new pin, Cretli history, no native session of the old account', async () => {
  const a = await create('claude', 'A');
  const b = await create('claude', 'B');
  signedIn.add(a.id); signedIn.add(b.id);
  const pinA = resolveSelectedProfilePin({ harness: 'claude', profileId: a.id, adapters: mockAdapters });
  const parent = addChat(crypto.randomUUID(), 'Source', null, ISOLATED_DATA_DIR, 'm', { agentTransport: 'claude', ...pinA });
  const withSession = { ...getChatById(parent.id), claudeSessionId: 'native-A-session', codexThreadId: 'thread-A' };
  const profilePin = resolveSelectedProfilePin({ harness: 'claude', profileId: b.id, adapters: mockAdapters });
  const args = conversationForkArgs(withSession, { profilePin });
  const forked = addChat(...args);
  assert.equal(forked.credentialProfileId, b.id);
  assert.equal(forked.forkParentChatId, parent.id);
  assert.equal(forked.claudeSessionId, undefined);
  assert.equal(forked.codexThreadId, undefined);
  assert.notEqual(forked.cursorSessionId, withSession.cursorSessionId);
  assert.equal(getChatById(parent.id).credentialProfileId, a.id, 'old chat keeps its account');
  // Without an explicit change the fork inherits the parent's pin.
  assert.equal(addChat(...conversationForkArgs(withSession)).credentialProfileId, a.id);
});

test('archive: blocks new use, keeps history/store and never falls back; default returns to legacy', async () => {
  const a = await create('claude', 'A');
  signedIn.add(a.id);
  await call('PUT', '/api/integration-profiles/defaults/claude', { body: { credentialProfileId: a.id, credentialProfileGeneration: 1 } });
  const pin = resolveSelectedProfilePin({ harness: 'claude', profileId: a.id, adapters: mockAdapters });
  const chat = addChat(crypto.randomUUID(), 'Old', null, ISOLATED_DATA_DIR, 'm', { agentTransport: 'claude', ...pin });
  const storeDir = path.join(ISOLATED_DATA_DIR, 'claude-profiles', 'p-keepme', 'g1');
  fs.mkdirSync(storeDir, { recursive: true });
  fs.writeFileSync(path.join(storeDir, '.credentials.json'), '{}');
  assert.equal((await call('POST', `/api/integration-profiles/${encodeURIComponent(a.id)}/archive`, { body: {} })).json.error, 'profile_generation_required');
  const archived = await call('POST', `/api/integration-profiles/${encodeURIComponent(a.id)}/archive`, { body: { credentialProfileGeneration: 1 } });
  assert.equal(archived.json.profile.state, 'archived');
  const doc = loadProfileRegistry();
  assert.equal(doc.defaults.claude, 'legacy:claude');
  assert.throws(() => resolveSelectedProfilePin({ harness: 'claude', profileId: a.id, adapters: mockAdapters }), { code: 'profile_unavailable' });
  assert.throws(() => resolveChatRunProfile({ chat: getChatById(chat.id), transport: 'claude', registry: doc }), { code: 'profile_unavailable' });
  assert.equal(getChatById(chat.id).credentialProfileId, a.id, 'history/pin preserved');
  assert.ok(fs.existsSync(path.join(storeDir, '.credentials.json')), 'credential store untouched');
  assert.equal((await call('POST', '/api/integration-profiles/legacy:claude/archive', { body: { credentialProfileGeneration: 1 } })).json.error, 'profile_legacy_immutable');
});

test('HTTP boundary: widget and MCP callers are refused on every route; errors expose only codes', async () => {
  for (const extra of [{ widgetAccess: { installationId: 'w' } }, { mcpIntegration: { chatId: 'c' } }]) {
    for (const [method, route] of [['GET', '/api/integration-profiles'], ['POST', '/api/integration-profiles'], ['PATCH', '/api/integration-profiles/x'], ['POST', '/api/integration-profiles/x/archive'], ['PUT', '/api/integration-profiles/defaults/claude']]) {
      assert.equal((await call(method, route, { extra })).status, 403, `${method} ${route}`);
    }
  }
  const missing = await call('POST', '/api/integration-profiles/profile%3Anope/archive', { body: { credentialProfileGeneration: 1 } });
  assert.equal(missing.status, 404);
  assert.deepEqual(Object.keys(missing.json).sort(), ['code', 'error', 'ok']);
});

test('registry rows saved through the API stay secret-free on disk', async () => {
  const a = await create('codex', 'Plus', { authMethod: 'codex-cli-api-key' });
  assert.equal(a.authMethod, 'codex-cli-api-key');
  assert.equal((await call('POST', '/api/integration-profiles', { body: { harness: 'codex', label: 'Bad', authMethod: 'oauth' } })).json.error, 'profile_auth_method_unsupported');
  const raw = fs.readFileSync(path.join(ISOLATED_DATA_DIR, 'integration-profiles.json'), 'utf8');
  assert.equal(/token|apiKey|sk-/i.test(raw), false);
  saveProfileRegistry(loadProfileRegistry());
});

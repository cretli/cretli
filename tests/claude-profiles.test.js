/**
 * Claude credential profiles: isolated env/dirs, attempt-scoped login, serialization,
 * fail-closed auth, caches/history keys, and the HTTP route boundary. Uses temp dirs and
 * fake login clients only; no real Claude account, host login or network is touched.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-claude-profiles-'));
const saved = { ...process.env };
process.env.CRETLI_DATA_DIR = tempDir;
process.env.CRETLI_INTEGRATION_PROFILES_ENABLED = '1';
delete process.env.CRETLI_CLAUDE_PROFILE_VERIFIED_PLATFORMS;
delete process.env.CRETLI_CLAUDE_AUTH_MODE;
const HOST_POISON = {
  ANTHROPIC_API_KEY: 'synthetic-host-anthropic-key-never-leak',
  ANTHROPIC_AUTH_TOKEN: 'host-auth-token',
  ANTHROPIC_BASE_URL: 'https://proxy.invalid',
  CLAUDE_CODE_OAUTH_TOKEN: 'host-oauth-token',
  CLAUDE_CODE_USE_BEDROCK: '1',
  AWS_ACCESS_KEY_ID: 'AKIAHOSTHOSTHOST',
  GOOGLE_APPLICATION_CREDENTIALS: '/host/gcp.json',
  CLAUDE_CONFIG_DIR: '/host/claude-config',
};
Object.assign(process.env, HOST_POISON);

const { saveProfileRegistry } = await import('../lib/integration-profiles/registry.js');
const profileMod = await import('../lib/claude/claude-profile.ts');
const { createClaudeProfileLoginManager } = await import('../lib/claude/claude-profile-login.ts');
const { buildClaudeProcessEnv, isClaudeHarnessConfigured } = await import('../lib/claude/claude-api-key.ts');
const { createClaudeEnvMemo, createCachedClaudeNativeSubagentAdapter, claudeProfileKeyOf } = await import('../lib/native-subagents/claude-env-cache.js');
const { listClaudeModels } = await import('../lib/claude/claude-models.ts');
const { getClaudePlanLimits } = await import('../lib/claude/claude-plan-limits.ts');
const { registerClaudeRoutes } = await import('../lib/routes/claude-routes.js');

const {
  resolveClaudeProfileContext, resolveClaudeProfileContextById, getClaudeProfileCapabilities, buildClaudeProfileEnv,
  acquireClaudeProfileRunLock, assertClaudeSessionProfile, logoutClaudeProfile, readClaudeProfileStatus,
} = profileMod;

function profileRow(id, generation = 1, extra = {}) {
  return { id, harness: 'claude', label: id, isolation: 'profile', status: 'active', authMethod: 'claude-cli-config-dir', identityGeneration: generation, endpoint: '', billingAccountId: '', secretRef: '', ...extra };
}
function writeRegistry(profiles) {
  saveProfileRegistry({ profiles: [profileRow('legacy:claude', 1, { isolation: 'profile', authMethod: 'legacy' }), ...profiles], defaults: { claude: 'legacy:claude' }, legacyDefaultsSeeded: true });
}
const A = 'profile:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'profile:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
writeRegistry([profileRow(A), profileRow(B)]);

const attest = () => { process.env.CRETLI_CLAUDE_PROFILE_VERIFIED_PLATFORMS = process.platform; };
const unattest = () => { delete process.env.CRETLI_CLAUDE_PROFILE_VERIFIED_PLATFORMS; };
const code = async (fn) => { try { await fn(); } catch (error) { return error.code || error.message; } return 'NO_ERROR'; };
const readCreds = (dir) => fs.readFileSync(path.join(dir, '.credentials.json'), 'utf8');
const seedCreds = (ctx, text) => { const dir = profileMod.ensureClaudeProfileDir(ctx); fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: text } })); return dir; };

try {
  // ---- capability gate: nothing is enabled without operator attestation; hosted PKCE never ----
  const caps = getClaudeProfileCapabilities({ env: {}, platform: 'linux' });
  assert.equal(caps.documented, true);
  assert.equal(caps.verified, false);
  for (const key of ['hostedLogin', 'officialLogin', 'status', 'run', 'models', 'history', 'logout', 'parallelSameProfile']) assert.equal(caps[key], false, key);
  assert.equal(getClaudeProfileCapabilities({ env: { CRETLI_CLAUDE_PROFILE_VERIFIED_PLATFORMS: 'linux' }, platform: 'darwin' }).run, false, 'darwin needs its own attestation');
  assert.equal(getClaudeProfileCapabilities({ env: { CRETLI_CLAUDE_PROFILE_VERIFIED_PLATFORMS: 'linux' }, platform: 'linux' }).hostedLogin, false);
  assert.equal(getClaudeProfileCapabilities({ env: { CRETLI_CLAUDE_PROFILE_VERIFIED_PLATFORMS: 'linux' }, platform: 'linux' }).parallelSameProfile, true,
    'a verified profile runs in parallel; the CLI serializes token refresh');
  assert.equal(getClaudeProfileCapabilities({ env: { CRETLI_CLAUDE_PROFILE_VERIFIED_PLATFORMS: 'plan9' }, platform: 'plan9' }).run, false);

  const mac = getClaudeProfileCapabilities({ env: { CRETLI_CLAUDE_PROFILE_VERIFIED_PLATFORMS: 'darwin' }, platform: 'darwin' });
  for (const key of ['verified', 'officialLogin', 'status', 'run', 'models', 'history', 'logout']) assert.equal(mac[key], false, key);

  const ctxA = resolveClaudeProfileContext({ credentialProfileId: A, credentialProfileGeneration: 1 });
  const ctxB = resolveClaudeProfileContext({ credentialProfileId: B, credentialProfileGeneration: 1 });
  assert.equal(ctxA.legacy, false);
  assert.notEqual(ctxA.configDir, ctxB.configDir);
  assert.ok(ctxA.configDir.startsWith(path.join(tempDir, 'claude-profiles')));
  assert.ok(!ctxA.configDir.includes('aaaa'), 'no profile text in paths');

  // Unverified platform: run fails closed, never falls back to the host key/login.
  assert.equal(await code(() => buildClaudeProcessEnv({ credentialProfile: { credentialProfileId: A, credentialProfileGeneration: 1 } })), 'claude_profile_capability_unverified');
  assert.equal(isClaudeHarnessConfigured({ credentialProfile: { credentialProfileId: A, credentialProfileGeneration: 1 } }), false);

  // ---- env: separate dirs, competing auth removed, process.env untouched ----
  attest();
  const before = JSON.stringify(process.env);
  assert.equal(await code(() => buildClaudeProcessEnv({ credentialProfile: { credentialProfileId: A, credentialProfileGeneration: 1 } })), 'claude_profile_not_authenticated');
  const dirA = seedCreds(ctxA, 'token-A');
  const dirB = seedCreds(ctxB, 'token-B');
  const envA = buildClaudeProcessEnv({ credentialProfile: { credentialProfileId: A, credentialProfileGeneration: 1 } });
  const envB = buildClaudeProcessEnv({ credentialProfile: { credentialProfileId: B, credentialProfileGeneration: 1 } });
  assert.equal(envA.CLAUDE_CONFIG_DIR, dirA);
  assert.equal(envB.CLAUDE_CONFIG_DIR, dirB);
  for (const env of [envA, envB]) {
    for (const key of Object.keys(HOST_POISON)) if (key !== 'CLAUDE_CONFIG_DIR') assert.equal(env[key], undefined, `${key} removed`);
    assert.ok(!JSON.stringify(env).includes('host-'), 'no host credential value');
  }
  assert.equal(JSON.stringify(process.env), before, 'process.env is not mutated');
  assert.equal(isClaudeHarnessConfigured({ credentialProfile: { credentialProfileId: A, credentialProfileGeneration: 1 } }), true);
  assert.equal(fs.statSync(dirA).mode & 0o077, 0, 'profile dir is owner-only');

  // Stale generation / wrong harness / gate off.
  assert.equal(await code(() => resolveClaudeProfileContext({ credentialProfileId: A, credentialProfileGeneration: 2 })), 'profile_identity_generation_stale');
  assert.equal(await code(() => resolveClaudeProfileContext({ credentialProfileId: 'profile:missing', credentialProfileGeneration: 1 })), 'profile_unavailable');
  writeRegistry([profileRow(A, 1, { endpoint: 'https://gw.example' })]);
  assert.equal(await code(() => resolveClaudeProfileContext({ credentialProfileId: A })), 'claude_profile_endpoint_unsupported');
  writeRegistry([profileRow(A, 1, { authMethod: 'legacy' })]);
  assert.equal(await code(() => resolveClaudeProfileContext({ credentialProfileId: A })), 'claude_profile_auth_method_unsupported');
  writeRegistry([profileRow(A), profileRow(B)]);

  // ---- legacy regression: host sources and priority unchanged ----
  const legacyEnv = buildClaudeProcessEnv({ authMode: 'api-key', credentialProfile: { credentialProfileId: 'legacy:claude', credentialProfileGeneration: 1 } });
  assert.equal(legacyEnv.CLAUDE_CONFIG_DIR, path.join(tempDir, 'claude-api-home'));
  assert.equal(legacyEnv.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(legacyEnv.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(buildClaudeProcessEnv({ authMode: 'api-key' }).CLAUDE_CONFIG_DIR, legacyEnv.CLAUDE_CONFIG_DIR);
  const gateOff = { ...process.env, CRETLI_INTEGRATION_PROFILES_ENABLED: '0' };
  assert.equal(resolveClaudeProfileContext({ credentialProfileId: A }, { env: gateOff }).legacy, true, 'gate off => legacy path');
  assert.equal(resolveClaudeProfileContextById('').legacy, true);

  // ---- models / plan limits never use host account for a profile ----
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('network must not be used for a profile'); };
  const models = await listClaudeModels({ credentialProfile: { credentialProfileId: A, credentialProfileGeneration: 1 } });
  assert.equal(models.modelsSource, 'fallback');
  const limits = await getClaudePlanLimits({ allowEphemeral: true, credentialProfile: { credentialProfileId: A, credentialProfileGeneration: 1 } });
  assert.equal(limits.available, false);
  globalThis.fetch = realFetch;

  // ---- session resume across profile/generation is denied ----
  assert.equal(await code(() => assertClaudeSessionProfile({ claudeSessionId: 's1', credentialProfileId: B, credentialProfileGeneration: 1 }, ctxA)), 'profile_resume_mismatch');
  assert.equal(await code(() => assertClaudeSessionProfile({ claudeSessionId: 's1', credentialProfileId: A, credentialProfileGeneration: 3 }, ctxA)), 'profile_identity_generation_stale');
  assert.equal(await code(() => assertClaudeSessionProfile({ claudeSessionId: 's1', credentialProfileId: A, credentialProfileGeneration: 1 }, ctxA)), 'NO_ERROR');
  assert.equal(await code(() => assertClaudeSessionProfile({ credentialProfileId: B }, ctxA)), 'NO_ERROR', 'no native session => nothing to resume');

  // ---- same-profile runs do not wait for each other (the CLI serializes token refresh itself) ----
  const rel1 = await acquireClaudeProfileRunLock(ctxA);
  let secondStarted = false;
  const second = acquireClaudeProfileRunLock(ctxA).then((release) => { secondStarted = true; return release; });
  await new Promise((r) => setImmediate(r));
  assert.equal(secondStarted, true, 'a second run of the same profile starts while the first is still running');
  const relB = await acquireClaudeProfileRunLock(ctxB);
  // A holder that never releases (a run that died) must not stall later runs.
  const neverReleased = await acquireClaudeProfileRunLock(ctxA);
  void neverReleased;
  assert.equal(typeof (await acquireClaudeProfileRunLock(ctxA)), 'function', 'an unreleased holder does not block the profile');
  rel1(); (await second)(); relB();
  // A start that was already cancelled is still refused.
  const cancelled = new AbortController();
  cancelled.abort();
  assert.equal(await code(() => acquireClaudeProfileRunLock(ctxA, cancelled.signal)), 'claude_profile_run_aborted');

  // ---- login manager: interleaved A/B, late callbacks, owner/profile/TTL/generation ----
  let clock = 1_000;
  const clients = [];
  function fakeClient(ctx) {
    const state = { ctx, cancelled: false, release: null, identity: 'acct-' + ctx.profileId, token: '', dir: '' };
    clients.push(state);
    return {
      async start({ configDir }) { state.dir = configDir; return { url: `https://login.invalid/${path.basename(configDir)}` }; },
      submitCode({ code: c, signal }) {
        return new Promise((resolve, reject) => {
          const finish = () => {
            if (signal.aborted) return reject(new Error('aborted'));
            fs.writeFileSync(path.join(state.dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: c } }));
            resolve();
          };
          if (state.hold) state.release = finish; else finish();
        });
      },
      async identity() { if (state.holdIdentity) await new Promise((resolve) => { state.releaseIdentity = resolve; }); return state.identity; },
      cancel() { state.cancelled = true; },
    };
  }
  const resolve = (c) => resolveClaudeProfileContext({ credentialProfileId: c.profileId, credentialProfileGeneration: c.generation });
  const manager = createClaudeProfileLoginManager({ createClient: fakeClient, resolve, now: () => clock, ttlMs: 60_000 });
  fs.rmSync(path.join(tempDir, 'claude-profiles'), { recursive: true, force: true });

  const sA = await manager.start({ ctx: ctxA, owner: 'u1' });
  const sB = await manager.start({ ctx: ctxB, owner: 'u2' });
  assert.notEqual(sA.attemptId, sB.attemptId);
  assert.equal(clients.every((c) => !c.cancelled), true, 'starting B does not cancel A');
  assert.equal(await code(() => manager.complete({ ctx: ctxA, owner: 'u2', attemptId: sA.attemptId, code: 'x' })), 'login_attempt_owner_mismatch');
  assert.equal(await code(() => manager.complete({ ctx: ctxB, owner: 'u1', attemptId: sA.attemptId, code: 'x' })), 'login_attempt_profile_mismatch');
  assert.equal(await code(() => manager.complete({ ctx: ctxA, owner: 'u1', attemptId: 'nope', code: 'x' })), 'login_attempt_unknown');
  // Cancel of B does not touch A.
  assert.equal(manager.cancel({ ctx: ctxB, owner: 'u2', attemptId: sB.attemptId }).phase, 'cancelled');
  assert.equal(manager.state({ ctx: ctxA, owner: 'u1' }).phase, 'waiting');
  assert.equal(await code(() => manager.complete({ ctx: ctxB, owner: 'u2', attemptId: sB.attemptId, code: 'x' })), 'login_attempt_cancelled');
  const doneA = await manager.complete({ ctx: ctxA, owner: 'u1', attemptId: sA.attemptId, code: 'code-A1' });
  assert.equal(doneA.phase, 'completed');
  assert.match(readCreds(ctxA.configDir), /code-A1/);
  assert.equal(fs.existsSync(path.join(ctxB.configDir, '.credentials.json')), false, 'B untouched by A login');
  const sB2 = await manager.start({ ctx: ctxB, owner: 'u2' });
  await manager.complete({ ctx: ctxB, owner: 'u2', attemptId: sB2.attemptId, code: 'code-B1' });
  assert.match(readCreds(ctxB.configDir), /code-B1/);

  // Late callback of a superseded attempt cannot overwrite the newer login (same account re-login: identity known).
  const old = await manager.start({ ctx: ctxA, owner: 'u1' });
  const oldClient = clients[clients.length - 1];
  oldClient.hold = true;
  const oldPending = manager.complete({ ctx: ctxA, owner: 'u1', attemptId: old.attemptId, code: 'LATE-OLD' }).catch((e) => e.code);
  await new Promise((r) => setImmediate(r));
  const newer = await manager.start({ ctx: ctxA, owner: 'u1' });
  assert.equal(oldClient.cancelled, true, 'supersede cancels the older client');
  await manager.complete({ ctx: ctxA, owner: 'u1', attemptId: newer.attemptId, code: 'code-A2' });
  oldClient.release();
  assert.match(String(await oldPending), /login_attempt_superseded|aborted/);
  assert.match(readCreds(ctxA.configDir), /code-A2/);
  assert.doesNotMatch(readCreds(ctxA.configDir), /LATE-OLD/);
  assert.deepEqual(fs.readdirSync(path.dirname(ctxA.configDir)).filter((n) => n.includes('.login-')), [], 'staging dirs are removed');

  // TTL.
  const ttl = await manager.start({ ctx: ctxB, owner: 'u2' });
  clock += 61_000;
  assert.equal(await code(() => manager.complete({ ctx: ctxB, owner: 'u2', attemptId: ttl.attemptId, code: 'late' })), 'login_attempt_expired');
  assert.match(readCreds(ctxB.configDir), /code-B1/, 'expired attempt leaves the old login');

  // Generation bump mid-login: nothing is written to either generation's directory.
  const gen = await manager.start({ ctx: ctxB, owner: 'u2' });
  const genClient = clients[clients.length - 1];
  genClient.hold = true;
  const genPending = manager.complete({ ctx: ctxB, owner: 'u2', attemptId: gen.attemptId, code: 'GEN-LATE' }).catch((e) => e.code);
  await new Promise((r) => setImmediate(r));
  writeRegistry([profileRow(A), profileRow(B, 2)]);
  genClient.release();
  assert.equal(await genPending, 'profile_identity_generation_stale');
  assert.match(readCreds(ctxB.configDir), /code-B1/);
  const ctxB2 = resolveClaudeProfileContextById(B);
  assert.equal(ctxB2.generation, 2);
  assert.notEqual(ctxB2.configDir, ctxB.configDir, 'new generation => new directory');
  assert.equal(fs.existsSync(path.join(ctxB2.configDir, '.credentials.json')), false);
  // Old-generation attempt context is rejected for new logins.
  assert.equal(await code(() => manager.start({ ctx: ctxB, owner: 'u2' })), 'profile_identity_generation_stale');
  writeRegistry([profileRow(A), profileRow(B)]);

  // Generation and TTL must be checked again after the identity request returns.
  for (const change of ['generation', 'ttl']) {
    const attempt = await manager.start({ ctx: ctxB, owner: 'u2' });
    const client = clients.at(-1);
    client.holdIdentity = true;
    const pending = manager.complete({ ctx: ctxB, owner: 'u2', attemptId: attempt.attemptId, code: 'IDENTITY-LATE' }).catch((e) => e.code);
    await new Promise((r) => setImmediate(r));
    if (change === 'generation') writeRegistry([profileRow(A), profileRow(B, 2)]);
    else clock += 61_000;
    client.releaseIdentity();
    assert.equal(await pending, change === 'generation' ? 'profile_identity_generation_stale' : 'login_attempt_expired');
    assert.match(readCreds(ctxB.configDir), /code-B1/);
    writeRegistry([profileRow(A), profileRow(B)]);
  }

  // Re-authorization with another identity never replaces the active store.
  const other = await manager.start({ ctx: ctxA, owner: 'u1' });
  clients[clients.length - 1].identity = 'someone-else';
  assert.equal(await code(() => manager.complete({ ctx: ctxA, owner: 'u1', attemptId: other.attemptId, code: 'code-OTHER' })), 'profile_identity_changed');
  assert.match(readCreds(ctxA.configDir), /code-A2/);
  const unknownId = await manager.start({ ctx: ctxA, owner: 'u1' });
  clients[clients.length - 1].identity = '';
  assert.equal(await code(() => manager.complete({ ctx: ctxA, owner: 'u1', attemptId: unknownId.attemptId, code: 'code-X' })), 'profile_identity_unconfirmed');
  assert.match(readCreds(ctxA.configDir), /code-A2/);

  // Logout of A (and cancelProfile) never touches B.
  const pendingA = await manager.start({ ctx: ctxA, owner: 'u1' });
  const pendingB = await manager.start({ ctx: ctxB, owner: 'u2' });
  manager.cancelProfile(ctxA);
  assert.equal(logoutClaudeProfile(ctxA).removed, true);
  assert.equal(readClaudeProfileStatus(ctxA).signedIn, false);
  assert.equal(readClaudeProfileStatus(ctxB).signedIn, true);
  assert.equal(manager.state({ ctx: ctxA, owner: 'u1' }).phase, 'cancelled');
  assert.equal(manager.state({ ctx: ctxB, owner: 'u2' }).phase, 'waiting');
  assert.equal(pendingA.phase, 'waiting');
  assert.equal(pendingB.phase, 'waiting');
  assert.equal(await code(() => buildClaudeProcessEnv({ credentialProfile: { credentialProfileId: A, credentialProfileGeneration: 1 } })), 'claude_profile_not_authenticated', 'logged-out profile never falls back to host');
  // Unverified platform blocks login start.
  unattest();
  assert.equal(await code(() => manager.start({ ctx: ctxA, owner: 'u1' })), 'claude_profile_capability_unverified');
  attest();

  // ---- env memo + subagent history: keyed by profile AND generation ----
  const built = [];
  const memo = createClaudeEnvMemo({ build: (o) => { built.push(o.credentialProfile ? `${o.credentialProfile.credentialProfileId}@${o.credentialProfile.credentialProfileGeneration}` : 'host'); return { CLAUDE_CONFIG_DIR: o.credentialProfile ? `/p/${o.credentialProfile.credentialProfileId}/${o.credentialProfile.credentialProfileGeneration}` : '/host' }; }, defer: (fn) => fn() });
  assert.equal((await memo.get(undefined)).CLAUDE_CONFIG_DIR, '/host');
  assert.equal((await memo.get(undefined, { credentialProfileId: A, credentialProfileGeneration: 1 })).CLAUDE_CONFIG_DIR, `/p/${A}/1`);
  assert.equal((await memo.get(undefined, { credentialProfileId: A, credentialProfileGeneration: 2 })).CLAUDE_CONFIG_DIR, `/p/${A}/2`);
  assert.equal((await memo.get(undefined, { credentialProfileId: B, credentialProfileGeneration: 1 })).CLAUDE_CONFIG_DIR, `/p/${B}/1`);
  assert.equal((await memo.get(undefined, { credentialProfileId: A, credentialProfileGeneration: 1 })).CLAUDE_CONFIG_DIR, `/p/${A}/1`);
  assert.deepEqual(built, ['host', `${A}@1`, `${A}@2`, `${B}@1`], 'one build per profile generation');
  assert.equal(claudeProfileKeyOf({ credentialProfileId: 'legacy:claude' }), '');

  const reads = [];
  const adapter = createCachedClaudeNativeSubagentAdapter({
    memo: createClaudeEnvMemo({ build: (o) => { if (o.credentialProfile) throw Object.assign(new Error('x'), { code: 'claude_profile_not_authenticated' }); return { CLAUDE_CONFIG_DIR: '/host' }; }, defer: (fn) => fn() }),
    read: async (_req, env) => { reads.push(env.CLAUDE_CONFIG_DIR); return []; },
  });
  const profiled = { id: 'c1', claudeSessionId: 'abcd-1234', workspaceFolder: '/w', credentialProfileId: A, credentialProfileGeneration: 1 };
  assert.deepEqual(await adapter.readHistory(profiled), [], 'profile that cannot build env reads nothing');
  assert.equal(await adapter.freshnessKey(profiled), '');
  assert.deepEqual(reads, [], 'host env was never used for a profiled parent');
  await adapter.readHistory({ ...profiled, credentialProfileId: '', credentialProfileGeneration: 1 });
  assert.deepEqual(reads, ['/host'], 'legacy parent keeps the host environment');

  // ---- HTTP route boundary: two profiles interleaved through the real handlers ----
  const handlers = new Map();
  const app = { get: (p, h) => handlers.set(`GET ${p}`, h), post: (p, h) => handlers.set(`POST ${p}`, h) };
  const routeClients = [];
  const routeManager = createClaudeProfileLoginManager({ createClient: (c) => { const cl = fakeClient(c); routeClients.push(cl); return cl; }, resolve, now: () => clock });
  registerClaudeRoutes(app, { profileLogins: routeManager });
  const call = async (method, route, { body = {}, query = {}, client = 'ui-1', extra = {} } = {}) => {
    let out = { status: 200, json: null };
    const res = { status(c) { out.status = c; return res; }, json(j) { out.json = j; return res; } };
    await handlers.get(`${method} ${route}`)({ body, query, get: (h) => (h.toLowerCase() === 'x-cretli-client-id' ? client : undefined), ...extra }, res);
    return out;
  };
  // Old endpoint shape binds legacy only; a managed id needs the current generation and the gate.
  assert.equal((await call('POST', '/api/claude/login/start', { body: { credentialProfileId: A } })).json.error, 'profile_generation_required');
  assert.equal((await call('POST', '/api/claude/login/start', { body: { credentialProfileId: A, credentialProfileGeneration: 9 } })).json.error, 'profile_identity_generation_stale');
  assert.equal((await call('POST', '/api/claude/login/logout', { body: { credentialProfileId: 'legacy:claude' } })).json.error, 'claude_profile_required');
  // Malformed, partial and conflicting selectors fail closed on every mutating route; none falls back to legacy.
  for (const route of ['login/start', 'login/complete', 'login/cancel', 'login/logout']) {
    for (const [name, extra] of Object.entries({
      nullId: { body: { credentialProfileId: null, credentialProfileGeneration: 1 } },
      emptyId: { body: { credentialProfileId: '', credentialProfileGeneration: 1 } },
      arrayId: { body: { credentialProfileId: [A], credentialProfileGeneration: 1 } },
      queryArrayId: { query: { credentialProfileId: [A, B], credentialProfileGeneration: '1' } },
      generationOnly: { body: { credentialProfileGeneration: 1 } },
      nullGeneration: { body: { credentialProfileId: A, credentialProfileGeneration: null } },
      arrayGeneration: { body: { credentialProfileId: A, credentialProfileGeneration: [1] } },
      zeroGeneration: { body: { credentialProfileId: A, credentialProfileGeneration: 0 } },
      textGeneration: { body: { credentialProfileId: A, credentialProfileGeneration: 'x' } },
      bodyIdPlusEquivalentQueryArray: { body: { credentialProfileId: A, credentialProfileGeneration: 1 }, query: { credentialProfileId: [A] } },
      bodyGenerationPlusEquivalentQueryArray: { body: { credentialProfileId: A, credentialProfileGeneration: 1 }, query: { credentialProfileGeneration: ['1'] } },
      queryIdPlusEquivalentBodyArray: { body: { credentialProfileId: [A] }, query: { credentialProfileId: A, credentialProfileGeneration: '1' } },
      bodyIdOnlyQueryGeneration: { body: { credentialProfileId: A }, query: { credentialProfileGeneration: '2' } },
      idConflict: { body: { credentialProfileId: A, credentialProfileGeneration: 1 }, query: { credentialProfileId: B } },
      generationConflict: { body: { credentialProfileId: A, credentialProfileGeneration: 1 }, query: { credentialProfileGeneration: '2' } },
    })) {
      const out = await call('POST', `/api/claude/${route}`, extra);
      assert.match(String(out.json.error), /^profile_selector_(invalid|incomplete|conflict)$/, `${route} ${name}: ${JSON.stringify(out.json)}`);
    }
  }
  { const gate = process.env.CRETLI_INTEGRATION_PROFILES_ENABLED; delete process.env.CRETLI_INTEGRATION_PROFILES_ENABLED;
    assert.equal((await call('POST', '/api/claude/login/start', { body: { credentialProfileId: A, credentialProfileGeneration: 1 } })).json.error, 'integration_profiles_disabled', 'gate off never downgrades a managed id to the host login');
    process.env.CRETLI_INTEGRATION_PROFILES_ENABLED = gate; }
  fs.rmSync(path.join(tempDir, 'claude-profiles'), { recursive: true, force: true });
  const rA = await call('POST', '/api/claude/login/start', { body: { credentialProfileId: A, credentialProfileGeneration: 1 }, client: 'ui-A' });
  const rB = await call('POST', '/api/claude/login/start', { body: { credentialProfileId: B, credentialProfileGeneration: 1 }, client: 'ui-B' });
  assert.equal(rA.json.ok && rB.json.ok, true);
  assert.equal((await call('POST', '/api/claude/login/complete', { body: { credentialProfileId: A, credentialProfileGeneration: 1, attemptId: rA.json.login.attemptId, code: 'rA' }, client: 'ui-B' })).json.error, 'login_attempt_owner_mismatch');
  assert.equal((await call('POST', '/api/claude/login/complete', { body: { credentialProfileId: B, credentialProfileGeneration: 1, attemptId: rA.json.login.attemptId, code: 'rA' }, client: 'ui-A' })).json.error, 'login_attempt_profile_mismatch');
  assert.equal((await call('POST', '/api/claude/login/complete', { body: { credentialProfileId: A, credentialProfileGeneration: 1, attemptId: rA.json.login.attemptId, code: 'rA' }, client: 'ui-A' })).json.ok, true);
  assert.equal((await call('GET', '/api/claude/status', { query: { credentialProfileId: A } })).json.claudeSubscriptionSignedIn, true);
  assert.equal((await call('GET', '/api/claude/status', { query: { credentialProfileId: B } })).json.claudeSubscriptionSignedIn, false);
  assert.equal((await call('POST', '/api/claude/login/cancel', { body: { credentialProfileId: B, credentialProfileGeneration: 1 }, client: 'ui-B' })).json.login.phase, 'cancelled');
  const rBb = await call('POST', '/api/claude/login/start', { body: { credentialProfileId: B, credentialProfileGeneration: 1 }, client: 'ui-B' });
  await call('POST', '/api/claude/login/complete', { body: { credentialProfileId: B, credentialProfileGeneration: 1, attemptId: rBb.json.login.attemptId, code: 'rB' }, client: 'ui-B' });
  assert.equal((await call('POST', '/api/claude/login/logout', { body: { credentialProfileId: A, credentialProfileGeneration: 1 } })).json.removed, true);
  assert.equal((await call('GET', '/api/claude/status', { query: { credentialProfileId: B } })).json.claudeSubscriptionSignedIn, true);
  assert.equal((await call('GET', '/api/claude/status', { query: { credentialProfileId: A } })).json.claudeSubscriptionSignedIn, false);
  // A retired generation cannot receive another account, even while its old process retains the directory.
  const identityBefore = fs.readFileSync(path.join(ctxA.configDir, '.cretli-identity.json'), 'utf8');
  for (const identity of ['other-account', '']) {
    const relogin = await call('POST', '/api/claude/login/start', { body: { credentialProfileId: A, credentialProfileGeneration: 1 } });
    assert.equal(relogin.status, 409);
    assert.equal(relogin.json.error, 'profile_generation_logged_out');
  }
  assert.equal(fs.readFileSync(path.join(ctxA.configDir, '.cretli-identity.json'), 'utf8'), identityBefore);
  assert.equal(fs.existsSync(path.join(ctxA.configDir, '.credentials.json')), false);
  for (const selector of [{ query: { credentialProfileId: B } }, { body: { credentialProfileId: B } }]) {
    const result = await call('GET', '/api/claude/plan-limits', selector);
    assert.equal(result.status, 200);
    assert.equal(result.json.available, false);
  }
  assert.equal((await call('GET', '/api/claude/plan-limits', { query: { credentialProfileId: 'profile:nope' } })).status, 404);
  assert.equal((await call('GET', '/api/claude/plan-limits', { query: { credentialProfileId: B, credentialProfileGeneration: 99 } })).status, 409);
  const { addChatAsync } = await import('../lib/persist/chats-persist.js');
  const pinnedChat = await addChatAsync('limits-profile-session', 'Limits', null, tempDir, 'haiku', { agentTransport: 'claude', credentialProfileId: B, credentialProfileGeneration: 1 });
  assert.equal((await call('GET', '/api/claude/plan-limits', { query: { chatId: pinnedChat.id } })).json.reason, 'profile-no-live-session');
  assert.equal((await call('GET', '/api/claude/plan-limits', { query: { chatId: pinnedChat.id, credentialProfileId: A } })).json.error, 'profile_resume_mismatch');
  assert.equal((await call('GET', '/api/claude/plan-limits', { body: { chatId: pinnedChat.id, credentialProfileId: B, credentialProfileGeneration: 2 } })).json.error, 'profile_identity_generation_stale');
  const { createChatTitleService } = await import('../lib/chat-title-service.js');
  const { setClaudeSdkForTests, resetClaudeSdkForTests } = await import('../lib/claude/claude-sdk.ts');
  let hostRequests = 0;
  setClaudeSdkForTests({ query() { hostRequests++; throw new Error('host request forbidden'); } });
  const titleService = createChatTitleService({
    loadChat: async () => ({ id: 'profile-title', credentialProfileId: A, credentialProfileGeneration: 1 }),
    loadEvents: () => [{ rec: { kind: 'localUser', text: 'private conversation' } }],
    getSettings: () => ({ mode: 'first', model: 'haiku' }), log: () => {},
  });
  const titleResult = await titleService.requestTitle('profile-title', { force: true });
  assert.equal(titleResult.status, 'error');
  assert.equal(hostRequests, 0, 'real title service never sends a profile conversation through host SDK');
  resetClaudeSdkForTests();
  const { generateTitleViaProvider } = await import('../lib/chat-title-providers.js');
  const { generateTitleViaClaudePlan } = await import('../lib/chat-title-plan-runners.js');
  for (const generate of [generateTitleViaProvider, generateTitleViaClaudePlan]) {
    assert.equal(await code(() => generate({ prompt: 'private conversation', model: 'haiku', credentialProfile: { credentialProfileId: A, credentialProfileGeneration: 1 } })), 'claude_profile_title_unavailable');
  }
  // F1/T1: a global provider never supplies an implicit cross-harness account.
  const CODEX = 'profile:cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  writeRegistry([profileRow(A), profileRow(B), profileRow(CODEX, 1, { harness: 'codex', authMethod: 'legacy' })]);
  const { getTitleProviderAdapter } = await import('../lib/chat-title-providers.js');
  const { loadSettings, saveSettings } = await import('../lib/persist/settings.js');
  const claudeAdapter = getTitleProviderAdapter('claude');
  const codexAdapter = getTitleProviderAdapter('codex');
  const originalCheck = claudeAdapter.check;
  const originalGenerate = claudeAdapter.generate;
  const originalCodexCheck = codexAdapter.check;
  const originalCodexGenerate = codexAdapter.generate;
  const settingsBefore = loadSettings();
  const authModeBefore = process.env.CRETLI_CLAUDE_AUTH_MODE;
  const codexSource = { id: 'c', credentialProfileId: CODEX, credentialProfileGeneration: 1, agentTransport: 'codex' };
  const generate = (source) => generateTitleViaProvider({ prompt: 'private conversation', model: 'haiku', credentialProfile: source });
  try {
    process.env.CRETLI_CLAUDE_AUTH_MODE = 'subscription';
    saveSettings({ ...settingsBefore, autoTitle: { mode: 'first', provider: 'claude', model: 'haiku' } });
    claudeAdapter.check = () => '';
    hostRequests = 0;
    setClaudeSdkForTests({ query() { hostRequests++; throw new Error('host request forbidden'); } });
    assert.equal(await code(() => generate(codexSource)), 'profile_cross_harness_unmapped');
    assert.equal(hostRequests, 0, 'Codex pin without a frozen Claude map never calls host SDK');

    let providerCalls = 0;
    claudeAdapter.generate = async (input) => {
      providerCalls++;
      assert.ok(input.prompt.includes('private conversation'));
      assert.equal(input.credentialProfile.credentialProfileId, 'legacy:claude');
      assert.equal(input.credentialProfile.credentialProfile.harness, 'claude');
      return 'mapped Claude title';
    };
    const mapped = { ...codexSource, credentialProfileMap: { claude: 'legacy:claude' } };
    assert.equal(await generate(mapped), 'mapped Claude title');
    assert.equal(providerCalls, 1, 'explicit frozen legacy map selects exactly one controlled provider');
    const mappedTitleService = createChatTitleService({
      loadChat: async () => mapped,
      loadEvents: () => [{ rec: { kind: 'localUser', text: 'private conversation' } }],
      getSettings: () => ({ mode: 'first', model: 'haiku' }),
      applyTitle: async (_id, title) => ({ applied: true, chat: { title } }), log: () => {},
    });
    const serviceTitle = await mappedTitleService.requestTitle('c', { force: true });
    assert.equal(serviceTitle.status, 'applied');
    assert.equal(serviceTitle.title, 'mapped Claude title');
    assert.equal(providerCalls, 2, 'service forwards the frozen map to the selected provider');
    assert.equal(await code(() => generate({ ...codexSource, credentialProfileMap: { claude: A } })), 'title_provider_profile_unsupported');
    assert.equal(providerCalls, 2, 'unsupported target is refused before adapter.generate');
    assert.equal(await code(() => generate({ ...codexSource, credentialProfileGeneration: 99, credentialProfileMap: mapped.credentialProfileMap })), 'profile_identity_generation_stale');
    assert.equal(providerCalls, 2);

    // Exercise the real Claude adapter and downstream runner with a controlled SDK.
    claudeAdapter.generate = originalGenerate;
    setClaudeSdkForTests({ query() {
      hostRequests++;
      return (async function* () { yield { type: 'result', result: 'SDK mapped title' }; })();
    } });
    assert.equal(await generate(mapped), 'SDK mapped title');
    assert.equal(hostRequests, 1, 'explicit legacy map reaches the real selected adapter once');
    assert.equal(await code(() => generate({ credentialProfileId: A, agentTransport: 'claude' })), 'claude_profile_title_unavailable');
    assert.equal(hostRequests, 1, 'nonlegacy Claude still sends no request');
    assert.equal(await code(() => generate({ ...codexSource, credentialProfileId: 'profile:missing' })), 'claude_profile_title_unavailable');
    assert.equal(await code(() => generate({ ...codexSource, credentialProfileId: A })), 'claude_profile_title_unavailable');
    assert.equal(await code(() => generate({ ...codexSource, agentTransport: 'claude' })), 'claude_profile_title_unavailable');
    assert.equal(hostRequests, 1, 'unknown and mismatched sources never request host auth');
    assert.equal(await generate({ credentialProfileId: 'legacy:claude', agentTransport: 'claude' }), 'SDK mapped title');
    assert.equal(hostRequests, 2, 'legacy provider behavior remains functional');
    assert.equal(await code(() => generateTitleViaClaudePlan({ prompt: 'p', model: 'haiku', credentialProfile: codexSource })), 'profile_cross_harness_unmapped');
    assert.equal(hostRequests, 2, 'direct runner also requires a cross-harness map');

    // A signed-in Claude profile titles its own chat on its own store, never on the host login.
    let titleConfigDir = '';
    setClaudeSdkForTests({ query({ options }) {
      titleConfigDir = String(options.env.CLAUDE_CONFIG_DIR || '');
      return (async function* () { yield { type: 'result', result: 'own profile title' }; })();
    } });
    assert.equal(await generate({ credentialProfileId: B, credentialProfileGeneration: 1, agentTransport: 'claude' }), 'own profile title');
    const { claudeProfileDirName } = await import('../lib/claude/claude-profile.ts');
    assert.ok(titleConfigDir.includes(claudeProfileDirName(B)), 'title SDK call uses the chat profile directory');

    saveSettings({ ...settingsBefore, autoTitle: { mode: 'first', provider: 'codex' } });
    let codexCalls = 0;
    codexAdapter.check = () => '';
    codexAdapter.generate = async () => { codexCalls++; return 'must not run'; };
    assert.equal(await code(() => generate(codexSource)), 'title_provider_profile_unsupported');
    assert.equal(codexCalls, 0, 'unsupported same-harness Codex store never falls back to its host');
  } finally {
    claudeAdapter.check = originalCheck;
    claudeAdapter.generate = originalGenerate;
    codexAdapter.check = originalCodexCheck;
    codexAdapter.generate = originalCodexGenerate;
    saveSettings(settingsBefore);
    if (authModeBefore === undefined) delete process.env.CRETLI_CLAUDE_AUTH_MODE; else process.env.CRETLI_CLAUDE_AUTH_MODE = authModeBefore;
    resetClaudeSdkForTests();
  }
  writeRegistry([profileRow(A), profileRow(B)]);
  assert.equal((await call('POST', '/api/claude/login/logout', { body: {} })).status, 400, 'legacy has no logout route');
  assert.equal((await call('POST', '/api/claude/login/start', { body: { credentialProfileId: A, credentialProfileGeneration: 1 }, extra: { mcpIntegration: {} } })).status, 403);
  assert.equal((await call('GET', '/api/claude/models', { query: { credentialProfileId: A } })).json.modelsSource, 'fallback');
  assert.equal((await call('GET', '/api/claude/status', { query: { credentialProfileId: 'profile:nope' } })).status, 404);
  // Server environment was never mutated by any profile operation.
  for (const [key, value] of Object.entries(HOST_POISON)) assert.equal(process.env[key], value, `${key} unchanged`);
  console.log('claude-profiles.test.js OK');
} finally {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  fs.rmSync(tempDir, { recursive: true, force: true });
}

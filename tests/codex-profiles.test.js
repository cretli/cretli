/** Offline two-account isolation. The parent never mutates process.env. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

if (!process.argv.includes('--worker')) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-codex-profiles-'));
  try {
    const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--worker'], {
      env: { ...process.env, CRETLI_TEST: '1', CRETLI_DATA_DIR: temp, CRETLI_INTEGRATION_PROFILES_ENABLED: '1',
        CRETLI_CODEX_PROFILE_VERIFIED_CLIENTS: `codex-cli-chatgpt:${process.platform}:0.160.0,codex-cli-api-key:${process.platform}:0.160.0`,
        CODEX_BIN: fileURLToPath(new URL('./helpers/codex-profile-client.mjs', import.meta.url)),
        OPENAI_API_KEY: 'mock-host-poison', CODEX_API_KEY: 'mock-host-poison', CODEX_HOME: '/mock/host-home' },
      encoding: 'utf8', timeout: 60000,
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    console.log(result.stdout.trim());
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
} else {
  const before = { ...process.env };
  const mod = await import('../lib/codex/codex-profile.ts');
  const { buildCodexClientOptions } = await import('../lib/codex/codex-thread-options.ts');
  const { createCodexProfileLoginManager } = await import('../lib/codex/codex-profile-login.ts');
  const { saveProfileRegistry, loadProfileRegistry } = await import('../lib/integration-profiles/registry.js');
  const rows = ['account-a', 'account-b', 'account-api'].map(id => ({ id, harness: 'codex', label: id, isolation: 'profile', status: 'active', authMethod: id === 'account-api' ? mod.CODEX_API_PROFILE_METHOD : mod.CODEX_CHATGPT_PROFILE_METHOD, identityGeneration: 1 }));
  saveProfileRegistry({ profiles: rows, defaults: { codex: 'account-a' } });
  const ref = id => ({ credentialProfileId: id, credentialProfileGeneration: 1 });
  const resolve = id => mod.resolveCodexProfileContext(ref(id));
  const a = resolve('account-a'), b = resolve('account-b'), api = resolve('account-api');
  assert.notEqual(a.homeDir, b.homeDir);
  assert.notEqual(a.key, b.key);
  assert.throws(() => mod.resolveCodexProfileContext(ref(a.profileId), { env: {} }), /integration_profiles_disabled/);
  assert.equal(mod.resolveCodexProfileContext({ credentialProfileId: 'legacy:codex' }, { env: {} }).legacy, true);
  mod.assertCodexSessionProfile({ codexThreadId: 'existing-legacy-thread' }, mod.LEGACY_CODEX_PROFILE);
  assert.equal(mod.getCodexProfileCapabilities(a, { env: {} }).run, false);
  assert.throws(() => mod.buildCodexProfileEnv(before, a, { env: { CRETLI_INTEGRATION_PROFILES_ENABLED: '1' } }), /capability_unverified/);
  const pending = [];
  const manager = createCodexProfileLoginManager({ resolve: ctx => resolve(ctx.profileId), createDriver: () => ({
    start(input) { return new Promise((resolve, reject) => pending.push({ ...input, resolve, reject })); }, cancel() {},
  }) });
  const finish = (index, content) => { fs.writeFileSync(path.join(pending[index].homeDir, 'auth.json'), JSON.stringify(content)); pending[index].resolve(); };
  const tick = () => new Promise(setImmediate);
  const la = manager.start(a, 'owner'); const lb = manager.start(b, 'owner');
  assert.throws(() => manager.cancel(b, 'owner', la.attemptId), /profile_mismatch/);
  assert.throws(() => manager.status(a, 'foreign', la.attemptId), /owner_mismatch/);
  manager.cancel(a, 'owner', la.attemptId);
  finish(0, { tokens: { access_token: 'mock-a-cancelled' } });
  finish(1, { tokens: { access_token: 'mock-b' } }); await tick();
  assert.equal(mod.readCodexProfileAuth(a), null);
  assert.equal(manager.status(b, 'owner', lb.attemptId).phase, 'completed');
  const la2 = manager.start(a, 'owner'); finish(2, { tokens: { access_token: 'mock-a' } }); await tick();
  assert.equal(manager.status(a, 'owner', la2.attemptId).phase, 'completed');
  assert.throws(() => manager.start(a, 'owner'), /new_generation_required/);
  manager.start(api, 'owner', 'mock-api'); finish(3, { OPENAI_API_KEY: 'mock-api' }); await tick();
  let clock = 0;
  const delayed = [];
  const registryForAttempts = { profiles: [{ ...rows[0], id: 'login-stale' }] };
  const staleDeps = { registry: registryForAttempts };
  const staleCtx = mod.resolveCodexProfileContext(ref('login-stale'), staleDeps);
  const staleManager = createCodexProfileLoginManager({ deps: staleDeps, now: () => clock, ttlMs: 100,
    resolve: ctx => mod.resolveCodexProfileContext(ref(ctx.profileId), staleDeps),
    createDriver: () => ({ start(input) { return new Promise(resolve => delayed.push({ ...input, resolve })); }, cancel() {} }),
  });
  const expired = staleManager.start(staleCtx, 'owner');
  clock = 101;
  fs.writeFileSync(path.join(delayed[0].homeDir, 'auth.json'), JSON.stringify({ tokens: { access_token: 'mock-expired' } })); delayed[0].resolve(); await tick();
  assert.equal(staleManager.status(staleCtx, 'owner', expired.attemptId).phase, 'error');
  assert.equal(mod.readCodexProfileAuth(staleCtx), null, 'expired callback never publishes credentials');
  clock = 0;
  const staleAttempt = staleManager.start(staleCtx, 'owner');
  registryForAttempts.profiles[0].identityGeneration = 2;
  fs.writeFileSync(path.join(delayed[1].homeDir, 'auth.json'), JSON.stringify({ tokens: { access_token: 'mock-stale' } })); delayed[1].resolve(); await tick();
  assert.equal(staleManager.status(staleCtx, 'owner', staleAttempt.attemptId).phase, 'error');
  assert.equal(mod.readCodexProfileAuth(staleCtx), null, 'generation change during official login never publishes');
  registryForAttempts.profiles[0].identityGeneration = 1;
  const superseded = staleManager.start(staleCtx, 'owner');
  const latest = staleManager.start(staleCtx, 'owner');
  fs.writeFileSync(path.join(delayed[2].homeDir, 'auth.json'), JSON.stringify({ tokens: { access_token: 'mock-old' } })); delayed[2].resolve();
  fs.writeFileSync(path.join(delayed[3].homeDir, 'auth.json'), JSON.stringify({ tokens: { access_token: 'mock-new' } })); delayed[3].resolve(); await tick();
  assert.equal(staleManager.status(staleCtx, 'owner', superseded.attemptId).phase, 'cancelled');
  assert.equal(staleManager.status(staleCtx, 'owner', latest.attemptId).phase, 'completed');
  assert.equal(mod.readCodexProfileAuth(staleCtx).tokens.access_token, 'mock-new');
  assert.throws(() => mod.buildCodexProfileEnv(before, { ...a, homeDir: os.tmpdir() }), /generation_stale/, 'forged store path is rejected');
  if (process.platform !== 'win32') {
    const config = path.join(staleCtx.homeDir, 'config.toml');
    fs.rmSync(config);
    fs.symlinkSync(path.join(os.tmpdir(), 'cretli-nonexistent-profile-target'), config);
    assert.throws(() => mod.buildCodexProfileEnv(before, staleCtx, staleDeps), /dir_escape/, 'dangling config symlink never receives a write');
    fs.rmSync(config);
    const auth = path.join(staleCtx.homeDir, 'auth.json'); fs.rmSync(auth);
    fs.symlinkSync(path.join(os.tmpdir(), 'cretli-nonexistent-profile-auth'), auth);
    assert.throws(() => mod.buildCodexProfileEnv(before, staleCtx, staleDeps), /dir_escape/, 'dangling auth symlink never reaches the client');
    fs.rmSync(auth);
  }

  const ea = mod.buildCodexProfileEnv(before, a), eb = mod.buildCodexProfileEnv(before, b);
  assert.equal(ea.CODEX_API_KEY, undefined); assert.equal(ea.OPENAI_API_KEY, undefined);
  const mixed = mod.buildCodexProfileEnv({ opEnAi_API_KeY: 'mock-poison', cOdEx_HoMe: '/mock/foreign' }, a);
  assert.equal(mixed.opEnAi_API_KeY, undefined); assert.equal(mixed.cOdEx_HoMe, undefined);
  assert.notEqual(ea.CODEX_HOME, eb.CODEX_HOME);
  assert.equal(mod.buildCodexProfileEnv(before, api).CODEX_API_KEY, 'mock-api');
  assert.equal(buildCodexClientOptions({ cwd: os.tmpdir(), credentialProfile: ref(api.profileId) }).apiKey, 'mock-api');
  assert.throws(() => mod.assertCodexSessionProfile({ ...ref(a.profileId), codexThreadId: 'native' }, b), /resume_mismatch/);
  assert.throws(() => mod.resolveCodexProfileContext({ ...ref(a.profileId), credentialProfileGeneration: 2 }), /generation_stale/);
  assert.deepEqual(resolve(a.profileId), a, 'restart resolution preserves the store');
  const release = await mod.acquireCodexProfileLock(a);
  let ran = false;
  const waiting = mod.withCodexProfileRun(a, async () => { ran = true; });
  await mod.withCodexProfileRun(b, async () => {});
  await tick(); assert.equal(ran, false); release(); await waiting; assert.equal(ran, true);
  const held = await mod.acquireCodexProfileLock(a);
  const abortWaiter = new AbortController();
  const aborted = mod.acquireCodexProfileLock(a, abortWaiter.signal);
  abortWaiter.abort(); await assert.rejects(aborted, /run_aborted/); held();
  await mod.withCodexProfileRun(a, async () => {});
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const { runCodexCatalogProbe } = await import('../lib/codex/codex-models-refresh.ts');
  const probeChild = new EventEmitter(); probeChild.stdin = new PassThrough(); probeChild.exitCode = null;
  let killed = false; let probeFinished = false;
  probeChild.kill = () => { killed = true; return true; };
  const probe = runCodexCatalogProbe({ env: ea, homeDir: a.homeDir, timeoutMs: 1, spawnFn: () => probeChild }).then(value => { probeFinished = true; return value; });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(killed, true); assert.equal(probeFinished, false, 'timeout retains ownership until close');
  probeChild.emit('close', null); assert.equal((await probe).exitCode, 1);



  // Real room runner, actual process ownership and thread persistence, offline RPC client.
  const chats = await import('../lib/persist/chats-persist.js');
  const { ensureCodexRoom, disposeCodexRoom } = await import('../lib/codex/codex-agent-ws.ts');
  const chatA = await chats.addChatAsync('codex-session-a', 'Account A', '', os.tmpdir(), 'gpt-5.6-sol', { agentTransport: 'codex', ...ref(a.profileId), credentialProfileSnapshot: { id: a.profileId, harness: 'codex', identityGeneration: 1 } });
  const chatB = await chats.addChatAsync('codex-session-b', 'Account B', '', os.tmpdir(), 'gpt-5.6-sol', { agentTransport: 'codex', ...ref(b.profileId) });
  const ar = await ensureCodexRoom(chatA.cursorSessionId); const br = await ensureCodexRoom(chatB.cursorSessionId);
  assert.ok(ar.room, JSON.stringify(ar)); assert.ok(br.room, JSON.stringify(br));
  await Promise.all([ar.room.startPrompt('offline a'), br.room.startPrompt('offline b')]);
  const savedA = await chats.getChatByIdAsync(chatA.id), savedB = await chats.getChatByIdAsync(chatB.id);
  assert.ok(savedA.codexThreadId); assert.ok(savedB.codexThreadId); assert.notEqual(savedA.codexThreadId, savedB.codexThreadId);
  await ar.room.startPrompt('offline resume a');
  // Every run is counted on the account of the chat: a direct prompt and the queued ones after it.
  const boundBefore = ar.room._runProfiles.size;
  const direct = ar.room.startPrompt('offline direct');
  for (let tries = 0; tries < 1000 && !ar.room.currentRun; tries++) await new Promise(resolve => setTimeout(resolve, 2));
  await ar.room.startPrompt('offline queued 1');
  await ar.room.startPrompt('offline queued 2');
  assert.equal(ar.room.pendingPrompts.length, 2);
  await direct;
  for (let tries = 0; tries < 2000 && (ar.room.busy || ar.room._runProfiles.size < boundBefore + 3); tries++) await new Promise(resolve => setTimeout(resolve, 2));
  assert.deepEqual([...ar.room._runProfiles.values()].slice(boundBefore).map(row => row?.id), [a.profileId, a.profileId, a.profileId]);
  const { refreshPlanAccount, accountReadings } = await import('../lib/usage/plan-accounts.js');
  const dataDir = process.env.CRETLI_DATA_DIR;
  const result = await refreshPlanAccount(dataDir, rows[0]);
  assert.equal(result.status, 'ok');
  assert.equal(accountReadings(dataDir, rows[0]).planLimits[0].utilization, 37);
  assert.equal(accountReadings(dataDir, rows[1]).planLimits.length, 0);
  assert.equal((await refreshPlanAccount(dataDir, rows[2])).status, 'api-key');
  const rpcA = fs.readFileSync(path.join(a.homeDir, 'mock-rpc.jsonl'), 'utf8');
  assert.ok(rpcA.includes('thread/resume')); assert.ok(!rpcA.includes(savedB.codexThreadId)); assert.ok(!rpcA.includes('mock-host-poison'));
  const slowA = ar.room.startPrompt('slow a');
  const slowB = br.room.startPrompt('slow b');
  for (let tries = 0; tries < 200 && (!ar.room._appServer?.turnId || !br.room._appServer?.turnId); tries++) await new Promise(resolve => setTimeout(resolve, 2));
  assert.ok(ar.room._appServer?.turnId, 'runner reached a cancellable turn');
  ar.room.cancelled = true;
  await ar.room._appServer.interrupt();
  await Promise.all([slowA, slowB]);
  assert.equal(br.room.cancelled, false, 'cancel A never cancels B');
  disposeCodexRoom(chatA.cursorSessionId); disposeCodexRoom(chatB.cursorSessionId);
  const restarted = await ensureCodexRoom(chatA.cursorSessionId);
  await restarted.room.startPrompt('restart resume');
  assert.equal((await chats.getChatByIdAsync(chatA.id)).codexThreadId, savedA.codexThreadId);
  disposeCodexRoom(chatA.cursorSessionId);
  const { readCodexSubagentHistory } = await import('../lib/codex/codex-native-subagents.ts');
  await Promise.all([readCodexSubagentHistory(savedA), readCodexSubagentHistory(savedB)]);
  const { listCodexModels } = await import('../lib/codex/codex-models.ts');
  const [modelsA, modelsB] = await Promise.all([listCodexModels({ credentialProfile: ref(a.profileId), refresh: true }), listCodexModels({ credentialProfile: ref(b.profileId), refresh: true })]);
  assert.equal(modelsA.modelsSource, 'live'); assert.equal(modelsB.modelsSource, 'live');
  assert.notDeepEqual(modelsA.models.map(row => row.id), modelsB.models.map(row => row.id), 'refresh caches stay inside their home');
  const { generateTitleViaCodexPlan } = await import('../lib/chat-title-plan-runners.js');
  const titleA = await generateTitleViaCodexPlan({ prompt: 'title', model: 'gpt-5.6-sol', credentialProfile: savedA });
  const titleB = await generateTitleViaCodexPlan({ prompt: 'title', model: 'gpt-5.6-sol', credentialProfile: savedB });
  assert.notEqual(titleA, titleB, 'titles use their profile env');
  const bounded = promise => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('profile lock was not released')), 1500))]);
  await assert.rejects(generateTitleViaCodexPlan({ prompt: 'title', model: 'gpt-5.6-sol', credentialProfile: savedA,
    runnerDeps: { makeScratchDir() { throw new Error('injected scratch setup failure'); } } }), /injected scratch setup failure/);
  assert.equal(await bounded(generateTitleViaCodexPlan({ prompt: 'title', model: 'gpt-5.6-sol', credentialProfile: savedA })), titleA,
    'same-profile operation completes after scratch setup failure');
  await assert.rejects(generateTitleViaCodexPlan({ prompt: 'title', model: 'gpt-5.6-sol', credentialProfile: savedA,
    runnerDeps: { resolveCodexCli() { throw new Error('injected CLI resolution failure'); } } }), /injected CLI resolution failure/);
  assert.equal(await bounded(generateTitleViaCodexPlan({ prompt: 'title', model: 'gpt-5.6-sol', credentialProfile: savedA })), titleA,
    'same-profile operation completes after CLI resolution failure');
  let failCleanup = true;
  await assert.rejects(generateTitleViaCodexPlan({ prompt: 'title', model: 'gpt-5.6-sol', credentialProfile: savedA,
    runnerDeps: { rmSync(dir, options) { fs.rmSync(dir, options); if (failCleanup) { failCleanup = false; throw new Error('injected cleanup failure'); } } } }), /injected cleanup failure/);
  assert.equal(await bounded(generateTitleViaCodexPlan({ prompt: 'title', model: 'gpt-5.6-sol', credentialProfile: savedA })), titleA,
    'same-profile operation completes after cleanup failure');


  // Profile routes must consume both query and body references and reject stale generations.
  const { registerCodexRoutes } = await import('../lib/routes/codex-routes.js');
  const handlers = new Map(); registerCodexRoutes({ get(url, fn) { handlers.set(`GET ${url}`, fn); }, post(url, fn) { handlers.set(`POST ${url}`, fn); } });
  async function route(method, url, input) { let body; let status = 200; const res = { status(value) { status = value; return this; }, json(value) { body = value; return this; } }; await handlers.get(`${method} ${url}`)({ query: {}, body: {}, ...input }, res); return { status, body }; }
  assert.equal((await route('GET', '/api/codex/status', { query: ref(b.profileId) })).body.ready, true);
  assert.equal((await route('GET', '/api/codex/models', { query: ref(b.profileId) })).body.models[0].id, modelsB.models[0].id);
  assert.equal((await route('POST', '/api/codex/logout', { query: ref(b.profileId), body: ref(a.profileId) })).body.error, 'profile_pin_conflict');

  const profileRoutes = [
    ['GET', '/api/codex/plan-limits'], ['GET', '/api/codex/status'], ['GET', '/api/codex/models'],
    ['POST', '/api/codex/login/start'], ['GET', '/api/codex/login/status'],
    ['POST', '/api/codex/login/cancel'], ['POST', '/api/codex/logout'],
  ];
  for (const [method, url] of profileRoutes) {
    for (const selector of [{ body: { credentialProfileGeneration: 1 } }, { query: { credentialProfileGeneration: 1 } }]) {
      const result = await route(method, url, selector);
      assert.equal(result.status, 409, `${method} ${url} rejects generation-only selector`);
      assert.equal(result.body.error, 'profile_id_required');
    }
  }
  for (const invalidId of ['', null]) {
    for (const [method, url] of profileRoutes) {
      const result = await route(method, url, { query: { credentialProfileId: invalidId } });
      assert.equal(result.status, 409, `${method} ${url} rejects explicit empty profile id`);
      assert.equal(result.body.error, 'profile_id_required');
    }
  }
  for (const invalidGeneration of ['', null]) {
    const result = await route('POST', '/api/codex/logout', { body: { credentialProfileId: 'legacy:codex', credentialProfileGeneration: invalidGeneration } });
    assert.equal(result.status, 409);
    assert.equal(result.body.error, 'profile_generation_required');
  }
  assert.equal((await route('GET', '/api/codex/login/status', {})).status, 200,
    'a request without selectors retains the legacy route');
  assert.equal((await route('GET', '/api/codex/status', { query: { credentialProfileId: 'legacy:codex' } })).status, 200,
    'an explicit legacy profile reference without a generation retains legacy routing');
  const forbiddenPartial = await route('POST', '/api/codex/logout', { body: { credentialProfileGeneration: 1 }, mcpIntegration: {} });
  assert.equal(forbiddenPartial.status, 403, 'partial selector preserves route authorization');

  assert.equal((await route('GET', '/api/codex/status', { query: { ...ref(b.profileId), credentialProfileGeneration: 99 } })).body.error, 'profile_identity_generation_stale');
  assert.equal((await route('POST', '/api/codex/logout', { body: ref(a.profileId) })).body.ok, true);
  assert.equal(mod.hasCodexProfileCredentials(b), true); assert.throws(() => mod.buildCodexProfileEnv(before, a), /generation_logged_out/);
  fs.writeFileSync(path.join(a.homeDir, 'auth.json'), JSON.stringify({ tokens: { access_token: 'late-refresh' } }));
  assert.throws(() => manager.start(a, 'owner'), /generation_logged_out/);
  fs.rmSync(path.join(api.homeDir, 'auth.json'));
  assert.throws(() => manager.start(api, 'owner', 'replacement-key'), /new_generation_required/);
  assert.throws(() => mod.buildCodexProfileEnv(before, api), /not_authenticated/);
  const staleRoom = await ensureCodexRoom(chatB.cursorSessionId);
  const releaseStale = await mod.acquireCodexProfileLock(b);
  const queuedRun = staleRoom.room.startPrompt('must not spawn after generation changes');
  for (let tries = 0; tries < 100 && !staleRoom.room._abort; tries++) await tick();
  assert.ok(staleRoom.room._abort, 'real runner is waiting for its profile lifetime lock');
  const beforeStaleRpc = fs.readFileSync(path.join(b.homeDir, 'mock-rpc.jsonl'), 'utf8');
  const registry = loadProfileRegistry(); registry.profiles.find(row => row.id === b.profileId).identityGeneration = 2; saveProfileRegistry(registry);
  releaseStale(); await queuedRun;
  assert.equal(fs.readFileSync(path.join(b.homeDir, 'mock-rpc.jsonl'), 'utf8'), beforeStaleRpc, 'stale queued runner never starts a client');
  assert.equal((await ensureCodexRoom(chatB.cursorSessionId)).code, 'profile_identity_generation_stale');
  disposeCodexRoom(chatB.cursorSessionId);
  assert.throws(() => mod.assertCodexProfileLive(b), /generation_stale/);
  assert.deepEqual(Object.keys({ ...before, ...process.env }).filter(key => before[key] !== process.env[key]), [], 'all execution paths preserve process.env');
  console.log('Codex profile isolation: login/cancel/run/resume/routes/logout/stale/auth-failure PASS (offline mocks only)');
}

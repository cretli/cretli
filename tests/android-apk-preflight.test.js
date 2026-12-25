import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { preflightApk, assertApkUnchanged, stageApk, apkGuidance } from '../lib/android/apk-preflight.js';
import { createGuiBindingRegistry, checkGuiPackageAccess } from '../lib/android/gui-binding.js';
import { createAndroidMcpTools } from '../lib/mcp/builtin/android-tools.js';
import { createAndroidTestMcpTools } from '../lib/mcp/builtin/android-test-tools.js';
import { createAndroidPreviewService } from '../lib/android/preview.js';
import { createAndroidTestRunner } from '../lib/android/test-runner.js';
import { createAndroidTestHistory } from '../lib/android/test-history.js';
import { createAndroidAccessPolicy } from '../lib/android/access-policy.js';
import { createRunnerFixture, BASE_CONFIG, PKG } from './helpers/android-test-fixture.js';

const ON = { CRETLI_GUI_USE_ENABLED: '1' };
const OFF = {};
const CHAT = 'apk-chat';
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const tick = () => new Promise((resolve) => setTimeout(resolve, 2));
const facts = (extra = {}) => async () => ({ package: PKG, versionName: '1.2.0', versionCode: '12', minSdk: 24, launchActivity: '.MainActivity', nativeAbis: [], ...extra });

function tmp(t, prefix = 'apk-preflight-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('preflight follows links and refuses anything that leaves the project', async (t) => {
  const root = tmp(t), outside = tmp(t);
  fs.writeFileSync(path.join(root, 'app.apk'), 'apk');
  fs.writeFileSync(path.join(outside, 'app.apk'), 'apk');
  fs.symlinkSync(path.join(root, 'app.apk'), path.join(root, 'inside.apk'));
  fs.symlinkSync(path.join(outside, 'app.apk'), path.join(root, 'escape.apk'));
  fs.symlinkSync(outside, path.join(root, 'dir'));
  const inside = await preflightApk({ root, apk: 'inside.apk', apkInfo: facts() });
  assert.equal(inside.file, path.join(root, 'app.apk'));
  assert.equal(inside.sha256, sha(inside.file));
  for (const apk of ['escape.apk', 'dir/app.apk', path.join(outside, 'app.apk'), '../x.apk']) {
    await assert.rejects(() => preflightApk({ root, apk, apkInfo: facts() }), { code: 'apk-outside-workspace' }, apk);
  }
});

test('preflight checks package, profile and the expected checksum (matching version passes)', async (t) => {
  const root = tmp(t);
  fs.writeFileSync(path.join(root, 'app.apk'), 'apk');
  const input = { root, apk: 'app.apk', apkInfo: facts() };
  const ok = await preflightApk({ ...input, expectedPackage: PKG, expectSha256: sha(path.join(root, 'app.apk')), profile: { api: '34' } });
  assert.equal(ok.versionCode, '12');
  await assert.rejects(() => preflightApk({ ...input, expectedPackage: 'com.other.app' }), { code: 'apk-package-mismatch' });
  await assert.rejects(() => preflightApk({ ...input, profile: { api: '21' } }), { code: 'apk-api-incompatible' });
  await assert.rejects(() => preflightApk({ ...input, apkInfo: facts({ nativeAbis: ['x86'] }), profile: { abi: 'arm64-v8a' } }), { code: 'apk-abi-incompatible' });
  await assert.rejects(() => preflightApk({ ...input, expectSha256: '0'.repeat(64) }), { code: 'build-mismatch' });
  await assert.rejects(() => preflightApk({ ...input, apk: 'missing.apk' }), { code: 'apk-not-found' });
});

test('a swapped file or retargeted link is refused; the staged copy holds the verified bytes', async (t) => {
  const root = tmp(t);
  fs.writeFileSync(path.join(root, 'a.apk'), 'first');
  fs.writeFileSync(path.join(root, 'b.apk'), 'first');
  fs.symlinkSync(path.join(root, 'a.apk'), path.join(root, 'app.apk'));
  const preflight = await preflightApk({ root, apk: 'app.apk', apkInfo: facts() });
  const staged = await stageApk(preflight);
  assert.notEqual(staged.file, preflight.file);
  assert.equal(sha(staged.file), preflight.sha256);
  await staged.dispose();
  assert.equal(fs.existsSync(staged.file), false);
  fs.unlinkSync(path.join(root, 'app.apk'));
  fs.symlinkSync(path.join(root, 'b.apk'), path.join(root, 'app.apk'));
  await assert.rejects(() => assertApkUnchanged(preflight), { code: 'apk-changed-before-install' });
  fs.unlinkSync(path.join(root, 'app.apk'));
  fs.symlinkSync(path.join(root, 'a.apk'), path.join(root, 'app.apk'));
  fs.writeFileSync(path.join(root, 'a.apk'), 'second');
  await assert.rejects(() => stageApk(preflight), { code: 'apk-changed-before-install' });
});

/** Android MCP tools over the runner fixture's fake devices, with a fake pool. */
function toolFixture(t, { env = ON, apkInfo, onAcquire, onFocus } = {}) {
  const f = createRunnerFixture({ count: 1, ...(apkInfo ? { apkInfo } : {}) });
  t.after(f.cleanup);
  const serial = f.serials[0];
  const pooled = { acquired: 0, released: [] };
  const pool = {
    async acquire({ owner }) {
      pooled.acquired++;
      const lease = f.leases.acquire(serial, owner, { ttlMs: 60_000 });
      await onAcquire?.(f);
      return { serial, allocationId: lease.allocationId, generation: null, origin: 'managed' };
    },
    release(input) { pooled.released.push(input.allocationId); return { released: f.leases.release(input.serial, input.owner, { allocationId: input.allocationId }) }; },
    poolConfig: () => ({ autoLeaseMs: 60_000 }),
  };
  const installed = [];
  const runner = async (file, args, options) => {
    if (args[2] === 'install') installed.push({ path: args.at(-1), sha256: sha(args.at(-1)) });
    if (onFocus && args.includes('dumpsys')) return Buffer.from(onFocus());
    return f.adbRunner(file, args, options);
  };
  const guiBindings = createGuiBindingRegistry();
  const tools = Object.fromEntries(createAndroidMcpTools({
    env, apkInfo: f.apkInfo, guiBindings, pool, runner, getAdbPath: () => 'adb', policy: f.policy, fleet: f.fleet, leases: f.leases, getChat: async () => null,
    service: { list: async () => f.serials.map((s) => ({ serial: s })) },
    emulator: { getManagedRecord: () => undefined, assertAccessible() {} },
  }).map((tool) => [tool.name, tool]));
  const call = (name, args) => tools[name].handler(args, { session: { workspaceFolder: f.workspace, chatId: CHAT } });
  const apk = path.join(f.workspace, 'app/app-debug.apk');
  return { f, serial, tools, call, pool: pooled, installed, guiBindings, apk };
}

test('a bad APK or missing configuration ends acquire and lease before any reservation', async (t) => {
  const { f, serial, call, pool } = toolFixture(t);
  const outside = tmp(t);
  fs.writeFileSync(path.join(outside, 'x.apk'), 'apk');
  fs.symlinkSync(path.join(outside, 'x.apk'), path.join(f.workspace, 'escape.apk'));
  const cases = [
    [{ apk: 'escape.apk' }, 'apk-outside-workspace'],
    [{ apk: 'nope.apk' }, 'apk-not-found'],
    [{ apk: 'app/app-debug.apk', package: 'com.other.app' }, 'apk-package-mismatch'],
    [{ profile: 'absent' }, 'unknown-profile'],
  ];
  for (const [args, code] of cases) {
    await assert.rejects(() => call('android_acquire', args), (error) => error.code === code && error.message.includes(apkGuidance(code).hint), code);
    await assert.rejects(() => call('android_lease', { serial, ...args }), { code }, code);
  }
  fs.rmSync(path.join(f.workspace, '.cretli/android-test.json'));
  await assert.rejects(() => call('android_acquire', { profile: 'debug' }), { code: 'test-config-missing' });
  assert.equal(pool.acquired, 0);
  assert.equal(f.leases.list().length, 0);
});

test('a file swapped while acquiring releases only the reservation this call created', async (t) => {
  const swap = (f) => fs.writeFileSync(path.join(f.workspace, 'app/app-debug.apk'), 'swapped');
  const fresh = toolFixture(t, { onAcquire: swap });
  await assert.rejects(() => fresh.call('android_acquire', { apk: 'app/app-debug.apk' }), { code: 'apk-changed-before-install' });
  assert.equal(fresh.pool.released.length, 1);
  assert.equal(fresh.f.leases.list().length, 0);

  const kept = toolFixture(t, { onAcquire: swap });
  await kept.call('android_lease', { serial: kept.serial });
  await assert.rejects(() => kept.call('android_acquire', { apk: 'app/app-debug.apk' }), { code: 'apk-changed-before-install' });
  assert.equal(kept.pool.released.length, 0);
  assert.equal(kept.f.leases.list().length, 1);
});

test('install needs a lease, rejects a swap after the preflight and installs a verified private copy', async (t) => {
  const { f, serial, call, installed, apk } = toolFixture(t);
  await assert.rejects(() => call('android_install', { serial, apk: 'app/app-debug.apk' }), (error) => error.code === 'lease-required' && /android_lease/.test(error.message));
  await call('android_lease', { serial, apk: 'app/app-debug.apk' });
  fs.writeFileSync(apk, 'swapped');
  await assert.rejects(() => call('android_install', { serial, apk: 'app/app-debug.apk' }), { code: 'apk-changed-before-install' });
  assert.equal(installed.length, 0);
  // Validating again under the same reservation accepts the new build.
  await call('android_lease', { serial, apk: 'app/app-debug.apk' });
  const done = await call('android_install', { serial, apk: 'app/app-debug.apk' });
  assert.equal(done.structuredContent.sha256, sha(apk));
  assert.equal(installed.length, 1);
  assert.notEqual(installed[0].path, apk);
  assert.equal(installed[0].sha256, sha(apk));
  assert.equal(fs.existsSync(installed[0].path), false);
  // A new reservation is not tied to the earlier preflight.
  await call('android_lease', { serial, release: true });
  fs.writeFileSync(apk, 'rebuilt');
  await call('android_lease', { serial });
  await call('android_install', { serial, apk: 'app/app-debug.apk' });
  assert.equal(installed.length, 2);
  assert.equal(f.leases.list().length, 1, 'install keeps the reservation the chat took');
});

test('a swap during the install queue wait is refused before adb runs', async (t) => {
  const { f, serial, call, installed, apk } = toolFixture(t);
  await call('android_lease', { serial, apk: 'app/app-debug.apk' });
  let finish, entered;
  const ready = new Promise((resolve) => { entered = resolve; });
  const blocker = f.leases.withDeviceSlot(serial, async () => { entered(); await new Promise((resolve) => { finish = resolve; }); });
  await ready;
  const rejected = assert.rejects(call('android_install', { serial, apk: 'app/app-debug.apk' }), { code: 'apk-changed-before-install' });
  while (!f.leases.stats().queued) await tick();
  fs.writeFileSync(apk, 'swapped');
  finish();
  await blocker;
  await rejected;
  assert.equal(installed.length, 0);
});

test('launch binds the package only when it is in front, per workspace, chat, serial and generation', async (t) => {
  let focus = 'mCurrentFocus=Window{a u0 com.other.app/.Main}';
  const { f, serial, call, guiBindings } = toolFixture(t, { onFocus: () => focus });
  const key = { workspace: f.workspace, chatId: CHAT, serial };
  assert.equal((await call('android_launch', { serial, package: PKG })).structuredContent.foreground, false);
  assert.equal(guiBindings.get(key), null);
  focus = `mCurrentFocus=Window{a u0 ${PKG}/.Main}`;
  assert.equal((await call('android_launch', { serial, package: PKG })).structuredContent.foreground, true);
  assert.equal(guiBindings.get(key).package, PKG);
  assert.equal(guiBindings.get({ ...key, chatId: 'other' }), null);
  assert.equal(guiBindings.get({ ...key, workspace: '/elsewhere' }), null);
  assert.equal(guiBindings.get({ ...key, serial: 'emulator-5554' }), null);
  assert.equal(guiBindings.get({ ...key, generation: 7 }), null);
});

test('a GUI read passes its binding as allowPackages and honours a policy refusal', async () => {
  const bindings = createGuiBindingRegistry();
  const seen = [];
  let state = 'free';
  const fleet = { resolve: () => ({ kind: 'registered', entry: { id: 'd', testPool: true, personal: false } }) };
  const policy = createAndroidAccessPolicy({ fleet, classify: async (_serial, options) => { seen.push([...options.allowPackages]); return { state, reason: 't' }; } });
  const request = { workspace: '/w', chatId: CHAT, serial: 'phone' };
  await assert.rejects(() => checkGuiPackageAccess({ bindings, policy }, request), { code: 'access-denied' });
  assert.equal(seen.length, 0);
  bindings.publish({ ...request, package: PKG });
  assert.equal((await checkGuiPackageAccess({ bindings, policy }, request)).binding.package, PKG);
  assert.deepEqual(seen, [[PKG]]);
  state = 'busy';
  await assert.rejects(() => checkGuiPackageAccess({ bindings, policy }, request), { code: 'device-in-human-use' });
  state = 'locked';
  await assert.rejects(() => checkGuiPackageAccess({ bindings, policy }, request), { code: 'device-locked' });
});

test('with the flag off the tools keep their old schema and behaviour', async (t) => {
  const { f, serial, tools, call, installed, apk, guiBindings } = toolFixture(t, { env: OFF });
  assert.deepEqual(Object.keys(tools.android_install.inputSchema.properties), ['serial', 'apk']);
  assert.deepEqual(Object.keys(tools.android_lease.inputSchema.properties), ['serial', 'minutes', 'release']);
  assert.equal('apk' in tools.android_acquire.inputSchema.properties, false);
  await call('android_lease', { serial, apk: 'nope.apk' });
  await call('android_install', { serial, apk: 'app/app-debug.apk' });
  assert.equal(installed[0].path, fs.realpathSync(apk));
  assert.deepEqual((await call('android_launch', { serial, package: PKG })).structuredContent, { package: PKG });
  assert.equal(guiBindings.size(), 0);
  assert.equal(f.leases.list().length, 1);
});

/** Runner and preview over the same fake device, with every consent card approved. */
function managedRun(t, options = {}) {
  const installedHash = { value: null };
  const installs = [];
  const f = createRunnerFixture({
    count: 1,
    ...options,
    hook: async (serial, rest) => {
      if (rest[0] === 'install') { installs.push({ path: rest.at(-1), sha256: sha(rest.at(-1)) }); installedHash.value = sha(rest.at(-1)); return undefined; }
      if (rest[1] === 'pm' && rest[2] === 'path') return Buffer.from(installedHash.value ? 'package:/data/app/x/base.apk\n' : '');
      if (rest[1] === 'sha256sum') return Buffer.from(`${installedHash.value}  /data/app/x/base.apk\n`);
      return options.hook?.(serial, rest);
    },
  });
  t.after(f.cleanup);
  const guiBindings = createGuiBindingRegistry();
  const stop = { value: false };
  t.after(() => { stop.value = true; });
  (async () => {
    while (!stop.value) {
      for (const card of f.consent.list(CHAT)) f.consent.resolve(card.id, 'once', { chatId: CHAT });
      await tick();
    }
  })();
  return { f, guiBindings, installs, apk: path.join(f.workspace, 'app/app-debug.apk'), key: { workspace: f.workspace, chatId: CHAT, serial: f.serials[0] } };
}

const preview = (f, guiBindings, extra = {}) => createAndroidPreviewService({
  env: ON, guiBindings, adbRunner: f.adbRunner, getAdbPath: () => 'adb', policy: f.policy, fleet: f.fleet, leases: f.leases, consent: f.consent, apkInfo: f.apkInfo,
  emulator: { getManagedRecord: () => undefined, assertAccessible() {} }, pool: { acquire: async () => { throw new Error('pool not expected'); }, release: () => ({ released: false }) },
  sleep: async () => tick(), ...extra,
});

test('managed preview installs a verified copy, binds the app and releases its own lease', async (t) => {
  const { f, guiBindings, installs, apk, key } = managedRun(t);
  const result = await preview(f, guiBindings).preview({ workspace: f.workspace, chatId: CHAT, devices: [f.serials[0]] });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.notEqual(installs[0].path, apk);
  assert.equal(installs[0].sha256, sha(apk));
  assert.equal(guiBindings.get(key).package, PKG);
  assert.equal(f.leases.list().length, 0);
});

test('managed preview: a swap after the reservation is refused, releases the lease and binds nothing', async (t) => {
  const { f, guiBindings, installs, apk } = managedRun(t);
  const leases = { ...f.leases, acquire: (...args) => { const lease = f.leases.acquire(...args); fs.writeFileSync(apk, 'swapped'); return lease; } };
  const result = await preview(f, guiBindings, { leases }).preview({ workspace: f.workspace, chatId: CHAT, devices: [f.serials[0]] });
  assert.equal(result.error, 'apk-changed-before-install', JSON.stringify(result));
  assert.equal(installs.length, 0);
  assert.equal(f.leases.list().length, 0);
  assert.equal(guiBindings.size(), 0);
});

/** A runner of our own over the fixture, so the test controls the flag and the APK facts. */
const managedRunner = (f, guiBindings, extra = {}) => createAndroidTestRunner({
  env: ON, guiBindings, runner: f.adbRunner, getAdbPath: () => 'adb', policy: f.policy, fleet: f.fleet, leases: f.leases, consent: f.consent, apkInfo: f.apkInfo,
  history: createAndroidTestHistory({ root: path.join(f.root, 'history') }),
  runBuild: async () => ({ code: 0, output: 'BUILD SUCCESSFUL' }),
  toolCheck: async () => ({ disk: { ok: true, freeBytes: 10 ** 10 } }), ...extra,
});

async function deploy(runner, f) {
  let result = await runner.deploy({ workspace: f.workspace, chatId: CHAT, source: 'mcp', devices: [f.serials[0]] });
  if (result.status === 'consent-pending') result = await result.resume;
  return result;
}

test('managed deploy installs a verified copy and binds the foreground app', async (t) => {
  const { f, guiBindings, installs, apk, key } = managedRun(t);
  const result = await deploy(managedRunner(f, guiBindings), f);
  assert.equal(result.devices[0].status, 'passed', JSON.stringify(result));
  assert.equal(result.devices[0].foreground, true);
  assert.notEqual(installs[0].path, apk);
  assert.equal(installs[0].sha256, sha(apk));
  assert.equal(guiBindings.get(key).package, PKG);
  assert.equal(f.leases.list().length, 0);
});

test('managed deploy refuses a bad APK before reserving and a swapped one at install', async (t) => {
  const bad = managedRun(t);
  let reserved = 0;
  const counting = (f) => ({ ...f.leases, acquire: (...args) => { reserved++; return f.leases.acquire(...args); } });
  const wrong = facts({ package: 'com.other.app' });
  const refused = await deploy(managedRunner(bad.f, bad.guiBindings, { apkInfo: wrong, leases: counting(bad.f) }), bad.f);
  assert.equal(refused.error, 'apk-package-mismatch', JSON.stringify(refused));
  assert.equal(reserved, 0);
  assert.equal(bad.installs.length, 0);

  const swapped = managedRun(t);
  const leases = { ...swapped.f.leases, acquire: (...args) => { const lease = swapped.f.leases.acquire(...args); fs.writeFileSync(swapped.apk, 'swapped'); return lease; } };
  const result = await deploy(managedRunner(swapped.f, swapped.guiBindings, { leases }), swapped.f);
  assert.equal(result.devices[0].error, 'apk-changed-before-install', JSON.stringify(result));
  assert.equal(swapped.installs.length, 0);
  assert.equal(swapped.f.leases.list().length, 0);
  assert.equal(swapped.guiBindings.size(), 0);
});

test('managed prepare returns validated metadata, reserves nothing and binds nothing', async (t) => {
  const { f, guiBindings } = managedRun(t);
  const result = await managedRunner(f, guiBindings).prepare({ workspace: f.workspace });
  assert.equal(result.apk.validated, true);
  assert.equal(result.apk.path, path.join('app', 'app-debug.apk'));
  assert.equal(f.leases.list().length, 0);
  assert.equal(guiBindings.size(), 0);
  assert.equal(f.calls.length, 0);
  await assert.rejects(() => managedRunner(f, guiBindings, { apkInfo: facts({ package: 'com.other.app' }) }).prepare({ workspace: f.workspace }), { code: 'apk-package-mismatch' });
});

test('test tools add guidance to APK and consent errors only when the flag is on', async () => {
  for (const [env, guided] of [[ON, true], [OFF, false]]) {
    const runner = { prepare: async () => { throw Object.assign(new Error('x'), { code: 'apk-package-mismatch' }); } };
    const tools = Object.fromEntries(createAndroidTestMcpTools({ env, runner }).map((tool) => [tool.name, tool]));
    const result = await tools.android_prepare.handler({}, { session: { workspaceFolder: '/w' } });
    assert.equal(result.structuredContent.error, 'apk-package-mismatch');
    assert.equal('hint' in result.structuredContent, guided);
  }
});

test('acquire with a matching APK reserves once and reports the validated build', async (t) => {
  const { f, call, pool, apk } = toolFixture(t);
  const result = await call('android_acquire', { apk: 'app/app-debug.apk', package: PKG, expect_sha256: sha(apk) });
  assert.equal(result.structuredContent.apk.sha256, sha(apk));
  assert.equal(pool.acquired, 1);
  assert.equal(pool.released.length, 0);
  assert.equal(f.leases.list().length, 1);
});

test('managed deploy without the app in front passes but binds nothing', async (t) => {
  const { f, guiBindings } = managedRun(t, { hook: (_serial, rest) => (rest[1] === 'dumpsys' && rest[2] === 'window' ? Buffer.from('mCurrentFocus=Window{a u0 com.other.app/.Main}\n') : undefined) });
  const result = await deploy(managedRunner(f, guiBindings), f);
  assert.equal(result.devices[0].status, 'passed', JSON.stringify(result));
  assert.equal(result.devices[0].foreground, false);
  assert.equal(guiBindings.size(), 0);
});

test('android_prepare validates the module of the chat only when the flag is on', async () => {
  const context = { ok: true, module: { id: 'android' }, identity: { workspaceId: 'ws', moduleId: 'android' }, resolvedPath: '/w/android', source: 'chat' };
  for (const [env, expected] of [[ON, '/w/android'], [OFF, undefined]]) {
    const seen = [];
    const runner = { prepare: async (input) => { seen.push(input); return { ok: true }; } };
    const tools = Object.fromEntries(createAndroidTestMcpTools({ env, runner, moduleService: { resolveForChat: () => context }, getChat: async () => ({ id: CHAT }) }).map((tool) => [tool.name, tool]));
    await tools.android_prepare.handler({}, { session: { workspaceFolder: '/w', chatId: CHAT } });
    assert.equal(seen[0].operationTarget?.path, expected);
  }
});

test('another spelling of the validated path cannot skip the reservation pin', async (t) => {
  const { f, serial, tools, call, installed, apk } = toolFixture(t);
  fs.symlinkSync(apk, path.join(f.workspace, 'alias.apk'));
  const linkedRoot = path.join(f.root, 'linked');
  fs.symlinkSync(f.workspace, linkedRoot);
  f.writeConfig({ ...BASE_CONFIG, profiles: { debug: { apk: 'app/app-debug.apk' } } });
  await call('android_lease', { serial, profile: 'debug' });
  fs.writeFileSync(apk, 'swapped');
  for (const spelling of ['app/app-debug.apk', './app/../app/app-debug.apk', 'alias.apk', apk]) {
    await assert.rejects(() => call('android_install', { serial, apk: spelling }), { code: 'apk-changed-before-install' }, spelling);
  }
  // The same folder reached through a link.
  await assert.rejects(() => tools.android_install.handler({ serial, apk: 'app/app-debug.apk' }, { session: { workspaceFolder: linkedRoot, chatId: CHAT } }), { code: 'apk-changed-before-install' });
  assert.equal(installed.length, 0);
});

/** Starts `android_test_run` of the managed runner and waits for the finished record. */
async function testRun(runner, f, devices = [f.serials[0]]) {
  const started = await runner.start({ workspace: f.workspace, chatId: CHAT, source: 'rest', consentHash: await f.hash(), suite: 'unit', devices });
  return started.done;
}
/** Lease manager that runs `onReserve` right after a reservation and counts them. */
function reserving(f, onReserve = () => {}) {
  const counter = { n: 0 };
  return { counter, leases: { ...f.leases, acquire: (...args) => { const lease = f.leases.acquire(...args); counter.n++; onReserve(); return lease; } } };
}

test('managed test_run installs verified copies of both APKs and releases its lease', async (t) => {
  const { f, guiBindings, installs, apk } = managedRun(t);
  const run = await testRun(managedRunner(f, guiBindings), f);
  assert.equal(run.status, 'completed', JSON.stringify(run));
  assert.equal(run.devices[0].status, 'passed', JSON.stringify(run.devices[0]));
  assert.equal(run.apk.sha256, sha(apk));
  const sources = [apk, path.join(f.workspace, 'app/app-debug-androidTest.apk')];
  assert.equal(installs.length, 2);
  installs.forEach((install, i) => { assert.notEqual(install.path, sources[i]); assert.equal(install.sha256, sha(sources[i])); });
  assert.equal(f.leases.list().length, 0);
});

test('managed test_run: a bad app or test APK fails before any reservation', async (t) => {
  const outside = tmp(t);
  fs.writeFileSync(path.join(outside, 'x.apk'), 'apk');
  const escape = (file) => (f) => { fs.unlinkSync(path.join(f.workspace, file)); fs.symlinkSync(path.join(outside, 'x.apk'), path.join(f.workspace, file)); };
  const cases = [
    ['apk-package-mismatch', () => {}, { apkInfo: facts({ package: 'com.other.app' }) }],
    ['apk-facts-unavailable', () => {}, { apkInfo: facts({ minSdk: null }) }],
    ['apk-outside-workspace', escape('app/app-debug.apk'), {}],
    ['apk-outside-workspace', escape('app/app-debug-androidTest.apk'), {}],
  ];
  for (const [code, arrange, extra] of cases) {
    const { f, guiBindings, installs } = managedRun(t);
    arrange(f);
    const { counter, leases } = reserving(f);
    const run = await testRun(managedRunner(f, guiBindings, { leases, ...extra }), f);
    assert.equal(run.status, 'failed', code);
    assert.equal(run.error, code);
    assert.equal(counter.n, 0, code);
    assert.equal(installs.length, 0, code);
  }
});

test('managed test_run: a swap between reservation and install installs nothing', async (t) => {
  const { f, guiBindings, installs, apk } = managedRun(t);
  const { leases } = reserving(f, () => fs.writeFileSync(apk, 'swapped'));
  const run = await testRun(managedRunner(f, guiBindings, { leases }), f);
  assert.equal(run.devices[0].status, 'error', JSON.stringify(run));
  assert.equal(run.devices[0].reason, 'apk-changed-before-install');
  assert.equal(installs.length, 0);
  assert.equal(f.leases.list().length, 0);
});

test('managed test_run: a swap while reserving releases only the leases of the run', async (t) => {
  const { f, guiBindings, installs, apk } = managedRun(t, { count: 3 });
  f.leases.acquire(f.serials[0], 'mcp:other', { ttlMs: 60_000 });
  const { counter, leases } = reserving(f, () => fs.writeFileSync(apk, 'swapped'));
  const run = await testRun(managedRunner(f, guiBindings, { leases }), f, f.serials);
  assert.equal(run.status, 'failed', JSON.stringify(run));
  assert.equal(run.error, 'apk-changed-before-install');
  assert.equal(counter.n, 1);
  assert.equal(installs.length, 0);
  assert.deepEqual(f.leases.list().map((lease) => lease.owner), ['mcp:other']);
});

test('managed test_run: a test APK swapped after the app install is not installed', async (t) => {
  let testApk = null;
  const { f, guiBindings, installs } = managedRun(t, { hook: () => undefined });
  testApk = path.join(f.workspace, 'app/app-debug-androidTest.apk');
  const runner = managedRunner(f, guiBindings, {
    runner: async (file, args, options) => {
      const out = await f.adbRunner(file, args, options);
      if (args[2] === 'install') fs.writeFileSync(testApk, 'swapped');
      return out;
    },
  });
  const run = await testRun(runner, f);
  assert.equal(run.devices[0].reason, 'apk-changed-before-install', JSON.stringify(run));
  assert.equal(installs.length, 1);
  assert.equal(f.leases.list().length, 0);
});

test('android_test_runs adds the next step to a failed managed run only when the flag is on', async () => {
  for (const [env, guided] of [[ON, true], [OFF, false]]) {
    const runner = { get: () => ({ id: 'r', status: 'failed', error: 'apk-package-mismatch', devices: [] }) };
    const tools = Object.fromEntries(createAndroidTestMcpTools({ env, runner }).map((tool) => [tool.name, tool]));
    const result = await tools.android_test_runs.handler({ runId: 'r' }, { session: { workspaceFolder: '/w' } });
    assert.equal(result.structuredContent.error, 'apk-package-mismatch');
    assert.equal('hint' in result.structuredContent, guided);
  }
});

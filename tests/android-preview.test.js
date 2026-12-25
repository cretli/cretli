import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { createAndroidPreviewService, normalizeScreen, parsePmPath } from '../lib/android/preview.js';
import { createAndroidTestMcpTools } from '../lib/mcp/builtin/android-test-tools.js';
import { createRunnerFixture, PKG, BASE_CONFIG } from './helpers/android-test-fixture.js';
import { msgLang } from '../lib/messages.js';

const CHAT = 'preview-chat';
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const tick = () => new Promise((resolve) => setTimeout(resolve, 2));

// Both modes are explicit, so the run does not depend on the process environment.
const FLAG_MODES = [['off', {}], ['on', { CRETLI_GUI_USE_ENABLED: '1' }]];

/** Fake device: remembers the installed APK hash like `pm path` + `sha256sum` would report it. */
function createDevice() {
  const dev = { installed: null, splits: 0, noHash: false, onCall: null };
  return dev;
}

function setup(opts = {}) {
  const device = createDevice();
  const f = createRunnerFixture({
    count: 1,
    extraConnected: opts.extraConnected,
    hook: async (serial, rest, state, options) => {
      const sh = rest[0] === 'shell' ? rest.slice(1) : null;
      await device.onCall?.(serial, rest);
      if (rest[0] === 'install') { device.installed = sha(rest.at(-1)); return undefined; }
      if (sh?.[0] === 'pm' && sh[1] === 'path') return Buffer.from(device.installed ? 'package:/data/app/x/base.apk\n' + (device.splits ? 'package:/data/app/x/split_a.apk\n' : '') : '');
      if (sh?.[0] === 'pm' && sh[1] === 'clear') { device.cleared = (device.cleared || 0) + 1; return Buffer.from('Success\n'); }
      if (sh?.[0] === 'sha256sum') { if (device.noHash) throw Object.assign(new Error('adb-failed'), { code: 'adb-failed' }); return Buffer.from(`${device.installed}  /data/app/x/base.apk\n`); }
      return opts.hook?.(serial, rest, state, options);
    },
  });
  const shots = [];
  const make = (extra = {}) => createAndroidPreviewService({
    adbRunner: f.adbRunner, getAdbPath: () => 'adb', policy: f.policy, fleet: f.fleet, leases: f.leases, consent: f.consent,
    emulator: { getManagedRecord: () => undefined, assertAccessible() {} }, pool: { acquire: async () => { throw new Error('pool not expected'); }, release: () => ({ released: false }) },
    apkInfo: f.apkInfo, sleep: async () => { if (device.sleepGate) { device.sleeping = true; await device.sleepGate; } else await tick(); },
    saveScreenshot: (chat, bytes) => { const file = path.join(f.root, `shot-${shots.length}.png`); fs.writeFileSync(file, bytes); shots.push(file); return file; },
    ...extra,
  });
  return { f, device, shots, svc: make(), make };
}

const answerAll = (f, decision = 'once', counter = { n: 0 }) => {
  let stop = false;
  (async () => {
    while (!stop) {
      for (const card of f.consent.list(CHAT)) { f.consent.resolve(card.id, decision, { chatId: CHAT }); counter.n++; }
      await tick();
    }
  })();
  return () => { stop = true; return counter; };
};
const req = (f, extra = {}) => ({ workspace: f.workspace, chatId: CHAT, devices: [f.serials[0]], ...extra });
const adbCalls = (f) => f.calls.filter((c) => c.serial === f.serials[0]);

test('two previews of the same build: two images, one install, second skips install and relaunch, lease released, settings restored', async (t) => {
  const { f, svc, shots } = setup();
  t.after(f.cleanup);
  const stop = answerAll(f);
  const first = await svc.preview(req(f));
  const second = await svc.preview(req(f));
  const cards = stop();
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(f.installs.length, 1, 'at most one install');
  assert.equal(first.install.performed, true);
  assert.equal(second.install.performed, false);
  assert.equal(second.install.reason, 'device-apk-identical');
  assert.equal(second.launch.reason, 'already-on-screen');
  assert.equal(cards.n, 1, 'one install consent card, none for the second request');
  assert.equal(shots.length, 2);
  assert.ok(first.image.path && fs.existsSync(first.image.path));
  assert.equal(first.device.serial, f.serials[0]);
  assert.equal(first.app.package, PKG);
  assert.equal(first.build.sha256, sha(path.join(f.workspace, 'app/app-debug.apk')));
  for (const name of ['config', 'verify-build', 'device', 'wake', 'install', 'launch', 'wait-screen', 'verify-capture', 'screenshot']) assert.ok(first.stages.some((s) => s.name === name), name);
  assert.equal(typeof first.timingsMs.total, 'number');
  assert.equal(first.cleanup.released, true);
  assert.equal(f.leases.get(f.serials[0]), null);
  assert.deepEqual(f.settings.get(f.serials[0]), { ...f.initialSettings(), 'secure/enabled_accessibility_services': f.settings.get(f.serials[0])['secure/enabled_accessibility_services'] });
});

test('a changed APK reinstalls after a fresh install consent; a serial/version alone never skips the install', async (t) => {
  const { f, svc } = setup();
  t.after(f.cleanup);
  const stop = answerAll(f);
  await svc.preview(req(f));
  fs.writeFileSync(path.join(f.workspace, 'app/app-debug.apk'), 'apk with other bytes, same versionCode');
  const second = await svc.preview(req(f));
  const cards = stop();
  assert.equal(second.ok, true);
  assert.equal(second.install.performed, true);
  assert.equal(second.install.reason, 'apk-changed');
  assert.equal(f.installs.length, 2);
  assert.equal(cards.n, 2, 'new bytes need a new install consent');
});

test('device hash unavailable or split APKs: conservative reinstall, never a guess', async (t) => {
  const { f, svc, device } = setup();
  t.after(f.cleanup);
  const stop = answerAll(f);
  await svc.preview(req(f));
  device.noHash = true;
  const noHash = await svc.preview(req(f));
  assert.equal(noHash.install.performed, true);
  assert.equal(noHash.install.reason, 'device-identity-unavailable');
  device.noHash = false;
  device.splits = 1;
  const split = await svc.preview(req(f));
  stop();
  assert.equal(split.install.performed, true, 'split installs are not provably identical');
});

test('APK changing during the awaits invalidates the reuse decision', async (t) => {
  const { f, svc, device } = setup();
  t.after(f.cleanup);
  const stop = answerAll(f);
  await svc.preview(req(f));
  device.onCall = (_s, rest) => { if (rest[0] === 'shell' && rest[1] === 'pm' && rest[2] === 'path') fs.writeFileSync(path.join(f.workspace, 'app/app-debug.apk'), 'changed during the request'); };
  const installsBefore = f.installs.length;
  const second = await svc.preview(req(f));
  stop();
  assert.equal(second.ok, false);
  assert.equal(second.error, 'apk-changed-during-preview');
  assert.equal(second.stage, 'install');
  assert.equal(f.installs.length, installsBefore);
  assert.equal(second.cleanup.released, true);
});

test('selector timeout names the stage, restores settings and releases the lease', async (t) => {
  const { f, svc } = setup();
  t.after(f.cleanup);
  const stop = answerAll(f);
  const result = await svc.preview(req(f, { screen: { text: 'Never shown', timeoutMs: 40 } }));
  stop();
  assert.equal(result.ok, false);
  assert.equal(result.error, 'wait-timeout');
  assert.equal(result.stage, 'wait-screen');
  assert.equal(result.stages.at(-1).status, 'failed');
  assert.equal(f.leases.get(f.serials[0]), null);
  assert.equal(f.settings.get(f.serials[0])['global/window_animation_scale'], '1.0');
  assert.equal(f.settings.get(f.serials[0])['global/stay_on_while_plugged_in'], '0');
  assert.ok(result.cleanup.restored.length > 0 && result.cleanup.restored.every((r) => r.ok));
});

test('cancel (abort signal) stops the preview, restores settings and releases only its own lease', async (t) => {
  const { f, svc, device } = setup();
  t.after(f.cleanup);
  const stop = answerAll(f);
  const controller = new AbortController();
  device.onCall = (_s, rest) => { if (rest[0] === 'exec-out' && rest[1] === 'uiautomator') controller.abort(); };
  const result = await svc.preview(req(f, { screen: { text: 'Never shown', timeoutMs: 60_000 }, signal: controller.signal }));
  stop();
  assert.equal(result.ok, false);
  assert.equal(result.error, 'preview-cancelled');
  assert.equal(f.leases.get(f.serials[0]), null);
  assert.equal(f.settings.get(f.serials[0])['global/animator_duration_scale'], '1.0');
  assert.equal(svc.activeCount(), 0);
});

test('install consent denied or timed out: nothing installed, lease released', async (t) => {
  const { f, svc } = setup();
  t.after(f.cleanup);
  let stop = answerAll(f, 'deny');
  const denied = await svc.preview(req(f));
  stop();
  assert.equal(denied.error, 'consent-denied');
  assert.equal(denied.stage, 'install');
  assert.equal(f.installs.length, 0);
  assert.equal(f.leases.get(f.serials[0]), null);
  const pendingResult = svc.preview(req(f));
  for (let i = 0; i < 500 && !f.consent.list(CHAT).length; i++) await tick();
  f.fireConsentTimeout();
  const timedOut = await pendingResult;
  assert.equal(timedOut.error, 'consent-timeout');
  assert.equal(f.installs.length, 0);
});

test('agent-supplied consent or data-loss flags are refused; tool wiring refuses them too', async (t) => {
  const { f, svc } = setup();
  t.after(f.cleanup);
  for (const key of ['consent', 'consentHash', 'installConsentHash', 'confirmDataLoss', 'dataLoss']) {
    const result = await svc.preview(req(f, { [key]: true }));
    assert.equal(result.error, 'consent-not-allowed', key);
    assert.equal(adbCalls(f).length, 0);
  }
  const tools = createAndroidTestMcpTools({ runner: f.runner, preview: svc, getChat: async () => ({ id: CHAT, workspaceFolder: f.workspace }) });
  const tool = tools.find((x) => x.name === 'android_preview');
  const refused = await tool.handler({ confirmDataLoss: true }, { session: { workspaceFolder: f.workspace, chatId: CHAT } });
  assert.equal(refused.isError, true);
  assert.equal(refused.structuredContent.error, 'consent-not-allowed');
});

test('clean mode on a non-isolated device needs a human data-loss card; deny keeps the data, every wipe asks again', async (t) => {
  const { f, svc, device } = setup();
  t.after(f.cleanup);
  f.consent.grant({ workspace: f.workspace, hash: `install:${sha(path.join(f.workspace, 'app/app-debug.apk'))}` });
  const stop = answerAll(f, 'deny');
  const denied = await svc.preview(req(f, { mode: 'clean' }));
  stop();
  assert.equal(denied.error, 'consent-denied');
  assert.equal(denied.stage, 'clear-data');
  assert.equal(device.cleared, undefined, 'pm clear never ran');
  let seenText = '';
  const watcher = (async () => { for (let i = 0; i < 500; i++) { const [card] = f.consent.list(CHAT); if (card) { seenText = card.text; f.consent.resolve(card.id, 'once', { chatId: CHAT }); return; } await tick(); } })();
  const allowed = await svc.preview(req(f, { mode: 'clean' }));
  await watcher;
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(device.cleared, 1);
  assert.equal(allowed.dataCleared, true);
  assert.match(seenText, /Czyszczenie danych aplikacji/);
  const again = answerAll(f, 'deny');
  const third = await svc.preview(req(f, { mode: 'clean' }));
  again();
  assert.equal(third.error, 'consent-denied', 'an earlier approval does not cover a later wipe');
  assert.equal(device.cleared, 1);
  assert.match(msgLang('en', 'androidTest.clearWarning'), /permanently deletes ALL data/);
});

function isolatedEmulator(f, { generation = 3, cleanProfile = true } = {}) {
  const serial = 'emulator-5554';
  const record = { generation, cleanProfile, avd: 'cretli_clean', closing: false };
  const stats = { starts: 0, acquires: 0, releases: [] };
  const emulator = { getManagedRecord: (s) => (s === serial ? record : undefined), assertAccessible() {}, noteLeaseReleased() {} };
  const pool = {
    acquire: async ({ owner }) => {
      stats.acquires++;
      const running = Boolean(f.leases.list().length || stats.starts);
      if (!stats.starts) stats.starts++;
      const lease = f.leases.acquire(serial, owner, { ttlMs: 600_000, generation: record.generation, preserveLonger: true });
      return { serial, avd: 'cretli_clean', origin: 'managed', generation: record.generation, allocationId: lease.allocationId, reused: running, started: !running };
    },
    release: (p) => { stats.releases.push(p); const released = f.leases.release(p.serial, p.owner, { allocationId: p.allocationId, generation: p.generation }); return { released }; },
  };
  return { serial, record, emulator, pool, stats };
}

test('shared pool: two previews on one emulator share a single start; demo on an isolated clean profile asks no data-loss card', async (t) => {
  const { f, make, device } = setup({ extraConnected: ['emulator-5554'] });
  t.after(f.cleanup);
  const iso = isolatedEmulator(f);
  const svc = make({ emulator: iso.emulator, pool: iso.pool });
  const stop = answerAll(f);
  const first = await svc.preview({ workspace: f.workspace, chatId: CHAT, cleanProfile: true });
  const second = await svc.preview({ workspace: f.workspace, chatId: CHAT, cleanProfile: true });
  const demo = await svc.preview({ workspace: f.workspace, chatId: CHAT, cleanProfile: true, mode: 'demo' });
  const cards = stop();
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(demo.ok, true, JSON.stringify(demo));
  assert.equal(first.device.started, true);
  assert.equal(second.device.started, false, 'the second request reuses the running emulator');
  assert.equal(f.installs.length, 1);
  assert.equal(cards.n, 1, 'only the install card; clean profile means no data-loss card');
  assert.equal(device.cleared, 1);
  assert.equal(demo.device.isolated, true);
  assert.equal(iso.stats.releases.length, 3);
  assert.equal(f.leases.get(iso.serial), null);
  assert.equal(f.settings.get(iso.serial)?.['global/sysui_demo_allowed'] ?? 'null', f.initialSettings()['global/sysui_demo_allowed'] ?? 'null');
  const demoBroadcasts = f.calls.filter((c) => c.serial === iso.serial && c.args.join(' ').includes('com.android.systemui.demo'));
  assert.ok(demoBroadcasts.some((c) => c.args.join(' ').includes('command exit')), 'demo bar exited');
});

test('a non-clean emulator profile needs the data-loss card even for an emulator', async (t) => {
  const { f, make, device } = setup({ extraConnected: ['emulator-5554'] });
  t.after(f.cleanup);
  const iso = isolatedEmulator(f, { cleanProfile: false });
  const svc = make({ emulator: iso.emulator, pool: iso.pool });
  f.consent.grant({ workspace: f.workspace, hash: `install:${sha(path.join(f.workspace, 'app/app-debug.apk'))}` });
  const stop = answerAll(f, 'deny');
  const result = await svc.preview({ workspace: f.workspace, chatId: CHAT, mode: 'clean' });
  stop();
  assert.equal(result.error, 'consent-denied');
  assert.equal(device.cleared, undefined);
  assert.equal(f.leases.get(iso.serial), null);
});

test('foreign test-run / live leases and foreign managed emulators conflict without being touched', async (t) => {
  const { f, svc, make } = setup({ extraConnected: ['emulator-5554'] });
  t.after(f.cleanup);
  for (const foreign of ['test-run:other', 'live:other']) {
    const lease = f.leases.acquire(f.serials[0], foreign, { ttlMs: 600_000 });
    const result = await svc.preview(req(f));
    assert.equal(result.ok, false, foreign);
    assert.equal(result.error, 'device-busy');
    assert.equal(result.stage, 'device');
    assert.equal(f.leases.get(f.serials[0])?.allocationId, lease.allocationId, 'foreign lease untouched');
    f.leases.release(f.serials[0], foreign);
  }
  assert.equal(adbCalls(f).length, 0);
  const foreignManaged = make({ emulator: { getManagedRecord: () => ({ generation: 1 }), assertAccessible() { throw Object.assign(new Error('device-not-in-pool'), { code: 'device-not-in-pool' }); } } });
  const denied = await foreignManaged.preview({ workspace: f.workspace, chatId: CHAT, devices: ['emulator-5554'] });
  assert.equal(denied.error, 'device-not-in-pool');
  assert.equal(denied.stage, 'device');
});

test('a lease the chat took itself (android_lease) survives the preview; a lost lease stops all ADB calls including restores', async (t) => {
  const { f, svc, device } = setup();
  t.after(f.cleanup);
  f.consent.grant({ workspace: f.workspace, hash: `install:${sha(path.join(f.workspace, 'app/app-debug.apk'))}` });
  const own = f.leases.acquire(f.serials[0], `mcp:${CHAT}`, { ttlMs: 600_000 });
  const kept = await svc.preview(req(f));
  assert.equal(kept.ok, true, JSON.stringify(kept));
  assert.equal(kept.cleanup.released, false);
  assert.equal(f.leases.get(f.serials[0])?.allocationId, own.allocationId, 'foreign-to-the-preview reservation stays');
  f.leases.release(f.serials[0], `mcp:${CHAT}`);
  device.onCall = (serial, rest) => { if (rest[0] === 'shell' && rest[1] === 'pm' && rest[2] === 'path') { f.leases.release(serial, `mcp:${CHAT}`); assert.throws(() => f.leases.acquire(serial, 'live:thief', { ttlMs: 600_000 }), { code: 'device-busy' }); } };
  const lost = await svc.preview(req(f));
  assert.equal(lost.ok, false);
  assert.equal(lost.error, 'lease-lost');
  const after = f.calls.length;
  f.leases.acquire(f.serials[0], 'live:thief', { ttlMs: 600_000 });
  assert.equal(f.leases.get(f.serials[0])?.owner, 'live:thief', 'the new holder keeps the device');
  assert.ok(lost.cleanup.restored.every((r) => r.ok === false), 'restores are blocked after the lease is lost');
  assert.equal(f.calls.length, after);
});

test('build verification precedes any device access: sha/version expectation, package mismatch, missing APK', async (t) => {
  const { f, svc, make } = setup();
  t.after(f.cleanup);
  const wrongSha = await svc.preview(req(f, { expectSha256: 'a'.repeat(64) }));
  assert.equal(wrongSha.error, 'build-mismatch');
  assert.equal(wrongSha.stage, 'verify-build');
  const wrongVersion = await svc.preview(req(f, { expectVersionCode: '99' }));
  assert.equal(wrongVersion.error, 'build-mismatch');
  const mismatch = await make({ apkInfo: async () => ({ package: 'com.other.app', versionName: '1', versionCode: '1', minSdk: 24, launchActivity: '.A', nativeAbis: [] }) }).preview(req(f));
  assert.equal(mismatch.error, 'apk-package-mismatch');
  fs.rmSync(path.join(f.workspace, 'app/app-debug.apk'));
  const missing = await svc.preview(req(f));
  assert.equal(missing.error, 'apk-not-built');
  assert.equal(missing.stage, 'verify-build');
  assert.equal(adbCalls(f).length, 0, 'no device was touched');
});

test('scenario runs a flow suite under the config consent, restores orientation and reports the failing step', async (t) => {
  const { f, svc } = setup();
  t.after(f.cleanup);
  const stop = answerAll(f);
  const ok = await svc.scenario(req(f, { scenario: 'flow' }));
  const broken = await svc.scenario(req(f, { scenario: 'broken' }));
  const unknown = await svc.scenario(req(f, { scenario: 'nope' }));
  const smoke = await svc.scenario(req(f, { scenario: 'smoke' }));
  stop();
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.scenario.status, 'passed');
  assert.deepEqual(ok.scenario.steps.map((s) => s.action), ['launch', 'orientation', 'tap', 'screenshot']);
  assert.ok(ok.screenshots.length === 1 && ok.image.path);
  assert.equal(f.settings.get(f.serials[0])['system/user_rotation'], '0');
  assert.equal(f.settings.get(f.serials[0])['system/accelerometer_rotation'], '1');
  assert.equal(broken.ok, false);
  assert.equal(broken.error, 'scenario-failed');
  assert.equal(broken.stage, 'scenario');
  assert.equal(broken.failedStep.action, 'tap');
  assert.equal(broken.failedStep.error, 'element-not-found');
  assert.equal(f.leases.get(f.serials[0]), null);
  assert.equal(unknown.error, 'unknown-scenario');
  assert.ok(unknown.scenarios.includes('flow'));
  assert.equal(smoke.error, 'scenario-not-flow');
});

test('scenario consent denied: the flow never runs', async (t) => {
  const { f, svc } = setup();
  t.after(f.cleanup);
  f.consent.grant({ workspace: f.workspace, hash: `install:${sha(path.join(f.workspace, 'app/app-debug.apk'))}` });
  const stop = answerAll(f, 'deny');
  const result = await svc.scenario(req(f, { scenario: 'flow' }));
  stop();
  assert.equal(result.error, 'consent-denied');
  assert.equal(result.stage, 'scenario');
  assert.equal(adbCalls(f).some((c) => c.args.join(' ').includes('input tap')), false);
});

test('screen selector validation and pm path parsing', () => {
  assert.deepEqual(normalizeScreen(undefined, PKG), { focus: `${PKG}/`, timeoutMs: 15_000, default: true });
  assert.deepEqual(normalizeScreen({ text: 'Home', timeoutMs: 500 }, PKG), { text: 'Home', timeoutMs: 500, default: false });
  for (const bad of [{}, { text: 'a', id: 'b' }, { text: 'a', timeoutMs: 0 }, { text: 'a', timeoutMs: 999_999 }, { desc: 'x' }, [], 'x']) assert.throws(() => normalizeScreen(bad, PKG), /invalid-screen/);
  assert.deepEqual(parsePmPath('package:/data/app/~~x/base.apk\npackage:/data/app/~~x/split_en.apk\n'), ['/data/app/~~x/base.apk', '/data/app/~~x/split_en.apk']);
  assert.deepEqual(parsePmPath('package:/data/app/x;rm -rf/base.apk'), []);
});

test('MCP tools: names, schema and failure mapping', async (t) => {
  const { f, svc } = setup();
  t.after(f.cleanup);
  const tools = createAndroidTestMcpTools({ runner: f.runner, preview: svc, getChat: async () => ({ id: CHAT, workspaceFolder: f.workspace }) });
  const names = tools.map((x) => x.name);
  assert.ok(names.includes('android_preview') && names.includes('android_scenario'));
  for (const name of ['android_preview', 'android_scenario']) assert.ok(name.length <= 18, 'bridge prefix limit');
  const preview = tools.find((x) => x.name === 'android_preview');
  const scenario = tools.find((x) => x.name === 'android_scenario');
  assert.deepEqual(scenario.inputSchema.required, ['scenario']);
  assert.equal(preview.inputSchema.additionalProperties, false);
  const noChat = await preview.handler({}, { session: { workspaceFolder: f.workspace } });
  assert.equal(noChat.structuredContent.error, 'chat-required');
  const stop = answerAll(f);
  const good = await preview.handler({ devices: [f.serials[0]] }, { session: { workspaceFolder: f.workspace, chatId: CHAT } });
  stop();
  assert.equal(good.isError, false, JSON.stringify(good));
  assert.equal(good.structuredContent.ok, true);
  const bad = await preview.handler({ devices: [f.serials[0]], screen: { text: 'zzz', timeoutMs: 30 } }, { session: { workspaceFolder: f.workspace, chatId: CHAT } });
  assert.equal(bad.isError, true);
  assert.equal(bad.structuredContent.stage, 'wait-screen');
});

test('focus line falls back to the full window dump (Android 15 prints nothing for "windows")', async () => {
  const { readFocusLine } = await import('../lib/android/test-flow.js');
  const calls = [];
  const line = await readFocusLine(async (args) => { calls.push(args.join(' ')); return args.length === 3 ? '' : '  mCurrentFocus=Window{e2 u0 com.x/com.x.Main}\n'; });
  assert.equal(line, 'Window{e2 u0 com.x/com.x.Main}');
  assert.deepEqual(calls, ['dumpsys window windows', 'dumpsys window']);
  assert.equal(await readFocusLine(async () => ''), '');
});

const waitFor = async (check, label) => { for (let i = 0; i < 2000; i++) { if (check()) return; await tick(); } throw new Error(`timeout waiting for ${label}`); };
const hash = (f) => sha(path.join(f.workspace, 'app/app-debug.apk'));

test('F1: two parallel previews on an uninstalled device share one card and install exactly once; both images are good', async (t) => {
  const { f, svc, device } = setup();
  t.after(f.cleanup);
  // Both requests reach the install decision while the device still has no APK.
  let waiting = 0;
  let open;
  const gate = new Promise((resolve) => { open = resolve; });
  device.onCall = async (_s, rest) => { if (rest[0] === 'shell' && rest[1] === 'pm' && rest[2] === 'path' && device.installed === null) { waiting++; if (waiting === 1) await Promise.race([gate, new Promise((r) => setTimeout(r, 150))]); } };
  const stop = answerAll(f);
  const [a, b] = await Promise.all([svc.preview(req(f)), svc.preview(req(f))]);
  const cards = stop();
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(b.ok, true, JSON.stringify(b));
  open();
  assert.equal(cards.n, 1, 'one install card');
  assert.equal(f.installs.length, 1, 'exactly one install');
  assert.deepEqual([a.install.performed, b.install.performed].sort(), [false, true]);
  assert.ok(a.image.path && b.image.path && a.image.path !== b.image.path);
  assert.equal(f.leases.get(f.serials[0]), null);
});

test('F2: parallel previews take one settings snapshot; the last user restores the originals; no early restore', async (t) => {
  const { f, svc, device } = setup();
  t.after(f.cleanup);
  f.consent.grant({ workspace: f.workspace, hash: `install:${hash(f)}` });
  f.writeConfig({ ...BASE_CONFIG, suites: { ...BASE_CONFIG.suites, pause: { type: 'flow', steps: [{ action: 'sleep', ms: 10 }] } } });
  f.consent.grant({ workspace: f.workspace, hash: await f.hash() });
  const first = await svc.preview(req(f)); // warms the device
  assert.equal(first.ok, true, JSON.stringify(first));
  let open;
  device.sleepGate = new Promise((resolve) => { open = resolve; });
  // P2 stops inside its scenario (outside any ADB slot) after it applied the settings.
  const p2 = svc.scenario(req(f, { scenario: 'pause' }));
  await waitFor(() => device.sleeping, 'second request paused in its flow');
  assert.equal(f.settings.get(f.serials[0])['global/window_animation_scale'], '0');
  const r1 = await svc.preview(req(f));
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.equal(r1.cleanup.restored.length, 0, 'the earlier finisher does not restore while another user is active');
  assert.equal(f.settings.get(f.serials[0])['global/window_animation_scale'], '0', 'settings stay applied for the still running preview');
  device.sleepGate = null;
  open();
  const r2 = await p2;
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.ok(r2.cleanup.restored.length > 0 && r2.cleanup.restored.every((r) => r.ok));
  const initial = f.initialSettings();
  for (const key of ['global/window_animation_scale', 'global/transition_animation_scale', 'global/animator_duration_scale', 'global/stay_on_while_plugged_in']) assert.equal(f.settings.get(f.serials[0])[key], initial[key], key);
  const gets = f.calls.filter((c) => c.args.join(' ') === 'shell settings get global window_animation_scale');
  assert.equal(gets.length, 2, 'the joining request never re-reads an already changed value');
  assert.equal(f.leases.get(f.serials[0]), null);
});

test('R1A1-F2: a join during final restore waits for a fresh reservation snapshot', async (t) => {
  const { f, svc, device } = setup();
  t.after(f.cleanup);
  f.consent.grant({ workspace: f.workspace, hash: `install:${hash(f)}` });
  let releaseRestore;
  const restoreGate = new Promise((resolve) => { releaseRestore = resolve; });
  let restoring = false;
  device.onCall = async (_serial, rest) => {
    if (rest.join(' ').includes('shell settings put global window_animation_scale') && rest.at(-1).includes('1.0') && !restoring) {
      restoring = true;
      await restoreGate;
    }
  };

  const first = svc.preview(req(f));
  await waitFor(() => restoring, 'last preview restore');
  const second = svc.preview(req(f));
  await tick();
  assert.equal(f.settings.get(f.serials[0])['global/window_animation_scale'], '0', 'draining reservation remains applied');
  releaseRestore();
  const [a, b] = await Promise.all([first, second]);

  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.ok(a.image.path && b.image.path && a.image.path !== b.image.path);
  assert.equal(f.settings.get(f.serials[0])['global/window_animation_scale'], '1.0');
  assert.equal(f.leases.get(f.serials[0]), null);
  const gets = f.calls.filter((c) => c.args.join(' ') === 'shell settings get global window_animation_scale');
  assert.equal(gets.length, 2, 'the second reservation takes a fresh snapshot');
});

test('R1A1-F2: abort during drain releases a new generation candidate without touching a later holder', async (t) => {
  const { f, make, device } = setup({ extraConnected: ['emulator-5554'] });
  t.after(f.cleanup);
  const iso = isolatedEmulator(f);
  const svc = make({ emulator: iso.emulator, pool: iso.pool });
  f.consent.grant({ workspace: f.workspace, hash: `install:${hash(f)}` });
  let releaseRestore;
  const restoreGate = new Promise((resolve) => { releaseRestore = resolve; });
  let restoring = false;
  device.onCall = async (_serial, rest) => {
    if (rest.join(' ').includes('shell settings put global window_animation_scale') && rest.at(-1).includes('1.0') && !restoring) {
      restoring = true;
      await restoreGate;
    }
  };
  const input = { workspace: f.workspace, chatId: CHAT, cleanProfile: true };
  const first = svc.preview(input);
  await waitFor(() => restoring, 'final restore before generation change');
  const old = f.leases.get(iso.serial);
  iso.record.generation += 1;
  const controller = new AbortController();
  const joined = svc.preview({ ...input, signal: controller.signal });
  await waitFor(() => iso.stats.acquires === 2, 'new generation candidate');
  const candidate = iso.stats.releases.find((r) => r.allocationId !== old.allocationId);
  assert.ok(candidate, 'new allocation was acquired and returned before drain wait');
  assert.notEqual(candidate.allocationId, old.allocationId);
  assert.equal(candidate.generation, iso.record.generation);
  assert.equal(f.leases.get(iso.serial), null, 'candidate lease is gone while drain is still pending');
  const started = Date.now();
  controller.abort();
  const aborted = await joined;
  assert.equal(aborted.error, 'preview-cancelled');
  assert.equal(aborted.stage, 'device');
  assert.ok(Date.now() - started < 1_000, 'abort does not wait for final restore');
  assert.equal(f.leases.get(iso.serial), null);
  assert.throws(() => f.leases.acquire(iso.serial, 'mcp:later-chat', { ttlMs: 600_000, generation: iso.record.generation }), { code: 'device-busy' });
  releaseRestore();
  await first;
  const later = f.leases.acquire(iso.serial, 'mcp:later-chat', { ttlMs: 600_000, generation: iso.record.generation });
  assert.equal(f.leases.get(iso.serial)?.allocationId, later.allocationId, 'older cleanup cannot release a later holder');
  assert.equal(iso.stats.releases.filter((r) => r.allocationId === candidate.allocationId).length, 1);
});

for (const explicit of [false, true]) {
  test(`R1A1-F2: abort during same-generation drain preserves ${explicit ? 'an explicit' : 'the original'} lease`, async (t) => {
    const { f, svc, device } = setup();
    t.after(f.cleanup);
    f.consent.grant({ workspace: f.workspace, hash: `install:${hash(f)}` });
    const owner = `mcp:${CHAT}`;
    const own = explicit ? f.leases.acquire(f.serials[0], owner, { ttlMs: 600_000 }) : null;
    let releaseRestore;
    const restoreGate = new Promise((resolve) => { releaseRestore = resolve; });
    let restoring = false;
    device.onCall = async (_serial, rest) => {
      if (rest.join(' ').includes('shell settings put global window_animation_scale') && rest.at(-1).includes('1.0') && !restoring) {
        restoring = true;
        await restoreGate;
      }
    };
    const first = svc.preview(req(f));
    await waitFor(() => restoring, 'final restore with unchanged generation');
    const held = f.leases.get(f.serials[0]);
    let candidateAcquired = false;
    const unsubscribe = f.leases.subscribe((event) => { if (event.type === 'acquire' && event.serial === f.serials[0]) candidateAcquired = true; });
    const controller = new AbortController();
    const joined = svc.preview(req(f, { signal: controller.signal }));
    await waitFor(() => candidateAcquired, 'same-allocation joiner');
    unsubscribe();
    controller.abort();
    const aborted = await joined;
    assert.equal(aborted.error, 'preview-cancelled');
    assert.equal(aborted.stage, 'device');
    assert.equal(f.leases.get(f.serials[0])?.allocationId, held.allocationId, 'aborted waiter cannot release the preexisting allocation');
    releaseRestore();
    await first;
    assert.equal(f.leases.get(f.serials[0])?.allocationId, own?.allocationId, 'final cleanup respects explicit ownership');
  });
}

async function abortDuringCard(f, svc, run, expectedStage) {
  const controller = new AbortController();
  const started = Date.now();
  const pending = run(controller.signal);
  await waitFor(() => f.consent.list(CHAT).length > 0, 'consent card');
  const [card] = f.consent.list(CHAT);
  controller.abort();
  const result = await pending;
  assert.ok(Date.now() - started < 5000, 'returns long before the card timeout');
  assert.equal(result.ok, false);
  assert.equal(result.error, 'preview-cancelled');
  assert.equal(result.stage, expectedStage);
  assert.equal(result.cleanup.released, true);
  assert.equal(f.leases.get(f.serials[0]), null);
  const callsAfter = f.calls.length;
  // A late approval must not resume anything.
  f.consent.resolve(card.id, 'once', { chatId: CHAT });
  for (let i = 0; i < 20; i++) await tick();
  assert.equal(f.calls.length, callsAfter, 'no device call after the late approval');
  assert.equal(svc.activeCount(), 0);
  return result;
}

test('F3: abort while the install card is pending cleans up at once; a late approval installs nothing', async (t) => {
  const { f, svc } = setup();
  t.after(f.cleanup);
  const result = await abortDuringCard(f, svc, (signal) => svc.preview(req(f, { signal })), 'install');
  assert.equal(f.installs.length, 0);
  assert.ok(result.cleanup.restored.every((r) => r.ok));
  assert.equal(f.settings.get(f.serials[0])['global/window_animation_scale'], '1.0');
});

test('F3: abort while the data-loss card is pending: no pm clear, lease released', async (t) => {
  const { f, svc, device } = setup();
  t.after(f.cleanup);
  f.consent.grant({ workspace: f.workspace, hash: `install:${hash(f)}` });
  await abortDuringCard(f, svc, (signal) => svc.preview(req(f, { mode: 'clean', signal })), 'clear-data');
  assert.equal(device.cleared, undefined);
});

test('F3: abort while the config card of a scenario is pending: flow never runs', async (t) => {
  const { f, svc } = setup();
  t.after(f.cleanup);
  f.consent.grant({ workspace: f.workspace, hash: `install:${hash(f)}` });
  await abortDuringCard(f, svc, (signal) => svc.scenario(req(f, { scenario: 'flow', signal })), 'scenario');
  assert.equal(f.calls.some((c) => c.args.join(' ').includes('input tap')), false);
});

test('F3: a queued preview behind a pending install card aborts fast; the first one still installs once', async (t) => {
  const { f, svc } = setup();
  t.after(f.cleanup);
  const first = svc.preview(req(f));
  await waitFor(() => f.consent.list(CHAT).length > 0, 'first install card');
  const controller = new AbortController();
  const started = Date.now();
  const queued = svc.preview(req(f, { signal: controller.signal }));
  for (let i = 0; i < 30; i++) await tick();
  controller.abort();
  const cancelled = await queued;
  assert.ok(Date.now() - started < 3000);
  assert.equal(cancelled.error, 'preview-cancelled');
  assert.equal(f.leases.get(f.serials[0])?.owner, `mcp:${CHAT}`, 'the first preview still holds the shared lease');
  const [card] = f.consent.list(CHAT);
  f.consent.resolve(card.id, 'once', { chatId: CHAT });
  const ok = await first;
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(f.installs.length, 1);
  assert.equal(f.leases.get(f.serials[0]), null);
});

for (const [mode, env] of FLAG_MODES) test(`R1A1-F1/F2/F3: preview loads worktree APK while policy and leases retain authorized workspace [GUI Use ${mode}]`, async (t) => {
  const { f, device, make } = setup();
  t.after(f.cleanup);
  const work = path.join(f.root, 'preview-worktree');
  fs.cpSync(f.workspace, work, { recursive: true });
  // Different bytes in the worktree prove which APK was installed.
  fs.writeFileSync(path.join(work, 'app/app-debug.apk'), 'worktree apk');
  const scopes = [];
  const svc = make({ env, policy: { check: async (serial, options) => { scopes.push(options.workspace); return f.policy.check(serial, options); } } });
  const operationTarget = { ok: true, workspaceId: 'ws', moduleId: 'android', path: work, deviceId: f.serials[0], deviceIds: [f.serials[0]] };
  const pending = svc.preview(req(f, { operationTarget }));
  operationTarget.path = '/changed-view';
  await waitFor(() => f.consent.list(CHAT).length > 0, 'worktree install card');
  const [card] = f.consent.list(CHAT);
  assert.equal(card.workspace, work);
  assert.equal(card.operationTarget.path, work);
  assert.deepEqual(card.operationTarget.deviceIds, [f.serials[0]]);
  f.consent.resolve(card.id, 'once', { chatId: CHAT });
  const result = await pending;
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(scopes.length > 0);
  assert.ok(scopes.every(scope => scope === f.workspace));
  assert.equal(device.installed, sha(path.join(work, 'app/app-debug.apk')));
  const installPath = f.calls.find(call => call.args[0] === 'install').args.at(-1);
  // The managed flow installs a private verified copy instead of the source file.
  if (mode === 'off') assert.equal(installPath, path.join(work, 'app/app-debug.apk'));
  else assert.notEqual(installPath, path.join(work, 'app/app-debug.apk'));
  assert.equal(f.leases.get(f.serials[0]), null);
});

for (const action of ['preview', 'scenario']) test(`R1A1-F1: ${action} refuses stale screen state before any device mutation`, async t => {
  const { f, svc } = setup(); t.after(f.cleanup);
  f.leases.acquire(f.serials[0], 'live:human'); f.leases.release(f.serials[0], 'live:human');
  const result = await svc[action](req(f, action === 'scenario' ? { scenario: 'flow' } : {}));
  assert.equal(result.error, 'state-verification-required');
  assert.equal(adbCalls(f).length, 0);
});

test('R1A1-F1: scenario rechecks chat state when pool acquisition finishes after human control', async t => {
  const { f, make } = setup({ extraConnected: ['emulator-5554'] }); t.after(f.cleanup);
  const iso = isolatedEmulator(f);
  const svc = make({ emulator: iso.emulator, pool: { ...iso.pool, acquire: async input => {
    f.leases.acquire(iso.serial, 'live:human'); f.leases.release(iso.serial, 'live:human');
    return iso.pool.acquire(input);
  } } });
  const result = await svc.scenario({ workspace: f.workspace, chatId: CHAT, scenario: 'flow' });
  assert.equal(result.error, 'state-verification-required');
  assert.equal(f.calls.length, 0);
  assert.equal(f.leases.get(iso.serial), null, 'rejected allocation is released');
});

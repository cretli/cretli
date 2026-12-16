import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createAndroidMcpTools } from '../lib/mcp/builtin/android-tools.js';
import { createDevicesStore } from '../lib/devices/store.js';
import { createDevicesService } from '../lib/devices/service.js';
import { createAndroidFleet } from '../lib/android/fleet.js';
import { createAndroidAccessPolicy } from '../lib/android/access-policy.js';
import { createDeviceLeaseManager } from '../lib/android/device-lease.js';
import { loadSettings, saveSettings } from '../lib/persist/settings.js';

const WS = '/projects/app';
const POOL = '192.168.1.11:5555', PERSONAL = '192.168.1.13:5555', FOREIGN = '192.168.1.15:5555';

function fixture(_settings = {}, runnerOverride = null, { use = () => ({ state: 'free', reason: 'test' }), now, fleetRunner, capture } = {}) {
  const calls = [];
  const service = {
    async list() { return [{ serial: 'emulator-5554', model: 'Pixel' }, { serial: 'emulator-invalid', model: 'Bogus' }, { serial: 'usb123', model: 'Phone' }, { serial: POOL, model: 'Pool' }, { serial: PERSONAL, model: 'Mine' }, { serial: FOREIGN, model: 'Other' }]; },
    async screenshot() { if (capture) await capture(); const png = Buffer.alloc(33); Buffer.from([137,80,78,71,13,10,26,10]).copy(png); png.write('IHDR', 12); png.writeUInt32BE(100, 16); png.writeUInt32BE(200, 20); return png; },
  };
  const emulator = { async status() { return { avds: ['Pixel'], running: [{ serial: 'emulator-5554' }, { serial: 'usb123' }] }; }, async start(avd) { return { avd, serial: 'emulator-5554' }; }, async stop(serial) { return { serial, stopped: true }; } };
  const runner = runnerOverride || (async (_file, args) => { calls.push(args); return Buffer.from(args.includes('pidof') ? '1234' : 'Success'); });
  const devices = createDevicesService({ store: createDevicesStore({ file: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'android-mcp-reg-')), 'devices.json') }) });
  const add = (input) => devices.create({ platform: 'android', kind: 'adb-wifi', port: 5555, testPool: true, ...input }).device.id;
  const ids = { pool: add({ name: 'Pool', host: '192.168.1.11', personal: false }), personal: add({ name: 'Mine', host: '192.168.1.13' }), foreign: add({ name: 'Other', host: '192.168.1.15', personal: false, workspace: '/projects/other' }) };
  const leases = createDeviceLeaseManager();
  const classifications = [];
  const fleet = createAndroidFleet({ devices, adbService: service, leases, now, runner: fleetRunner, getAdbPath: () => 'adb', classify: async (serial, o) => use(serial, o) });
  const policy = createAndroidAccessPolicy({ fleet, classify: async (serial, o) => { classifications.push({ serial, allow: [...o.allowPackages] }); return use(serial, o); } });
  const tools = Object.fromEntries(createAndroidMcpTools({ service, emulator, runner, getAdbPath: () => 'adb', policy, fleet, leases }).map((tool) => [tool.name, tool]));
  return { tools, calls, fleet, ids, leases, classifications };
}
const invoke = (tool, args, session = {}) => tool.handler(args, { session: { workspaceFolder: WS, chatId: 'chatA', ...session } });

test('physical devices outside the pool are rejected by every android_* tool; androidMcpAllowPhysical unlocks nothing', async (t) => {
  saveSettings({ ...loadSettings(), androidMcpAllowPhysical: true });
  t.after(() => { const { androidMcpAllowPhysical: _drop, ...rest } = loadSettings(); saveSettings(rest); });
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'android-mcp-pool-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  fs.writeFileSync(path.join(workspace, 'app.apk'), 'apk');
  const { tools, calls } = fixture();
  const devices = await invoke(tools.android_devices, {});
  assert.deepEqual(devices.structuredContent.devices.map((d) => d.serial), ['emulator-5554', POOL, PERSONAL]);
  assert.deepEqual(devices.structuredContent.running, [{ serial: 'emulator-5554' }]);
  const perTool = {
    android_screenshot: {}, android_tap: { x: 1, y: 1 }, android_swipe: { x1: 0, y1: 0, x2: 1, y2: 1, duration_ms: 10 }, android_key: { code: 4 },
    android_text: { text: 'hi' }, android_install: { apk: 'app.apk' }, android_launch: { package: 'com.example.app' }, android_stop_app: { package: 'com.example.app' },
    android_logcat: {}, android_lease: { minutes: 5 },
  };
  for (const serial of ['usb123', 'emulator-invalid', FOREIGN]) {
    for (const [name, args] of Object.entries(perTool)) {
      await assert.rejects(() => invoke(tools[name], { serial, ...args }, { workspaceFolder: name === 'android_install' ? workspace : WS }), { code: 'device-not-in-pool' }, `${name} ${serial}`);
    }
  }
  assert.equal(calls.length, 0);
  await invoke(tools.android_tap, { serial: POOL, x: 1, y: 1 });
  assert.deepEqual(calls[0], ['-s', POOL, 'shell', 'input', 'tap', '1', '1']);
});

test('personal devices need a human-release window that expires; human use blocks; emulator is allowed', async () => {
  let time = 1_000_000, state = 'free';
  const { tools, fleet, ids, calls } = fixture({}, null, { now: () => time, use: () => ({ state, reason: 't' }) });
  await assert.rejects(() => invoke(tools.android_tap, { serial: PERSONAL, x: 1, y: 1 }), { code: 'device-not-released' });
  fleet.openRelease(ids.personal, 10, { workspace: WS });
  await invoke(tools.android_tap, { serial: PERSONAL, x: 1, y: 1 });
  time += 10 * 60 * 1000;
  await assert.rejects(() => invoke(tools.android_screenshot, { serial: PERSONAL }), { code: 'device-not-released' });
  state = 'busy';
  await assert.rejects(() => invoke(tools.android_tap, { serial: POOL, x: 1, y: 1 }), { code: 'device-in-human-use' });
  state = 'locked';
  await assert.rejects(() => invoke(tools.android_tap, { serial: POOL, x: 1, y: 1 }), { code: 'device-locked' });
  state = 'unknown';
  await assert.rejects(() => invoke(tools.android_logcat, { serial: POOL }), { code: 'device-in-human-use' });
  await invoke(tools.android_tap, { serial: 'emulator-5554', x: 2, y: 2 });
  assert.deepEqual(calls.map((c) => c[1]), [PERSONAL, 'emulator-5554']);
});

test('android_lease and android_install succeed when a pool phone is busy or locked, while interactive tools still block', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'android-mcp-bg-install-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  fs.writeFileSync(path.join(workspace, 'app.apk'), 'apk');
  let state = 'busy';
  const { tools, calls } = fixture({}, null, { use: () => ({ state, reason: 'foreground-app', foreground: 'com.android.chrome' }) });
  const session = { workspaceFolder: workspace };

  // Unreleased personal phone is still rejected for both lease and install.
  await assert.rejects(() => invoke(tools.android_lease, { serial: PERSONAL, minutes: 5 }, session), { code: 'device-not-released' });
  await assert.rejects(() => invoke(tools.android_install, { serial: PERSONAL, apk: 'app.apk' }, session), { code: 'device-not-released' });

  // Pool phone allows background lease + install while busy or locked, but blocks interactive tap.
  for (const nextState of ['busy', 'locked', 'unknown']) {
    state = nextState;
    await invoke(tools.android_lease, { serial: POOL, minutes: 5 }, session);
    await invoke(tools.android_install, { serial: POOL, apk: 'app.apk' }, session);
    await assert.rejects(() => invoke(tools.android_tap, { serial: POOL, x: 1, y: 1 }, session), { code: nextState === 'locked' ? 'device-locked' : 'device-in-human-use' });
  }
  assert.equal(calls.filter((c) => c.includes('install')).length, 3);
});

test('install needs an own lease; a second owner gets device-busy; launched package counts as tested', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'android-mcp-lease-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const apk = path.join(workspace, 'app.apk'); fs.writeFileSync(apk, 'apk');
  const { tools, calls, leases, classifications } = fixture();
  const session = { workspaceFolder: workspace };
  await assert.rejects(() => invoke(tools.android_install, { serial: POOL, apk: 'app.apk' }, session), { code: 'lease-required' });
  assert.equal(calls.length, 0);
  const lease = await invoke(tools.android_lease, { serial: POOL, minutes: 30 });
  assert.equal(lease.structuredContent.ownerType, 'mcp');
  await assert.rejects(() => invoke(tools.android_lease, { serial: POOL, minutes: 31 }), { code: 'invalid-lease-minutes' });
  await invoke(tools.android_install, { serial: POOL, apk: 'app.apk' }, session);
  assert.deepEqual(calls.at(-1), ['-s', POOL, 'install', '-r', apk]);
  await assert.rejects(() => invoke(tools.android_tap, { serial: POOL, x: 1, y: 1 }, { chatId: 'chatB' }), (err) => err.code === 'device-busy' && err.ownerType === 'mcp');
  await invoke(tools.android_launch, { serial: POOL, package: 'com.example.app' });
  await invoke(tools.android_tap, { serial: POOL, x: 1, y: 1 });
  assert.deepEqual(classifications.at(-1), { serial: POOL, allow: ['com.example.app'] });
  assert.equal((await invoke(tools.android_lease, { serial: POOL, release: true })).structuredContent.released, true);
  assert.equal(leases.get(POOL), null);
  // A package launched by another chat is not "tested" for this one.
  await invoke(tools.android_tap, { serial: POOL, x: 1, y: 1 }, { chatId: 'chatB' });
  assert.deepEqual(classifications.at(-1), { serial: POOL, allow: [] });
  // A runner lease also blocks MCP changes and is reported only by type.
  leases.acquire(POOL, 'test-run:run1');
  await assert.rejects(() => invoke(tools.android_key, { serial: POOL, code: 4 }), (err) => err.code === 'device-busy' && err.ownerType === 'test-run');
  const fleetView = await invoke(tools.android_fleet, {});
  const row = fleetView.structuredContent.devices.find((d) => d.serial === POOL);
  assert.deepEqual(Object.keys(row.lease).sort(), ['expiresAt', 'ownerType']);
  assert.equal(row.use.state, 'free');
  assert.equal(fleetView.structuredContent.devices.find((d) => d.serial === 'usb123').kind, 'unregistered');
});

test('tool calls after android_lease keep its 30 min expiry; install gets the long adb timeout', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'android-mcp-keep-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  fs.writeFileSync(path.join(workspace, 'app.apk'), 'apk');
  const opts = [];
  const { tools, leases } = fixture({}, async (_file, args, o) => { opts.push({ args, timeout: o.timeout }); return Buffer.from('Success'); });
  const lease = await invoke(tools.android_lease, { serial: POOL, minutes: 30 });
  const expiresAt = lease.structuredContent.expiresAt;
  assert.ok(Date.parse(expiresAt) - Date.now() > 29 * 60 * 1000);
  await invoke(tools.android_tap, { serial: POOL, x: 1, y: 1 });
  await invoke(tools.android_launch, { serial: POOL, package: 'com.example.app' });
  await invoke(tools.android_screenshot, { serial: POOL });
  await invoke(tools.android_install, { serial: POOL, apk: 'app.apk' }, { workspaceFolder: workspace });
  assert.equal(leases.get(POOL).expiresAt, expiresAt);
  const fleetRow = (await invoke(tools.android_fleet, {})).structuredContent.devices.find((d) => d.serial === POOL);
  assert.equal(fleetRow.lease.expiresAt, expiresAt);
  const { ANDROID_INSTALL_TIMEOUT_MS } = await import('../lib/mcp/mcp-tool-names.js');
  assert.equal(opts.find((o) => o.args.includes('install')).timeout, ANDROID_INSTALL_TIMEOUT_MS);
});

test('APK install rejects traversal and symlinks escaping the chat workspace', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'android-mcp-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'android-outside-'));
  t.after(() => { fs.rmSync(workspace, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(outside, 'app.apk'), 'apk');
  fs.symlinkSync(path.join(outside, 'app.apk'), path.join(workspace, 'escape.apk'));
  const { tools, calls } = fixture();
  const session = { workspaceFolder: workspace };
  const traversal = path.relative(workspace, path.join(outside, 'app.apk'));
  await assert.rejects(() => invoke(tools.android_install, { serial: 'emulator-5554', apk: traversal }, session), /apk-outside-workspace/);
  await assert.rejects(() => invoke(tools.android_install, { serial: 'emulator-5554', apk: 'escape.apk' }, session), /apk-outside-workspace/);
  assert.equal(calls.length, 0);
});

test('APK install validates an active emulator without running an empty adb command', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'android-mcp-install-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const apk = path.join(workspace, 'app.apk');
  fs.writeFileSync(apk, 'apk');
  const calls = [];
  const runner = async (_file, args) => {
    calls.push(args);
    if (args.length === 2) throw new Error('adb command is required');
    return Buffer.from('Success');
  };
  const { tools } = fixture({}, runner);
  await invoke(tools.android_lease, { serial: 'emulator-5554', minutes: 5 });
  const result = await invoke(tools.android_install, { serial: 'emulator-5554', apk: 'app.apk' }, { workspaceFolder: workspace });
  assert.equal(result.structuredContent.installed, true);
  assert.deepEqual(calls, [['-s', 'emulator-5554', 'install', '-r', apk]]);
});

test('permanent human release unlocks a personal device for MCP tools and no MCP tool can grant releases', async () => {
  const { tools, fleet, ids } = fixture();
  // `android_release` only releases this chat's emulator allocation lease; no MCP tool can open a human-release window on a personal phone.
  assert.deepEqual(Object.keys(tools).filter((name) => /release/i.test(name)), ['android_release']);
  await assert.rejects(() => invoke(tools.android_release, { serial: PERSONAL }), { code: 'invalid-serial' });
  assert.equal(fleet.isReleased(ids.personal), false);
  fleet.openRelease(ids.personal, { permanent: true }, { workspace: WS });
  await invoke(tools.android_tap, { serial: PERSONAL, x: 3, y: 4 });
  const row = (await invoke(tools.android_fleet, {})).structuredContent.devices.find((d) => d.serial === PERSONAL);
  assert.equal(row.releasePermanent, true);
  assert.equal(row.releaseUntil, null);
  fleet.closeRelease(ids.personal, { workspace: WS });
  await assert.rejects(() => invoke(tools.android_tap, { serial: PERSONAL, x: 3, y: 4 }), { code: 'device-not-released' });
});

test('package names and logcat line count are validated before execution', async () => {
  const { tools, calls } = fixture();
  await assert.rejects(() => invoke(tools.android_launch, { serial: 'emulator-5554', package: 'com.example;id' }), /invalid-package/);
  await assert.rejects(() => invoke(tools.android_logcat, { serial: 'emulator-5554', lines: 501 }), /invalid-lines/);
  assert.equal(calls.length, 0);
  const result = await invoke(tools.android_logcat, { serial: 'emulator-5554', lines: 5 });
  assert.equal(result.structuredContent.lines, 1);
});

test('screenshot returns a temporary PNG path and valid app launch uses fixed adb arguments', async (t) => {
  const { tools, calls } = fixture();
  const screenshot = await invoke(tools.android_screenshot, { serial: 'emulator-5554' }, { chatId: 'android-mcp-test' });
  assert.equal(screenshot.structuredContent.width, 100);
  assert.equal(screenshot.structuredContent.height, 200);
  assert.equal(fs.readFileSync(screenshot.structuredContent.path).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  t.after(() => fs.rmSync(path.dirname(screenshot.structuredContent.path), { recursive: true, force: true }));
  await invoke(tools.android_launch, { serial: 'emulator-5554', package: 'com.example.app' });
  assert.ok(calls.some((args) => args.includes('monkey') && args.includes('com.example.app')));
});

test('APK path must have the suffix and resolve to a file', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'android-mcp-size-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  fs.writeFileSync(path.join(workspace, 'not-apk.txt'), 'x');
  const { tools } = fixture();
  await assert.rejects(() => invoke(tools.android_install, { serial: 'emulator-5554', apk: 'not-apk.txt' }, { workspaceFolder: workspace }), /invalid-apk-path/);
});

test('android_connect connects pool phones only and reports addresses', async () => {
  const { tools, ids } = fixture({}, null, { fleetRunner: async (_file, args) => Buffer.from(args[0] === 'connect' ? `connected to ${args[1]}` : '') });
  const all = await invoke(tools.android_connect, {});
  assert.deepEqual(all.structuredContent.devices.map((d) => [d.id, d.state]).sort(), [[ids.pool, 'connected'], [ids.personal, 'connected']].sort());
  assert.deepEqual(all.structuredContent.devices[0].addresses, []);
  const one = await invoke(tools.android_connect, { id: ids.pool });
  assert.equal(one.structuredContent.devices.length, 1);
  await assert.rejects(() => invoke(tools.android_connect, { id: ids.foreign }), { code: 'device-not-found' });
});

test('MCP tools and panel routes default to one shared emulator registry', async () => {
  const { getAndroidEmulatorService, setAndroidEmulatorService } = await import('../lib/android/emulator.js');
  const calls = [];
  const fake = { status: async () => ({ avds: [], running: [] }), start: async (avd) => { calls.push(['start', avd]); return { avd, serial: 'emulator-5554', port: 5554 }; }, stop: async (serial) => ({ serial, stopped: true }) };
  setAndroidEmulatorService(fake);
  try {
    assert.equal(getAndroidEmulatorService(), fake);
    const tools = Object.fromEntries(createAndroidMcpTools({ service: { list: async () => [] }, policy: {}, fleet: {}, leases: {} }).map((tool) => [tool.name, tool]));
    await tools.android_emu_start.handler({ avd: 'Pixel' }, {});
    assert.deepEqual(calls, [['start', 'Pixel']]);
  } finally { setAndroidEmulatorService(null); }
});

test('MCP inputs stop during human control and require a post-release screenshot before resuming', async () => {
  const { tools, leases, calls } = fixture();
  leases.acquire(POOL, 'live:human');
  await assert.rejects(invoke(tools.android_key, { serial: POOL, code: 4 }));
  assert.equal(calls.length, 0);
  await invoke(tools.android_screenshot, { serial: POOL });
  leases.release(POOL, 'live:human');
  await invoke(tools.android_lease, { serial: POOL });
  await assert.rejects(invoke(tools.android_key, { serial: POOL, code: 4 }), { code: 'state-verification-required' });
  assert.equal(calls.length, 0);
  await invoke(tools.android_screenshot, { serial: POOL });
  await invoke(tools.android_key, { serial: POOL, code: 4 });
  assert.deepEqual(calls, [['-s', POOL, 'shell', 'input', 'keyevent', '4']]);
});

test('MCP input queued behind another operation rechecks the lease before running', async () => {
  const { tools, leases, calls } = fixture();
  leases.acquire(POOL, 'mcp:chatA');
  let finish, enter;
  const ready = new Promise(resolve => { enter = resolve; });
  const operation = leases.withDeviceSlot(POOL, async () => { enter(); await new Promise(resolve => { finish = resolve; }); });
  await ready;
  const input = invoke(tools.android_key, { serial: POOL, code: 4 });
  const rejected = assert.rejects(input, { code: 'lease-lost' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(leases.stats().queued, 1);
  leases.release(POOL, 'mcp:chatA');
  finish(); await operation; await rejected;
  assert.equal(calls.length, 0);
});

test('same MCP owner reacquiring a lease cannot revive input from an older allocation', async () => {
  const { tools, leases, calls } = fixture();
  leases.acquire(POOL, 'mcp:chatA');
  let finish;
  const gate = new Promise(resolve => { finish = resolve; });
  const blockers = Array.from({ length: 8 }, () => leases.withDeviceSlot(null, () => gate));
  const input = invoke(tools.android_key, { serial: POOL, code: 4 });
  const rejected = assert.rejects(input, { code: 'lease-lost' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(leases.stats().queued, 1);
  leases.release(POOL, 'mcp:chatA');
  leases.acquire(POOL, 'mcp:chatA');
  finish(); await Promise.all(blockers); await rejected;
  assert.equal(calls.length, 0);
});

test('R1A1-F3: capture started during human control cannot verify state after release', async () => {
  let captured, finish;
  const started = new Promise(resolve => { captured = resolve; });
  const { tools, leases } = fixture({}, null, { capture: async () => { captured(); await new Promise(resolve => { finish = resolve; }); } });
  leases.acquire(POOL, 'live:human');
  const screenshot = invoke(tools.android_screenshot, { serial: POOL });
  await started;
  leases.release(POOL, 'live:human'); finish(); await screenshot;
  assert.throws(() => leases.assertStateVerified(POOL, 'mcp:chatA'), { code: 'state-verification-required' });
});

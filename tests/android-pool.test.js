import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import express from 'express';
import * as auth from '../lib/auth.js';
import { createAndroidEmulatorService, setAndroidEmulatorService } from '../lib/android/emulator.js';
import { createDeviceLeaseManager } from '../lib/android/device-lease.js';
import { createAndroidEmulatorPool, setAndroidEmulatorPool } from '../lib/android/pool.js';
import { createAndroidFleet } from '../lib/android/fleet.js';
import { createAndroidAccessPolicy } from '../lib/android/access-policy.js';
import { createAndroidLiveService } from '../lib/android/live.js';
import { createAndroidTestRunner } from '../lib/android/test-runner.js';
import { createAndroidTestHistory } from '../lib/android/test-history.js';
import { createAndroidTestConsent } from '../lib/android/test-consent.js';
import { registerAndroidRoutes } from '../lib/android/routes.js';
import { createAndroidMcpTools } from '../lib/mcp/builtin/android-tools.js';
import { createDevicesStore } from '../lib/devices/store.js';
import { createDevicesService } from '../lib/devices/service.js';
import { ANDROID_POOL_DEFAULTS, normalizeAndroidPoolSettings, validateAndroidPoolPatch } from '../lib/android/pool-settings.js';

const MIN = 60 * 1000;
const readyFs = { existsSync: () => true, accessSync: () => {} };
const flush = () => new Promise((r) => setImmediate(r));
const deferred = () => { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; };

function makePng(width = 100, height = 200) {
  const png = Buffer.alloc(33);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png);
  png.write('IHDR', 12);
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);
  return png;
}

function makeRawFrame(width = 2, height = 3) {
  const b = Buffer.alloc(12 + width * height * 4, 255);
  b.writeUInt32LE(width, 0);
  b.writeUInt32LE(height, 4);
  b.writeUInt32LE(1, 8);
  return b;
}

/** Deterministic fake timer harness driven purely by advancing virtual clock. */
function createClock(start = 1_700_000_000_000) {
  let time = start;
  let nextId = 1;
  const timers = new Map();
  const setTimeoutFn = (fn, ms) => {
    const id = nextId++;
    timers.set(id, { id, fn, at: time + Math.max(0, Number(ms) || 0) });
    return { id, unref() {} };
  };
  const clearTimeoutFn = (handle) => {
    if (handle && typeof handle === 'object') timers.delete(handle.id);
    else timers.delete(handle);
  };
  const advance = async (ms) => {
    time += ms;
    while (true) {
      const due = [...timers.values()].filter((t) => t.at <= time).sort((a, b) => a.at - b.at);
      if (!due.length) break;
      const next = due[0];
      timers.delete(next.id);
      next.fn();
      await flush();
    }
  };
  return {
    now: () => time,
    setNow: (v) => { time = v; },
    advance,
    setTimeoutFn,
    clearTimeoutFn,
    pendingTimers: () => timers.size,
  };
}

/**
 * Full deterministic harness with controlled clock, fake emulator processes,
 * fake ADB, persistent registry file, leases, fleet, policy, live, MCP tools and pool.
 */
// Both modes are explicit, so the run does not depend on the process environment.
const FLAG_MODES = [['off', {}], ['on', { CRETLI_GUI_USE_ENABLED: '1' }]];
const apkFacts = async () => ({ package: 'com.example.app', versionName: '1', versionCode: '1', minSdk: 24, nativeAbis: [], launchActivity: '.Main' });

function createHarness({
  avds = ['Pixel_A', 'Pixel_B'],
  poolSettings = ANDROID_POOL_DEFAULTS,
  registryFile = null,
  externalSerials = [],
  externalAvds = {},
  bootReadyByDefault = true,
  killGate = null,
  isChatAlive = null,
  liveRunnerOverride = null,
  clock = createClock(),
  starvationSkipLimit = 2,
  flagEnv = {},
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-android-pool-'));
  const regFile = registryFile || path.join(dir, 'android-emulators.json');
  const devicesFile = path.join(dir, 'devices.json');
  const adbCalls = [];
  const toolAdbCalls = [];
  const signals = [];
  let nextPid = 5000;
  let nextTicks = 1000;
  /** serial -> { avd, port, pid, startTicks, child, ready } */
  const liveProcs = new Map();
  const extSet = new Set(externalSerials);
  const extAvdMap = { ...externalAvds };
  const readyOverrides = new Map();

  const spawn = (_file, args) => {
    const avd = args[args.indexOf('-avd') + 1];
    const port = Number(args[args.indexOf('-port') + 1]);
    const serial = `emulator-${port}`;
    const pid = nextPid++;
    const startTicks = String(nextTicks++);
    const c = new EventEmitter();
    c.pid = pid;
    c.stdout = new EventEmitter();
    c.stderr = new EventEmitter();
    c.unref = () => {};
    liveProcs.set(serial, { avd, port, pid, startTicks, child: c, cmdline: ['/sdk/emulator/emulator', ...args], ready: bootReadyByDefault });
    return c;
  };

  const inspectProcess = (pid) => {
    for (const p of liveProcs.values()) {
      if (p.pid === pid) return { cmdline: p.cmdline, startTicks: p.startTicks };
    }
    return null;
  };

  const adbRunner = async (_file, args) => {
    adbCalls.push(args);
    if (args[0] === 'devices') {
      const lines = ['List of devices attached'];
      for (const serial of liveProcs.keys()) lines.push(`${serial}\tdevice`);
      for (const serial of extSet) lines.push(`${serial}\tdevice`);
      return Buffer.from(`${lines.join('\n')}\n`);
    }
    const serial = args[1];
    if (args.includes('emu') && args.includes('avd') && args.includes('name')) {
      const name = liveProcs.get(serial)?.avd || extAvdMap[serial] || '';
      return Buffer.from(`${name}\nOK\n`);
    }
    if (args.includes('sys.boot_completed')) {
      const isReady = readyOverrides.has(serial) ? readyOverrides.get(serial) : (liveProcs.get(serial)?.ready ?? true);
      return Buffer.from(isReady ? '1\n' : '0\n');
    }
    if (args.includes('pm') && args.includes('path')) {
      const isReady = readyOverrides.has(serial) ? readyOverrides.get(serial) : (liveProcs.get(serial)?.ready ?? true);
      return Buffer.from(isReady ? 'package:/system/framework/framework-res.apk\n' : '');
    }
    if (args.includes('emu') && args.includes('kill')) {
      if (killGate) await killGate(serial);
      const proc = liveProcs.get(serial);
      if (proc) {
        liveProcs.delete(serial);
        proc.child.emit('exit', 0);
      }
      return Buffer.from('OK\n');
    }
    if (args.includes('emu') && args.includes('rotate')) return Buffer.from('OK\n');
    if (args.includes('screencap')) return makeRawFrame();
    return Buffer.from('OK\n');
  };

  const kill = (pid, sig) => {
    signals.push([pid, sig]);
    for (const [serial, p] of liveProcs) {
      if (p.pid === pid) {
        liveProcs.delete(serial);
        p.child.emit('exit', 0);
      }
    }
  };

  let currentSettings = { ...poolSettings };
  const leases = createDeviceLeaseManager({ now: clock.now });
  const emulator = createAndroidEmulatorService({
    env: { ANDROID_HOME: '/sdk' },
    fsModule: readyFs,
    getAdbPath: () => '/sdk/platform-tools/adb',
    platform: 'linux',
    runner: async () => `${avds.join('\n')}\n`,
    adbRunner,
    spawn,
    kill,
    now: clock.now,
    registryFile: regFile,
    inspectProcess,
    findProcesses: () => [],
    getPoolSettings: () => currentSettings,
  });

  for (const avd of avds) if (!emulator.getAvdBinding(avd)) emulator.markAvdClean(avd);

  const pool = createAndroidEmulatorPool({
    emulator,
    leases,
    now: clock.now,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    sleepFn: async () => { await flush(); },
    readyPollMs: 1,
    autoSweep: false,
    starvationSkipLimit,
    isChatAlive,
  });

  const adbService = {
    async list() {
      const out = [];
      for (const [serial, p] of liveProcs) out.push({ serial, model: p.avd });
      for (const serial of extSet) out.push({ serial, model: extAvdMap[serial] || serial });
      return out;
    },
    async screenshot(serial) {
      toolAdbCalls.push(['screenshot', serial]);
      return makePng();
    },
  };

  const devices = createDevicesService({ store: createDevicesStore({ file: devicesFile }) });
  const fleet = createAndroidFleet({ devices, adbService, leases, emulator, now: clock.now, getAdbPath: () => 'adb', runner: adbRunner });
  const policy = createAndroidAccessPolicy({ fleet, classify: async () => ({ state: 'free', reason: 'test' }) });
  let liveRunner = liveRunnerOverride || (async (file, args, limits) => { toolAdbCalls.push(['live', ...args]); return adbRunner(file, args, limits); });
  const live = createAndroidLiveService({
    runner: (...args) => liveRunner(...args),
    getAdbPath: () => '/sdk/platform-tools/adb',
    encode: async () => Buffer.from('JPEG'),
    now: clock.now,
    leaseMs: 15_000,
    leases,
    emulator,
  });
  const mcpRunner = async (_file, args) => {
    toolAdbCalls.push(args);
    if (args.includes('pidof')) return Buffer.from('1234');
    if (args.includes('logcat')) return Buffer.from('log-line\n');
    return Buffer.from('Success');
  };
  const tools = Object.fromEntries(createAndroidMcpTools({
    service: adbService,
    emulator,
    pool,
    runner: mcpRunner,
    getAdbPath: () => '/sdk/platform-tools/adb',
    policy,
    fleet,
    leases,
    env: flagEnv,
    apkInfo: apkFacts,
  }).map((t) => [t.name, t]));

  const cleanup = () => {
    pool.dispose();
    live.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  };

  return {
    dir, regFile, clock, leases, emulator, pool, adbService, devices, fleet, policy, live, tools,
    adbCalls, toolAdbCalls, signals, liveProcs, extSet, extAvdMap, readyOverrides,
    setPoolSettings: (s) => { currentSettings = { ...currentSettings, ...s }; },
    inspectProcess,
    adbRunner,
    replaceManagedGeneration(serial) {
      const current = emulator.getManagedRecord(serial);
      assert.ok(current);
      const proc = liveProcs.get(serial);
      assert.ok(proc);
      proc.child.emit('exit', 0);
      extSet.add(serial);
    },
    removeManagedGeneration(serial) {
      const proc = liveProcs.get(serial);
      assert.ok(proc);
      proc.child.emit('exit', 0);
    },
    cleanup,
  };
}

test('pool settings defaults and validation enforce trial policy bounds', () => {
  const defaults = normalizeAndroidPoolSettings(null);
  assert.equal(defaults.maxEmulators, 2);
  assert.equal(defaults.minEmulators, 0);
  assert.equal(defaults.autoLeaseMinutes, 10);
  assert.equal(defaults.queueTimeoutMinutes, 5);
  assert.equal(defaults.idleShutdownMinutes, 30);
  assert.equal(defaults.autoLeaseMs, 10 * MIN);
  assert.equal(defaults.queueTimeoutMs, 5 * MIN);
  assert.equal(defaults.idleShutdownMs, 30 * MIN);

  assert.equal(validateAndroidPoolPatch({ maxEmulators: 3, minEmulators: 1 }, null).ok, true);
  assert.equal(validateAndroidPoolPatch({ maxEmulators: 1, minEmulators: 2 }, null).ok, false);
  assert.equal(validateAndroidPoolPatch({ autoLeaseMinutes: 31 }, null).ok, false);
  assert.equal(validateAndroidPoolPatch({ queueTimeoutMinutes: 0 }, null).ok, false);
  assert.equal(validateAndroidPoolPatch({ idleShutdownMinutes: 241 }, null).ok, false);
});

for (const [mode, flagEnv] of FLAG_MODES) test(`3a: android_acquire uses shared mcp:<chatId> lease, preserves 30 min android_lease, auto-renews own active ops, and keeps preview read-only [GUI Use ${mode}]`, async (t) => {
  const h = createHarness({ avds: ['Pixel_A'], flagEnv });
  t.after(h.cleanup);
  const wsA = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-a-'));
  t.after(() => fs.rmSync(wsA, { recursive: true, force: true }));
  fs.writeFileSync(path.join(wsA, 'app.apk'), 'apk');
  const invoke = (tool, args, chatId = 'chatA') => tool.handler(args, { session: { workspaceFolder: wsA, chatId, moduleId: 'app' } });

  // Acquire starts Pixel_A and acquires shared mcp:chatA lease (10 min default).
  const first = (await invoke(h.tools.android_acquire, { avd: 'Pixel_A' })).structuredContent;
  assert.equal(first.serial, 'emulator-5554');
  assert.equal(first.ownerType, 'mcp');
  assert.equal(first.started, true);
  assert.equal(first.ready, true);
  assert.equal(first.generation, 1);
  assert.ok(first.allocationId);
  assert.equal(h.leases.holds('emulator-5554', 'mcp:chatA'), true);
  assert.equal(Date.parse(first.expiresAt), h.clock.now() + 10 * MIN);

  // Install succeeds immediately because android_acquire uses the same device-lease.js reservation.
  const installed = (await invoke(h.tools.android_install, { serial: first.serial, apk: 'app.apk' })).structuredContent;
  assert.equal(installed.installed, true);

  // Idempotent repeat of the same target returns the same allocation without starting another emulator.
  const repeat = (await invoke(h.tools.android_acquire, { avd: 'Pixel_A' })).structuredContent;
  assert.equal(repeat.serial, first.serial);
  assert.equal(repeat.allocationId, first.allocationId);
  assert.equal(repeat.reused, true);
  assert.equal(repeat.started, false);

  // Own active operation after 6 min auto-renews the 10 min lease.
  await h.clock.advance(6 * MIN);
  await invoke(h.tools.android_tap, { serial: first.serial, x: 10, y: 20 });
  assert.equal(Date.parse(h.leases.get(first.serial).expiresAt), h.clock.now() + 10 * MIN);

  // Foreign preview (another chat in same project) leaves lease with chatA and never renews it.
  const expiryBeforeForeignPreview = h.leases.get(first.serial).expiresAt;
  await h.clock.advance(2 * MIN);
  await invoke(h.tools.android_screenshot, { serial: first.serial }, 'chatObserver');
  assert.equal(h.leases.get(first.serial).owner, 'mcp:chatA');
  assert.equal(h.leases.get(first.serial).expiresAt, expiryBeforeForeignPreview);

  // Explicit 30 min android_lease is NEVER shortened by android_acquire or subsequent active calls.
  const explicit = (await invoke(h.tools.android_lease, { serial: first.serial, minutes: 30 })).structuredContent;
  const expiry30 = explicit.expiresAt;
  assert.equal(Date.parse(expiry30), h.clock.now() + 30 * MIN);
  await h.clock.advance(5 * MIN);
  const afterRepeat = (await invoke(h.tools.android_acquire, { avd: 'Pixel_A', minutes: 10 })).structuredContent;
  assert.equal(afterRepeat.expiresAt, expiry30);
  await invoke(h.tools.android_tap, { serial: first.serial, x: 5, y: 5 });
  assert.equal(h.leases.get(first.serial).expiresAt, expiry30);

  // Separate test-run and live owners conflict cleanly with mcp lease.
  assert.throws(() => h.leases.acquire(first.serial, 'test-run:r1'), (err) => err.code === 'device-busy' && err.ownerType === 'mcp');
  await assert.rejects(() => h.live.start('browser-1', first.serial, 'medium', 'control', { workspace: wsA }), (err) => err.code === 'device-busy' && err.ownerType === 'mcp');
  // Observe live does not take or disturb chatA's lease.
  const obs = await h.live.start('browser-1', first.serial, 'medium', 'observe', { workspace: wsA });
  assert.equal(h.leases.get(first.serial).owner, 'mcp:chatA');
  h.live.stop('browser-1', obs.id, { workspace: wsA });
});

test('3a: selection order prefers module running -> free isolated -> start', async (t) => {
  const h = createHarness({ avds: ['Avd_ModA', 'Avd_Clean', 'Avd_Third'], poolSettings: { ...ANDROID_POOL_DEFAULTS, maxEmulators: 3 } });
  t.after(h.cleanup);
  const ws = '/projects/multi-mod';

  // Start a clean unbound managed instance and a module-specific instance, both unleased.
  const clean = await h.emulator.start('Avd_Clean', { poolManaged: true, cleanProfile: true });
  const modA = await h.emulator.start('Avd_ModA', { project: ws, moduleId: 'modA', poolManaged: true });

  // Request for modA prefers Tier 1 (running instance of modA).
  const r1 = await h.pool.acquire({ chatId: 'c1', workspace: ws, moduleId: 'modA' });
  assert.equal(r1.serial, modA.serial);
  assert.equal(r1.avd, 'Avd_ModA');

  // Request for modB prefers Tier 2 (free isolated clean instance) rather than starting Avd_Third.
  const r2 = await h.pool.acquire({ chatId: 'c2', workspace: ws, moduleId: 'modB' });
  assert.equal(r2.serial, clean.serial);
  assert.equal(r2.avd, 'Avd_Clean');
  assert.equal(r2.reused, true);
  assert.equal(r2.started, false);

  // Request for modC has no free compatible instance -> Tier 3 starts Avd_Third.
  const r3 = await h.pool.acquire({ chatId: 'c3', workspace: ws, moduleId: 'modC' });
  assert.equal(r3.avd, 'Avd_Third');
  assert.equal(r3.started, true);
});

test('3a: two chats on one AVD, FIFO order, queue position, cancellation, and 5-minute timeout', async (t) => {
  const h = createHarness({ avds: ['Pixel_One'] });
  t.after(h.cleanup);
  const ws = '/projects/queue-test';

  const a1 = await h.pool.acquire({ chatId: 'chat1', workspace: ws, avd: 'Pixel_One' });
  assert.equal(a1.serial, 'emulator-5554');

  // Enqueue chat2, chat3, chat4 in order.
  const p2 = h.pool.acquire({ chatId: 'chat2', workspace: ws, avd: 'Pixel_One', requestId: 'req-2' });
  const p3 = h.pool.acquire({ chatId: 'chat3', workspace: ws, avd: 'Pixel_One', requestId: 'req-3' });
  const p4 = h.pool.acquire({ chatId: 'chat4', workspace: ws, avd: 'Pixel_One', requestId: 'req-4' });
  const p3Reject = assert.rejects(p3, { code: 'acquire-cancelled' });
  const p4Reject = assert.rejects(p4, (err) => err.code === 'acquire-timeout' && err.status === 408);
  await flush();

  // Verify queue positions.
  const q2 = h.pool.getQueueStatus({ chatId: 'chat2', workspace: ws });
  const q4 = h.pool.getQueueStatus({ chatId: 'chat4', workspace: ws });
  assert.equal(q2.queueLength, 3);
  assert.equal(q2.queued[0].position, 1);
  assert.equal(q4.queued[0].position, 3);

  // Cancel chat3 while queued.
  const cancelled = h.pool.cancel({ requestId: 'req-3', chatId: 'chat3' });
  assert.deepEqual(cancelled, { cancelled: true, count: 1 });
  await p3Reject;

  // Advance 2 minutes and release chat1 -> chat2 gets the emulator in strict FIFO order.
  await h.clock.advance(2 * MIN);
  const rel1 = h.pool.release({ serial: a1.serial, chatId: 'chat1', workspace: ws, allocationId: a1.allocationId, generation: a1.generation });
  assert.equal(rel1.released, true);
  const a2 = await p2;
  assert.equal(a2.serial, a1.serial);
  assert.equal(a2.queued, true);
  assert.notEqual(a2.allocationId, a1.allocationId);

  // Advance another 3 minutes (chat4 has now waited 5 minutes total -> 5-minute queue timeout).
  await h.clock.advance(3 * MIN);
  await p4Reject;
});

test('Sonnet/F5: starvation never bypasses idle threshold', async (t) => {
  const h = createHarness({ avds: ['Pixel_A', 'Pixel_B'], poolSettings: { ...ANDROID_POOL_DEFAULTS, maxEmulators: 1 } });
  t.after(h.cleanup);
  const a = await h.pool.acquire({ chatId: 'a', workspace: '/a', avd: 'Pixel_A' });
  const waiting = h.pool.acquire({ chatId: 'b', workspace: '/b', avd: 'Pixel_B', timeoutMs: 40 * MIN });
  await flush();
  h.pool.release({ serial: a.serial, chatId: 'a', allocationId: a.allocationId, generation: a.generation });
  await h.clock.advance(30 * MIN - 1);
  await h.pool.pump();
  assert.equal(h.liveProcs.size, 1);
  assert.equal(h.liveProcs.get(a.serial).avd, 'Pixel_A');
  await h.clock.advance(1);
  await h.pool.sweep();
  assert.equal((await waiting).avd, 'Pixel_B');
});

test('3a: stale release, lease expiry, chat loss, and serial/generation reuse block further control', async (t) => {
  const h = createHarness({ avds: ['Pixel_A'] });
  t.after(h.cleanup);
  const ws = '/projects/reuse';
  const invoke = (tool, args, chatId) => tool.handler(args, { session: { workspaceFolder: ws, chatId } });

  // 1. Lease expiry blocks former owner from sending further control commands; late release does not harm new owner.
  const a1 = (await invoke(h.tools.android_acquire, { avd: 'Pixel_A', minutes: 10 }, 'chat1')).structuredContent;
  await h.clock.advance(10 * MIN);
  h.leases.sweepExpired();

  // Chat1 lost its lease -> tap is rejected with lease-lost BEFORE sending ADB input.
  const callsBefore = h.toolAdbCalls.length;
  await assert.rejects(() => invoke(h.tools.android_tap, { serial: a1.serial, x: 1, y: 1 }, 'chat1'), { code: 'lease-lost' });
  assert.equal(h.toolAdbCalls.length, callsBefore);

  // Chat2 acquires the same emulator with a new allocationId; chat1's late release with old allocationId does nothing.
  const a2 = (await invoke(h.tools.android_acquire, { avd: 'Pixel_A', minutes: 10 }, 'chat2')).structuredContent;
  assert.notEqual(a2.allocationId, a1.allocationId);
  const lateRel = (await invoke(h.tools.android_release, { serial: a1.serial, allocation_id: a1.allocationId, generation: a1.generation }, 'chat1')).structuredContent;
  assert.equal(lateRel.released, false);
  assert.equal(h.leases.holds(a2.serial, 'mcp:chat2'), true);

  // 2. Chat loss releases chat2's lease, wakes queued chat3, and blocks late commands from chat2.
  const p3 = h.pool.acquire({ chatId: 'chat3', workspace: ws, avd: 'Pixel_A' });
  await flush();
  const lost = h.pool.onChatLost('chat2');
  assert.deepEqual(lost.releasedSerials, [a2.serial]);
  const a3 = await p3;
  assert.equal(h.leases.holds(a3.serial, 'mcp:chat3'), true);
  await assert.rejects(() => invoke(h.tools.android_key, { serial: a2.serial, code: 4 }, 'chat2'), { code: 'lease-lost' });

  // 3. Serial reuse across emulator restart increments generation: stale generation release never disturbs generation 2.
  h.pool.release({ serial: a3.serial, chatId: 'chat3', workspace: ws, allocationId: a3.allocationId, generation: a3.generation });
  await h.emulator.stop(a3.serial, { workspace: ws });
  const gen2 = (await invoke(h.tools.android_acquire, { avd: 'Pixel_A' }, 'chat3')).structuredContent;
  assert.equal(gen2.serial, 'emulator-5554'); // reused serial!
  assert.equal(gen2.generation, 2);
  const wrongGenRel = (await invoke(h.tools.android_release, { serial: gen2.serial, allocation_id: gen2.allocationId, generation: 1 }, 'chat3')).structuredContent;
  assert.equal(wrongGenRel.released, false);
  assert.equal(wrongGenRel.reason, 'generation-mismatch');
  assert.equal(h.leases.holds(gen2.serial, 'mcp:chat3'), true);
});

for (const [mode, flagEnv] of FLAG_MODES) test(`isolation: foreign project knowing serial is blocked across REST, MCP, Live and test runner after release AND after restart [GUI Use ${mode}]`, async (t) => {
  const wsA = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-iso-a-'));
  const wsB = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-iso-b-'));
  t.after(() => {
    fs.rmSync(wsA, { recursive: true, force: true });
    fs.rmSync(wsB, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(wsB, 'app.apk'), 'apk');

  // Include one external emulator (emulator-5560) to prove external emulators keep existing rules!
  const h = createHarness({ avds: ['Pixel_A', 'Pixel_B'], externalSerials: ['emulator-5560'], externalAvds: { 'emulator-5560': 'Ext_AVD' }, flagEnv });
  t.after(h.cleanup);

  // Project A acquires Pixel_A on emulator-5554, then releases its lease.
  const acquired = await h.pool.acquire({ chatId: 'chatA', workspace: wsA, avd: 'Pixel_A' });
  assert.equal(acquired.serial, 'emulator-5554');
  h.pool.release({ serial: acquired.serial, chatId: 'chatA', workspace: wsA, allocationId: acquired.allocationId, generation: acquired.generation });
  assert.equal(h.leases.get('emulator-5554'), null);

  async function verifyForeignBlocked(env, label) {
    const invokeB = (tool, args) => tool.handler(args, { session: { workspaceFolder: wsB, chatId: 'chatB' } });
    env.toolAdbCalls.length = 0;

    // MCP discovery hides Project A's managed emulator while keeping external emulator-5560.
    const devRes = (await invokeB(env.tools.android_devices, {})).structuredContent;
    assert.ok(!devRes.devices.some((d) => d.serial === 'emulator-5554'), `${label}: android_devices devices`);
    assert.ok(!devRes.running.some((d) => d.serial === 'emulator-5554'), `${label}: android_devices running`);
    assert.ok(devRes.devices.some((d) => d.serial === 'emulator-5560'), `${label}: external emulator kept`);
    assert.ok(!JSON.stringify(devRes).includes(wsA), `${label}: no owner leak in android_devices`);

    const fleetRes = (await invokeB(env.tools.android_fleet, {})).structuredContent;
    assert.ok(!fleetRes.devices.some((d) => d.serial === 'emulator-5554'), `${label}: android_fleet hides foreign managed`);
    assert.ok(fleetRes.devices.some((d) => d.serial === 'emulator-5560'), `${label}: android_fleet keeps external`);

    // MCP serial-addressed tools all reject BEFORE any ADB call and NEVER reveal wsA.
    for (const [name, args] of [
      ['android_screenshot', { serial: 'emulator-5554' }],
      ['android_logcat', { serial: 'emulator-5554' }],
      ['android_tap', { serial: 'emulator-5554', x: 1, y: 1 }],
      ['android_install', { serial: 'emulator-5554', apk: 'app.apk' }],
      ['android_lease', { serial: 'emulator-5554', minutes: 5 }],
      ['android_emu_stop', { serial: 'emulator-5554' }],
      ['android_acquire', { avd: 'Pixel_A' }],
    ]) {
      await assert.rejects(
        () => invokeB(env.tools[name], args),
        (err) => err.code === 'device-not-in-pool' && err.status === 403 && !String(err.message).includes(wsA) && !err.otherWorkspace,
        `${label}: MCP ${name}`,
      );
    }

    // Live (both control and observe) rejects BEFORE ADB/screencap.
    for (const mode of ['control', 'observe']) {
      await assert.rejects(
        () => env.live.start('owner-b', 'emulator-5554', 'medium', mode, { workspace: wsB }),
        (err) => err.code === 'device-not-in-pool' && err.status === 403 && !String(err.message).includes(wsA),
        `${label}: Live ${mode}`,
      );
    }

    // REST routes (status, active, screenshot, stop, rotate, pin, live/start).
    assert.equal(auth.setPassword('iso-test-pass').ok, true);
    const token = auth.createSession();
    const csrf = auth.getCsrfTokenForSessionToken(token);
    const app = express();
    app.use(express.json());
    registerAndroidRoutes(app, {
      readSettings: () => ({}),
      service: env.adbService,
      emulatorService: env.emulator,
      pool: env.pool,
      liveService: env.live,
      fleet: env.fleet,
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    try {
      const base = `http://127.0.0.1:${server.address().port}/api/devices/android/`;
      const q = `?workspaceFolder=${encodeURIComponent(wsB)}`;
      const headers = { cookie: `cr_session=${token}`, [auth.AUTH_CSRF_HEADER]: csrf, 'content-type': 'application/json' };
      const st = await (await fetch(`${base}emulator/status${q}`, { headers })).json();
      assert.ok(!st.running.some((r) => r.serial === 'emulator-5554'), `${label}: REST emulator/status`);
      const act = await (await fetch(`${base}active${q}`, { headers })).json();
      assert.ok(!act.devices.some((d) => d.serial === 'emulator-5554'), `${label}: REST active`);
      assert.ok(act.devices.some((d) => d.serial === 'emulator-5560'), `${label}: REST active keeps external`);
      for (const [route, body] of [
        ['screenshot', { serial: 'emulator-5554' }],
        ['emulator/stop', { serial: 'emulator-5554' }],
        ['emulator/rotate', { serial: 'emulator-5554' }],
        ['emulator/pin', { serial: 'emulator-5554', pinned: true }],
        ['live/start', { serial: 'emulator-5554', mode: 'observe' }],
      ]) {
        const resp = await fetch(`${base}${route}${q}`, { method: 'POST', headers, body: JSON.stringify(body) });
        assert.equal(resp.status, 403, `${label}: REST ${route} status`);
        const json = await resp.json();
        assert.equal(json.error, 'device-not-in-pool', `${label}: REST ${route} code`);
        assert.ok(!JSON.stringify(json).includes(wsA), `${label}: REST ${route} no owner leak`);
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }

    // Zero ADB reads/screenshots/commands ever reached emulator-5554 for Project B!
    assert.equal(env.toolAdbCalls.length, 0, `${label}: zero ADB calls on foreign managed emulator`);

    // Test runner: pool skips foreign managed emulator (keeping external) and explicit serial rejects before getprop!
    const runnerCalls = [];
    const runner = createAndroidTestRunner({
      toolCheck: async () => ({ jdk: { ok: true } }),
      fleet: env.fleet,
      policy: env.policy,
      leases: env.leases,
      emulator: env.emulator,
      history: createAndroidTestHistory({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'runner-iso-')) }),
      consent: createAndroidTestConsent(),
      runBuild: async () => ({ code: 0, output: 'ok' }),
      apkInfo: async () => ({ package: 'com.example.b', versionName: '1', versionCode: 1, minSdk: 24, launchActivity: '.Main', nativeAbis: [] }),
      loadConfig: async (workspace) => ({
        workspace,
        relativePath: '.cretli/android-test.json',
        hash: 'h1',
        config: {
          build: { commands: [['true']], timeoutMs: 10_000 },
          apks: { app: 'app.apk', package: 'com.example.b' },
          keepAwake: false,
          disableAnimations: false,
          demoMode: false,
          clearData: false,
          record: false,
          restoreAccessibility: [],
          suites: { s: { type: 'flow', steps: [{ action: 'manual', reason: 'stop' }], timeoutMs: 10_000 } },
        },
      }),
      runner: async (_file, args) => {
        runnerCalls.push(args);
        if (args.includes('getprop')) return Buffer.from('[ro.build.version.sdk]: [34]\n[ro.product.cpu.abilist]: [x86_64]\n');
        return Buffer.from('Success');
      },
      getAdbPath: () => 'adb',
      env: flagEnv,
    });
    const runExplicit = await runner.start({ workspace: wsB, suite: 's', devices: ['emulator-5554'], source: 'rest', consentHash: 'h1' });
    const doneExplicit = await runExplicit.done;
    assert.equal(doneExplicit.devices[0].status, 'rejected');
    assert.equal(doneExplicit.devices[0].reason, 'device-not-found');
    assert.ok(!runnerCalls.some((c) => c.includes('emulator-5554')), `${label}: runner never touched foreign serial`);

    const runPool = await runner.start({ workspace: wsB, suite: 's', devices: 'pool', source: 'rest', consentHash: 'h1' });
    const donePool = await runPool.done;
    assert.ok(!donePool.devices.some((d) => d.serial === 'emulator-5554'), `${label}: pool excluded foreign managed`);
    assert.ok(donePool.devices.some((d) => d.serial === 'emulator-5560'), `${label}: pool kept external emulator`);
  }

  // Verify immediately after release.
  await verifyForeignBlocked(h, 'after-release');

  // Simulate server restart: brand new emulator service, pool, fleet, policy, live and MCP tools reading the persisted registry!
  const leases2 = createDeviceLeaseManager({ now: h.clock.now });
  const emulator2 = createAndroidEmulatorService({
    env: { ANDROID_HOME: '/sdk' },
    fsModule: readyFs,
    getAdbPath: () => '/sdk/platform-tools/adb',
    platform: 'linux',
    runner: async () => 'Pixel_A\nPixel_B\n',
    adbRunner: h.adbRunner,
    inspectProcess: h.inspectProcess,
    findProcesses: () => [],
    now: h.clock.now,
    registryFile: h.regFile,
  });
  const pool2 = createAndroidEmulatorPool({ emulator: emulator2, leases: leases2, now: h.clock.now, autoSweep: false, sleepFn: async () => { await flush(); } });
  const fleet2 = createAndroidFleet({ devices: h.devices, adbService: h.adbService, leases: leases2, emulator: emulator2, now: h.clock.now, getAdbPath: () => 'adb', runner: h.adbRunner });
  const policy2 = createAndroidAccessPolicy({ fleet: fleet2, classify: async () => ({ state: 'free', reason: 'test' }) });
  const toolAdbCalls2 = [];
  const live2 = createAndroidLiveService({
    runner: async (f, a, l) => { toolAdbCalls2.push(a); return h.adbRunner(f, a, l); },
    getAdbPath: () => '/sdk/platform-tools/adb',
    encode: async () => Buffer.from('JPEG'),
    now: h.clock.now,
    leases: leases2,
    emulator: emulator2,
  });
  const tools2 = Object.fromEntries(createAndroidMcpTools({
    service: { ...h.adbService, screenshot: async (s) => { toolAdbCalls2.push(['screenshot', s]); return makePng(); } },
    emulator: emulator2,
    pool: pool2,
    runner: async (_f, a) => { toolAdbCalls2.push(a); return Buffer.from('ok'); },
    getAdbPath: () => '/sdk/platform-tools/adb',
    policy: policy2,
    fleet: fleet2,
    leases: leases2,
    env: flagEnv,
    apkInfo: apkFacts,
  }).map((x) => [x.name, x]));
  t.after(() => { pool2.dispose(); live2.dispose(); });

  await verifyForeignBlocked({
    emulator: emulator2, pool: pool2, fleet: fleet2, policy: policy2, live: live2,
    tools: tools2, leases: leases2, adbService: h.adbService, toolAdbCalls: toolAdbCalls2,
  }, 'after-restart');

  // Even after emulator-5554 is stopped, dirty Pixel_A cannot be moved to Project B; Project B can use separate AVD Pixel_B or verified clean Pixel_A.
  await emulator2.stop('emulator-5554', { workspace: wsA });
  await assert.rejects(() => emulator2.start('Pixel_A', { project: wsB, poolManaged: true }), { code: 'device-not-in-pool', status: 403 });
  // Marking Pixel_A verified clean allows safe reassignment.
  emulator2.markAvdClean('Pixel_A');
  assert.equal(emulator2.isAvdAllowedForProject('Pixel_A', wsB, { cleanProfile: true }).allowed, true);
});

test('isolation & 3b: uncertain assignment blocks both access and automatic idle shutdown', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-uncertain-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const regFile = path.join(dir, 'corrupt.json');
  fs.writeFileSync(regFile, '{ not valid json');

  const h = createHarness({ registryFile: regFile, externalSerials: ['emulator-5554'] });
  t.after(h.cleanup);
  assert.equal(h.emulator.isRegistryUncertain(), true);
  assert.throws(() => h.emulator.assertAccessible('emulator-5554', { workspace: '/projects/a' }), { code: 'emulator-assignment-uncertain', status: 403 });
  await assert.rejects(() => h.pool.acquire({ chatId: 'c1', workspace: '/projects/a' }), { code: 'emulator-assignment-uncertain' });

  // Also test per-record uncertain assignment (conflicting avdBinding) blocking both access and idle shutdown.
  const regFile2 = path.join(dir, 'conflict.json');
  const proc = { cmdline: ['/sdk/emulator/emulator', '-avd', 'Pixel_A', '-port', '5554'], startTicks: '100' };
  fs.writeFileSync(regFile2, JSON.stringify({
    version: 2,
    nextGeneration: 2,
    records: [{ serial: 'emulator-5554', avd: 'Pixel_A', port: 5554, pid: 7001, startTicks: '100', startedAt: 1000, sessionId: 'old', generation: 1, project: '/projects/a', poolManaged: true }],
    avdBindings: { Pixel_A: { project: '/projects/b', dirty: true, cleanVerified: false, updatedAt: 1000 } },
  }));
  const kills = [];
  const clock = createClock(1000 + 60 * MIN);
  const emu = createAndroidEmulatorService({
    env: { ANDROID_HOME: '/sdk' },
    fsModule: readyFs,
    getAdbPath: () => 'adb',
    runner: async () => 'Pixel_A\n',
    adbRunner: async (_f, args) => { kills.push(args); return Buffer.from('List of devices attached\nemulator-5554\tdevice\n'); },
    inspectProcess: (pid) => (pid === 7001 ? proc : null),
    findProcesses: () => [],
    now: clock.now,
    registryFile: regFile2,
  });
  assert.throws(() => emu.assertAccessible('emulator-5554', { workspace: '/projects/a' }), { code: 'emulator-assignment-uncertain', status: 403 });
  const swept = await emu.sweepIdle({ leases: createDeviceLeaseManager({ now: clock.now }) });
  assert.deepEqual(swept.closed, []);
  assert.equal(swept.skipped[0].reason, 'assignment-uncertain');
  assert.ok(!kills.some((a) => a.includes('kill')));
});

test('3b: 30-minute idle boundary, status polling does not extend life, pin and Live observe protect process, external untouched', async (t) => {
  const h = createHarness({
    avds: ['Pixel_A', 'Pixel_B'],
    poolSettings: { ...ANDROID_POOL_DEFAULTS, maxEmulators: 3 },
    externalSerials: ['emulator-5560'],
    externalAvds: { 'emulator-5560': 'Ext_AVD' },
  });
  t.after(h.cleanup);
  const ws = '/projects/idle-test';

  const a = await h.pool.acquire({ chatId: 'c1', workspace: ws, avd: 'Pixel_A' });
  const b = await h.pool.acquire({ chatId: 'c2', workspace: ws, avd: 'Pixel_B' });

  // Pin Pixel_B: pin protects process, does NOT grant or hold control lease.
  h.emulator.pin(b.serial, true, { workspace: ws });
  h.pool.release({ serial: b.serial, chatId: 'c2', workspace: ws, allocationId: b.allocationId, generation: b.generation });
  assert.equal(h.leases.get(b.serial), null);

  // Release Pixel_A at t + 5 min; idle counts from this release time.
  await h.clock.advance(5 * MIN);
  h.pool.release({ serial: a.serial, chatId: 'c1', workspace: ws, allocationId: a.allocationId, generation: a.generation });

  // Poll status & fleet at +20 min and +29 min -> must NEVER extend lifetime!
  await h.clock.advance(20 * MIN);
  await h.emulator.status({ workspace: ws });
  await h.tools.android_devices.handler({}, { session: { workspaceFolder: ws, chatId: 'c1' } });
  await h.tools.android_fleet.handler({}, { session: { workspaceFolder: ws, chatId: 'c1' } });

  // Just before 30 min boundary (29 min 59.999 s after release): Pixel_A still alive!
  await h.clock.advance(10 * MIN - 1);
  const beforeBoundary = await h.pool.sweep();
  assert.deepEqual(beforeBoundary.idleClosed, []);
  assert.ok(h.emulator.getManagedRecord(a.serial));

  // Open Live observe session (takes NO lease) right before boundary -> protects Pixel_A past 30 min!
  const obs = await h.live.start('browser-1', a.serial, 'low', 'observe', { workspace: ws });
  assert.equal(h.leases.get(a.serial), null);
  await h.clock.advance(10_000); // now 9.999 s past the 30 min idle boundary, while Live observe is active
  const duringLive = await h.pool.sweep();
  assert.deepEqual(duringLive.idleClosed, []);
  assert.ok(h.emulator.getManagedRecord(a.serial));

  // Close Live observe -> idle timer resets to close time!
  h.live.stop('browser-1', obs.id, { workspace: ws });
  await h.clock.advance(30 * MIN - 1);
  assert.deepEqual((await h.pool.sweep()).idleClosed, []);
  assert.ok(h.emulator.getManagedRecord(a.serial));

  // Cross exact 30 min boundary (+1 ms) -> ONLY managed unpinned Pixel_A closes!
  // Pinned Pixel_B and external emulator-5560 stay untouched!
  await h.clock.advance(1);
  const atBoundary = await h.pool.sweep();
  assert.equal(atBoundary.idleClosed.length, 1);
  assert.equal(atBoundary.idleClosed[0].serial, a.serial);
  assert.equal(h.emulator.getManagedRecord(a.serial), null);
  assert.ok(h.emulator.getManagedRecord(b.serial), 'pinned instance stays alive');
  assert.ok(h.extSet.has('emulator-5560'), 'external emulator stays untouched');
  assert.ok(!h.adbCalls.some((args) => args.includes('emulator-5560') && args.includes('kill')));
});

test('3b: acquire vs closing race yields only the two safe outcomes (acquire wins OR closing wins and client gets new ready instance)', async (t) => {
  // Outcome 1: acquire wins just before idle close checks.
  {
    const h = createHarness({ avds: ['Pixel_A'] });
    t.after(h.cleanup);
    const ws = '/projects/race-1';
    const first = await h.pool.acquire({ chatId: 'c1', workspace: ws, avd: 'Pixel_A' });
    h.pool.release({ serial: first.serial, chatId: 'c1', workspace: ws, allocationId: first.allocationId, generation: first.generation });
    await h.clock.advance(30 * MIN);

    // Acquire arrives first, claims generation 1; concurrent idle close sees active lease and backs off.
    const second = await h.pool.acquire({ chatId: 'c2', workspace: ws, avd: 'Pixel_A' });
    const closeAttempt = h.emulator.tryCloseManaged(first.serial, { leases: h.leases });
    assert.equal(closeAttempt.closed, false);
    assert.equal(closeAttempt.reason, 'leased');
    assert.equal(second.serial, first.serial);
    assert.equal(second.generation, 1);
    assert.ok(h.emulator.getManagedRecord(first.serial));
  }

  // Outcome 2: closing wins synchronously; concurrent acquire waits for close to finish and receives fresh ready generation 2.
  {
    const killGate = deferred();
    let enteredKill = false;
    const h = createHarness({
      avds: ['Pixel_A'],
      killGate: async () => { enteredKill = true; await killGate.promise; },
    });
    t.after(h.cleanup);
    const ws = '/projects/race-2';
    const first = await h.pool.acquire({ chatId: 'c1', workspace: ws, avd: 'Pixel_A' });
    assert.equal(first.generation, 1);
    h.pool.release({ serial: first.serial, chatId: 'c1', workspace: ws, allocationId: first.allocationId, generation: first.generation });
    await h.clock.advance(30 * MIN);

    // Closing wins atomically and pauses inside adb emu kill.
    const closing = h.emulator.tryCloseManaged(first.serial, { leases: h.leases });
    assert.equal(closing.closed, true);
    assert.equal(h.emulator.getManagedRecord(first.serial).closing, true);

    // Acquire arrives while closing is in flight -> must NOT return the dying generation 1!
    let settled = false;
    const pendingAcquire = h.pool.acquire({ chatId: 'c2', workspace: ws, avd: 'Pixel_A' }).then((res) => {
      settled = true;
      return res;
    });
    await flush();
    await flush();
    assert.equal(settled, false);
    assert.equal(enteredKill, true);

    // Finish closing generation 1 -> acquire automatically starts and returns ready generation 2!
    killGate.resolve();
    await closing.promise;
    const fresh = await pendingAcquire;
    assert.equal(fresh.serial, 'emulator-5554');
    assert.equal(fresh.generation, 2);
    assert.equal(fresh.started, true);
    assert.equal(fresh.ready, true);
    assert.equal(h.leases.holds(fresh.serial, 'mcp:c2', { allocationId: fresh.allocationId, generation: 2 }), true);
  }
});

test('3b: idle counts from later of last use or release; active ops, minEmulators, unverified identity and dead-chat sweep work safely', async (t) => {
  const aliveChats = new Set(['chatA', 'chatB']);
  const h = createHarness({
    avds: ['Pixel_A', 'Pixel_B'],
    isChatAlive: (id) => aliveChats.has(id),
  });
  t.after(h.cleanup);
  const ws = '/projects/edge-3b';

  // 1. Operation finishing AFTER lease release sets idle start to operation end.
  const a = await h.pool.acquire({ chatId: 'chatA', workspace: ws, avd: 'Pixel_A' });
  h.pool.release({ serial: a.serial, chatId: 'chatA', workspace: ws, allocationId: a.allocationId, generation: a.generation });
  h.emulator.beginActivity(a.serial);
  await h.clock.advance(35 * MIN);
  // While active operation is in flight, never shut down!
  assert.deepEqual((await h.pool.sweep()).idleClosed, []);
  h.emulator.endActivity(a.serial); // lastUsedAt = now (35 min) > lastReleasedAt (0)
  await h.clock.advance(30 * MIN - 1);
  assert.deepEqual((await h.pool.sweep()).idleClosed, []);
  await h.clock.advance(1);
  assert.equal((await h.pool.sweep()).idleClosed.length, 1);

  // 2. Dead chat detected during sweep releases lease and wakes waiting chatB.
  const a2 = await h.pool.acquire({ chatId: 'chatA', workspace: ws, avd: 'Pixel_A' });
  const pB = h.pool.acquire({ chatId: 'chatB', workspace: ws, avd: 'Pixel_A' });
  await flush();
  aliveChats.delete('chatA');
  await h.pool.sweep();
  const b2 = await pB;
  assert.equal(b2.serial, a2.serial);
  assert.equal(h.leases.holds(b2.serial, 'mcp:chatB'), true);

  // 3. minEmulators = 1 keeps one idle managed emulator alive.
  h.setPoolSettings({ minEmulators: 1 });
  h.pool.release({ serial: b2.serial, chatId: 'chatB', workspace: ws, allocationId: b2.allocationId, generation: b2.generation });
  await h.clock.advance(60 * MIN);
  const kept = await h.pool.sweep();
  assert.deepEqual(kept.idleClosed, []);
  assert.equal(kept.idleSkipped.some((s) => s.reason === 'min-emulators'), true);
  assert.ok(h.emulator.getManagedRecord(b2.serial));

  // 4. Unverified PID identity (reused PID) is NEVER stopped or signalled on idle sweep.
  h.setPoolSettings({ minEmulators: 0 });
  const proc = h.liveProcs.get(b2.serial);
  proc.cmdline = ['/usr/bin/sleep', '999'];
  proc.startTicks = '999999';
  const killsBefore = h.adbCalls.filter((args) => args.includes('kill')).length;
  const skipped = await h.pool.sweep();
  assert.deepEqual(skipped.idleClosed, []);
  assert.equal(skipped.idleSkipped.some((s) => s.reason === 'identity-unverified'), true);
  assert.equal(h.adbCalls.filter((args) => args.includes('kill')).length, killsBefore);
  assert.deepEqual(h.signals, []);
});


for (const phase of ['status', 'start', 'waitForReady']) {
  for (const reason of ['cancel', 'timeout']) {
    test(`Codex/F1: ${reason} during ${phase} leaves no lease`, async (t) => {
      const h = createHarness({ avds: ['Pixel_A'] });
      t.after(h.cleanup);
      const gate = deferred();
      const entered = deferred();
      const original = h.emulator[phase];
      h.emulator[phase] = async (...args) => { entered.resolve(); await gate.promise; return original(...args); };
      const result = h.pool.acquire({ chatId: 'race', workspace: '/race', avd: 'Pixel_A', requestId: 'race', timeoutMs: MIN });
      const rejected = assert.rejects(result, { code: reason === 'cancel' ? 'acquire-cancelled' : 'acquire-timeout' });
      await entered.promise;
      if (reason === 'cancel') h.pool.cancel({ requestId: 'race', chatId: 'race' });
      else await h.clock.advance(MIN);
      gate.resolve();
      await rejected;
      await flush();
      assert.deepEqual(h.leases.list(), []);
    });
  }
}

test('Codex/F1, Sonnet/F1: concurrent boot retries wait and cancellation preserves prior lease', async (t) => {
  const h = createHarness({ avds: ['Pixel_A'], bootReadyByDefault: false });
  t.after(h.cleanup);
  const gate = deferred();
  let waits = 0;
  h.emulator.waitForReady = async () => { waits++; await gate.promise; };
  const first = h.pool.acquire({ chatId: 'boot', workspace: '/boot', avd: 'Pixel_A', requestId: 'first' });
  await flush();
  const second = h.pool.acquire({ chatId: 'boot', workspace: '/boot', avd: 'Pixel_A', requestId: 'second' });
  await flush();
  const held = h.leases.list()[0];
  h.pool.cancel({ requestId: 'second', chatId: 'boot' });
  gate.resolve();
  await first;
  await second.catch((err) => assert.equal(err.code, 'acquire-cancelled'));
  assert.equal(h.leases.list()[0].allocationId, held.allocationId);
  assert.equal(waits, 2);
});

test('Codex/F2: missing, partial and stale release guards preserve current allocation', async (t) => {
  const h = createHarness({ avds: ['Pixel_A'] });
  t.after(h.cleanup);
  const a = await h.pool.acquire({ chatId: 'guards', workspace: '/guards' });
  const base = { serial: a.serial, chatId: 'guards' };
  for (const guards of [{}, { allocationId: a.allocationId }, { generation: a.generation }, { allocationId: 'old', generation: a.generation }, { allocationId: a.allocationId, generation: a.generation + 1 }]) {
    assert.equal(h.pool.release({ ...base, ...guards }).released, false);
    assert.equal(h.leases.get(a.serial).allocationId, a.allocationId);
  }
});

test('Sonnet/F2,F6: unknown AVD and projectless managed instance fail closed', async (t) => {
  const h = createHarness({ avds: ['Pixel_A'] });
  t.after(h.cleanup);
  assert.equal(h.emulator.isAvdAllowedForProject('Historical', '/project', { cleanProfile: true }).allowed, false);
  const a = await h.emulator.start('Pixel_A');
  assert.equal(h.emulator.checkProjectAccess(a.serial, { workspace: '/project' }).allowed, false);
  await h.clock.advance(30 * MIN);
  assert.deepEqual((await h.pool.sweep()).idleClosed, []);
});

test('Sonnet/F4,F7: closing blocks Live and missing managed generation blocks observe before ADB', async (t) => {
  const gate = deferred();
  const h = createHarness({ avds: ['Pixel_A'], killGate: () => gate.promise });
  t.after(h.cleanup);
  const a = await h.pool.acquire({ chatId: 'live', workspace: '/live' });
  h.pool.release({ serial: a.serial, chatId: 'live', allocationId: a.allocationId, generation: a.generation });
  const observed = await h.live.start('observer', a.serial, 'medium', 'observe', { workspace: '/live' });
  const proc = h.liveProcs.get(a.serial);
  h.liveProcs.delete(a.serial);
  proc.child.emit('exit', 0);
  h.extSet.add(a.serial);
  const before = h.adbCalls.length;
  await assert.rejects(h.live.frame('observer', observed.id, { workspace: '/live' }), { code: 'session-expired' });
  assert.equal(h.adbCalls.length, before);
  gate.resolve();
});

for (const mutation of ['removed', 'replaced']) {
  test(`Sonnet/F7: Live start revalidates managed generation after ADB discovery (${mutation})`, async (t) => {
    const gate = deferred(), entered = deferred();
    const h = createHarness({
      avds: ['Pixel_A'],
      liveRunnerOverride: async (_file, args, _options) => {
        if (args[0] === 'devices') { entered.resolve(); await gate.promise; }
        return Buffer.from('List of devices attached\nemulator-5554 device\n');
      },
    });
    t.after(h.cleanup);
    const allocated = await h.pool.acquire({ chatId: 'live', workspace: '/live' });
    h.pool.release({ serial: allocated.serial, chatId: 'live', allocationId: allocated.allocationId, generation: allocated.generation });

    const pending = h.live.start('browser', allocated.serial, 'medium', 'control', { workspace: '/live' });
    await entered.promise;
    if (mutation === 'removed') {
      h.removeManagedGeneration(allocated.serial);
    } else {
      h.replaceManagedGeneration(allocated.serial);
    }
    gate.resolve();
    await assert.rejects(pending, { code: 'session-expired' });
    assert.equal(h.leases.get(allocated.serial), null, 'failed start releases the Live lease');
    const before = h.adbCalls.length;
    await assert.rejects(h.live.frame('browser', 'missing', { workspace: '/live' }), { code: 'session-expired' });
    assert.equal(h.adbCalls.length, before, 'failed start leaves no session able to fetch a frame');
  });
}

test('Sonnet/F7: unchanged managed generation still starts Live and observe', async (t) => {
  const h = createHarness({ avds: ['Pixel_A'] });
  t.after(h.cleanup);
  const allocated = await h.pool.acquire({ chatId: 'live', workspace: '/live' });
  h.pool.release({ serial: allocated.serial, chatId: 'live', allocationId: allocated.allocationId, generation: allocated.generation });
  for (const mode of ['control', 'observe']) {
    const session = await h.live.start('browser', allocated.serial, 'medium', mode, { workspace: '/live' });
    assert.equal(session.mode, mode);
    h.live.stop('browser', session.id, { workspace: '/live' });
  }
});


test('Sonnet/F3: REST bootstrap initializes idle supervision without status or acquire', async (t) => {
  const h = createHarness({ avds: ['Pixel_A'] });
  t.after(h.cleanup);
  const realInterval = globalThis.setInterval;
  const realNow = Date.now;
  let tick;
  globalThis.setInterval = (fn) => { tick = fn; return { unref() {} }; };
  Date.now = h.clock.now;
  setAndroidEmulatorService(h.emulator);
  setAndroidEmulatorPool(null);
  try {
    registerAndroidRoutes(express());
    assert.equal(typeof tick, 'function');
    const started = await h.emulator.start('Pixel_A', { project: '/bootstrap', poolManaged: true });
    await h.clock.advance(30 * MIN);
    tick();
    await flush();
    await flush();
    assert.equal(h.emulator.getManagedRecord(started.serial), null);
  } finally {
    setAndroidEmulatorPool(null);
    setAndroidEmulatorService(null);
    globalThis.setInterval = realInterval;
    Date.now = realNow;
  }
});

test('Sonnet/F4: new Live and explicit MCP lease refuse closing generation', async (t) => {
  const gate = deferred();
  const h = createHarness({ avds: ['Pixel_A'], killGate: () => gate.promise });
  t.after(h.cleanup);
  const a = await h.pool.acquire({ chatId: 'old', workspace: '/closing' });
  h.pool.release({ serial: a.serial, chatId: 'old', allocationId: a.allocationId, generation: a.generation });
  await h.clock.advance(30 * MIN);
  const closing = h.emulator.tryCloseManaged(a.serial, { leases: h.leases });
  assert.equal(closing.closed, true);
  await assert.rejects(h.live.start('new', a.serial, 'medium', 'observe', { workspace: '/closing' }), { code: 'device-busy' });
  await assert.rejects(h.tools.android_lease.handler({ serial: a.serial }, { session: { chatId: 'new', workspaceFolder: '/closing' } }), { code: 'device-busy' });
  assert.deepEqual(h.leases.list(), []);
  gate.resolve();
  await closing.promise;
});

for (const reason of ['cancel', 'timeout']) {
  test(`Codex/F1: queued ${reason} during allocation rolls back only its own grant`, async (t) => {
    const h = createHarness({ avds: ['Pixel_A'] });
    t.after(h.cleanup);
    const a = await h.pool.acquire({ chatId: 'holder', workspace: '/queue' });
    const pending = h.pool.acquire({ chatId: 'waiter', workspace: '/queue', requestId: 'queued-race', timeoutMs: MIN });
    const rejected = assert.rejects(pending, { code: reason === 'cancel' ? 'acquire-cancelled' : 'acquire-timeout' });
    await flush();
    const gate = deferred(), entered = deferred();
    const status = h.emulator.status;
    h.emulator.status = async (...args) => { entered.resolve(); await gate.promise; return status(...args); };
    h.pool.release({ serial: a.serial, chatId: 'holder', allocationId: a.allocationId, generation: a.generation });
    await entered.promise;
    if (reason === 'cancel') h.pool.cancel({ requestId: 'queued-race', chatId: 'waiter' });
    else await h.clock.advance(MIN);
    gate.resolve();
    await rejected;
    await flush();
    assert.deepEqual(h.leases.list(), []);
  });
}

test('Sonnet/F2: recovered v1 managed record blocks project access and idle close', async (t) => {
  const h = createHarness({ avds: ['Pixel_A'] });
  t.after(h.cleanup);
  await h.emulator.start('Pixel_A');
  const saved = JSON.parse(fs.readFileSync(h.regFile, 'utf8'));
  saved.version = 1;
  for (const record of saved.records) { delete record.project; delete record.poolManaged; }
  fs.writeFileSync(h.regFile, JSON.stringify(saved));
  const recovered = createAndroidEmulatorService({ registryFile: h.regFile, inspectProcess: h.inspectProcess, now: h.clock.now });
  assert.equal(recovered.checkProjectAccess('emulator-5554', { workspace: '/any' }).allowed, false);
  await h.clock.advance(30 * MIN);
  assert.equal(recovered.tryCloseManaged('emulator-5554', { leases: h.leases }).closed, false);
});

test('Codex/F1: readiness timeout preserves pre-existing explicit lease', async (t) => {
  const h = createHarness({ avds: ['Pixel_A'], bootReadyByDefault: false });
  t.after(h.cleanup);
  const instance = await h.emulator.start('Pixel_A', { project: '/explicit', poolManaged: true });
  const explicit = h.leases.acquire(instance.serial, 'mcp:explicit', { ttlMs: 30 * MIN, generation: instance.generation });
  h.emulator.waitForReady = async () => { throw Object.assign(new Error('ready-timeout'), { code: 'emulator-ready-timeout' }); };
  await assert.rejects(h.pool.acquire({ chatId: 'explicit', workspace: '/explicit' }), { code: 'emulator-ready-timeout' });
  assert.equal(h.leases.get(instance.serial).allocationId, explicit.allocationId);
  assert.equal(h.leases.get(instance.serial).expiresAt, explicit.expiresAt);
});

test('Codex/F2: MCP release rejects missing and stale guards without releasing', async (t) => {
  const h = createHarness({ avds: ['Pixel_A'] });
  t.after(h.cleanup);
  const a = await h.pool.acquire({ chatId: 'mcpguards', workspace: '/mcpguards' });
  for (const guards of [{}, { allocation_id: a.allocationId }, { generation: a.generation }, { allocation_id: a.allocationId, generation: null }, { allocation_id: 'stale', generation: a.generation }]) {
    await h.tools.android_release.handler({ serial: a.serial, ...guards }, { session: { chatId: 'mcpguards', workspaceFolder: '/mcpguards' } });
    assert.equal(h.leases.get(a.serial).allocationId, a.allocationId);
  }
});

test('acquire on unassigned AVDs answers avd-unassigned until the owner approves one', async () => {
  const emulator = createAndroidEmulatorService({
    env: { ANDROID_HOME: '/sdk' },
    fsModule: readyFs,
    getAdbPath: () => 'adb',
    platform: 'linux',
    runner: async () => 'Pixel_A\nPixel_B\n',
    adbRunner: async () => Buffer.from('List of devices attached\n'),
    findProcesses: () => [],
  });
  const pool = createAndroidEmulatorPool({ emulator, leases: createDeviceLeaseManager(), autoSweep: false });
  for (const extra of [{}, { avd: 'Pixel_A' }]) {
    await assert.rejects(() => pool.acquire({ chatId: 'c1', workspace: '/projects/a', ...extra }), { code: 'avd-unassigned', status: 403, message: /Settings/ });
  }
  await emulator.approveAvd('Pixel_A', { mode: 'project', project: '/projects/b' });
  await assert.rejects(() => pool.acquire({ chatId: 'c1', workspace: '/projects/a', avd: 'Pixel_A' }), { code: 'device-not-in-pool' });
});

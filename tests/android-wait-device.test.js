// android_wait_dev: the real fleet, access policy, leases and consent registry
// over a fake adb and emulator service. No device or ADB process is touched.
import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createDevicesStore } from '../lib/devices/store.js';
import { createDevicesService } from '../lib/devices/service.js';
import { createAndroidFleet } from '../lib/android/fleet.js';
import { createAndroidAccessPolicy } from '../lib/android/access-policy.js';
import { createDeviceLeaseManager } from '../lib/android/device-lease.js';
import { createAndroidDeviceAccessConsent } from '../lib/android/device-access-consent.js';
import { createAndroidDeviceWait, parseAdbStates, WAIT_MAX_PER_CALLER, WAIT_MAX_TIMEOUT_MS, WAIT_MIN_OBSERVATION_MS, WAIT_STATES } from '../lib/android/wait-device.js';
import { createAndroidWaitTools } from '../lib/mcp/builtin/android-wait-tools.js';
import { ANDROID_MCP_TOOLS, createAndroidMcpTools } from '../lib/mcp/builtin/android-tools.js';
import { BUILTIN_TOOLS } from '../lib/mcp/builtin/catalog.js';
import { mcpBuiltinToolEncodedLength } from '../lib/mcp/mcp-tool-names.js';

const WS = '/projects/app';
const POOL = '192.168.1.11:5555', PERSONAL = '192.168.1.13:5555', FOREIGN = '192.168.1.15:5555';
const EMU = 'emulator-5554';
const ALIAS = 'adb-HWPOOL-abc._adb-tls-connect._tcp';
const ON = { CRETLI_GUI_USE_ENABLED: '1' };

function fixture({ env = ON } = {}) {
  const world = {
    /** adb transport -> state */
    states: new Map([[POOL, 'device'], [PERSONAL, 'device'], [FOREIGN, 'device'], [EMU, 'device']]),
    hardware: new Map([[POOL, 'HWPOOL']]),
    use: { state: 'free', reason: 'test' },
    booted: '1',
    record: null,
    access: { allowed: true },
    calls: [],
    classified: [],
    /** When set, `adb devices` waits for it. */
    gate: null,
  };
  const runner = async (_file, args) => {
    world.calls.push(args);
    if (args[0] === 'devices') {
      if (world.gate) await world.gate;
      return Buffer.from(['List of devices attached', ...[...world.states].map(([serial, state]) => `${serial}\t${state}`)].join('\n'));
    }
    if (args.includes('ro.serialno')) return Buffer.from(`${world.hardware.get(args[1]) || ''}\n`);
    if (args.includes('sys.boot_completed')) return Buffer.from(`${world.booted}\n`);
    throw new Error(`unexpected adb call ${args.join(' ')}`);
  };
  const emulator = { checkProjectAccess: () => world.access, getManagedRecord: () => world.record };
  const devices = createDevicesService({ store: createDevicesStore({ file: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'android-wait-')), 'devices.json') }) });
  const add = (input) => devices.create({ platform: 'android', kind: 'adb-wifi', port: 5555, testPool: true, ...input }).device.id;
  const ids = {
    pool: add({ name: 'Pool', host: '192.168.1.11', personal: false }),
    personal: add({ name: 'Mine', host: '192.168.1.13' }),
    foreign: add({ name: 'Other', host: '192.168.1.15', personal: false, workspace: '/projects/secret-owner' }),
  };
  devices.store.setAndroidFacts(ids.pool, { serialno: 'HWPOOL', model: 'Pixel' });
  const leases = createDeviceLeaseManager();
  const adbService = { list: async () => [...world.states].filter(([, state]) => state === 'device').map(([serial]) => ({ serial, model: 'x' })) };
  const fleet = createAndroidFleet({ devices, adbService, leases, emulator, runner, getAdbPath: () => 'adb', classify: async () => world.use });
  const policy = createAndroidAccessPolicy({ fleet, classify: async (serial, o) => { world.classified.push({ serial, allow: o.allowPackages }); return world.use; } });
  const consent = createAndroidDeviceAccessConsent({ fleet, waitMs: 5 });
  const deps = { fleet, policy, leases, emulator, accessConsent: consent, runner, getAdbPath: () => 'adb', pollMs: 5, freshMs: 0 };
  const launched = new Map();
  const [tool] = createAndroidWaitTools({ ...deps, env, launched });
  const call = async (args, { chatId = 'chatA', workspaceFolder = WS, signal } = {}) => {
    const result = await tool.handler(args, { session: { chatId, workspaceFolder }, ...(signal ? { signal } : {}) });
    return result.structuredContent;
  };
  return { world, devices, ids, leases, fleet, consent, tool, call, deps, launched };
}

const until = async (predicate) => {
  for (let i = 0; i < 500 && !predicate(); i++) await new Promise((resolve) => setTimeout(resolve, 2));
  assert.ok(predicate(), 'condition not reached');
};

test('flag off refuses before any device work, on allows; the old tools ignore the flag', async () => {
  const off = fixture({ env: {} });
  assert.deepEqual(await off.call({ serial: POOL }), { schemaVersion: 1, ok: false, code: 'feature-disabled', retry: 'never' });
  assert.equal((await off.call({ cancel: true })).code, 'feature-disabled');
  assert.equal(off.world.calls.length + off.world.classified.length, 0);
  const on = fixture();
  assert.equal((await on.call({ serial: POOL })).ready, true);

  const previous = process.env.CRETLI_GUI_USE_ENABLED;
  delete process.env.CRETLI_GUI_USE_ENABLED;
  try {
    const old = createAndroidMcpTools({ service: { list: async () => [] }, emulator: { status: async () => ({ running: [] }) }, fleet: off.fleet });
    const listed = await old.find((t) => t.name === 'android_devices').handler({}, { session: { workspaceFolder: WS } });
    assert.deepEqual(listed.structuredContent.devices, []);
    assert.equal(old.some((t) => t.name === 'android_wait_dev'), false, 'the old factory keeps its tool set');
  } finally {
    if (previous !== undefined) process.env.CRETLI_GUI_USE_ENABLED = previous;
  }
});

test('the tool is registered once, read-only, and fits the bridge name limit', () => {
  assert.equal(BUILTIN_TOOLS.filter((t) => t.name === 'android_wait_dev').length, 1);
  assert.equal(ANDROID_MCP_TOOLS.find((t) => t.name === 'android_wait_dev').readOnly, true);
  assert.ok(mcpBuiltinToolEncodedLength('android_wait_dev') <= 64);
});

test('a ready device is reported without reserving, connecting or changing anything', async () => {
  const { call, leases, devices, ids, world } = fixture();
  const before = JSON.stringify(devices.store.get(ids.pool));
  const result = await call({ serial: POOL });
  assert.deepEqual([result.state, result.ready, result.ownLease, result.timedOut, result.nextAction.code], ['ready', true, false, false, 'proceed']);
  assert.deepEqual(result.target, { serial: POOL, id: ids.pool });
  assert.deepEqual(leases.list(), []);
  assert.equal(JSON.stringify(devices.store.get(ids.pool)), before);
  assert.ok(world.calls.every((args) => args[0] === 'devices' || args.includes('getprop')), JSON.stringify(world.calls));
  const byId = await call({ id: ids.pool });
  assert.deepEqual([byId.state, byId.target.serial], ['ready', POOL]);
});

test('disconnect: the wait keeps the target while offline and resumes; a timeout reports offline', async () => {
  const { call, world } = fixture();
  world.states.delete(POOL);
  const timedOut = await call({ serial: POOL, timeout_ms: 25 });
  assert.deepEqual([timedOut.state, timedOut.ready, timedOut.timedOut, timedOut.retry], ['offline', false, true, 'after-delay']);
  assert.ok(timedOut.retryAfterMs > 0);
  assert.ok(timedOut.waitedMs >= 20 && timedOut.waitedMs < 2000);

  const run = call({ serial: POOL, timeout_ms: 5000 });
  const seen = world.calls.length;
  await until(() => world.calls.length > seen + 2);
  world.states.set(POOL, 'device');
  const back = await run;
  assert.deepEqual([back.state, back.target.serial], ['ready', POOL]);
});

test('offline, unauthorized and tcpip-lost are different states', async () => {
  const { call, world, fleet, ids } = fixture();
  world.states.set(POOL, 'unauthorized');
  const refused = await call({ serial: POOL, timeout_ms: 0 });
  assert.deepEqual([refused.state, refused.nextAction.code], ['unauthorized', 'ask-owner-authorize']);
  world.states.set(POOL, 'offline');
  assert.deepEqual([(await call({ serial: POOL, timeout_ms: 0 })).reason], ['adb-offline']);
  world.states.delete(POOL);
  fleet.connectionState = (id) => (id === ids.pool ? 'tcpip-lost' : '');
  const lost = await call({ serial: POOL, timeout_ms: 5000 });
  assert.deepEqual([lost.state, lost.timedOut, lost.nextAction.code, lost.retryAfterMs], ['tcpip-lost', false, 'android_connect', undefined]);
});

test('alias change: a USB/mDNS alias is only a hint and a moved or replaced target is never followed', async () => {
  const { call, world, devices, ids } = fixture();
  world.states.delete(POOL);
  world.states.set(ALIAS, 'device');
  const alias = await call({ serial: POOL, timeout_ms: 0 });
  assert.deepEqual([alias.state, alias.aliasConnected, alias.target.serial], ['offline', true, POOL]);

  for (const target of [{ serial: POOL }, { id: ids.pool }]) {
    devices.update(ids.pool, { host: '192.168.1.11', serial: POOL });
    world.states.delete('192.168.1.99:5555');
    const run = call({ ...target, timeout_ms: 5000 });
    const seen = world.calls.length;
    await until(() => world.calls.length > seen + 1);
    world.states.set('192.168.1.99:5555', 'device');
    devices.update(ids.pool, { host: '192.168.1.99', serial: '192.168.1.99:5555' });
    const moved = await run;
    assert.deepEqual([moved.state, moved.ready, moved.target.serial, moved.currentSerial], ['target-changed', false, POOL, '192.168.1.99:5555']);
  }

  // Another phone now answers at the pinned address.
  devices.update(ids.pool, { host: '192.168.1.11', serial: POOL });
  world.states.set(POOL, 'device');
  world.hardware.set(POOL, 'SOMEONE-ELSE');
  const swapped = await call({ serial: POOL });
  assert.deepEqual([swapped.state, swapped.reason], ['target-changed', 'hardware-mismatch']);
});

test('human use, lock and unknown use are waited out and told apart', async () => {
  const { call, world } = fixture();
  for (const [use, state] of [['busy', 'in-human-use'], ['locked', 'locked'], ['unknown', 'use-unknown']]) {
    world.use = { state: use, reason: 'test', foreground: 'com.bank.app' };
    const result = await call({ serial: POOL, timeout_ms: 0 });
    assert.deepEqual([result.state, result.ready], [state, false]);
    assert.doesNotMatch(JSON.stringify(result), /com\.bank\.app/);
  }
  // Lease/install work does not need a free screen.
  assert.equal((await call({ serial: POOL, need: 'background' })).state, 'ready');
  const run = call({ serial: POOL, timeout_ms: 5000 });
  await until(() => world.classified.length > 4);
  world.use = { state: 'free', reason: 'test' };
  assert.equal((await run).state, 'ready');
});

test('a package launched by this chat counts as free, and only for this chat', async () => {
  const { call, world, launched } = fixture();
  launched.set(`chatA|${POOL}`, new Set(['com.example.app']));
  await call({ serial: POOL, timeout_ms: 0 });
  await call({ serial: POOL, timeout_ms: 0 }, { chatId: 'chatB' });
  assert.deepEqual(world.classified.map((c) => c.allow), [['com.example.app'], []]);
});

test('foreign reservation and live control: reported without the owner, never taken over', async () => {
  const { call, leases } = fixture();
  leases.acquire(POOL, 'mcp:secret-chat');
  const reserved = await call({ serial: POOL, timeout_ms: 0 });
  assert.deepEqual([reserved.state, reserved.lease.ownerType], ['reserved', 'mcp']);
  assert.ok(reserved.retryAfterMs > 0 && reserved.retryAfterMs <= 30_000);
  assert.doesNotMatch(JSON.stringify(reserved), /secret-chat/);
  assert.equal(leases.get(POOL).owner, 'mcp:secret-chat');

  const run = call({ serial: POOL, timeout_ms: 5000 });
  leases.release(POOL, 'mcp:secret-chat');
  assert.equal((await run).state, 'ready');

  // A reservation of another transport of the same phone blocks as well.
  leases.acquire(ALIAS, 'pairing:p1');
  assert.equal((await call({ serial: POOL, timeout_ms: 0 })).state, 'reserved');
  leases.release(ALIAS, 'pairing:p1');

  leases.acquire(POOL, 'live:human');
  const live = await call({ serial: POOL, timeout_ms: 0 });
  assert.deepEqual([live.state, live.reason], ['in-human-use', 'live-control']);
  leases.release(POOL, 'live:human');
  assert.equal((await call({ serial: POOL })).state, 'needs-verification');

  leases.acquire(EMU, 'mcp:chatA');
  const own = await call({ serial: EMU });
  assert.deepEqual([own.state, own.ownLease], ['ready', true]);
});

test('refusal: not released, pending card and denial are distinct and the wait raises no card', async () => {
  const { call, consent, ids } = fixture();
  const first = await call({ serial: PERSONAL, timeout_ms: 5000 });
  assert.deepEqual([first.state, first.timedOut, first.retry], ['not-released', false, 'after-action']);
  assert.deepEqual(consent.list('chatA'), []);

  await consent.request({ chatId: 'chatA', deviceId: ids.personal, serial: PERSONAL, reason: 'device-not-released' });
  const pending = await call({ serial: PERSONAL, timeout_ms: 0 });
  assert.equal(pending.state, 'consent-pending');

  const run = call({ serial: PERSONAL, timeout_ms: 5000 });
  consent.resolve(consent.list('chatA')[0].id, 'deny', { chatId: 'chatA' });
  const denied = await run;
  assert.deepEqual([denied.state, denied.ready, denied.retry, denied.nextAction.code, denied.retryAfterMs], ['access-denied', false, 'never', 'stop', undefined]);
  // Reading the refusal did not consume it: the next device action still learns of it.
  assert.equal(await consent.request({ chatId: 'chatA', deviceId: ids.personal, serial: PERSONAL, reason: 'x' }), 'deny');
  assert.equal((await call({ serial: PERSONAL }, { chatId: 'chatB' })).state, 'not-released');
  consent.clearChat('chatA');
  assert.equal((await call({ serial: PERSONAL })).state, 'not-released');
});

test('devices of another project are not accessible and leak nothing', async () => {
  const { call, ids, world } = fixture();
  for (const target of [{ serial: FOREIGN }, { id: ids.foreign }, { serial: 'usb123' }]) {
    const result = await call(target);
    assert.deepEqual([result.state, result.retry], ['not-accessible', 'never']);
    assert.doesNotMatch(JSON.stringify(result), /secret-owner|Other/);
  }
  world.access = { allowed: false, reason: 'project-isolated' };
  assert.equal((await call({ serial: EMU })).state, 'not-accessible');
});

test('emulator: booting is waited out; a replaced, closing or unidentifiable instance is uncertain', async () => {
  const { call, world } = fixture();
  world.record = { generation: 3, closing: false };
  world.states.delete(EMU);
  assert.equal((await call({ serial: EMU, timeout_ms: 0 })).state, 'booting');
  world.states.set(EMU, 'device');
  world.booted = '';
  const run = call({ serial: EMU, timeout_ms: 5000 });
  await until(() => world.calls.some((args) => args.includes('sys.boot_completed')));
  world.booted = '1';
  assert.deepEqual([(await run).generation], [3]);

  world.booted = '';
  const replaced = call({ serial: EMU, timeout_ms: 5000 });
  const seen = world.calls.length;
  await until(() => world.calls.length > seen + 2);
  world.record = { generation: 4, closing: false };
  assert.deepEqual([(await replaced).reason], ['instance-replaced']);

  world.record = { generation: 4, closing: true };
  assert.deepEqual([(await call({ serial: EMU })).reason], ['closing']);
  world.record = null;
  world.access = { allowed: false, reason: 'assignment-uncertain' };
  assert.equal((await call({ serial: EMU })).state, 'emulator-uncertain');

  // An unmanaged emulator that drops and returns cannot be identified.
  world.access = { allowed: true };
  const dropped = call({ serial: EMU, timeout_ms: 5000 });
  let at = world.calls.length;
  await until(() => world.calls.length > at + 2);
  world.states.delete(EMU);
  at = world.calls.length;
  await until(() => world.calls.length > at + 2);
  world.booted = '1';
  world.states.set(EMU, 'device');
  const back = await dropped;
  assert.deepEqual([back.state, back.reason], ['emulator-uncertain', 'instance-may-have-changed']);
});

test('concurrent waiters share the device reads and each gets its own answer', async () => {
  const { world, deps } = fixture();
  const service = createAndroidDeviceWait({ ...deps, freshMs: 60_000 });
  let release;
  world.gate = new Promise((resolve) => { release = resolve; });
  const controller = new AbortController();
  const waits = ['chatA', 'chatB', 'chatC'].map((chat) => service.wait({ serial: POOL, workspace: WS, chatId: chat, owner: `mcp:${chat}` }));
  const aborted = service.wait({ serial: POOL, workspace: WS, owner: 'mcp:chatD', signal: controller.signal });
  await until(() => world.calls.length > 0);
  controller.abort();
  assert.equal((await aborted).state, 'cancelled');
  release();
  assert.deepEqual((await Promise.all(waits)).map((r) => r.state), ['ready', 'ready', 'ready']);
  assert.equal(world.calls.filter((args) => args[0] === 'devices').length, 1);
  assert.equal(world.calls.filter((args) => args.includes('ro.serialno')).length, 1);
  assert.equal(world.classified.length, 1);
});

test('abort and explicit cancel end the wait; cancel only reaches this chat and request', async () => {
  const { call, world } = fixture();
  world.states.delete(POOL);
  const controller = new AbortController();
  const run = call({ serial: POOL, timeout_ms: WAIT_MAX_TIMEOUT_MS }, { signal: controller.signal });
  await until(() => world.calls.length > 1);
  controller.abort();
  const cancelled = await run;
  assert.deepEqual([cancelled.state, cancelled.ready, cancelled.timedOut], ['cancelled', false, false]);
  assert.deepEqual([cancelled.retry, cancelled.retryAfterMs], ['after-action', undefined]);

  const already = await call({ serial: POOL }, { signal: AbortSignal.abort() });
  assert.equal(already.state, 'cancelled');

  const one = call({ serial: POOL, timeout_ms: 5000, request_id: 'one' });
  const two = call({ serial: POOL, timeout_ms: 5000, request_id: 'two' });
  assert.deepEqual(await call({ cancel: true }, { chatId: 'chatB' }), { cancelled: 0 });
  assert.deepEqual(await call({ cancel: true, request_id: 'one' }), { cancelled: 1 });
  assert.equal((await one).state, 'cancelled');
  assert.deepEqual(await call({ cancel: true }), { cancelled: 1 });
  assert.equal((await two).state, 'cancelled');
});

test('a hung adb cannot outlive the timeout budget once the state is known', async () => {
  const { call, world } = fixture();
  world.states.delete(POOL);
  const run = call({ serial: POOL, timeout_ms: 80 });
  await until(() => world.calls.length > 0);
  world.gate = new Promise(() => {});
  const result = await run;
  assert.deepEqual([result.state, result.timedOut], ['offline', true]);
});

test('a hung first adb read is bounded by a positive timeout, and by the observation budget for 0', async () => {
  const results = await Promise.all([[0, WAIT_MIN_OBSERVATION_MS], [100, 100]].map(async ([timeoutMs, bound]) => {
    const { call, world } = fixture();
    world.gate = new Promise(() => {});
    const startedAt = Date.now();
    const result = await call({ serial: POOL, timeout_ms: timeoutMs });
    return { result, bound, elapsed: Date.now() - startedAt };
  }));
  for (const { result, bound, elapsed } of results) {
    assert.deepEqual([result.state, result.reason, result.timedOut], ['probe-failed', 'observation-timeout', true]);
    assert.ok(elapsed < bound + 500, `took ${elapsed} ms, bound ${bound} ms`);
  }
});

test('an unmanaged emulator that is offline from the start is waited out, not uncertain', async () => {
  const { call, world } = fixture();
  world.states.set(EMU, 'offline');
  const stillOffline = await call({ serial: EMU, timeout_ms: 40 });
  assert.deepEqual([stillOffline.state, stillOffline.timedOut], ['offline', true]);

  const run = call({ serial: EMU, timeout_ms: 5000 });
  const seen = world.calls.length;
  await until(() => world.calls.length > seen + 2);
  world.states.set(EMU, 'device');
  assert.equal((await run).state, 'ready');

  // device -> offline keeps waiting; regaining `device` is what is uncertain.
  world.booted = '';
  const dropped = call({ serial: EMU, timeout_ms: 5000 });
  let at = world.calls.length;
  await until(() => world.calls.length > at + 2);
  world.states.set(EMU, 'offline');
  at = world.calls.length;
  await until(() => world.calls.length > at + 2);
  world.states.set(EMU, 'device');
  assert.equal((await dropped).reason, 'instance-may-have-changed');

  // Leaving adb and coming back is uncertain even if it was only offline.
  world.states.set(EMU, 'offline');
  const gone = call({ serial: EMU, timeout_ms: 5000 });
  at = world.calls.length;
  await until(() => world.calls.length > at + 2);
  world.states.delete(EMU);
  at = world.calls.length;
  await until(() => world.calls.length > at + 2);
  world.states.set(EMU, 'offline');
  assert.equal((await gone).reason, 'instance-may-have-changed');
});

test('a caller is limited to WAIT_MAX_PER_CALLER running waits', async () => {
  const { call, world } = fixture();
  world.states.delete(POOL);
  const runs = Array.from({ length: WAIT_MAX_PER_CALLER }, () => call({ serial: POOL, timeout_ms: 5000 }));
  await assert.rejects(() => call({ serial: POOL, timeout_ms: 0 }), (err) => err.code === 'wait-limit' && err.status === 429);
  assert.equal((await call({ serial: POOL, timeout_ms: 0 }, { chatId: 'chatB' })).state, 'offline');
  assert.deepEqual(await call({ cancel: true }), { cancelled: WAIT_MAX_PER_CALLER });
  await Promise.all(runs);
  assert.equal((await call({ serial: POOL, timeout_ms: 0 })).state, 'offline', 'finished waits free their slots');
});

test('input is validated, adb failures are states, and every state is a known one', async () => {
  const { call, deps } = fixture();
  for (const args of [{}, { serial: POOL, id: 'x' }, { serial: 'bad serial' }, { serial: POOL, timeout_ms: WAIT_MAX_TIMEOUT_MS + 1 }, { serial: POOL, timeout_ms: -1 }]) {
    await assert.rejects(() => call(args), (err) => ['invalid-input', 'invalid-serial'].includes(err.code), JSON.stringify(args));
  }
  const missing = createAndroidDeviceWait({ ...deps, runner: async () => { throw Object.assign(new Error('adb-missing'), { code: 'adb-missing' }); } });
  assert.equal((await missing.wait({ serial: POOL, workspace: WS, owner: 'mcp:a' })).state, 'adb-unavailable');
  for (const spec of Object.values(WAIT_STATES)) assert.ok(['after-delay', 'after-action', 'never'].includes(spec.retry) && spec.next && spec.hint);
  assert.deepEqual([...parseAdbStates('List of devices attached\nemulator-5554\toffline\n\n')], [['emulator-5554', 'offline']]);
});

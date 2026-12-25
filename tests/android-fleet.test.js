import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import * as auth from '../lib/auth.js';
import { createDevicesStore } from '../lib/devices/store.js';
import { createDevicesService } from '../lib/devices/service.js';
import { createAndroidFleet, normalizeIp, parseAndroidFacts, parseConnectOutput, RELEASE_MAX_MINUTES } from '../lib/android/fleet.js';
import { createAndroidAccessPolicy } from '../lib/android/access-policy.js';
import { createDeviceLeaseManager } from '../lib/android/device-lease.js';
import { registerAndroidRoutes } from '../lib/android/routes.js';

const WS = '/projects/app';
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-fleet-')), 'devices.json');

/** Registry with a pool phone, a pool tablet, a personal phone, a non-pool phone and a foreign-workspace phone. */
function setup({ discovered, runner, now, lookup, file = tmpFile() } = {}) {
  const devices = createDevicesService({ store: createDevicesStore({ file }) });
  const add = (input) => devices.create({ platform: 'android', kind: 'adb-wifi', port: 5555, ...input }).device;
  const ids = {
    pool: add({ name: 'Pool phone', host: '192.168.1.11', testPool: true, personal: false }).id,
    tablet: add({ name: 'Tab', host: '192.168.1.12', testPool: true, personal: false, workspace: WS }).id,
    personal: add({ name: 'My phone', host: '192.168.1.13', testPool: true }).id,
    outside: add({ name: 'Not pool', host: '192.168.1.14' }).id,
    foreign: add({ name: 'Other ws', host: '192.168.1.15', testPool: true, personal: false, workspace: '/projects/other' }).id,
    offline: add({ name: 'Off', host: '192.168.1.16', testPool: true, personal: false }).id,
  };
  const listing = discovered || ['192.168.1.11:5555', '192.168.1.12:5555', '192.168.1.13:5555', '192.168.1.14:5555', '192.168.1.15:5555', 'R58M123 usb:1-1', 'adb-ABC._adb-tls-connect._tcp', 'emulator-5554'];
  const adbService = { list: async () => listing.map((line) => typeof line === 'string' ? { serial: line.split(' ')[0], model: 'M' } : line) };
  const leases = createDeviceLeaseManager();
  const fleet = createAndroidFleet({ devices, adbService, runner: runner || (async () => Buffer.from('')), getAdbPath: () => 'adb', leases, now, lookup, classify: async () => ({ state: 'free', reason: 'test' }) });
  return { devices, fleet, ids, leases, file, adbService };
}

test('tablet (sw 800 dp) and phone (sw 411 dp) are recognised from wm/getprop facts', async () => {
  const tablet = parseAndroidFacts({ model: 'SM-X810\n', serialno: 'R58M123\n', release: '14', sdk: '34', abis: 'arm64-v8a,armeabi-v7a', size: 'Physical size: 1600x2560\n', density: 'Physical density: 320\n', battery: '  AC powered: true\n  level: 87\n  status: 2\n' });
  assert.equal(tablet.serialno, 'R58M123');
  assert.equal(tablet.smallestWidthDp, 800);
  assert.deepEqual(tablet.abis, ['arm64-v8a', 'armeabi-v7a']);
  assert.deepEqual(tablet.battery, { level: 87, charging: true });
  const phone = parseAndroidFacts({ size: 'Physical size: 1440x3120\nOverride size: 1080x2340', density: 'Physical density: 560\nOverride density: 420', sdk: '35' });
  assert.equal(phone.smallestWidthDp, 411);
  assert.equal(phone.width, 1080);

  const calls = [];
  const facts = { 'ro.product.model': 'SM-X810', 'ro.serialno': 'R58M123', 'ro.build.version.release': '14', 'ro.build.version.sdk': '34', 'ro.product.cpu.abilist': 'arm64-v8a', size: 'Physical size: 1600x2560', density: 'Physical density: 320', battery: 'level: 50\nstatus: 3' };
  const { fleet, devices, ids } = setup({ runner: async (_f, args) => { calls.push(args); const key = args[4] || args[3]; return Buffer.from(facts[key] || facts[args[4]] || ''); } });
  const profile = await fleet.refreshFacts(ids.tablet, { workspace: WS });
  assert.equal(profile.resolvedFormFactor, 'tablet');
  assert.equal(profile.androidFacts.smallestWidthDp, 800);
  assert.equal(devices.store.get(ids.tablet).androidFacts.model, 'SM-X810');
  assert.equal(devices.store.get(ids.tablet).androidFacts.serialno, 'R58M123');
  for (const args of calls) { assert.deepEqual(args.slice(0, 3), ['-s', '192.168.1.12:5555', 'shell']); }
  assert.deepEqual(calls.map((a) => a.slice(3).join(' ')).sort(), ['dumpsys battery', 'getprop ro.build.version.release', 'getprop ro.build.version.sdk', 'getprop ro.product.cpu.abilist', 'getprop ro.product.model', 'getprop ro.serialno', 'wm density', 'wm size']);
  // An explicit form factor wins over the measurement.
  assert.equal(devices.update(ids.tablet, { formFactor: 'phone' }).device.formFactor, 'phone');
});

test('fleet joins discovery with the registry; USB, mDNS and foreign-workspace transports are unregistered', async () => {
  const { fleet, ids } = setup();
  const rows = await fleet.list({ workspace: WS });
  const by = Object.fromEntries(rows.map((r) => [r.serial, r]));
  assert.equal(by['emulator-5554'].kind, 'emulator');
  assert.equal(by['192.168.1.11:5555'].kind, 'registered');
  assert.equal(by['192.168.1.12:5555'].device.id, ids.tablet);
  assert.equal(by.R58M123.kind, 'unregistered');
  assert.equal(by['adb-ABC._adb-tls-connect._tcp'].kind, 'unregistered');
  assert.equal(by['192.168.1.15:5555'].kind, 'unregistered');
  // A device registered in another workspace says where, so the human and agents know why.
  assert.equal(by['192.168.1.15:5555'].otherWorkspace, '/projects/other');
  assert.equal(by.R58M123.otherWorkspace, undefined);
  assert.equal(by['192.168.1.11:5555'].otherWorkspace, undefined);
  assert.equal(by['192.168.1.16:5555'].connected, false);
  assert.equal(by['192.168.1.16:5555'].state, 'offline');
  // Without the workspace the scoped tablet is not a member either.
  assert.equal((await fleet.list()).find((r) => r.serial === '192.168.1.12:5555').kind, 'unregistered');
});

test('access policy: pool, personal/release window with TTL, classification, emulator and workspace', async () => {
  let time = 1_000_000;
  const { fleet, ids } = setup({ now: () => time });
  let use = { state: 'free', reason: 't' };
  const policy = createAndroidAccessPolicy({ fleet, classify: async () => use });
  const check = (serial, workspace = WS) => policy.check(serial, { workspace });
  assert.equal((await check('emulator-5554')).kind, 'emulator');
  for (const serial of ['192.168.1.14:5555', 'R58M123', 'adb-ABC._adb-tls-connect._tcp', '192.168.1.15:5555']) await assert.rejects(check(serial), { code: 'device-not-in-pool', status: 403 });
  await assert.rejects(check('192.168.1.12:5555', '/projects/other'), { code: 'device-not-in-pool' });
  await assert.rejects(check('192.168.1.15:5555'), (err) => err.code === 'device-not-in-pool' && err.status === 403
    && err.otherWorkspace === '/projects/other' && /another workspace \(\/projects\/other\)/.test(err.message));
  await assert.rejects(check('192.168.1.14:5555'), (err) => err.message === 'device-not-in-pool' && err.otherWorkspace === undefined);
  await assert.rejects(check('192.168.1.13:5555'), { code: 'device-not-released', status: 403 });
  assert.equal((await check('192.168.1.11:5555')).kind, 'registered');

  // Human-use classification for a non-personal pool device.
  for (const [state, code] of [['busy', 'device-in-human-use'], ['unknown', 'device-in-human-use'], ['locked', 'device-locked']]) {
    use = { state, reason: 't', ...(state === 'busy' ? { foreground: 'com.android.chrome' } : {}) };
    await assert.rejects(check('192.168.1.11:5555'), (err) => err.code === code && err.message.includes('t') && (state !== 'busy' || err.message.includes('com.android.chrome')));
    // Background-only operations skip screen classification while still enforcing pool and release checks.
    assert.equal((await policy.check('192.168.1.11:5555', { workspace: WS, requireScreenFree: false })).kind, 'registered');
  }
  await assert.rejects(policy.check('192.168.1.13:5555', { workspace: WS, requireScreenFree: false }), { code: 'device-not-released' });
  await assert.rejects(policy.check('192.168.1.14:5555', { workspace: WS, requireScreenFree: false }), { code: 'device-not-in-pool' });

  // Release window: busy tolerated (the human handed it over), unknown/locked still block.
  assert.equal(RELEASE_MAX_MINUTES, 1440);
  assert.throws(() => fleet.openRelease(ids.personal, 0), { code: 'invalid-release-minutes' });
  assert.throws(() => fleet.openRelease(ids.personal, 1441), { code: 'invalid-release-minutes' });
  assert.throws(() => fleet.openRelease(ids.personal, 1.5), { code: 'invalid-release-minutes' });
  assert.throws(() => fleet.openRelease(ids.foreign, 10, { workspace: WS }), { code: 'device-not-found' });
  assert.equal(fleet.openRelease(ids.personal, 1440, { workspace: WS }).releasePermanent, false);
  fleet.openRelease(ids.personal, 5, { workspace: WS });
  use = { state: 'busy', reason: 't' };
  assert.equal((await check('192.168.1.13:5555')).released, true);
  for (const [state, code] of [['unknown', 'device-in-human-use'], ['locked', 'device-locked']]) {
    use = { state, reason: 't' };
    await assert.rejects(check('192.168.1.13:5555'), { code });
  }
  use = { state: 'free', reason: 't' };
  time += 5 * 60 * 1000;
  await assert.rejects(check('192.168.1.13:5555'), { code: 'device-not-released' });
  fleet.openRelease(ids.personal, 1, { workspace: WS });
  fleet.closeRelease(ids.personal, { workspace: WS });
  await assert.rejects(check('192.168.1.13:5555'), { code: 'device-not-released' });
});

test('reconnect: pool members only, public IPs refused before adb, refused port = tcpip-lost', async () => {
  const calls = [];
  const replies = { '192.168.1.11:5555': 'already connected to 192.168.1.11:5555', '192.168.1.16:5555': "failed to connect to '192.168.1.16:5555': Connection refused\n" };
  const { fleet, devices, ids } = setup({ lookup: async () => '8.8.8.8', runner: async (_f, args) => { calls.push(args); return Buffer.from(replies[args[1]] || 'cannot connect: No route to host'); } });
  const pub = devices.create({ platform: 'android', kind: 'adb-wifi', name: 'Public', host: '8.8.8.8', port: 5555, testPool: true, personal: false }).device;
  const named = devices.create({ platform: 'android', kind: 'adb-wifi', name: 'Named', host: 'evil.example', port: 5555, testPool: true, personal: false }).device;
  const results = Object.fromEntries((await fleet.reconnect({ workspace: WS })).map((r) => [r.id, r.state]));
  assert.equal(results[pub.id], 'endpoint-not-private');
  assert.equal(results[named.id], 'endpoint-not-private');
  assert.equal(results[ids.pool], 'connected');
  assert.equal(results[ids.offline], 'tcpip-lost');
  assert.equal(results[ids.outside], undefined);
  assert.equal(results[ids.foreign], undefined);
  assert.ok(calls.every((args) => args.length === 2 && args[0] === 'connect' && !/8\.8\.8\.8/.test(args[1])));
  const offline = (await fleet.list({ workspace: WS })).find((r) => r.device?.id === ids.offline);
  assert.equal(offline.state, 'tcpip-lost');
  assert.equal(parseConnectOutput('connected to 10.0.0.2:5555'), 'connected');
  assert.equal(parseConnectOutput('failed to connect to 10.0.0.2:5555 (111)'), 'tcpip-lost');
});

test('fleet REST: owner session + CSRF + workspace, profile edits, release window, reconnect', async (t) => {
  auth.setPassword('android-fleet-test');
  const token = auth.createSession(), csrf = auth.getCsrfTokenForSessionToken(token);
  const { fleet, devices, ids } = setup({ runner: async () => Buffer.from('connected to x') });
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { if (req.get('X-Test-Mcp')) req.mcpIntegration = {}; next(); });
  registerAndroidRoutes(app, { readSettings: () => ({}), fleet, devices, service: { list: async () => [], screenshot: async () => Buffer.alloc(0) } });
  const server = app.listen(0, '127.0.0.1'); await new Promise((r) => server.once('listening', r));
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}/api/devices/android/fleet`;
  const q = `?workspaceFolder=${encodeURIComponent(WS)}`;
  const headers = { cookie: `cr_session=${token}`, [auth.AUTH_CSRF_HEADER]: csrf, 'content-type': 'application/json' };
  const call = (method, p, body, h = headers) => fetch(base + p + q, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });

  const list = await call('GET', '');
  assert.equal(list.status, 200); assert.equal(list.headers.get('cache-control'), 'no-store');
  assert.ok((await list.json()).devices.some((d) => d.device?.id === ids.tablet));
  assert.equal((await call('POST', `/${ids.personal}/release`, { minutes: 30 }, { ...headers, [auth.AUTH_CSRF_HEADER]: '' })).status, 403);
  assert.equal((await call('POST', `/${ids.personal}/release`, { minutes: 30 }, { ...headers, 'X-Test-Mcp': '1' })).status, 403);
  assert.equal((await fetch(`${base}/${ids.personal}/release`, { method: 'POST', headers, body: '{"minutes":30}' })).status, 400);
  const opened = await call('POST', `/${ids.personal}/release`, { minutes: 30 });
  assert.equal(opened.status, 200); assert.ok((await opened.json()).releaseUntil);
  assert.equal(fleet.isReleased(ids.personal), true);
  assert.equal((await call('POST', `/${ids.personal}/release`, { minutes: 1440 })).status, 200);
  assert.equal((await call('POST', `/${ids.personal}/release`, { minutes: 1441 })).status, 400);
  assert.equal((await call('POST', `/${ids.personal}/release`, { permanent: 'yes' })).status, 400);
  const perm = await call('POST', `/${ids.personal}/release`, { permanent: true });
  assert.equal(perm.status, 200);
  assert.deepEqual(await perm.json(), { ok: true, id: ids.personal, releaseUntil: null, releasePermanent: true });
  assert.equal(fleet.isReleased(ids.personal), true);
  assert.equal((await call('POST', `/${ids.personal}/release`, { permanent: true }, { ...headers, 'X-Test-Mcp': '1' })).status, 403);
  assert.equal((await call('POST', `/${ids.personal}/release`, { revoke: true })).status, 200);
  assert.equal(fleet.isReleased(ids.personal), false);
  assert.equal((await call('POST', `/${ids.foreign}/release`, { minutes: 5 })).status, 404);

  // Client IP detection (proxy-aware via x-forwarded-for) and manual usedByMe toggle.
  const proxiedList = await call('GET', '', undefined, { ...headers, 'x-forwarded-for': '192.168.1.13, 10.0.0.1' });
  assert.equal(proxiedList.status, 200);
  const proxiedDevices = (await proxiedList.json()).devices;
  assert.equal(proxiedDevices.find((d) => d.device?.id === ids.personal)?.isClient, true);
  assert.equal(proxiedDevices.find((d) => d.device?.id === ids.pool)?.isClient, false);

  assert.equal((await call('PATCH', `/${ids.outside}`, { testPool: true, personal: false, formFactor: 'tablet', usedByMe: true })).status, 200);
  assert.equal(devices.store.get(ids.outside).testPool, true);
  assert.equal(devices.store.get(ids.outside).usedByMe, true);
  assert.equal((await call('PATCH', `/${ids.outside}`, { usedByMe: 'yes' })).status, 400);
  assert.equal((await call('PATCH', `/${ids.outside}`, { host: '8.8.8.8' })).status, 400);
  assert.equal((await call('PATCH', `/${ids.outside}`, { testPool: 'yes' })).status, 400);
  assert.equal((await call('PATCH', `/${ids.foreign}`, { testPool: false })).status, 404);
  assert.equal((await call('POST', `/${ids.foreign}/rebind`, { serial: 'adb-ABC._adb-tls-connect._tcp' })).status, 404);
  assert.equal((await call('POST', `/${ids.tablet}/rebind`, { serial: 'adb-ABC._adb-tls-connect._tcp' })).status, 409);
  const reconnect = await call('POST', '/reconnect', {});
  assert.equal(reconnect.status, 200); assert.ok(Array.isArray((await reconnect.json()).results));
});

test('fleet delete route enforces owner, CSRF, workspace and active leases', async (t) => {
  auth.setPassword('android-fleet-delete-test');
  const token = auth.createSession(), csrf = auth.getCsrfTokenForSessionToken(token);
  const { fleet, devices, ids, leases } = setup();
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { if (req.get('X-Test-Mcp')) req.mcpIntegration = {}; next(); });
  registerAndroidRoutes(app, { readSettings: () => ({}), fleet, devices });
  const server = app.listen(0, '127.0.0.1'); await new Promise((r) => server.once('listening', r));
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}/api/devices/android/fleet`;
  const headers = { cookie: `cr_session=${token}`, [auth.AUTH_CSRF_HEADER]: csrf };
  const del = (id, workspace = WS, h = headers) => fetch(`${base}/${id}?workspaceFolder=${encodeURIComponent(workspace)}`, { method: 'DELETE', headers: h });

  assert.equal((await del(ids.tablet, WS, {})).status, 401);
  assert.equal((await del(ids.tablet, WS, { cookie: headers.cookie })).status, 403);
  assert.equal((await del(ids.tablet, WS, { ...headers, 'X-Test-Mcp': '1' })).status, 403);
  assert.equal((await del(ids.foreign)).status, 404);
  assert.ok(devices.store.get(ids.foreign));
  assert.equal((await del(ids.tablet, '/projects/other')).status, 404);
  assert.ok(devices.store.get(ids.tablet));
  leases.acquire('192.168.1.12:5555', 'test-run:delete-test');
  const busy = await del(ids.tablet);
  assert.equal(busy.status, 409);
  assert.equal((await busy.json()).error, 'device-busy');
  assert.ok(devices.store.get(ids.tablet));
  leases.release('192.168.1.12:5555', 'test-run:delete-test');
  assert.equal((await del(ids.tablet)).status, 200);
  assert.equal(devices.store.get(ids.tablet), null);
});

test('fleet deletion clears timed release and reconnect state for the removed id', async () => {
  const { fleet, devices, ids } = setup({ discovered: [], lookup: async () => '8.8.8.8', runner: async () => Buffer.from("failed to connect to '192.168.1.16:5555': Connection refused\n") });
  const snapshot = devices.store.get(ids.offline);
  fleet.openRelease(ids.offline, 30, { workspace: WS });
  await fleet.reconnect({ workspace: WS });
  assert.equal(fleet.isReleased(ids.offline), true);
  assert.equal((await fleet.list({ workspace: WS })).find((row) => row.device?.id === ids.offline)?.state, 'tcpip-lost');
  assert.deepEqual(fleet.remove(ids.offline, { workspace: WS }), { id: ids.offline });
  assert.equal(devices.store.get(ids.offline), null);
  assert.equal(fleet.isReleased(ids.offline), false);

  // Reintroduce the same id through a test-only registry view to observe stale process state.
  const originalList = devices.store.list;
  devices.store.list = () => [...originalList(), snapshot];
  const row = (await fleet.list({ workspace: WS })).find((item) => item.device?.id === ids.offline);
  assert.equal(row?.state, 'offline');
});

test('adopt: unknown host:port becomes a personal pool device here; the entry of another project is shared with this one; USB/mDNS refused', async () => {
  const { fleet, devices, ids } = setup({ discovered: ['192.168.1.15:5555', '192.168.1.20:5555', 'R58M123 usb:1-1', 'adb-ABC._adb-tls-connect._tcp'] });
  const created = await fleet.adopt('192.168.1.20:5555', { workspace: WS });
  assert.equal(created.adopted, 'created');
  const stored = devices.store.list().find((d) => d.host === '192.168.1.20');
  assert.deepEqual([stored.workspace, stored.port, stored.testPool, stored.personal, stored.name], [WS, 5555, true, true, 'M']);

  await assert.rejects(fleet.adopt('192.168.1.15:5555', {}), { code: 'workspace-required' });
  assert.equal(devices.store.get(ids.foreign).workspace, '/projects/other', 'a scope without a folder shares nothing');
  const shared = await fleet.adopt('192.168.1.15:5555', { workspace: WS });
  assert.equal(shared.adopted, 'shared');
  const foreign = devices.store.get(ids.foreign);
  assert.deepEqual([foreign.workspace, foreign.sharedWith, foreign.testPool, foreign.personal], ['/projects/other', [WS], true, false]);
  assert.equal(devices.store.list().filter((d) => d.host === '192.168.1.15').length, 1, 'no duplicate entry');
  assert.equal(fleet.resolve('192.168.1.15:5555', { workspace: '/projects/other' }).kind, 'registered', 'still visible to the original project');
  assert.equal(fleet.resolve('192.168.1.15:5555', { workspace: '/projects/third' }).kind, 'unregistered', 'a third project does not get it');
  const all = await fleet.adopt('192.168.1.15:5555', { workspace: '/projects/third', all: true });
  assert.deepEqual([all.device.workspace, all.device.projects], ['', []]);
  // Already shared here while the card waited: "every project" is applied all the same.
  devices.update(ids.foreign, { workspace: '/projects/other', sharedWith: [WS] });
  assert.deepEqual((await fleet.adopt('192.168.1.15:5555', { workspace: WS, all: true })).device.projects, []);

  assert.equal((await fleet.adopt('192.168.1.20:5555', { workspace: WS })).adopted, 'already');
  for (const serial of ['R58M123', 'adb-ABC._adb-tls-connect._tcp']) await assert.rejects(fleet.adopt(serial, { workspace: WS }), { code: 'device-not-registrable' });
  await assert.rejects(fleet.adopt('192.168.1.30:5555', { workspace: WS }), { code: 'device-not-active' });
});

test('adopt bound to an entry refuses when another device took its address, and never creates one', async () => {
  const at = '192.168.1.15:5555';
  const { fleet, devices, ids } = setup({ discovered: [at, '192.168.1.99:5555'] });
  const entryId = fleet.hiddenEntryId(at, WS);
  assert.equal(entryId, ids.foreign);
  // The phone moved and a device this project already sees was registered at the old address.
  devices.update(ids.foreign, { host: '192.168.1.98', port: 5555, serial: '192.168.1.98:5555' });
  const other = devices.create({ platform: 'android', kind: 'adb-wifi', name: 'Y', host: '192.168.1.15', port: 5555, serial: at, workspace: WS }).device;
  await assert.rejects(fleet.adopt(at, { workspace: WS, all: true, entryId }), { code: 'device-changed' });
  assert.equal(devices.store.get(other.id).workspace, WS);
  assert.deepEqual([devices.store.get(ids.foreign).workspace, devices.store.get(ids.foreign).sharedWith], ['/projects/other', []]);
  const count = devices.store.list().length;
  await assert.rejects(fleet.adopt('192.168.1.99:5555', { workspace: WS, entryId }), { code: 'device-changed' });
  assert.equal(devices.store.list().length, count);
});

test('permanent release persists across restart, grants policy access, and closes cleanly', async () => {
  let time = 1_000_000;
  const { fleet, devices, ids, file, adbService } = setup({ now: () => time });
  // Open a timed release on pool and a permanent release on personal.
  fleet.openRelease(ids.pool, 60, { workspace: WS });
  const opened = fleet.openRelease(ids.personal, { permanent: true }, { workspace: WS });
  assert.deepEqual(opened, { id: ids.personal, releaseUntil: null, releasePermanent: true });
  assert.equal(fleet.isReleased(ids.personal), true);
  assert.equal(devices.store.get(ids.personal).agentRelease, 'permanent');

  // Simulate server restart: fresh store, service and fleet instance reading the same devices.json.
  const reloadedDevices = createDevicesService({ store: createDevicesStore({ file }) });
  const reloadedFleet = createAndroidFleet({ devices: reloadedDevices, adbService, now: () => time + 10_000_000, classify: async () => ({ state: 'busy', reason: 'test' }) });
  assert.equal(reloadedFleet.isReleased(ids.personal), true, 'permanent release survives restart');
  assert.equal(reloadedFleet.isReleased(ids.pool), false, 'timed release is memory-only and ends on restart');

  const rows = await reloadedFleet.list({ workspace: WS });
  const personalRow = rows.find((r) => r.device?.id === ids.personal);
  assert.equal(personalRow.releasePermanent, true);
  assert.equal(personalRow.releaseUntil, null);

  // Access policy honours permanent release (tolerates busy, still blocks locked/unknown).
  let state = 'busy';
  const policy = createAndroidAccessPolicy({ fleet: reloadedFleet, classify: async () => ({ state, reason: 't' }) });
  assert.equal((await policy.check('192.168.1.13:5555', { workspace: WS })).released, true);
  state = 'locked';
  await assert.rejects(policy.check('192.168.1.13:5555', { workspace: WS }), { code: 'device-locked' });

  // Switching from permanent to timed clears the persisted permanent flag.
  reloadedFleet.openRelease(ids.personal, 30, { workspace: WS });
  assert.equal(createDevicesStore({ file }).get(ids.personal).agentRelease, null);

  // Re-opening permanent via options object and revoking clears disk persistence too.
  reloadedFleet.openRelease(ids.personal, null, { workspace: WS, permanent: true });
  assert.equal(createDevicesStore({ file }).get(ids.personal).agentRelease, 'permanent');
  assert.deepEqual(reloadedFleet.closeRelease(ids.personal, { workspace: WS }), { id: ids.personal, releaseUntil: null, releasePermanent: false });
  assert.equal(reloadedFleet.isReleased(ids.personal), false);
  assert.equal(createDevicesStore({ file }).get(ids.personal).agentRelease, null);

  // Persistence failure surfaces a 500 error instead of silently returning ok.
  const brokenStore = { ...reloadedDevices.store, setAgentRelease: () => false };
  const brokenFleet = createAndroidFleet({ devices: { ...reloadedDevices, store: brokenStore }, adbService });
  assert.throws(() => brokenFleet.openRelease(ids.personal, { permanent: true }, { workspace: WS }), { code: 'release-persist-failed', status: 500 });
});

test('fleet marks the matching adb-wifi row with isClient and normalizes IP formats', async () => {
  assert.equal(normalizeIp('::ffff:192.168.1.13'), '192.168.1.13');
  assert.equal(normalizeIp('192.168.1.13:54321'), '192.168.1.13');
  assert.equal(normalizeIp('[FD00:0000::1]:5555'), 'fd00::1');
  assert.equal(normalizeIp('fd00::1%eth0'), 'fd00::1');
  assert.equal(normalizeIp(''), '');

  const { fleet, ids } = setup({ discovered: ['192.168.1.11:5555', '192.168.1.13:5555', '192.168.1.99:5555', 'R58M123', 'emulator-5554'] });
  const mappedRows = await fleet.list({ workspace: WS, clientIp: '::ffff:192.168.1.13' });
  assert.equal(mappedRows.find((r) => r.device?.id === ids.personal).isClient, true);
  assert.equal(mappedRows.find((r) => r.device?.id === ids.pool).isClient, false);
  assert.equal(mappedRows.find((r) => r.serial === 'emulator-5554').isClient, false);
  assert.equal(mappedRows.find((r) => r.serial === 'R58M123').isClient, false);

  const unregisteredRows = await fleet.list({ workspace: WS, clientIp: '192.168.1.99' });
  assert.equal(unregisteredRows.find((r) => r.serial === '192.168.1.99:5555').isClient, true);

  const noClientRows = await fleet.list({ workspace: WS });
  assert.ok(noClientRows.every((r) => r.isClient === false));
});

test('fleet collapses USB/mDNS aliases by persisted serialno without granting alias access', async () => {
  const aliases = ['R58M123', 'adb-R58M123-random._adb-tls-connect._tcp'];
  const calls = [];
  const { fleet, devices, ids } = setup({
    discovered: [{ serial: '192.168.1.11:5555', model: 'SM S938B' }, ...aliases.map((serial) => ({ serial, model: serial }))],
    runner: async (...args) => { calls.push(args); throw new Error('unexpected probe'); },
  });
  devices.store.setAndroidFacts(ids.pool, { serialno: 'R58M123' });
  fleet.openRelease(ids.pool, { permanent: true });
  const rows = await fleet.list({ workspace: WS, clientIp: '192.168.1.11' });
  assert.deepEqual(rows.filter((row) => row.connected).map((row) => row.serial), ['192.168.1.11:5555']);
  assert.equal(rows.find((row) => row.device?.id === ids.pool).isClient, true);
  assert.deepEqual(calls, [], 'stored identity is sufficient even with missing alias model');
  const policy = createAndroidAccessPolicy({ fleet, classify: async () => ({ state: 'free' }) });
  assert.equal((await policy.check('192.168.1.11:5555', { workspace: WS })).kind, 'registered');
  for (const serial of aliases) {
    assert.equal(fleet.resolve(serial, { workspace: WS }).kind, 'unregistered');
    await assert.rejects(policy.check(serial, { workspace: WS }), { code: 'device-not-in-pool' });
  }
});

test('fleet probes only a candidate registered transport to identify USB and mDNS duplicates', async () => {
  const calls = [];
  const { fleet } = setup({
    discovered: ['adb-R58M123-random._adb-tls-connect._tcp', 'R58M123', '192.168.1.11:5555'],
    runner: async (_file, args, opts) => { calls.push({ args, opts }); return Buffer.from('R58M123\n'); },
  });
  const rows = await fleet.list({ workspace: WS });
  assert.deepEqual(rows.filter((row) => row.connected).map((row) => row.serial), ['192.168.1.11:5555']);
  assert.deepEqual(calls, [{ args: ['-s', '192.168.1.11:5555', 'shell', 'getprop', 'ro.serialno'], opts: { timeout: 2000, maxBuffer: 1024 } }]);
});

test('different unregistered phone of the same model stays visible when hardware serials differ', async () => {
  const calls = [];
  const { fleet } = setup({
    discovered: ['192.168.1.11:5555', 'R58OTHER', 'adb-R58OTHER-random._adb-tls-connect._tcp'],
    runner: async (_file, args) => { calls.push(args); return Buffer.from('R58M123'); },
  });
  const rows = await fleet.list({ workspace: WS });
  for (const serial of ['R58OTHER', 'adb-R58OTHER-random._adb-tls-connect._tcp']) {
    assert.equal(rows.find((row) => row.serial === serial)?.kind, 'unregistered');
  }
  assert.equal(calls.length, 1);
});

test('stored different hardware identity prevents a same-model fallback without probing', async () => {
  const calls = [];
  const { fleet, devices, ids } = setup({
    discovered: ['192.168.1.11:5555', 'R58OTHER'],
    runner: async (...args) => { calls.push(args); return Buffer.from(''); },
  });
  devices.store.setAndroidFacts(ids.pool, { serialno: 'R58M123' });
  assert.equal((await fleet.list({ workspace: WS })).find((row) => row.serial === 'R58OTHER')?.kind, 'unregistered');
  assert.deepEqual(calls, []);
});

test('unregistered phones remain visible unless identity or model ties them to an offline registered entry', async () => {
  // A known hardware serial that matches an offline registered entry folds into that entry.
  const matched = setup({ discovered: ['R58M123'], runner: async () => Buffer.from('') });
  matched.devices.store.setAndroidFacts(matched.ids.pool, { serialno: 'R58M123' });
  const merged = await matched.fleet.list({ workspace: WS });
  assert.equal(merged.find((row) => row.serial === 'R58M123'), undefined);
  assert.equal(merged.find((row) => row.device?.id === matched.ids.pool).liveAlias.serial, 'R58M123');
  // A different serial or model keeps the live phone visible and untouched.
  for (const { discovered, serialno } of [
    { discovered: [{ serial: '192.168.1.11:5555', model: 'Pixel' }, { serial: 'R58M123', model: 'Samsung' }], serialno: 'R58OTHER' },
  ]) {
    const calls = [];
    const { fleet, devices, ids } = setup({ discovered, runner: async (...args) => { calls.push(args); return Buffer.from(''); } });
    devices.store.setAndroidFacts(ids.pool, { serialno });
    assert.equal((await fleet.list({ workspace: WS })).find((row) => row.serial === 'R58M123')?.kind, 'unregistered');
    assert.deepEqual(calls, []);
  }
});

test('model fallback collapses a single alias only when identity is unavailable', async () => {
  for (const result of ['', 'unknown', new Error('adb-timeout')]) {
    const { fleet } = setup({
      discovered: ['192.168.1.11:5555', 'adb-R58M123-random._adb-tls-connect._tcp'],
      runner: async () => { if (result instanceof Error) throw result; return Buffer.from(result); },
    });
    assert.deepEqual((await fleet.list({ workspace: WS })).filter((row) => row.connected).map((row) => row.serial), ['192.168.1.11:5555']);
  }
  for (const discovered of [
    ['192.168.1.11:5555', '192.168.1.12:5555', 'R58M123'],
    ['192.168.1.11:5555', 'R58M123', 'R58OTHER'],
    ['192.168.1.11:5555', '192.168.1.99:5555'],
  ]) {
    const { fleet } = setup({ discovered });
    assert.equal((await fleet.list({ workspace: WS })).filter((row) => row.connected).length, discovered.length, 'ambiguous groups and unknown network peers stay visible');
  }
});

test('network aliases collapse only with matching probed hardware identity', async () => {
  const { fleet } = setup({
    discovered: ['192.168.1.11:5555', '192.168.1.11:39001'],
    runner: async () => Buffer.from('R58M123'),
  });
  assert.deepEqual((await fleet.list({ workspace: WS })).filter((row) => row.connected).map((row) => row.serial), ['192.168.1.11:5555']);
  assert.equal(fleet.resolve('192.168.1.11:39001', { workspace: WS }).kind, 'unregistered');
});

test('optional hardware fact failure does not break refresh; invalid identities are discarded', async () => {
  const { fleet, ids } = setup({ runner: async (_file, args) => {
    if (args[4] === 'ro.serialno') throw new Error('adb-failed');
    return Buffer.from('');
  } });
  assert.equal((await fleet.refreshFacts(ids.pool, { workspace: WS })).androidFacts.serialno, null);
  for (const serialno of ['unknown', 'null', 'none', '000000', 'bad serial', 'x'.repeat(129)]) {
    assert.equal(parseAndroidFacts({ serialno }).serialno, null);
  }
});

/** One registered phone whose wireless-debugging address changed, plus its live mDNS transport. */
function staleAddressSetup({ facts, extra = [], runner } = {}) {
  const devices = createDevicesService({ store: createDevicesStore({ file: tmpFile() }) });
  const entry = devices.create({ platform: 'android', kind: 'adb-wifi', port: 5555, name: 'SM S938B', host: '172.16.2.2', testPool: true, personal: true }).device;
  devices.store.setAndroidFacts(entry.id, { model: 'SM-S938B', ...(facts || {}) });
  for (const [i, host] of extra.entries()) {
    const other = devices.create({ platform: 'android', kind: 'adb-wifi', port: 5555, name: `Other ${i}`, host, testPool: true, personal: true }).device;
    devices.store.setAndroidFacts(other.id, { model: 'SM-S938B' });
  }
  const live = [{ serial: 'adb-TESTSERIAL1-Abc123._adb-tls-connect._tcp', model: 'SM_S938B' }];
  const calls = [];
  const adbService = { list: async () => live.slice() };
  const mdns = 'List of discovered mdns services\nadb-TESTSERIAL1-Abc123\t_adb-tls-connect._tcp\t172.16.10.77:41234\n';
  const run = runner || (async (_adb, args) => {
    calls.push(args.join(' '));
    if (args[0] === 'mdns') return Buffer.from(mdns);
    if (args[0] === 'connect') { live.push({ serial: args[1], model: 'SM_S938B' }); return Buffer.from(`connected to ${args[1]}`); }
    return Buffer.from('');
  });
  const fleet = createAndroidFleet({ devices, adbService, runner: run, getAdbPath: () => 'adb', leases: createDeviceLeaseManager(), lookup: async (h) => h, classify: async () => ({ state: 'free', reason: 'test' }) });
  return { devices, fleet, entry, calls, live };
}

test('a live mDNS transport is merged into the matching offline registered entry (no second card)', async () => {
  const { fleet, entry } = staleAddressSetup();
  const rows = await fleet.list({});
  assert.equal(rows.length, 1, 'one phone, one row');
  assert.equal(rows[0].kind, 'registered');
  assert.equal(rows[0].connected, false);
  assert.equal(rows[0].device.id, entry.id);
  assert.deepEqual(rows[0].liveAlias, { serial: 'adb-TESTSERIAL1-Abc123._adb-tls-connect._tcp', model: 'SM_S938B' });
});

test('ambiguous or mismatching offline entries keep the live transport visible', async () => {
  const ambiguous = staleAddressSetup({ extra: ['172.16.10.208'] });
  const rows = await ambiguous.fleet.list({});
  const alias = rows.find((r) => r.serial.startsWith('adb-'));
  assert.equal(alias.kind, 'unregistered');
  assert.equal(alias.candidates.length, 2);
  const different = staleAddressSetup({ facts: { serialno: 'OTHERSERIAL1' } });
  const mismatch = await different.fleet.list({});
  assert.ok(mismatch.some((r) => r.kind === 'unregistered' && !r.liveAlias), 'known different hardware serials are two phones');
});

test('rebind points the registered entry at the live mDNS endpoint and connects it', async () => {
  const { fleet, devices, entry, calls } = staleAddressSetup();
  const result = await fleet.rebind(entry.id, 'adb-TESTSERIAL1-Abc123._adb-tls-connect._tcp', {});
  assert.equal(result.endpoint, '172.16.10.77:41234');
  assert.equal(result.state, 'connected');
  const stored = devices.store.get(entry.id);
  assert.equal(stored.host, '172.16.10.77');
  assert.equal(stored.port, 41234);
  assert.ok(calls.includes('connect 172.16.10.77:41234'));
  const rows = await fleet.list({});
  assert.equal(rows.length, 1, 'the mDNS alias collapses once the registered address is online');
  assert.equal(rows[0].connected, true);
});

test('rebind refuses mismatching hardware, unknown endpoints and non-alias serials', async () => {
  const wrong = staleAddressSetup({ facts: { serialno: 'OTHERSERIAL1' } });
  await assert.rejects(() => wrong.fleet.rebind(wrong.entry.id, 'adb-TESTSERIAL1-Abc123._adb-tls-connect._tcp', {}), /device-mismatch/);
  const silent = staleAddressSetup({ runner: async () => Buffer.from('List of discovered mdns services\n') });
  await assert.rejects(() => silent.fleet.rebind(silent.entry.id, 'adb-TESTSERIAL1-Abc123._adb-tls-connect._tcp', {}), /endpoint-unknown/);
  const plain = staleAddressSetup();
  await assert.rejects(() => plain.fleet.rebind(plain.entry.id, '172.16.10.77:41234', {}), /invalid-serial/);
});

test('merge keeps a project the owner removed while adb was being listed out of the result; too many projects change nothing', async () => {
  const { fleet, devices, ids, adbService } = setup();
  const a = ids.tablet, b = devices.create({ platform: 'android', kind: 'adb-wifi', name: 'Tab again', host: '192.168.1.32', port: 5555, workspace: WS }).device.id;
  for (const id of [a, b]) devices.store.setAndroidFacts(id, { serialno: 'TAB1', refreshedAt: '2026-01-01T00:00:00Z' });
  devices.update(a, { sharedWith: ['/projects/gone'] });
  const list = adbService.list;
  adbService.list = async () => { const rows = await list(); devices.update(a, { sharedWith: [] }); return rows; };
  const merged = await fleet.merge(a, b, { workspace: WS });
  assert.deepEqual(merged.device.projects, [WS]);

  const c = devices.create({ platform: 'android', kind: 'adb-wifi', name: 'Tab third', host: '192.168.1.33', port: 5555, workspace: WS, sharedWith: ['/z'] }).device.id;
  devices.store.setAndroidFacts(c, { serialno: 'TAB1', refreshedAt: '2026-01-01T00:00:00Z' });
  const full = Array.from({ length: 49 }, (_, n) => `/p${n}`);
  adbService.list = async () => { const rows = await list(); devices.update(merged.device.id, { sharedWith: full }); return rows; };
  await assert.rejects(fleet.merge(merged.device.id, c, { workspace: WS }), { code: 'project-limit' });
  assert.ok(devices.store.get(c) && devices.store.get(merged.device.id));
});

import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDeviceLeaseManager, MAX_TOTAL_SLOTS } from '../lib/android/device-lease.js';
import { createAndroidService } from '../lib/android/adb.js';

const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const tick = () => new Promise((r) => setImmediate(r));

test('a second owner gets device-busy with only the holder type; TTL frees the device', () => {
  let time = 0;
  const leases = createDeviceLeaseManager({ now: () => time });
  const lease = leases.acquire('10.0.0.5:5555', 'test-run:run1', { ttlMs: 1000 });
  assert.equal(lease.ownerType, 'test-run');
  assert.throws(() => leases.acquire('10.0.0.5:5555', 'mcp:chatA'), (err) => err.code === 'device-busy' && err.status === 409 && err.ownerType === 'test-run');
  // The same owner renews instead of conflicting.
  assert.equal(leases.acquire('10.0.0.5:5555', 'test-run:run1', { ttlMs: 1000 }).ownerType, 'test-run');
  time = 999; assert.equal(leases.holds('10.0.0.5:5555', 'test-run:run1'), true);
  time = 1000; assert.equal(leases.get('10.0.0.5:5555'), null);
  assert.equal(leases.acquire('10.0.0.5:5555', 'mcp:chatA').ownerType, 'mcp');
  assert.equal(leases.release('10.0.0.5:5555', 'mcp:other'), false);
  assert.equal(leases.release('10.0.0.5:5555', 'mcp:chatA'), true);
  assert.equal(leases.list().length, 0);
});

test('owner format and TTL bounds are validated', () => {
  const leases = createDeviceLeaseManager();
  for (const owner of ['', 'mcp:', 'root:1', 'mcp:a b', 'live:x;id']) assert.throws(() => leases.acquire('emulator-5554', owner), { code: 'invalid-lease-owner' });
  for (const ttlMs of [0, -1, 1.5, 5 * 60 * 60 * 1000]) assert.throws(() => leases.acquire('emulator-5554', 'mcp:a', { ttlMs }), { code: 'invalid-lease-ttl' });
});

test('withLease releases an implicit lease also on error and keeps an explicit one', async () => {
  const leases = createDeviceLeaseManager();
  await assert.rejects(leases.withLease('s1', 'mcp:a', async () => { throw new Error('boom'); }), /boom/);
  assert.equal(leases.get('s1'), null);
  leases.acquire('s1', 'mcp:a', { ttlMs: 60000 });
  await leases.withLease('s1', 'mcp:a', async () => {});
  assert.equal(leases.holds('s1', 'mcp:a'), true);
  await assert.rejects(leases.withLease('s1', 'live:b', async () => {}), { code: 'device-busy' });
});

test('withLease never shortens an own longer lease and never drops an explicit lease taken meanwhile', async () => {
  let time = 0;
  const leases = createDeviceLeaseManager({ now: () => time });
  // Explicit 30 min lease, then per-call implicit leases (default 2 min TTL).
  leases.acquire('s1', 'mcp:a', { ttlMs: 30 * 60 * 1000 });
  const explicitExpiry = leases.get('s1').expiresAt;
  time = 60 * 1000;
  for (let i = 0; i < 3; i++) await leases.withLease('s1', 'mcp:a', async () => {});
  assert.equal(leases.get('s1').expiresAt, explicitExpiry);
  // Near the end of the explicit lease the implicit TTL extends it (max), never shortens.
  time = 29 * 60 * 1000;
  await leases.withLease('s1', 'mcp:a', async () => { assert.equal(leases.get('s1').expiresAt, new Date(31 * 60 * 1000).toISOString()); });
  assert.equal(leases.holds('s1', 'mcp:a'), true);
  // An implicit lease replaced by an explicit one during the call survives the release.
  time = 0;
  await leases.withLease('s2', 'mcp:a', async () => { leases.acquire('s2', 'mcp:a', { ttlMs: 30 * 60 * 1000 }); });
  assert.equal(leases.holds('s2', 'mcp:a'), true);
  assert.equal(leases.get('s2').expiresAt, new Date(30 * 60 * 1000).toISOString());
  // A plain implicit lease is still released after the call.
  await leases.withLease('s3', 'mcp:a', async () => { assert.equal(leases.holds('s3', 'mcp:a'), true); });
  assert.equal(leases.get('s3'), null);
});

test('pairing owner and atomic acquireGroup rollback on conflict', () => {
  const leases = createDeviceLeaseManager();
  const group = ['192.168.1.50:41234', '192.168.1.50:5555', 'adb-XYZ._adb-tls-connect._tcp'];
  leases.acquire(group[2], 'live:session1', { ttlMs: 10000 });
  assert.throws(() => leases.acquireGroup(group, 'pairing:p1', { ttlMs: 10000 }), (err) => err.code === 'device-busy' && err.ownerType === 'live');
  // Serials 0 and 1 must have been rolled back; serial 2 still belongs to live:session1.
  assert.equal(leases.get(group[0]), null);
  assert.equal(leases.get(group[1]), null);
  assert.equal(leases.holds(group[2], 'live:session1'), true);

  leases.release(group[2], 'live:session1');
  const acquired = leases.acquireGroup(group, 'pairing:p1', { ttlMs: 10000 });
  assert.equal(acquired.length, 3);
  for (const s of group) assert.equal(leases.holds(s, 'pairing:p1'), true);
  assert.equal(leases.releaseGroup(group, 'pairing:p1'), 3);
  assert.equal(leases.list().length, 0);
});

test('withDeviceSlot: one changing operation per serial, independent serials run together', async () => {
  const leases = createDeviceLeaseManager();
  const gate = deferred();
  const order = [];
  const first = leases.withDeviceSlot('s1', async () => { order.push('a-start'); await gate.promise; order.push('a-end'); });
  const second = leases.withDeviceSlot('s1', async () => { order.push('b-start'); });
  const other = leases.withDeviceSlot('s2', async () => { order.push('other'); });
  await other; await tick();
  assert.deepEqual(order, ['a-start', 'other']);
  gate.resolve(); await Promise.all([first, second]);
  assert.deepEqual(order, ['a-start', 'other', 'a-end', 'b-start']);
});

test('withDeviceSlot caps the total at 8, queues the 9th and refuses beyond the bounded queue', async () => {
  const leases = createDeviceLeaseManager({ maxQueue: 1 });
  const gate = deferred();
  let running = 0, peak = 0;
  const job = () => async () => { running++; peak = Math.max(peak, running); await gate.promise; running--; };
  const jobs = Array.from({ length: MAX_TOTAL_SLOTS + 1 }, (_, i) => leases.withDeviceSlot(`s${i}`, job()));
  await tick();
  assert.equal(running, MAX_TOTAL_SLOTS);
  assert.equal(leases.stats().queued, 1);
  await assert.rejects(leases.withDeviceSlot('extra', job()), { code: 'android-busy', status: 429 });
  gate.resolve(); await Promise.all(jobs);
  assert.equal(peak, MAX_TOTAL_SLOTS);
  assert.deepEqual(leases.stats(), { active: 0, queued: 0, running: [] });
});

test('five devices take screenshots in parallel; two changing operations on one device do not', async () => {
  const scheduler = createDeviceLeaseManager();
  const serials = ['10.0.0.1:5555', '10.0.0.2:5555', '10.0.0.3:5555', '10.0.0.4:5555', 'emulator-5554'];
  const png = Buffer.alloc(33); Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png); png.write('IHDR', 12); png.writeUInt32BE(10, 16); png.writeUInt32BE(20, 20);
  const gate = deferred();
  let capturing = 0, peak = 0;
  const service = createAndroidService({ scheduler, getAdbPath: () => 'adb', runner: async (_file, args) => {
    if (args[0] === 'devices') return Buffer.from(serials.map((s) => `${s} device`).join('\n'));
    capturing++; peak = Math.max(peak, capturing); await gate.promise; capturing--; return png;
  } });
  const shots = serials.map((s) => service.screenshot(s));
  for (let i = 0; i < 5 && peak < 5; i++) await tick();
  assert.equal(peak, 5);
  gate.resolve(); await Promise.all(shots);

  const install = deferred();
  let changing = 0, changingPeak = 0;
  const change = () => scheduler.withDeviceSlot(serials[0], async () => { changing++; changingPeak = Math.max(changingPeak, changing); await install.promise; changing--; });
  const both = [change(), change()];
  await tick();
  assert.equal(changing, 1);
  install.resolve(); await Promise.all(both);
  assert.equal(changingPeak, 1);
});

test('human handover waits for a released in-flight operation and requires fresh state afterwards', async () => {
  const leases = createDeviceLeaseManager();
  let finish, started;
  const ready = new Promise(resolve => { started = resolve; });
  leases.acquire('phone', 'mcp:agent');
  const operation = leases.withDeviceSlot('phone', async () => { started(); await new Promise(resolve => { finish = resolve; }); });
  await ready;
  leases.release('phone', 'mcp:agent');
  assert.throws(() => leases.acquire('phone', 'live:human'), { code: 'device-busy' });
  finish(); await operation;
  await new Promise(resolve => setImmediate(resolve));
  leases.acquire('phone', 'live:human');
  await assert.rejects(leases.withLease('phone', 'mcp:agent', async () => assert.fail('agent input')), { code: 'state-verification-required' });
  assert.equal(leases.verifyState('phone', 'mcp:agent', leases.stateEpoch('phone')), false);
  leases.release('phone', 'live:human');
  leases.acquire('phone', 'mcp:agent');
  await assert.rejects(leases.withLease('phone', 'mcp:agent', async () => assert.fail('stale scenario')), { code: 'state-verification-required' });
  assert.equal(leases.verifyState('phone', 'mcp:agent', leases.stateEpoch('phone')), true);
  await leases.withLease('phone', 'mcp:agent', async () => {});
});

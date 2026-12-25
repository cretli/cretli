import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDevicesStore } from '../lib/devices/store.js';
import { createDevicesService } from '../lib/devices/service.js';
import { checkEndpoint } from '../lib/devices/endpoint-guard.js';
import { createAndroidFleet } from '../lib/android/fleet.js';
import { parseDeviceAddresses } from '../lib/android/adb-link.js';
import { createDeviceLeaseManager } from '../lib/android/device-lease.js';

const SERIALNO = 'R58M123';
const IP_OUTPUT = [
  '1: lo    inet 127.0.0.1/8 scope host lo',
  '20: rmnet0    inet 10.11.12.13/30 scope global rmnet0',
  '30: wlan0    inet 192.168.1.20/24 brd 192.168.1.255 scope global wlan0',
  '40: tun0    inet 100.101.102.103/32 scope global tun0',
].join('\n');

/** Fake adb: `reachable` are the addresses `adb connect` succeeds on, `serials` what they answer. */
function setup({ listing, reachable = [], serials = {}, tcpPort = '', entry } = {}) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-link-')), 'devices.json');
  const devices = createDevicesService({ store: createDevicesStore({ file }) });
  const created = entry ? devices.create({ platform: 'android', kind: 'adb-wifi', port: 5555, name: 'Phone', testPool: true, ...entry }).device : null;
  if (created) devices.store.setAndroidFacts(created.id, { serialno: SERIALNO, model: 'M' });
  const live = new Set(listing || []);
  const calls = [];
  const runner = async (_f, args) => {
    calls.push(args.join(' '));
    if (args[0] === 'connect') {
      if (!reachable.includes(args[1])) return Buffer.from('failed to connect: Connection refused');
      live.add(args[1]);
      return Buffer.from(`connected to ${args[1]}`);
    }
    if (args[0] === 'disconnect') { live.delete(args[1]); return Buffer.from(''); }
    const command = args.slice(2).join(' ');
    if (command === 'shell getprop ro.serialno') return Buffer.from(serials[args[1]] || SERIALNO);
    if (command === 'shell getprop service.adb.tcp.port') return Buffer.from(tcpPort);
    if (command === 'shell ip -4 -o addr show') return Buffer.from(IP_OUTPUT);
    return Buffer.from(command === 'tcpip 5555' ? 'restarting in TCP mode port: 5555' : '');
  };
  const leases = createDeviceLeaseManager();
  const fleet = createAndroidFleet({
    devices, leases, runner, getAdbPath: () => 'adb', autoLink: true, linkRetryMs: 0,
    adbService: { list: async () => [...live].map((serial) => ({ serial, model: 'M' })) },
  });
  return { devices, fleet, leases, calls, id: created?.id };
}

test('only reachable LAN and VPN interfaces are recorded', () => {
  assert.deepEqual(parseDeviceAddresses(IP_OUTPUT), [{ host: '192.168.1.20', via: 'lan' }, { host: '100.101.102.103', via: 'vpn' }]);
});

test('a connected phone gets tcpip switched on and its addresses stored', async () => {
  const { fleet, devices, calls, id } = setup({ listing: ['192.168.1.20:5555'], entry: { host: '192.168.1.20' } });
  await fleet.list({});
  await fleet.settled();
  assert.ok(calls.includes('-s 192.168.1.20:5555 tcpip 5555'));
  const stored = devices.store.get(id);
  assert.equal(stored.adbTcpPort, 5555);
  assert.deepEqual(stored.adbEndpoints.map((e) => [e.via, e.host]), [['lan', '192.168.1.20'], ['vpn', '100.101.102.103']]);
});

test('a leased phone is never switched', async () => {
  const { fleet, leases, calls } = setup({ listing: ['192.168.1.20:5555'], entry: { host: '192.168.1.20' } });
  leases.acquire('192.168.1.20:5555', 'mcp:chat1');
  await fleet.list({});
  await fleet.settled();
  assert.ok(!calls.some((c) => c.includes('tcpip 5555')));
});

test('reconnect falls back to the stored VPN address of the same phone', async () => {
  const { fleet, devices, id } = setup({ reachable: ['100.101.102.103:5555'], tcpPort: '5555', entry: { host: '192.168.1.20' } });
  devices.store.setAdbLink(id, { port: 5555, endpoints: [{ host: '100.101.102.103', port: 5555, via: 'vpn' }] });
  const [result] = await fleet.reconnect({});
  assert.equal(result.state, 'connected');
  assert.equal(result.via, 'vpn');
  assert.equal(devices.store.get(id).host, '100.101.102.103');
});

test('another phone answering on a stored address is rejected', async () => {
  const { fleet, devices, calls, id } = setup({ reachable: ['100.101.102.103:5555'], serials: { '100.101.102.103:5555': 'OTHER' }, entry: { host: '192.168.1.20' } });
  devices.store.setAdbLink(id, { port: 5555, endpoints: [{ host: '100.101.102.103', port: 5555, via: 'vpn' }] });
  const [result] = await fleet.reconnect({});
  assert.notEqual(result.state, 'connected');
  assert.ok(calls.includes('disconnect 100.101.102.103:5555'));
  assert.equal(devices.store.get(id).host, '192.168.1.20');
});

test('a USB phone can be registered with one click', async () => {
  const { fleet, devices } = setup({ listing: [SERIALNO], reachable: ['192.168.1.20:5555'] });
  await assert.rejects(fleet.adopt(SERIALNO, {}), { code: 'workspace-required' });
  const result = await fleet.adopt(SERIALNO, { workspace: '/work/a' });
  assert.equal(result.device.host, '192.168.1.20');
  assert.equal(devices.store.get(result.device.id).adbEndpoints.length, 2);
});

test('CGNAT is refused unless the phone reported it on its VPN interface', async () => {
  assert.equal((await checkEndpoint({ host: '100.101.102.103', port: 5555 })).ok, false);
  assert.equal((await checkEndpoint({ host: '100.101.102.103', port: 5555, trustedVpnHosts: ['100.101.102.103'] })).ok, true);
  assert.equal((await checkEndpoint({ host: '100.100.100.200', port: 80, trustedVpnHosts: ['100.100.100.200'] })).ok, false);
});

test('automatic switching can be turned off per phone and the owner can still enable it', async () => {
  const { fleet, devices, calls, id } = setup({ listing: ['192.168.1.20:5555'], entry: { host: '192.168.1.20' } });
  devices.update(id, { autoTcpip: false });
  await fleet.list({});
  await fleet.settled();
  assert.ok(!calls.some((c) => c.includes('tcpip 5555')));
  assert.equal(devices.store.get(id).adbTcpPort, null);
  await fleet.setTcpip(id, true);
  assert.equal(devices.store.get(id).adbTcpPort, 5555);
});

test('disabling TCPIP switches the phone to USB mode and keeps it off', async () => {
  const { fleet, devices, calls, id } = setup({ listing: ['192.168.1.20:5555'], tcpPort: '5555', entry: { host: '192.168.1.20' } });
  await fleet.setTcpip(id, false);
  assert.ok(calls.includes('-s 192.168.1.20:5555 usb'));
  assert.equal(devices.store.get(id).autoTcpip, false);
});

test('the owner adds and forgets addresses; public ones are refused', async () => {
  const { fleet, devices, id } = setup({ entry: { host: '192.168.1.20' } });
  await fleet.addEndpoint(id, { host: '100.64.1.2' });
  assert.deepEqual(devices.store.get(id).adbEndpoints.map((e) => [e.host, e.port, e.via]), [['100.64.1.2', 5555, 'vpn']]);
  await assert.rejects(fleet.addEndpoint(id, { host: '8.8.8.8' }), { code: 'endpoint-not-private' });
  fleet.removeEndpoint(id, '100.64.1.2');
  assert.deepEqual(devices.store.get(id).adbEndpoints, []);
});

test('Connect uses wireless debugging and re-enables a port the phone only claims to have', async () => {
  const alias = `adb-${SERIALNO}-x1._adb-tls-connect._tcp`;
  const reachable = [];
  const { fleet, devices, calls, id } = setup({ listing: [alias], reachable, tcpPort: '5555', entry: { host: '192.168.1.20' } });
  // The phone answers on TCP only after `adb tcpip` has been run again.
  const push = calls.push.bind(calls);
  calls.push = (call) => { if (call.endsWith('tcpip 5555')) reachable.push('192.168.1.20:5555'); return push(call); };
  const [result] = await fleet.reconnect({});
  assert.equal(result.state, 'connected');
  assert.ok(calls.includes(`-s ${alias} tcpip 5555`));
  assert.equal(devices.store.get(id).adbTcpPort, 5555);
});

test('a manual connection over an unknown VPN address is recognised by hardware serial and saved', async () => {
  const { fleet, devices, id } = setup({ listing: ['100.101.102.103:5555'], reachable: ['100.101.102.103:5555'], tcpPort: '5555', entry: { host: '192.168.1.20' } });
  await fleet.list({});
  await fleet.settled();
  const stored = devices.store.get(id);
  assert.equal(stored.host, '100.101.102.103');
  assert.ok(stored.adbEndpoints.some((e) => e.host === '100.101.102.103' && e.via === 'vpn' && e.lastConnectedAt));
});

test('two entries of one phone merge into the older one with both addresses', async () => {
  const { fleet, devices, id } = setup({ listing: ['100.101.102.103:5555'], entry: { host: '192.168.1.20', personal: false } });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const newer = devices.create({ platform: 'android', kind: 'adb-wifi', name: 'Phone', host: '100.101.102.103', port: 5555, testPool: true, usedByMe: true }).device;
  devices.store.setAndroidFacts(newer.id, { serialno: SERIALNO });
  const stranger = devices.create({ platform: 'android', kind: 'adb-wifi', name: 'Other', host: '192.168.1.30', port: 5555 }).device;
  await assert.rejects(fleet.merge(id, stranger.id), { code: 'device-mismatch' });
  const result = await fleet.merge(newer.id, id);
  assert.equal(result.removedId, newer.id);
  const stored = devices.store.get(id);
  assert.deepEqual([stored.host, stored.personal, stored.usedByMe], ['100.101.102.103', false, true]);
  assert.deepEqual(stored.adbEndpoints.map((e) => e.host).sort(), ['100.101.102.103', '192.168.1.20']);
  assert.equal(devices.store.get(newer.id), null);
});

test('registering a known phone at a new address reuses its entry', async () => {
  const { fleet, devices, id } = setup({ listing: ['100.101.102.103:5555'], reachable: ['100.101.102.103:5555'], tcpPort: '5555', entry: { host: '192.168.1.20' } });
  const result = await fleet.adopt('100.101.102.103:5555', {});
  assert.equal(result.device.id, id);
  assert.equal(devices.store.list().length, 1);
});

test('"every project" also applies to a known phone at a new address', async () => {
  const { fleet, devices, id } = setup({ listing: ['100.101.102.103:5555'], reachable: ['100.101.102.103:5555'], tcpPort: '5555', entry: { host: '192.168.1.20', workspace: '/work/a' } });
  const result = await fleet.adopt('100.101.102.103:5555', { workspace: '/work/a', all: true });
  assert.deepEqual([result.device.id, result.adopted, devices.store.get(id).workspace], [id, 'shared', '']);
});

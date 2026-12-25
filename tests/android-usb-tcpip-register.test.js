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
import { createAndroidFleet } from '../lib/android/fleet.js';
import { registerAndroidRoutes } from '../lib/android/routes.js';

function makeFleetFixture(t, { connectReply = 'connected to 192.168.1.42:5555', serialno = 'MI_PAD4_001', model = 'MI PAD 4' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-usb-tcpip-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createDevicesStore({ filePath: path.join(dir, 'devices.json') });
  const devices = createDevicesService({ store });
  const adbCalls = [];
  const connectedSerials = new Set();
  const runner = async (_adbPath, args) => {
    adbCalls.push(args);
    if (args[0] === 'connect') {
      const reply = typeof connectReply === 'function' ? connectReply(args[1]) : connectReply;
      if (/connected to/i.test(reply)) connectedSerials.add(args[1]);
      return Buffer.from(reply, 'utf8');
    }
    if (args[0] === '-s' && args[2] === 'shell' && args[3] === 'getprop') {
      if (args[4] === 'ro.serialno') return Buffer.from(`${serialno}\n`, 'utf8');
      if (args[4] === 'ro.product.model') return Buffer.from(`${model}\n`, 'utf8');
      if (args[4] === 'ro.build.version.release') return Buffer.from('9\n', 'utf8');
      if (args[4] === 'ro.build.version.sdk') return Buffer.from('28\n', 'utf8');
      if (args[4] === 'ro.product.cpu.abilist') return Buffer.from('arm64-v8a,armeabi-v7a\n', 'utf8');
      return Buffer.from('\n', 'utf8');
    }
    if (args[0] === '-s' && args[2] === 'shell' && args[3] === 'wm') {
      return Buffer.from(args[4] === 'size' ? 'Physical size: 1200x1920\n' : 'Physical density: 320\n', 'utf8');
    }
    if (args[0] === '-s' && args[2] === 'shell' && args[3] === 'dumpsys') {
      return Buffer.from('level: 85\nstatus: 2\nUSB powered: true\n', 'utf8');
    }
    return Buffer.from('', 'utf8');
  };
  const fleet = createAndroidFleet({
    devices,
    adbService: { list: async () => [...connectedSerials].map((serial) => ({ serial, model })) },
    runner,
    getAdbPath: () => 'adb',
    lookup: async (host) => host,
    linkRetryMs: 1,
  });
  return { fleet, store, adbCalls };
}

test('fleet.registerTcpip registers a new device, connects it, and updates on DHCP IP change without duplicating', async (t) => {
  const { fleet, store, adbCalls } = makeFleetFixture(t, {
    connectReply: (target) => `connected to ${target}\n`,
    serialno: 'XIAOMI_PAD4_ABC',
    model: 'MI PAD 4',
  });

  const first = await fleet.registerTcpip(
    { host: '192.168.1.42', port: 5555, name: 'MI PAD 4', serialno: 'XIAOMI_PAD4_ABC' },
    { workspace: '/work/a' },
  );
  assert.equal(first.registered, 'created');
  assert.equal(first.state, 'connected');
  assert.equal(first.endpoint, '192.168.1.42:5555');
  assert.equal(first.device.host, '192.168.1.42');
  assert.equal(first.device.port, 5555);
  assert.equal(first.device.testPool, true);
  assert.equal(first.device.adbTcpPort, 5555);
  assert.equal(first.device.androidFacts?.serialno, 'XIAOMI_PAD4_ABC');
  assert.ok(adbCalls.some((args) => args[0] === 'connect' && args[1] === '192.168.1.42:5555'));

  // android_connect uses fleet.connect(id) on registered pool devices.
  const reconnected = await fleet.connect(first.device.id, { workspace: '/work/a' });
  assert.equal(reconnected.state, 'connected');
  assert.equal(reconnected.serial, '192.168.1.42:5555');

  // Re-registering the same hardware serial at a new DHCP IP updates in place.
  const second = await fleet.registerTcpip(
    { host: '192.168.1.99', port: 5555, name: 'MI PAD 4', serialno: 'XIAOMI_PAD4_ABC' },
    { workspace: '/work/a' },
  );
  assert.equal(second.registered, 'updated');
  assert.equal(second.device.id, first.device.id);
  assert.equal(second.device.host, '192.168.1.99');
  assert.equal(store.list().length, 1);
});

test('fleet.registerTcpip still registers device when initial adb connect fails and rejects unsafe hosts', async (t) => {
  const { fleet } = makeFleetFixture(t, { connectReply: 'unable to connect to 192.168.1.50:5555: Connection refused' });

  const offline = await fleet.registerTcpip(
    { host: '192.168.1.50', port: 5555, name: 'Tablet', serialno: 'SER123' },
    { workspace: '/work/a' },
  );
  assert.equal(offline.registered, 'created');
  assert.equal(offline.state, 'tcpip-lost');
  assert.equal(offline.device.host, '192.168.1.50');
  assert.equal(offline.device.androidFacts?.serialno, 'SER123');

  for (const bad of ['8.8.8.8', '127.0.0.1', '169.254.1.10', 'not-an-ip', '']) {
    await assert.rejects(() => fleet.registerTcpip({ host: bad, port: 5555 }, { workspace: '/work/a' }));
  }
  await assert.rejects(() => fleet.registerTcpip({ host: '192.168.1.50', port: 99999 }, { workspace: '/work/a' }));
});

test('POST /api/devices/android/fleet/register-tcpip enforces owner session, CSRF and workspace scope', async (t) => {
  assert.equal(auth.setPassword('usb-tcpip-route-test').ok, true);
  const token = auth.createSession();
  const csrf = auth.getCsrfTokenForSessionToken(token);
  const { fleet } = makeFleetFixture(t, { connectReply: (target) => `connected to ${target}\n` });
  const app = express();
  app.use(express.json());
  registerAndroidRoutes(app, { readSettings: () => ({}), fleet });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const url = `http://127.0.0.1:${server.address().port}/api/devices/android/fleet/register-tcpip?workspaceFolder=/work/a`;
  const noCsrf = await fetch(url, {
    method: 'POST',
    headers: { cookie: `cr_session=${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ host: '192.168.1.42', port: 5555 }),
  });
  assert.equal(noCsrf.status, 403);

  const ok = await fetch(url, {
    method: 'POST',
    headers: { cookie: `cr_session=${token}`, [auth.AUTH_CSRF_HEADER]: csrf, 'content-type': 'application/json' },
    body: JSON.stringify({ host: '192.168.1.42', port: 5555, name: 'MI PAD 4', serialno: 'MI_PAD4_001' }),
  });
  assert.equal(ok.status, 200);
  const data = await ok.json();
  assert.equal(data.ok, true);
  assert.equal(data.registered, 'created');
  assert.equal(data.state, 'connected');
  assert.equal(data.endpoint, '192.168.1.42:5555');

  // The owner picks the projects: a list, or all of them; nothing else is accepted.
  let shown = ['/work/a'];
  const patch = async (projects, workspace = '/work/a', expectedProjects = shown) => {
    const response = await fetch(`${new URL(url).origin}/api/devices/android/fleet/${data.device.id}?workspaceFolder=${workspace}`, {
      method: 'PATCH',
      headers: { cookie: `cr_session=${token}`, [auth.AUTH_CSRF_HEADER]: csrf, 'content-type': 'application/json' },
      body: JSON.stringify({ projects, expectedProjects }),
    });
    const body = await response.json();
    if (response.ok) shown = body.device.projects;
    return [response.status, body.error || body.device.projects];
  };
  assert.deepEqual(await patch(['/work/a', '/work/b']), [200, ['/work/a', '/work/b']]);
  assert.deepEqual(await patch(['/work/b'], '/work/c'), [404, 'device-not-found']);
  assert.deepEqual(await patch([], '/work/b'), [400, 'invalid-projects']);
  // A view opened before /work/b was removed cannot bring it back.
  assert.deepEqual(await patch(['/work/a'], '/work/a'), [200, ['/work/a']]);
  assert.deepEqual(await patch(['/work/a', '/work/b', '/work/c'], '/work/a', ['/work/a', '/work/b']), [409, 'projects-changed']);
  assert.deepEqual(await patch(['/work/a', '/work/c'], '/work/a', null), [409, 'projects-changed']);
  assert.deepEqual(await patch('all', '/work/a'), [200, []]);
});

test('fleet.registerTcpip shares another project entry only when the phone itself proves its serial', async (t) => {
  let reachable = false;
  const { fleet, store } = makeFleetFixture(t, {
    connectReply: (target) => (reachable ? `connected to ${target}\n` : `failed to connect to ${target}\n`),
    serialno: 'SHARED_SERIAL_F5',
  });
  reachable = true;
  const a = await fleet.registerTcpip({ host: '172.16.7.77', port: 5555, name: 'Pad A' }, { workspace: '/work/a' });
  assert.equal(a.registered, 'created');

  // Only named by the caller: the foreign entry is neither touched nor widened.
  reachable = false;
  const claimed = await fleet.registerTcpip({ host: '172.16.7.78', port: 5555, serialno: 'SHARED_SERIAL_F5' }, { workspace: '/work/c' });
  assert.equal(claimed.registered, 'created');
  assert.deepEqual(store.get(a.device.id).sharedWith, []);

  // Read from the connected phone: one entry, available in both projects, helper can be marked.
  reachable = true;
  const b = await fleet.registerTcpip({ host: '172.16.7.77', port: 5555, name: 'Pad B' }, { workspace: '/work/b' });
  assert.equal(b.registered, 'updated');
  assert.equal(b.device.id, a.device.id);
  assert.deepEqual(b.device.projects, ['/work/a', '/work/b']);
  assert.deepEqual([store.get(claimed.device.id).workspace, store.get(claimed.device.id).sharedWith], ['/work/c', []], 'an entry with a merely claimed serial is not shared');
  // The unproven claim of a third project still blocks the helper until it is gone.
  assert.throws(() => fleet.setHelper(b.device.id, { enabled: true, serial: 'SHARED_SERIAL_F5' }, { workspace: '/work/b' }), { code: 'helper-conflict' });
  store.remove(claimed.device.id);
  assert.equal(store.list().filter((d) => d.host === '172.16.7.77').length, 1);
  assert.equal(fleet.setHelper(b.device.id, { enabled: true, serial: 'SHARED_SERIAL_F5' }, { workspace: '/work/b' }).device.adbHelper.serial, 'SHARED_SERIAL_F5');
});

test('fleet.registerTcpip refuses before any write: no project, a full project list, a helper conflict at the address', async (t) => {
  const { fleet, store } = makeFleetFixture(t, { connectReply: (target) => `connected to ${target}\n`, serialno: 'PROVEN_S7' });
  const mine = () => store.list().filter((d) => d.host.startsWith('172.16.8.'));
  await assert.rejects(fleet.registerTcpip({ host: '172.16.8.1', port: 5555 }, {}), { code: 'workspace-required' });
  assert.equal(mine().length, 0);

  const { device } = await fleet.registerTcpip({ host: '172.16.8.1', port: 5555 }, { workspace: '/work/a' });
  store.update(device.id, { sharedWith: Array.from({ length: 49 }, (_, n) => `/p${n}`) });
  await assert.rejects(fleet.registerTcpip({ host: '172.16.8.1', port: 5555 }, { workspace: '/work/b' }), { code: 'project-limit' });
  assert.equal(mine().length, 1, 'no duplicate instead of the refused share');

  // Another phone of /work/b is registered at the address the helper phone uses now.
  store.update(device.id, { sharedWith: [] });
  store.setAdbHelper(device.id, { serial: 'PROVEN_S7', mode: null });
  store.create({ platform: 'android', kind: 'adb-wifi', name: 'Other', host: '172.16.8.2', port: 5555, serial: '172.16.8.2:5555', workspace: '/work/b' });
  await assert.rejects(fleet.registerTcpip({ host: '172.16.8.2', port: 5555 }, { workspace: '/work/b' }), { code: 'helper-conflict' });
  assert.deepEqual(store.get(device.id).sharedWith, [], 'the refusal leaves no access behind');

  // A third project only claims the serial, at another address: the helper would refuse as well.
  store.remove(store.list().find((d) => d.host === '172.16.8.2').id);
  const claim = store.create({ platform: 'android', kind: 'adb-wifi', name: 'Claim', host: '172.16.8.9', port: 5555, serial: '172.16.8.9:5555', workspace: '/work/c' });
  assert.equal(store.setAndroidFacts(claim.device.id, { serialno: 'PROVEN_S7', refreshedAt: null }), true);
  await assert.rejects(fleet.registerTcpip({ host: '172.16.8.2', port: 5555 }, { workspace: '/work/b' }), { code: 'helper-conflict' });
  assert.deepEqual(store.get(device.id).sharedWith, [], 'nor does a hidden claim');
});

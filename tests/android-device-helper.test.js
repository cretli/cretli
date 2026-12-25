import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import * as auth from '../lib/auth.js';
import { createDevicesStore } from '../lib/devices/store.js';
import { createDevicesService } from '../lib/devices/service.js';
import { createAndroidFleet } from '../lib/android/fleet.js';
import { registerAndroidRoutes } from '../lib/android/routes.js';
import { createDeviceLeaseManager } from '../lib/android/device-lease.js';
import { createHelperKey } from '../lib/android/helper-key.js';
import { createDeviceHelperClient, signedPayload } from '../lib/android/helper-client.js';
import { findTlsEndpoints } from '../lib/android/helper-connect.js';
import { readHelperApk } from '../lib/android/helper-apk.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERIAL = 'R58M123ABC';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-helper-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A fake helper on loopback that checks the request the way the device does. */
async function fakeDevice(t, { publicKey, serial = SERIAL, reply = 'DH1 OK tcpip 5555 60', greeting, silent = false } = {}) {
  const device = { requests: [], connections: 0, open: false, reply };
  const sockets = new Set();
  const server = net.createServer((socket) => {
    device.connections++;
    device.onChallenge?.();
    sockets.add(socket);
    socket.on('error', () => {});
    const nonce = crypto.randomBytes(32).toString('base64url');
    socket.write(greeting ?? `DH1 CHALLENGE ${nonce} 30\n`);
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk;
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      const [version, verb, sent, address, signature] = buffer.slice(0, end).split(' ');
      device.requests.push({ sent, address, source: socket.remoteAddress });
      device.onRequest?.();
      if (silent) return;
      const key = crypto.createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
      const valid = version === 'DH1' && verb === 'OPEN' && sent === nonce && address === socket.remoteAddress
        && crypto.verify('sha256', signedPayload(nonce, serial, address), key, Buffer.from(signature, 'base64'));
      const answer = valid ? device.reply : 'DH1 ERR bad_signature';
      if (answer.startsWith('DH1 OK')) device.open = true;
      socket.end(`${answer}\n`);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  device.port = server.address().port;
  return device;
}

async function setup(t, { reply, silent, serial, entry = {}, helper = true, mdns = '', tlsSerial = SERIAL } = {}) {
  /** Mutable behaviour of the fake adb. */
  const phone = { serialno: tlsSerial, connectReply: null, onMdns: null, onConnect: null };
  const dir = tempDir(t);
  const key = createHelperKey({ file: path.join(dir, 'key.json') });
  const device = await fakeDevice(t, { publicKey: key.publicKey(), reply, silent, serial });
  const store = createDevicesStore({ file: path.join(dir, 'devices.json') });
  const devices = createDevicesService({ store });
  const created = devices.create({ platform: 'android', kind: 'adb-wifi', name: 'Tablet', host: '127.0.0.1', port: 5555, testPool: true, personal: false, workspace: '/work/a', ...entry }).device;
  store.setAndroidFacts(created.id, { serialno: SERIAL, model: 'M' });
  const calls = [];
  const live = new Set();
  let clock = 1_000_000;
  const runner = async (_adb, args) => {
    calls.push(args.join(' '));
    if (args[0] === 'connect') {
      await phone.onConnect?.(args[1]);
      if (phone.connectReply) return Buffer.from(phone.connectReply);
      if (!device.open && helper) return Buffer.from('failed to connect: Connection timed out');
      live.add(args[1]);
      return Buffer.from(`connected to ${args[1]}`);
    }
    if (args[0] === 'mdns') { phone.onMdns?.(); return Buffer.from(mdns); }
    if (args[0] === 'disconnect') { live.delete(args[1]); return Buffer.from(''); }
    if (args.slice(2).join(' ') === 'shell getprop ro.serialno') return Buffer.from(phone.serialno);
    return Buffer.from('');
  };
  const leases = createDeviceLeaseManager();
  const options = {
    devices, leases, runner, getAdbPath: () => 'adb', lookup: async (h) => h, linkRetryMs: 0, mdnsRetryMs: 0, now: () => clock,
    adbService: { list: async () => [...live].map((s) => ({ serial: s, model: 'M' })) },
    helperClient: createDeviceHelperClient({ key, port: device.port, connectTimeoutMs: 1000, replyTimeoutMs: 300 }),
  };
  const fleet = createAndroidFleet(options);
  if (helper) fleet.setHelper(created.id, { enabled: true, serial: SERIAL }, { workspace: '/work/a' });
  const connect = () => fleet.connect(created.id, { workspace: '/work/a' });
  return { fleet, options, devices, store, device, calls, leases, key, live, phone, id: created.id, connect, advance: (ms) => { clock += ms; } };
}

test('the key is generated once, is owner-only, P-256, and survives a restart', (t) => {
  const file = path.join(tempDir(t), 'key.json');
  const key = createHelperKey({ file });
  const publicKey = key.publicKey();
  assert.equal(createHelperKey({ file }).publicKey(), publicKey);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const parsed = crypto.createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
  assert.equal(parsed.asymmetricKeyDetails.namedCurve, 'prime256v1');
  assert.deepEqual(Object.keys(key).sort(), ['publicKey', 'sign']);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['key.json']);
});

test('a damaged key file is reported without its content and never replaced', (t) => {
  const file = path.join(tempDir(t), 'key.json');
  fs.writeFileSync(file, '{"privateKey":"SECRET-MATERIAL"}');
  assert.throws(() => createHelperKey({ file }).publicKey(), (err) => err.code === 'helper-key-unreadable' && !String(err.message).includes('SECRET'));
  assert.equal(fs.readFileSync(file, 'utf8'), '{"privateKey":"SECRET-MATERIAL"}');
});

test('the signature is accepted by the Java verifier of the device app', (t) => {
  try { execFileSync('javac', ['-version'], { stdio: 'ignore' }); } catch { return t.skip('javac not installed'); }
  const dir = tempDir(t);
  const key = createHelperKey({ file: path.join(dir, 'key.json') });
  const nonce = crypto.randomBytes(32).toString('base64url');
  fs.mkdirSync(path.join(dir, 'com/cretli/devicehelper'), { recursive: true });
  const harness = path.join(dir, 'com/cretli/devicehelper/Harness.java');
  fs.writeFileSync(harness, `package com.cretli.devicehelper;
public class Harness {
  public static void main(String[] a) throws Exception {
    System.out.println(Protocol.verify(Protocol.parsePublicKey(a[0]), Protocol.signedPayload(a[1], a[2], a[3]), a[4]));
  }
}
`);
  execFileSync('javac', ['-d', dir, path.join(ROOT, 'mobile/android/device-helper/src/main/java/com/cretli/devicehelper/Protocol.java'), harness]);
  const run = (address) => execFileSync('java', ['-cp', dir, 'com.cretli.devicehelper.Harness', key.publicKey(), nonce, SERIAL, address,
    key.sign(signedPayload(nonce, SERIAL, '192.168.1.10'))]).toString().trim();
  assert.equal(run('192.168.1.10'), 'true');
  assert.equal(run('192.168.1.11'), 'false');
});

test('a correct request is sent before adb connect and opens the device', async (t) => {
  const { connect, device, calls, store, id } = await setup(t);
  const result = await connect();
  assert.equal(result.state, 'connected');
  assert.equal(result.serial, '127.0.0.1:5555');
  assert.equal(device.requests.length, 1);
  assert.equal(device.requests[0].address, device.requests[0].source);
  assert.deepEqual(calls.filter((c) => c.startsWith('connect')), ['connect 127.0.0.1:5555']);
  assert.equal(store.get(id).adbHelper.mode, 'tcpip');
});

test('device errors and a signature for another serial are reported, the port stays closed', async (t) => {
  for (const [options, state] of [
    [{ reply: 'DH1 ERR busy' }, 'helper-busy'],
    [{ reply: 'DH1 ERR firewall' }, 'helper-firewall'],
    [{ reply: 'DH1 ERR something_new' }, 'helper-error'],
    [{ reply: 'garbage' }, 'helper-bad-reply'],
    [{ reply: `DH1 ERR ${'x'.repeat(600)}` }, 'helper-bad-reply'],
    [{ serial: 'ANOTHERSERIAL' }, 'helper-bad-signature'],
    [{ silent: true }, 'helper-timeout'],
  ]) {
    const { connect, device } = await setup(t, options);
    assert.equal((await connect()).state, state);
    assert.equal(device.open, false);
  }
});

test('a missing greeting, a bad greeting and a closed port never reject', async (t) => {
  const dir = tempDir(t);
  const key = createHelperKey({ file: path.join(dir, 'key.json') });
  const bad = await fakeDevice(t, { publicKey: key.publicKey(), greeting: 'HELLO\n' });
  const mute = await fakeDevice(t, { publicKey: key.publicKey(), greeting: '' });
  const ask = (port) => createDeviceHelperClient({ key, port, connectTimeoutMs: 200 }).open({ host: '127.0.0.1', serial: SERIAL });
  assert.deepEqual(await ask(bad.port), { ok: false, code: 'helper-bad-reply' });
  assert.deepEqual(await ask(mute.port), { ok: false, code: 'helper-timeout' });
  assert.deepEqual(await ask(1), { ok: false, code: 'helper-unreachable' });
});

test('a foreign lease on the device or on its USB alias: nothing is sent', async (t) => {
  for (const serial of ['127.0.0.1:5555', SERIAL]) {
    const { connect, device, calls, leases, fleet, options } = await setup(t);
    leases.acquireGroup([serial], 'mcp:someone-else', { ttlMs: 60_000 });
    assert.equal((await connect()).state, 'device-busy');
    const watching = createAndroidFleet({ ...options, autoLink: true });
    await watching.list({ workspace: '/work/a' });
    await watching.settled();
    assert.equal(device.connections, 0);
    assert.ok(!calls.some((c) => c.startsWith('connect')));
  }
});

test('a device without the helper is connected exactly as before', async (t) => {
  const { connect, device, calls, store, id } = await setup(t, { helper: false });
  const result = await connect();
  assert.equal(result.state, 'connected');
  assert.equal(device.connections, 0);
  assert.deepEqual(calls, ['connect 127.0.0.1:5555']);
  assert.equal('adbHelper' in store.get(id), false);
});

test('another workspace cannot use or mark the device', async (t) => {
  const { fleet, device, id } = await setup(t);
  await assert.rejects(() => fleet.connect(id, { workspace: '/work/b' }), { code: 'device-not-found' });
  assert.throws(() => fleet.setHelper(id, { enabled: false }, { workspace: '/work/b' }), { code: 'device-not-found' });
  assert.equal(device.connections, 0);
});

test('the helper mark needs a matching serial, survives a reload and can be removed', async (t) => {
  const { fleet, store, id } = await setup(t);
  const mark = (input) => fleet.setHelper(id, input, { workspace: '/work/a' });
  assert.throws(() => mark({ enabled: true, serial: 'OTHERSERIAL' }), { code: 'device-mismatch' });
  assert.throws(() => mark({ enabled: true, serial: 'a b' }), { code: 'invalid-serial' });
  assert.throws(() => mark({ serial: SERIAL }), { code: 'invalid-input' });
  assert.deepEqual(createDevicesStore({ file: store.file }).get(id).adbHelper, { serial: SERIAL, mode: null });
  assert.equal('adbHelper' in mark({ enabled: false }).device, false);
});

test('offline pool devices are recovered in the background with growing pauses', async (t) => {
  const { options, device, advance } = await setup(t, { reply: 'DH1 ERR firewall' });
  const fleet = createAndroidFleet({ ...options, autoLink: true });
  const poll = async () => { await fleet.list({ workspace: '/work/a' }); await fleet.settled(); };
  await poll();
  await poll();
  assert.equal(device.connections, 1);
  advance(61_000);
  await poll();
  assert.equal(device.connections, 2);
  advance(61_000);
  await poll();
  assert.equal(device.connections, 2, 'the second pause is longer');
  device.reply = 'DH1 OK tcpip 5555 60';
  advance(61_000);
  await poll();
  assert.equal(device.connections, 3);
  const rows = await fleet.list({ workspace: '/work/a' });
  assert.equal(rows[0].connected, true);
});

test('background recovery leaves alone devices outside the pool or with TCP switched off', async (t) => {
  for (const entry of [{ testPool: false }, { autoTcpip: false }]) {
    const { options, device } = await setup(t, { entry });
    const fleet = createAndroidFleet({ ...options, autoLink: true });
    await fleet.list({ workspace: '/work/a' });
    await fleet.settled();
    assert.equal(device.connections, 0);
  }
});

test('wireless debugging: the TLS endpoint from mDNS is verified and kept', async (t) => {
  const mdns = `adb-${SERIAL}-AbC123\t_adb-tls-connect._tcp\t127.0.0.1:41234\n`;
  const { connect, store, id, calls } = await setup(t, { reply: 'DH1 OK wireless', mdns });
  const result = await connect();
  assert.deepEqual([result.state, result.serial], ['connected', '127.0.0.1:41234']);
  assert.equal(store.get(id).port, 41234);
  assert.equal(store.get(id).adbHelper.mode, 'wireless');
  assert.ok(!calls.some((c) => c.includes('tcpip')));
  assert.deepEqual(findTlsEndpoints(mdns, SERIAL, '192.168.1.9'), [], 'another host is not accepted');

  const wrong = await setup(t, { reply: 'DH1 OK wireless', mdns, tlsSerial: 'SOMEONEELSE' });
  assert.equal((await wrong.connect()).state, 'device-mismatch');
  assert.ok(wrong.calls.includes('disconnect 127.0.0.1:41234'));
  assert.equal(wrong.calls.filter((c) => c === 'mdns services').length, 6);
});

const MOTOROLA_MDNS = [
  'adb-TESTPHONE9-AbCdEf\t_adb-tls-connect._tcp\t192.168.1.60:41665',
  'adb-TESTPHONE9-AbCdEf (2)\t_adb-tls-connect._tcp\t192.168.1.60:41737',
].join('\n');
const localMdns = MOTOROLA_MDNS.replaceAll('TESTPHONE9', SERIAL).replaceAll('192.168.1.60', '127.0.0.1');

test('mDNS keeps both Motorola ports for the requested host and serial', () => {
  assert.deepEqual(findTlsEndpoints(MOTOROLA_MDNS, 'TESTPHONE9', '192.168.1.60'),
    ['192.168.1.60:41665', '192.168.1.60:41737']);
  assert.deepEqual(findTlsEndpoints(MOTOROLA_MDNS, SERIAL, '192.168.1.60'), []);
});

test('wireless debugging leases both ports and skips a refused or mismatched first port', async (t) => {
  for (const refused of [true, false]) {
    const run = await setup(t, { reply: 'DH1 OK wireless', mdns: localMdns });
    const held = [];
    run.phone.onConnect = (target) => {
      held.push(run.leases.list().map((l) => l.serial));
      const stale = target.endsWith(':41665');
      run.phone.connectReply = stale && refused ? 'failed to connect: Connection refused' : null;
      run.phone.serialno = stale ? 'SOMEONEELSE' : SERIAL;
    };
    assert.equal((await run.connect()).serial, '127.0.0.1:41737');
    assert.equal(run.store.get(run.id).port, 41737);
    assert.deepEqual(adbChanges(run.calls), [
      'connect 127.0.0.1:41665', ...(refused ? [] : ['disconnect 127.0.0.1:41665']), 'connect 127.0.0.1:41737',
    ]);
    for (const batch of held) {
      assert.ok(batch.includes('127.0.0.1:41665') && batch.includes('127.0.0.1:41737'));
    }
    assert.equal(run.calls.filter((c) => c === 'mdns services').length, 1);
    assert.deepEqual(run.leases.list(), []);
  }
});

test('wireless debugging repeats mDNS after stale results before applying backoff', async (t) => {
  const run = await setup(t, { reply: 'DH1 OK wireless', mdns: localMdns });
  let polls = 0;
  run.phone.onMdns = () => {
    run.phone.connectReply = ++polls === 1 ? 'failed to connect: Connection refused' : null;
  };
  assert.equal((await run.connect()).state, 'connected');
  assert.equal(polls, 2);
  assert.equal(run.device.connections, 1);
});

test('the APK is returned with its checksum, or reported missing', (t) => {
  const file = path.join(tempDir(t), 'helper.apk');
  assert.throws(() => readHelperApk(file), { code: 'helper-apk-missing', status: 404 });
  fs.writeFileSync(file, 'apk-bytes');
  const apk = readHelperApk(file);
  assert.equal(apk.sha256, crypto.createHash('sha256').update('apk-bytes').digest('hex'));
});

test('helper routes require the owner session, CSRF for changes and the workspace', async (t) => {
  assert.equal(auth.setPassword('device-helper-route-test').ok, true);
  const token = auth.createSession();
  const cookie = `cr_session=${token}`;
  const { fleet, key, id, store, device } = await setup(t, { helper: false, entry: { personal: true } });
  device.open = true;
  const app = express();
  app.use(express.json());
  registerAndroidRoutes(app, { readSettings: () => ({}), fleet, helperKey: key, helperApk: () => ({ data: Buffer.from('apk'), size: 3, sha256: 'abc' }) });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/devices/android`;

  for (const route of ['helper/public-key', 'helper/apk-info', 'helper/apk']) {
    assert.ok([401, 403].includes((await fetch(`${base}/${route}?workspaceFolder=/work/a`)).status), route);
  }
  const publicKey = await (await fetch(`${base}/helper/public-key?workspaceFolder=/work/a`, { headers: { cookie } })).json();
  assert.equal(publicKey.publicKey, key.publicKey());
  assert.doesNotMatch(JSON.stringify(publicKey), /PRIVATE/);
  const apk = await fetch(`${base}/helper/apk?workspaceFolder=/work/a`, { headers: { cookie } });
  assert.equal(apk.headers.get('x-checksum-sha256'), 'abc');
  assert.equal(await apk.text(), 'apk');

  const mark = (workspace, headers) => fetch(`${base}/fleet/${id}/helper?workspaceFolder=${workspace}`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json', ...headers }, body: JSON.stringify({ enabled: true, serial: SERIAL }),
  });
  const csrf = { [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(token) };
  assert.equal((await mark('/work/a', {})).status, 403);
  assert.equal((await mark('/work/b', csrf)).status, 404);
  assert.equal(store.get(id).adbHelper, undefined);
  assert.equal((await mark('/work/a', csrf)).status, 200);
  assert.equal(store.get(id).adbHelper.serial, SERIAL);

  // The panel's connect is an owner action: it works for a personal device without a release.
  assert.equal(store.get(id).personal, true);
  const connected = await fetch(`${base}/fleet/${id}/connect?workspaceFolder=/work/a`, { method: 'POST', headers: { cookie, 'content-type': 'application/json', ...csrf }, body: '{}' });
  assert.equal((await connected.json()).results[0].state, 'connected');
});

const TLS_MDNS = `adb-${SERIAL}-AbC123\t_adb-tls-connect._tcp\t127.0.0.1:41234\n`;
const adbChanges = (calls) => calls.filter((c) => /^(connect|disconnect) /.test(c));
const lease = (leases, serial) => leases.acquireGroup([serial], 'mcp:someone-else', { ttlMs: 60_000 });

test('a lease on any transport of the phone blocks, also on an already connected address', async (t) => {
  const active = await setup(t);
  active.live.add('127.0.0.1:5555');
  lease(active.leases, '127.0.0.1:5555');
  assert.equal((await active.connect()).state, 'device-busy');
  assert.deepEqual([active.calls, active.device.connections], [[], 0]);

  for (const serial of ['127.0.0.1:5555', '127.0.0.1:41999', `adb-${SERIAL}-AbC123._adb-tls-connect._tcp`]) {
    const tls = await setup(t, { entry: { port: 41234 } });
    lease(tls.leases, serial);
    assert.equal((await tls.connect()).state, 'device-busy', serial);
    assert.deepEqual([adbChanges(tls.calls), tls.device.connections], [[], 0], serial);
  }
});

test('the whole operation holds a lease and gives it back', async (t) => {
  const run = await setup(t);
  let held = [];
  run.device.onRequest = () => { held = run.leases.list().map((l) => l.serial); };
  assert.equal((await run.connect()).state, 'connected');
  assert.ok(held.includes('127.0.0.1:5555') && held.includes(SERIAL), held.join());
  assert.deepEqual(run.leases.list(), []);
});

test('a lease taken while waiting for the helper or mDNS stops connect and disconnect', async (t) => {
  const usb = await setup(t);
  // A transport the server could not have known about when it started.
  usb.device.onRequest = () => lease(usb.leases, `adb-${SERIAL}-Late1._adb-tls-connect._tcp`);
  assert.equal((await usb.connect()).state, 'device-busy');
  assert.deepEqual(adbChanges(usb.calls), []);

  const tls = await setup(t, { reply: 'DH1 OK wireless', mdns: TLS_MDNS });
  tls.phone.onMdns = () => lease(tls.leases, '127.0.0.1:41234');
  assert.equal((await tls.connect()).state, 'device-busy');
  assert.deepEqual(adbChanges(tls.calls), []);
  assert.deepEqual(tls.leases.list().map((l) => l.owner), ['mcp:someone-else']);
});

test('a refusal is final even when a plain adb connect would succeed', async (t) => {
  for (const [options, state] of [[{ reply: 'DH1 ERR disabled' }, 'helper-disabled'], [{ serial: 'ANOTHERSERIAL' }, 'helper-bad-signature']]) {
    const run = await setup(t, options);
    run.phone.connectReply = 'connected to 127.0.0.1:5555';
    assert.equal((await run.connect()).state, state);
    assert.deepEqual(adbChanges(run.calls), []);
  }
});

test('connected needs the provisioned serial, on an opened and on an already open address', async (t) => {
  const opened = await setup(t, { entry: { port: 41000 }, tlsSerial: 'SOMEONEELSE' });
  assert.equal((await opened.connect()).state, 'device-mismatch');
  assert.ok(opened.calls.includes('disconnect 127.0.0.1:5555'));
  assert.equal(opened.store.get(opened.id).port, 41000, 'the entry did not move');

  const active = await setup(t, { tlsSerial: '' });
  active.live.add('127.0.0.1:5555');
  assert.equal((await active.connect()).state, 'helper-serial-unverified');
});

test('a mismatch found while recording addresses is not reported as connected', async (t) => {
  const { options, phone, store, id } = await setup(t);
  const fleet = createAndroidFleet({ ...options, autoLink: true });
  let reads = 0;
  const runner = options.runner;
  const swapped = createAndroidFleet({ ...options, autoLink: true, runner: async (adb, args) => {
    if (args.slice(2).join(' ') === 'shell getprop ro.serialno' && reads++ > 0) return Buffer.from('SOMEONEELSE');
    return runner(adb, args);
  } });
  assert.equal((await swapped.connect(id, { workspace: '/work/a' })).state, 'device-mismatch');
  assert.equal(phone.serialno, SERIAL);
  assert.equal((await fleet.connect(id, { workspace: '/work/a' })).state, 'connected');
  assert.equal(store.get(id).port, 5555);
});

test('a serial or address claimed by another project: nothing is sent, the mark is refused', async (t) => {
  for (const [host, serialno] of [['192.168.0.9', SERIAL], ['127.0.0.1', 'OTHERPHONE1']]) {
    const run = await setup(t, { entry: host === '127.0.0.1' ? { port: 41000 } : {} });
    const foreign = run.devices.create({ platform: 'android', kind: 'adb-wifi', name: 'Theirs', host, port: 5555, workspace: '/work/b' }).device;
    run.store.setAndroidFacts(foreign.id, { serialno });
    assert.equal((await run.connect()).state, 'helper-conflict');
    assert.deepEqual([run.device.connections, adbChanges(run.calls)], [0, []]);
    assert.throws(() => run.fleet.setHelper(run.id, { enabled: true, serial: SERIAL }, { workspace: '/work/a' }), { code: 'helper-conflict' });
  }
});

test('without an owner action only a released pool device is asked to open ADB', async (t) => {
  const run = await setup(t, { entry: { personal: true } });
  const watching = createAndroidFleet({ ...run.options, autoLink: true });
  await watching.list({ workspace: '/work/a' });
  await watching.settled();
  assert.equal((await run.connect()).state, 'device-not-released');
  assert.equal((await run.fleet.reconnect({ workspace: '/work/a' }))[0].state, 'device-not-released');
  assert.deepEqual([run.device.connections, adbChanges(run.calls)], [0, []]);
  assert.equal((await run.fleet.connect(run.id, { workspace: '/work/a', owner: true })).state, 'connected');

  const released = await setup(t, { entry: { personal: true } });
  released.fleet.openRelease(released.id, { minutes: 5, workspace: '/work/a' });
  assert.equal((await released.connect()).state, 'connected');

  const outside = await setup(t, { entry: { testPool: false } });
  assert.equal((await outside.connect()).state, 'device-not-in-pool');
  assert.equal(outside.device.connections, 0);
});

test('a live USB alias of a marked phone outside the pool is neither opened nor switched', async (t) => {
  for (const entry of [{ testPool: false }, { personal: true }]) {
    const run = await setup(t, { entry });
    run.live.add(SERIAL);
    const watching = createAndroidFleet({ ...run.options, autoLink: true, runner: async (adb, args) => (
      args.join(' ').endsWith('shell getprop service.adb.tcp.port') ? Buffer.from('5555') : run.options.runner(adb, args)) });
    const [row] = await watching.list({ workspace: '/work/a' });
    assert.equal(row.liveAlias.serial, SERIAL);
    await watching.settled();
    assert.equal(run.device.connections, 0);
    assert.ok(!run.calls.some((c) => c.includes('tcpip 5555')));
  }
});

test('a failed adb connection after OK also pauses, and attempts on one device never overlap', async (t) => {
  const run = await setup(t);
  run.phone.connectReply = 'failed to connect: Connection timed out';
  const watching = createAndroidFleet({ ...run.options, autoLink: true });
  const poll = async () => { await watching.list({ workspace: '/work/a' }); await watching.settled(); };
  await poll();
  const attempts = adbChanges(run.calls).length;
  await poll();
  assert.deepEqual([run.device.connections, adbChanges(run.calls).length], [1, attempts]);
  run.advance(61_000);
  await poll();
  assert.equal(run.device.connections, 2);

  let active = 0, most = 0;
  run.phone.onConnect = async () => {
    most = Math.max(most, ++active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active--;
  };
  await Promise.all([1, 2].map(() => watching.connect(run.id, { workspace: '/work/a' })));
  assert.equal(most, 1);
});

/** Private LAN addresses with a stubbed helper: register-tcpip refuses loopback. */
async function lanSetup(t, { open = { ok: true, mode: 'tcpip' }, serialno = SERIAL } = {}) {
  const run = await setup(t, { helper: false, entry: { host: '192.168.1.10' } });
  const asked = [];
  const fleet = createAndroidFleet({ ...run.options, helperClient: { open: async ({ host }) => { asked.push(host); return open; } } });
  fleet.setHelper(run.id, { enabled: true, serial: SERIAL }, { workspace: '/work/a' });
  run.phone.serialno = serialno;
  return { ...run, fleet, asked };
}

test('re-registering a marked phone needs the helper and the same identity', async (t) => {
  const register = (run) => run.fleet.registerTcpip({ host: '192.168.1.20', port: 5555, serialno: SERIAL }, { workspace: '/work/a' });
  for (const [options, state] of [[{ open: { ok: false, code: 'helper-disabled' } }, 'helper-disabled'], [{ serialno: 'SOMEONEELSE' }, 'device-mismatch']]) {
    const run = await lanSetup(t, options);
    const result = await register(run);
    assert.deepEqual([result.state, result.registered], [state, 'unchanged']);
    assert.deepEqual([run.asked, run.store.get(run.id).host], [['192.168.1.20'], '192.168.1.10']);
    assert.equal(run.devices.list({ workspace: '/work/a' }).devices.length, 1);
  }
  const run = await lanSetup(t);
  const result = await register(run);
  assert.deepEqual([result.state, result.registered], ['connected', 'updated']);
  assert.deepEqual([run.asked, run.store.get(run.id).host], [['192.168.1.20'], '192.168.1.20']);
});

test('the address update of a marked phone goes through the helper before the entry moves', async (t) => {
  const alias = `adb-${SERIAL}-AbC123._adb-tls-connect._tcp`;
  const mdns = `adb-${SERIAL}-AbC123\t_adb-tls-connect._tcp\t192.168.1.30:41234\n`;
  for (const [options, state, host] of [
    [{ open: { ok: false, code: 'helper-disabled' } }, 'helper-disabled', '192.168.1.10'],
    [{ open: { ok: true, mode: 'wireless' }, serialno: 'SOMEONEELSE' }, 'device-mismatch', '192.168.1.10'],
    [{ open: { ok: true, mode: 'wireless' } }, 'connected', '192.168.1.30'],
  ]) {
    const run = await lanSetup(t, options);
    run.live.add(alias);
    const runner = run.options.runner;
    const fleet = createAndroidFleet({
      ...run.options, helperClient: { open: async () => options.open },
      runner: async (adb, args) => {
        if (args[0] === 'mdns') return Buffer.from(mdns);
        if (args[0] === 'connect') { run.calls.push(args.join(' ')); run.live.add(args[1]); return Buffer.from(`connected to ${args[1]}`); }
        return runner(adb, args);
      },
    });
    const result = await fleet.rebind(run.id, alias, { workspace: '/work/a' });
    assert.equal(result.state, state);
    assert.equal(run.store.get(run.id).host, host);
    if (!options.open.ok) assert.deepEqual(adbChanges(run.calls), []);
  }
});

test('fallback and alias cleanup respect a takeover during the failed second serial read', async (t) => {
  for (const alias of [false, true]) {
    const run = await lanSetup(t);
    const host = alias ? '192.168.1.10' : '192.168.1.20';
    const target = host + ':5555';
    if (alias) run.live.add(SERIAL);
    else run.store.setAdbLink(run.id, { port: 5555, endpoints: [{ host, port: 5555, via: 'lan' }] });
    let reads = 0;
    const fleet = createAndroidFleet({
      ...run.options, autoLink: alias,
      helperClient: { open: async (input) => input.host === host ? { ok: true, mode: 'tcpip' } : { ok: false, code: 'helper-unreachable' } },
      runner: async (adb, args) => {
        if (args.join(' ').endsWith('shell getprop service.adb.tcp.port')) return Buffer.from('5555');
        if (args[1] === target && args.at(-1) === 'ro.serialno' && ++reads === 2) {
          lease(run.leases, target);
          return Buffer.from('');
        }
        return run.options.runner(adb, args);
      },
    });
    if (alias) {
      await fleet.list({ workspace: '/work/a' });
      await fleet.settled();
    } else await fleet.connect(run.id, { workspace: '/work/a' });
    assert.equal(reads, 2);
    assert.equal(run.leases.get(target)?.owner, 'mcp:someone-else');
    assert.deepEqual(adbChanges(run.calls), ['connect ' + target]);
  }
});

test('a foreign claim during listing or the challenge prevents OPEN', async (t) => {
  for (const challenge of [false, true]) {
    const run = await setup(t);
    const claim = () => {
      const other = run.devices.create({ platform: 'android', kind: 'adb-wifi', name: 'Other', host: '192.168.0.9', port: 5555, workspace: '/work/b' }).device;
      run.store.setAndroidFacts(other.id, { serialno: SERIAL });
    };
    if (challenge) run.device.onChallenge = claim;
    else run.options.adbService.list = async () => { claim(); return []; };
    assert.equal((await run.connect()).state, 'helper-conflict');
    assert.equal(run.device.connections, Number(challenge));
    assert.equal(run.device.requests.length, 0);
    assert.deepEqual(adbChanges(run.calls), []);
  }
});

test('an unmarked serial cannot override the registered helper address', async (t) => {
  const run = await lanSetup(t);
  const a = run.devices.create({ platform: 'android', kind: 'adb-wifi', name: 'Other', host: '192.168.1.11', port: 5555, workspace: '/work/a' }).device;
  run.store.setAndroidFacts(a.id, { serialno: 'OTHERPHONE1' });
  await assert.rejects(run.fleet.registerTcpip({ host: '192.168.1.10', serialno: 'OTHERPHONE1' }, { workspace: '/work/a' }), { code: 'helper-conflict' });
  assert.deepEqual([run.calls, run.asked], [[], []]);
});

test('alias adoption honors the known helper serial before switching or connecting', async (t) => {
  const run = await lanSetup(t);
  run.live.add(SERIAL);
  const fleet = createAndroidFleet({
    ...run.options, autoLink: true,
    helperClient: { open: async ({ host }) => { run.asked.push(host); return { ok: false, code: 'helper-disabled' }; } },
    runner: async (adb, args) => args.includes('addr') ? Buffer.from('30: wlan0 inet 192.168.1.20/24 scope global wlan0') : run.options.runner(adb, args),
  });
  await assert.rejects(fleet.adopt(SERIAL, { workspace: '/work/a' }), { code: 'helper-disabled' });
  assert.deepEqual(run.asked, ['192.168.1.20']);
  assert.deepEqual(adbChanges(run.calls), []);
  assert.ok(!run.calls.some((c) => c.includes('tcpip')));
});

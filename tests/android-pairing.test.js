import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import * as auth from '../lib/auth.js';
import { createDevicesStore } from '../lib/devices/store.js';
import { createDevicesService } from '../lib/devices/service.js';
import { createAndroidFleet } from '../lib/android/fleet.js';
import { createDeviceLeaseManager } from '../lib/android/device-lease.js';
import { createAndroidPairingService, parseMdnsServices, parsePairOutput } from '../lib/android/pairing.js';
import { renderQrSvg } from '../lib/android/qr.js';
import { registerAndroidRoutes } from '../lib/android/routes.js';

const WS = '/projects/app';
const OTHER_WS = '/projects/other';
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-pairing-')), 'devices.json');

/**
 * Decodes a Byte-mode Level-M QR SVG produced by `renderQrSvg` directly from
 * its `<path d="...">` geometry, verifying format info, unmasking and payload.
 */
function decodeQrFromSvg(svg) {
  const vb = /viewBox="0 0 (\d+) (\d+)"/.exec(svg);
  assert.ok(vb, 'SVG must have viewBox');
  const total = Number(vb[1]);
  const quiet = 4;
  const size = total - quiet * 2;
  const matrix = Array.from({ length: size }, () => new Uint8Array(size));
  const pathMatch = /<path[^>]*d="([^"]+)"/.exec(svg);
  assert.ok(pathMatch, 'SVG must have path');
  const re = /M(\d+),(\d+)h(\d+)v1h-\d+z/g;
  let m;
  while ((m = re.exec(pathMatch[1])) !== null) {
    const x = Number(m[1]) - quiet;
    const y = Number(m[2]) - quiet;
    const len = Number(m[3]);
    for (let dx = 0; dx < len; dx++) matrix[y][x + dx] = 1;
  }
  // Read format info around top-left finder and verify BCH(15, 5) syndrome + second copy.
  let fmt = 0;
  for (let i = 0; i <= 5; i++) fmt = (fmt << 1) | matrix[8][i];
  fmt = (fmt << 1) | matrix[8][7];
  fmt = (fmt << 1) | matrix[8][8];
  fmt = (fmt << 1) | matrix[7][8];
  for (let i = 9; i < 15; i++) fmt = (fmt << 1) | matrix[14 - i][8];
  let fmt2 = 0;
  for (let i = 14; i >= 8; i--) fmt2 = (fmt2 << 1) | matrix[size - 15 + i][8];
  for (let i = 7; i >= 0; i--) fmt2 = (fmt2 << 1) | matrix[8][size - 1 - i];
  assert.equal(fmt2, fmt, 'Secondary format info copy must match primary');
  const unmaskedFmt = fmt ^ 0x5412;
  let bchRem = unmaskedFmt;
  for (let bit = 14; bit >= 10; bit--) {
    if ((bchRem >>> bit) & 1) bchRem ^= 0x537 << (bit - 10);
  }
  assert.equal(bchRem, 0, 'Format info BCH(15, 5) syndrome must be 0');
  const ecLevel = (unmaskedFmt >>> 13) & 3;
  const mask = (unmaskedFmt >>> 10) & 7;
  assert.equal(ecLevel, 0, 'Expected EC level M (0b00)');

  const version = (size - 17) / 4;
  const alignTable = { 1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34] };
  const isFn = Array.from({ length: size }, () => new Uint8Array(size));
  const markRect = (r0, c0, r1, c1) => {
    for (let r = Math.max(0, r0); r <= Math.min(size - 1, r1); r++) {
      for (let c = Math.max(0, c0); c <= Math.min(size - 1, c1); c++) isFn[r][c] = 1;
    }
  };
  markRect(0, 0, 8, 8);
  markRect(0, size - 8, 8, size - 1);
  markRect(size - 8, 0, size - 1, 8);
  for (let i = 0; i < size; i++) { isFn[6][i] = 1; isFn[i][6] = 1; }
  for (const r of alignTable[version] || []) {
    for (const c of alignTable[version] || []) {
      if (!isFn[r][c]) markRect(r - 2, c - 2, r + 2, c + 2);
    }
  }

  const maskFn = (r, c) => {
    switch (mask) {
      case 0: return ((r + c) & 1) === 0;
      case 1: return (r & 1) === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (((r >> 1) + Math.floor(c / 3)) & 1) === 0;
      case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6: return ((((r * c) % 2) + ((r * c) % 3)) & 1) === 0;
      case 7: return ((((r + c) % 2) + ((r * c) % 3)) & 1) === 0;
      default: return false;
    }
  };

  const bits = [];
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx;
        if (isFn[r][c]) continue;
        bits.push(matrix[r][c] ^ (maskFn(r, c) ? 1 : 0));
      }
    }
    upward = !upward;
  }

  // De-interleave data and EC codewords and verify Reed-Solomon syndromes over GF(256).
  const totalBytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    totalBytes.push(b);
  }
  // [numBlocks, dataPerBlock, ecPerBlock] for Level M, versions 1-6.
  const blockCfg = { 1: [1, 16, 10], 2: [1, 28, 16], 3: [1, 44, 26], 4: [2, 32, 18], 5: [2, 43, 24], 6: [4, 27, 16] }[version];
  assert.ok(blockCfg, `Unsupported QR version in test decoder: ${version}`);
  const [numBlocks, dataPerBlock, ecPerBlock] = blockCfg;
  const blocks = Array.from({ length: numBlocks }, () => []);
  const ecBlocks = Array.from({ length: numBlocks }, () => []);
  for (let i = 0; i < dataPerBlock; i++) {
    for (let b = 0; b < numBlocks; b++) blocks[b].push(totalBytes[i * numBlocks + b]);
  }
  const ecOffset = numBlocks * dataPerBlock;
  for (let i = 0; i < ecPerBlock; i++) {
    for (let b = 0; b < numBlocks; b++) ecBlocks[b].push(totalBytes[ecOffset + i * numBlocks + b]);
  }
  // Build GF(256) tables (primitive poly 0x11d) and check all RS syndromes are 0.
  const gfExp = new Uint8Array(512);
  const gfLog = new Uint8Array(256);
  for (let i = 0, x = 1; i < 255; i++) {
    gfExp[i] = x;
    gfLog[x] = i;
    x = (x << 1) ^ (x & 0x80 ? 0x11d : 0);
  }
  for (let i = 255; i < 512; i++) gfExp[i] = gfExp[i - 255];
  const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : gfExp[gfLog[a] + gfLog[b]]);
  for (let b = 0; b < numBlocks; b++) {
    const codeword = [...blocks[b], ...ecBlocks[b]];
    for (let root = 0; root < ecPerBlock; root++) {
      let acc = 0;
      const alpha = gfExp[root];
      for (const byte of codeword) acc = gfMul(acc, alpha) ^ byte;
      assert.equal(acc, 0, `RS syndrome mismatch in block ${b} at root alpha^${root}`);
    }
  }
  const dataBits = [];
  for (const blk of blocks) {
    for (const byte of blk) {
      for (let j = 7; j >= 0; j--) dataBits.push((byte >>> j) & 1);
    }
  }
  const readBits = (offset, len) => {
    let v = 0;
    for (let i = 0; i < len; i++) v = (v << 1) | dataBits[offset + i];
    return v;
  };
  assert.equal(readBits(0, 4), 0b0100, 'Expected Byte mode');
  const len = readBits(4, 8);
  const bytes = [];
  for (let i = 0; i < len; i++) bytes.push(readBits(12 + i * 8, 8));
  return Buffer.from(bytes).toString('utf8');
}

function createFakeClock(start = 1_000_000) {
  let time = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => time,
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, at: time + ms });
      return id;
    },
    clearTimer: (id) => { timers.delete(id); },
    async advance(ms) {
      const target = time + ms;
      while (true) {
        let earliest = null;
        for (const [id, entry] of timers) {
          if (entry.at <= target && (!earliest || entry.at < earliest.at)) earliest = { id, ...entry };
        }
        if (!earliest) break;
        timers.delete(earliest.id);
        time = earliest.at;
        earliest.fn();
        // Yield microtasks so async timer callbacks can finish and schedule next ticks.
        for (let i = 0; i < 15; i++) await new Promise((r) => setImmediate(r));
      }
      time = target;
    },
    setTime(t) { time = t; },
  };
}

function createHarness(opts = {}) {
  const file = tmpFile();
  const store = createDevicesStore({ file });
  const devices = createDevicesService({ store });
  const leases = opts.leases || createDeviceLeaseManager({ now: opts.clock?.now });
  const calls = [];
  const state = {
    activeSerials: opts.activeSerials || [],
    hwSerialByTransport: opts.hwSerialByTransport || {},
    getSerialNoByTransport: opts.getSerialNoByTransport || {},
    mdnsServicesOutput: opts.mdnsServicesOutput || 'List of discovered mdns services\n',
    mdnsCheckOutput: opts.mdnsCheckOutput ?? 'mdns daemon version [Openscreen discovery 0.0.0]\n',
    mdnsCheckFail: opts.mdnsCheckFail || false,
    pairOutput: opts.pairOutput ?? 'Successfully paired to 192.168.1.50:37123 [guid=adb-test]\n',
    tcpipFail: opts.tcpipFail || false,
    tcpConnectFail: opts.tcpConnectFail || false,
    wslMode: opts.wslMode ?? 'mirrored',
    wslMissing: opts.wslMissing || false,
    model: opts.model ?? 'SM-S938B',
    wmSize: opts.wmSize ?? 'Physical size: 1440x3120\n',
    wmDensity: opts.wmDensity ?? 'Physical density: 560\n',
  };

  const runner = async (bin, args, runOpts = {}) => {
    const inputCopy = runOpts.input !== undefined ? Buffer.from(runOpts.input).toString('utf8') : undefined;
    calls.push({ bin, args: [...args], input: inputCopy });
    if (opts.onRunner) {
      const custom = await opts.onRunner(bin, args, runOpts, state);
      if (custom !== undefined) return custom;
    }
    if (bin === 'wslinfo') {
      if (state.wslMissing) throw Object.assign(new Error('adb-missing'), { code: 'adb-missing' });
      return Buffer.from(`${state.wslMode}\n`);
    }
    if (args[0] === 'mdns' && args[1] === 'check') {
      if (state.mdnsCheckFail) throw Object.assign(new Error('adb-failed'), { code: 'adb-failed' });
      return Buffer.from(state.mdnsCheckOutput);
    }
    if (args[0] === 'mdns' && args[1] === 'services') {
      return Buffer.from(state.mdnsServicesOutput);
    }
    if (args[0] === 'pair') {
      return Buffer.from(state.pairOutput);
    }
    if (args[0] === 'connect') {
      const target = args[1];
      if (target.endsWith(':5555') && state.tcpConnectFail) return Buffer.from(`failed to connect to '${target}': Connection refused\n`);
      if (!state.activeSerials.includes(target)) state.activeSerials.push(target);
      return Buffer.from(`connected to ${target}\n`);
    }
    if (args[0] === 'disconnect') {
      state.activeSerials = state.activeSerials.filter((s) => s !== args[1]);
      return Buffer.from(`disconnected ${args[1]}\n`);
    }
    if (args[0] === 'devices' && args[1] === '-l') {
      return Buffer.from(`List of devices attached\n${state.activeSerials.map((s) => `${s} device model:${state.model}`).join('\n')}\n`);
    }
    if (args[0] === '-s') {
      const serial = args[1];
      if (args[2] === 'tcpip') {
        if (state.tcpipFail) throw Object.assign(new Error('adb-failed'), { code: 'adb-failed' });
        return Buffer.from('restarting in TCP mode port: 5555\n');
      }
      if (args[2] === 'get-state') {
        return Buffer.from(state.activeSerials.includes(serial) ? 'device\n' : 'offline\n');
      }
      if (args[2] === 'get-serialno') {
        return Buffer.from(`${state.getSerialNoByTransport[serial] ?? serial}\n`);
      }
      if (args[2] === 'shell' && args[3] === 'getprop') {
        const prop = args[4];
        if (prop === 'ro.serialno' || prop === 'ro.boot.serialno') {
          const val = state.hwSerialByTransport[serial];
          if (val instanceof Error) throw val;
          return Buffer.from(val === undefined ? 'HW-SERIAL-1\n' : `${val}\n`);
        }
        if (prop === 'ro.product.model') return Buffer.from(`${state.model}\n`);
        if (prop === 'ro.build.version.release') return Buffer.from('15\n');
        if (prop === 'ro.build.version.sdk') return Buffer.from('35\n');
        if (prop === 'ro.product.cpu.abilist') return Buffer.from('arm64-v8a\n');
      }
      if (args[2] === 'shell' && args[3] === 'wm' && args[4] === 'size') return Buffer.from(state.wmSize);
      if (args[2] === 'shell' && args[3] === 'wm' && args[4] === 'density') return Buffer.from(state.wmDensity);
      if (args[2] === 'shell' && args[3] === 'dumpsys' && args[4] === 'battery') return Buffer.from('  level: 82\n  status: 3\n');
    }
    return Buffer.from('');
  };

  const adbService = {
    list: async () => state.activeSerials.map((serial) => ({ serial, model: state.model })),
  };
  const fleet = createAndroidFleet({ devices, adbService, runner, getAdbPath: () => 'adb', leases, now: opts.clock?.now });
  const pairing = createAndroidPairingService({
    runner,
    getAdbPath: () => 'adb',
    devices,
    fleet,
    leases,
    now: opts.clock?.now,
    setTimer: opts.clock?.setTimer,
    clearTimer: opts.clock?.clearTimer,
    readOsRelease: opts.readOsRelease || (() => '6.8.0-generic'),
    platform: opts.platform || 'linux',
    lookup: opts.lookup,
    terminalRetentionMs: opts.terminalRetentionMs,
    maxTerminalPerWorkspace: opts.maxTerminalPerWorkspace,
  });

  return { file, store, devices, leases, fleet, pairing, calls, state };
}

test('code mode: pair -> connect -> tcpip -> connect 5555 -> register; secret only on stdin, never argv/logs/responses/disk', async () => {
  const secret = '482913';
  const h = createHarness({
    wmSize: 'Physical size: 1600x2560\n',
    wmDensity: 'Physical density: 320\n',
    model: 'SM-X810',
  });

  const logs = [];
  const origLog = console.log, origWarn = console.warn, origErr = console.error;
  console.log = (...a) => logs.push(a.join(' '));
  console.warn = (...a) => logs.push(a.join(' '));
  console.error = (...a) => logs.push(a.join(' '));
  try {
    const created = await h.pairing.create({ mode: 'code', workspace: WS });
    assert.equal(created.session.state, 'waiting-input');
    const paired = await h.pairing.pair(created.session.id, { host: '192.168.1.50', pairPort: 37123, code: secret, connectPort: 41234 }, { workspace: WS });
    assert.equal(paired.state, 'done');
    assert.equal(paired.device.testPool, true, "a newly paired phone joins the test pool");
    assert.equal(paired.device.personal, true);
    assert.equal(paired.device.resolvedFormFactor, 'tablet');
    assert.equal(paired.device.host, '192.168.1.50');
    assert.equal(paired.device.port, 5555);

    // No argv passed to runner may contain the secret.
    for (const c of h.calls) {
      assert.equal(c.args.join(' ').includes(secret), false, `secret leaked in argv: ${c.args.join(' ')}`);
    }
    // Secret was delivered on stdin of `adb pair`.
    const pairCall = h.calls.find((c) => c.args[0] === 'pair');
    assert.deepEqual(pairCall.args, ['pair', '192.168.1.50:37123']);
    assert.equal(pairCall.input, `${secret}\n`);

    // Secret zeroed in memory, absent from GET state, logs and devices.json.
    assert.equal(h.pairing._hasSecret(created.session.id), false);
    const got = h.pairing.get(created.session.id, { workspace: WS });
    assert.equal(JSON.stringify(got).includes(secret), false);
    assert.equal(JSON.stringify(paired).includes(secret), false);
    assert.equal(logs.join('\n').includes(secret), false);
    const disk = fs.readFileSync(h.file, 'utf8');
    assert.equal(disk.includes(secret), false);

    // Old TLS transport disconnected, pairing leases released.
    assert.ok(h.calls.some((c) => c.args[0] === 'disconnect' && c.args[1] === '192.168.1.50:41234'));
    assert.equal(h.leases.list().length, 0);
  } finally {
    console.log = origLog; console.warn = origWarn; console.error = origErr;
  }
});

test('adb pair exit 0 without "Successfully paired" fails with pair-failed and zeroes secret', async () => {
  const h = createHarness({ pairOutput: 'Failed: Wrong password or connection dropped\n' });
  assert.equal(parsePairOutput('Enter pairing code: Successfully paired to 192.168.1.50:37123'), true);
  assert.equal(parsePairOutput('Enter pairing code: Failed: Unable to start pairing client.'), false);

  const created = await h.pairing.create({ mode: 'code', workspace: WS });
  const res = await h.pairing.pair(created.session.id, { host: '192.168.1.50', pairPort: 37123, code: '123456', connectPort: 41234 }, { workspace: WS });
  assert.equal(res.state, 'failed');
  assert.equal(res.errorCode, 'pair-failed');
  assert.equal(h.pairing._hasSecret(created.session.id), false);
  assert.equal(h.store.list().length, 0);
});

test('validation rejects bad codes, public IPs and port 0 with 400 before any adb call', async () => {
  const h = createHarness();
  const created = await h.pairing.create({ mode: 'code', workspace: WS });
  const badInputs = [
    { host: '192.168.1.50', pairPort: 37123, code: '12345' },
    { host: '192.168.1.50', pairPort: 37123, code: 'abcdef' },
    { host: '8.8.8.8', pairPort: 37123, code: '123456' },
    { host: '192.168.1.50', pairPort: 0, code: '123456' },
    { host: '192.168.1.50', pairPort: 37123, code: '123456', connectPort: 0 },
  ];
  for (const input of badInputs) {
    await assert.rejects(h.pairing.pair(created.session.id, input, { workspace: WS }), (err) => err.status === 400);
  }
  assert.equal(h.calls.length, 0, 'No adb calls should happen on invalid input');
});

test('continuation: paired without connectPort and without mDNS -> paired-needs-connect-port -> connect -> done without re-pairing', async () => {
  const clock = createFakeClock();
  const h = createHarness({ clock, mdnsCheckFail: true });
  const created = await h.pairing.create({ mode: 'code', workspace: WS });
  const step1 = await h.pairing.pair(created.session.id, { host: '192.168.1.50', pairPort: 37123, code: '654321' }, { workspace: WS });
  assert.equal(step1.state, 'paired-needs-connect-port');
  assert.equal(h.pairing._hasSecret(created.session.id), false);

  // Advance 2 minutes, then call connect (renews TTL) -> done without a second `adb pair`.
  await clock.advance(2 * 60 * 1000);
  const step2 = await h.pairing.connect(created.session.id, { connectPort: 41234 }, { workspace: WS });
  assert.equal(step2.state, 'done');
  assert.equal(h.calls.filter((c) => c.args[0] === 'pair').length, 1);
  assert.equal(h.leases.list().length, 0);
});

test('QR mode: WSL NAT and missing wslinfo fail deterministically with mdns-unavailable, no SVG and no secret', async () => {
  for (const wslOpts of [
    { readOsRelease: () => '5.15.153.1-microsoft-standard-WSL2', wslMode: 'nat' },
    { readOsRelease: () => '5.15.153.1-microsoft-standard-WSL2', wslMissing: true },
    { mdnsCheckFail: true },
  ]) {
    const h = createHarness(wslOpts);
    const created = await h.pairing.create({ mode: 'qr', workspace: WS });
    assert.equal(created.session.state, 'failed');
    assert.equal(created.session.errorCode, 'mdns-unavailable');
    assert.equal(created.qrSvg, undefined);
    assert.equal(h.pairing._hasSecret(created.session.id), false);
    assert.equal(h.calls.some((c) => c.args[0] === 'pair'), false);
  }
});

test('QR mode: offline SVG encodes WIFI:T:ADB payload, GET hides SVG/password, mDNS service pairs and finishes', async () => {
  const clock = createFakeClock();
  const h = createHarness({ clock });

  // Block global fetch, http.request and https.request during QR generation.
  const origFetch = globalThis.fetch;
  const origHttp = http.request;
  const origHttps = https.request;
  globalThis.fetch = () => { throw new Error('network-blocked'); };
  http.request = () => { throw new Error('network-blocked'); };
  https.request = () => { throw new Error('network-blocked'); };

  let created;
  try {
    created = await h.pairing.create({ mode: 'qr', workspace: WS });
  } finally {
    globalThis.fetch = origFetch;
    http.request = origHttp;
    https.request = origHttps;
  }

  assert.equal(created.session.state, 'waiting-scan');
  assert.ok(typeof created.qrSvg === 'string' && created.qrSvg.startsWith('<svg'));
  const decoded = decodeQrFromSvg(created.qrSvg);
  const match = /^WIFI:T:ADB;S:(cretli-[a-z0-9]{8});P:([A-Za-z0-9]{12});;$/.exec(decoded);
  assert.ok(match, `Decoded QR payload mismatch: ${decoded}`);
  const [, serviceName, password] = match;

  // GET state must never include SVG or password.
  const polled = h.pairing.get(created.session.id, { workspace: WS });
  assert.equal(polled.qrSvg, undefined);
  assert.equal(JSON.stringify(polled).includes(password), false);

  // Advertise the mDNS pairing + connect services and advance 1 s.
  h.state.mdnsServicesOutput = [
    'List of discovered mdns services',
    `${serviceName}\t_adb-tls-pairing._tcp\t192.168.1.60:38001`,
    'adb-R5CX123-abc\t_adb-tls-connect._tcp\t192.168.1.60:42001',
  ].join('\n');
  await clock.advance(1000);

  const done = h.pairing.get(created.session.id, { workspace: WS });
  assert.equal(done.state, 'done');
  assert.equal(done.device.host, '192.168.1.60');
  assert.equal(done.device.port, 5555);
  assert.equal(h.pairing._hasSecret(created.session.id), false);

  const pairCall = h.calls.find((c) => c.args[0] === 'pair');
  assert.deepEqual(pairCall.args, ['pair', '192.168.1.60:38001']);
  assert.equal(pairCall.input, `${password}\n`);
  for (const c of h.calls) assert.equal(c.args.join(' ').includes(password), false);
});

test('QR mode: 60s without mDNS service -> qr-timeout; public IP from mDNS rejected', async () => {
  const clock = createFakeClock();
  const h1 = createHarness({ clock });
  const c1 = await h1.pairing.create({ mode: 'qr', workspace: WS });
  assert.equal(c1.session.state, 'waiting-scan');
  await clock.advance(60_000);
  const s1 = h1.pairing.get(c1.session.id, { workspace: WS });
  assert.equal(s1.state, 'failed');
  assert.equal(s1.errorCode, 'qr-timeout');
  assert.equal(h1.pairing._hasSecret(c1.session.id), false);

  const clock2 = createFakeClock();
  const h2 = createHarness({ clock: clock2 });
  const c2 = await h2.pairing.create({ mode: 'qr', workspace: WS });
  const serviceName = c2.session.qrServiceName;
  h2.state.mdnsServicesOutput = `List of discovered mdns services\n${serviceName}\t_adb-tls-pairing._tcp\t8.8.8.8:38001\n`;
  await clock2.advance(1000);
  const s2 = h2.pairing.get(c2.session.id, { workspace: WS });
  assert.equal(s2.state, 'failed');
  assert.equal(s2.errorCode, 'endpoint-not-private');
  assert.equal(h2.calls.some((c) => c.args[0] === 'pair'), false);
  assert.equal(h2.pairing._hasSecret(c2.session.id), false);
});

test('protection (v4): ro.serialno groups mDNS alias despite different get-serialno; foreign live/test-run/ambiguous/race -> device-busy, zero tcpip/disconnect', async () => {
  // 1) Different get-serialno, same ro.serialno, active live lease on mDNS alias.
  const alias = 'adb-R5CX999._adb-tls-connect._tcp';
  const h1 = createHarness({
    activeSerials: [alias],
    getSerialNoByTransport: { '192.168.1.50:41234': '192.168.1.50:41234', [alias]: alias },
    hwSerialByTransport: { '192.168.1.50:41234': 'R5CX999', [alias]: 'R5CX999' },
  });
  h1.leases.acquire(alias, 'live:user1', { ttlMs: 60_000 });
  const s1 = await h1.pairing.create({ mode: 'code', workspace: WS });
  const r1 = await h1.pairing.pair(s1.session.id, { host: '192.168.1.50', pairPort: 37123, code: '111222', connectPort: 41234 }, { workspace: WS });
  assert.equal(r1.state, 'failed');
  assert.equal(r1.errorCode, 'device-busy');
  assert.equal(h1.calls.some((c) => c.args.includes('tcpip') || c.args[0] === 'disconnect'), false);
  assert.equal(h1.leases.holds(alias, 'live:user1'), true);
  assert.equal(h1.leases.list().filter((l) => l.ownerType === 'pairing').length, 0);

  // 2) getprop ro.serialno fails on a serial with a foreign lease -> device-busy.
  const h2 = createHarness({
    activeSerials: [alias],
    hwSerialByTransport: { '192.168.1.50:41234': 'R5CX999', [alias]: new Error('adb-timeout') },
  });
  h2.leases.acquire(alias, 'live:user2', { ttlMs: 60_000 });
  const s2 = await h2.pairing.create({ mode: 'code', workspace: WS });
  const r2 = await h2.pairing.pair(s2.session.id, { host: '192.168.1.50', pairPort: 37123, code: '111222', connectPort: 41234 }, { workspace: WS });
  assert.equal(r2.state, 'failed');
  assert.equal(r2.errorCode, 'device-busy');
  assert.equal(h2.calls.some((c) => c.args.includes('tcpip') || c.args[0] === 'disconnect'), false);

  // 3) Active test-run on host:5555 -> device-busy.
  const h3 = createHarness();
  h3.leases.acquire('192.168.1.50:5555', 'test-run:run1', { ttlMs: 60_000 });
  const s3 = await h3.pairing.create({ mode: 'code', workspace: WS });
  const r3 = await h3.pairing.pair(s3.session.id, { host: '192.168.1.50', pairPort: 37123, code: '111222', connectPort: 41234 }, { workspace: WS });
  assert.equal(r3.state, 'failed');
  assert.equal(r3.errorCode, 'device-busy');
  assert.equal(h3.calls.some((c) => c.args.includes('tcpip') || c.args[0] === 'disconnect'), false);

  // 4) Race during atomic group acquire -> all pairing leases rolled back.
  const baseLeases = createDeviceLeaseManager();
  let acquireCount = 0;
  const racingLeases = {
    ...baseLeases,
    acquire(serial, owner, opts) {
      if (owner.startsWith('pairing:')) {
        acquireCount++;
        if (acquireCount === 2) throw Object.assign(new Error('device-busy'), { code: 'device-busy', status: 409, ownerType: 'mcp' });
      }
      return baseLeases.acquire(serial, owner, opts);
    },
    acquireGroup(serials, owner, opts) {
      const acquired = [];
      try {
        for (const s of serials) { this.acquire(s, owner, opts); acquired.push(s); }
      } catch (err) {
        for (const s of acquired) baseLeases.release(s, owner);
        throw err;
      }
    },
  };
  const h4 = createHarness({ leases: racingLeases });
  const s4 = await h4.pairing.create({ mode: 'code', workspace: WS });
  const r4 = await h4.pairing.pair(s4.session.id, { host: '192.168.1.50', pairPort: 37123, code: '111222', connectPort: 41234 }, { workspace: WS });
  assert.equal(r4.state, 'failed');
  assert.equal(r4.errorCode, 'device-busy');
  assert.equal(baseLeases.list().length, 0);
});

test('tcpip failure -> tcpip-switch-failed, no port-5555 registry entry, leases released', async () => {
  const h = createHarness({ tcpipFail: true });
  const created = await h.pairing.create({ mode: 'code', workspace: WS });
  const res = await h.pairing.pair(created.session.id, { host: '192.168.1.50', pairPort: 37123, code: '123456', connectPort: 41234 }, { workspace: WS });
  assert.equal(res.state, 'failed');
  assert.equal(res.errorCode, 'tcpip-switch-failed');
  assert.equal(h.store.list().length, 0);
  assert.equal(h.leases.list().length, 0);
});

test('existing registry entry: same workspace updates only facts (no duplicate); foreign workspace -> one shared entry, flags kept', async () => {
  const h = createHarness({ model: 'Pixel 9' });
  const existing = h.devices.create({
    name: 'My Pool Phone', platform: 'android', kind: 'adb-wifi', host: '192.168.1.50', port: 5555,
    serial: '192.168.1.50:5555', workspace: WS, testPool: true, personal: false,
  }).device;

  const s1 = await h.pairing.create({ mode: 'code', workspace: WS });
  const r1 = await h.pairing.pair(s1.session.id, { host: '192.168.1.50', pairPort: 37123, code: '123456', connectPort: 41234 }, { workspace: WS });
  assert.equal(r1.state, 'done');
  assert.equal(h.store.list().length, 1);
  const updated = h.store.get(existing.id);
  assert.equal(updated.name, 'My Pool Phone');
  assert.equal(updated.testPool, true);
  assert.equal(updated.personal, false);
  assert.equal(updated.workspace, WS);
  assert.equal(updated.androidFacts.model, 'Pixel 9');

  // Pairing again from another project shares the same entry (no duplicate, flags kept).
  const foreign = h.devices.create({
    name: 'Other WS Phone', platform: 'android', kind: 'adb-wifi', host: '192.168.1.99', port: 5555,
    serial: '192.168.1.99:5555', workspace: OTHER_WS, testPool: false, personal: true,
  });
  const s2 = await h.pairing.create({ mode: 'code', workspace: WS });
  const r2 = await h.pairing.pair(s2.session.id, { host: '192.168.1.99', pairPort: 37123, code: '123456', connectPort: 41234 }, { workspace: WS });
  assert.equal(r2.state, 'done');
  assert.equal(h.store.list().filter((d) => d.host === '192.168.1.99').length, 1);
  const shared = h.store.get(foreign.device.id);
  assert.deepEqual([shared.workspace, shared.sharedWith, shared.name, shared.testPool, shared.personal], [OTHER_WS, [WS], 'Other WS Phone', false, true]);
});

test('TTL (3 min inactivity -> expired, secret zeroed), cancellation and 2-session workspace cap (3rd -> 429)', async () => {
  const clock = createFakeClock();
  const h = createHarness({ clock });
  const a = await h.pairing.create({ mode: 'qr', workspace: WS });
  const b = await h.pairing.create({ mode: 'code', workspace: WS });
  assert.equal(h.pairing._hasSecret(a.session.id), true);
  await assert.rejects(h.pairing.create({ mode: 'code', workspace: WS }), { code: 'too-many-pairing-sessions', status: 429 });

  // Cancel frees the slot and zeroes secret.
  h.pairing.cancel(b.session.id, { workspace: WS });
  assert.throws(() => h.pairing.get(b.session.id, { workspace: WS }), { code: 'pairing-session-not-found', status: 404 });

  // Advance 3 minutes -> QR session expires and secret is zeroed.
  clock.setTime(clock.now() + 3 * 60 * 1000);
  const expired = h.pairing.get(a.session.id, { workspace: WS });
  assert.equal(expired.state, 'expired');
  assert.equal(h.pairing._hasSecret(a.session.id), false);

  // Expired session no longer consumes a workspace slot.
  const c = await h.pairing.create({ mode: 'code', workspace: WS });
  assert.equal(c.session.state, 'waiting-input');
});

test('REST routes: owner session + CSRF + workspace isolation (other workspace -> 404); widget/MCP/no-CSRF -> 403', async (t) => {
  assert.equal(auth.setPassword('android-pairing-route-test').ok, true);
  const token = auth.createSession();
  const csrf = auth.getCsrfTokenForSessionToken(token);
  const h = createHarness();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (req.get('X-Test-Widget')) req.widgetAccess = {};
    if (req.get('X-Test-Mcp')) req.mcpIntegration = {};
    next();
  });
  registerAndroidRoutes(app, { readSettings: () => ({}), pairing: h.pairing, fleet: h.fleet, devices: h.devices });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => new Promise((r) => server.close(r)));

  const base = `http://127.0.0.1:${server.address().port}/api/devices/android/pairing`;
  const qWs = `?workspaceFolder=${encodeURIComponent(WS)}`;
  const qOther = `?workspaceFolder=${encodeURIComponent(OTHER_WS)}`;
  const headers = { cookie: `cr_session=${token}`, [auth.AUTH_CSRF_HEADER]: csrf, 'content-type': 'application/json' };

  // Widget and MCP callers are refused (403).
  for (const field of ['X-Test-Widget', 'X-Test-Mcp']) {
    assert.equal((await fetch(base + qWs, { method: 'POST', headers: { ...headers, [field]: '1' }, body: JSON.stringify({ mode: 'code' }) })).status, 403);
  }
  // POST without CSRF is refused (403).
  assert.equal((await fetch(base + qWs, { method: 'POST', headers: { cookie: headers.cookie, 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'code' }) })).status, 403);
  // Non-owner sessions (preview, agent) are refused (403).
  for (const extra of [{ browserPreview: true }, { agentSession: true }]) {
    const s = auth.createSession(extra);
    const c = auth.getCsrfTokenForSessionToken(s);
    assert.equal((await fetch(base + qWs, { method: 'POST', headers: { cookie: `cr_session=${s}`, [auth.AUTH_CSRF_HEADER]: c, 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'code' }) })).status, 403);
  }

  // Create session as owner.
  const createdRes = await fetch(base + qWs, { method: 'POST', headers, body: JSON.stringify({ mode: 'code' }) });
  assert.equal(createdRes.status, 200);
  assert.equal(createdRes.headers.get('cache-control'), 'no-store');
  assert.equal(createdRes.headers.get('x-content-type-options'), 'nosniff');
  const { session } = await createdRes.json();

  // GET works without CSRF for owner, returns 404 for another workspace.
  const getOk = await fetch(`${base}/${session.id}${qWs}`, { headers: { cookie: headers.cookie } });
  assert.equal(getOk.status, 200);
  assert.equal((await fetch(`${base}/${session.id}${qOther}`, { headers: { cookie: headers.cookie } })).status, 404);
  assert.equal((await fetch(`${base}/${session.id}/pair${qOther}`, { method: 'POST', headers, body: JSON.stringify({ host: '192.168.1.50', pairPort: 37123, code: '123456' }) })).status, 404);
  assert.equal((await fetch(`${base}/${session.id}${qOther}`, { method: 'DELETE', headers })).status, 404);

  // DELETE without CSRF -> 403; with CSRF -> 200.
  assert.equal((await fetch(`${base}/${session.id}${qWs}`, { method: 'DELETE', headers: { cookie: headers.cookie } })).status, 403);
  assert.equal((await fetch(`${base}/${session.id}${qWs}`, { method: 'DELETE', headers })).status, 200);
  assert.equal((await fetch(`${base}/${session.id}${qWs}`, { headers: { cookie: headers.cookie } })).status, 404);
});

test('parseMdnsServices handles IPv4, IPv6 and trailing dot', () => {
  const out = parseMdnsServices([
    'List of discovered mdns services',
    'cretli-12345678\t_adb-tls-pairing._tcp.\t192.168.1.50:37123',
    'adb-abc\t_adb-tls-connect._tcp\t[fd00::1]:41234',
  ].join('\n'));
  assert.deepEqual(out, [
    { name: 'cretli-12345678', type: '_adb-tls-pairing._tcp', host: '192.168.1.50', port: 37123 },
    { name: 'adb-abc', type: '_adb-tls-connect._tcp', host: 'fd00::1', port: 41234 },
  ]);
  // Smoke check QR SVG round-trip for a known payload (includes BCH format + RS syndrome checks).
  const svg = renderQrSvg('WIFI:T:ADB;S:cretli-abcd1234;P:AbCdEf123456;;');
  assert.equal(decodeQrFromSvg(svg), 'WIFI:T:ADB;S:cretli-abcd1234;P:AbCdEf123456;;');
});

test('SOL-F1: deferred withDeviceSlot + cancel prevents queued tcpip/disconnect and defers lease release until settled', async () => {
  let releaseBlocker;
  let holdSlotPromise;
  const blocker = new Promise((resolve) => { releaseBlocker = resolve; });
  const baseLeases = createDeviceLeaseManager();
  let tcpipQueued;
  const tcpipQueuedPromise = new Promise((r) => { tcpipQueued = r; });

  // Wrap withDeviceSlot to block the connectSerial slot right after pairing acquires leases.
  const wrappedLeases = {
    ...baseLeases,
    withDeviceSlot(serial, fn) {
      if (serial === '192.168.1.50:41234' && baseLeases.list().some((l) => l.ownerType === 'pairing')) {
        // A running slot blocks lease acquisition, so occupy it only after the group is leased.
        holdSlotPromise = baseLeases.withDeviceSlot(serial, () => blocker);
        const p = baseLeases.withDeviceSlot(serial, fn);
        tcpipQueued();
        return p;
      }
      return baseLeases.withDeviceSlot(serial, fn);
    },
  };

  const h = createHarness({ leases: wrappedLeases });

  const created = await h.pairing.create({ mode: 'code', workspace: WS });
  const pairPromise = h.pairing.pair(
    created.session.id,
    { host: '192.168.1.50', pairPort: 37123, code: '123456', connectPort: 41234 },
    { workspace: WS },
  );

  await tcpipQueuedPromise;
  assert.equal(baseLeases.holds('192.168.1.50:41234', `pairing:${created.session.id}`), true);

  // Cancel while tcpip is queued in withDeviceSlot.
  h.pairing.cancel(created.session.id, { workspace: WS });
  // Lease release is deferred until the in-flight operation settles, so a foreign owner cannot take it yet.
  assert.throws(() => baseLeases.acquire('192.168.1.50:41234', 'live:intruder', { ttlMs: 60_000 }), { code: 'device-busy' });

  // Unblock the slot and let the queued callback run.
  releaseBlocker();
  await holdSlotPromise;
  await pairPromise;

  // Queued tcpip/connect-5555/disconnect must NOT have executed, and all pairing leases are now released.
  assert.equal(h.calls.some((c) => c.args.includes('tcpip')), false);
  assert.equal(h.calls.some((c) => c.args[0] === 'disconnect'), false);
  assert.equal(h.calls.some((c) => c.args[0] === 'connect' && c.args[1] === '192.168.1.50:5555'), false);
  assert.equal(h.store.list().length, 0);
  assert.equal(baseLeases.list().length, 0);
  // Foreign owner can now acquire cleanly.
  assert.ok(baseLeases.acquire('192.168.1.50:41234', 'live:after-cancel', { ttlMs: 60_000 }));
});

test('SOL-F1: cancel during readModel aborts before devices.create and devices.update', async () => {
  // 1) New device branch: cancel while awaiting readModel -> no devices.create.
  let modelReached;
  let releaseModel;
  const modelReachedP = new Promise((r) => { modelReached = r; });
  const h1 = createHarness({
    onRunner: async (_bin, args) => {
      if (args[0] === '-s' && args[4] === 'ro.product.model') {
        modelReached();
        await new Promise((r) => { releaseModel = r; });
        return Buffer.from('Pixel 9\n');
      }
      return undefined;
    },
  });
  const s1 = await h1.pairing.create({ mode: 'code', workspace: WS });
  const p1 = h1.pairing.pair(s1.session.id, { host: '192.168.1.50', pairPort: 37123, code: '123456', connectPort: 41234 }, { workspace: WS });
  await modelReachedP;
  h1.pairing.cancel(s1.session.id, { workspace: WS });
  releaseModel();
  await p1;
  assert.equal(h1.store.list().length, 0);
  assert.equal(h1.leases.list().length, 0);

  // 2) Existing device with empty name branch: cancel while awaiting readModel -> no devices.update.
  let modelReached2;
  let releaseModel2;
  const modelReachedP2 = new Promise((r) => { modelReached2 = r; });
  const h2 = createHarness({
    onRunner: async (_bin, args) => {
      if (args[0] === '-s' && args[4] === 'ro.product.model') {
        modelReached2();
        await new Promise((r) => { releaseModel2 = r; });
        return Buffer.from('Pixel 9 Pro\n');
      }
      return undefined;
    },
  });
  const existing = h2.devices.create({
    name: 'Placeholder', platform: 'android', kind: 'adb-wifi', host: '192.168.1.50', port: 5555,
    serial: '192.168.1.50:5555', workspace: WS, testPool: false, personal: true,
  }).device;
  // Simulate an existing entry with empty name to exercise the readModel -> devices.update branch.
  const origList = h2.devices.store.list.bind(h2.devices.store);
  h2.devices.store.list = () => origList().map((d) => (d.id === existing.id ? { ...d, name: '' } : d));
  const origUpdate = h2.devices.update.bind(h2.devices);
  let updateCalls = 0;
  h2.devices.update = (...a) => { updateCalls++; return origUpdate(...a); };

  const s2 = await h2.pairing.create({ mode: 'code', workspace: WS });
  const p2 = h2.pairing.pair(s2.session.id, { host: '192.168.1.50', pairPort: 37123, code: '123456', connectPort: 41234 }, { workspace: WS });
  await modelReachedP2;
  h2.pairing.cancel(s2.session.id, { workspace: WS });
  releaseModel2();
  await p2;
  assert.equal(updateCalls, 0);
  assert.equal(h2.store.get(existing.id).name, 'Placeholder');
  assert.equal(h2.leases.list().length, 0);
});

test('OPUS-F2: cancel while holding pairing leases during switching-tcp releases all leases and stops further adb side effects', async () => {
  let tcpipStarted;
  let releaseTcpip;
  const tcpipStartedP = new Promise((r) => { tcpipStarted = r; });
  const h = createHarness({
    onRunner: async (_bin, args) => {
      if (args[0] === '-s' && args[2] === 'tcpip') {
        tcpipStarted();
        await new Promise((r) => { releaseTcpip = r; });
        return Buffer.from('restarting in TCP mode port: 5555\n');
      }
      return undefined;
    },
  });

  const created = await h.pairing.create({ mode: 'code', workspace: WS });
  const pairP = h.pairing.pair(
    created.session.id,
    { host: '192.168.1.50', pairPort: 37123, code: '123456', connectPort: 41234 },
    { workspace: WS },
  );

  await tcpipStartedP;
  const owner = `pairing:${created.session.id}`;
  assert.equal(h.leases.holds('192.168.1.50:41234', owner), true);
  assert.equal(h.leases.holds('192.168.1.50:5555', owner), true);
  assert.equal(h.pairing.get(created.session.id, { workspace: WS }).state, 'switching-tcp');

  h.pairing.cancel(created.session.id, { workspace: WS });
  releaseTcpip();
  await pairP;

  assert.equal(h.leases.list().length, 0);
  assert.equal(h.calls.some((c) => c.args[0] === 'connect' && c.args[1] === '192.168.1.50:5555'), false);
  assert.equal(h.calls.some((c) => c.args[0] === 'disconnect'), false);
  assert.equal(h.store.list().length, 0);
});

test('SOL-F2: foreign lease acquired on ambiguous alias during readHardwareSerial aborts with device-busy and zero tcpip/disconnect', async () => {
  const alias = 'adb-R5CX888._adb-tls-connect._tcp';
  // Case 1: foreign lease acquired during the alias's own failing readHardwareSerial.
  const leases1 = createDeviceLeaseManager();
  const h1 = createHarness({
    leases: leases1,
    activeSerials: [alias],
    hwSerialByTransport: { '192.168.1.50:41234': 'R5CX888' },
    onRunner: async (_bin, args) => {
      if (args[0] === '-s' && args[1] === alias && args[4] === 'ro.serialno') {
        leases1.acquire(alias, 'live:late-owner', { ttlMs: 60_000 });
        return Buffer.from('\n');
      }
      if (args[0] === '-s' && args[1] === alias && args[4] === 'ro.boot.serialno') {
        return Buffer.from('\n');
      }
      return undefined;
    },
  });
  const s1 = await h1.pairing.create({ mode: 'code', workspace: WS });
  const r1 = await h1.pairing.pair(s1.session.id, { host: '192.168.1.50', pairPort: 37123, code: '123456', connectPort: 41234 }, { workspace: WS });
  assert.equal(r1.state, 'failed');
  assert.equal(r1.errorCode, 'device-busy');
  assert.ok(r1.warnings.includes('ambiguous-device-identity'));
  assert.equal(h1.calls.some((c) => c.args.includes('tcpip') || c.args[0] === 'disconnect'), false);
  assert.equal(leases1.holds(alias, 'live:late-owner'), true);
  assert.equal(leases1.list().filter((l) => l.ownerType === 'pairing').length, 0);

  // Case 2: alias1 probe fails while unleased, then foreign lease is acquired on alias1 during alias2's probe.
  const alias1 = 'adb-UNREADABLE._adb-tls-connect._tcp';
  const alias2 = 'adb-OTHER._adb-tls-connect._tcp';
  const leases2 = createDeviceLeaseManager();
  const h2 = createHarness({
    leases: leases2,
    activeSerials: [alias1, alias2],
    hwSerialByTransport: { '192.168.1.50:41234': 'R5CX888', [alias1]: '', [alias2]: 'DIFFERENT-HW' },
    onRunner: async (_bin, args) => {
      if (args[0] === '-s' && args[1] === alias2 && args[4] === 'ro.serialno') {
        leases2.acquire(alias1, 'live:late-owner-2', { ttlMs: 60_000 });
      }
      return undefined;
    },
  });
  const s2 = await h2.pairing.create({ mode: 'code', workspace: WS });
  const r2 = await h2.pairing.pair(s2.session.id, { host: '192.168.1.50', pairPort: 37123, code: '123456', connectPort: 41234 }, { workspace: WS });
  assert.equal(r2.state, 'failed');
  assert.equal(r2.errorCode, 'device-busy');
  assert.ok(r2.warnings.includes('ambiguous-device-identity'));
  assert.equal(h2.calls.some((c) => c.args.includes('tcpip') || c.args[0] === 'disconnect'), false);
  assert.equal(leases2.holds(alias1, 'live:late-owner-2'), true);
});

test('SOL-F3: terminal sessions are pruned after grace period and capped per workspace', async () => {
  const clock = createFakeClock();
  const h = createHarness({ clock, terminalRetentionMs: 60_000, maxTerminalPerWorkspace: 3 });

  // 1) Finished (`done`) session stays readable during grace period, then pruned after 60s.
  const created = await h.pairing.create({ mode: 'code', workspace: WS });
  const done = await h.pairing.pair(created.session.id, { host: '192.168.1.50', pairPort: 37123, code: '123456', connectPort: 41234 }, { workspace: WS });
  assert.equal(done.state, 'done');
  clock.setTime(clock.now() + 30_000);
  assert.equal(h.pairing.get(created.session.id, { workspace: WS }).state, 'done');
  clock.setTime(clock.now() + 30_000);
  assert.throws(() => h.pairing.get(created.session.id, { workspace: WS }), { code: 'pairing-session-not-found', status: 404 });

  // 2) Immediate `mdns-unavailable` terminal sessions are capped per workspace.
  const hCap = createHarness({ clock, mdnsCheckFail: true, terminalRetentionMs: 60_000, maxTerminalPerWorkspace: 3 });
  const ids = [];
  for (let i = 0; i < 5; i++) {
    clock.setTime(clock.now() + 10);
    const res = await hCap.pairing.create({ mode: 'qr', workspace: WS });
    assert.equal(res.session.errorCode, 'mdns-unavailable');
    ids.push(res.session.id);
  }
  assert.throws(() => hCap.pairing.get(ids[0], { workspace: WS }), { code: 'pairing-session-not-found', status: 404 });
  assert.throws(() => hCap.pairing.get(ids[1], { workspace: WS }), { code: 'pairing-session-not-found', status: 404 });
  for (const id of ids.slice(2)) {
    assert.equal(hCap.pairing.get(id, { workspace: WS }).errorCode, 'mdns-unavailable');
  }
});

test('OPUS-F5: unexpected exception in connectAndFinish marks session failed(internal-error) and releases leases in code and QR modes', async () => {
  // 1) Code mode: devices.create throws an unexpected IO error.
  const h1 = createHarness();
  h1.devices.create = () => { throw new Error('EACCES: /private/secret/devices.json'); };
  const s1 = await h1.pairing.create({ mode: 'code', workspace: WS });
  const r1 = await h1.pairing.pair(s1.session.id, { host: '192.168.1.50', pairPort: 37123, code: '123456', connectPort: 41234 }, { workspace: WS });
  assert.equal(r1.state, 'failed');
  assert.equal(r1.errorCode, 'internal-error');
  assert.equal(JSON.stringify(r1).includes('EACCES'), false);
  assert.equal(h1.leases.list().length, 0);

  // 2) QR mode: devices.create throws during background poll -> not swallowed, transitions to failed(internal-error).
  const clock = createFakeClock();
  const h2 = createHarness({ clock });
  h2.devices.create = () => { throw new Error('ENOSPC: disk full'); };
  const s2 = await h2.pairing.create({ mode: 'qr', workspace: WS });
  h2.state.mdnsServicesOutput = [
    'List of discovered mdns services',
    `${s2.session.qrServiceName}\t_adb-tls-pairing._tcp\t192.168.1.60:38001`,
    'adb-R5CX123-abc\t_adb-tls-connect._tcp\t192.168.1.60:42001',
  ].join('\n');
  await clock.advance(1000);
  const r2 = h2.pairing.get(s2.session.id, { workspace: WS });
  assert.equal(r2.state, 'failed');
  assert.equal(r2.errorCode, 'internal-error');
  assert.equal(JSON.stringify(r2).includes('ENOSPC'), false);
  assert.equal(h2.pairing._hasSecret(s2.session.id), false);
  assert.equal(h2.leases.list().length, 0);
});

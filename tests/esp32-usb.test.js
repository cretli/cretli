import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Esp32SerialSession } from '../app_front/features/devices/esp32UsbProtocol.js';
import { Esp32UsbDiagnostics, esp32BootDiagnostic } from '../app_front/features/devices/esp32UsbDiagnostics.js';
import { createOtaStore } from '../lib/esp32-ota/store.js';
import os from 'node:os';
import path from 'node:path';

test('serial provisioning matches response ids, ignores boot noise and never leaves a command pending after disconnect', async () => {
  let stream, written = '';
  const port = { open: async () => {}, setSignals: async () => {}, close: async () => {}, readable: new ReadableStream({ start(c) { stream = c; } }), writable: new WritableStream({ write(chunk) { written += new TextDecoder().decode(chunk); } }) };
  const session = new Esp32SerialSession(port);
  await session.open();
  const request = session.command('configure', { password: 'only-on-usb' });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(JSON.parse(written).password, 'only-on-usb');
  stream.enqueue(new TextEncoder().encode('boot noise\n{"ok":true,"requestId":"old"}\n{"ok":true,"request'));
  stream.enqueue(new TextEncoder().encode('Id":"1","host":"192.168.1.50"}\n'));
  assert.equal((await request).host, '192.168.1.50');
  await assert.rejects(session.command('info', {}, 5), /timeout/);
  const pending = assert.rejects(session.command('info'), /disconnected/);
  await session.close(); await pending;
  assert.equal(session.pending.size, 0);
});

test('USB enrollment updates the same hardware within its workspace, with private token replacement', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'esp32-usb-'));
  try {
    const store = createOtaStore({ file: path.join(dir, 'state.json') });
    const input = { name: 'Printer bridge', host: '192.168.1.50', token: 'test-token-123456789012345', hardwareId: 'aabbccddeeff' };
    const first = store.create(input, 'a');
    const next = store.create({ ...input, host: '192.168.1.51', token: 'replacement-token-1234567890' }, 'a');
    assert.equal(first.id, next.id); assert.equal(store.list('a').length, 1); assert.equal(next.token, undefined);
    assert.notEqual(store.create(input, 'b').id, first.id);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

for (const mode of ['acknowledged', 'lost-ack', 'different-receipt', 'legacy']) {
  test(`configuration write recovery: ${mode}, never repeats the write`, async () => {
    let controller, receipt = '', probes = 0;
    const requests = [], diagnostics = new Esp32UsbDiagnostics();
    const port = { open: async () => {}, setSignals: async () => {}, close: async () => {},
      readable: new ReadableStream({ start(c) { controller = c; } }),
      writable: new WritableStream({ write(bytes) {
        const request = JSON.parse(new TextDecoder().decode(bytes)); requests.push(request);
        if (request.cmd === 'configure') {
          receipt = request.configurationId;
          if (mode !== 'acknowledged') return;
        } else if (++probes === 1) return; // transient missing read after reconnect
        controller.enqueue(new TextEncoder().encode(`${JSON.stringify({ requestId: request.requestId, ok: true, protocol: 'cretli-usb-v1', board: 'esp32', configured: true, configurationId: mode === 'different-receipt' ? 'f'.repeat(32) : receipt, host: '192.168.1.50' })}\n`));
      } }),
    };
    const session = new Esp32SerialSession(port, { onDiagnostic: (event) => diagnostics.add(event) });
    await session.open();
    const operation = session.configure({ ssid: 'private-ssid', password: 'private-password', token: 'private-token' }, { receipts: mode !== 'legacy', commandTimeout: 5, probeTimeout: 5, recoveryTimeout: 35, wait: async () => { await new Promise((r) => setTimeout(r, 1)); } });
    if (mode === 'different-receipt' || mode === 'legacy') await assert.rejects(operation, /usb-configuration-unconfirmed/);
    else assert.equal((await operation).host, '192.168.1.50');
    assert.equal(requests.filter((request) => request.cmd === 'configure').length, 1);
    assert.equal(requests.filter((request) => request.cmd === 'scan-printers').length, 0);
    if (mode === 'lost-ack') { assert.ok(probes >= 2); assert.match(diagnostics.text(), /configuration-confirmed/); }
    if (mode === 'legacy') assert.equal(probes, 0);
    for (const secret of ['private-ssid', 'private-password', 'private-token', receipt]) if (secret) assert.ok(!diagnostics.text().includes(secret));
    await session.close();
  });
}

test('USB flashing uses the bundled offsets, rejects incompatible chips before writing and releases the port on failure', async () => {
  const { flashStarter } = await import('../app_front/features/devices/esp32Flasher.js');
  let chip = 'ESP32-C3', writes = 0, closed = 0, closeFails = false;
  class FakeTransport { async disconnect() { closed++; if (closeFails) throw new Error('cleanup-failed'); } }
  class FakeLoader {
    constructor() { this.chip = { CHIP_NAME: chip }; }
    async main() {}
    async readFlashId() { return 0x1640ef; }
    async writeFlash(options) {
      writes++;
      assert.equal(options.eraseAll, false);
      assert.deepEqual(options.fileArray.map((p) => p.address), [0x1000, 0x8000, 0xe000, 0x10000]);
      throw new Error('usb-unplugged');
    }
  }
  const deps = { Loader: FakeLoader, SerialTransport: FakeTransport };
  const release = { parts: [0x1000, 0x8000, 0xe000, 0x10000].map((address) => ({ address, data: new Uint8Array([1, 2, 3]) })) };
  await assert.rejects(flashStarter({}, release, () => {}, () => {}, deps), /original-esp32/);
  assert.equal(writes, 0); assert.equal(closed, 1);
  chip = 'ESP32'; closeFails = true;
  await assert.rejects(flashStarter({}, release, () => {}, () => {}, deps), /usb-unplugged/);
  assert.equal(writes, 1); assert.equal(closed, 2);
});

test('reset pulses EN with BOOT released, unlike the installed loader hard_reset', async () => {
  const { HardReset } = await import('esptool-js');
  const { resetEsp32Application } = await import('../app_front/features/devices/esp32UsbProtocol.js');
  const signals = [];
  await new HardReset({ setRTS: async (value) => signals.push({ requestToSend: value }) }).reset();
  assert.equal(signals.some((s) => s.requestToSend === true), false);
  signals.length = 0;
  await resetEsp32Application({ setSignals: async (value) => signals.push(value) }, async () => {});
  assert.deepEqual(signals, [{ dataTerminalReady: false, requestToSend: true }, { dataTerminalReady: false, requestToSend: false }]);
});

function bootablePort({ running = false, silent = false } = {}) {
  let controller, held = false;
  const state = { running, opens: 0, closes: 0, resets: 0, commands: [] };
  const port = {
    async open() {
      state.opens++;
      this.readable = new ReadableStream({ start(c) { controller = c; } });
      this.writable = new WritableStream({ write(bytes) {
        const req = JSON.parse(new TextDecoder().decode(bytes)); state.commands.push(req.cmd);
        if (!state.running || silent) return;
        controller.enqueue(new TextEncoder().encode(`${JSON.stringify({ ok: true, requestId: req.requestId, protocol: 'cretli-usb-v1', board: 'esp32' })}\n`));
      } });
    },
    async setSignals({ dataTerminalReady, requestToSend }) {
      assert.equal(dataTerminalReady, false);
      if (requestToSend) held = true;
      else if (held) { held = false; state.running = true; state.resets++; }
    },
    async close() { state.closes++; },
  };
  return { port, state };
}

test('USB diagnostics retain delayed panic details and fresh reset reason without configuration data', async () => {
  let controller, crashed = false;
  const diagnostics = new Esp32UsbDiagnostics();
  const port = { open: async () => {}, setSignals: async () => {}, close: async () => {},
    readable: new ReadableStream({ start(c) { controller = c; } }),
    writable: new WritableStream({ write(bytes) {
      const req = JSON.parse(new TextDecoder().decode(bytes));
      if (req.cmd === 'scan-printers') {
        crashed = true;
        controller.enqueue(new TextEncoder().encode('{"event":"boot"}\n'));
        setTimeout(() => controller.enqueue(new TextEncoder().encode('ESP_ERROR_CHECK failed: ESP_ERR_INVALID_STATE secret-not-retained\nBacktrace: 0x40081234:0x3ffc1234\n')), 30);
      } else controller.enqueue(new TextEncoder().encode(`${JSON.stringify({ ok: true, requestId: req.requestId, protocol: 'cretli-usb-v1', board: 'esp32', version: '0.2.1', resetReason: crashed ? 4 : 1, ssid: 'private-network', password: 'private-password', token: 'private-token' })}\n`));
    } }),
  };
  const session = new Esp32SerialSession(port, { onDiagnostic: (event) => diagnostics.add(event) });
  await session.open(); await session.identify();
  await assert.rejects(session.command('scan-printers'), /usb-board-restarted/);
  assert.equal((await session.collectFaultDiagnostics()).resetReason, 4);
  assert.equal(session.lastFault, 'usb-board-crashed');
  const report = diagnostics.text();
  assert.match(report, /ESP_ERR_INVALID_STATE/); assert.match(report, /0x40081234/); assert.match(report, /"version": "0.2.1"/);
  for (const secret of ['private-network', 'private-password', 'private-token', 'secret-not-retained']) assert.ok(!report.includes(secret));
  await session.close();
});

test('diagnostic reports are bounded and ignore unrecognized raw data', () => {
  const diagnostics = new Esp32UsbDiagnostics();
  for (let i = 0; i < 500; i++) diagnostics.add({ type: 'command-start', command: 'configure', password: 'hidden', ssid: 'hidden', token: 'hidden' });
  diagnostics.add({ type: 'raw', text: 'private text' });
  assert.equal(diagnostics.entries.length, 120);
  assert.ok(!diagnostics.text().includes('hidden')); assert.ok(!diagnostics.text().includes('private text'));
  assert.equal(esp32BootDiagnostic('arbitrary UART text with private data'), null);
  assert.equal(esp32BootDiagnostic('rst:0xf (RTCWDT_BROWN_OUT_RESET)').code, 'usb-board-brownout');
});

test('a burst of repeated boot messages preserves the beginning of the diagnostic report', () => {
  let now = 0;
  const diagnostics = new Esp32UsbDiagnostics(() => now++);
  diagnostics.add({ type: 'port-open' });
  for (let i = 0; i < 300; i++) diagnostics.add({ type: 'board-message', code: 'usb-board-restarted', marker: 'boot' });
  diagnostics.add({ type: 'command-start', command: 'scan-printers' });
  assert.equal(diagnostics.entries.length, 3);
  assert.equal(diagnostics.entries[0].type, 'port-open');
  assert.equal(diagnostics.entries[1].repetitions, 300);
  assert.equal(diagnostics.entries[1].lastMs, 301);
});

test('Bluetooth stage survives boot diagnostics even before the firmware can answer info', async () => {
  let controller;
  const diagnostics = new Esp32UsbDiagnostics();
  const port = { open: async () => {}, setSignals: async () => {}, close: async () => {},
    readable: new ReadableStream({ start(c) { controller = c; } }),
    writable: new WritableStream({ write() {
      controller.enqueue(new TextEncoder().encode(`${JSON.stringify({ event: 'ble-diagnostic', phase: 'controller-init', error: 257, freeHeap: 120000, largestBlock: 50000, token: 'hidden' })}\n`));
      controller.enqueue(new TextEncoder().encode(`${JSON.stringify({ event: 'boot', version: '0.2.2', resetReason: 4, bleDiagnostics: { previousPhase: 'controller-init', previousError: 257, previousFreeHeap: 120000, previousLargestBlock: 50000, password: 'hidden' } })}\n`));
    } }),
  };
  const session = new Esp32SerialSession(port, { onDiagnostic: (event) => diagnostics.add(event) });
  await session.open();
  await assert.rejects(session.command('scan-printers'), /usb-board-restarted/);
  const report = diagnostics.text();
  assert.match(report, /"previousPhase": "controller-init"/);
  assert.match(report, /"previousError": 257/);
  assert.match(report, /"version": "0.2.2"/);
  assert.ok(!report.includes('hidden')); assert.ok(!report.includes('password')); assert.ok(!report.includes('token'));
  await session.close();
});

test('post-restart diagnostics wait for readiness without resetting or repeating the scan', async () => {
  let controller, probes = 0;
  const { port } = bootablePort();
  port.open = async function () {
    this.readable = new ReadableStream({ start(c) { controller = c; } });
    this.writable = new WritableStream({ write(bytes) {
      const req = JSON.parse(new TextDecoder().decode(bytes));
      assert.equal(req.cmd, 'info');
      if (++probes < 3) return;
      controller.enqueue(new TextEncoder().encode(`${JSON.stringify({ requestId: req.requestId, ok: true, protocol: 'cretli-usb-v1', board: 'esp32', resetReason: 4 })}\n`));
    } });
  };
  // open() deasserts lines once; no further modem operations are allowed.
  let opening = true;
  port.setSignals = async () => { assert.ok(opening, 'diagnostics must not reset the board'); };
  const session = new Esp32SerialSession(port); await session.open(); opening = false;
  session.lastFault = 'usb-board-restarted';
  assert.equal((await session.collectFaultDiagnostics({ timeout: 200, probeTimeout: 5, wait: async () => {} })).resetReason, 4);
  assert.equal(probes, 3); assert.equal(session.lastFault, 'usb-board-crashed');
  await session.close();
});

test('the flash-to-configuration handoff leaves the RAM flasher and identifies the application', async () => {
  const { flashStarter } = await import('../app_front/features/devices/esp32Flasher.js');
  const { port, state } = bootablePort(); let writes = 0;
  class FakeTransport { async disconnect() {} }
  class FakeLoader {
    constructor() { this.chip = { CHIP_NAME: 'ESP32' }; }
    async main() { state.running = false; }
    async readFlashId() { return 0x1640ef; }
    async writeFlash() { writes++; }
  }
  await flashStarter(port, { parts: [] }, () => {}, () => {}, { Loader: FakeLoader, SerialTransport: FakeTransport });
  assert.equal(state.resets, 1);
  const session = new Esp32SerialSession(port);
  await session.open();
  assert.equal((await session.identify({ timeout: 100, probeTimeout: 10 })).protocol, 'cretli-usb-v1');
  await session.close(); assert.equal(writes, 1);
});

test('read-only identification resets a stuck bootloader once and retries a lost first response', async () => {
  const { port, state } = bootablePort();
  const session = new Esp32SerialSession(port); await session.open();
  const info = await session.identify({ timeout: 100, probeTimeout: 5, wait: async () => {} });
  assert.equal(info.board, 'esp32'); assert.equal(state.resets, 1);
  assert.deepEqual(state.commands, ['info', 'info']);
  await session.close();
});

test('reset or USB close errors after a completed flash still allow configuration recovery', async () => {
  const { flashStarter } = await import('../app_front/features/devices/esp32Flasher.js');
  let activeTransport, writes = 0;
  class FakeTransport { async disconnect() { throw new Error('port-reenumerated'); } }
  class FakeLoader {
    constructor() { this.chip = { CHIP_NAME: 'ESP32' }; }
    async main() {}
    async readFlashId() { return 0x1640ef; }
    async writeFlash() { writes++; }
  }
  await flashStarter({}, { parts: [] }, () => {}, (value) => { activeTransport = value; }, {
    Loader: FakeLoader, SerialTransport: FakeTransport, reset: async () => { throw new Error('port-reenumerated'); },
  });
  assert.equal(writes, 1); assert.equal(activeTransport, null);
});

test('an unresponsive application returns a bounded timeout and releases USB for another attempt', async () => {
  const { port, state } = bootablePort({ silent: true });
  const session = new Esp32SerialSession(port); await session.open();
  await assert.rejects(session.identify({ timeout: 20, probeTimeout: 5, wait: async () => {} }), /usb-command-timeout/);
  await session.close();
  assert.equal(state.resets, 1); assert.equal(state.closes, 1); assert.equal(session.pending.size, 0);
});

test('scan progress never completes a command and forwards only recognized phase metadata', async () => {
  let controller;
  const events = [];
  const port = { open: async () => {}, setSignals: async () => {}, close: async () => {},
    readable: new ReadableStream({ start(c) { controller = c; } }),
    writable: new WritableStream({ write(bytes) {
      const req = JSON.parse(new TextDecoder().decode(bytes));
      controller.enqueue(new TextEncoder().encode(`${JSON.stringify({ event: 'scan-progress', phase: 'initializing', requestId: req.requestId, ok: true, password: 'never-forward-this' })}\n`));
      controller.enqueue(new TextEncoder().encode(`${JSON.stringify({ event: 'scan-progress', phase: 'scanning' })}\n`));
      controller.enqueue(new TextEncoder().encode(`${JSON.stringify({ ok: true, requestId: req.requestId, printers: [{ name: 'Guru Meditation Error' }], seen: 3 })}\n`));
    } }),
  };
  const session = new Esp32SerialSession(port, { onEvent: (event) => events.push(event) });
  await session.open();
  assert.deepEqual((await session.command('scan-printers')).printers, [{ name: 'Guru Meditation Error' }]);
  assert.equal(session.lastFault, undefined);
  assert.deepEqual(events, [{ event: 'scan-progress', phase: 'initializing' }, { event: 'scan-progress', phase: 'scanning' }]);
  await session.close();
});

for (const [line, code] of [
  ['Brownout detector was triggered', 'usb-board-brownout'],
  ['Guru Meditation Error: Core 1 panic', 'usb-board-crashed'],
  ['rst:0x8 (TG1WDT_SYS_RESET)', 'usb-board-watchdog'],
  ['{"event":"boot"}', 'usb-board-restarted'],
]) {
  test(`scan reports ${code} immediately instead of waiting for the USB timeout`, async () => {
    let controller;
    const port = { open: async () => {}, setSignals: async () => {}, close: async () => {},
      readable: new ReadableStream({ start(c) { controller = c; } }),
      writable: new WritableStream({ write() { controller.enqueue(new TextEncoder().encode(line + '\n')); } }),
    };
    const session = new Esp32SerialSession(port); await session.open();
    await assert.rejects(session.command('scan-printers', {}, 25000), new RegExp(code));
    assert.equal(session.pending.size, 0);
    assert.equal(session.lastFault, code);
    await session.close();
  });
}

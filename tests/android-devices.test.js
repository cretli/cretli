import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDeviceLeaseManager } from '../lib/android/device-lease.js';
import { createAndroidService, parseAndroidDevices, runAdb, MAX_SCREENSHOT_BYTES } from '../lib/android/adb.js';

const serial = '127.0.0.1:38101';
const listing = Buffer.from(`List of devices attached\n${serial} device model:Test_Phone\nusb123 device model:Pixel_9\noff offline\nno unauthorized\n-bad device\n`);
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHfoAAAAASUVORK5CYII=', 'base64');

test('discovery exposes only authorized devices and bounded model labels', () => {
  assert.deepEqual(parseAndroidDevices(listing), [{ serial, model: 'Test Phone' }, { serial: 'usb123', model: 'Pixel 9' }]);
});

test('capture checks current authorization and uses fixed binary argv and limits', async () => {
  const calls = [];
  const service = createAndroidService({ getAdbPath: () => '/sdk/adb', runner: async (...args) => { calls.push(args); return args[1][0] === 'devices' ? listing : png; } });
  assert.equal((await service.list()).length, 2);
  assert.deepEqual(await service.screenshot(serial), png);
  assert.deepEqual(calls.map((c) => c[1]), [['devices', '-l'], ['devices', '-l'], ['-s', serial, 'exec-out', 'screencap', '-p']]);
  assert.equal(calls[2][2].maxBuffer, MAX_SCREENSHOT_BYTES);
  assert.equal(calls[2][2].timeout, 15000);
  for (const value of ['-s', 'x;id', 'x\ny', '../device', '', ['usb123'], 'a'.repeat(129)]) {
    const count = calls.length;
    await assert.rejects(service.screenshot(value), { code: 'invalid-serial' });
    assert.equal(calls.length, count);
  }
  const count = calls.length;
  await assert.rejects(service.screenshot('unknown'), { code: 'device-not-active' });
  assert.equal(calls.length, count + 1);
});

test('capture rejects malformed/oversized screens and releases concurrency after errors', async () => {
  for (const bytes of [Buffer.from('not png'), Buffer.alloc(MAX_SCREENSHOT_BYTES + 1), (() => { const b = Buffer.from(png); b.writeUInt32BE(9000, 16); return b; })()]) {
    const service = createAndroidService({ runner: async (_file, args) => args[0] === 'devices' ? listing : bytes });
    await assert.rejects(service.screenshot(serial), { code: 'invalid-screenshot' });
    assert.equal((await service.list()).length, 2);
  }
  let release, inFlight = 0, peak = 0;
  const gate = new Promise((resolve) => { release = resolve; });
  const scheduler = createDeviceLeaseManager({ maxQueue: 1 });
  const service = createAndroidService({ scheduler, runner: async () => { inFlight++; peak = Math.max(peak, inFlight); await gate; inFlight--; return listing; } });
  // Eight run at once, the ninth waits in the bounded queue, the tenth is refused.
  const running = Array.from({ length: 9 }, () => service.list());
  await assert.rejects(service.list(), { code: 'android-busy', status: 429 });
  assert.deepEqual(scheduler.stats().queued, 1);
  release(); await Promise.all(running);
  assert.equal(peak, 8);
  assert.equal((await service.list()).length, 2);
});

test('real child runner maps missing binary, hard timeout and buffer overflow', async () => {
  await assert.rejects(runAdb('/nonexistent/cretli-test-adb', [], { timeout: 100, maxBuffer: 32 }), { code: 'adb-missing' });
  await assert.rejects(runAdb(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { timeout: 100, maxBuffer: 32 }), { code: 'adb-timeout' });
  await assert.rejects(runAdb(process.execPath, ['-e', 'process.stdout.write("x".repeat(10000))'], { timeout: 2000, maxBuffer: 32 }), { code: 'adb-output-too-large' });
  const echoed = await runAdb(process.execPath, ['-e', 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>process.stdout.write("got:"+d.trim()));'], { input: Buffer.from('654321\n'), timeout: 2000, maxBuffer: 1024 });
  assert.equal(echoed.toString('utf8'), 'got:654321');
});

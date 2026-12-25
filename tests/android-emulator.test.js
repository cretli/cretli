import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { createAndroidEmulatorService, resolveEmulatorPaths } from '../lib/android/emulator.js';

const SDK_ADB = '/sdk/platform-tools/adb';
const readyFs = { existsSync: () => true, accessSync: () => {} };
function child(pid = 1200) {
  const c = new EventEmitter(); c.pid = pid; c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.unref = () => {}; return c;
}
/** Fake ADB: `listing` is the `adb devices` output, `avdNames` maps serial -> AVD name. */
function fakeAdb({ listing = () => 'List of devices attached\n', avdNames = {}, calls = [], fail = () => false } = {}) {
  return async (_file, args) => {
    calls.push(args);
    if (fail(args)) throw Object.assign(new Error('adb-failed'), { code: 'adb-failed' });
    if (args[0] === 'devices') return Buffer.from(listing());
    if (args.includes('avd')) return Buffer.from(`${avdNames[args[1]] || ''}\nOK\n`);
    if (args.includes('sys.boot_completed')) return Buffer.from('1\n');
    if (args.includes('pm')) return Buffer.from('package:/system/framework/framework-res.apk\n');
    return Buffer.from('OK');
  };
}
function make(opts = {}) {
  return createAndroidEmulatorService({ env: { ANDROID_HOME: '/sdk' }, fsModule: readyFs, getAdbPath: () => SDK_ADB, platform: 'linux', adbRunner: fakeAdb(), runner: async () => 'one\ntwo\nok\n', findProcesses: () => [], ...opts });
}

test('resolves SDK and lists only valid AVD names', async () => {
  assert.equal(resolveEmulatorPaths({ ANDROID_SDK_ROOT: '/sdk' }).emulator, '/sdk/emulator/emulator');
  const service = make({ runner: async () => 'Pixel_9\ninvalid avd\n\n' });
  assert.deepEqual((await service.status()).avds, ['Pixel_9']);
});

test('parallel starts reserve the two slots and distinct ports before awaiting', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const children = [];
  const service = make({ runner: async () => { await gate; return 'one\ntwo\n'; }, spawn: (_file, args, opts) => { assert.equal(opts.shell, false); const c = child(2000 + children.length); children.push({ c, args }); return c; } });
  const a = service.start('one'), b = service.start('two');
  await assert.rejects(service.start('three'), { code: 'emulator-limit' });
  release();
  const started = await Promise.all([a, b]);
  assert.deepEqual(started.map(x => x.port).sort(), [5554, 5556]);
  assert.equal(children.length, 2);
  for (const { args } of children) {
    assert.ok(args.includes('-no-window'));
    assert.equal(args.filter(arg => arg === '-gpu').length, 1);
    assert.equal(args[args.indexOf('-gpu') + 1], 'swangle');
  }
});

test('two simultaneous requests for the same AVD spawn at most one emulator', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let spawned = 0;
  const service = make({ runner: async () => { await gate; return 'one\n'; }, spawn: () => { spawned++; return child(3000 + spawned); } });
  const results = Promise.allSettled([service.start('one'), service.start('one'), service.start('one')]);
  release();
  const settled = await results;
  assert.equal(spawned, 1);
  assert.equal(settled.filter(x => x.status === 'fulfilled').length, 1);
  assert.ok(settled.filter(x => x.status === 'rejected').every(x => x.reason.code === 'already-running'));
});

test('a failed start releases its AVD, slot and port for the next request', async () => {
  let avdsFail = true, spawned = [];
  const service = make({ runner: async () => { if (avdsFail) throw Object.assign(new Error('x'), { code: 'emulator-timeout' }); return 'one\n'; }, spawn: (_f, args) => { spawned.push(args); return child(4000); } });
  await assert.rejects(service.start('one'), { code: 'emulator-timeout' });
  avdsFail = false;
  const ok = await service.start('one');
  assert.equal(ok.port, 5554);
  assert.equal(spawned.length, 1);
  await assert.rejects(make({ runner: async () => 'one\n' }).start('missing'), { code: 'avd-not-found' });
});

test('start counts the union of ADB serials and booting managed emulators once', async () => {
  const children = [];
  let listing = 'List of devices attached\nemulator-5554 device\n';
  const service = make({ adbRunner: fakeAdb({ listing: () => listing }), runner: async () => 'one\ntwo\nthree\n', spawn: () => { const c = child(5000 + children.length); children.push(c); return c; } });
  // One external emulator + one of ours that is still booting (not in ADB yet) fills both slots.
  const mine = await service.start('one');
  assert.equal(mine.port, 5556);
  await assert.rejects(service.start('two'), { code: 'emulator-limit' });
  // Once our emulator shows up in ADB it is the same instance, not a third one.
  listing = 'List of devices attached\nemulator-5554 device\nemulator-5556 device\n';
  const status = await service.status();
  assert.equal(status.occupied, 2);
  await assert.rejects(service.start('two'), { code: 'emulator-limit' });
  assert.equal(children.length, 1);
});

test('start skips external ports and the instance limit counts offline transports', async () => {
  const spawned = [];
  const service = make({ adbRunner: fakeAdb({ listing: () => 'List of devices attached\nemulator-5554 device\n' }), runner: async () => 'new-avd\n', spawn: (_f, args) => { spawned.push(args); return child(9000); } });
  assert.equal((await service.start('new-avd')).port, 5556);
  const full = make({ adbRunner: fakeAdb({ listing: () => 'List of devices attached\nemulator-5554 device\nemulator-5556 offline\n' }), spawn: () => { throw new Error('must not spawn at external limit'); } });
  await assert.rejects(full.start('one'), { code: 'emulator-limit' });
});

test('ADB failure fails the start closed, releases the reservation and keeps status usable', async () => {
  let down = true, spawned = 0;
  const service = make({ adbRunner: fakeAdb({ fail: () => down }), spawn: () => { spawned++; return child(6000); } });
  await assert.rejects(service.start('one'), { code: 'adb-unavailable', status: 503 });
  assert.equal(spawned, 0);
  const status = await service.status();
  assert.deepEqual(status.adb, { available: false, code: 'adb-unavailable' });
  assert.equal(status.starting, 0);
  down = false;
  assert.equal((await service.start('one')).port, 5554);
});

test('system readiness: missing emulator binary or KVM refuses to start without spawning', async () => {
  const spawn = () => { throw new Error('must not spawn'); };
  await assert.rejects(make({ fsModule: { existsSync: () => false, accessSync: () => {} }, spawn }).start('one'), { code: 'emulator-missing' });
  await assert.rejects(make({ fsModule: { existsSync: () => true, accessSync: () => { throw Object.assign(Error(), { code: 'EACCES' }); } }, spawn }).start('one'), { code: 'kvm-denied' });
});

test('exited emulators free their slot and port before the next start without status()', async () => {
  const children = [];
  const service = make({ runner: async () => 'one\ntwo\nthree\n', spawn: () => { const c = child(7000 + children.length); children.push(c); return c; } });
  await service.start('one'); await service.start('two');
  await assert.rejects(service.start('three'), { code: 'emulator-limit' });
  children[0].emit('exit');
  const next = await service.start('three');
  assert.equal(next.port, 5554); // reused port of the exited instance
  const again = await service.start('one').catch(err => err);
  assert.equal(again.code, 'emulator-limit');
});

test('rejects invalid and duplicate AVDs; retains bounded logs; stop fallback signals owned PID only', async () => {
  const c = child(7654); let signalled = 0;
  const proc = { cmdline: ['/sdk/emulator/emulator', '-avd', 'ok', '-port', '5554'], startTicks: '100' };
  const service = make({ spawn: () => c, inspectProcess: pid => (pid === 7654 ? proc : null), adbRunner: fakeAdb({ fail: args => args.includes('kill') }), kill: (pid, signal) => { assert.equal(pid, 7654); assert.equal(signal, 'SIGTERM'); signalled++; } });
  await assert.rejects(service.start('../bad'), { code: 'invalid-avd' });
  const result = await service.start('ok');
  assert.equal(result.serial, 'emulator-5554');
  c.stderr.emit('data', 'x'.repeat(70000));
  assert.equal((await service.status({ includeAllManaged: true })).running[0].logs.length, 65536);
  await assert.rejects(service.start('ok'), { code: 'already-running' });
  await service.stop(result.serial); assert.equal(signalled, 1);
  await assert.rejects(service.stop('usb123'), { code: 'invalid-serial' });
});

test('stop never touches an external or manually started emulator, whatever its serial', async () => {
  const calls = [];
  const service = make({ adbRunner: fakeAdb({ calls, listing: () => 'List of devices attached\nemulator-5554 device\n' }), kill: () => { throw new Error('must not signal'); } });
  await assert.rejects(service.stop('emulator-5554'), { code: 'emulator-not-managed', status: 403 });
  await assert.rejects(service.stop('emulator-5556'), { code: 'emulator-not-running', status: 404 });
  assert.ok(!calls.some(args => args.includes('kill')));
});

test('status classifies managed, manual and external instances and reports package manager readiness', async () => {
  let listing = 'List of devices attached\n';
  const service = make({ adbRunner: fakeAdb({ listing: () => listing, avdNames: { 'emulator-5554': 'one', 'emulator-5556': 'hand', 'emulator-5558': 'far' } }), spawn: () => child(8000), findProcesses: () => [{ pid: 4242, avd: 'hand', port: 5556 }], runner: async () => 'one\nhand\nfar\n' });
  await service.start('one');
  listing = 'List of devices attached\nemulator-5554 device\nemulator-5556 device\nemulator-5558 device\n';
  const status = await service.status({ includeAllManaged: true });
  const by = Object.fromEntries(status.running.map(x => [x.serial, x]));
  assert.equal(by['emulator-5554'].origin, 'managed');
  assert.equal(by['emulator-5556'].origin, 'manual');
  assert.equal(by['emulator-5558'].origin, 'external');
  assert.ok(Object.values(by).every(x => x.bootCompleted && x.packageManagerReady && x.ready));
  assert.equal(status.running.length, 3);
});

test('status reports not ready while package manager is unavailable and KVM guidance', async () => {
  const adbRunner = async (_f, args) => Buffer.from(args[0] === 'devices' ? 'List of devices attached\nemulator-5554 device\n' : args.at(-1) === 'name' ? 'Pixel\nOK\n' : args.includes('pm') ? '' : '1\n');
  const service = make({ adbRunner, runner: async () => 'Pixel\n', fsModule: { existsSync: () => true, accessSync: () => { const e = Error(); e.code = 'EACCES'; throw e; } } });
  const result = await service.status();
  assert.equal(result.kvm.code, 'kvm-denied'); assert.match(result.kvm.hint, /kvm/);
  assert.deepEqual(result.running, [{ serial: 'emulator-5554', avd: 'Pixel', bootCompleted: true, packageManagerReady: false, ready: false, origin: 'external', logs: '' }]);
});

test('restart: a persisted record is re-adopted only when PID, start time, command line and AVD agree', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'emu-registry-'));
  const registryFile = path.join(dir, 'registry.json');
  const proc = { cmdline: ['/sdk/emulator/emulator', '-avd', 'one', '-port', '5554'], startTicks: '123' };
  const first = make({ registryFile, spawn: () => child(777), inspectProcess: () => proc });
  await first.start('one');
  assert.equal(JSON.parse(fs.readFileSync(registryFile, 'utf8')).records[0].pid, 777);
  const listing = () => 'List of devices attached\nemulator-5554 device\n';
  const kills = [];
  const restarted = (inspectProcess, avd = 'one') => make({ registryFile, inspectProcess, adbRunner: fakeAdb({ listing, avdNames: { 'emulator-5554': avd }, calls: kills }) });
  // Same identity -> managed, counts against the limit and can be stopped.
  const ok = restarted(() => proc);
  assert.equal((await ok.status({ includeAllManaged: true })).running[0].origin, 'managed');
  assert.deepEqual(await ok.stop('emulator-5554'), { serial: 'emulator-5554', stopped: true });
  assert.ok(kills.some(args => args.includes('kill')));
  // PID reused by another program / different start time / different AVD -> external, never stopped.
  for (const [inspect, avd] of [[() => ({ cmdline: ['/usr/bin/python', 'x'], startTicks: '123' }), 'one'], [() => ({ ...proc, startTicks: '999' }), 'one'], [() => null, 'one'], [() => proc, 'other']]) {
    fs.writeFileSync(registryFile, JSON.stringify({ version: 1, records: [{ serial: 'emulator-5554', avd: 'one', port: 5554, pid: 777, startTicks: '123', sessionId: 'old' }] }));
    const calls = [];
    const svc = make({ registryFile, inspectProcess: inspect, adbRunner: fakeAdb({ listing, avdNames: { 'emulator-5554': avd }, calls }), kill: () => { throw new Error('must not signal'); } });
    const status = await svc.status({ includeAllManaged: true });
    assert.notEqual(status.running[0].origin, 'managed');
    await assert.rejects(svc.stop('emulator-5554'), { code: 'emulator-not-managed' });
    assert.ok(!calls.some(args => args.includes('kill')));
  }
});

test('restart: recovered record whose AVD name no longer matches the serial is dropped on stop', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'emu-registry-'));
  const registryFile = path.join(dir, 'registry.json');
  const proc = { cmdline: ['emulator', '-avd', 'one', '-port', '5554'], startTicks: '5' };
  fs.writeFileSync(registryFile, JSON.stringify({ version: 1, records: [{ serial: 'emulator-5554', avd: 'one', port: 5554, pid: 11, startTicks: '5', sessionId: 'old' }] }));
  const calls = [];
  const svc = make({ registryFile, inspectProcess: () => proc, adbRunner: fakeAdb({ calls, listing: () => 'List of devices attached\nemulator-5554 device\n', avdNames: { 'emulator-5554': 'someone-else' } }) });
  await assert.rejects(svc.stop('emulator-5554'), { code: 'emulator-not-managed' });
  assert.ok(!calls.some(args => args.includes('kill')));
  assert.deepEqual(JSON.parse(fs.readFileSync(registryFile, 'utf8')).records, []);
});

test('rotate requires a currently connected emulator and uses argv-only console commands', async () => {
  const calls = [];
  let listing = 'List of devices attached\nemulator-5556 device\nemulator-5558 offline\nemulator-5560 unauthorized\n';
  const service = createAndroidEmulatorService({ env: { ANDROID_HOME: '/sdk' }, getAdbPath: () => SDK_ADB, adbRunner: async (file, args, options) => {
    calls.push({ file, args, options });
    return Buffer.from(args[0] === 'devices' ? listing : 'OK');
  } });
  await assert.rejects(service.rotate('usb123'), { code: 'invalid-serial' });
  await assert.rejects(service.rotate('emulator-nope'), { code: 'invalid-serial' });
  assert.equal(calls.length, 0);
  for (const serial of ['emulator-5554', 'emulator-5558', 'emulator-5560']) {
    await assert.rejects(service.rotate(serial), { code: 'emulator-not-running', status: 404 });
  }
  assert.ok(calls.every(call => call.args[0] === 'devices'));
  assert.deepEqual(await service.rotate('emulator-5556'), { serial: 'emulator-5556', rotated: true });
  assert.deepEqual(calls.at(-1), { file: SDK_ADB, args: ['-s', 'emulator-5556', 'emu', 'rotate'], options: { timeout: 5000, maxBuffer: 4096 } });
  listing = 'List of devices attached\n';
  await assert.rejects(service.rotate('emulator-5556'), { code: 'emulator-not-running', status: 404 });
  assert.equal(calls.filter(call => call.args.includes('rotate')).length, 1);
});

test('restart recovery fails closed: null/missing start time on the record or the live process is refused', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'emu-registry-'));
  const registryFile = path.join(dir, 'registry.json');
  const listing = () => 'List of devices attached\nemulator-5554 device\n';
  const good = { cmdline: ['/sdk/emulator/emulator', '-avd', 'one', '-port', '5554'], startTicks: '123' };
  const cases = [
    ['null startTicks in record', { startTicks: null }, good],
    ['missing startTicks in record', {}, good],
    ['empty startTicks in record', { startTicks: '' }, good],
    ['null startTicks in live process', { startTicks: '123' }, { ...good, startTicks: null }],
    ['foreign executable with look-alike args', { startTicks: '123' }, { cmdline: ['/usr/bin/sleep', '-avd', 'one', '-port', '5554'], startTicks: '123' }],
  ];
  for (const [name, extra, live] of cases) {
    fs.writeFileSync(registryFile, JSON.stringify({ version: 1, records: [{ serial: 'emulator-5554', avd: 'one', port: 5554, pid: 777, sessionId: 'old', ...extra }] }));
    const calls = [];
    const svc = make({ registryFile, inspectProcess: () => live, adbRunner: fakeAdb({ listing, avdNames: { 'emulator-5554': 'one' }, calls: calls }), kill: () => { throw new Error(`must not signal: ${name}`); } });
    assert.notEqual((await svc.status({ includeAllManaged: true })).running[0].origin, 'managed', name);
    await assert.rejects(svc.stop('emulator-5554'), { code: 'emulator-not-managed' }, name);
    assert.ok(!calls.some(a => a.includes('kill')), name);
  }
});

test('emergency SIGTERM re-verifies identity after an ADB kill failure and spares a reused PID', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'emu-registry-'));
  const registryFile = path.join(dir, 'registry.json');
  const listing = () => 'List of devices attached\nemulator-5554 device\n';
  const proc = { cmdline: ['/sdk/emulator/emulator', '-avd', 'one', '-port', '5554'], startTicks: '123' };
  fs.writeFileSync(registryFile, JSON.stringify({ version: 1, records: [{ serial: 'emulator-5554', avd: 'one', port: 5554, pid: 777, startTicks: '123', sessionId: 'old' }] }));
  // Own process stays the same across the ADB failure -> signalled once.
  const signals = [];
  const own = make({ registryFile, inspectProcess: () => proc, adbRunner: fakeAdb({ listing, avdNames: { 'emulator-5554': 'one' }, fail: a => a.includes('kill') }), kill: (pid, sig) => signals.push([pid, sig]) });
  assert.deepEqual(await own.stop('emulator-5554'), { serial: 'emulator-5554', stopped: true });
  assert.deepEqual(signals, [[777, 'SIGTERM']]);
  // PID changes identity while ADB kill fails -> fallback refuses and emits no signal.
  fs.writeFileSync(registryFile, JSON.stringify({ version: 1, records: [{ serial: 'emulator-5554', avd: 'one', port: 5554, pid: 777, startTicks: '123', sessionId: 'old' }] }));
  let liveProc = proc;
  const calls = [];
  const swapped = make({
    registryFile,
    inspectProcess: () => liveProc,
    adbRunner: fakeAdb({
      listing,
      avdNames: { 'emulator-5554': 'one' },
      calls,
      fail: args => {
        if (!args.includes('kill')) return false;
        liveProc = { cmdline: ['/usr/bin/sleep', '-avd', 'one', '-port', '5554'], startTicks: '999' };
        return true;
      },
    }),
    kill: () => { throw new Error('must not signal a reused PID'); },
  });
  await assert.rejects(swapped.stop('emulator-5554'), { code: 'emulator-not-managed', status: 403 });
  assert.ok(calls.some(args => args.includes('kill')));
});

test('live child without verified startTicks refuses both ADB kill and fallback SIGTERM', async () => {
  const goodCmd = ['/sdk/emulator/emulator', '-avd', 'one', '-port', '5554'];
  const foreignProc = { cmdline: ['/usr/bin/sleep', '-avd', 'one', '-port', '5554'], startTicks: '999' };
  const cases = [
    ['unreadable at spawn and stop', () => null, () => null],
    ['null startTicks at spawn', () => ({ cmdline: goodCmd, startTicks: null }), () => ({ cmdline: goodCmd, startTicks: null })],
    ['missing startTicks at spawn', () => ({ cmdline: goodCmd }), () => ({ cmdline: goodCmd })],
    ['empty startTicks at spawn', () => ({ cmdline: goodCmd, startTicks: '' }), () => ({ cmdline: goodCmd, startTicks: '' })],
    ['null at spawn then PID reused by foreign process before exit', () => null, () => foreignProc],
  ];
  for (const [name, atSpawn, atStop] of cases) {
    let phase = 'spawn';
    const calls = [];
    const signals = [];
    const c = child(8100);
    const service = make({
      spawn: () => c,
      inspectProcess: () => (phase === 'spawn' ? atSpawn() : atStop()),
      adbRunner: fakeAdb({ calls, avdNames: { 'emulator-5554': 'one' }, fail: args => args.includes('kill') }),
      kill: (pid, sig) => signals.push([pid, sig]),
    });
    const started = await service.start('one');
    assert.equal(started.serial, 'emulator-5554', name);
    assert.equal((await service.status({ includeAllManaged: true })).running[0].origin, 'managed', name);
    phase = 'stop';
    await assert.rejects(service.stop('emulator-5554'), { code: 'emulator-not-managed', status: 403 }, name);
    assert.ok(!calls.some(args => args.includes('kill')), `must not run adb emu kill: ${name}`);
    assert.deepEqual(signals, [], `must not signal PID: ${name}`);
  }
});

test('live child stop enforces current identity before ADB kill and before fallback SIGTERM', async () => {
  const ownProc = { cmdline: ['/sdk/emulator/emulator', '-avd', 'one', '-port', '5554'], startTicks: '321' };
  const foreignProc = { cmdline: ['/usr/bin/sleep', '-avd', 'one', '-port', '5554'], startTicks: '999' };

  // Complete identity: graceful ADB kill succeeds without signalling.
  {
    const calls = [];
    const service = make({
      spawn: () => child(8200),
      inspectProcess: pid => (pid === 8200 ? ownProc : null),
      adbRunner: fakeAdb({ calls, avdNames: { 'emulator-5554': 'one' } }),
      kill: () => { throw new Error('must not signal when ADB kill succeeds'); },
    });
    await service.start('one');
    assert.deepEqual(await service.stop('emulator-5554'), { serial: 'emulator-5554', stopped: true });
    assert.ok(calls.some(args => args.includes('kill')));
  }

  // Swapped or unidentifiable process before stop (before child exit fires) -> refused before ADB kill.
  for (const [name, nextProc] of [['reused PID', foreignProc], ['gone/unidentifiable PID', null], ['unreadable startTicks', { ...ownProc, startTicks: null }]]) {
    let liveProc = ownProc;
    const calls = [];
    const service = make({
      spawn: () => child(8201),
      inspectProcess: () => liveProc,
      adbRunner: fakeAdb({ calls, avdNames: { 'emulator-5554': 'one' }, fail: args => args.includes('kill') }),
      kill: () => { throw new Error(`must not signal: ${name}`); },
    });
    await service.start('one');
    liveProc = nextProc;
    await assert.rejects(service.stop('emulator-5554'), { code: 'emulator-not-managed', status: 403 }, name);
    assert.ok(!calls.some(args => args.includes('kill')), `must not run adb emu kill: ${name}`);
  }

  // Foreign AVD answering on the serial -> refused before ADB kill and without SIGTERM.
  {
    const calls = [];
    const service = make({
      spawn: () => child(8202),
      inspectProcess: () => ownProc,
      adbRunner: fakeAdb({ calls, avdNames: { 'emulator-5554': 'someone-else' } }),
      kill: () => { throw new Error('must not signal when serial AVD disagrees'); },
    });
    await service.start('one');
    await assert.rejects(service.stop('emulator-5554'), { code: 'emulator-not-managed', status: 403 });
    assert.ok(!calls.some(args => args.includes('kill')));
  }

  // Process swapped or unidentifiable during failed ADB kill -> fallback refuses with zero signals.
  for (const [name, afterFail] of [['reused PID', foreignProc], ['gone/unidentifiable PID', null], ['missing startTicks', { cmdline: ownProc.cmdline }]]) {
    let liveProc = ownProc;
    const calls = [];
    const signals = [];
    const service = make({
      spawn: () => child(8203),
      inspectProcess: () => liveProc,
      adbRunner: fakeAdb({
        calls,
        avdNames: { 'emulator-5554': 'one' },
        fail: args => {
          if (!args.includes('kill')) return false;
          liveProc = afterFail;
          return true;
        },
      }),
      kill: (pid, sig) => signals.push([pid, sig]),
    });
    await service.start('one');
    await assert.rejects(service.stop('emulator-5554'), { code: 'emulator-not-managed', status: 403 }, name);
    assert.ok(calls.some(args => args.includes('kill')), `expected adb emu kill attempt: ${name}`);
    assert.deepEqual(signals, [], `must not signal after ADB kill failure: ${name}`);
  }
});

test('an AVD without an assignment reports avd-unassigned and is never bound by a start attempt', async () => {
  let spawned = 0;
  const service = make({ spawn: () => { spawned++; return child(6100); } });
  assert.deepEqual((await service.status({ workspace: '/a' })).unassignedAvds, ['one', 'two', 'ok']);
  for (const opts of [{ project: '/a' }, { project: '/a', cleanProfile: true }, { cleanProfile: true, poolManaged: true }]) {
    await assert.rejects(service.start('one', opts), { code: 'avd-unassigned', status: 403, message: /Ask the user to approve it in Settings/ });
  }
  await assert.rejects(service.start('missing', { project: '/a' }), { code: 'avd-not-found' });
  assert.equal(spawned, 0);
  assert.equal(service.getAvdBinding('one'), null);
});

test('owner approval unblocks a start, persists, and keeps project isolation', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-avd-approve-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const registryFile = path.join(dir, 'android-emulators.json');
  const first = make({ registryFile });
  await assert.rejects(first.approveAvd('one', { mode: 'project' }), { code: 'workspace-required' });
  await assert.rejects(first.approveAvd('missing', { mode: 'clean' }), { code: 'avd-not-found' });
  await first.approveAvd('one', { mode: 'project', project: '/a' });
  await first.approveAvd('two', { mode: 'clean', project: '/a' });
  await assert.rejects(first.approveAvd('one', { mode: 'clean' }), { code: 'avd-already-assigned', status: 409 });
  await assert.rejects(first.approveAvd('two', { mode: 'project', project: '/b' }), { code: 'avd-already-assigned' });

  const restarted = make({ registryFile, spawn: () => child(6200) });
  assert.deepEqual((await restarted.status({ workspace: '/a' })).unassignedAvds, ['ok']);
  await assert.rejects(restarted.start('one', { project: '/b' }), { code: 'device-not-in-pool' });
  assert.equal((await restarted.start('one', { project: '/a' })).avd, 'one');
  assert.equal((await restarted.start('two', { project: '/b' })).avd, 'two');
  assert.equal(restarted.getAvdBinding('two').project, '/b');
});

test('owner approval is refused while the AVD runs outside Cretli or the registry is corrupt', async (t) => {
  const manual = make({ findProcesses: () => [{ pid: 7, avd: 'one', port: 5554 }] });
  await assert.rejects(manual.approveAvd('one', { mode: 'clean' }), { code: 'already-running' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-avd-corrupt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const registryFile = path.join(dir, 'android-emulators.json');
  fs.writeFileSync(registryFile, '{');
  const corrupt = make({ registryFile });
  await assert.rejects(corrupt.approveAvd('one', { mode: 'clean' }), { code: 'emulator-assignment-uncertain' });
  await assert.rejects(corrupt.start('one', { project: '/a' }), { code: 'emulator-assignment-uncertain' });
  assert.deepEqual((await corrupt.status({ workspace: '/a' })).unassignedAvds, []);
});

test('each launch gets a private temp directory that is removed on exit or failed spawn', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-emu-tmp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const made = [];
  const tempFs = { ...readyFs, mkdirSync: () => {}, lstatSync: () => ({ isDirectory: () => true, uid: process.getuid?.(), mode: 0o700 }), statfsSync: () => ({ type: 1, bavail: 20 * 1024 ** 2, bsize: 1024 }), mkdtempSync: (prefix) => { const dir = fs.mkdtempSync(path.join(root, path.basename(prefix))); made.push(dir); return dir; }, rm: (dir, options, done) => { fs.rmSync(dir, options); done(null); } };
  const c = child(4321);
  let env;
  const service = make({ env: { ANDROID_HOME: '/sdk', KEEP: 'yes' }, fsModule: tempFs, spawn: (_file, _args, options) => { env = options.env; return c; } });
  await service.start('one');
  assert.equal(env.TMPDIR, made[0]);
  assert.equal(env.ANDROID_TMP, made[0]);
  assert.equal(env.KEEP, 'yes', 'the rest of the environment is kept');
  assert.ok(fs.existsSync(made[0]));
  c.emit('exit', null, 'SIGSEGV');
  assert.equal(fs.existsSync(made[0]), false);

  const failing = make({ fsModule: tempFs, spawn: () => { throw new Error('spawn failed'); } });
  await assert.rejects(failing.start('one'));
  assert.equal(made.length, 2);
  assert.equal(fs.existsSync(made[1]), false);
});

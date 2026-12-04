import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createAndroidEmulatorService, resolveEmulatorPaths } from '../lib/android/emulator.js';

function child(pid = 1200) {
  const c = new EventEmitter(); c.pid = pid; c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.unref = () => {}; return c;
}

test('resolves SDK and lists only valid AVD names', async () => {
  assert.equal(resolveEmulatorPaths({ ANDROID_SDK_ROOT: '/sdk' }).emulator, '/sdk/emulator/emulator');
  const service = createAndroidEmulatorService({ env: { ANDROID_HOME: '/sdk' }, runner: async () => 'Pixel_9\ninvalid avd\n\n' });
  assert.deepEqual((await service.status()).avds, ['Pixel_9']);
});

test('parallel starts reserve the two slots and distinct ports before awaiting', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const children = [];
  const service = createAndroidEmulatorService({ env: { ANDROID_HOME: '/sdk' }, runner: async () => { await gate; return 'one\ntwo\n'; }, spawn: (_file, args, opts) => { assert.equal(opts.shell, false); const c = child(2000 + children.length); children.push({ c, args }); return c; } });
  const a = service.start('one'), b = service.start('two');
  await assert.rejects(service.start('one'), { code: 'emulator-limit' });
  release();
  const started = await Promise.all([a, b]);
  assert.deepEqual(started.map(x => x.port).sort(), [5554, 5556]);
  assert.equal(children.length, 2);
  assert.ok(children.every(({ args }) => args.includes('-no-window') && args.includes('swiftshader_indirect')));
});

test('start freshly discovers external emulators and skips their ports and limit slots', async () => {
  const children = [];
  const service = createAndroidEmulatorService({
    env: { ANDROID_HOME: '/sdk' },
    runner: async () => 'new-avd\n',
    adbRunner: async (_file, args) => Buffer.from(args[0] === 'devices' ? 'List of devices attached\nemulator-5554 device\n' : ''),
    spawn: (_file, args) => { const c = child(9000 + children.length); children.push(args); return c; },
  });
  const started = await service.start('new-avd');
  assert.equal(started.port, 5556);
  assert.equal(children.length, 1);
  const full = createAndroidEmulatorService({
    env: { ANDROID_HOME: '/sdk' }, runner: async () => 'new-avd\n',
    adbRunner: async () => Buffer.from('List of devices attached\nemulator-5554 device\nemulator-5556 device\n'),
    spawn: () => { throw new Error('must not spawn at external limit'); },
  });
  await assert.rejects(full.start('new-avd'), { code: 'emulator-limit' });
});

test('rejects invalid and duplicate AVDs; retains bounded logs; stop fallback signals owned PID only', async () => {
  const c = child(7654); let signalled = 0;
  const service = createAndroidEmulatorService({ env: { ANDROID_HOME: '/sdk' }, runner: async () => 'ok\n', spawn: () => c, adbRunner: async () => { throw Error('adb unavailable'); }, kill: (pid, signal) => { assert.equal(pid, 7654); assert.equal(signal, 'SIGTERM'); signalled++; } });
  await assert.rejects(service.start('../bad'), { code: 'invalid-avd' });
  const result = await service.start('ok');
  assert.equal(result.serial, 'emulator-5554');
  c.stderr.emit('data', 'x'.repeat(70000));
  assert.equal((await service.status()).running[0].logs.length, 65536);
  await assert.rejects(service.start('ok'), { code: 'already-running' });
  await service.stop(result.serial); assert.equal(signalled, 1);
  await assert.rejects(service.stop('usb123'), { code: 'invalid-serial' });
});

test('status checks boot property and reports KVM access guidance', async () => {
  const calls = [];
  const service = createAndroidEmulatorService({ env: { ANDROID_HOME: '/sdk' }, runner: async () => 'Pixel\n', adbRunner: async (_file, args) => { calls.push(args); return Buffer.from(args[0] === 'devices' ? 'List of devices attached\nemulator-5554 device\n' : args.at(-1) === 'name' ? 'Pixel\nOK\n' : '1\n'); }, fsModule: { existsSync: () => true, accessSync: () => { const e = Error(); e.code = 'EACCES'; throw e; } } });
  const result = await service.status();
  assert.equal(result.kvm.code, 'kvm-denied'); assert.match(result.kvm.hint, /kvm/);
  assert.deepEqual(result.running, [{ serial: 'emulator-5554', avd: 'Pixel', bootCompleted: true, logs: '' }]);
  assert.ok(calls.some(args => args.includes('sys.boot_completed')));
});

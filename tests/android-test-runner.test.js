import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { createRunnerFixture, BASE_CONFIG, PKG } from './helpers/android-test-fixture.js';

const crashLog = [
  '11-01 10:00:01.000  4321  4321 E AndroidRuntime: FATAL EXCEPTION: main',
  `11-01 10:00:01.000  4321  4321 E AndroidRuntime: Process: ${PKG}, PID: 4321`,
  '11-01 10:00:01.000  4321  4321 E AndroidRuntime: java.lang.IllegalStateException: boom',
].join('\n');
const anrLog = [
  '11-01 10:00:02.000  1000  1100 E ActivityManager: ANR in com.example.app (com.example.app/.MainActivity)',
  '11-01 10:00:02.000  1000  1100 E ActivityManager: PID: 4321',
  '11-01 10:00:02.000  1000  1100 E ActivityManager: Reason: Input dispatching timed out',
].join('\n');

test('5 devices: one build, 5 parallel installs, a result per device, settings restored', async (t) => {
  const f = createRunnerFixture();
  t.after(f.cleanup);
  const { run } = await f.grantAndStart({ suite: 'unit' });
  assert.equal(run.status, 'completed');
  assert.equal(f.builds.length, 1, 'build runs exactly once');
  assert.deepEqual(f.builds[0].argv, BASE_CONFIG.build[0]);
  assert.equal(f.builds[0].cwd, f.workspace);
  const appInstalls = f.installs.filter((i) => i.apk.endsWith('app-debug.apk'));
  assert.equal(appInstalls.length, 5);
  assert.equal(new Set(appInstalls.map((i) => i.serial)).size, 5);
  // Parallel: every install started before the first one finished (fake timestamps).
  const firstEnd = Math.min(...appInstalls.map((i) => i.end));
  assert.ok(appInstalls.every((i) => i.start < firstEnd), 'installs overlap in time');
  assert.equal(run.devices.length, 5);
  for (const d of run.devices) {
    assert.equal(d.status, 'passed', `${d.serial} ${d.reason}`);
    assert.equal(d.tests.summary.passed, 1);
    assert.equal(d.versionName, '1.2.0');
    assert.equal(d.versionCode, '12');
    const a11y = d.steps.find((s) => s.name === 'a11y-restore');
    assert.equal(a11y.status, 'passed');
    assert.equal(a11y.detail.restored, true, 'the reinstall dropped the service; it is restored');
    assert.ok(fs.existsSync(path.join(f.history.root, run.id, d.key, 'result.json')));
    assert.ok(fs.existsSync(path.join(f.history.root, run.id, d.key, 'logcat.txt')));
    assert.ok(fs.existsSync(path.join(f.history.root, run.id, d.key, 'instrumentation.txt')));
  }
  for (const serial of f.serials) assert.deepEqual(f.settings.get(serial), f.initialSettings(), `${serial} settings restored`);
  // Logcat: unfiltered (no --pid), crash buffer included, never cleared.
  const logcat = f.calls.find((c) => c.args[0] === 'logcat').args;
  assert.ok(!logcat.includes('--pid') && !logcat.includes('-c'));
  assert.ok(logcat.join(' ').includes('-b crash'));
  assert.deepEqual(logcat.slice(-2), ['-T', '1700000000.000']);
  assert.equal(f.leases.list().length, 0, 'every lease released');
  assert.deepEqual(run.summary, { passed: 5 });
});

test('busy, unknown and out-of-pool devices get a reason; the rest finish', async (t) => {
  const f = createRunnerFixture({ count: 3, extraConnected: ['usb999'], use: { '172.16.7.22:5555': 'unknown' } });
  t.after(f.cleanup);
  f.leases.acquire(f.serials[2], 'mcp:other-chat');
  const { run } = await f.grantAndStart({ suite: 'unit', devices: [f.ids[0], f.serials[1], f.serials[2], 'usb999', 'nope-device'] });
  const by = Object.fromEntries(run.devices.map((d) => [d.serial || 'missing', d]));
  assert.equal(by[f.serials[0]].status, 'passed');
  assert.deepEqual([by[f.serials[1]].status, by[f.serials[1]].reason], ['rejected', 'device-in-human-use']);
  assert.deepEqual([by[f.serials[2]].status, by[f.serials[2]].reason], ['rejected', 'device-busy']);
  assert.deepEqual([by.usb999.status, by.usb999.reason], ['rejected', 'device-not-in-pool']);
  assert.deepEqual([by.missing.status, by.missing.reason], ['rejected', 'device-not-found']);
  assert.ok(!f.calls.some((c) => c.serial !== f.serials[0] && c.args[0] === 'install'), 'rejected devices are never installed to');
  assert.equal(f.leases.get(f.serials[2]).owner, 'mcp:other-chat', 'the foreign lease is untouched');
});

test('locked after wake is rejected and keeps no lease', async (t) => {
  const f = createRunnerFixture({ count: 1 });
  t.after(f.cleanup);
  // First check (selection) sees free, the re-check after KEYCODE_WAKEUP sees the keyguard.
  let checks = 0;
  const { createAndroidTestRunner } = await import('../lib/android/test-runner.js');
  const runner = createAndroidTestRunner({
    toolCheck: async () => ({ jdk: { ok: true } }),
    runner: async (_file, args) => Buffer.from(args.includes('getprop') ? '[ro.build.version.sdk]: [34]\n[ro.product.cpu.abilist]: [arm64-v8a]' : 'Success'),
    getAdbPath: () => 'adb', leases: f.leases, history: f.history, consent: f.consent,
    fleet: { list: async () => [{ serial: f.serials[0], connected: true, kind: 'registered', state: 'connected', device: { id: f.ids[0], name: 'P', testPool: true } }] },
    policy: { check: async () => { checks++; if (checks > 1) throw Object.assign(new Error('device-locked'), { code: 'device-locked' }); return {}; } },
    runBuild: async () => ({ code: 0, output: '' }),
    apkInfo: async () => ({ package: PKG, minSdk: 24, launchActivity: '.Main', nativeAbis: [] }),
  });
  const started = await runner.start({ workspace: f.workspace, suite: 'unit', source: 'rest', consentHash: await f.hash() });
  const run = await started.done;
  assert.deepEqual([run.devices[0].status, run.devices[0].reason], ['rejected', 'device-locked']);
  assert.equal(f.leases.list().length, 0);
});

test('crash with Process: <pkg> in the crash buffer and an ANR from system_server are detected', async (t) => {
  const f = createRunnerFixture({ count: 2, logcat: { '172.16.7.21:5555': crashLog, '172.16.7.22:5555': anrLog } });
  t.after(f.cleanup);
  const { run } = await f.grantAndStart({ suite: 'unit' });
  const [crash, anr] = run.devices;
  assert.equal(crash.status, 'crash');
  assert.equal(crash.crashes.length, 1);
  assert.match(crash.crashes[0].excerpt, /IllegalStateException/);
  assert.equal(anr.status, 'crash');
  assert.equal(anr.anrs.length, 1);
  const pkgLog = fs.readFileSync(path.join(f.history.root, run.id, crash.key, 'logcat-package.txt'), 'utf8');
  assert.match(pkgLog, /FATAL EXCEPTION/);
});

test('flow: tap on text hits the bounds centre, orientation and other settings are restored', async (t) => {
  const f = createRunnerFixture({ count: 1 });
  t.after(f.cleanup);
  const { run } = await f.grantAndStart({ suite: 'flow' });
  const [d] = run.devices;
  assert.equal(d.status, 'passed', JSON.stringify(d.flow));
  assert.ok(f.calls.some((c) => c.args.join(' ') === 'shell input tap 200 230'), 'centre of [100,200][300,260]');
  assert.ok(f.calls.some((c) => c.args.join(' ').startsWith("shell am start -W -f 0x10008000 -n 'com.example.app/com.example.app.MainActivity'")));
  assert.deepEqual(d.artifacts.screenshots, ['screenshots/after-start.png']);
  assert.ok(f.calls.some((c) => c.args.join(' ') === 'shell settings put system user_rotation 1'));
  assert.deepEqual(f.settings.get(f.serials[0]), f.initialSettings());
});

test('restores a11y, animations, demo mode, orientation and stay-awake after a failing step', async (t) => {
  const f = createRunnerFixture({ count: 1 });
  t.after(f.cleanup);
  const { run } = await f.grantAndStart({ suite: 'broken' });
  const [d] = run.devices;
  assert.equal(d.status, 'failed');
  assert.equal(d.flow.at(-1).detail.error, 'element-not-found');
  assert.deepEqual(f.settings.get(f.serials[0]), f.initialSettings());
  assert.ok(f.calls.some((c) => c.args.join(' ') === 'shell am broadcast -a com.android.systemui.demo -e command exit'));
  assert.ok(d.notes.includes('demo-mode-best-effort'));
  assert.equal(d.steps.find((s) => s.name === 'a11y-restore').status, 'passed');
});

test('cancel stops device commands, restores settings (incl. stay_on_while_plugged_in) and releases leases', async (t) => {
  const f = createRunnerFixture({ count: 2, instrumentation: () => 'HANG' });
  t.after(f.cleanup);
  const started = await f.runner.start({ workspace: f.workspace, suite: 'slow', devices: 'pool', source: 'rest', consentHash: await f.hash() });
  for (let i = 0; i < 200 && !f.calls.some((c) => c.args.includes('instrument')); i++) await new Promise((r) => setTimeout(r, 5));
  while (f.calls.filter((c) => c.args.includes('instrument')).length < 2) await new Promise((r) => setTimeout(r, 5));
  for (const serial of f.serials) assert.equal(f.settings.get(serial)['global/stay_on_while_plugged_in'], '7');
  const stopped = f.runner.stop(started.run.id, f.workspace);
  assert.equal(stopped.ok, true);
  const run = await started.done;
  assert.equal(run.status, 'cancelled');
  for (const d of run.devices) assert.equal(d.status, 'cancelled');
  for (const serial of f.serials) assert.deepEqual(f.settings.get(serial), f.initialSettings(), `${serial} restored after cancel`);
  assert.equal(f.leases.list().length, 0);
  assert.equal(f.history.get(run.id, f.workspace).status, 'cancelled');
});

test('keepAwake false never touches stay_on_while_plugged_in', async (t) => {
  const f = createRunnerFixture({ count: 1, config: { ...BASE_CONFIG, keepAwake: false } });
  t.after(f.cleanup);
  await f.grantAndStart({ suite: 'unit' });
  assert.ok(!f.calls.some((c) => c.args.join(' ').includes('stayon')));
});

test('abi-mismatch before install and min-sdk-not-covered warning', async (t) => {
  const f = createRunnerFixture({ count: 2, apk: { nativeAbis: ['x86_64'], minSdk: 26 }, abis: { '172.16.7.21:5555': 'arm64-v8a', '172.16.7.22:5555': 'x86_64,x86' }, sdk: { '172.16.7.22:5555': 34 } });
  t.after(f.cleanup);
  const { run } = await f.grantAndStart({ suite: 'unit' });
  const [arm, x86] = run.devices;
  assert.deepEqual([arm.status, arm.reason], ['rejected', 'abi-mismatch']);
  assert.equal(x86.status, 'passed');
  assert.ok(!f.installs.some((i) => i.serial === f.serials[0]));
  assert.deepEqual(run.warnings, ['min-sdk-not-covered']);
  assert.equal(f.leases.list().length, 0);
});

test('build failure leaves every device untouched', async (t) => {
  const f = createRunnerFixture({ buildResult: { code: 1, output: 'FAILURE: Build failed' } });
  t.after(f.cleanup);
  const { run } = await f.grantAndStart({ suite: 'unit' });
  assert.equal(run.status, 'build-failed');
  assert.match(run.build.output, /Build failed/);
  assert.equal(f.calls.length, 0, 'no adb call at all');
  assert.equal(run.devices.length, 0);
});

test('apk-tools-missing, package mismatch, APK outside the workspace and symlinked out are rejected', async (t) => {
  const missing = createRunnerFixture({ apkInfo: async () => { throw Object.assign(new Error('apk-tools-missing'), { code: 'apk-tools-missing', status: 503 }); } });
  t.after(missing.cleanup);
  const missingRun = (await missing.grantAndStart({ suite: 'unit' })).run;
  assert.deepEqual([missingRun.status, missingRun.error], ['failed', 'apk-tools-missing']);
  assert.equal(missing.calls.length, 0);

  const mismatch = createRunnerFixture({ apk: { package: 'com.evil.app' } });
  t.after(mismatch.cleanup);
  assert.equal((await mismatch.grantAndStart({ suite: 'unit' })).run.error, 'apk-package-mismatch');

  const outside = createRunnerFixture({ config: { ...BASE_CONFIG, apks: { app: '../outside.apk' } } });
  t.after(outside.cleanup);
  fs.writeFileSync(path.join(outside.root, 'outside.apk'), 'apk');
  assert.equal((await outside.grantAndStart({ suite: 'unit' })).run.error, 'apk-outside-workspace');

  const linked = createRunnerFixture({ config: { ...BASE_CONFIG, apks: { app: 'app/linked.apk' } } });
  t.after(linked.cleanup);
  fs.writeFileSync(path.join(linked.root, 'secret.apk'), 'apk');
  fs.symlinkSync(path.join(linked.root, 'secret.apk'), path.join(linked.workspace, 'app', 'linked.apk'));
  assert.equal((await linked.grantAndStart({ suite: 'unit' })).run.error, 'apk-outside-workspace');
  assert.equal(linked.calls.length, 0);
});

test('instrumentation sharding passes numShards/shardIndex per device', async (t) => {
  const f = createRunnerFixture({ count: 2 });
  t.after(f.cleanup);
  const { run } = await f.grantAndStart({ suite: 'unit', shard: true });
  assert.equal(run.shard, true);
  const instr = f.calls.filter((c) => c.args.includes('instrument')).map((c) => c.args.join(' '));
  assert.ok(instr.some((a) => a.includes('-e numShards 2 -e shardIndex 0')));
  assert.ok(instr.some((a) => a.includes('-e numShards 2 -e shardIndex 1')));
  assert.ok(instr.every((a) => a.endsWith("'com.example.app.test/androidx.test.runner.AndroidJUnitRunner'")));
});

test('smoke suite: launch, wait for the activity, screenshot and monkey', async (t) => {
  const f = createRunnerFixture({ count: 1 });
  t.after(f.cleanup);
  const { run } = await f.grantAndStart({ suite: 'smoke' });
  const [d] = run.devices;
  assert.equal(d.status, 'passed', JSON.stringify(d.steps));
  assert.ok(f.calls.some((c) => c.args.join(' ') === `shell monkey -p ${PKG} -s 1 --throttle 50 -v 10`));
  assert.deepEqual(d.artifacts.screenshots, ['screenshots/smoke.png']);
});

test('unknown suite and invalid devices are refused before anything runs', async (t) => {
  const f = createRunnerFixture();
  t.after(f.cleanup);
  await assert.rejects(() => f.runner.start({ workspace: f.workspace, suite: 'nope', source: 'rest', consentHash: 'x' }), { code: 'unknown-suite' });
  await assert.rejects(() => f.runner.start({ workspace: f.workspace, suite: 'unit', devices: [1], source: 'rest', consentHash: 'x' }), { code: 'invalid-devices' });
  assert.equal(f.builds.length, 0);
});

test('prepare checks host and APK; deploy consent binds branch, config, profile and APK hash', async (t) => {
  const config = { ...BASE_CONFIG, profiles: { debug: { variant: 'debug', task: ':app:assembleDebug', apk: 'app/app-debug.apk', package: PKG, api: '24', abi: 'arm64-v8a', language: 'pl-PL', theme: 'dark' } } };
  const f = createRunnerFixture({ count: 1, config });
  t.after(f.cleanup);
  const prep = await f.runner.prepare({ workspace: f.workspace, profile: 'debug' });
  assert.equal(prep.ok, true);
  assert.equal(prep.apk.package, PKG);
  const waiting = await f.runner.deploy({ workspace: f.workspace, profile: 'debug', source: 'rest' });
  assert.equal(waiting.error, 'consent-required');
  assert.equal(f.builds.length, 0);
  assert.equal(f.installs.length, 0);
});

test('deploy returns a signing conflict without uninstalling or clearing app data', async (t) => {
  const config = { ...BASE_CONFIG, profiles: { debug: { task: ':app:assembleDebug', apk: 'app/app-debug.apk', package: PKG } } };
  const f = createRunnerFixture({ count: 1, config, hook: (_serial, rest) => rest[0] === 'install' ? Buffer.from('Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: signatures do not match]') : undefined });
  t.after(f.cleanup);
  // The host-side consent is granted by the same REST consent route contract used by test runs.
  const pending = await f.runner.deploy({ workspace: f.workspace, profile: 'debug', source: 'rest' });
  const buildKey = pending.consentHash;
  const installHash = `install:${crypto.createHash('sha256').update('apk').digest('hex')}`;
  f.consent.grant({ workspace: f.workspace, hash: installHash });
  const result = await f.runner.deploy({ workspace: f.workspace, profile: 'debug', source: 'rest', consentHash: buildKey, installConsentHash: installHash });
  assert.equal(result.devices[0].error, 'signature-conflict');
  assert.equal(result.devices[0].dataPreserved, true);
  assert.ok(!f.calls.some((c) => c.args[0] === 'uninstall' || c.args.join(' ').includes('pm clear')));
});

const FAILING_INSTRUMENTATION = [
  'INSTRUMENTATION_STATUS: class=a.T', 'INSTRUMENTATION_STATUS: test=x', 'INSTRUMENTATION_STATUS_CODE: 1',
  'INSTRUMENTATION_STATUS: class=a.T', 'INSTRUMENTATION_STATUS: test=x', 'INSTRUMENTATION_STATUS: stack=boom', 'INSTRUMENTATION_STATUS_CODE: -2',
  'INSTRUMENTATION_CODE: -1',
].join('\n');
const timeoutErr = () => Object.assign(new Error('adb-timeout'), { code: 'adb-timeout' });

test('F1: a setting applied by a call that then fails is still restored (stay-awake, animations)', async (t) => {
  const stay = createRunnerFixture({ count: 1, hook: (_s, rest, state) => {
    if (rest.join(' ') === 'shell svc power stayon true') { state['global/stay_on_while_plugged_in'] = '7'; throw timeoutErr(); }
    return undefined;
  } });
  t.after(stay.cleanup);
  const { run } = await stay.grantAndStart({ suite: 'unit' });
  assert.deepEqual([run.devices[0].status, run.devices[0].reason], ['error', 'adb-timeout']);
  assert.deepEqual(stay.settings.get(stay.serials[0]), stay.initialSettings(), 'stay_on_while_plugged_in restored');

  const anim = createRunnerFixture({ count: 1, hook: (_s, rest, state) => {
    if (rest.join(' ') === 'shell settings put global window_animation_scale 0') { state['global/window_animation_scale'] = '0'; throw timeoutErr(); }
    return undefined;
  } });
  t.after(anim.cleanup);
  await anim.grantAndStart({ suite: 'unit' });
  assert.deepEqual(anim.settings.get(anim.serials[0]), anim.initialSettings(), 'animation scale restored');
});

test('F2: a registry id and the serial of the same device run one session', async (t) => {
  const f = createRunnerFixture({ count: 2 });
  t.after(f.cleanup);
  const { run } = await f.grantAndStart({ suite: 'unit', devices: [f.ids[0], f.serials[0], f.serials[1]] });
  assert.equal(run.devices.length, 2);
  assert.deepEqual(run.devices.map((d) => d.serial), [f.serials[0], f.serials[1]]);
  assert.equal(f.installs.filter((i) => i.serial === f.serials[0] && i.apk.endsWith('app-debug.apk')).length, 1);
  assert.ok(run.devices.every((d) => d.status === 'passed'));
  assert.equal(f.leases.list().length, 0);
});

test('F3: the lease is renewed during the run; a lost lease stops the device and refuses unsafe restoration', async (t) => {
  const clock = { t: 1_000_000 };
  /** @type {any} */
  let fixture;
  const f = createRunnerFixture({ count: 1, clock, leaseTtlMs: 1000, hook: (_s, rest, _state, options) => {
    if (rest[1] === 'am' && rest[2] === 'instrument') {
      clock.t += 5000; // the lease expires while the long command runs
      for (const h of fixture.heartbeats) h.fn();
      return new Promise((_resolve, reject) => {
        if (options.signal?.aborted) return reject(timeoutErr());
        options.signal?.addEventListener('abort', () => reject(timeoutErr()), { once: true });
      });
    }
    clock.t += 100; // each call is well inside the TTL and renews it
    return undefined;
  } });
  fixture = f;
  t.after(f.cleanup);
  const { run } = await f.grantAndStart({ suite: 'slow' });
  const [d] = run.devices;
  assert.deepEqual([d.status, d.reason], ['error', 'lease-lost']);
  assert.ok(d.notes.some(note => JSON.stringify(note).includes('lease-lost')));
  assert.notDeepEqual(f.settings.get(f.serials[0]), f.initialSettings(), 'lost ownership forbids settings restoration');
  assert.equal(f.heartbeats.size, 0, 'heartbeat cleared');
});

test('F3: the suite timeout of a flow is enforced (controlled clock)', async (t) => {
  const clock = { t: 5_000_000 };
  const config = { ...BASE_CONFIG, suites: { ...BASE_CONFIG.suites, timed: { type: 'flow', timeoutMs: 1000, steps: [{ action: 'sleep', ms: 600 }, { action: 'sleep', ms: 600 }, { action: 'back' }] } } };
  const f = createRunnerFixture({ count: 1, clock, config, sleep: async (ms) => { clock.t += ms; } });
  t.after(f.cleanup);
  const { run } = await f.grantAndStart({ suite: 'timed' });
  const [d] = run.devices;
  assert.deepEqual([d.status, d.reason], ['failed', 'suite-timeout']);
  assert.ok(!f.calls.some((c) => c.args.join(' ') === 'shell input keyevent 4'), 'no step runs after the deadline');
  assert.deepEqual(f.settings.get(f.serials[0]), f.initialSettings());
});

test('F4: smoke without the required screenshot is not passed', async (t) => {
  const f = createRunnerFixture({ count: 1, hook: (_s, rest) => (rest[0] === 'exec-out' && rest[1] === 'screencap' ? Buffer.from('not a png') : undefined) });
  t.after(f.cleanup);
  const { run } = await f.grantAndStart({ suite: 'smoke' });
  const [d] = run.devices;
  assert.equal(d.status, 'failed');
  assert.equal(d.steps.find((s) => s.name === 'screenshot').status, 'failed');
});

test('F5: a device locked or taken by the human during the suite ends as interrupted, not as a test failure', async (t) => {
  for (const [state, reason] of [['locked', 'device-locked'], ['busy', 'device-in-human-use']]) {
    /** @type {any} */
    let fixture;
    const f = createRunnerFixture({ count: 1, hook: (serial, rest) => {
      if (rest[1] === 'am' && rest[2] === 'instrument') { fixture.use[serial] = state; return Buffer.from(FAILING_INSTRUMENTATION); }
      return undefined;
    } });
    fixture = f;
    t.after(f.cleanup);
    const { run } = await f.grantAndStart({ suite: 'unit' });
    const [d] = run.devices;
    assert.deepEqual([d.status, d.reason], ['interrupted', reason], state);
    assert.ok(d.notes.includes('suite-result:failed'));
    assert.deepEqual(f.settings.get(f.serials[0]), f.initialSettings());
  }
  // A system window (unknown) keeps the real test failure.
  /** @type {any} */
  let fixture;
  const f = createRunnerFixture({ count: 1, hook: (serial, rest) => {
    if (rest[1] === 'am' && rest[2] === 'instrument') { fixture.use[serial] = 'unknown'; return Buffer.from(FAILING_INSTRUMENTATION); }
    return undefined;
  } });
  fixture = f;
  t.after(f.cleanup);
  assert.equal((await f.grantAndStart({ suite: 'unit' })).run.devices[0].status, 'failed');
});

const flowConfig = (steps, timeoutMs = 1000) => ({ ...BASE_CONFIG, suites: { ...BASE_CONFIG.suites, timed: { type: 'flow', timeoutMs, steps } } });
const backs = (f) => f.calls.filter((c) => c.args.join(' ') === 'shell input keyevent 4').length;

test('F3 round 3: a long sleep is cut to the remaining suite time (controlled clock)', async (t) => {
  const clock = { t: 7_000_000 };
  const waits = [];
  const f = createRunnerFixture({ count: 1, clock, config: flowConfig([{ action: 'sleep', ms: 30000 }, { action: 'back' }]), sleep: async (ms) => { waits.push(ms); clock.t += ms; } });
  t.after(f.cleanup);
  const { run } = await f.grantAndStart({ suite: 'timed' });
  assert.deepEqual(waits, [1000], 'the 30 s sleep waits only the 1 s left');
  assert.deepEqual([run.devices[0].status, run.devices[0].reason], ['failed', 'suite-timeout']);
  assert.equal(backs(f), 0);
  assert.deepEqual(f.settings.get(f.serials[0]), f.initialSettings());
});

test('F3 round 3: real timers — the hard deadline ends a 30 s sleep after ~1 s and cleanup runs', async (t) => {
  const f = createRunnerFixture({ count: 1, realSleep: true, config: flowConfig([{ action: 'sleep', ms: 30000 }, { action: 'back' }]) });
  t.after(f.cleanup);
  const started = Date.now();
  const { run } = await f.grantAndStart({ suite: 'timed' });
  assert.ok(Date.now() - started < 5000, `finished in ${Date.now() - started} ms`);
  assert.deepEqual([run.devices[0].status, run.devices[0].reason], ['failed', 'suite-timeout']);
  assert.deepEqual(f.settings.get(f.serials[0]), f.initialSettings());
});

test('F3 round 3: cancel during a sleep stops promptly', async (t) => {
  let sleeping = false;
  const f = createRunnerFixture({ count: 1, config: flowConfig([{ action: 'sleep', ms: 30000 }, { action: 'back' }], 60_000), sleep: (_ms, signal) => new Promise((resolve) => {
    sleeping = true;
    signal?.addEventListener('abort', () => resolve(undefined), { once: true });
  }) });
  t.after(f.cleanup);
  const started = await f.runner.start({ workspace: f.workspace, suite: 'timed', source: 'rest', consentHash: await f.hash() });
  for (let i = 0; i < 400 && !sleeping; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(sleeping);
  f.runner.stop(started.run.id, f.workspace);
  const run = await started.done;
  assert.equal(run.devices[0].status, 'cancelled');
  assert.equal(backs(f), 0);
  assert.deepEqual(f.settings.get(f.serials[0]), f.initialSettings());
});

test('F3 round 3: a call queued behind a busy slot past the deadline never runs adb', async (t) => {
  const clock = { t: 9_000_000 };
  /** @type {any} */
  let fixture;
  let blocked = false;
  const f = createRunnerFixture({ count: 1, clock, config: flowConfig([{ action: 'back' }, { action: 'back' }]), hook: (serial, rest) => {
    if (rest.join(' ') === 'shell input keyevent 4' && !blocked) {
      blocked = true;
      // Another holder takes the slot next; it advances the clock past the deadline only once the
      // runner's second call has passed its pre-queue check and waits in the queue.
      void fixture.leases.withDeviceSlot(serial, () => new Promise((resolve) => {
        const tick = () => { if (fixture.leases.stats().queued >= 1) { clock.t += 5000; resolve(undefined); } else setTimeout(tick, 2); };
        tick();
      }));
    }
    return undefined;
  } });
  fixture = f;
  t.after(f.cleanup);
  const { run } = await f.grantAndStart({ suite: 'timed' });
  assert.equal(backs(f), 1, 'the queued second call was refused inside the slot');
  assert.deepEqual([run.devices[0].status, run.devices[0].reason], ['failed', 'suite-timeout']);
});

test('F5 round 3: lock or human app + suite timeout → interrupted; lease-lost and cancel keep their result', async (t) => {
  for (const [state, reason] of [['locked', 'device-locked'], ['busy', 'device-in-human-use']]) {
    const clock = { t: 3_000_000 };
    /** @type {any} */
    let fixture;
    const f = createRunnerFixture({ count: 1, clock, config: flowConfig([{ action: 'sleep', ms: 30000 }]), sleep: async (ms) => {
      fixture.use[fixture.serials[0]] = state; // the human takes the device while the flow waits
      clock.t += ms;
    } });
    fixture = f;
    t.after(f.cleanup);
    const { run } = await f.grantAndStart({ suite: 'timed' });
    assert.deepEqual([run.devices[0].status, run.devices[0].reason], ['interrupted', reason], state);
    assert.ok(run.devices[0].notes.includes('suite-result:failed'));
    assert.deepEqual(f.settings.get(f.serials[0]), f.initialSettings());
  }
  // Cancel while locked: still cancelled.
  /** @type {any} */
  let fixture;
  const f = createRunnerFixture({ count: 1, config: flowConfig([{ action: 'sleep', ms: 30000 }], 60_000), sleep: (_ms, signal) => new Promise((resolve) => {
    fixture.use[fixture.serials[0]] = 'locked';
    signal?.addEventListener('abort', () => resolve(undefined), { once: true });
  }) });
  fixture = f;
  t.after(f.cleanup);
  const started = await f.runner.start({ workspace: f.workspace, suite: 'timed', source: 'rest', consentHash: await f.hash() });
  for (let i = 0; i < 400 && f.use[f.serials[0]] !== 'locked'; i++) await new Promise((r) => setTimeout(r, 5));
  f.runner.stop(started.run.id, f.workspace);
  assert.equal((await started.done).devices[0].status, 'cancelled');
  // Lease lost while locked: still lease-lost.
  const clock = { t: 1_000_000 };
  /** @type {any} */
  let lf;
  const lost = createRunnerFixture({ count: 1, clock, leaseTtlMs: 1000, config: flowConfig([{ action: 'sleep', ms: 30000 }], 60_000), sleep: async () => {
    lf.use[lf.serials[0]] = 'locked';
    clock.t += 5000;
    for (const h of lf.heartbeats) h.fn();
  } });
  lf = lost;
  t.after(lost.cleanup);
  const lostRun = (await lost.grantAndStart({ suite: 'timed' })).run;
  assert.deepEqual([lostRun.devices[0].status, lostRun.devices[0].reason], ['error', 'lease-lost']);
});

test('R1A1-F2: restore refuses a replaced allocation while human control is active', async t => {
  let f, cut = 0;
  f = createRunnerFixture({ count: 1, config: flowConfig([{ action: 'sleep', ms: 10 }], 60000), sleep: async () => {
    const serial = f.serials[0], lease = f.leases.get(serial);
    f.leases.release(serial, lease.owner);
    f.leases.acquire(serial, 'live:human');
    cut = f.calls.length;
  } }); t.after(f.cleanup);
  const { run } = await f.grantAndStart({ suite: 'timed' });
  assert.equal(f.leases.get(f.serials[0]).owner, 'live:human');
  assert.equal(f.calls.length, cut, 'no cleanup ADB call reaches the human-owned device');
  assert.ok(run.devices[0].notes.some(note => JSON.stringify(note).includes('lease-lost')));
});

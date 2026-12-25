import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import express from 'express';
import * as auth from '../lib/auth.js';
import { ANDROID_POOL_DEFAULTS, normalizeAndroidPoolSettings, validateAndroidPoolPatch } from '../lib/android/pool-settings.js';
import { computeMedian, parseProcMeminfo, createAndroidDiagnostics } from '../lib/android/diagnostics.js';
import { createGradleQueue } from '../lib/android/gradle-queue.js';
import { CLEAN_SNAPSHOT_MANIFEST, CLEAN_SNAPSHOT_NAME, computeAvdImageFingerprint, evaluateCleanSnapshotPolicy } from '../lib/android/snapshot-policy.js';
import { createDeviceLeaseManager } from '../lib/android/device-lease.js';
import { createAndroidEmulatorService } from '../lib/android/emulator.js';
import { createAndroidEmulatorPool } from '../lib/android/pool.js';
import { createAndroidTestRunner, runBuildCommand } from '../lib/android/test-runner.js';
import { registerAndroidRoutes } from '../lib/android/routes.js';
import { accessRevision } from '../lib/gui-use/access-revision.js';

const MIN = 60 * 1000;
const readyFs = { existsSync: () => true, accessSync: () => {} };
const flush = () => new Promise((r) => setImmediate(r));
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

async function assertProcessStopped(pid) {
  for (let i = 0; i < 50; i++) {
    try {
      const state = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1][0];
      if (state === 'Z') return;
    } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(`child ${pid} still running after SIGKILL`);
}

function createFakeEmulatorRig({ avds = ['Avd_1', 'Avd_2', 'Avd_3'], settingsRef, bootReady = true, diagnostics, avdHome, fsModule = readyFs } = {}) {
  let time = 1_700_000_000_000;
  let nextPid = 7000;
  let nextTicks = 2000;
  const liveProcs = new Map();
  const spawnedArgs = [];
  const signals = [];
  const externalSerials = new Set();

  const spawn = (_file, args) => {
    spawnedArgs.push([...args]);
    const avd = args[args.indexOf('-avd') + 1];
    const port = Number(args[args.indexOf('-port') + 1]);
    const serial = `emulator-${port}`;
    const pid = nextPid++;
    const startTicks = String(nextTicks++);
    const child = new EventEmitter();
    child.pid = pid;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.unref = () => {};
    liveProcs.set(serial, { serial, avd, port, pid, startTicks, child, ready: bootReady });
    return child;
  };

  const inspectProcess = (pid) => {
    for (const p of liveProcs.values()) {
      if (p.pid === pid) return { cmdline: ['qemu-system-x86_64', '-avd', p.avd, '-port', String(p.port)], startTicks: p.startTicks };
    }
    return null;
  };

  const adbRunner = async (_file, args) => {
    if (args[0] === 'devices') {
      const lines = ['List of devices attached'];
      for (const serial of liveProcs.keys()) lines.push(`${serial}\tdevice`);
      for (const serial of externalSerials) lines.push(`${serial}\tdevice`);
      return Buffer.from(lines.join('\n') + '\n');
    }
    if (args[0] === '-s') {
      const serial = args[1];
      const proc = liveProcs.get(serial);
      if (args[2] === 'emu' && args[3] === 'avd' && args[4] === 'name') {
        return Buffer.from(proc ? `${proc.avd}\nOK\n` : 'External_AVD\nOK\n');
      }
      if (args[2] === 'emu' && args[3] === 'kill') {
        if (proc) {
          liveProcs.delete(serial);
          proc.child.emit('exit', 0);
        }
        return Buffer.from('OK\n');
      }
      if (args[2] === 'shell' && args[3] === 'getprop' && args[4] === 'sys.boot_completed') {
        return Buffer.from(proc?.ready ? '1\n' : '0\n');
      }
      if (args[2] === 'shell' && args[3] === 'pm' && args[4] === 'path') {
        return Buffer.from(proc?.ready ? 'package:/system/framework/framework-res.apk\n' : '\n');
      }
    }
    return Buffer.from('');
  };

  const runner = async (_file, args) => (args[0] === '-list-avds' ? avds.join('\n') + '\n' : '');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-perf-rig-'));
  const emu = createAndroidEmulatorService({
    runner,
    adbRunner,
    spawn,
    fsModule,
    kill: (pid, sig) => { signals.push({ pid, sig }); },
    now: () => time,
    inspectProcess,
    findProcesses: () => [],
    platform: 'linux',
    registryFile: path.join(dir, 'emulators.json'),
    getPoolSettings: () => settingsRef.current,
    diagnostics,
    avdHome,
  });
  const leases = createDeviceLeaseManager({
    now: () => time,
    getPoolSettings: () => settingsRef.current,
    diagnostics,
  });
  const pool = createAndroidEmulatorPool({
    emulator: emu,
    leases,
    getPoolSettings: () => settingsRef.current,
    now: () => time,
    autoSweep: false,
    readyTimeoutMs: 5_000,
    readyPollMs: 10,
    sleepFn: (ms, signal) => new Promise((resolve) => {
      if (signal?.aborted) return resolve();
      const t = setTimeout(done, Math.min(ms, 10));
      function done() { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); }
      signal?.addEventListener('abort', done, { once: true });
    }),
    diagnostics,
  });

  return {
    emu,
    leases,
    pool,
    liveProcs,
    spawnedArgs,
    signals,
    externalSerials,
    advance: (ms) => { time += ms; },
    now: () => time,
    cleanup: () => { pool.dispose(); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

test('pool settings validate new queue, memory pressure and snapshot fields', () => {
  const defaults = normalizeAndroidPoolSettings(null);
  assert.equal(defaults.maxGradleBuilds, 1);
  assert.equal(defaults.maxAdbOps, 8);
  assert.equal(defaults.maxAvdQueue, 16);
  assert.equal(defaults.memoryPressurePercent, 85);
  assert.equal(defaults.pressureIdleShutdownMinutes, 5);
  assert.equal(defaults.cleanSnapshotsEnabled, false);

  assert.equal(validateAndroidPoolPatch({ maxGradleBuilds: 2, maxAdbOps: 12, memoryPressurePercent: 80, pressureIdleShutdownMinutes: 3, cleanSnapshotsEnabled: false }, null).ok, true);
  assert.equal(validateAndroidPoolPatch({ maxGradleBuilds: 5 }, null).ok, false);
  assert.equal(validateAndroidPoolPatch({ maxAdbOps: 0 }, null).ok, false);
  assert.equal(validateAndroidPoolPatch({ memoryPressurePercent: 40 }, null).ok, false);
  assert.equal(validateAndroidPoolPatch({ idleShutdownMinutes: 5, pressureIdleShutdownMinutes: 6 }, null).ok, false);
  assert.equal(validateAndroidPoolPatch({ cleanSnapshotsEnabled: 'yes' }, null).ok, false);
});

test('diagnostics compute medians, parse /proc/meminfo and track reuse and pressure', () => {
  assert.equal(computeMedian([]), null);
  assert.equal(computeMedian([300, 100, 200]), 200);
  assert.equal(computeMedian([100, 200, 300, 400]), 250);

  const mem = parseProcMeminfo('MemTotal:       16000000 kB\nMemFree:         2000000 kB\nMemAvailable:    4000000 kB\n');
  assert.equal(mem.totalBytes, 16000000 * 1024);
  assert.equal(mem.availableBytes, 4000000 * 1024);

  let usedRamPercent = 50;
  const diag = createAndroidDiagnostics({
    sampleHost: () => ({
      sampledAt: '2026-12-15T22:00:00.000Z',
      cpuCores: 8,
      load1m: 1.5,
      load5m: 1.2,
      load15m: 1.0,
      cpuLoadPercent: 18.8,
      totalRamMb: 16000,
      availableRamMb: Math.round(16000 * (100 - usedRamPercent) / 100),
      usedRamMb: Math.round(16000 * usedRamPercent / 100),
      usedRamPercent,
    }),
  });
  diag.recordColdStart(12000);
  diag.recordColdStart(14000);
  diag.recordColdStart(13000);
  diag.recordReusedStart(150);
  diag.recordReusedStart(250);
  diag.recordReusedStart(200);
  diag.recordScreenshot(900);
  diag.recordQueueWait('avd', 40);
  diag.recordQueueWait('gradle', 120);
  diag.recordQueueWait('adb', 15);
  diag.recordSnapshotOutcome({ used: false, reason: 'disabled-by-default' });

  const snap1 = diag.snapshot({ memoryPressurePercent: 85 });
  assert.equal(snap1.memoryPressure.underPressure, false);
  assert.equal(snap1.timings.coldStartMs.medianMs, 13000);
  assert.equal(snap1.timings.reusedStartMs.medianMs, 200);
  assert.equal(snap1.timings.timeToScreenshotMs.medianMs, 900);
  assert.equal(snap1.reuse.reuseRate, 50);

  usedRamPercent = 90;
  const snap2 = diag.snapshot({ memoryPressurePercent: 85 });
  assert.equal(snap2.memoryPressure.underPressure, true);
});

test('separate Gradle, AVD and ADB queues do not block each other and respect dynamic limits', async () => {
  const settingsRef = { current: { ...ANDROID_POOL_DEFAULTS, maxGradleBuilds: 1, maxAdbOps: 2, maxEmulators: 2 } };
  const diag = createAndroidDiagnostics();
  const gradle = createGradleQueue({ getSettings: () => settingsRef.current, maxQueue: 2, diagnostics: diag });
  const leases = createDeviceLeaseManager({ getPoolSettings: () => settingsRef.current, diagnostics: diag });

  const b1 = deferred();
  const b2 = deferred();
  const events = [];

  const p1 = gradle.run(async () => { events.push('gradle-1-start'); await b1.promise; events.push('gradle-1-end'); return 'g1'; }, { owner: 'run-1', requestId: 'g1' });
  const p2 = gradle.run(async () => { events.push('gradle-2-start'); await b2.promise; events.push('gradle-2-end'); return 'g2'; }, { owner: 'run-2', requestId: 'g2' });

  // While Gradle queue is saturated, ADB operations execute immediately without blocking.
  const adbRes = await leases.withDeviceSlot('emulator-5554', async () => 'adb-ok');
  assert.equal(adbRes, 'adb-ok');
  assert.equal(gradle.stats().active, 1);
  assert.equal(gradle.stats().queued, 1);

  // Cancel queued Gradle job #3 without touching running #1 or queued #2.
  const ac3 = new AbortController();
  const p3 = gradle.run(async () => 'g3', { signal: ac3.signal, owner: 'run-3', requestId: 'g3' });
  // Queue is now full (maxQueue = 2: g2, g3); 4th gets gradle-queue-full.
  await assert.rejects(() => gradle.run(async () => 'g4'), { code: 'gradle-queue-full' });

  ac3.abort();
  await assert.rejects(() => p3, { code: 'build-cancelled' });
  assert.equal(gradle.stats().active, 1);
  assert.equal(gradle.stats().queued, 1);

  // Raise maxGradleBuilds dynamically to 2, then pump: g2 starts while g1 still runs.
  settingsRef.current = { ...settingsRef.current, maxGradleBuilds: 2 };
  await new Promise(resolve => setTimeout(resolve, 50));
  await flush();
  assert.equal(gradle.stats().active, 2);

  // Lowering maxGradleBuilds back to 1 does NOT abort the 2 running builds.
  settingsRef.current = { ...settingsRef.current, maxGradleBuilds: 1 };
  const p5 = gradle.run(async () => 'g5', { owner: 'run-5', requestId: 'g5' });
  assert.equal(gradle.stats().active, 2);
  assert.equal(gradle.stats().queued, 1);

  b1.resolve();
  b2.resolve();
  assert.deepEqual(await Promise.all([p1, p2, p5]), ['g1', 'g2', 'g5']);
});

test('ADB queue cancellation removes only the aborted queued caller', async () => {
  const settingsRef = { current: { ...ANDROID_POOL_DEFAULTS, maxAdbOps: 1 } };
  const leases = createDeviceLeaseManager({ getPoolSettings: () => settingsRef.current });
  const gate = deferred();
  const p1 = leases.withDeviceSlot('emulator-5554', () => gate.promise);
  const ac2 = new AbortController();
  const p2 = leases.withDeviceSlot('emulator-5556', async () => 'second', { signal: ac2.signal });
  const p3 = leases.withDeviceSlot('emulator-5558', async () => 'third');

  assert.equal(leases.stats().active, 1);
  assert.equal(leases.stats().queued, 2);

  ac2.abort();
  await assert.rejects(() => p2, { code: 'adb-cancelled' });
  assert.equal(leases.stats().queued, 1);

  gate.resolve('first');
  assert.equal(await p1, 'first');
  assert.equal(await p3, 'third');
});

test('lowering maxEmulators never stops leased, pinned or external emulators', async () => {
  const settingsRef = { current: { ...ANDROID_POOL_DEFAULTS, maxEmulators: 3 } };
  const diag = createAndroidDiagnostics({
    sampleHost: () => ({
      sampledAt: new Date().toISOString(), cpuCores: 8, load1m: 0.5, load5m: 0.5, load15m: 0.5,
      cpuLoadPercent: 6, totalRamMb: 16000, availableRamMb: 10000, usedRamMb: 6000, usedRamPercent: 37.5,
    }),
  });
  const rig = createFakeEmulatorRig({ settingsRef, diagnostics: diag });
  try {
    rig.emu.markAvdClean('Avd_1');
    rig.emu.markAvdClean('Avd_2');
    rig.emu.markAvdClean('Avd_3');
    rig.externalSerials.add('emulator-5580');

    const a1 = await rig.pool.acquire({ workspace: '/ws/a', chatId: 'c1', avd: 'Avd_1' });
    const a2 = await rig.pool.acquire({ workspace: '/ws/b', chatId: 'c2', avd: 'Avd_2' });
    rig.emu.pin(a2.serial, true, { workspace: '/ws/b' });
    rig.pool.release({ serial: a2.serial, chatId: 'c2', allocationId: a2.allocationId, generation: a2.generation, workspace: '/ws/b' });

    // Lower limit to 1 while a1 (leased), a2 (pinned) and emulator-5580 (external) are running.
    settingsRef.current = { ...settingsRef.current, maxEmulators: 1 };
    const sweepRes = await rig.pool.sweep();
    assert.equal(sweepRes.idleClosed.length, 0);
    assert.ok(rig.liveProcs.has(a1.serial), 'leased emulator must stay running');
    assert.ok(rig.liveProcs.has(a2.serial), 'pinned emulator must stay running');
    assert.ok(rig.externalSerials.has('emulator-5580'), 'external emulator must remain untouched');

    // New start is gated by the lowered limit.
    await assert.rejects(
      () => rig.pool.acquire({ workspace: '/ws/c', chatId: 'c3', avd: 'Avd_3', wait: false }),
      { code: 'device-busy' },
    );
  } finally {
    rig.cleanup();
  }
});

test('memory pressure releases idle unpinned managed emulators earlier while protecting leased and pinned ones', async () => {
  let usedRamPercent = 40;
  const settingsRef = {
    current: {
      ...ANDROID_POOL_DEFAULTS,
      maxEmulators: 3,
      idleShutdownMinutes: 30,
      pressureIdleShutdownMinutes: 5,
      memoryPressurePercent: 85,
    },
  };
  const diag = createAndroidDiagnostics({
    sampleHost: () => ({
      sampledAt: new Date().toISOString(), cpuCores: 8, load1m: 1, load5m: 1, load15m: 1,
      cpuLoadPercent: 12.5, totalRamMb: 16000,
      availableRamMb: Math.round(16000 * (100 - usedRamPercent) / 100),
      usedRamMb: Math.round(16000 * usedRamPercent / 100),
      usedRamPercent,
    }),
  });
  const rig = createFakeEmulatorRig({ settingsRef, diagnostics: diag });
  try {
    rig.emu.markAvdClean('Avd_1');
    rig.emu.markAvdClean('Avd_2');
    rig.emu.markAvdClean('Avd_3');

    const idleOne = await rig.pool.acquire({ workspace: '/ws/a', chatId: 'c1', avd: 'Avd_1' });
    const pinnedOne = await rig.pool.acquire({ workspace: '/ws/b', chatId: 'c2', avd: 'Avd_2' });
    const leasedOne = await rig.pool.acquire({ workspace: '/ws/c', chatId: 'c3', avd: 'Avd_3' });

    rig.emu.pin(pinnedOne.serial, true, { workspace: '/ws/b' });
    rig.pool.release({ serial: idleOne.serial, chatId: 'c1', allocationId: idleOne.allocationId, generation: idleOne.generation, workspace: '/ws/a' });
    rig.pool.release({ serial: pinnedOne.serial, chatId: 'c2', allocationId: pinnedOne.allocationId, generation: pinnedOne.generation, workspace: '/ws/b' });

    // Advance 6 minutes (past pressureIdleShutdownMinutes=5, below idleShutdownMinutes=30).
    rig.advance(6 * MIN);

    // Without memory pressure: nothing is closed.
    const normalSweep = await rig.pool.sweep();
    assert.equal(normalSweep.memoryPressure, false);
    assert.equal(normalSweep.idleClosed.length, 0);

    // Under memory pressure (90% >= 85%): ONLY idleOne is closed early.
    usedRamPercent = 90;
    const pressureSweep = await rig.pool.sweep();
    assert.equal(pressureSweep.memoryPressure, true);
    assert.equal(pressureSweep.idleClosed.length, 1);
    assert.equal(pressureSweep.idleClosed[0].serial, idleOne.serial);
    assert.equal(pressureSweep.idleClosed[0].reason, 'memory-pressure');
    assert.ok(!rig.liveProcs.has(idleOne.serial));
    assert.ok(rig.liveProcs.has(pinnedOne.serial), 'pinned emulator must survive memory pressure');
    assert.ok(rig.liveProcs.has(leasedOne.serial), 'leased emulator must survive memory pressure');
  } finally {
    rig.cleanup();
  }
});

test('clean snapshot policy is disabled by default, verifies image version and falls back to cold boot', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-snap-policy-'));
  try {
    const sdkPath = path.join(root, 'sdk');
    const avdHome = path.join(root, 'avd');
    const sysdir = 'system-images/android-35/google_apis/x86_64/';
    const imgDir = path.join(sdkPath, sysdir);
    const avdDir = path.join(avdHome, 'Clean_AVD.avd');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.mkdirSync(path.join(avdDir, 'snapshots', CLEAN_SNAPSHOT_NAME), { recursive: true });
    fs.writeFileSync(path.join(imgDir, 'source.properties'), 'Pkg.Revision=9\nAndroidVersion.ApiLevel=35\nSystemImage.TagId=google_apis\n');
    fs.writeFileSync(path.join(avdHome, 'Clean_AVD.ini'), `path=${avdDir}\n`);
    fs.writeFileSync(path.join(avdDir, 'config.ini'), `image.sysdir.1=${sysdir}\nabi.type=x86_64\n`);

    const cleanBinding = { project: null, dirty: false, cleanVerified: true };

    // 1. Disabled by default.
    const d0 = evaluateCleanSnapshotPolicy({ avd: 'Clean_AVD', cleanProfile: true, binding: cleanBinding, enabled: false, sdkPath, avdHome });
    assert.equal(d0.useSnapshot, false);
    assert.equal(d0.reason, 'disabled-by-default');

    // 2. Dirty or project-bound AVD never uses a clean snapshot.
    const dDirty = evaluateCleanSnapshotPolicy({ avd: 'Clean_AVD', cleanProfile: true, project: '/ws/a', binding: { project: '/ws/a', dirty: true, cleanVerified: false }, enabled: true, sdkPath, avdHome });
    assert.equal(dDirty.useSnapshot, false);
    assert.equal(dDirty.reason, 'dirty-or-project-avd');

    // 3. Missing manifest falls back to cold boot.
    const dMissing = evaluateCleanSnapshotPolicy({ avd: 'Clean_AVD', cleanProfile: true, binding: cleanBinding, enabled: true, sdkPath, avdHome });
    assert.equal(dMissing.useSnapshot, false);
    assert.equal(dMissing.reason, 'snapshot-missing');

    // 4. Imported / user-data snapshot is rejected.
    const fp = computeAvdImageFingerprint('Clean_AVD', { sdkPath, avdHome });
    assert.ok(fp?.fingerprint);
    fs.writeFileSync(path.join(avdDir, CLEAN_SNAPSHOT_MANIFEST), JSON.stringify({
      version: 1,
      snapshotName: CLEAN_SNAPSHOT_NAME,
      cleanVerified: true,
      containsUserData: true,
      imageFingerprint: fp.fingerprint,
    }));
    const dUserData = evaluateCleanSnapshotPolicy({ avd: 'Clean_AVD', cleanProfile: true, binding: cleanBinding, enabled: true, sdkPath, avdHome });
    assert.equal(dUserData.useSnapshot, false);
    assert.equal(dUserData.reason, 'snapshot-unverified');

    // 5. Verified clean snapshot with matching image fingerprint is accepted.
    fs.writeFileSync(path.join(avdDir, CLEAN_SNAPSHOT_MANIFEST), JSON.stringify({
      version: 1,
      snapshotName: CLEAN_SNAPSHOT_NAME,
      cleanVerified: true,
      containsUserData: false,
      imageFingerprint: fp.fingerprint,
    }));
    const dOk = evaluateCleanSnapshotPolicy({ avd: 'Clean_AVD', cleanProfile: true, binding: cleanBinding, enabled: true, sdkPath, avdHome });
    assert.equal(dOk.useSnapshot, true);
    assert.equal(dOk.snapshotName, CLEAN_SNAPSHOT_NAME);

    // 6. System image revision bump invalidates fingerprint -> cold boot fallback.
    fs.writeFileSync(path.join(imgDir, 'source.properties'), 'Pkg.Revision=10\nAndroidVersion.ApiLevel=35\nSystemImage.TagId=google_apis\n');
    const dBump = evaluateCleanSnapshotPolicy({ avd: 'Clean_AVD', cleanProfile: true, binding: cleanBinding, enabled: true, sdkPath, avdHome });
    assert.equal(dBump.useSnapshot, false);
    assert.equal(dBump.reason, 'image-version-mismatch');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('hung boot timeout and starting-stage cancellation stop only the owned booting emulator', async () => {
  const settingsRef = { current: { ...ANDROID_POOL_DEFAULTS, maxEmulators: 2 } };
  const rig = createFakeEmulatorRig({ settingsRef, bootReady: false });
  try {
    rig.emu.markAvdClean('Avd_1');
    rig.emu.markAvdClean('Avd_2');

    // Cancel while starting (boot never completes).
    const ac = new AbortController();
    const p1 = rig.pool.acquire({ workspace: '/ws/a', chatId: 'c1', avd: 'Avd_1', signal: ac.signal });
    await flush();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(rig.liveProcs.size, 1);
    ac.abort();
    await assert.rejects(() => p1, { code: 'acquire-cancelled' });
    await flush();
    assert.equal(rig.liveProcs.size, 0, 'cancelled starting emulator must be stopped with zero orphans');
    assert.equal(rig.leases.list().length, 0, 'cancelled starting emulator must leave zero leases');

    // Hung boot timeout (readyTimeoutMs = 50ms via short queue timeout).
    const p2 = rig.pool.acquire({ workspace: '/ws/b', chatId: 'c2', avd: 'Avd_2', timeoutMs: 80 });
    await assert.rejects(() => p2, (err) => err.code === 'acquire-timeout' || err.code === 'emulator-boot-timeout');
    await flush();
    assert.equal(rig.liveProcs.size, 0, 'hung boot timeout must stop owned booting emulator');
    assert.equal(rig.leases.list().length, 0);
  } finally {
    rig.cleanup();
  }
});

test('cancelling a running build kills its entire process group leaving zero orphan grandchildren', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-build-cancel-'));
  const childPidFile = path.join(dir, 'grandchild.pid');
  try {
    const ac = new AbortController();
    const script = [
      'const { spawn } = require("node:child_process");',
      'const fs = require("node:fs");',
      `const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });`,
      `fs.writeFileSync(${JSON.stringify(childPidFile)}, String(c.pid));`,
      'setInterval(() => {}, 1000);',
    ].join(' ');
    const promise = runBuildCommand([process.execPath, '-e', script], { cwd: dir, timeoutMs: 15_000, signal: ac.signal });
    for (let i = 0; i < 60 && !fs.existsSync(childPidFile); i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(fs.existsSync(childPidFile), 'grandchild PID file should exist before cancel');
    const grandchildPid = Number(fs.readFileSync(childPidFile, 'utf8').trim());
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 1);

    ac.abort();
    const res = await promise;
    assert.equal(res.error, 'test-run-cancelled');

    // Give the OS a moment to reap the killed process group, then verify grandchild is gone.
    let alive = true;
    for (let i = 0; i < 20; i++) {
      try { process.kill(grandchildPid, 0); } catch (err) { if (err.code === 'ESRCH') { alive = false; break; } }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(alive, false, `grandchild PID ${grandchildPid} must not survive build cancellation`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('low disk space precheck fails cleanly before touching any device', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-low-disk-'));
  try {
    fs.mkdirSync(path.join(ws, '.cretli'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.cretli', 'android-test.json'), JSON.stringify({
      build: [['true']],
      apks: { app: 'app.apk', package: 'com.example.app' },
      suites: { smoke: { type: 'smoke' } },
    }));
    const runner = createAndroidTestRunner({
      toolCheck: async () => ({
        jdk: { ok: true },
        adb: { ok: true },
        sdk: { ok: true },
        kvm: { ok: true },
        avd: { ok: true, names: ['Pixel_A'] },
        disk: { ok: false, freeBytes: 256 * 1024 * 1024, reason: 'less-than-2gb-free' },
      }),
    });
    await assert.rejects(
      () => runner.prepare({ workspace: ws }),
      (err) => err.code === 'android-environment-not-ready' && /less-than-2gb-free/.test(err.detail || ''),
    );
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('REST emulator/status exposes host diagnostics, separate queues and poolSettings', async () => {
  auth.setPassword('android-perf-route-test');
  const token = auth.createSession();
  const app = express();
  app.use(express.json());
  registerAndroidRoutes(app, {
    readSettings: () => ({}),
    emulatorService: {
      status: async () => ({ emulatorAvailable: true, avds: ['Pixel_A'], kvm: { available: true }, running: [], starting: 0, occupied: 0, maxEmulators: 2 }),
      sampleManagedProcesses: () => [],
    },
    pool: {
      getQueueStatus: () => ({ queueLength: 0, queued: [] }),
      poolConfig: () => normalizeAndroidPoolSettings(null),
    },
    service: { list: async () => [] },
    fleet: { list: async () => [] },
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  try {
    const port = server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/api/devices/android/emulator/status?workspaceFolder=/ws/test`, {
      headers: { Cookie: `cr_session=${token}` },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.poolSettings.maxGradleBuilds, 1);
    assert.equal(body.poolSettings.cleanSnapshotsEnabled, false);
    assert.ok(body.diagnostics.host.totalRamMb > 0);
    assert.ok(body.diagnostics.queues.avd);
    assert.ok(body.diagnostics.queues.gradle);
    assert.ok(body.diagnostics.queues.adb);
    assert.ok(body.diagnostics.timings.coldStartMs);
    assert.ok(body.diagnostics.snapshots);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});

for (const failure of ['abort', 'timeout', 'lease', 'after-lease-abort', 'activity-error']) {
  test(`F1: cleanup when ${failure} occurs before emu.start returns`, async () => {
    const settingsRef = { current: { ...ANDROID_POOL_DEFAULTS } };
    const rig = createFakeEmulatorRig({ settingsRef });
    rig.emu.markAvdClean('Avd_1');
    const gate = deferred();
    const started = deferred();
    const original = rig.emu.start;
    rig.emu.start = async (...args) => { const result = await original(...args); started.resolve(); await gate.promise; return result; };
    const ac = new AbortController();
    if (failure === 'after-lease-abort') rig.emu.noteActivity = () => ac.abort();
    if (failure === 'activity-error') rig.emu.noteActivity = () => { throw Object.assign(new Error('activity failure'), { code: 'activity-failed' }); };
    if (failure === 'lease') rig.leases.acquire = () => { throw Object.assign(new Error('lease failure'), { code: 'lease-failed' }); };
    try {
      const acquire = rig.pool.acquire({ workspace: '/ws/a', chatId: 'c1', avd: 'Avd_1', signal: ac.signal });
      const rejected = assert.rejects(acquire, { code: ['abort', 'after-lease-abort'].includes(failure) ? 'acquire-cancelled' : failure === 'timeout' ? 'acquire-timeout' : failure === 'activity-error' ? 'activity-failed' : 'lease-failed' });
      await started.promise;
      if (failure === 'abort') ac.abort();
      if (failure === 'timeout') rig.advance(6 * MIN);
      gate.resolve();
      await rejected;
      await flush();
      assert.equal(rig.liveProcs.size, 0);
      assert.equal(rig.leases.list().length, 0);
      assert.equal(rig.pool.getQueueStatus().queueLength, 0);
    } finally { gate.resolve(); rig.cleanup(); }
  });
}

for (const cancellation of ['abort', 'timeout']) {
  test(`F2: exited launcher with inherited pipes releases Gradle slot on ${cancellation}`, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-exited-build-'));
    const pidFile = path.join(dir, 'child.pid');
    const ac = new AbortController();
    const queue = createGradleQueue({ maxConcurrency: 1 });
    const script = `const {spawn}=require('node:child_process'); const fs=require('node:fs'); const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'}); fs.writeFileSync(${JSON.stringify(pidFile)},String(c.pid)); c.unref(); process.exit(0);`;
    let pid;
    try {
      const result = queue.run(({ signal }) => runBuildCommand([process.execPath, '-e', script], { cwd: dir, timeoutMs: cancellation === 'timeout' ? 350 : 2000, signal }), { signal: ac.signal });
      for (let i=0; i<100 && !fs.existsSync(pidFile); i++) await new Promise(r=>setTimeout(r,10));
      pid = Number(fs.readFileSync(pidFile,'utf8'));
      await new Promise(r=>setTimeout(r,80));
      if (cancellation === 'abort') ac.abort();
      const completed = await Promise.race([result, new Promise((_,reject)=>{const t=setTimeout(()=>reject(new Error('build promise hung')),3000); t.unref();})]);
      assert.equal(completed.error, cancellation === 'abort' ? 'test-run-cancelled' : 'build-timeout');
      assert.equal(await queue.run(async()=> 'next-build'), 'next-build');
      await assertProcessStopped(pid);
    } finally { if(pid) {try{process.kill(pid,'SIGKILL');}catch{}} fs.rmSync(dir,{recursive:true,force:true}); }
  });
}

for (const cancellation of ['abort', 'timeout']) {
  test(`R1A2-N2: POSIX without /proc kills a live launcher and frees the Gradle slot on ${cancellation}`, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-no-proc-build-'));
    const pidFile = path.join(dir, 'child.pid');
    const ac = new AbortController();
    const queue = createGradleQueue({ maxConcurrency: 1 });
    const script = `const {spawn}=require('node:child_process'); const fs=require('node:fs'); const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'}); fs.writeFileSync(${JSON.stringify(pidFile)},String(c.pid)); setInterval(()=>{},1000);`;
    let pid;
    try {
      const result = queue.run(({ signal }) => runBuildCommand([process.execPath, '-e', script], { cwd: dir, timeoutMs: cancellation === 'timeout' ? 350 : 2000, signal, platform: 'darwin', inspectProcess: () => null }), { signal: ac.signal });
      for (let i = 0; i < 100 && !fs.existsSync(pidFile); i++) await new Promise(resolve => setTimeout(resolve, 10));
      pid = Number(fs.readFileSync(pidFile, 'utf8'));
      if (cancellation === 'abort') ac.abort();
      const completed = await Promise.race([result, new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('build promise hung')), 3000); timer.unref(); })]);
      assert.equal(completed.error, cancellation === 'abort' ? 'test-run-cancelled' : 'build-timeout');
      assert.equal(await queue.run(async () => 'next-build'), 'next-build');
      await assertProcessStopped(pid);
    } finally { if (pid) { try { process.kill(pid, 'SIGKILL'); } catch {} } queue.dispose(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
}

test('F3: managed process diagnostics respect workspace project access', async () => {
  const settingsRef = { current: { ...ANDROID_POOL_DEFAULTS } };
  const rig = createFakeEmulatorRig({ settingsRef });
  try {
    rig.emu.markAvdClean('Avd_1'); rig.emu.markAvdClean('Avd_2');
    const a = await rig.pool.acquire({ workspace: '/ws/a', chatId: 'a', avd: 'Avd_1' });
    await rig.pool.acquire({ workspace: '/ws/b', chatId: 'b', avd: 'Avd_2' });
    assert.deepEqual(rig.emu.sampleManagedProcesses({ workspace: '/ws/a' }).map(p => p.serial), [a.serial]);
    assert.deepEqual(rig.emu.sampleManagedProcesses({ workspace: '/ws/c' }), []);
  } finally { rig.cleanup(); }
});

test('F7: CPU measures tick deltas over a stated clock and sample period, guards recycled PIDs', async () => {
  const { createProcessCpuSampler } = await import('../lib/android/diagnostics.js');
  let at = 0;
  const sample = createProcessCpuSampler({ clockTicksPerSecond: 100, now: () => at });
  const stats = (ticks, startTicks = '1') => ({ members: [{ pid: 3, startTicks, cpuTicks: ticks }] });
  assert.equal(sample('a', stats(500)).cpuPercent, null);
  at = 2000;
  assert.deepEqual(sample('a', stats(600)), { cpuPercent: 50, cpuSampleMs: 2000, clockTicksPerSecond: 100 });
  at = 3000;
  assert.equal(sample('a', stats(800, '2')).cpuPercent, 0);
});

test('F8/F10: real settings PATCH requires owner session and CSRF, persists queue limits', async () => {
  const { registerSettingsRoutes } = await import('../lib/routes/settings-routes.js');
  const { getAndroidPoolSettings } = await import('../lib/persist/settings.js');
  const { installWidgetApiGate } = await import('../lib/widget/widget-http.ts');
  const { createWidgetInstallation, createWidgetAccessToken } = await import('../lib/widget/widget-installations.ts');
  const installation = createWidgetInstallation({ name: 'Android settings non-owner', workspaceFolder: '/ws/test', model: 'auto', allowedOrigins: ['https://android.example.test'], permissions: ['context'], enabled: true });
  const widgetToken = createWidgetAccessToken({ installationId: installation.id, origin: 'https://android.example.test', pageSessionId: 'android-settings-non-owner' });
  auth.setPassword('android-settings-test');
  const token = auth.createSession();
  const app = express(); app.use(express.json()); app.use(auth.requireAuth); installWidgetApiGate(app);
  registerSettingsRoutes(app, { port: 0, useHttps: false, serverInstanceToken: 'test', frontHotFallbackEnabled: false, getLanHost: () => null, getConfiguredWorkspaceSelection: () => ({ workspaceFile: '', workspaceFolder: '' }), isSessionSyncEnabled: () => false });
  const server = app.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r));
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/settings`;
    const body = JSON.stringify({ androidPool: { maxGradleBuilds: 2, maxGradleQueue: 13, maxAvdQueue: 23 } });
    assert.equal((await fetch(url, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body })).status, 401);
    assert.equal((await fetch(url, { method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${widgetToken}` }, body })).status, 403);
    const headers = { 'Content-Type': 'application/json', Cookie: `cr_session=${token}` };
    assert.equal((await fetch(url, { method: 'PATCH', headers, body })).status, 403);
    headers[auth.AUTH_CSRF_HEADER] = auth.getCsrfTokenForSessionToken(token);
    const response = await fetch(url, { method: 'PATCH', headers, body });
    assert.equal(response.status, 200, await response.text());
    assert.equal(getAndroidPoolSettings().maxGradleQueue, 13);
    assert.equal(getAndroidPoolSettings().maxAvdQueue, 23);
  } finally { server.closeAllConnections(); await new Promise(r=>server.close(r)); }
});

test('F5: failed settings reload blocks the production save method', async () => {
  const vm = await import('node:vm');
  const source = fs.readFileSync(new URL('../app_front/features/devices/androidDeviceSettings.js', import.meta.url), 'utf8');
  const start = source.indexOf('  async loadPoolSettings()');
  const end = source.indexOf('  renderPoolSettings()', start);
  let writes = 0;
  const ctx = vm.createContext({ t: key => key, cretliApiFetch: async (_url, options) => { if (options.method === 'PATCH') writes++; return { ok: false, status: 503 }; } });
  const Form = vm.runInContext(`(class { requestUpdate() {} ${source.slice(start, end)} })`, ctx);
  const form = new Form(); form.poolForm = { maxEmulators: 2 }; form.poolLoaded = true;
  await form.loadPoolSettings();
  assert.equal(form.poolLoaded, false);
  await form.savePoolSettings();
  assert.equal(writes, 0);
  assert.equal(form.poolStatus, 'androidPoolSettings.loadFailed');
});

for (const noProc of [false, true]) test(`F6/R1A2-N2: SIGTERM cleanup stops private detached builds ${noProc ? 'without /proc while launcher lives' : 'after launcher exit'}`, async () => {
  const { spawn } = await import('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-shutdown-build-'));
  const pidFile = path.join(dir, 'child.pid');
  const script = `const {spawn}=require('node:child_process'); const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'}); require('node:fs').writeFileSync(${JSON.stringify(pidFile)},String(c.pid)); ${noProc ? 'setInterval(()=>{},1000);' : 'c.unref(); process.exit(0);'}`;
  const wrapper = `import {runBuildCommand,stopAndroidBuilds} from ${JSON.stringify(new URL('../lib/android/test-runner.js',import.meta.url).href)}; process.on('SIGTERM',stopAndroidBuilds); const r=await runBuildCommand([process.execPath,'-e',${JSON.stringify(script)}],{cwd:${JSON.stringify(dir)},timeoutMs:10000${noProc ? ",platform:'darwin',inspectProcess:()=>null" : ''}}); console.log(JSON.stringify(r));`;
  const child = spawn(process.execPath, ['--input-type=module','-e',wrapper], { env: process.env, stdio: ['ignore','pipe','pipe'] });
  let output=''; child.stdout.on('data', b=>{output+=b;});
  const closed = new Promise(resolve=>child.once('close', resolve));
  let pid;
  try {
    for(let i=0;i<200 && !fs.existsSync(pidFile);i++) await new Promise(r=>setTimeout(r,10));
    pid=Number(fs.readFileSync(pidFile,'utf8'));
    await new Promise(r=>setTimeout(r,80));
    child.kill('SIGTERM');
    assert.equal(await closed,0);
    assert.equal(JSON.parse(output).error,'test-run-cancelled');
    await assertProcessStopped(pid);
    const server=fs.readFileSync(new URL('../server.js',import.meta.url),'utf8');
    assert.match(server,/stopAndroidBuilds\(\);\s+beginServerShutdown\(\)/);
  } finally {child.kill('SIGKILL'); if(pid){try{process.kill(pid,'SIGKILL');}catch{}} fs.rmSync(dir,{recursive:true,force:true});}
});

for (const protection of ['pin', 'lease', 'new-generation']) {
  test(`F1: failed allocation preserves ${protection} protection`, async () => {
    const settingsRef={current:{...ANDROID_POOL_DEFAULTS}};
    const rig=createFakeEmulatorRig({settingsRef}); rig.emu.markAvdClean('Avd_1');
    const original=rig.emu.start; const ac=new AbortController();
    rig.emu.start=async (...args)=>{
      const started=await original(...args);
      if(protection==='pin') rig.emu.pin(started.serial,true,{workspace:'/ws/a'});
      if(protection==='lease') rig.leases.acquire(started.serial,'mcp:other',{generation:started.generation});
      if(protection==='new-generation') { const read=rig.emu.getManagedRecord; rig.emu.getManagedRecord=(serial)=>({...read(serial),generation:started.generation+1}); }
      ac.abort(); return started;
    };
    try {
      await assert.rejects(rig.pool.acquire({workspace:'/ws/a',chatId:'a',avd:'Avd_1',signal:ac.signal}),{code:'acquire-cancelled'});
      assert.equal(rig.liveProcs.size,1);
    } finally {rig.cleanup();}
  });
}

test('F9: durable settings update immediately wakes the shared Gradle scheduler', async () => {
  const {saveSettings,loadSettings}=await import('../lib/persist/settings.js');
  const settings=loadSettings(); settings.androidPool={...ANDROID_POOL_DEFAULTS,maxGradleBuilds:1}; saveSettings(settings);
  const queue=createGradleQueue(); const one=deferred(); const two=deferred();
  try {
    const a=queue.run(()=>one.promise); const b=queue.run(()=>two.promise);
    await flush(); assert.equal(queue.stats().queued,1);
    settings.androidPool.maxGradleBuilds=2; saveSettings(settings);
    assert.equal(queue.stats().active,2);
    one.resolve(); two.resolve(); await Promise.all([a,b]);
  } finally {one.resolve();two.resolve();queue.dispose();}
});

test('F4/F14: legacy snapshot flags never activate snapshot loading in production start', async () => {
  assert.equal(normalizeAndroidPoolSettings({ cleanSnapshotsEnabled: true }).cleanSnapshotsEnabled, false);
  assert.equal(validateAndroidPoolPatch({ cleanSnapshotsEnabled: true }, null).ok, false);
  const settingsRef={current:{...ANDROID_POOL_DEFAULTS,cleanSnapshotsEnabled:true}};
  const rig=createFakeEmulatorRig({settingsRef});
  try {
    rig.emu.markAvdClean('Avd_1');
    await rig.emu.start('Avd_1',{cleanProfile:true});
    assert.ok(rig.spawnedArgs[0].includes('-no-snapshot-load'));
    assert.ok(rig.spawnedArgs[0].includes('-no-snapshot-save'));
    assert.ok(!rig.spawnedArgs[0].includes('-snapshot'));
  } finally {rig.cleanup();}
});

test('a new emulator assignment moves the GUI access revision, claiming it again does not', async () => {
  const rig = createFakeEmulatorRig({ settingsRef: { current: { ...ANDROID_POOL_DEFAULTS } } });
  try {
    let before = accessRevision();
    rig.emu.markAvdClean('Avd_1');
    assert.equal(accessRevision(), before + 1);
    const acquired = await rig.pool.acquire({ workspace: '/ws/a', chatId: 'c1', avd: 'Avd_1' });
    rig.emu.claimInstance(acquired.serial, { project: '/ws/a' });
    before = accessRevision();
    assert.equal(rig.emu.claimInstance(acquired.serial, { project: '/ws/a' }), true);
    assert.equal(accessRevision(), before);
  } finally {
    rig.cleanup();
  }
});

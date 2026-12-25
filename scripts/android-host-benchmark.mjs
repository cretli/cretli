/** Reproducible isolated benchmark using an already installed SDK image; never accepts licenses. */
import fs from 'node:fs';
import { emulatorStorageRoot } from '../lib/android/emulator-storage.js';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const cpuOnly = process.argv.includes('--cpu-only');
const sdk = process.env.ANDROID_SDK_ROOT || process.env.ANDROID_HOME;
if (!sdk) throw new Error('Set ANDROID_SDK_ROOT to an existing SDK.');
const image = process.env.CRETLI_BENCH_IMAGE || 'system-images/android-35/google_apis/x86_64/';
if (!fs.existsSync(path.join(sdk, image, 'system.img'))) throw new Error('Install the selected SDK image separately.');
const root = fs.mkdtempSync(path.join(process.platform === 'linux' ? emulatorStorageRoot() : os.tmpdir(), 'cretli-host-benchmark-'));
const avdHome = path.join(root, 'avd');
fs.mkdirSync(avdHome);
process.env.ANDROID_AVD_HOME = avdHome;
process.env.CRETLI_DATA_DIR = path.join(root, 'runtime');
process.env.CURSOR_REMOTE_DATA_DIR = process.env.CRETLI_DATA_DIR;
const { createAndroidEmulatorService } = await import('../lib/android/emulator.js');
const { createDeviceLeaseManager } = await import('../lib/android/device-lease.js');
const { createAndroidEmulatorPool } = await import('../lib/android/pool.js');
const { sampleHostResources, computeMedian } = await import('../lib/android/diagnostics.js');
const { ANDROID_POOL_DEFAULTS } = await import('../lib/android/pool-settings.js');
const settings = { ...ANDROID_POOL_DEFAULTS, maxEmulators: 3 };
const leases = createDeviceLeaseManager({ getPoolSettings: () => settings });
const emu = createAndroidEmulatorService({ env: { ...process.env, ANDROID_HOME: sdk }, avdHome, registryFile: path.join(root, 'registry.json'), getPoolSettings: () => settings });
const pool = createAndroidEmulatorPool({ emulator: emu, leases, getPoolSettings: () => settings, autoSweep: false });
const report = { timestamp: new Date().toISOString(), cpuOnly, image, variants: [] };
const own = [];
const controller = new AbortController();
const abort = () => controller.abort();
process.once('SIGINT', abort);
process.once('SIGTERM', abort);
try {
  for (const count of cpuOnly ? [1] : [1, 2, 3]) {
    const host = sampleHostResources();
    const requiredMb = count * 3600 + 1200;
    if (host.availableRamMb < requiredMb) { report.variants.push({ count, skipped: 'ram-guard', availableRamMb: host.availableRamMb, requiredMb }); continue; }
    const trials = [];
    for (let trial = 0; trial < (cpuOnly ? 1 : 3); trial++) {
      const starts = [];
      for (let i = 0; i < count; i++) {
        const name = `cretli_bench_${count}_${trial}_${i}`;
        const dir = path.join(avdHome, `${name}.avd`);
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(avdHome, `${name}.ini`), `path=${dir}\ntarget=android-35\n`);
        fs.writeFileSync(path.join(dir, 'config.ini'), `AvdId=${name}\navd.ini.displayname=${name}\nimage.sysdir.1=${image}\nabi.type=x86_64\nhw.cpu.arch=x86_64\nhw.cpu.ncore=4\nhw.ramSize=2048\nhw.lcd.width=1080\nhw.lcd.height=1920\nhw.lcd.density=420\nhw.gpu.enabled=yes\nhw.gpu.mode=swiftshader_indirect\ndisk.dataPartition.size=2G\n`);
        emu.markAvdClean(name);
        const at = performance.now();
        const allocation = await pool.acquire({ workspace: root, chatId: `bench-${i}`, avd: name, timeoutMs: 180000, signal: controller.signal });
        own.push(allocation);
        starts.push({ allocation, coldMs: performance.now() - at });
      }
      const cpuSamples = [];
      for (let n = 0; n < 4; n++) {
        const processes = emu.sampleManagedProcesses({ workspace: root });
        cpuSamples.push({ sampledAt: new Date().toISOString(), processes, host: sampleHostResources() });
        if (n < 3) await new Promise(resolve => setTimeout(resolve, 1000));
      }
      const shotAt = performance.now();
      execFileSync(path.join(sdk, 'platform-tools/adb'), ['-s', own[0].serial, 'exec-out', 'screencap', '-p'], { timeout: 15000, stdio: ['ignore', 'ignore', 'pipe'] });
      const screenshotMs = performance.now() - shotAt;
      for (const a of own) pool.release({ ...a, chatId: a.owner?.split(':').slice(1).join(':') || `bench-${own.indexOf(a)}`, workspace: root });
      const reuseAt = performance.now();
      const reused = await pool.acquire({ workspace: root, chatId: 'reuse', avd: starts[0].allocation.avd });
      const reusedMs = performance.now() - reuseAt;
      pool.release({ ...reused, chatId: 'reuse', workspace: root });
      trials.push({ coldMs: starts.map(s => s.coldMs), reusedMs, queueWaitMs: reused.queueWaitMs, screenshotMs, cpuSamples });
      for (const a of own.splice(0)) await emu.stop(a.serial, { workspace: root });
    }
    report.variants.push({ count, trials, medianColdMs: computeMedian(trials.flatMap(t => t.coldMs)), medianReuseMs: computeMedian(trials.map(t => t.reusedMs)) });
  }
} finally {
  for (const a of own) { try { await emu.stop(a.serial, { workspace: root }); } catch { /* Report cleanup failures via remaining process records. */ } }
  report.remaining = emu.listManagedRecords().filter(r => !r.exited).map(r => ({ serial: r.serial, pid: r.pid }));
  pool.dispose();
  process.removeListener('SIGINT', abort);
  process.removeListener('SIGTERM', abort);
  console.log(JSON.stringify(report, null, 2));
  if (!report.remaining.length) fs.rmSync(root, { recursive: true, force: true });
}

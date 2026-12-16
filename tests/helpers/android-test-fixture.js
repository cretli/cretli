/**
 * Fake ADB + fake build fixture for the Android test runner. Uses the real
 * devices registry, fleet, access policy and lease manager; only the ADB
 * transport, the human-use classifier, the build and aapt2 are fakes.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createDevicesStore } from '../../lib/devices/store.js';
import { createDevicesService } from '../../lib/devices/service.js';
import { createAndroidFleet } from '../../lib/android/fleet.js';
import { createAndroidAccessPolicy } from '../../lib/android/access-policy.js';
import { createDeviceLeaseManager } from '../../lib/android/device-lease.js';
import { createAndroidTestRunner } from '../../lib/android/test-runner.js';
import { createAndroidTestHistory } from '../../lib/android/test-history.js';
import { createAndroidTestConsent } from '../../lib/android/test-consent.js';

export const PKG = 'com.example.app';
export const PNG = (() => { const b = Buffer.alloc(40); Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(b); b.write('IHDR', 12); return b; })();

export const BASE_CONFIG = {
  build: [['./gradlew', '--console=plain', ':app:assembleDebug', ':app:assembleDebugAndroidTest']],
  apks: { app: 'app/app-debug.apk', test: 'app/app-debug-androidTest.apk', package: PKG },
  postInstall: { restoreAccessibility: [`${PKG}/.A11yService`] },
  disableAnimations: true,
  demoMode: true,
  suites: {
    unit: { type: 'instrumentation' },
    flow: { type: 'flow', steps: [{ action: 'launch' }, { action: 'orientation', value: 'landscape' }, { action: 'tap', text: 'Start' }, { action: 'screenshot', name: 'after-start' }] },
    broken: { type: 'flow', steps: [{ action: 'orientation', value: 'landscape' }, { action: 'tap', text: 'Missing button' }] },
    slow: { type: 'instrumentation' },
    smoke: { type: 'smoke', monkeyEvents: 10 },
  },
};

export const INSTRUMENTATION_PASS = [
  'INSTRUMENTATION_STATUS: class=com.example.AppTest', 'INSTRUMENTATION_STATUS: test=opens', 'INSTRUMENTATION_STATUS_CODE: 1',
  'INSTRUMENTATION_STATUS: class=com.example.AppTest', 'INSTRUMENTATION_STATUS: test=opens', 'INSTRUMENTATION_STATUS_CODE: 0',
  'INSTRUMENTATION_RESULT: stream=OK (1 test)', 'INSTRUMENTATION_CODE: -1',
].join('\n');

export const UI_XML = '<?xml version="1.0" encoding="UTF-8"?><hierarchy rotation="1"><node text="" resource-id="" content-desc="" clickable="false" bounds="[0,0][2400,1080]"><node text="Start" resource-id="com.example.app:id/start" content-desc="" clickable="true" bounds="[100,200][300,260]" /></node></hierarchy>';

/** Initial secure/global/system settings of every fake device. */
const initialSettings = () => ({
  'secure/enabled_accessibility_services': `${PKG}/.A11yService:com.other/.Reader`,
  'global/stay_on_while_plugged_in': '0',
  'global/window_animation_scale': '1.0',
  'global/transition_animation_scale': '1.0',
  'global/animator_duration_scale': '1.0',
  'system/accelerometer_rotation': '1',
  'system/user_rotation': '0',
});

const unquote = (v) => (v.startsWith("'") && v.endsWith("'") ? v.slice(1, -1).replaceAll("'\\''", "'") : v);

/**
 * @param {{ count?: number, config?: Record<string, any>, use?: Record<string, string>, logcat?: Record<string, string>, sdk?: Record<string, number>, abis?: Record<string, string>, apk?: Record<string, any>, instrumentation?: (serial: string, args: string[]) => string, buildHook?: (cwd: string) => void, buildResult?: { code: number, output: string }, extraConnected?: string[], apkInfo?: Function, hook?: (serial: string, rest: string[], state: Record<string, string>, options: any) => any, clock?: { t: number }, sleep?: (ms: number, signal?: AbortSignal) => Promise<void>, realSleep?: boolean, leaseTtlMs?: number, toolCheck?: Function, emulator?: any }} [opts]
 */
export function createRunnerFixture(opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'android-test-run-'));
  const workspace = path.join(root, 'ws');
  fs.mkdirSync(path.join(workspace, '.cretli'), { recursive: true });
  fs.mkdirSync(path.join(workspace, 'app'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'app', 'app-debug.apk'), 'apk');
  fs.writeFileSync(path.join(workspace, 'app', 'app-debug-androidTest.apk'), 'apk');
  const writeConfig = (config) => fs.writeFileSync(path.join(workspace, '.cretli', 'android-test.json'), JSON.stringify(config, null, 2));
  writeConfig(opts.config || BASE_CONFIG);
  const realWorkspace = fs.realpathSync(workspace);

  const count = opts.count ?? 5;
  const serials = Array.from({ length: count }, (_v, i) => `172.16.7.${21 + i}:5555`);
  const devices = createDevicesService({ store: createDevicesStore({ file: path.join(root, 'devices.json') }) });
  const ids = serials.map((serial, i) => devices.create({ platform: 'android', kind: 'adb-wifi', name: `Phone ${i}`, host: serial.split(':')[0], port: 5555, testPool: true, personal: false }).device.id);
  const connected = [...serials, ...(opts.extraConnected || [])];
  const adbService = { list: async () => connected.map((serial) => ({ serial, model: serial })) };
  const clock = opts.clock || null;
  const now = clock ? () => clock.t : Date.now;
  const leases = createDeviceLeaseManager({ now });
  const use = opts.use || {};
  const classify = async (serial) => ({ state: use[serial] || 'free', reason: 'fake' });
  const fleet = createAndroidFleet({ devices, adbService, leases, getAdbPath: () => 'adb', classify });
  const policy = createAndroidAccessPolicy({ fleet, classify });

  /** @type {Map<string, Record<string, string>>} */
  const settings = new Map(connected.map((s) => [s, initialSettings()]));
  const calls = [];
  const installs = [];
  const log = (serial, args) => calls.push({ serial, args, at: performance.now() });
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const aborted = () => Object.assign(new Error('adb-failed'), { code: 'adb-failed' });

  async function runner(_file, args, options = {}) {
    const [flag, serial, ...rest] = args;
    if (flag !== '-s') throw new Error('expected -s serial');
    log(serial, rest);
    const state = settings.get(serial) || initialSettings();
    if (opts.hook) {
      const hooked = await opts.hook(serial, rest, state, options);
      if (hooked !== undefined) return hooked;
    }
    if (rest[0] === 'install') {
      const start = performance.now();
      await delay(40);
      installs.push({ serial, start, end: performance.now(), apk: rest.at(-1) });
      // Reinstalling an app disables its accessibility service, like Android does.
      state['secure/enabled_accessibility_services'] = 'com.other/.Reader';
      return Buffer.from('Performing Streamed Install\nSuccess\n');
    }
    if (rest[0] === 'logcat') return Buffer.from(opts.logcat?.[serial] || '11-01 10:00:00.000  100  100 I ActivityManager: Start proc com.example.app\n');
    if (rest[0] === 'pull') { fs.writeFileSync(rest[2], 'mp4'); return Buffer.from('1 file pulled'); }
    if (rest[0] === 'exec-out') {
      if (rest[1] === 'screencap') return PNG;
      if (rest[1] === 'uiautomator') return Buffer.from(UI_XML + '\nUI hierchary dumped to: /dev/tty');
    }
    if (rest[0] !== 'shell') return Buffer.from('');
    const sh = rest.slice(1);
    const cmd = sh.join(' ');
    if (sh[0] === 'settings') {
      const key = `${sh[2]}/${sh[3]}`;
      if (sh[1] === 'get') return Buffer.from(`${state[key] ?? 'null'}\n`);
      if (sh[1] === 'put') { state[key] = unquote(sh[4]); return Buffer.from(''); }
      if (sh[1] === 'delete') { delete state[key]; return Buffer.from(''); }
    }
    if (cmd === 'svc power stayon true') { state['global/stay_on_while_plugged_in'] = '7'; return Buffer.from(''); }
    if (cmd === 'wm size') return Buffer.from('Physical size: 1080x2400');
    if (cmd === 'dumpsys input') return Buffer.from(`SurfaceOrientation: ${state['system/user_rotation'] || 0}`);
    if (cmd === 'date +%s') return Buffer.from('1700000000\n');
    if (sh[0] === 'getprop') return Buffer.from(`[ro.build.version.sdk]: [${opts.sdk?.[serial] ?? 34}]\n[ro.product.cpu.abilist]: [${opts.abis?.[serial] ?? 'arm64-v8a,armeabi-v7a'}]\n`);
    if (sh[0] === 'am' && sh[1] === 'instrument') {
      if (opts.instrumentation) {
        const out = opts.instrumentation(serial, sh);
        if (out === 'HANG') {
          return new Promise((_resolve, reject) => {
            if (options.signal?.aborted) return reject(aborted());
            options.signal?.addEventListener('abort', () => reject(aborted()), { once: true });
          });
        }
        return Buffer.from(out);
      }
      return Buffer.from(INSTRUMENTATION_PASS);
    }
    if (sh[0] === 'dumpsys' && sh[1] === 'accessibility') return Buffer.from('Crashed services:{}\n');
    if (sh[0] === 'dumpsys' && sh[1] === 'package') return Buffer.from('    versionCode=12 minSdk=24 targetSdk=34\n    versionName=1.2.0\n');
    if (sh[0] === 'dumpsys' && sh[1] === 'window') return Buffer.from(`  mCurrentFocus=Window{abc u0 ${PKG}/${PKG}.MainActivity}\n`);
    if (sh[0] === 'am' && sh[1] === 'start') return Buffer.from('Status: ok\nLaunchState: COLD\n');
    if (sh[0] === 'monkey') return Buffer.from('Events injected: 10\n// Monkey finished\n');
    if (cmd.startsWith('cmd locale get-app-locales')) return Buffer.from('Locales for com.example.app for user 0 are []');
    if (cmd === 'cmd uimode night') return Buffer.from('Night mode: auto');
    if (sh[0] === 'command') return Buffer.from('');
    return Buffer.from('');
  }

  const builds = [];
  const runBuild = async (argv, { cwd }) => { builds.push({ argv, cwd }); opts.buildHook?.(cwd); return opts.buildResult || { code: 0, output: 'BUILD SUCCESSFUL' }; };
  const apkInfo = opts.apkInfo || (async (file) => (file.endsWith('androidTest.apk')
    ? { package: `${PKG}.test`, versionName: '1.2.0', versionCode: '12', minSdk: 24, launchActivity: null, nativeAbis: [] }
    : { package: PKG, versionName: '1.2.0', versionCode: '12', minSdk: 24, launchActivity: '.MainActivity', nativeAbis: [], ...(opts.apk || {}) }));
  const history = createAndroidTestHistory({ root: path.join(root, 'android-test-runs') });
  const timers = [];
  const consent = createAndroidTestConsent({
    setTimeoutFn: (fn, ms) => { const timer = { fn, ms, cleared: false, unref() {} }; timers.push(timer); return timer; },
    clearTimeoutFn: (timer) => { if (timer) timer.cleared = true; },
  });
  /** Heartbeat callbacks registered by the runner; tests fire them on demand. */
  const heartbeats = new Set();
  const testRunner = createAndroidTestRunner({
    emulator: opts.emulator, runner, getAdbPath: () => 'adb', policy, fleet, leases, history, consent, runBuild, apkInfo,
    toolCheck: opts.toolCheck || (async () => Object.fromEntries(['jdk', 'sdk', 'adb', 'kvm', 'avd', 'disk'].map((key) => [key, { ok: true, freeBytes: 10 ** 10 }]))),
    // `realSleep` keeps the runner's own interruptible timer-based wait.
    ...(opts.realSleep ? {} : { sleep: opts.sleep || (async () => {}) }), now, leaseTtlMs: opts.leaseTtlMs,
    setIntervalFn: /** @type {any} */ ((fn) => { const h = { fn }; heartbeats.add(h); return h; }),
    clearIntervalFn: /** @type {any} */ ((h) => { heartbeats.delete(h); }),
    spawnProcess: () => ({ exited: Promise.resolve(), kill() {} }),
  });
  return {
    root, workspace: realWorkspace, serials, ids, runner: testRunner, adbRunner: runner, fleet, policy, apkInfo, use, heartbeats, consent, leases, settings, calls, installs, builds, history, writeConfig,
    initialSettings,
    fireConsentTimeout: () => { for (const timer of timers.filter((t) => !t.cleared)) { timer.cleared = true; timer.fn(); } },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
    /** Starts with an existing grant so the run executes immediately. */
    async grantAndStart(input) {
      input = { devices: 'pool', ...input };
      const started = await testRunner.start({ workspace: realWorkspace, source: 'rest', consentHash: await this.hash(), ...input });
      if (!started.ok) throw new Error(started.error);
      return { run: await started.done, started };
    },
    async hash() {
      const { loadTestConfig } = await import('../../lib/android/test-config.js');
      return (await loadTestConfig(realWorkspace)).hash;
    },
  };
}

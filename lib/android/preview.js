/**
 * On-demand Android preview and repeatable scenarios.
 *
 * `android_preview` and `android_scenario` are composed from the existing
 * pieces only: the shared emulator pool and device lease (no second lock), the
 * test config and APK facts, the install consent registry, the flow engine and
 * the screenshot capture. Nothing here adds a consent kind of its own.
 *
 * Pipeline (every stage is timed and named in the result and in errors):
 *  config -> verify-build -> device -> wake -> install -> prepare -> launch ->
 *  wait-screen -> (scenario) -> verify-capture -> screenshot -> cleanup.
 *
 * Reuse is proven on the device, never guessed: the installed base APK is
 * hashed on the device (`sha256sum` of `pm path`) and compared with the hash of
 * the verified host APK. A matching hash skips `adb install`; anything else
 * (missing package, split APKs, other bytes, unreadable hash) installs with
 * `-r`, which preserves data. A serial or a versionCode never counts as proof.
 *
 * Modes:
 *  - `continue` keeps app data and, when the requested screen is already shown,
 *    does not relaunch the app;
 *  - `clean` clears the app data before the launch;
 *  - `demo` is `clean` plus the system demo bar and an optional flow suite that
 *    seeds fictional data. Clearing data happens only on an isolated clean
 *    emulator profile, or after an explicit human consent card (never an agent
 *    argument).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { androidError, resolveAndroidAdbPath, runAdb, EMULATOR_SERIAL } from './adb.js';
import { getAndroidAccessPolicy } from './access-policy.js';
import { getAndroidFleet } from './fleet.js';
import { getDeviceLeaseManager } from './device-lease.js';
import { getAndroidEmulatorService } from './emulator.js';
import { getAndroidEmulatorPool } from './pool.js';
import { loadTestConfig, readApkInfo, resolveWorkspaceApk, PACKAGE_RE } from './test-config.js';
import { runFlow, readFocusLine } from './test-flow.js';
import { getAndroidActionEvents } from './action-events.js';
import { getAndroidTestConsent } from './test-consent.js';
import { getAndroidDiagnostics } from './diagnostics.js';
import { assertApkUnchanged, stageApk } from './apk-preflight.js';
import { getGuiBindingRegistry } from './gui-binding.js';
import { guiUseEnabled } from '../gui-use/config.js';

export const PREVIEW_MODES = Object.freeze(['continue', 'clean', 'demo']);
export const DEFAULT_SCREEN_TIMEOUT_MS = 15_000;
export const MAX_SCREEN_TIMEOUT_MS = 120_000;
export const PREVIEW_LEASE_MINUTES = 10;
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const NUMBER_SETTING = /^-?\d+(?:\.\d+)?$/;
const ANIMATION_KEYS = ['window_animation_scale', 'transition_animation_scale', 'animator_duration_scale'];
const DEMO_COMMANDS = [
  ['-e', 'command', 'enter'],
  ['-e', 'command', 'clock', '-e', 'hhmm', '1200'],
  ['-e', 'command', 'battery', '-e', 'level', '100', '-e', 'plugged', 'false'],
  ['-e', 'command', 'notifications', '-e', 'visible', 'false'],
];
const SHA256 = /^[0-9a-f]{64}$/;
const shellQuote = (value) => "'" + String(value).replaceAll("'", "'\\''") + "'";

const hashFile = async (file) => {
  const hash = crypto.createHash('sha256');
  await new Promise((resolve, reject) => fs.createReadStream(file).on('data', (chunk) => hash.update(chunk)).on('error', reject).on('end', () => resolve(undefined)));
  return hash.digest('hex');
};

/** Reads `.cretli/.android-build-cache.json` bounded and without following links. */
async function readBuildCache(file) {
  try {
    const stat = await fs.promises.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) return null;
    const value = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

const fail = (code, status, extra = {}) => Object.assign(androidError(code, status), extra);

/**
 * Races a promise against an abort signal and always removes its listener. The losing promise
 * is left alone (a consent card may stay open), but the caller no longer waits for it.
 * @template T @param {Promise<T>} promise @param {AbortSignal} signal @returns {Promise<T>}
 */
function raceAbort(promise, signal) {
  if (signal.aborted) return Promise.reject(fail('preview-cancelled', 409));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(fail('preview-cancelled', 409));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then((value) => { signal.removeEventListener('abort', onAbort); resolve(value); }, (error) => { signal.removeEventListener('abort', onAbort); reject(error); });
  });
}

/**
 * Parses the `pm path` output: absolute APK paths of the installed package.
 * @param {string} text
 */
export function parsePmPath(text) {
  return String(text || '').split(/\r?\n/).map((l) => /^package:(\/[A-Za-z0-9_./=+@~-]+\.apk)$/.exec(l.trim())?.[1]).filter(Boolean);
}

/**
 * Validates and normalizes the screen selector of a request.
 * @param {unknown} screen @param {string} pkg
 */
export function normalizeScreen(screen, pkg) {
  if (screen === undefined || screen === null) return { focus: `${pkg}/`, timeoutMs: DEFAULT_SCREEN_TIMEOUT_MS, default: true };
  if (typeof screen !== 'object' || Array.isArray(screen)) throw fail('invalid-screen', 400);
  const s = /** @type {Record<string, any>} */ (screen);
  const extra = Object.keys(s).filter((k) => !['text', 'id', 'focus', 'timeoutMs'].includes(k));
  const keys = ['text', 'id', 'focus'].filter((k) => s[k] !== undefined);
  if (extra.length || keys.length !== 1 || typeof s[keys[0]] !== 'string' || !s[keys[0]] || s[keys[0]].length > 200) throw fail('invalid-screen', 400);
  const timeoutMs = s.timeoutMs === undefined ? DEFAULT_SCREEN_TIMEOUT_MS : s.timeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_SCREEN_TIMEOUT_MS) throw fail('invalid-screen', 400);
  return { [keys[0]]: s[keys[0]], timeoutMs, default: false };
}

/**
 * @param {{
 *   adbRunner?: typeof runAdb, getAdbPath?: () => string, policy?: any, fleet?: any, leases?: any, emulator?: any, pool?: any,
 *   consent?: any, loadConfig?: typeof loadTestConfig, apkInfo?: typeof readApkInfo, saveScreenshot?: (chatId: string, bytes: Buffer) => string,
 *   now?: () => number, sleep?: (ms: number, signal?: AbortSignal) => Promise<void>, leaseMinutes?: number,
 *   diagnostics?: ReturnType<typeof getAndroidDiagnostics> | null,
 *   env?: Record<string, string | undefined>, guiBindings?: ReturnType<typeof getGuiBindingRegistry> | null,
 * }} [options]
 */
export function createAndroidPreviewService(options = {}) {
  const adbRunner = options.adbRunner || runAdb;
  const getAdbPath = options.getAdbPath || resolveAndroidAdbPath;
  const policy = () => options.policy || getAndroidAccessPolicy();
  const fleet = () => options.fleet || getAndroidFleet();
  const leases = () => options.leases || getDeviceLeaseManager();
  const emulator = () => options.emulator || getAndroidEmulatorService();
  const pool = () => options.pool || getAndroidEmulatorPool();
  const consent = () => options.consent || getAndroidTestConsent();
  const diag = () => options.diagnostics || getAndroidDiagnostics();
  const loadConfig = options.loadConfig || loadTestConfig;
  const apkInfo = options.apkInfo || readApkInfo;
  const managed = () => guiUseEnabled(options.env || process.env);
  const bindings = () => options.guiBindings || getGuiBindingRegistry();
  const now = options.now || Date.now;
  const leaseMinutes = options.leaseMinutes ?? PREVIEW_LEASE_MINUTES;
  const baseSleep = options.sleep || ((ms, signal) => new Promise((resolve) => {
    if (signal?.aborted) return resolve(undefined);
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(undefined); }
    signal?.addEventListener('abort', done, { once: true });
  }));
  /** `owner|serial` -> users of one shared reservation, so concurrent previews of a chat never release each other's lease. */
  const shares = new Map();
  /** @type {Map<string, AbortController>} */
  const active = new Map();
  /** serial -> tail of the install transaction queue (identity read, consent, install happen as one unit). */
  const installQueues = new Map();

  /** Runs `fn` after every earlier transaction on `serial`; waiting is cancellable and never blocks successors. */
  async function withInstallTransaction(serial, signal, fn) {
    const previous = installQueues.get(serial) || Promise.resolve();
    let release;
    const mine = new Promise((resolve) => { release = resolve; });
    const tail = previous.then(() => mine);
    installQueues.set(serial, tail);
    try {
      await raceAbort(previous, signal);
      return await fn();
    } finally {
      release();
      if (installQueues.get(serial) === tail) installQueues.delete(serial);
    }
  }

  /**
   * @param {'preview'|'scenario'} kind
   * @param {Record<string, any>} input
   */
  async function execute(kind, input) {
    input = { ...input, operationTarget: input.operationTarget ? structuredClone(input.operationTarget) : null, devices: Array.isArray(input.devices) ? [...input.devices] : input.devices };
    const startedAt = now();
    const stages = [];
    let current = 'config';
    let stageStart = startedAt;
    const mark = (name) => { current = name; stageStart = now(); };
    const done = (name, status = 'passed', detail) => { stages.push({ name, status, ms: now() - stageStart, ...(detail ? { detail } : {}) }); };
    const requestId = crypto.randomUUID();
    const controller = new AbortController();
    active.set(requestId, controller);
    const outerSignal = input.signal;
    const onOuterAbort = () => controller.abort();
    if (outerSignal) { if (outerSignal.aborted) controller.abort(); else outerSignal.addEventListener('abort', onOuterAbort, { once: true }); }
    const signal = controller.signal;
    const throwIfAborted = () => { if (signal.aborted) throw fail('preview-cancelled', 409); };

    const state = { serial: null, owner: null, allocationId: undefined, generation: undefined, shareKey: null, restored: [], released: false, device: null };
    /** @type {Record<string, any>} */
    let result;
    try {
      const mode = input.mode === undefined ? 'continue' : input.mode;
      if (!PREVIEW_MODES.includes(mode)) throw fail('invalid-mode', 400);
      if (!input.workspace) throw fail('workspace-required', 400);
      if (!input.chatId) throw fail('chat-required', 400);
      if (['consent', 'consentHash', 'installConsentHash', 'confirmDataLoss', 'dataLoss'].some((k) => Object.hasOwn(input, k))) throw fail('consent-not-allowed', 403);
      if (input.package !== undefined && !PACKAGE_RE.test(String(input.package))) throw fail('invalid-package', 400);
      if (input.expectSha256 !== undefined && !SHA256.test(String(input.expectSha256))) throw fail('invalid-expectation', 400);
      if (input.expectVersionCode !== undefined && !/^\d{1,12}$/.test(String(input.expectVersionCode))) throw fail('invalid-expectation', 400);

      // 1. config
      const loaded = await loadConfig(input.operationTarget?.path || input.workspace);
      const { config } = loaded;
      const profileName = input.profile ? String(input.profile) : null;
      const profile = profileName ? (Object.hasOwn(config.profiles || {}, profileName) ? config.profiles[profileName] : null) : {};
      if (!profile) throw fail('unknown-profile', 400);
      const pkg = profile.package || config.apks.package;
      if (!pkg) throw fail('profile-package-required', 400);
      if (input.package !== undefined && input.package !== pkg) throw fail('apk-package-mismatch', 422);
      const apkRelative = profile.apk || config.apks.app;
      const screen = normalizeScreen(input.screen, pkg);
      let suite = null;
      const suiteName = kind === 'scenario' ? input.scenario : input.seed;
      if (kind === 'scenario' || suiteName !== undefined) {
        suite = typeof suiteName === 'string' && Object.hasOwn(config.suites, suiteName) ? config.suites[suiteName] : null;
        if (!suite) throw fail(kind === 'scenario' ? 'unknown-scenario' : 'unknown-seed', 400, { scenarios: Object.entries(config.suites).filter(([, s]) => s.type === 'flow').map(([n]) => n) });
        if (suite.type !== 'flow') throw fail('scenario-not-flow', 400);
        if (kind === 'preview' && mode !== 'demo') throw fail('seed-requires-demo', 400);
      }
      done('config');

      // 2. verify-build: package and the real APK identity before anything touches a device.
      mark('verify-build');
      let apkPath;
      try { apkPath = await resolveWorkspaceApk(loaded.workspace, apkRelative); }
      catch (error) { throw fail(error.code === 'apk-not-found' ? 'apk-not-built' : error.code, error.status || 422, { detail: 'Build the project first (android_deploy or android_test_run); preview never builds.' }); }
      const stat = await fs.promises.stat(apkPath);
      const info = await apkInfo(apkPath);
      if (info.package !== pkg) throw fail('apk-package-mismatch', 422, { expectedPackage: pkg, actualPackage: info.package });
      if (!Number.isInteger(info.minSdk) || !Array.isArray(info.nativeAbis)) throw fail('apk-facts-unavailable', 422);
      if (profile.api && info.minSdk > Number(profile.api)) throw fail('apk-api-incompatible', 422);
      if (profile.abi && info.nativeAbis.length && !info.nativeAbis.includes(profile.abi)) throw fail('apk-abi-incompatible', 422);
      const apkHash = await hashFile(apkPath);
      if (input.expectSha256 !== undefined && input.expectSha256 !== apkHash) throw fail('build-mismatch', 409, { expected: input.expectSha256, actual: apkHash });
      if (input.expectVersionCode !== undefined && String(input.expectVersionCode) !== String(info.versionCode)) throw fail('build-mismatch', 409, { expected: String(input.expectVersionCode), actual: String(info.versionCode) });
      const cache = await readBuildCache(`${loaded.workspace}/.cretli/.android-build-cache.json`);
      const cacheMatch = Object.values(cache || {}).some((entry) => entry && typeof entry === 'object' && entry.apkPath === apkRelative && entry.apkHash === apkHash);
      const build = { apk: apkRelative, sha256: apkHash, bytes: stat.size, builtAt: new Date(stat.mtimeMs).toISOString(), package: pkg, versionCode: info.versionCode, versionName: info.versionName, minSdk: info.minSdk, cacheVerified: cacheMatch };
      done('verify-build', 'passed', { sha256: apkHash, cacheVerified: cacheMatch });
      // Managed flow: the same proof is repeated after the reservation and at install time.
      const preflight = managed() ? { root: loaded.workspace, relative: path.relative(loaded.workspace, path.resolve(loaded.workspace, apkRelative)), file: apkPath, sha256: apkHash } : null;
      if (preflight) await assertApkUnchanged(preflight);
      throwIfAborted();

      // 3. device: the shared pool (managed emulators) or one explicit pool device; the lease is the existing mcp:<chat> one.
      mark('device');
      const owner = `mcp:${String(input.chatId).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 128)}`;
      state.owner = owner;
      const workspace = loaded.workspace;
      const target = await acquireDevice(input, { workspace: input.workspace, owner, state, signal });
      state.device = target;
      const serial = state.serial;
      if (input.operationTarget) input.operationTarget = Object.freeze({ ...input.operationTarget, deviceId: serial, deviceIds: Object.freeze([serial]) });
      done('device', 'passed', { serial, reused: target.reused, started: target.started });
      // The pool may have waited a long time; a swapped file ends here and the reservation is released below.
      if (preflight) { mark('verify-build'); await assertApkUnchanged(preflight); }

      // Guarded device call: own lease, instance generation and project isolation are re-proven on every call.
      const guard = () => {
        leases().assertStateVerified(serial, owner);
        if (!leases().holds(serial, owner, { allocationId: state.allocationId, generation: state.generation })) throw fail('lease-lost', 409);
        emulator().assertAccessible?.(serial, { workspace: input.workspace });
        const record = emulator().getManagedRecord?.(serial);
        if (record?.closing || (state.generation !== undefined && state.generation !== null && record?.generation !== state.generation)) throw fail('lease-lost', 409);
      };
      const renew = () => { leases().renew(serial, owner, leaseMinutes * 60 * 1000, { preserveLonger: true, allocationId: state.allocationId, generation: state.generation }); };
      const adb = (args, { timeout = 30_000, maxBuffer = 1024 * 1024, restore = false } = {}) => {
        if (!restore) throwIfAborted();
        return leases().withDeviceSlot(serial, async () => {
          if (!restore) throwIfAborted();
          guard();
          if (!restore) renew();
          if (args[0] === 'install' && await hashFile(apkPath) !== apkHash) throw fail('apk-changed-before-install', 409);
          if (args[0] === 'install') guard();
          const run = (finalArgs) => adbRunner(getAdbPath(), ['-s', serial, ...finalArgs], { timeout, maxBuffer, ...(restore ? {} : { signal }) });
          if (args[0] !== 'install' || !preflight) return run(args);
          const staged = await stageApk(preflight);
          try {
            throwIfAborted();
            guard();
            return await run([...args.slice(0, -1), staged.file]);
          } finally { await staged.dispose(); }
        });
      };
      const shell = async (args, opts) => (await adb(['shell', ...args], opts)).toString('utf8');
      const classify = () => policy().check(serial, { workspace: input.workspace, allowPackages: [pkg] });

      // 4. wake + re-classify the device (a woken phone may show a keyguard or a human app).
      mark('wake');
      await shell(['input', 'keyevent', 'KEYCODE_WAKEUP']);
      await classify();
      const props = await shell(['getprop']);
      const prop = (name) => new RegExp(`^\\[${name.replaceAll('.', '\\.')}\\]: \\[([^\\]]*)\\]`, 'm').exec(props)?.[1] || '';
      const sdk = Number.parseInt(prop('ro.build.version.sdk'), 10) || null;
      const abis = prop('ro.product.cpu.abilist').split(',').map((a) => a.trim()).filter(Boolean);
      if (!sdk || !abis.length) throw fail('device-facts-unavailable', 409);
      if (sdk < info.minSdk) throw fail('sdk-below-min-sdk', 409);
      if (info.nativeAbis.length && !abis.some((a) => info.nativeAbis.includes(a))) throw fail('abi-mismatch', 409);
      if (profile.api && sdk < Number(profile.api)) throw fail('device-api-below-profile', 409);
      if (profile.abi && !abis.includes(profile.abi)) throw fail('device-abi-mismatch', 409);
      state.device = { ...target, sdk, release: prop('ro.build.version.release') || null, abis, model: prop('ro.product.model') || null };
      done('wake');

      // Settings first: they are restored in `finally` whatever happens next.
      mark('prepare');
      // Snapshots live on the reservation shared by same-owner previews: the first request reads the original,
      // later ones wait for that read and never snapshot an already changed value. The last user restores.
      const sharedState = shares.get(state.shareKey);
      const saveSetting = (ns, key) => {
        const name = `${ns}/${key}`;
        let saved = sharedState.saves.get(name);
        if (!saved) {
          saved = (async () => {
            const value = (await shell(['settings', 'get', ns, key])).trim();
            sharedState.restores.set(name, async () => {
              if (value === 'null') await shell(['settings', 'delete', ns, key], { restore: true });
              else if (NUMBER_SETTING.test(value)) await shell(['settings', 'put', ns, key, shellQuote(value)], { restore: true });
              else throw fail('unsafe-setting-value', 409);
            });
          })();
          sharedState.saves.set(name, saved);
          saved.catch(() => { if (sharedState.saves.get(name) === saved) sharedState.saves.delete(name); });
        }
        return raceAbort(saved, signal);
      };
      if (config.keepAwake) { await saveSetting('global', 'stay_on_while_plugged_in'); await shell(['svc', 'power', 'stayon', 'true']); }
      if (config.disableAnimations) {
        for (const key of ANIMATION_KEYS) await saveSetting('global', key);
        for (const key of ANIMATION_KEYS) await shell(['settings', 'put', 'global', key, '0']);
      }
      if (mode === 'demo' || config.demoMode) {
        await saveSetting('global', 'sysui_demo_allowed');
        if (!sharedState.restores.has('demo-exit')) sharedState.restores.set('demo-exit', async () => { await shell(['am', 'broadcast', '-a', 'com.android.systemui.demo', '-e', 'command', 'exit'], { restore: true }); });
        await shell(['settings', 'put', 'global', 'sysui_demo_allowed', '1']);
        for (const extra of DEMO_COMMANDS) await shell(['am', 'broadcast', '-a', 'com.android.systemui.demo', ...extra]);
      }
      done('prepare');

      // 5. install: device-side proof of the installed bytes.
      mark('install');
      if (preflight) bindings().revoke({ workspace: input.workspace, chatId: input.chatId, serial });
      const install = await withInstallTransaction(serial, signal, () => ensureInstalled({ adb, shell, pkg, apkHash, apkPath, config, workspace, input, serial, signal, reverify: async () => hashFile(apkPath) }));
      done('install', 'passed', { performed: install.performed, reason: install.reason });
      throwIfAborted();

      // 6. mode: clean/demo clear the app data, only isolated or after a human consent card.
      let dataCleared = false;
      if (mode !== 'continue') {
        mark('clear-data');
        const isolated = isIsolated(state.device);
        if (!isolated) {
          const verdict = await raceAbort(requestDataLoss({ workspace, pkg, serial, chatId: input.chatId, operationTarget: input.operationTarget }), signal);
          if (verdict !== 'once') throw fail(verdict === 'timeout' ? 'consent-timeout' : 'consent-denied', 403, { consentKind: 'data-loss' });
        }
        await shell(['am', 'force-stop', pkg]);
        const out = await shell(['pm', 'clear', pkg]);
        if (!/Success/i.test(out)) throw fail('clear-data-failed', 502);
        dataCleared = true;
        done('clear-data', 'passed', { isolated });
      }
      if (Array.isArray(config.permissions)) for (const permission of config.permissions) { try { await shell(['pm', 'grant', pkg, permission]); } catch { /* optional permissions may be missing on this API */ } }
      if (config.permissions === 'all' && dataCleared) {
        // `pm clear` revokes runtime grants that `install -g` gave.
        const dump = await shell(['dumpsys', 'package', pkg], { maxBuffer: 4 * 1024 * 1024 });
        for (const m of dump.matchAll(/^\s+([A-Za-z][A-Za-z0-9_.]+): granted=(?:false)/gm)) { try { await shell(['pm', 'grant', pkg, m[1]]); } catch { /* not grantable */ } }
      }

      // Flow context (shared by wait, seed and scenario).
      const dir = { shots: [] };
      const launch = async (flags = ['-f', '0x10008000']) => {
        const activity = profile.activity || info.launchActivity;
        if (!activity) throw fail('launch-activity-missing', 409);
        const component = activity.startsWith('.') ? pkg + activity : activity;
        const out = await shell(['am', 'start', '-W', ...flags, '-n', shellQuote(`${pkg}/${component}`)], { timeout: 60_000 });
        if (/^Error|Exception|Status: timeout/m.test(out)) throw fail('launch-failed', 502);
      };
      const capture = async () => {
        const bytes = await adb(['exec-out', 'screencap', '-p'], { timeout: 15_000, maxBuffer: 12 * 1024 * 1024 });
        if (!Buffer.isBuffer(bytes) || bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG)) throw fail('invalid-screenshot', 502);
        return bytes;
      };
      let orientationSaved = false;
      const flowCtx = {
        shell: (args, opts) => shell(args, opts),
        execOut: (args, opts) => adb(['exec-out', ...args], opts),
        launch: () => launch(),
        screenshot: async (name) => { const bytes = await capture(); const file = options.saveScreenshot ? options.saveScreenshot(input.chatId, bytes) : null; dir.shots.push({ name, path: file }); return file || name; },
        setOrientation: async (rotation) => {
          if (!orientationSaved) { orientationSaved = true; await saveSetting('system', 'accelerometer_rotation'); await saveSetting('system', 'user_rotation'); }
          await shell(['settings', 'put', 'system', 'accelerometer_rotation', '0']);
          await shell(['settings', 'put', 'system', 'user_rotation', String(rotation)]);
        },
        sleep: async (ms) => { throwIfAborted(); await baseSleep(ms, signal); throwIfAborted(); },
        now,
        throwIfAborted,
        action: (action, fn) => getAndroidActionEvents().track(serial, { ...action, actor: 'test', workspace: input.workspace, chatId: input.chatId }, fn),
      };
      const waitScreen = async (timeoutMs) => {
        const selector = screen.focus ? { focus: screen.focus } : screen.id ? { id: screen.id } : { text: screen.text };
        const flow = await runFlow([{ action: 'waitFor', ...selector, timeoutMs }], flowCtx);
        return flow.status === 'passed' ? { ok: true } : { ok: false, detail: flow.steps.at(-1)?.detail };
      };

      // 7. launch: `continue` skips the relaunch when the requested screen is already shown (short probe).
      mark('launch');
      let launched = false;
      let launchReason = 'launched';
      if (mode === 'continue' && !screen.default) {
        const present = await waitScreen(1_500).catch((error) => { if (error?.code === 'preview-cancelled') throw error; return { ok: false }; });
        if (present.ok) launchReason = 'already-on-screen';
      } else if (mode === 'continue') {
        if ((await readFocusLine(shell)).includes(`${pkg}/`)) launchReason = 'already-on-screen';
      }
      if (launchReason === 'launched') { await launch(mode === 'continue' ? [] : ['-f', '0x10008000']); launched = true; }
      done('launch', 'passed', { performed: launched, reason: launchReason });

      // 8. wait for the requested screen (selector with a hard timeout).
      mark('wait-screen');
      const waitStarted = now();
      const waited = await waitScreen(screen.timeoutMs);
      if (!waited.ok) throw fail('wait-timeout', 408, { detail: `screen ${JSON.stringify(screen.focus ? { focus: screen.focus } : screen.id ? { id: screen.id } : { text: screen.text })} not shown within ${screen.timeoutMs} ms` });
      done('wait-screen', 'passed', { waitedMs: now() - waitStarted });

      // 9. seed (demo) or scenario flow.
      let scenario = null;
      if (suite) {
        const flowKind = kind === 'scenario' ? 'scenario' : 'seed';
        mark(flowKind);
        // Consent for the flow bytes: the config consent of the test runner, never a new kind.
        await ensureConfigConsent({ loaded, workspace, chatId: input.chatId, suite: `${flowKind}:${suiteName}`, serial, signal, operationTarget: input.operationTarget });
        const deadline = now() + Math.min(suite.timeoutMs, input.timeoutMs ?? suite.timeoutMs);
        const timedCtx = { ...flowCtx, throwIfAborted: () => { throwIfAborted(); if (now() >= deadline) throw fail('suite-timeout', 408); } };
        const flow = await runFlow(suite.steps, timedCtx);
        scenario = { name: suiteName, status: flow.status, steps: flow.steps };
        const failedStep = flow.steps.find((s) => s.status === 'failed');
        if (flow.status === 'failed') throw fail('scenario-failed', 409, { scenario, failedStep: failedStep ? { index: failedStep.index, action: failedStep.action, ...failedStep.detail } : null });
        done(flowKind, flow.status === 'passed' ? 'passed' : flow.status, { steps: flow.steps.length });
      }

      // 10. verify before capture: the right app is in front, the human did not take the device, the APK did not change.
      mark('verify-capture');
      await classify();
      if (!(await readFocusLine(shell)).includes(`${pkg}/`)) throw fail('wrong-app-in-foreground', 409);
      if (await hashFile(apkPath) !== apkHash) throw fail('apk-changed-during-preview', 409);
      const installed = await readInstalledIdentity({ shell, pkg });
      // An unreadable device hash is fine only right after our own guarded install of the verified bytes.
      if (!installed.installed || (installed.sha256 === null ? !install.performed : installed.sha256 !== apkHash)) throw fail('installed-apk-mismatch', 409);
      done('verify-capture');

      // 11. screenshot
      mark('screenshot');
      const bytes = await capture();
      const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
      const file = options.saveScreenshot ? options.saveScreenshot(input.chatId, bytes) : null;
      done('screenshot');
      // Foreground and installed bytes were just proven; this binds the app for later GUI reads.
      if (preflight) bindings().publish({ workspace: input.workspace, chatId: input.chatId, serial, generation: state.generation, package: pkg, sha256: apkHash });
      diag().recordScreenshot?.(Math.max(0, now() - startedAt));
      const dump = await shell(['dumpsys', 'package', pkg], { maxBuffer: 4 * 1024 * 1024 }).catch(() => '');
      result = {
        ok: true, kind, mode, profile: profileName, operationTarget: input.operationTarget,
        image: { path: file, width, height, bytes: bytes.length },
        device: publicDevice(state.device, state),
        app: { package: pkg, versionName: /versionName=(\S+)/.exec(dump)?.[1] || info.versionName || null, versionCode: /versionCode=(\d+)/.exec(dump)?.[1] || info.versionCode || null },
        build, install, launch: { performed: launched, reason: launchReason }, dataCleared,
        screen: { selector: screen.focus ? { focus: screen.focus } : screen.id ? { id: screen.id } : { text: screen.text }, timeoutMs: screen.timeoutMs },
        ...(scenario ? { scenario, screenshots: dir.shots } : {}),
        stages, timingsMs: { total: now() - startedAt, ...Object.fromEntries(stages.map((s) => [s.name, s.ms])) },
      };
    } catch (error) {
      stages.push({ name: current, status: 'failed', ms: now() - stageStart, error: error?.code || 'preview-failed' });
      result = {
        ok: false, kind, error: error?.code || 'preview-failed', stage: current, ...(error?.detail ? { detail: error.detail } : {}),
        ...Object.fromEntries(['scenario', 'failedStep', 'expected', 'actual', 'expectedPackage', 'actualPackage', 'scenarios', 'consentKind'].filter((k) => error?.[k] !== undefined).map((k) => [k, error[k]])),
        ...(state.device ? { device: publicDevice(state.device, state) } : {}),
        stages, timingsMs: { total: now() - startedAt },
      };
    }
    // Restore the device settings and release our own reservation, also after a failure or a cancel.
    try { await cleanup(state, input.workspace); } catch { /* the lease TTL frees what could not be released */ }
    active.delete(requestId);
    outerSignal?.removeEventListener('abort', onOuterAbort);
    result.cleanup = { restored: state.restored, released: state.released, ...(state.releaseReason ? { releaseReason: state.releaseReason } : {}) };
    return result;
  }

  const isIsolated = (device) => device?.origin === 'managed' && Boolean(device.cleanProfile);
  const publicDevice = (device, state) => ({ serial: state.serial, name: device?.name ?? null, avd: device?.avd ?? null, origin: device?.origin ?? null, kind: device?.kind ?? null, isolated: isIsolated(device), generation: state.generation ?? null, reused: device?.reused ?? null, started: device?.started ?? null, sdk: device?.sdk ?? null, release: device?.release ?? null, abis: device?.abis ?? [], model: device?.model ?? null });

  /** Restores the device settings (while the lease is still ours) and then releases our own reservation. */
  async function cleanup(state, workspace) {
    if (!state.serial || !state.shareKey || !state.shareJoined) return;
    const shared = shares.get(state.shareKey);
    if (!shared) return;
    shared.users -= 1;
    // Settings are restored once, by the last user, from the single original snapshot.
    if (shared.users > 0) return;
    // Close membership before the first await: no preview may join while the original
    // settings snapshot is being restored.
    shared.lifecycle = 'draining';
    let finishDrain;
    shared.drainPromise = new Promise((resolve) => { finishDrain = resolve; });
    try {
      for (const [name, fn] of [...shared.restores].reverse()) {
        try { await fn(); state.restored.push({ name, ok: true }); } catch (error) { state.restored.push({ name, ok: false, error: error?.code || 'restore-failed' }); }
      }
      shared.restores.clear();
      shared.saves.clear();
      if (shares.get(state.shareKey) !== shared) return;
      shares.delete(state.shareKey);
      shared.lifecycle = 'closed';
      if (!shared.ours) return; // a lease the chat took itself (android_lease / android_acquire) stays the chat's
      let released;
      if (EMULATOR_SERIAL.test(state.serial)) {
        released = pool().release({ serial: state.serial, owner: state.owner, workspace, allocationId: state.allocationId, generation: state.generation ?? null });
        state.released = released.released === true;
        if (!state.released) state.releaseReason = released.reason;
      } else {
        state.released = leases().release(state.serial, state.owner, { allocationId: state.allocationId, generation: state.generation ?? null }) === true;
      }
    } finally {
      finishDrain();
    }
  }

  async function acquireDevice(input, { workspace, owner, state, signal }) {
    const ttlMs = leaseMinutes * 60 * 1000;
    const before = new Set(leases().list().filter((l) => l.owner === owner).map((l) => l.allocationId));
    const wanted = Array.isArray(input.devices) ? input.devices : input.devices === undefined ? null : [input.devices];
    if (wanted && wanted.length !== 1) throw fail('invalid-devices', 400);
    let result;
    if (wanted && !(wanted[0] === 'pool')) {
      const rows = await fleet().list({ workspace });
      const row = rows.find((r) => r.serial === wanted[0] || r.device?.id === wanted[0]);
      if (!row) throw fail('device-not-found', 404);
      if (row.kind !== 'emulator' && !(row.kind === 'registered' && row.device?.testPool === true)) throw fail('device-not-in-pool', 403);
      if (!row.connected || !row.serial) throw fail(row.state === 'tcpip-lost' ? 'tcpip-lost' : 'device-offline', 409);
      await policy().check(row.serial, { workspace, allowPackages: [] });
      const record = emulator().getManagedRecord?.(row.serial);
      emulator().assertAccessible?.(row.serial, { workspace });
      const held = leases().get(row.serial);
      if (held && held.owner !== owner) throw fail('device-busy', 409);
      leases().assertStateVerified(row.serial, owner);
      let lease;
      try { lease = leases().acquire(row.serial, owner, { ttlMs, preserveLonger: true, generation: record?.generation }); }
      catch (error) { throw fail(error?.code === 'device-busy' ? 'device-busy' : 'lease-failed', 409); }
      result = { serial: row.serial, allocationId: lease.allocationId, generation: record?.generation ?? undefined, origin: record ? 'managed' : EMULATOR_SERIAL.test(row.serial) ? 'external' : 'registered', reused: true, started: false, avd: record?.avd ?? null, name: row.device?.name || row.model || row.serial, kind: row.kind };
      state.cleanProfile = Boolean(record?.cleanProfile);
    } else {
      // The pool prefers a running compatible instance, then a free one, and starts an AVD only when needed.
      const cleanProfile = input.cleanProfile === true;
      result = await pool().acquire({ owner, chatId: input.chatId, workspace, moduleId: input.operationTarget?.moduleId ?? input.moduleId ?? null, avd: input.avd ?? null, minutes: leaseMinutes, timeoutMs: input.timeoutMs, cleanProfile, wait: input.wait, signal });
      result = { ...result, kind: 'emulator', name: result.avd };
    }
    if (!SERIAL_OK(result.serial)) throw fail('invalid-serial', 400);
    state.serial = result.serial;
    state.allocationId = result.allocationId;
    state.generation = result.generation ?? undefined;
    state.shareKey = `${owner}|${result.serial}`;
    const existing = shares.get(state.shareKey);
    if (existing?.lifecycle === 'draining') {
      // Acquisition may have replaced the draining allocation after a generation change.
      // Return only a new candidate owned by this attempt before waiting: an aborted
      // waiter never joins the share, so ordinary cleanup cannot release it.
      if (!before.has(result.allocationId)) {
        if (EMULATOR_SERIAL.test(result.serial)) {
          pool().release({ serial: result.serial, owner, workspace, allocationId: result.allocationId, generation: result.generation ?? null });
        } else {
          leases().release(result.serial, owner, { allocationId: result.allocationId, generation: result.generation ?? null });
        }
      }
      // The final member completes restoration and its guarded release. A later
      // request gets a fresh share and settings snapshot after the drain.
      await raceAbort(existing.drainPromise, signal);
      state.serial = null;
      state.allocationId = undefined;
      state.generation = undefined;
      state.shareKey = null;
      return acquireDevice(input, { workspace, owner, state, signal });
    }
    const preexisting = before.has(result.allocationId) && !existing;
    if (existing) existing.users += 1;
    else shares.set(state.shareKey, { lifecycle: 'active', users: 1, ours: !preexisting, saves: new Map(), restores: new Map(), drainPromise: null });
    state.shareJoined = true;
    leases().assertStateVerified(result.serial, owner);
    const record = emulator().getManagedRecord?.(result.serial);
    return { ...result, cleanProfile: Boolean(record?.cleanProfile ?? state.cleanProfile) };
  }
  const SERIAL_OK = (serial) => typeof serial === 'string' && serial.length > 0 && serial.length <= 128;

  /** Package identity on the device: the sha256 of the single installed base APK. */
  async function readInstalledIdentity({ shell, pkg }) {
    let paths = [];
    try { paths = parsePmPath(await shell(['pm', 'path', pkg])); } catch { return { installed: false, sha256: null }; }
    if (!paths.length) return { installed: false, sha256: null };
    if (paths.length !== 1) return { installed: true, sha256: null, splits: paths.length };
    try {
      const out = (await shell(['sha256sum', shellQuote(paths[0])])).trim();
      const hash = /^([0-9a-f]{64})\b/.exec(out)?.[1] || null;
      return { installed: true, sha256: hash };
    } catch { return { installed: true, sha256: null }; }
  }

  async function ensureInstalled({ adb, shell, pkg, apkHash, apkPath, config, workspace, input, serial, signal, reverify }) {
    const identity = await readInstalledIdentity({ shell, pkg });
    // The host APK may have changed during the awaits above: the reuse decision is only valid for the verified bytes.
    if (await reverify() !== apkHash) throw fail('apk-changed-during-preview', 409);
    if (identity.installed && identity.sha256 === apkHash) return { performed: false, reason: 'device-apk-identical', sha256: apkHash };
    const installKey = { workspace, hash: `install:${apkHash}` };
    const registry = consent();
    if (!registry.has(installKey)) {
      const permission = registry.request({ workspace, configPath: '.cretli/android-test.json', hash: installKey.hash, commands: [], suite: `install:${pkg}`, devices: [serial], chatId: input.chatId, operationTarget: input.operationTarget || null });
      const outcome = await raceAbort(permission.outcome, signal);
      if (outcome !== 'once') throw fail(outcome === 'timeout' ? 'consent-timeout' : 'consent-denied', 403, { consentKind: 'install' });
      registry.grant(installKey);
      // Time passed while the card was open: decide again on fresh device and host facts, never on the earlier read.
      if (signal.aborted) throw fail('preview-cancelled', 409);
      const again = await readInstalledIdentity({ shell, pkg });
      if (await reverify() !== apkHash) throw fail('apk-changed-during-preview', 409);
      if (again.installed && again.sha256 === apkHash) return { performed: false, reason: 'device-apk-identical', sha256: apkHash };
    }
    const out = (await adb(['install', '-r', ...(config.permissions === 'all' ? ['-g'] : []), apkPath], { timeout: 5 * 60_000, maxBuffer: 256 * 1024 })).toString('utf8');
    if (/INSTALL_FAILED_UPDATE_INCOMPATIBLE|signatures do not match/i.test(out)) throw fail('signature-conflict', 409, { dataPreserved: true });
    if (!/\bSuccess\b/.test(out)) throw fail('install-failed', 502, { detail: out.slice(-1000) });
    return { performed: true, reason: identity.installed ? (identity.sha256 ? 'apk-changed' : 'device-identity-unavailable') : 'not-installed', sha256: apkHash };
  }

  /** Data-loss consent: one fresh card per request, so an earlier approval never covers a later wipe. */
  async function requestDataLoss({ workspace, pkg, serial, chatId, operationTarget }) {
    const registry = consent();
    const hash = `clear-data:${pkg}:${serial}:${crypto.randomUUID()}`;
    const card = registry.request({ workspace, configPath: '.cretli/android-test.json', hash, commands: [], suite: `clear-data:${pkg}`, devices: [serial], chatId, operationTarget: operationTarget || null });
    return card.outcome;
  }

  /** Flow bytes of a config run under the same consent key as an Android test run. */
  async function ensureConfigConsent({ loaded, workspace, chatId, suite, serial, signal, operationTarget }) {
    const registry = consent();
    const key = { workspace, hash: loaded.hash };
    if (registry.has(key)) return;
    const card = registry.request({ workspace, configPath: loaded.relativePath, hash: loaded.hash, commands: loaded.config.build.commands.map((argv) => argv.join(' ').slice(0, 400)), suite, devices: [serial], chatId, operationTarget: operationTarget || null });
    const outcome = await raceAbort(card.outcome, signal);
    if (outcome !== 'once') throw fail(outcome === 'timeout' ? 'consent-timeout' : 'consent-denied', 403, { consentKind: 'config' });
  }

  return {
    preview: (input) => execute('preview', input || {}),
    scenario: (input) => execute('scenario', input || {}),
    /** Cancels every running preview of a chat (tests and the MCP abort path use the signal instead). */
    cancelAll() { for (const controller of active.values()) controller.abort(); return active.size; },
    activeCount: () => active.size,
  };
}

import { effectiveFontScale, restoreSystemSetting, applyProfileOrientation } from './profile-settings.js';
/**
 * Android test runner: one run builds the project once, then installs and
 * tests in parallel on every selected device the access policy allows.
 *
 * Order (see docs/android-testing.md):
 *  1. consent for `[workspace, sha256(config bytes)]` (process memory only);
 *  2. build once, sequentially (argv only, cwd = workspace); failure = `build-failed`,
 *     no device is touched;
 *  3. APK metadata through aapt2, device selection through the access policy,
 *     a `test-run:<runId>` lease per device, ABI / minSdk checks;
 *  4. one promise per device: wake + re-check, snapshot settings, install,
 *     prepare, suite, logcat/crash analysis, artifacts;
 *  5. restore (a11y, animations, demo mode, orientation, stay-awake) and lease
 *     release in `finally`, also after a step error and after cancellation.
 *
 * Every ADB call is fixed argv through `runAdb` (execFile, no host shell) under
 * the shared per-serial slot. Values that reach the device shell are either
 * validated tokens or single-quoted.
 */

import crypto from 'node:crypto';
import { runGitAsync } from '../worktree/git-worktree.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeJsonAtomic } from '../persist/atomic-write.js';
import { spawn } from 'node:child_process';
import { androidError, resolveAndroidAdbPath, runAdb } from './adb.js';
import { getAndroidAccessPolicy } from './access-policy.js';
import { getAndroidFleet } from './fleet.js';
import { getDeviceLeaseManager } from './device-lease.js';
import { getAndroidEmulatorService, inspectProcessDefault, resolveEmulatorPaths } from './emulator.js';
import { getAndroidGradleQueue } from './gradle-queue.js';
import { loadTestConfig, readApkInfo, resolveWorkspaceApk, PACKAGE_RE } from './test-config.js';
import { preflightApk, assertApkUnchanged, stageApk } from './apk-preflight.js';
import { getGuiBindingRegistry } from './gui-binding.js';
import { guiUseEnabled } from '../gui-use/config.js';
import { runFlow, readFocusLine } from './test-flow.js';
import { getAndroidActionEvents } from './action-events.js';
import { parseInstrumentationOutput } from './instrumentation-parser.js';
import { createAndroidTestHistory, deviceKeyOf, ACTIVE_RUN_STATUSES } from './test-history.js';
import { consentPresentation, getAndroidTestConsent } from './test-consent.js';

export const CANCELLED = 'test-run-cancelled';
export const BUILD_OUTPUT_TAIL = 64 * 1024;
export const LOGCAT_LIMIT = 2 * 1024 * 1024;
const MAX_DEVICES = 32;
/** Device lease TTL of a run; renewed by every ADB call and by a heartbeat, so a dead run frees the device soon. */
export const TEST_LEASE_TTL_MS = 10 * 60 * 1000;
export const LEASE_HEARTBEAT_MS = 60 * 1000;
/** Upper bound of the human re-classification after a failed or timed-out suite. */
const RECHECK_TIMEOUT_MS = 15_000;
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const NUMBER_SETTING = /^-?\d+(?:\.\d+)?$/;
const A11Y_SETTING = /^[A-Za-z0-9_.$/:]*$/;
const ANIMATION_KEYS = ['window_animation_scale', 'transition_animation_scale', 'animator_duration_scale'];
const DEMO_COMMANDS = [
  ['-e', 'command', 'enter'],
  ['-e', 'command', 'clock', '-e', 'hhmm', '1200'],
  ['-e', 'command', 'battery', '-e', 'level', '100', '-e', 'plugged', 'false'],
  ['-e', 'command', 'notifications', '-e', 'visible', 'false'],
];

const hashFile = async (file) => {
  const hash = crypto.createHash('sha256');
  await new Promise((resolve, reject) => fs.createReadStream(file).on('data', chunk => hash.update(chunk)).on('error', reject).on('end', () => resolve(undefined)));
  return hash.digest('hex');
};

async function gitIdentity(workspace, apkRelative) {
  try {
    const git = (args) => runGitAsync(args, workspace, { allowFailure: true, timeoutMs: 5000, maxBuffer: 8 * 1024 * 1024 });
    const branch = await git(['rev-parse', '--abbrev-ref', 'HEAD']);
    const commit = await git(['rev-parse', 'HEAD']);
    // Ignored local inputs can affect Gradle; refuse reuse when they cannot be verified.
    const files = await git(['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
    const ignored = await git(['ls-files', '-z', '--others', '--ignored', '--exclude-standard']);
    if (ignored.status !== 0 || ignored.incomplete) throw new Error('incomplete-ignored-inputs');
    const uncertainIgnored = ignored.stdout.split('\0').some(name => name && name !== apkRelative && name !== '.cretli/.android-build-cache.json');
    if ([branch, commit, files].some(r => r.status !== 0 || r.incomplete)) throw new Error('incomplete-git-inputs');
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    const names = [...new Set(files.stdout.split('\0').filter(Boolean))].sort();
    if (names.length > 20000) throw new Error('too-many-inputs');
    for (const name of names) {
      if (name === apkRelative || name === '.cretli/.android-build-cache.json') continue;
      const file = path.resolve(workspace, name);
      if (!file.startsWith(workspace + path.sep)) throw new Error('outside-input');
      const stat = await fs.promises.lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
      hash.update(name + '\0');
      if (!stat) { hash.update('deleted\0'); continue; }
      if (await fs.promises.realpath(file) !== file) throw new Error('symlinked-input');
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('uncertain-input');
      bytes += stat.size;
      if (bytes > 128 * 1024 * 1024) throw new Error('inputs-too-large');
      hash.update(String(stat.mode) + '\0' + await hashFile(file));
    }
    return { branch: branch.stdout.trim(), commit: commit.stdout.trim(), sources: hash.digest('hex'), verified: !uncertainIgnored };
  } catch { return { branch: null, commit: null, verified: false }; }
}

/** @param {{ adb: string, paths: { sdk: string, emulator: string }, workspace: string, profile?: Record<string, string>, runCommand?: typeof runBuildCommand, kvmPath?: string, avdHome?: string }} input */
export async function defaultToolCheck({ adb, paths, workspace, profile = {}, runCommand = runBuildCommand, kvmPath = '/dev/kvm', avdHome = process.env.ANDROID_AVD_HOME || path.join(process.env.ANDROID_USER_HOME || path.join(os.homedir(), '.android'), 'avd') }) {
  const command = async (argv) => {
    const result = await runCommand(argv, { cwd: workspace, timeoutMs: 10000 });
    return { ok: !result.error && result.code === 0, output: result.output || '' };
  };
  const checks = {};
  const javac = await command(['javac', '-version']);
  const java = await command(['java', '-version']);
  checks.jdk = { ok: javac.ok && java.ok, reason: 'jdk-unavailable' };
  checks.adb = { ...await command([adb, 'version']), reason: 'adb-unavailable' };
  const platform = profile.api ? path.join(paths.sdk, 'platforms', `android-${profile.api}`, 'android.jar') : null;
  const platforms = await fs.promises.readdir(path.join(paths.sdk, 'platforms')).catch(() => []);
  const platformFiles = await Promise.all(platforms.map(name => fs.promises.access(path.join(paths.sdk, 'platforms', name, 'android.jar')).then(() => true, () => false)));
  checks.sdk = { ok: platform ? await fs.promises.access(platform).then(() => true, () => false) : platformFiles.some(Boolean), reason: 'sdk-platform-unavailable' };
  checks.kvm = { ok: true };
  if (process.platform === 'linux') {
    const accessible = await fs.promises.access(kvmPath, fs.constants.R_OK | fs.constants.W_OK).then(() => true, () => false);
    checks.kvm = { ok: accessible && (await command([paths.emulator, '-accel-check'])).ok, reason: 'kvm-unusable' };
  }
  const avds = await command([paths.emulator, '-list-avds']);
  const names = avds.output.trim().split(/\r?\n/).filter(Boolean).slice(0, 32);
  const usable = await Promise.all(names.filter(name => /^[A-Za-z0-9_.-]+$/.test(name)).map(async name => {
    try {
      const ini = await fs.promises.readFile(path.join(avdHome, `${name}.ini`), 'utf8');
      const directory = /^path=(.+)$/m.exec(ini)?.[1]?.trim();
      if (!directory) return false;
      const config = await fs.promises.readFile(path.join(directory, 'config.ini'), 'utf8');
      const image = /^image.sysdir.1=(.+)$/m.exec(config)?.[1]?.trim();
      const abi = /^abi.type=(.+)$/m.exec(config)?.[1]?.trim();
      if (!image || (profile.abi && abi !== profile.abi)) return false;
      if (profile.api && !image.includes(`android-${profile.api}/`)) return false;
      await fs.promises.access(path.resolve(paths.sdk, image, 'system.img'), fs.constants.R_OK);
      await fs.promises.access(directory, fs.constants.R_OK | fs.constants.W_OK);
      return true;
    } catch { return false; }
  }));
  checks.avd = { ok: avds.ok && usable.some(Boolean), names, reason: 'avd-unavailable' };
  try {
    const stat = await fs.promises.statfs(workspace);
    const freeBytes = stat.bavail * stat.bsize;
    checks.disk = { ok: freeBytes >= 2 * 1024 ** 3, freeBytes, reason: 'less-than-2gb-free' };
  } catch { checks.disk = { ok: false, reason: 'disk-space-unknown' }; }
  return checks;
}

async function withStage(stage, action) {
  try { return await action(); }
  catch (error) { if (!error.stage) error.stage = stage; throw error; }
}

async function applyProfileSettings(profile, pkg, shell, restore) {
  if (profile.fontScale) {
    const previous = (await shell(['settings', 'get', 'system', 'font_scale'])).trim();
    if (!effectiveFontScale(previous)) throw androidError('font-scale-state-unavailable', 409);
    restore(() => restoreSystemSetting(shell, 'font_scale', previous));
    const output = await shell(['settings', 'put', 'system', 'font_scale', profile.fontScale]);
    if (/error|exception|denied/i.test(output) || (await shell(['settings', 'get', 'system', 'font_scale'])).trim() !== profile.fontScale) throw androidError('font-scale-change-failed', 409);
  }
  if (profile.orientation) await applyProfileOrientation(shell, profile.orientation, restore);
  if (profile.language) {
    const output = await shell(['cmd', 'locale', 'get-app-locales', pkg, '--user', 'current']);
    const previous = /\[([A-Za-z0-9,-]*)\]/.exec(output)?.[1];
    if (previous === undefined) throw androidError('locale-state-unavailable', 409);
    const set = (value, options = {}) => shell(['cmd', 'locale', 'set-app-locales', pkg, '--user', 'current', '--locales', shellQuote(value)], options);
    restore(() => set(previous, { restore: true }));
    const result = await set(profile.language);
    if (/error|exception|unknown/i.test(result)) throw androidError('locale-change-failed', 409);
  }
  if (profile.theme) {
    const previous = /^(?:Night mode:\s*)?(yes|no|auto|custom)\b/m.exec(await shell(['cmd', 'uimode', 'night']))?.[1];
    if (!previous) throw androidError('theme-state-unavailable', 409);
    restore(() => shell(['cmd', 'uimode', 'night', previous], { restore: true }));
    const result = await shell(['cmd', 'uimode', 'night', { light: 'no', dark: 'yes', system: 'auto' }[profile.theme]]);
    if (/error|exception|unknown/i.test(result)) throw androidError('theme-change-failed', 409);
  }
}

function validateProfileApk(profile, info) {
  const reject = code => { throw Object.assign(androidError(code, 422), { stage: 'apk-validate' }); };
  if (!Number.isInteger(info.minSdk) || !Array.isArray(info.nativeAbis)) reject('apk-facts-unavailable');
  if (profile.api && info.minSdk > Number(profile.api)) reject('apk-api-incompatible');
  if (profile.abi && info.nativeAbis.length && !info.nativeAbis.includes(profile.abi)) reject('apk-abi-incompatible');
}

function profileCommands(config, profile) {
  const task = profile.task || (profile.variant ? `:app:assemble${profile.variant[0].toUpperCase()}${profile.variant.slice(1)}` : null);
  if (!task) return config.build.commands;
  return config.build.commands.map(command => {
    const wrapper = command.findIndex(part => /(?:^|\/)gradlew(?:\.bat)?$/.test(part) || part === 'gradle');
    if (wrapper < 0) return [...command, task];
    return [...command.slice(0, wrapper + 1), ...command.slice(wrapper + 1).filter(part => !part.startsWith(':') && !/^(?:assemble|install|bundle|test|connected)[A-Z]/.test(part)), task];
  });
}

const loadedConfigPath = () => '.cretli/android-test.json';

async function readBuildCache(file) {
  try {
    const stat = await fs.promises.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) return null;
    const value = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

/** Single-quotes one word for the device shell (`adb shell` joins argv remotely). */
export const shellQuote = (value) => "'" + String(value).replaceAll("'", "'\\''") + "'";

/**
 * Crashes and ANRs of `pkg` in an unfiltered logcat (main + system + crash).
 * ANRs are logged by system_server, so no PID filter is applied.
 * @param {string} text @param {string} pkg
 */
export function analyzeLogcat(text, pkg) {
  const lines = String(text || '').split(/\r?\n/);
  const ours = (proc) => proc === pkg || proc.startsWith(`${pkg}:`);
  const crashes = [], anrs = [];
  const own = new Set();
  lines.forEach((line, i) => {
    if (/FATAL EXCEPTION/.test(line)) {
      for (let j = i + 1; j <= i + 3 && j < lines.length; j++) {
        const m = /Process: ([A-Za-z0-9_.:]+)/.exec(lines[j]);
        if (!m) continue;
        // Only the first `Process:` line after the header belongs to this crash.
        if (ours(m[1])) {
          const block = lines.slice(i, i + 40);
          crashes.push({ kind: 'java', excerpt: block.join('\n').slice(0, 8000) });
          for (let k = i; k < i + 40 && k < lines.length; k++) own.add(k);
        }
        break;
      }
    }
    const native = /pid: \d+, tid: \d+, name: .*>>> ([A-Za-z0-9_.:]+) <<</.exec(line);
    if (native && ours(native[1])) { crashes.push({ kind: 'native', excerpt: lines.slice(Math.max(0, i - 2), i + 30).join('\n').slice(0, 8000) }); own.add(i); }
    const anr = /ANR in ([A-Za-z0-9_.:]+)/.exec(line);
    if (anr && ours(anr[1])) { anrs.push({ excerpt: lines.slice(i, i + 20).join('\n').slice(0, 8000) }); for (let k = i; k < i + 20 && k < lines.length; k++) own.add(k); }
    if (line.includes(pkg)) own.add(i);
  });
  const packageText = lines.filter((_l, i) => own.has(i)).join('\n');
  return { crashes, anrs, packageText };
}

/** `dumpsys accessibility` → names listed under "Crashed services". */
export function parseCrashedA11y(text) {
  const m = /Crashed services:\s*\{([^}]*)\}/.exec(String(text || '')) || /Crashed services:\s*\[([^\]]*)\]/.exec(String(text || ''));
  if (!m) return [];
  return m[1].split(/[,\s]+/).map((s) => s.trim()).filter(Boolean).map((s) => s.replace(/^ComponentInfo\{|\}$/g, ''));
}

const splitServices = (value) => (value && value !== 'null' ? value.split(':').filter(Boolean) : []);

const activeBuildStops = new Set();
let buildsStopping = false;
/** Stops only private build groups created by this module. */
export function stopAndroidBuilds() {
  buildsStopping = true;
  for (const stop of activeBuildStops) stop();
}

/**
 * Default build step: spawns argv in the workspace, keeps the output tail.
 * On POSIX, spawns in its own process group (`detached: true`) and verifies
 * PID startTicks on Linux before signalling `-pid` on timeout/cancel. On
 * POSIX without /proc, the group can be signalled while its launcher is alive.
 * This keeps wrapper scripts (e.g. `./gradlew`) from leaving descendants.
 * @param {string[]} argv @param {{ cwd: string, timeoutMs: number, signal?: AbortSignal, inspectProcess?: typeof inspectProcessDefault, platform?: NodeJS.Platform }} opts
 * @returns {Promise<{ code: number|null, output: string, error?: string }>}
 */
export function runBuildCommand(argv, { cwd, timeoutMs, signal = undefined, inspectProcess = inspectProcessDefault, platform = process.platform }) {
  if (signal?.aborted || buildsStopping) return Promise.resolve({ code: null, output: '', error: CANCELLED });
  return new Promise((resolve) => {
    const useGroup = platform !== 'win32';
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd,
        shell: false,
        windowsHide: true,
        detached: useGroup,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch { resolve({ code: null, output: '', error: 'build-spawn-failed' }); return; }
    const startTicks = Number.isInteger(child.pid) ? (inspectProcess(child.pid)?.startTicks ?? null) : null;
    let output = Buffer.alloc(0), error, exited = false, leaderExited = false;
    const collect = (chunk) => {
      output = Buffer.concat([output, chunk]);
      if (output.length > BUILD_OUTPUT_TAIL * 2) output = output.subarray(output.length - BUILD_OUTPUT_TAIL);
    };
    const kill = (reason) => {
      error = error || reason;
      if (exited) return;
      if (useGroup && Number.isInteger(child.pid) && child.pid > 1) {
        const current = inspectProcess(child.pid);
        // A private PGID stays reserved while inherited-pipe descendants exist.
        // Only the observed exit event permits a missing leader; a reused PID fails closed.
        const identityOk = current
          ? startTicks != null && String(current.startTicks) === String(startTicks)
          : leaderExited || (platform !== 'linux' && !leaderExited && child.exitCode === null && child.signalCode === null);
        if (identityOk) {
          try { process.kill(-child.pid, 'SIGKILL'); } catch { /* group already gone */ }
        }
      } else {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }
      // A shared daemon outside the private group may retain pipes; cancellation must still settle.
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const stop = () => kill(CANCELLED);
    activeBuildStops.add(stop);
    child.once('exit', () => { leaderExited = true; });
    const timer = setTimeout(() => kill('build-timeout'), timeoutMs);
    const onAbort = () => kill(CANCELLED);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.once('error', (err) => { error = error || (/** @type {any} */ (err).code === 'ENOENT' ? 'build-command-not-found' : 'build-spawn-failed'); });
    child.once('close', (code) => {
      exited = true;
      activeBuildStops.delete(stop);
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ code, output: output.subarray(Math.max(0, output.length - BUILD_OUTPUT_TAIL)).toString('utf8'), ...(error ? { error } : {}) });
    });
  });
}

/** Long-running device process (screenrecord) without a host shell. */
function spawnDeviceProcess(file, args) {
  const child = spawn(file, args, { shell: false, windowsHide: true, stdio: 'ignore' });
  const exited = new Promise((resolve) => { child.once('close', resolve); child.once('error', resolve); });
  return { exited, kill: () => { try { child.kill('SIGKILL'); } catch { /* gone */ } } };
}

const nowIso = (now) => new Date(now()).toISOString();

/**
 * @param {{
 *   toolCheck?: typeof defaultToolCheck, runner?: typeof runAdb, getAdbPath?: () => string, policy?: any, fleet?: any, leases?: any, emulator?: any,
 *   history?: ReturnType<typeof createAndroidTestHistory>, consent?: any,
 *   runBuild?: typeof runBuildCommand, apkInfo?: typeof readApkInfo, loadConfig?: typeof loadTestConfig,
 *   gradleQueue?: ReturnType<typeof getAndroidGradleQueue> | null,
 *   spawnProcess?: typeof spawnDeviceProcess, sleep?: (ms: number, signal?: AbortSignal) => Promise<void>, now?: () => number,
 *   setIntervalFn?: typeof setInterval, clearIntervalFn?: typeof clearInterval, leaseTtlMs?: number,
 *   setTimeoutFn?: typeof setTimeout, clearTimeoutFn?: typeof clearTimeout,
 *   env?: Record<string, string | undefined>, guiBindings?: ReturnType<typeof getGuiBindingRegistry> | null,
 * }} [options]
 */
export function createAndroidTestRunner(options = {}) {
  const adbRunner = options.runner || runAdb;
  const getAdbPath = options.getAdbPath || resolveAndroidAdbPath;
  const policy = () => options.policy || getAndroidAccessPolicy();
  const fleet = () => options.fleet || getAndroidFleet();
  const leases = () => options.leases || getDeviceLeaseManager();
  const emulator = () => options.emulator || getAndroidEmulatorService();
  const gradleQueue = () => options.gradleQueue || getAndroidGradleQueue();
  const history = options.history || createAndroidTestHistory();
  const consent = () => options.consent || getAndroidTestConsent();
  const runBuild = options.runBuild || runBuildCommand;
  const apkInfo = options.apkInfo || readApkInfo;
  const managed = () => guiUseEnabled(options.env || process.env);
  const bindings = () => options.guiBindings || getGuiBindingRegistry();
  const loadConfig = options.loadConfig || loadTestConfig;
  const toolCheck = options.toolCheck || defaultToolCheck;
  const spawnProcess = options.spawnProcess || spawnDeviceProcess;
  const now = options.now || Date.now;
  /** Interruptible wait: resolves early when `signal` aborts. */
  const baseSleep = options.sleep || ((ms, signal) => new Promise((resolve) => {
    if (signal?.aborted) return resolve(undefined);
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(undefined); }
    signal?.addEventListener('abort', done, { once: true });
  }));
  const setTimeoutFn = options.setTimeoutFn || setTimeout;
  const clearTimeoutFn = options.clearTimeoutFn || clearTimeout;
  const setIntervalFn = options.setIntervalFn || setInterval;
  const clearIntervalFn = options.clearIntervalFn || clearInterval;
  const leaseTtlMs = options.leaseTtlMs ?? TEST_LEASE_TTL_MS;
  /** @type {Map<string, { run: Record<string, any>, controller: AbortController, done: Promise<any> | null }>} */
  const active = new Map();

  const save = (run) => history.put(run);

  async function checkEnvironment(workspace, profile) {
    const checks = await toolCheck({ workspace, profile, adb: getAdbPath(), paths: resolveEmulatorPaths() });
    const failed = Object.entries(checks).filter(([, value]) => value?.ok === false);
    if (failed.length) throw Object.assign(androidError('android-environment-not-ready', 503), { stage: 'precheck', detail: failed.map(([name, value]) => `${name}: ${value.reason || 'unavailable'}`).join('; '), checks });
    return checks;
  }

  async function loadProfile(workspace, profileName) {
    const loaded = await loadConfig(workspace).catch(error => { throw Object.assign(error, { stage: 'config' }); });
    const profile = profileName && Object.hasOwn(loaded.config.profiles || {}, profileName) ? loaded.config.profiles[profileName] : null;
    if (profileName && !profile) throw Object.assign(androidError('unknown-profile', 400), { stage: 'profile' });
    return { loaded, profile: profile || {}, profileName: profileName || null };
  }

  async function prepare(input, { validateApk = managed() } = {}) {
    const root = (validateApk && input.operationTarget?.path) || input.workspace;
    const { loaded, profile, profileName } = await loadProfile(root, input.profile);
    const checks = await checkEnvironment(loaded.workspace, profile);
    const branch = await gitIdentity(loaded.workspace, profile.apk || loaded.config.apks.app);
    const apkPath = await resolveWorkspaceApk(loaded.workspace, profile.apk || loaded.config.apks.app).catch(error => { if (error.code === 'apk-not-found') return null; throw error; });
    let apk = null;
    if (apkPath) {
      const info = await apkInfo(apkPath);
      const stat = await fs.promises.stat(apkPath);
      if (checks.disk && checks.disk.freeBytes < stat.size * 2) throw Object.assign(androidError('android-environment-not-ready', 503), { stage: 'precheck', detail: 'insufficient space for APK install', checks });
      if (profile.package && profile.package !== info.package) throw Object.assign(androidError('apk-package-mismatch', 422), { stage: 'apk-validate' });
      validateProfileApk(profile, info);
      apk = { ...info, sha256: await hashFile(apkPath), bytes: stat.size };
      if (validateApk) {
        // Metadata only: prepare reserves nothing and binds no app for screen reads.
        const preflight = await preflightApk({ root: loaded.workspace, apk: profile.apk || loaded.config.apks.app, expectedPackage: profile.package || loaded.config.apks.package, expectSha256: apk.sha256, profile, apkInfo });
        apk = { ...apk, path: preflight.relative, validated: true };
      }
    }
    return { ok: true, profile: profileName, workspace: loaded.workspace, configHash: loaded.hash, branch, apk, checks };
  }

  async function deploy(input) {
    if (input.signal?.aborted || buildsStopping) throw androidError(CANCELLED, 409);
    if (input.source !== 'rest' && (input.consentHash !== undefined || input.installConsentHash !== undefined || input.consent !== undefined)) throw androidError('consent-not-allowed', 403);
    input = { ...input, operationTarget: input.operationTarget ? structuredClone(input.operationTarget) : null, devices: Array.isArray(input.devices) ? [...input.devices] : input.devices };
    input.devices = await chooseRequestedDevices(input.devices, input.workspace);
    if (input.operationTarget) input.operationTarget = Object.freeze({ ...input.operationTarget, deviceId: input.devices !== 'pool' && input.devices.length === 1 ? input.devices[0] : '', deviceIds: Object.freeze(input.devices === 'pool' ? ['pool'] : [...input.devices]) });
    const { loaded, profile, profileName } = await loadProfile(input.operationTarget?.path || input.workspace, input.profile);
    const checks = await checkEnvironment(loaded.workspace, profile);
    const packageName = profile.package || loaded.config.apks.package;
    if (!packageName) throw androidError('profile-package-required', 400);
    const apkRelative = profile.apk || loaded.config.apks.app;
    const branch = await gitIdentity(loaded.workspace, profile.apk || loaded.config.apks.app);
    const buildKey = crypto.createHash('sha256').update(JSON.stringify({ configHash: loaded.hash, branch, profileName, profile, commands: loaded.config.build.commands })).digest('hex');
    let apkPath = await resolveWorkspaceApk(loaded.workspace, apkRelative).catch(error => { if (error.code === 'apk-not-found') return null; throw error; });
    let apkHash = apkPath ? await hashFile(apkPath) : null;
    const metadataDir = path.join(loaded.workspace, '.cretli');
    const realMetadataDir = await fs.promises.realpath(metadataDir).catch(() => null);
    if (!realMetadataDir || realMetadataDir !== metadataDir) throw androidError('test-config-outside-workspace', 403);
    const manifestPath = path.join(realMetadataDir, '.android-build-cache.json');
    const manifest = await readBuildCache(manifestPath);
    const previous = manifest?.[buildKey];
    const reusable = Boolean(branch.verified && previous && apkPath && previous.apkPath === apkRelative && previous.apkHash === apkHash && previous.branch?.commit === branch.commit && previous.branch?.branch === branch.branch);
    let built = false;
    if (!reusable) {
      const registry = consent();
      const key = { workspace: loaded.workspace, hash: buildKey };
      if (!registry.has(key)) {
        if (input.source === 'rest' && input.consentHash === buildKey) registry.grant(key);
        else if (input.source === 'mcp' && input.chatId) {
          const presentation = consentPresentation({ ...loaded, config: { ...loaded.config, build: { ...loaded.config.build, commands: profileCommands(loaded.config, profile) } } }, { suite: `deploy:${profileName || 'default'}`, devices: input.devices || 'pool', operationTarget: input.operationTarget });
          const card = registry.request({ ...presentation, hash: buildKey, chatId: input.chatId, operationTarget: input.operationTarget || null });
          return { ok: true, status: 'consent-pending', consentId: card.id || null, consentOutcome: card.outcome, resume: card.outcome.then((outcome) => outcome === 'once' ? deploy(input) : { ok: false, error: outcome === 'timeout' ? 'consent-timeout' : 'consent-denied', status: 'consent-denied', stage: 'build-consent' }), buildKey, checks };
        } else return { ok: false, status: 409, error: 'consent-required', consentHash: buildKey, checks };
      }
      const commands = profileCommands(loaded.config, profile);
      const buildResult = await gradleQueue().run(async ({ signal: buildSignal }) => {
        for (const command of commands) {
          if (buildSignal.aborted) throw androidError(CANCELLED, 409);
          const result = await runBuild(command, { cwd: loaded.workspace, timeoutMs: loaded.config.build.timeoutMs, signal: buildSignal });
          if (result.error || result.code !== 0) {
            return { ok: false, status: 'build-failed', error: result.error || 'build-failed', stage: 'build', output: String(result.output).slice(-4000), buildKey, checks };
          }
        }
        return { ok: true };
      }, { signal: input.signal || null, owner: input.chatId ? `mcp:${input.chatId}` : loaded.workspace });
      if (!buildResult.ok) return buildResult;
      built = true;
      apkPath = await resolveWorkspaceApk(loaded.workspace, apkRelative);
      apkHash = await hashFile(apkPath);
      const info = await apkInfo(apkPath);
      if (info.package !== packageName) return { ok: false, status: 'apk-mismatch', error: 'apk-package-mismatch', stage: 'apk-validate', expectedPackage: packageName, actualPackage: info.package, checks };
      validateProfileApk(profile, info);
      const currentBranch = await gitIdentity(loaded.workspace, profile.apk || loaded.config.apks.app);
      if (branch.verified && (currentBranch.commit !== branch.commit || currentBranch.branch !== branch.branch || currentBranch.sources !== branch.sources)) return { ok: false, status: 'build-invalidated', error: 'branch-changed-during-build', stage: 'build-verify', checks };
      if (branch.verified && currentBranch.verified) {
        const next = { ...(manifest || {}), [buildKey]: { apkPath: apkRelative, apkHash, branch, package: info.package, versionCode: info.versionCode, updatedAt: nowIso(now) } };
        writeJsonAtomic(manifestPath, next);
      }
    }
    apkPath ||= await resolveWorkspaceApk(loaded.workspace, apkRelative);
    apkHash ||= await hashFile(apkPath);
    // Managed flow: prove path, package, checksum and profile before any device is reserved.
    const preflight = managed() ? await preflightApk({ root: loaded.workspace, apk: apkRelative, expectedPackage: packageName, expectSha256: apkHash, profile, apkInfo }) : null;
    const info = preflight ? await apkInfo(preflight.file) : await apkInfo(apkPath);
    validateProfileApk(profile, info);
    const devices = await resolveTargets(input.devices, input.workspace, packageName);
    if (!devices.length) return { ok: false, error: 'no-eligible-devices', stage: 'device-selection', built, buildKey, checks };
    if (info.package !== packageName) return { ok: false, status: 'apk-mismatch', error: 'apk-package-mismatch', stage: 'apk-validate', checks };
    const outcomes = [];
    for (const row of devices) outcomes.push(await deployToDevice(row, input.workspace, packageName, apkPath, apkHash, info, profile, input, preflight));
    return { ok: true, profile: profileName, branch, buildKey, apk: { path: apkRelative, sha256: apkHash, ...info }, built, devices: outcomes, checks };
  }

  async function diagnose(input) {
    if (input.package !== undefined && !PACKAGE_RE.test(input.package)) throw androidError('invalid-package', 400);
    let prep;
    try { prep = await prepare(input, { validateApk: false }); }
    catch (error) { return { ok: false, stage: error.stage || 'prepare', error: error.code || 'android-prepare-failed', checks: error.checks || {}, detail: error.detail }; }
    const rows = await resolveTargets(input.devices, prep.workspace, null);
    const results = [];
    for (const row of rows) {
      try {
        emulator().assertAccessible?.(row.serial, { workspace: prep.workspace });
        await policy().check(row.serial, { workspace: prep.workspace, allowPackages: input.package ? [input.package] : [] });
        const text = (await adbFor(row.serial, ['logcat', '-d', '-b', 'main', '-b', 'system', '-b', 'crash', '-t', '2000'])).toString('utf8');
        const filtered = input.package ? analyzeLogcat(text, input.package).packageText : text.split(/\r?\n/).filter((line) => /AndroidRuntime|FATAL EXCEPTION|ANR in|ActivityManager|PackageManager|INSTALL_FAILED/.test(line)).slice(-300).join('\n');
        results.push({ serial: row.serial, ok: true, logcat: filtered.slice(-32_000) });
      } catch (error) { results.push({ serial: row.serial, ok: false, stage: 'logcat', error: error?.code || 'adb-failed' }); }
    }
    return { ...prep, devices: results };
  }

  /** Omission selects only an unambiguous device; an explicit pool remains a fleet request. */
  async function chooseRequestedDevices(requested, workspace) {
    if (Array.isArray(requested) && requested.length === 1 && requested[0] === 'pool') return 'pool';
    if (requested !== undefined) return Array.isArray(requested) ? [...requested] : requested;
    const targets = await resolveTargets('pool', workspace);
    if (targets.length > 1) throw androidError('device-selection-required', 409);
    if (!targets.length) throw androidError('no-eligible-devices', 409);
    return [targets[0].serial];
  }

  async function resolveTargets(requested, workspace, _allowPackage) {
    const rows = await fleet().list({ workspace });
    const wanted = requested === undefined || requested === 'pool' ? rows.filter((r) => r.kind === 'emulator' || (r.kind === 'registered' && r.device?.testPool === true)) : rows.filter((r) => requested.includes(r.serial) || requested.includes(r.device?.id));
    return wanted.filter((r) => r.serial && r.connected).map((row) => ({ serial: row.serial, row }));
  }

  async function adbFor(serial, args) {
    return leases().withDeviceSlot(serial, () => adbRunner(getAdbPath(), ['-s', serial, ...args], { timeout: 30_000, maxBuffer: 2 * 1024 * 1024 }));
  }

  async function checkDeviceCompatibility(serial, profile, apk, deviceAdb = args => adbFor(serial, args)) {
    let props;
    try { props = (await deviceAdb(['shell', 'getprop'])).toString('utf8'); } catch (error) { if (error.code === 'lease-lost') throw error; return 'device-facts-unavailable'; }
    const api = Number(/\[ro.build.version.sdk\]: \[(\d+)\]/.exec(props)?.[1]) || null;
    const abis = /\[ro.product.cpu.abilist\]: \[([^\]]+)\]/.exec(props)?.[1]?.split(',') || [];
    if (!api || !abis.length) return 'device-facts-unavailable';
    if (!Number.isInteger(apk.minSdk)) return 'apk-facts-unavailable';
    if (profile.api && api && api < Number(profile.api)) return 'device-api-below-profile';
    if (profile.abi && abis.length && !abis.includes(profile.abi)) return 'device-abi-mismatch';
    if (apk.minSdk !== null && api && api < apk.minSdk) return 'sdk-below-min-sdk';
    if (apk.nativeAbis?.length && abis.length && !abis.some((abi) => apk.nativeAbis.includes(abi))) return 'abi-mismatch';
    return null;
  }

  async function deployToDevice(target, workspace, packageName, apkPath, apkHash, info, profile, input, preflight = null) {
    const owner = `test-run:${crypto.randomUUID()}`;
    const serial = target.serial;
    let allocation;
    let generation;
    const verifyChatState = () => { if (input.source === 'mcp') leases().assertStateVerified(serial, `mcp:${input.chatId}`); };
    const deviceAdb = (args, { restore = false } = {}) => leases().withDeviceSlot(serial, async () => {
      if (!leases().holds(serial, owner, allocation)) throw androidError('lease-lost', 409);
      emulator().assertAccessible?.(serial, { workspace });
      const record = emulator().getManagedRecord?.(serial);
      if (record?.closing || (generation !== undefined && record?.generation !== generation)) throw androidError('lease-lost', 409);
      await policy().check(serial, { workspace, allowPackages: [packageName] });
      if (!leases().holds(serial, owner, allocation)) throw androidError('lease-lost', 409);
      if (args[0] === 'install' && await hashFile(apkPath) !== apkHash) throw androidError('apk-changed-before-install', 409);
      if (!leases().holds(serial, owner, allocation)) throw androidError('lease-lost', 409);
      emulator().assertAccessible?.(serial, { workspace });
      if (generation !== undefined && emulator().getManagedRecord?.(serial)?.generation !== generation) throw androidError('lease-lost', 409);
      verifyChatState();
      const run = (finalArgs) => adbRunner(getAdbPath(), ['-s', serial, ...finalArgs], { timeout: 30000, maxBuffer: 2 * 1024 * 1024, signal: restore ? undefined : input.signal });
      if (args[0] !== 'install' || !preflight) return run(args);
      const staged = await stageApk(preflight);
      try {
        // Time passed while copying: ownership is proven again right before the install.
        if (!leases().holds(serial, owner, allocation)) throw androidError('lease-lost', 409);
        verifyChatState();
        return await run([...args.slice(0, -1), staged.file]);
      } finally { await staged.dispose(); }
    }, { signal: restore ? undefined : input.signal });
    try {
      if (target.row.kind !== 'emulator' && (target.row.kind !== 'registered' || target.row.device?.testPool !== true)) return { serial, status: 'rejected', stage: 'access-policy', error: 'device-not-in-pool' };
      await policy().check(serial, { workspace, allowPackages: packageName ? [packageName] : [] });
      verifyChatState();
      if (preflight) await assertApkUnchanged(preflight);
      generation = emulator().getManagedRecord?.(serial)?.generation;
      allocation = leases().acquire(serial, owner, { ttlMs: leaseTtlMs, generation });
    } catch (error) { return { serial, status: 'rejected', stage: error?.stage === 'apk-validate' ? 'apk-validate' : 'lease', error: error?.code || 'device-not-available' }; }
    const bindingKey = preflight && input.source === 'mcp' && input.chatId ? { workspace, chatId: input.chatId, serial } : null;
    let stage = 'compatibility';
    const restores = [];
    try {
      stage = 'compatibility';
      const incompatibility = await checkDeviceCompatibility(serial, profile, info, deviceAdb);
      if (incompatibility) return { serial, status: 'rejected', stage, error: incompatibility };
      // A serial and versionCode cannot prove APK identity after external installs or device replacement.
      // Reinstall conservatively; Android's -r preserves data and rejects conflicting signatures.
      stage = 'install-consent';
      const installKey = { workspace, hash: `install:${apkHash}` };
      const registry = consent();
      if (!registry.has(installKey)) {
        if (input.source === 'rest' && input.installConsentHash === installKey.hash) registry.grant(installKey);
        else if (input.source === 'mcp' && input.chatId) {
          const permission = registry.request({ workspace, configPath: loadedConfigPath(), hash: installKey.hash, commands: [], suite: `install:${packageName}`, devices: [serial], chatId: input.chatId });
          const outcome = await permission.outcome;
          if (outcome !== 'once') return { serial, status: 'failed', stage: 'install-consent', error: outcome === 'timeout' ? 'consent-timeout' : 'consent-denied', consentId: permission.id || null };
          registry.grant(installKey);
        } else return { serial, status: 'consent-required', stage: 'install-consent', consentHash: installKey.hash };
      }
      stage = 'install';
      if (bindingKey) bindings().revoke(bindingKey);
      const output = (await deviceAdb(['install', '-r', apkPath])).toString('utf8');
      if (/INSTALL_FAILED_UPDATE_INCOMPATIBLE|signatures do not match/i.test(output)) return { serial, status: 'failed', stage, error: 'signature-conflict', dataPreserved: true, output: output.slice(-2000), logcat: await filteredLogcat(serial, packageName, deviceAdb).catch(() => '') };
      if (!/\bSuccess\b/.test(output)) return { serial, status: 'failed', stage, error: 'install-failed', output: output.slice(-2000), logcat: await filteredLogcat(serial, packageName, deviceAdb).catch(() => '') };
      stage = 'profile';
      await applyProfileSettings(profile, packageName, (args, options) => deviceAdb(['shell', ...args], options).then(bytes => bytes.toString('utf8')), fn => restores.push(fn));
      if (profile.activity || info.launchActivity) {
        stage = 'launch';
        const activity = profile.activity || info.launchActivity;
        const launch = (await deviceAdb(['shell', 'am', 'start', '-W', '-n', shellQuote(`${packageName}/${activity.startsWith('.') ? packageName + activity : activity}`)])).toString('utf8');
        if (/^Error|Exception|Status: timeout/m.test(launch)) throw androidError('launch-failed', 502);
      }
      let foreground;
      if (bindingKey) {
        // The GUI binding needs proof of the foreground app; without it the deploy still passes.
        const focus = await readFocusLine((args) => deviceAdb(['shell', ...args]).then((bytes) => bytes.toString('utf8'))).catch(() => '');
        foreground = focus.includes(`${packageName}/`);
        if (foreground) bindings().publish({ ...bindingKey, generation, package: packageName, sha256: apkHash });
      }
      return { serial, status: 'passed', installed: true, reused: false, sha256: apkHash, ...(bindingKey ? { foreground } : {}) };
    } catch (error) {
      const signatureConflict = stage === 'install' && /INSTALL_FAILED_UPDATE_INCOMPATIBLE|signatures do not match/i.test(error?.output || '');
      return { serial, status: 'failed', stage, ...(signatureConflict ? { dataPreserved: true, output: error.output } : {}), error: signatureConflict ? 'signature-conflict' : error?.code || 'android-deploy-failed', logcat: await filteredLogcat(serial, packageName, deviceAdb).catch(() => '') };
    } finally {
      for (const restore of restores.reverse()) { try { await restore(); } catch { /* Best effort device setting restore. */ } }
      leases().release(serial, owner, allocation);
    }
  }

  async function filteredLogcat(serial, packageName, deviceAdb = args => adbFor(serial, args)) {
    const text = (await deviceAdb(['logcat', '-d', '-b', 'main', '-b', 'system', '-b', 'crash', '-t', '1000'])).toString('utf8');
    return analyzeLogcat(text, packageName).packageText.slice(-16_000);
  }

  /** @param {Record<string, any>} run @param {string} status @param {string|null} [error] */
  function finish(run, status, error = null) {
    run.status = status;
    run.error = error;
    run.finishedAt = nowIso(now);
    const counts = {};
    for (const d of run.devices) counts[d.status] = (counts[d.status] || 0) + 1;
    run.summary = counts;
    save(run);
    active.delete(run.id);
    return run;
  }

  /**
   * Validates the request and starts a run, or returns the consent state.
   * @param {{ workspace: string, chatId?: string, suite: string, devices?: unknown, shard?: boolean, source: 'mcp'|'rest', consentHash?: string, profile?: string, operationTarget?: Record<string, any>, comparisonTarget?: Record<string, any> }} input
   */
  async function start(input) {
    input = { ...input, devices: Array.isArray(input.devices) ? [...input.devices] : input.devices };
    const source = input.source === 'rest' ? 'rest' : 'mcp';
    if (source !== 'rest' && input.consentHash !== undefined) throw androidError('consent-not-allowed', 403);
    let operationTarget = input.operationTarget?.ok === true
      ? Object.freeze(structuredClone(input.operationTarget))
      : null;
    const executionWorkspace = operationTarget?.path || input.workspace;
    const loaded = await loadConfig(executionWorkspace);
    const profileName = input.profile ? String(input.profile) : null;
    const profile = profileName ? (Object.hasOwn(loaded.config.profiles || {}, profileName) ? loaded.config.profiles[profileName] : null) : {};
    if (profileName && !profile) throw Object.assign(androidError('unknown-profile', 400), { stage: 'profile' });
    const suiteName = String(input.suite || '');
    const suite = Object.hasOwn(loaded.config.suites, suiteName) ? loaded.config.suites[suiteName] : null;
    if (!suite) throw Object.assign(androidError('unknown-suite', 400), { suites: Object.keys(loaded.config.suites) });
    let devices = await chooseRequestedDevices(input.devices, input.workspace);
    if (devices !== 'pool') {
      if (!Array.isArray(devices) || !devices.length || devices.length > MAX_DEVICES || !devices.every((d) => typeof d === 'string' && d.length > 0 && d.length <= 128)) throw androidError('invalid-devices', 400);
      devices = [...new Set(devices)];
    }
    if (devices !== 'pool' && operationTarget && Array.isArray(operationTarget.deviceIds)
      && operationTarget.deviceIds.length && JSON.stringify(operationTarget.deviceIds) !== JSON.stringify(devices)) {
      throw androidError('operation-target-mismatch', 409);
    }
    if (operationTarget) operationTarget = Object.freeze({ ...operationTarget, deviceId: devices !== 'pool' && devices.length === 1 ? devices[0] : '', deviceIds: Object.freeze(devices === 'pool' ? ['pool'] : [...devices]) });
    if (input.shard !== undefined && typeof input.shard !== 'boolean') throw androidError('invalid-shard', 400);
    const shard = suite.type === 'instrumentation' && (input.shard ?? suite.shard) === true;
    await checkEnvironment(loaded.workspace, profile || {});
    const presentation = consentPresentation({ ...loaded, config: { ...loaded.config, build: { ...loaded.config.build, commands: profileCommands(loaded.config, profile || {}) } } }, { suite: suiteName, devices: /** @type {any} */ (devices), operationTarget });
    const key = { workspace: loaded.workspace, hash: loaded.hash };
    const registry = consent();
    let granted = registry.has(key);
    if (!granted && source === 'rest') {
      if (input.consentHash !== loaded.hash) return { ok: false, status: 409, error: 'consent-required', consent: presentation };
      registry.grant(key);
      granted = true;
    }
    if (!granted && !input.chatId) throw androidError('chat-required', 400);
    const run = {
      id: crypto.randomUUID(), workspace: input.workspace, executionWorkspace, chatId: input.chatId || '', source,
      operationTarget, comparisonTarget: input.comparisonTarget ? structuredClone(input.comparisonTarget) : operationTarget,
      suite: suiteName, suiteType: suite.type, shard, requestedDevices: devices,
      profileName, profile: profile || {},
      configPath: loaded.relativePath, configHash: loaded.hash, commands: presentation.commands,
      status: granted ? 'building' : 'awaiting-consent', consentId: null, error: null,
      createdAt: nowIso(now), startedAt: null, finishedAt: null,
      build: null, apk: null, warnings: [], devices: [], summary: {},
    };
    const controller = new AbortController();
    const slot = { run, controller, done: null };
    active.set(run.id, slot);
    if (granted) {
      slot.done = execute(run, loaded, suite, controller.signal);
      return { ok: true, run: structuredClone(run), done: slot.done };
    }
    const card = registry.request({ ...presentation, chatId: run.chatId, runId: run.id, operationTarget });
    run.consentId = card.id || null;
    save(run);
    const consentOutcome = card.outcome.then((outcome) => {
      if (run.status !== 'awaiting-consent') return outcome;
      if (outcome !== 'once') { finish(run, outcome === 'timeout' ? 'consent-timeout' : 'consent-denied', outcome === 'timeout' ? 'consent-timeout' : 'consent-denied'); return outcome; }
      run.status = 'building';
      slot.done = execute(run, loaded, suite, controller.signal);
      return outcome;
    });
    return { ok: true, run: structuredClone(run), consentPending: true, consentId: run.consentId, consentOutcome };
  }

  /** @param {Record<string, any>} run @param {any} loaded @param {any} suite @param {AbortSignal} signal */
  async function execute(run, loaded, suite, signal) {
    const { config } = loaded;
    run.startedAt = nowIso(now);
    run.status = 'building';
    save(run);
    try {
      // 1. Build once, sequentially inside the dedicated Gradle build queue.
      let output = '';
      let buildFailure = null;
      await gradleQueue().run(async ({ signal: buildSignal }) => {
        for (const argv of profileCommands(config, run.profile)) {
          if (signal.aborted || buildSignal.aborted) return;
          const result = await runBuild(argv, { cwd: loaded.workspace, timeoutMs: config.build.timeoutMs, signal: buildSignal });
          output = (output + `$ ${argv.join(' ')}\n${result.output}\n`).slice(-BUILD_OUTPUT_TAIL);
          if (signal.aborted || buildSignal.aborted) return;
          if (result.error || result.code !== 0) {
            buildFailure = { failedCommand: argv.join(' ').slice(0, 400), code: result.code ?? null, error: result.error || 'build-failed' };
            return;
          }
        }
      }, { signal, requestId: run.id, owner: `test-run:${run.id}` }).catch((err) => {
        if (/** @type {any} */ (err)?.code === 'build-cancelled') return;
        throw err;
      });
      if (signal.aborted) { run.build = { output }; return finish(run, 'cancelled', CANCELLED); }
      if (buildFailure) {
        run.build = { output, failedCommand: buildFailure.failedCommand, code: buildFailure.code };
        return finish(run, 'build-failed', buildFailure.error);
      }
      run.build = { output };
      // 2. APK metadata (aapt2) and the expected package. The managed flow proves path, package,
      // checksum and profile of both APKs here, before any device is selected or reserved.
      const appRelative = run.profile.apk || config.apks.app;
      const appPreflight = managed() ? await preflightApk({ root: loaded.workspace, apk: appRelative, expectedPackage: run.profile.package || config.apks.package, profile: run.profile, apkInfo }) : null;
      const appPath = appPreflight ? appPreflight.file : await resolveWorkspaceApk(loaded.workspace, appRelative);
      const app = appPreflight
        ? { package: appPreflight.package, versionName: appPreflight.versionName, versionCode: appPreflight.versionCode, minSdk: appPreflight.minSdk, launchActivity: appPreflight.launchActivity, nativeAbis: appPreflight.nativeAbis }
        : await apkInfo(appPath);
      if (run.profile.activity) app.launchActivity = run.profile.activity;
      const packageName = run.profile.package || config.apks.package;
      if (packageName && app.package !== packageName) throw androidError('apk-package-mismatch', 422);
      if (run.profile.api && app.minSdk !== null && app.minSdk > Number(run.profile.api)) throw androidError('apk-api-incompatible', 422);
      let test = null, testPath = null, testPreflight = null;
      if (config.apks.test) {
        testPreflight = appPreflight ? await preflightApk({ root: loaded.workspace, apk: config.apks.test, apkInfo }) : null;
        testPath = testPreflight ? testPreflight.file : await resolveWorkspaceApk(loaded.workspace, config.apks.test);
        test = testPreflight || await apkInfo(testPath);
      }
      const preflights = appPreflight ? [appPreflight, testPreflight].filter(Boolean) : [];
      run.apk = { package: app.package, versionName: app.versionName, versionCode: app.versionCode, minSdk: app.minSdk, launchActivity: app.launchActivity, nativeAbis: app.nativeAbis, testPackage: test?.package || null, ...(appPreflight ? { sha256: appPreflight.sha256 } : {}) };
      if (suite.type === 'instrumentation' && !suite.runner && !test) throw androidError('test-apk-required', 400);
      run.status = 'running';
      save(run);
      // 3. Device selection.
      const targets = await selectDevices(run, app, signal, preflights);
      const accepted = targets.filter((t) => t.accepted);
      if (accepted.length && app.minSdk !== null && !accepted.some((t) => t.sdk === app.minSdk)) run.warnings.push('min-sdk-not-covered');
      save(run);
      // 4. Per device in parallel (the shared slot scheduler bounds the total).
      const context = { run, loaded, config, suite, app, appPath, appPreflight, test, testPath, testPreflight, signal, shardCount: accepted.length };
      await Promise.all(accepted.map((target, index) => runDevice(context, target, index)));
      return finish(run, signal.aborted ? 'cancelled' : 'completed', signal.aborted ? CANCELLED : null);
    } catch (err) {
      const code = /** @type {any} */ (err)?.code || 'test-run-failed';
      for (const d of run.devices) {
        if (d.status !== 'pending') continue;
        d.status = 'cancelled';
        if (d.serial) leases().release(d.serial, `test-run:${run.id}`);
      }
      return finish(run, signal.aborted ? 'cancelled' : 'failed', signal.aborted ? CANCELLED : code);
    }
  }

  /** Resolves requested ids/serials or the pool to policy-checked, leased targets. */
  async function selectDevices(run, app, signal, preflights = []) {
    const rows = await fleet().list({ workspace: run.workspace });
    const owner = `test-run:${run.id}`;
    /** @type {Array<{ row: any, requested: string }>} */
    let wanted;
    if (run.requestedDevices === 'pool') {
      wanted = rows.filter((r) => r.kind === 'emulator' || (r.kind === 'registered' && r.device?.testPool === true)).map((row) => ({ row, requested: row.device?.id || row.serial }));
    } else {
      wanted = run.requestedDevices.map((requested) => ({ requested, row: rows.find((r) => r.serial === requested || r.device?.id === requested) || null }));
    }
    const targets = [];
    // An id and a serial of the same device resolve to one row: one session per serial.
    const seenSerials = new Set();
    for (const { row, requested } of wanted) {
      if (row?.serial) {
        if (seenSerials.has(row.serial)) continue;
        seenSerials.add(row.serial);
      }
      const entry = {
        key: deviceKeyOf(row?.device?.id || row?.serial || requested), deviceId: row?.device?.id || null, serial: row?.serial || null,
        name: row?.device?.name || row?.model || requested, status: 'pending', reason: null, steps: [], notes: [], crashes: [], anrs: [], artifacts: {},
      };
      run.devices.push(entry);
      const reject = (reason) => { entry.status = 'rejected'; entry.reason = reason; };
      if (signal.aborted) { entry.status = 'cancelled'; continue; }
      if (!row) { reject('device-not-found'); continue; }
      if (!row.connected) { reject(row.state === 'tcpip-lost' ? 'tcpip-lost' : 'device-offline'); continue; }
      try { await policy().check(row.serial, { workspace: run.workspace, allowPackages: [app.package] }); }
      catch (err) { reject(/** @type {any} */ (err)?.code || 'device-not-in-pool'); continue; }
      // A swapped APK ends the whole run; its catch releases the reservations made so far.
      for (const preflight of preflights) await assertApkUnchanged(preflight);
      let allocation;
      try {
        if (run.source === 'mcp') leases().assertStateVerified(row.serial, `mcp:${run.chatId}`);
        allocation = leases().acquire(row.serial, owner, { ttlMs: leaseTtlMs, generation: emulator().getManagedRecord?.(row.serial)?.generation });
      }
      catch (err) { reject(/** @type {any} */ (err)?.code === 'device-busy' ? 'device-busy' : /** @type {any} */ (err)?.code === 'state-verification-required' ? 'state-verification-required' : 'lease-failed'); continue; }
      const target = { entry, serial: row.serial, owner, allocation, accepted: true, sdk: null, abis: [] };
      try {
        const props = await leases().withDeviceSlot(row.serial, () => adbRunner(getAdbPath(), ['-s', row.serial, 'shell', 'getprop'], { timeout: 10_000, maxBuffer: 1024 * 1024, signal }), { signal });
        const text = props.toString('utf8');
        const prop = (name) => new RegExp(`^\\[${name.replaceAll('.', '\\.')}\\]: \\[([^\\]]*)\\]`, 'm').exec(text)?.[1] || '';
        target.sdk = Number.parseInt(prop('ro.build.version.sdk'), 10) || null;
        target.abis = prop('ro.product.cpu.abilist').split(',').map((a) => a.trim()).filter(Boolean);
        entry.sdk = target.sdk;
        entry.abis = target.abis;
      } catch { /* Unknown device facts are rejected below. */ }
      if (!target.sdk || !target.abis.length || app.minSdk === null) {
        reject('device-facts-unavailable'); leases().release(row.serial, owner); continue;
      }
      if (app.nativeAbis.length && target.abis.length && !target.abis.some((abi) => app.nativeAbis.includes(abi))) {
        reject('abi-mismatch'); leases().release(row.serial, owner); continue;
      }
      if (app.minSdk !== null && target.sdk !== null && target.sdk < app.minSdk) {
        reject('sdk-below-min-sdk'); leases().release(row.serial, owner); continue;
      }
      if (run.profile.api && target.sdk !== null && target.sdk < Number(run.profile.api)) {
        reject('device-api-below-profile'); leases().release(row.serial, owner); continue;
      }
      if (run.profile.abi && target.abis.length && !target.abis.includes(run.profile.abi)) {
        reject('device-abi-mismatch'); leases().release(row.serial, owner); continue;
      }
      targets.push(target);
    }
    return targets;
  }

  /**
   * One device session. Never throws: the outcome lands on `target.entry`.
   * @param {any} c @param {{ entry: any, serial: string, owner: string, sdk?: number, allocation: { allocationId: string, generation?: number } }} target @param {number} index
   */
  async function runDevice(c, target, index) {
    const { entry, serial, owner, allocation } = target;
    const { run, config, suite, app, signal } = c;
    const pkg = app.package;
    const dir = history.deviceDir(run.id, entry.key);
    entry.status = 'running';
    // Per-device abort: run cancel, a lost lease or the suite deadline stop this device only.
    const device = new AbortController();
    /** @type {string|null} */
    let stopReason = null;
    const stopDevice = (reason) => { if (!device.signal.aborted) { stopReason = reason; device.abort(); } };
    const onRunAbort = () => stopDevice(CANCELLED);
    /** @type {number|null} set when the suite starts; bounds every later device call */
    let suiteDeadline = null;
    /** @type {any} */
    let suiteTimer = null;
    if (signal.aborted) stopReason = CANCELLED;
    signal.addEventListener('abort', onRunAbort, { once: true });
    if (signal.aborted) device.abort();
    const throwIfAborted = () => {
      if (device.signal.aborted) throw androidError(stopReason || CANCELLED, 409);
      if (suiteDeadline !== null && now() >= suiteDeadline) { stopDevice('suite-timeout'); throw androidError('suite-timeout', 408); }
    };
    /** Keeps the lease alive; a lease taken over or expired stops the device session. */
    const keepLease = () => {
      if (leases().renew(serial, owner, leaseTtlMs, allocation)) return true;
      stopDevice('lease-lost');
      return false;
    };
    const heartbeat = setIntervalFn(() => { keepLease(); }, Math.max(1000, Math.min(LEASE_HEARTBEAT_MS, Math.floor(leaseTtlMs / 3))));
    /** Device call; `restore` calls ignore cancellation so cleanup always runs. */
    /** Abort, deadline and lease gate of a non-restore call; returns the time the call may take. */
    const admit = (timeout) => {
      throwIfAborted();
      if (!keepLease()) throw androidError('lease-lost', 409);
      return suiteDeadline !== null ? Math.max(1, Math.min(timeout, suiteDeadline - now())) : timeout;
    };
    const adb = async (args, { timeout = 30_000, maxBuffer = 1024 * 1024, restore = false, preflight = null } = {}) => {
      if (!restore) admit(timeout);
      const emu = emulator();
      const tracked = emu?.beginActivity?.(serial);
      try {
        return await leases().withDeviceSlot(serial, () => {
          const call = (finalArgs) => {
            // Re-checked inside the slot: the call may have waited in the queue past the deadline,
            // a cancel or a lost lease, and the remaining time is computed only now.
            if (!leases().holds(serial, owner, allocation)) throw androidError('lease-lost', 409);
            if (run.source === 'mcp') leases().assertStateVerified(serial, `mcp:${run.chatId}`);
            const limit = restore ? timeout : admit(timeout);
            return adbRunner(getAdbPath(), ['-s', serial, ...finalArgs], { timeout: limit, maxBuffer, ...(restore ? {} : { signal: device.signal }) });
          };
          if (!preflight) return call(args);
          // Managed install: a swapped file is refused and only the verified copy reaches the device.
          return stageApk(preflight).then(async (staged) => {
            try { return await call([...args.slice(0, -1), staged.file]); } finally { await staged.dispose(); }
          });
        }, { signal: restore ? null : device.signal });
      } catch (err) {
        if (!restore && device.signal.aborted) throw androidError(stopReason || CANCELLED, 409);
        if (!restore && suiteDeadline !== null && now() >= suiteDeadline) { stopDevice('suite-timeout'); throw androidError('suite-timeout', 408); }
        throw err;
      } finally {
        if (tracked) emu?.endActivity?.(serial);
      }
    };
    const shell = async (args, opts = {}) => (await adb(['shell', ...args], opts)).toString('utf8');
    /** A flow wait: interruptible and never longer than the remaining suite time. */
    const sleep = async (ms) => {
      throwIfAborted();
      const wait = suiteDeadline !== null ? Math.max(0, Math.min(ms, suiteDeadline - now())) : ms;
      await baseSleep(wait, device.signal);
      throwIfAborted();
    };
    const step = (name, status, detail) => { entry.steps.push({ name, status, ...(detail ? { detail } : {}), at: nowIso(now) }); };
    /** @type {Array<{ name: string, fn: () => Promise<void> }>} */
    const restores = [];
    const getSetting = async (ns, key) => (await shell(['settings', 'get', ns, key])).trim();
    const putSetting = async (ns, key, value, re, opts = {}) => {
      if (value === 'null') return shell(['settings', 'delete', ns, key], opts);
      if (!re.test(value)) throw androidError('unsafe-setting-value', 409);
      return shell(['settings', 'put', ns, key, shellQuote(value)], opts);
    };
    let marker = null, recording = null, orientationSaved = false;
    const remoteVideo = `/sdcard/cretli-test-${run.id}.mp4`;
    try {
      // Wake and re-classify: a woken device may show its keyguard or a human app.
      await shell(['input', 'keyevent', 'KEYCODE_WAKEUP']);
      try { await policy().check(serial, { workspace: run.workspace, allowPackages: [pkg] }); }
      catch (err) { entry.status = 'rejected'; entry.reason = /** @type {any} */ (err)?.code || 'device-in-human-use'; return; }
      marker = (await shell(['date', '+%s'])).trim();
      if (!/^\d{9,12}$/.test(marker)) marker = null;
      // Accessibility: remember the exact value; restore it and never enable anything new.
      const a11yBefore = await getSetting('secure', 'enabled_accessibility_services');
      restores.push({ name: 'a11y-restore', fn: async () => {
        const current = (await shell(['settings', 'get', 'secure', 'enabled_accessibility_services'], { restore: true })).trim();
        const restored = current !== a11yBefore;
        if (restored) await putSetting('secure', 'enabled_accessibility_services', a11yBefore, A11Y_SETTING, { restore: true });
        let crashed = [];
        try { crashed = parseCrashedA11y(await shell(['dumpsys', 'accessibility'], { restore: true, maxBuffer: 4 * 1024 * 1024 })); } catch { /* best effort */ }
        const before = splitServices(a11yBefore);
        const expected = config.restoreAccessibility.filter((s) => before.includes(s));
        const notEnabledBefore = config.restoreAccessibility.filter((s) => !before.includes(s));
        const crashedOurs = crashed.filter((s) => before.includes(s) || expected.includes(s));
        step('a11y-restore', crashedOurs.length ? 'failed' : 'passed', { restored, crashed: crashedOurs, ...(notEnabledBefore.length ? { notEnabledBefore } : {}) });
      } });
      if (config.keepAwake) {
        const stayOn = await getSetting('global', 'stay_on_while_plugged_in');
        // Registered before the change: a failed or cancelled call may still have applied it.
        restores.push({ name: 'keep-awake-restore', fn: async () => { await putSetting('global', 'stay_on_while_plugged_in', stayOn, NUMBER_SETTING, { restore: true }); } });
        await shell(['svc', 'power', 'stayon', 'true']);
      }
      if (config.disableAnimations) {
        const saved = {};
        for (const key of ANIMATION_KEYS) saved[key] = await getSetting('global', key);
        restores.push({ name: 'animations-restore', fn: async () => { for (const key of ANIMATION_KEYS) await putSetting('global', key, saved[key], NUMBER_SETTING, { restore: true }); } });
        for (const key of ANIMATION_KEYS) await shell(['settings', 'put', 'global', key, '0']);
      }
      if (config.demoMode) {
        const allowed = await getSetting('global', 'sysui_demo_allowed');
        restores.push({ name: 'demo-restore', fn: async () => {
          try { await shell(['am', 'broadcast', '-a', 'com.android.systemui.demo', '-e', 'command', 'exit'], { restore: true }); } catch { /* best effort */ }
          await putSetting('global', 'sysui_demo_allowed', allowed, NUMBER_SETTING, { restore: true });
        } });
        await shell(['settings', 'put', 'global', 'sysui_demo_allowed', '1']);
        for (const extra of DEMO_COMMANDS) await shell(['am', 'broadcast', '-a', 'com.android.systemui.demo', ...extra]);
        entry.notes.push('demo-mode-best-effort');
      }
      // Install (app, then the test APK) and prepare.
      const installArgs = ['install', '-r', ...(config.permissions === 'all' ? ['-g'] : [])];
      const install = async (file, name, preflight) => {
        const out = (await adb([...installArgs, file], { timeout: 5 * 60_000, maxBuffer: 256 * 1024, preflight })).toString('utf8');
        if (!/\bSuccess\b/.test(out)) { step(name, 'failed', { output: out.slice(-2000) }); throw androidError('install-failed', 502); }
        step(name, 'passed');
      };
      if (c.appPreflight && run.source === 'mcp' && run.chatId) bindings().revoke({ workspace: run.workspace, chatId: run.chatId, serial });
      await install(c.appPath, 'install', c.appPreflight);
      if (c.testPath) await install(c.testPath, 'install-test', c.testPreflight);
      if (config.clearData) await shell(['pm', 'clear', pkg]);
      if (Array.isArray(config.permissions)) for (const permission of config.permissions) await shell(['pm', 'grant', pkg, permission]);
      try {
        const dump = await shell(['dumpsys', 'package', pkg], { maxBuffer: 4 * 1024 * 1024 });
        entry.versionName = /versionName=(\S+)/.exec(dump)?.[1] || null;
        entry.versionCode = /versionCode=(\d+)/.exec(dump)?.[1] || null;
      } catch { /* informational */ }
      await applyProfileSettings(run.profile, pkg, shell, fn => restores.push({ name: 'profile-restore', fn }));
      if (config.record) recording = await startRecording();
      // Suite.
      const launch = async () => {
        if (!app.launchActivity) throw androidError('launch-activity-missing', 409);
        const activity = app.launchActivity.startsWith('.') ? pkg + app.launchActivity : app.launchActivity;
        const out = await shell(['am', 'start', '-W', '-f', '0x10008000', '-n', shellQuote(`${pkg}/${activity}`)], { timeout: 60_000 });
        if (/^Error/m.test(out)) throw androidError('launch-failed', 502);
      };
      const screenshot = async (name) => {
        const bytes = await adb(['exec-out', 'screencap', '-p'], { timeout: 15_000, maxBuffer: 12 * 1024 * 1024 });
        if (!Buffer.isBuffer(bytes) || bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG)) throw androidError('invalid-screenshot', 502);
        // Capture observed settings at each step, including orientation changes.
        // Missing observations intentionally make this screenshot non-comparable.
        let metadata = null;
        try {
          const configuration = (await shell(['cmd', 'activity', 'get-config'])).split('\n').find(line => line.startsWith('config:'))?.trim();
          const fontScale = effectiveFontScale((await shell(['settings', 'get', 'system', 'font_scale'])).trim());
          const model = (await shell(['getprop', 'ro.product.model'])).trim();
          const localeOutput = target.sdk < 33 ? '' : (await shell(['cmd', 'locale', 'get-app-locales', pkg, '--user', 'current'])).trim();
          const appLocales = target.sdk < 33 ? 'unsupported-api' : /\[[A-Za-z0-9,_-]*\]/.exec(localeOutput)?.[0];
          if (configuration && fontScale && fontScale !== 'null' && model && appLocales) metadata = { configuration, fontScale, model, appLocales, api: target.sdk, package: pkg };
        } catch (error) {
          throwIfAborted();
          if (['lease-lost', 'state-verification-required'].includes(error?.code)) throw error;
          // Unavailable metadata leaves the screenshot for manual review only.
        }
        const rel = `screenshots/${name}.png`;
        (entry.screenshotMetadata ||= {})[rel] = metadata;
        fs.writeFileSync(path.join(dir, rel), bytes);
        (entry.artifacts.screenshots ||= []).push(rel);
        return rel;
      };
      const setOrientation = async (rotation) => {
        if (!orientationSaved) {
          orientationSaved = true;
          const accel = await getSetting('system', 'accelerometer_rotation');
          const user = await getSetting('system', 'user_rotation');
          restores.push({ name: 'orientation-restore', fn: async () => {
            await putSetting('system', 'user_rotation', user, NUMBER_SETTING, { restore: true });
            await putSetting('system', 'accelerometer_rotation', accel, NUMBER_SETTING, { restore: true });
          } });
        }
        await shell(['settings', 'put', 'system', 'accelerometer_rotation', '0']);
        await shell(['settings', 'put', 'system', 'user_rotation', String(rotation)]);
      };
      let outcome;
      suiteDeadline = now() + suite.timeoutMs;
      // Hard deadline: aborts an in-flight device call or wait, not only the next one.
      suiteTimer = setTimeoutFn(() => stopDevice('suite-timeout'), suite.timeoutMs);
      /** @type {any} */ (suiteTimer)?.unref?.();
      if (suite.type === 'instrumentation') {
        const runnerComponent = suite.runner || `${c.test.package}/androidx.test.runner.AndroidJUnitRunner`;
        const extras = [];
        if (c.run.shard && c.shardCount > 1) extras.push('-e', 'numShards', String(c.shardCount), '-e', 'shardIndex', String(index));
        for (const [k, v] of Object.entries(suite.args)) extras.push('-e', k, shellQuote(v));
        const out = (await adb(['shell', 'am', 'instrument', '-w', '-r', ...extras, shellQuote(runnerComponent)], { timeout: suite.timeoutMs, maxBuffer: 16 * 1024 * 1024 })).toString('utf8');
        fs.writeFileSync(path.join(dir, 'instrumentation.txt'), out);
        entry.artifacts.instrumentation = 'instrumentation.txt';
        const parsed = parseInstrumentationOutput(out);
        entry.tests = { summary: parsed.summary, testcases: parsed.testcases.slice(0, 2000), result: parsed.result };
        outcome = parsed.status === 'no-tests' ? (c.run.shard ? 'passed' : 'failed') : parsed.status;
        step('instrumentation', outcome === 'passed' ? 'passed' : 'failed', parsed.summary);
      } else if (suite.type === 'flow') {
        const flow = await runFlow(suite.steps, {
          shell: (args, opts) => shell(args, opts),
          execOut: (args, opts) => adb(['exec-out', ...args], opts),
          launch, screenshot, setOrientation, sleep, now, throwIfAborted,
          action: (input, fn) => getAndroidActionEvents().track(serial, { ...input, actor: 'test', workspace: run.workspace, ...(run.chatId ? { chatId: run.chatId } : {}) }, fn),
        });
        entry.flow = flow.steps;
        outcome = flow.status;
        step('flow', flow.status);
      } else {
        await launch();
        step('launch', 'passed');
        const deadline = now() + suite.waitForMs;
        let focused = false;
        while (!focused) {
          focused = (await readFocusLine(shell)).includes(`${pkg}/`);
          if (focused || now() >= deadline) break;
          await sleep(500);
        }
        step('wait-for-activity', focused ? 'passed' : 'failed');
        let screenshotOk = true;
        try { await screenshot('smoke'); step('screenshot', 'passed'); }
        catch (err) {
          if (device.signal.aborted) throw err;
          screenshotOk = false;
          step('screenshot', 'failed', { error: /** @type {any} */ (err)?.code || 'screenshot-failed' });
        }
        let monkeyOk = true;
        if (suite.monkeyEvents > 0) {
          const out = await shell(['monkey', '-p', pkg, '-s', String(suite.seed), '--throttle', String(suite.throttleMs), '-v', String(suite.monkeyEvents)], { timeout: suite.timeoutMs, maxBuffer: 4 * 1024 * 1024 });
          monkeyOk = !/Monkey aborted|\/\/ CRASH:|\/\/ NOT RESPONDING:/.test(out);
          step('monkey', monkeyOk ? 'passed' : 'failed');
        }
        // Every smoke step is required: a missing screenshot is not a pass.
        outcome = focused && screenshotOk && monkeyOk ? 'passed' : 'failed';
      }
      // A step may have swallowed the stop (timeout, lost lease): it decides the result, not the step.
      throwIfAborted();
      entry.status = outcome;
      if (outcome !== 'passed') await recheckHuman();
    } catch (err) {
      if (signal.aborted) entry.status = 'cancelled';
      else if (stopReason === 'lease-lost') { entry.status = 'error'; entry.reason = stopReason; }
      else if (stopReason === 'suite-timeout') {
        entry.status = 'failed'; entry.reason = stopReason;
        // A device that locked mid-suite usually ends in a timeout: classify the human first.
        await recheckHuman();
      }
      else {
        entry.status = 'error'; entry.reason = /** @type {any} */ (err)?.code || 'device-error';
        await recheckHuman();
      }
    } finally {
      clearIntervalFn(heartbeat);
      if (suiteTimer) clearTimeoutFn(suiteTimer);
      signal.removeEventListener('abort', onRunAbort);
      if (recording) await stopRecording(recording);
      if (marker) await collectLogcat();
      for (const { name, fn } of restores.reverse()) {
        try { await fn(); }
        catch (err) {
          const code = /** @type {any} */ (err)?.code || 'restore-failed';
          if (name === 'a11y-restore') step('a11y-restore', 'failed', { error: code });
          else entry.notes.push(`${name}-failed:${code}`);
        }
      }
      leases().release(serial, owner, allocation);
      try { fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(entry, null, 2)); entry.artifacts.result = 'result.json'; } catch { /* the run record still holds the result */ }
      save(run);
    }

    /**
     * A failure during the suite may mean the human took the device back (keyguard shown, or
     * another app in front). Then the device is `interrupted` with that reason, not a test failure.
     * A system window (`unknown`) keeps the test result: it is often the app's own dialog.
     */
    async function recheckHuman() {
      // A user cancel or a lost lease keeps its own result; a suite timeout is re-classified.
      if (signal.aborted || stopReason === CANCELLED || stopReason === 'lease-lost') return;
      try {
        // Independent of the (possibly aborted) device signal; bounded so cleanup is not held up.
        let timer;
        await Promise.race([
          policy().check(serial, { workspace: run.workspace, allowPackages: [pkg] }),
          new Promise((resolve) => { timer = setTimeoutFn(resolve, RECHECK_TIMEOUT_MS); /** @type {any} */ (timer)?.unref?.(); }),
        ]).finally(() => clearTimeoutFn(timer));
      }
      catch (err) {
        const code = /** @type {any} */ (err)?.code;
        const busy = code === 'device-in-human-use' && /** @type {any} */ (err)?.use?.state === 'busy';
        if (code === 'device-locked' || busy) {
          entry.notes.push(`suite-result:${entry.status}`);
          entry.status = 'interrupted';
          entry.reason = code;
        }
      }
    }

    async function startRecording() {
      let available = '';
      try { available = (await shell(['command', '-v', 'screenrecord'])).trim(); } catch { /* treated as missing */ }
      if (!available) { step('video', 'skipped', { reason: 'screenrecord-missing' }); return null; }
      const proc = spawnProcess(getAdbPath(), ['-s', serial, 'shell', 'screenrecord', '--time-limit', String(Math.min(config.recordSeconds, 180)), remoteVideo]);
      return proc;
    }

    async function stopRecording(proc) {
      try {
        // SIGINT lets screenrecord finalize the MP4 container before the pull.
        try { await shell(['pkill', '-INT', 'screenrecord'], { restore: true }); } catch { /* may already be done */ }
        let timer;
        const waited = await Promise.race([proc.exited.then(() => true), new Promise((resolve) => { timer = setTimeout(() => resolve(false), 10_000); })]);
        clearTimeout(timer);
        if (!waited) proc.kill();
        await adb(['pull', remoteVideo, path.join(dir, 'video.mp4')], { restore: true, timeout: 120_000, maxBuffer: 256 * 1024 });
        entry.artifacts.video = 'video.mp4';
        step('video', 'passed');
      } catch (err) {
        step('video', 'failed', { error: /** @type {any} */ (err)?.code || 'video-failed' });
      } finally {
        try { await shell(['rm', '-f', remoteVideo], { restore: true }); } catch { /* best effort */ }
      }
    }

    async function collectLogcat() {
      try {
        let bytes;
        try { bytes = await adb(['logcat', '-d', '-b', 'main', '-b', 'system', '-b', 'crash', '-T', `${marker}.000`], { restore: true, timeout: 30_000, maxBuffer: 8 * LOGCAT_LIMIT }); }
        catch (err) {
          if (/** @type {any} */ (err)?.code !== 'adb-output-too-large') throw err;
          bytes = await adb(['logcat', '-d', '-b', 'main', '-b', 'system', '-b', 'crash', '-t', '20000'], { restore: true, timeout: 30_000, maxBuffer: 8 * LOGCAT_LIMIT });
          entry.notes.push('logcat-truncated');
        }
        let text = bytes.toString('utf8');
        if (Buffer.byteLength(text) > LOGCAT_LIMIT) { text = bytes.subarray(bytes.length - LOGCAT_LIMIT).toString('utf8'); entry.notes.push('logcat-truncated'); }
        fs.writeFileSync(path.join(dir, 'logcat.txt'), text);
        const analysis = analyzeLogcat(text, pkg);
        fs.writeFileSync(path.join(dir, 'logcat-package.txt'), analysis.packageText);
        entry.artifacts.logcat = 'logcat.txt';
        entry.artifacts.logcatPackage = 'logcat-package.txt';
        entry.crashes = analysis.crashes;
        entry.anrs = analysis.anrs;
        entry.logcatTail = analysis.packageText.split('\n').slice(-40).join('\n').slice(-4000);
        if ((analysis.crashes.length || analysis.anrs.length) && ['passed', 'failed', 'skipped-manual'].includes(entry.status)) entry.status = 'crash';
      } catch (err) {
        entry.notes.push(`logcat-failed:${/** @type {any} */ (err)?.code || 'adb-failed'}`);
      }
    }
  }

  return {
    start,
    prepare: input => withStage('prepare', () => prepare(input)),
    deploy: input => withStage('deploy', () => deploy(input)),
    diagnose,
    /** Cancels a run of `workspace`: aborts processes; restores and lease releases run in `finally`. */
    stop(runId, workspace) {
      const slot = active.get(String(runId || ''));
      if (!slot || slot.run.workspace !== workspace) {
        const stored = history.get(String(runId || ''), workspace);
        if (!stored) throw androidError('test-run-not-found', 404);
        return { ok: true, run: stored, alreadyFinished: true };
      }
      slot.controller.abort();
      if (slot.run.status === 'awaiting-consent') finish(slot.run, 'cancelled', CANCELLED);
      return { ok: true, run: structuredClone(slot.run), done: slot.done };
    },
    /** Completion promise of an executing run (null when idle or finished). */
    whenDone(runId) { return active.get(String(runId || ''))?.done || null; },
    /** Live record first (fresher than the store). */
    get(runId, workspace) {
      const slot = active.get(String(runId || ''));
      if (slot && slot.run.workspace === workspace) return structuredClone(slot.run);
      return history.get(String(runId || ''), workspace);
    },
    list(workspace) {
      return history.list({ workspace }).reverse();
    },
    /** Retain comparison reports without changing the execution result. */
    recordComparison(runId, workspace, report) {
      const stored = history.get(runId, workspace);
      if (!stored) throw androidError('test-run-not-found', 404);
      stored.comparisons = [...(stored.comparisons || []), report].slice(-10);
      history.put(stored);
    },
    retainArtifacts() { history.prune(); },
    /** Absolute artifact path for the REST download / the agent. */
    artifactPath(runId, deviceKey, name, workspace) { return history.artifact(runId, deviceKey, name, workspace); },
    artifactsDir(runId, deviceKey) { return path.join(history.root, runId, deviceKey); },
    isActive: (status) => ACTIVE_RUN_STATUSES.includes(status),
    history,
  };
}

let shared = null;
/** Process-wide runner. */
export function getAndroidTestRunner() {
  if (!shared) shared = createAndroidTestRunner();
  return shared;
}
/** Test hook. */
export function setAndroidTestRunner(runner) { shared = runner; }

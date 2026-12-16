/**
 * `.cretli/android-test.json` of an Android project: loading, validation and
 * APK metadata.
 *
 * The file is read once (O_NOFOLLOW, inside the workspace realpath) and its
 * SHA-256 is the consent key together with the workspace: any byte change
 * needs a new consent. The build argv comes from those same bytes, so no path
 * is reopened after consent.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import { constants } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { androidError } from './adb.js';
import { validateFlowSteps } from './test-flow.js';
import { MAX_APK_BYTES, resolveAapt2 } from '../apk/service.js';

export const TEST_CONFIG_PATH = '.cretli/android-test.json';
export const MAX_CONFIG_BYTES = 256 * 1024;
export const DEFAULT_BUILD_TIMEOUT_MS = 15 * 60 * 1000;
export const MAX_BUILD_TIMEOUT_MS = 60 * 60 * 1000;
export const DEFAULT_SUITE_TIMEOUT_MS = 30 * 60 * 1000;
export const MAX_RECORD_SECONDS = 180;
export const PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/;
/** `pkg/cls` component (inner classes use `$`; always quoted for the device shell). */
export const COMPONENT_RE = /^[A-Za-z][A-Za-z0-9_.]*\/[A-Za-z0-9_.$]+$/;
const PERMISSION_RE = /^[A-Za-z][A-Za-z0-9_.]{2,199}$/;
const SUITE_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const ARG_KEY_RE = /^[A-Za-z][A-Za-z0-9_.]{0,63}$/;
const ARG_VALUE_RE = /^[A-Za-z0-9_.,:#=/@+-]{0,500}$/;
const TOP_KEYS = ['build', 'apks', 'permissions', 'clearData', 'disableAnimations', 'demoMode', 'record', 'recordSeconds', 'keepAwake', 'postInstall', 'suites', 'profiles'];

const invalid = (detail) => Object.assign(androidError('invalid-test-config', 400), { detail });
const bool = (value, name, fallback) => {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw invalid(`${name} must be boolean`);
  return value;
};
const plain = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const onlyKeys = (value, keys, name) => {
  const extra = Object.keys(value).filter((k) => !keys.includes(k));
  if (extra.length) throw invalid(`${name}: unsupported fields ${extra.join(', ')}`);
};
const intIn = (value, min, max, name, fallback) => {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) throw invalid(`${name} must be an integer ${min}-${max}`);
  return value;
};

/** @param {unknown} argv @param {number} index */
function buildCommand(argv, index) {
  if (!Array.isArray(argv) || !argv.length || argv.length > 64 || !argv.every((a) => typeof a === 'string' && a.length > 0 && a.length <= 4096 && !a.includes('\0'))) {
    throw invalid(`build command ${index} must be a non-empty argv list of strings`);
  }
  return argv.map(String);
}

/** @param {unknown} name @param {unknown} suite */
function validateSuite(name, suite) {
  if (!SUITE_NAME_RE.test(String(name))) throw invalid(`suite name ${String(name).slice(0, 64)} is invalid`);
  if (!plain(suite)) throw invalid(`suite ${name} must be an object`);
  const s = /** @type {Record<string, any>} */ (suite);
  const timeoutMs = intIn(s.timeoutMs, 1000, 4 * 60 * 60 * 1000, `suite ${name} timeoutMs`, DEFAULT_SUITE_TIMEOUT_MS);
  if (s.type === 'instrumentation') {
    onlyKeys(s, ['type', 'runner', 'shard', 'args', 'timeoutMs'], `suite ${name}`);
    if (s.runner !== undefined && !COMPONENT_RE.test(String(s.runner))) throw invalid(`suite ${name} runner must be pkg/class`);
    const args = s.args === undefined ? {} : s.args;
    if (!plain(args) || Object.keys(args).length > 32) throw invalid(`suite ${name} args must be an object`);
    for (const [k, v] of Object.entries(args)) {
      if (!ARG_KEY_RE.test(k) || ['numShards', 'shardIndex'].includes(k) || typeof v !== 'string' || !ARG_VALUE_RE.test(v)) throw invalid(`suite ${name} arg ${k} is invalid`);
    }
    return { type: 'instrumentation', runner: s.runner || null, shard: bool(s.shard, `suite ${name} shard`, false), args, timeoutMs };
  }
  if (s.type === 'flow') {
    onlyKeys(s, ['type', 'steps', 'timeoutMs'], `suite ${name}`);
    return { type: 'flow', steps: validateFlowSteps(s.steps), timeoutMs };
  }
  if (s.type === 'smoke') {
    onlyKeys(s, ['type', 'monkeyEvents', 'seed', 'throttleMs', 'waitForMs', 'timeoutMs'], `suite ${name}`);
    return {
      type: 'smoke',
      monkeyEvents: intIn(s.monkeyEvents, 0, 5000, `suite ${name} monkeyEvents`, 200),
      seed: intIn(s.seed, 0, 2 ** 31 - 1, `suite ${name} seed`, 1),
      throttleMs: intIn(s.throttleMs, 0, 1000, `suite ${name} throttleMs`, 50),
      waitForMs: intIn(s.waitForMs, 1000, 120_000, `suite ${name} waitForMs`, 15_000),
      timeoutMs,
    };
  }
  throw invalid(`suite ${name} type must be instrumentation, flow or smoke`);
}

/**
 * Pure validation of the parsed JSON. Everything optional is opt-in except
 * `keepAwake` (default on, opt-out with `false`).
 * @param {unknown} raw
 */
export function validateTestConfig(raw) {
  if (!plain(raw)) throw invalid('config must be a JSON object');
  const c = /** @type {Record<string, any>} */ (raw);
  onlyKeys(c, TOP_KEYS, 'config');
  const buildRaw = Array.isArray(c.build) ? { commands: c.build } : c.build;
  if (!plain(buildRaw)) throw invalid('build must be a list of argv commands or { commands, timeoutMs }');
  onlyKeys(buildRaw, ['commands', 'timeoutMs'], 'build');
  if (!Array.isArray(buildRaw.commands) || !buildRaw.commands.length || buildRaw.commands.length > 16) throw invalid('build.commands must list 1-16 commands');
  const build = { commands: buildRaw.commands.map(buildCommand), timeoutMs: intIn(buildRaw.timeoutMs, 1000, MAX_BUILD_TIMEOUT_MS, 'build.timeoutMs', DEFAULT_BUILD_TIMEOUT_MS) };
  if (!plain(c.apks)) throw invalid('apks must be an object with app');
  onlyKeys(c.apks, ['app', 'test', 'package'], 'apks');
  const apkPath = (v, name) => {
    if (typeof v !== 'string' || !v || v.length > 1024 || path.isAbsolute(v) || v.includes('\0')) throw invalid(`apks.${name} must be a workspace-relative path`);
    return v;
  };
  const apks = { app: apkPath(c.apks.app, 'app'), test: c.apks.test === undefined ? null : apkPath(c.apks.test, 'test'), package: null };
  if (c.apks.package !== undefined) {
    if (!PACKAGE_RE.test(String(c.apks.package))) throw invalid('apks.package is not a package name');
    apks.package = c.apks.package;
  }
  /** @type {string[] | 'all'} */
  let permissions = [];
  if (c.permissions === 'all') permissions = 'all';
  else if (c.permissions !== undefined) {
    if (!Array.isArray(c.permissions) || c.permissions.length > 64 || !c.permissions.every((p) => typeof p === 'string' && PERMISSION_RE.test(p))) throw invalid('permissions must be "all" or a list of permission names');
    permissions = [...c.permissions];
  }
  let restoreAccessibility = [];
  if (c.postInstall !== undefined) {
    if (!plain(c.postInstall)) throw invalid('postInstall must be an object');
    onlyKeys(c.postInstall, ['restoreAccessibility'], 'postInstall');
    const list = c.postInstall.restoreAccessibility ?? [];
    if (!Array.isArray(list) || list.length > 16 || !list.every((s) => typeof s === 'string' && COMPONENT_RE.test(s))) throw invalid('postInstall.restoreAccessibility must list pkg/class services');
    restoreAccessibility = [...list];
  }
  if (!plain(c.suites) || !Object.keys(c.suites).length || Object.keys(c.suites).length > 32) throw invalid('suites must define 1-32 named suites');
  const suites = Object.fromEntries(Object.entries(c.suites).map(([name, suite]) => [name, validateSuite(name, suite)]));
  const profiles = Object.create(null);
  if (c.profiles !== undefined) {
    if (!plain(c.profiles) || !Object.keys(c.profiles).length || Object.keys(c.profiles).length > 32) throw invalid('profiles must define 1-32 named module profiles');
    for (const [name, rawProfile] of Object.entries(c.profiles)) {
      if (!SUITE_NAME_RE.test(name) || !plain(rawProfile)) throw invalid(`profile ${name} is invalid`);
      onlyKeys(rawProfile, ['variant', 'task', 'apk', 'package', 'activity', 'api', 'abi', 'language', 'theme', 'fontScale', 'orientation'], `profile ${name}`);
      const profile = {};
      for (const key of ['variant', 'task', 'apk', 'package', 'activity', 'api', 'abi', 'language', 'theme', 'fontScale', 'orientation']) {
        const value = rawProfile[key];
        if (value === undefined) continue;
        if (typeof value !== 'string' || value.length > 1024 || !value || value.includes('\0')) throw invalid(`profile ${name}.${key} must be a non-empty string`);
        profile[key] = value;
      }
      if (profile.variant && !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(profile.variant)) throw invalid(`profile ${name}.variant is invalid`);
      if (profile.task && (!profile.task.startsWith(':') || !/^:[A-Za-z0-9_:-]+$/.test(profile.task))) throw invalid(`profile ${name}.task is invalid`);
      if (profile.apk && (path.isAbsolute(profile.apk) || profile.apk.split(/[\\/]/).includes('..') || path.extname(profile.apk).toLowerCase() !== '.apk')) throw invalid(`profile ${name}.apk must be a workspace APK path`);
      if (profile.package && !PACKAGE_RE.test(profile.package)) throw invalid(`profile ${name}.package is invalid`);
      if (profile.activity && !/^\.?[A-Za-z][A-Za-z0-9_.$]*$/.test(profile.activity)) throw invalid(`profile ${name}.activity is invalid`);
      if (profile.api && !/^[1-9]\d{0,2}$/.test(profile.api)) throw invalid(`profile ${name}.api is invalid`);
      if (profile.abi && !/^[A-Za-z0-9_-]{1,32}$/.test(profile.abi)) throw invalid(`profile ${name}.abi is invalid`);
      if (profile.language && !/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(profile.language)) throw invalid(`profile ${name}.language is invalid`);
      if (profile.theme && !['light', 'dark', 'system'].includes(profile.theme)) throw invalid(`profile ${name}.theme is invalid`);
      if (profile.fontScale && (!/^(?:[0-9]+(?:\.[0-9]+)?)$/.test(profile.fontScale) || Number(profile.fontScale) < 0.5 || Number(profile.fontScale) > 2)) throw invalid(`profile ${name}.fontScale must be 0.5-2`);
      if (profile.orientation && !['portrait', 'landscape'].includes(profile.orientation)) throw invalid(`profile ${name}.orientation is invalid`);
      profiles[name] = profile;
    }
  }
  return {
    build, apks, permissions, restoreAccessibility, suites, profiles,
    clearData: bool(c.clearData, 'clearData', false),
    disableAnimations: bool(c.disableAnimations, 'disableAnimations', false),
    demoMode: bool(c.demoMode, 'demoMode', false),
    record: bool(c.record, 'record', false),
    recordSeconds: intIn(c.recordSeconds, 1, MAX_RECORD_SECONDS, 'recordSeconds', MAX_RECORD_SECONDS),
    keepAwake: bool(c.keepAwake, 'keepAwake', true),
  };
}

const inside = (root, candidate) => {
  const rel = path.relative(root, candidate);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

/**
 * Reads and validates the config of `workspace`.
 * @param {string} workspace
 * @returns {Promise<{ workspace: string, path: string, relativePath: string, hash: string, config: ReturnType<typeof validateTestConfig> }>}
 */
export async function loadTestConfig(workspace) {
  if (typeof workspace !== 'string' || !workspace) throw androidError('workspace-required', 400);
  let root;
  try { root = await fs.promises.realpath(workspace); } catch { throw androidError('workspace-not-found', 404); }
  const candidate = path.join(root, TEST_CONFIG_PATH);
  let real;
  try { real = await fs.promises.realpath(candidate); } catch { throw androidError('test-config-missing', 404); }
  if (!inside(root, real) || real !== candidate) throw androidError('test-config-outside-workspace', 403);
  let handle;
  try { handle = await fs.promises.open(real, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0)); }
  catch { throw androidError('test-config-missing', 404); }
  let bytes;
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw androidError('invalid-test-config', 400);
    if (stat.size > MAX_CONFIG_BYTES) throw androidError('test-config-too-large', 413);
    bytes = await handle.readFile();
  } finally { await handle.close(); }
  if (bytes.length > MAX_CONFIG_BYTES) throw androidError('test-config-too-large', 413);
  let parsed;
  try { parsed = JSON.parse(bytes.toString('utf8')); } catch { throw invalid('config is not valid JSON'); }
  return { workspace: root, path: real, relativePath: TEST_CONFIG_PATH, hash: crypto.createHash('sha256').update(bytes).digest('hex'), config: validateTestConfig(parsed) };
}

/**
 * Resolves an APK path inside the workspace. Symlinks are followed only when
 * the target stays inside the workspace (realpath check).
 * @param {string} workspace realpath of the workspace
 * @param {string} relative
 */
export async function resolveWorkspaceApk(workspace, relative) {
  if (typeof relative !== 'string' || relative.split(/[\\/]/).includes('..')) throw androidError('apk-outside-workspace', 403);
  const resolved = path.resolve(workspace, relative);
  if (!inside(workspace, resolved)) throw androidError('apk-outside-workspace', 403);
  if (path.extname(resolved).toLowerCase() !== '.apk') throw androidError('apk-extension-invalid', 400);
  let real;
  try { real = await fs.promises.realpath(resolved); } catch { throw androidError('apk-not-found', 404); }
  if (!inside(workspace, real)) throw androidError('apk-outside-workspace', 403);
  if (path.extname(real).toLowerCase() !== '.apk') throw androidError('apk-extension-invalid', 400);
  const stat = await fs.promises.stat(real);
  if (!stat.isFile()) throw androidError('apk-not-found', 404);
  if (stat.size > MAX_APK_BYTES) throw androidError('apk-too-large', 413);
  return real;
}

/**
 * `aapt2 dump badging` → package, version, minSdk, launch activity, native ABIs.
 * @param {string} text
 */
export function parseBadging(text) {
  const out = String(text || '');
  const pkg = /^package: name='([^']+)'(?: versionCode='([^']*)')?(?: versionName='([^']*)')?/m.exec(out);
  const sdk = /^(?:minSdkVersion|sdkVersion):'(\d+)'/m.exec(out);
  const activity = /^launchable-activity: name='([^']+)'/m.exec(out);
  const abis = new Set();
  for (const line of out.split(/\r?\n/)) {
    if (!/^(?:alt-)?native-code:/.test(line)) continue;
    for (const m of line.matchAll(/'([^']+)'/g)) abis.add(m[1]);
  }
  return {
    package: pkg ? pkg[1] : null,
    versionCode: pkg?.[2] ?? null,
    versionName: pkg?.[3] ?? null,
    minSdk: sdk ? Number(sdk[1]) : null,
    launchActivity: activity ? activity[1] : null,
    nativeAbis: [...abis],
  };
}

/** @param {string} file @param {string[]} args */
function runAapt2(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 30_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, shell: false }, (err, stdout) => {
      if (!err) return resolve(String(stdout));
      const code = /** @type {any} */ (err).code;
      reject(androidError(code === 'ENOENT' ? 'apk-tools-missing' : /** @type {any} */ (err).killed ? 'apk-tool-timeout' : 'apk-invalid', code === 'ENOENT' ? 503 : 422));
    });
  });
}

/**
 * APK metadata through the shared aapt2 resolution (lib/apk/service.js).
 * @param {string} apkPath
 * @param {{ resolve?: () => string, run?: (file: string, args: string[]) => Promise<string> }} [options]
 */
export async function readApkInfo(apkPath, { resolve = resolveAapt2, run = runAapt2 } = {}) {
  const aapt2 = resolve();
  const info = parseBadging(await run(aapt2, ['dump', 'badging', apkPath]));
  if (!info.package || !PACKAGE_RE.test(info.package)) throw androidError('apk-metadata-invalid', 422);
  if (info.launchActivity && !/^[A-Za-z0-9_.$]+$/.test(info.launchActivity)) info.launchActivity = null;
  return info;
}

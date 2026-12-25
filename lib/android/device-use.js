/**
 * Human-use classification of a physical Android device.
 *
 * Result: `free | busy | locked | unknown`. Only `free` permits agent/runner
 * use outside a human-release window; inside the window `busy` is tolerated
 * (the human handed the device over), `unknown` and `locked` always block.
 * Any doubt (empty or unparsable output, error, timeout, system window) maps
 * to `unknown`, so a misread never lets an agent touch a phone in use.
 *
 * Every probe is a fixed argv (no request data besides the validated serial)
 * run through the shared `runAdb` (execFile, no shell).
 */

import { runAdb, resolveAndroidAdbPath, SERIAL } from './adb.js';

export const DEVICE_USE = Object.freeze(['free', 'busy', 'locked', 'unknown']);
const PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/;
const PROBE_TIMEOUT_MS = 5000;

/** System packages whose foreground window means a dialog, shade or prompt. */
const SYSTEM_UI_PACKAGES = new Set([
  'android',
  'com.android.systemui',
  'com.android.permissioncontroller',
  'com.google.android.permissioncontroller',
  'com.android.packageinstaller',
  'com.google.android.packageinstaller',
]);

/** `dumpsys power` → `Awake | Asleep | Dozing | Dreaming` or null. */
export function parseWakefulness(output) {
  // Samsung One UI on Android 11 reports the getter instead of the field.
  const text = String(output || '');
  const match = /\bmWakefulness=(\w+)/.exec(text)
    ?? /^[ \t]*getWakefulnessLocked\(\)=(Awake|Asleep|Dozing|Dreaming)[ \t]*$/m.exec(text);
  return match ? match[1] : null;
}

/**
 * Keyguard state from `dumpsys window policy`. Android prints it either as
 * `KeyguardServiceDelegate` fields (`showing=`, `secure=`, `deviceHasKeyguard=`)
 * or as named flags (`mShowingLockscreen`, `isKeyguardSecure`) depending on the
 * version. Android 16/17 omits `secure=` from `KeyguardServiceDelegate`.
 * @returns {{ showing: boolean|null, secure: boolean|null, hasKeyguard: boolean|null }}
 */
export function parseKeyguard(output) {
  const text = String(output || '');
  const flag = (re) => { const m = re.exec(text); return m ? m[1] === 'true' : null; };
  return {
    showing: flag(/\b(?:mShowingLockscreen|mKeyguardShowing|isKeyguardShowing|showing)=(true|false)\b/),
    secure: flag(/\b(?:isKeyguardSecure|mIsSecure|secure)=(true|false)\b/),
    hasKeyguard: flag(/\bdeviceHasKeyguard=(true|false)\b/),
  };
}

/**
 * Current-user lock state from `dumpsys trust` (`deviceLocked=0|1`). Used as a
 * fallback on Android versions where `dumpsys window policy` omits `secure=`.
 * @returns {boolean|null}
 */
export function parseTrustDeviceLocked(output) {
  const text = String(output || '');
  const current = /\(current\):[^\r\n]*\bdeviceLocked=(0|1|true|false)\b/.exec(text)
    || /\bdeviceLocked=(0|1|true|false)\b/.exec(text);
  if (!current) return null;
  return current[1] === '1' || current[1] === 'true';
}

/**
 * Foreground window from `dumpsys window windows` (`mCurrentFocus`).
 * @returns {{ kind: 'app', package: string } | { kind: 'system', name: string } | { kind: 'none' }}
 */
export function parseFocus(output) {
  const match = /\bmCurrentFocus=(.*)$/m.exec(String(output || ''));
  const value = match ? match[1].trim() : '';
  if (!value || value === 'null') return { kind: 'none' };
  // `Window{hash u0 com.pkg/com.pkg.Activity}` or `Window{hash u0 NotificationShade}`.
  const inner = /Window\{\S+\s+u\d+\s+([^}\s]+)/.exec(value);
  if (!inner) return { kind: 'none' };
  const token = inner[1];
  // An app overlay (e.g. an accessibility or TYPE_APPLICATION_OVERLAY window) is titled with
  // its bare package name (`Window{hash u0 com.pkg}`); it belongs to that app, not to the system.
  const pkg = token.includes('/') ? token.split('/')[0] : PACKAGE_RE.test(token) ? token : '';
  if (pkg && PACKAGE_RE.test(pkg) && !SYSTEM_UI_PACKAGES.has(pkg)) return { kind: 'app', package: pkg };
  return { kind: 'system', name: token.slice(0, 120) };
}

/** Default HOME activity from `cmd package resolve-activity --brief`. */
export function parseHomePackage(output) {
  const lines = String(output || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const last = lines.at(-1) || '';
  const pkg = last.includes('/') ? last.split('/')[0] : '';
  return PACKAGE_RE.test(pkg) ? pkg : null;
}

/**
 * Pure decision over already captured probe outputs (null = probe failed).
 * @param {{ power: string|null, policy: string|null, trust?: string|null, windows: string|null, home: string|null }} probes
 * @param {{ allowPackages?: Iterable<string> }} [options]
 * @returns {{ state: 'free'|'busy'|'locked'|'unknown', reason: string, foreground?: string }}
 */
export function decideDeviceUse(probes, { allowPackages = [] } = {}) {
  const wake = parseWakefulness(probes.power);
  if (!wake) return { state: 'unknown', reason: 'power-unreadable' };
  const keyguard = parseKeyguard(probes.policy);
  const asleep = wake === 'Asleep' || wake === 'Dozing';
  if (keyguard.secure !== null) {
    // A secure lock blocks while shown and also when asleep: waking shows it again.
    if (keyguard.secure && (asleep || keyguard.showing !== false)) return { state: 'locked', reason: 'keyguard-secure' };
    if (asleep) return { state: 'free', reason: 'asleep' };
  } else {
    // Newer Android versions (e.g. Android 16/17) omit `secure=` from `dumpsys window policy`.
    if (keyguard.showing === null && keyguard.hasKeyguard === null) return { state: 'unknown', reason: 'keyguard-unreadable' };
    if (asleep || keyguard.showing !== false) {
      const trustLocked = parseTrustDeviceLocked(probes.trust);
      if (trustLocked === true) return { state: 'locked', reason: 'keyguard-secure' };
      if (keyguard.showing === true) return { state: 'locked', reason: 'keyguard-showing' };
      if (trustLocked === false && asleep) return { state: 'free', reason: 'asleep' };
      if (asleep && keyguard.hasKeyguard === false) return { state: 'free', reason: 'asleep' };
      if (asleep && keyguard.hasKeyguard === true) return { state: 'locked', reason: 'keyguard-secure' };
      return { state: 'unknown', reason: 'keyguard-unreadable' };
    }
  }
  if (wake !== 'Awake') return { state: 'unknown', reason: `wakefulness-${wake.toLowerCase()}` };
  const focus = parseFocus(probes.windows);
  if (focus.kind === 'none') return { state: 'unknown', reason: 'focus-empty' };
  if (focus.kind === 'system') return { state: 'unknown', reason: 'system-window', foreground: focus.name };
  const home = parseHomePackage(probes.home);
  if (home && focus.package === home) return { state: 'free', reason: 'launcher', foreground: focus.package };
  if (new Set(allowPackages).has(focus.package)) return { state: 'free', reason: 'allowed-package', foreground: focus.package };
  return { state: 'busy', reason: 'foreground-app', foreground: focus.package };
}

/**
 * Runs the probes and classifies the device. Never throws for probe failures.
 * @param {string} serial
 * @param {{ runner?: typeof runAdb, getAdbPath?: () => string, allowPackages?: Iterable<string>, timeoutMs?: number }} [options]
 */
export async function classifyDeviceUse(serial, { runner = runAdb, getAdbPath = resolveAndroidAdbPath, allowPackages = [], timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  if (typeof serial !== 'string' || !SERIAL.test(serial)) return { state: 'unknown', reason: 'invalid-serial' };
  const adb = getAdbPath();
  const probe = async (args, maxBuffer = 256 * 1024) => {
    try { return (await runner(adb, ['-s', serial, 'shell', ...args], { timeout: timeoutMs, maxBuffer })).toString('utf8'); }
    catch (err) { return { error: /** @type {any} */ (err)?.code || 'adb-failed' }; }
  };
  const [power, policy, windows, home] = await Promise.all([
    probe(['dumpsys', 'power']),
    probe(['dumpsys', 'window', 'policy']),
    probe(['dumpsys', 'window', 'windows'], 8 * 1024 * 1024),
    probe(['cmd', 'package', 'resolve-activity', '--brief', '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.HOME']),
  ]);
  for (const [name, value] of Object.entries({ power, policy, windows })) {
    if (typeof value !== 'string') return { state: 'unknown', reason: `${name}-${value.error}` };
  }
  const wake = parseWakefulness(/** @type {string} */ (power));
  const keyguard = parseKeyguard(/** @type {string} */ (policy));
  const asleep = wake === 'Asleep' || wake === 'Dozing';
  let trust = null;
  if (keyguard.secure === null && (keyguard.showing !== null || keyguard.hasKeyguard !== null) && (asleep || keyguard.showing !== false)) {
    const trustOut = await probe(['dumpsys', 'trust']);
    trust = typeof trustOut === 'string' ? trustOut : null;
  }
  let focusSource = /** @type {string} */ (windows);
  // Android 10+ (seen on 13) prints `mCurrentFocus` per display, not in `windows`.
  if (!/\bmCurrentFocus=/.test(focusSource)) {
    const displays = await probe(['dumpsys', 'window', 'displays'], 8 * 1024 * 1024);
    if (typeof displays !== 'string') return { state: 'unknown', reason: `displays-${displays.error}` };
    focusSource = displays;
  }
  return decideDeviceUse({ power: /** @type {string} */ (power), policy: /** @type {string} */ (policy), trust, windows: focusSource, home: typeof home === 'string' ? home : null }, { allowPackages });
}

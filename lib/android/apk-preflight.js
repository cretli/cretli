/**
 * APK preflight of the managed Android flow (GUI Use): the APK is proven
 * (real path inside the project or module, package, checksum, profile) before
 * any device is reserved, and proven again when it is installed.
 *
 * Install reads a private copy whose checksum matches the preflight, so a file
 * swapped after the last check cannot reach the device.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { androidError } from './adb.js';
import { readApkInfo, resolveWorkspaceApk } from './test-config.js';

/** @param {string} file */
export async function hashApk(file) {
  const hash = crypto.createHash('sha256');
  await new Promise((resolve, reject) => fs.createReadStream(file).on('data', (chunk) => hash.update(chunk)).on('error', reject).on('end', () => resolve(undefined)));
  return hash.digest('hex');
}

const fail = (code, status, extra = {}) => Object.assign(androidError(code, status), { stage: 'apk-validate' }, extra);
const changed = () => fail('apk-changed-before-install', 409);

/** Profile facts an APK must satisfy. @param {Record<string, any>} profile @param {Record<string, any>} info */
export function assertApkMatchesProfile(profile, info) {
  if (!Number.isInteger(info.minSdk) || !Array.isArray(info.nativeAbis)) throw fail('apk-facts-unavailable', 422);
  if (profile.api && info.minSdk > Number(profile.api)) throw fail('apk-api-incompatible', 422);
  if (profile.abi && info.nativeAbis.length && !info.nativeAbis.includes(profile.abi)) throw fail('apk-abi-incompatible', 422);
}

/** Workspace-relative form of `apk`, accepting absolute paths below either spelling of the root. */
function relativeApk(root, realRoot, apk) {
  if (typeof apk !== 'string' || !apk || apk.includes('\0')) throw fail('invalid-apk-path', 400);
  if (!apk.toLowerCase().endsWith('.apk')) throw fail('invalid-apk-path', 400);
  const lexical = path.resolve(realRoot, apk);
  const relative = path.relative(realRoot, lexical);
  if (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) return relative;
  return path.relative(path.resolve(root), lexical);
}

/**
 * Validated APK metadata. Grants nothing: no device, lease, consent or screen access.
 * @param {{ root: string, apk: string, expectedPackage?: string | null, expectSha256?: string,
 *   profile?: Record<string, any>, apkInfo?: typeof readApkInfo }} input `root` is
 *   the project or module folder the APK must stay inside after following links.
 */
export async function preflightApk({ root, apk, expectedPackage = null, expectSha256, profile = {}, apkInfo = readApkInfo }) {
  let realRoot;
  try { realRoot = await fs.promises.realpath(root); } catch { throw fail('workspace-not-found', 404); }
  const relative = relativeApk(root, realRoot, apk);
  const file = await resolveWorkspaceApk(realRoot, relative);
  const sha256 = await hashApk(file);
  const info = await apkInfo(file);
  if (expectedPackage && info.package !== expectedPackage) throw fail('apk-package-mismatch', 422, { expectedPackage, actualPackage: info.package });
  assertApkMatchesProfile(profile, info);
  // The facts above are only valid for bytes that did not move while they were read.
  if (await hashApk(file) !== sha256) throw changed();
  if (expectSha256 !== undefined && expectSha256 !== sha256) throw fail('build-mismatch', 409, { expected: expectSha256, actual: sha256 });
  const stat = await fs.promises.stat(file);
  return Object.freeze({
    root: realRoot, relative, file, sha256, bytes: stat.size, package: info.package,
    versionCode: info.versionCode, versionName: info.versionName, minSdk: info.minSdk,
    nativeAbis: info.nativeAbis, launchActivity: info.launchActivity,
  });
}

/**
 * Re-resolves the preflighted path: a retargeted link or different bytes are refused.
 * @param {{ root: string, relative: string, file: string, sha256: string }} preflight
 */
export async function assertApkUnchanged({ root, relative, file, sha256 }) {
  let current;
  try {
    current = await resolveWorkspaceApk(root, relative);
    if (current !== file || await hashApk(current) !== sha256) throw changed();
  } catch { throw changed(); }
}

/**
 * Private verified copy for `adb install`.
 * @param {{ root: string, relative: string, file: string, sha256: string }} preflight
 * @returns {Promise<{ file: string, dispose: () => Promise<void> }>}
 */
export async function stageApk(preflight) {
  await assertApkUnchanged(preflight);
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cretli-apk-'));
  const dispose = () => fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  try {
    const copy = path.join(dir, path.basename(preflight.file));
    await fs.promises.copyFile(preflight.file, copy);
    await fs.promises.chmod(copy, 0o600);
    if (await hashApk(copy) !== preflight.sha256) throw changed();
    return { file: copy, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

const APK_FIX = { next: 'android_prepare', hint: 'Fix or rebuild the APK inside the project or module, then run android_prepare. No device was reserved by this check.' };
const PROFILE_FIX = { next: 'android_prepare', hint: 'Check .cretli/android-test.json (profile, apks.app, apks.package), then run android_prepare.' };
const DENIED = { next: null, hint: 'The human did not allow it. Do not retry unless they ask.' };

const GUIDANCE = Object.freeze({
  'lease-required': { next: 'android_lease', hint: 'Take an own lease first: android_lease { serial, apk }.' },
  'lease-lost': { next: 'android_lease', hint: 'The reservation expired or was replaced. Take it again with android_lease or android_acquire.' },
  'consent-pending': { next: 'retry', hint: 'A card is waiting in this chat. Retry after the human answers it; do not work around it.' },
  'consent-limit': { next: 'retry', hint: 'Too many cards are open in this chat. Wait for answers first.' },
  'consent-denied': DENIED,
  'consent-timeout': { next: 'retry', hint: 'The consent card expired. Retry only if the human asks.' },
  'device-access-denied': DENIED,
  'apk-changed-before-install': { next: 'android_prepare', hint: 'The APK changed after it was validated. Run android_prepare, then validate again with android_lease or android_acquire { apk }.' },
  'apk-changed-during-preview': { next: 'android_prepare', hint: 'The APK changed while it was in use. Finish the build, then run the command again.' },
  'build-mismatch': { next: 'android_prepare', hint: 'The APK is not the expected build. Read the current checksum with android_prepare.' },
  'invalid-apk-path': APK_FIX,
  'invalid-apk-size': APK_FIX,
  'apk-not-found': { next: 'android_deploy', hint: 'The APK is not built. android_deploy builds it; no device was reserved by this check.' },
  'apk-not-built': { next: 'android_deploy', hint: 'The APK is not built. android_deploy builds it.' },
  'apk-outside-workspace': APK_FIX,
  'apk-extension-invalid': APK_FIX,
  'apk-too-large': APK_FIX,
  'apk-invalid': APK_FIX,
  'apk-metadata-invalid': APK_FIX,
  'apk-facts-unavailable': APK_FIX,
  'apk-package-mismatch': PROFILE_FIX,
  'apk-api-incompatible': PROFILE_FIX,
  'apk-abi-incompatible': PROFILE_FIX,
  'apk-tools-missing': { next: 'android_diagnose', hint: 'aapt2 (Android build-tools) is missing on the host.' },
  'test-config-missing': PROFILE_FIX,
  'invalid-test-config': PROFILE_FIX,
  'unknown-profile': PROFILE_FIX,
  'profile-package-required': PROFILE_FIX,
});

/** @param {unknown} code @returns {{ next: string | null, hint: string } | null} */
export function apkGuidance(code) {
  return typeof code === 'string' && Object.hasOwn(GUIDANCE, code) ? GUIDANCE[code] : null;
}

/** Adds the next step to a thrown error without changing its code or status. */
export function withApkGuidance(error) {
  const guidance = apkGuidance(error?.code);
  if (guidance && !String(error.message).includes(guidance.hint)) {
    error.message = `${error.message} ${guidance.hint}`;
    error.nextAction = guidance.next;
  }
  return error;
}

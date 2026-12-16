/**
 * Experimental metadata assessment only. Production starts always disable snapshot
 * loading: manifest flags cannot prove clean userdata. Activation requires a trusted
 * wipe/verification lifecycle and a tested runtime cold-boot fallback.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CLEAN_SNAPSHOT_NAME = 'cretli_clean';
export const CLEAN_SNAPSHOT_MANIFEST = 'cretli-clean-snapshot.json';

/** Resolves the default Android AVD home directory. */
export function resolveAvdHome(env = process.env, home = os.homedir()) {
  if (env.ANDROID_AVD_HOME) return env.ANDROID_AVD_HOME;
  return path.join(env.ANDROID_USER_HOME || path.join(home, '.android'), 'avd');
}

/**
 * Resolves the AVD directory from `<avdHome>/<avd>.ini`.
 * @param {string} avd
 * @param {{ avdHome?: string, fsModule?: typeof fs }} [opts]
 */
export function resolveAvdDirectory(avd, { avdHome = resolveAvdHome(), fsModule = fs } = {}) {
  try {
    const iniPath = path.join(avdHome, `${avd}.ini`);
    const ini = fsModule.readFileSync(iniPath, 'utf8');
    const dir = /^path=(.+)$/m.exec(ini)?.[1]?.trim();
    if (!dir) return null;
    return dir;
  } catch {
    return null;
  }
}

/**
 * Computes a deterministic SHA-256 fingerprint for the AVD's system-image metadata
 * (`image.sysdir.1`, `abi.type`, and the SDK image's `source.properties`).
 * Returns null if any required metadata is missing or unreadable.
 * @param {string} avd
 * @param {{ sdkPath: string, avdHome?: string, fsModule?: typeof fs }} opts
 */
export function computeAvdImageFingerprint(avd, { sdkPath, avdHome = resolveAvdHome(), fsModule = fs }) {
  const avdDir = resolveAvdDirectory(avd, { avdHome, fsModule });
  if (!avdDir) return null;
  try {
    const config = fsModule.readFileSync(path.join(avdDir, 'config.ini'), 'utf8');
    const sysdir = /^image\.sysdir\.1=(.+)$/m.exec(config)?.[1]?.trim();
    const abi = /^abi\.type=(.+)$/m.exec(config)?.[1]?.trim() || '';
    if (!sysdir) return null;
    const sourcePropsPath = path.resolve(sdkPath, sysdir, 'source.properties');
    const sourceProps = fsModule.readFileSync(sourcePropsPath, 'utf8');
    const pkgRev = /^Pkg\.Revision=(.+)$/m.exec(sourceProps)?.[1]?.trim() || '';
    const apiLevel = /^AndroidVersion\.ApiLevel=(.+)$/m.exec(sourceProps)?.[1]?.trim() || '';
    const tagId = /^SystemImage\.TagId=(.+)$/m.exec(sourceProps)?.[1]?.trim() || '';
    const fingerprint = crypto
      .createHash('sha256')
      .update(JSON.stringify({ sysdir, abi, pkgRev, apiLevel, tagId, sourceProps }))
      .digest('hex');
    return {
      avdDir,
      sysdir,
      abi,
      apiLevel,
      pkgRev,
      tagId,
      fingerprint,
    };
  } catch {
    return null;
  }
}

/**
 * Evaluates whether an AVD start may safely load the verified clean snapshot,
 * or must fall back to a full cold boot.
 * @param {{
 *   avd: string,
 *   cleanProfile?: boolean,
 *   project?: string | null,
 *   binding?: { project?: string | null, dirty?: boolean, cleanVerified?: boolean } | null,
 *   enabled?: boolean,
 *   sdkPath: string,
 *   avdHome?: string,
 *   fsModule?: typeof fs,
 * }} input
 */
export function evaluateCleanSnapshotPolicy({
  avd,
  cleanProfile = false,
  project = null,
  binding = null,
  enabled = false,
  sdkPath,
  avdHome = resolveAvdHome(),
  fsModule = fs,
}) {
  if (!enabled) {
    return { useSnapshot: false, snapshotName: null, reason: 'disabled-by-default', imageFingerprint: null };
  }
  if (!cleanProfile) {
    return { useSnapshot: false, snapshotName: null, reason: 'not-clean-profile', imageFingerprint: null };
  }
  if (project || !binding?.cleanVerified || binding?.dirty) {
    return { useSnapshot: false, snapshotName: null, reason: 'dirty-or-project-avd', imageFingerprint: null };
  }
  const image = computeAvdImageFingerprint(avd, { sdkPath, avdHome, fsModule });
  if (!image) {
    return { useSnapshot: false, snapshotName: null, reason: 'image-metadata-unreadable', imageFingerprint: null };
  }
  const manifestPath = path.join(image.avdDir, CLEAN_SNAPSHOT_MANIFEST);
  let manifest;
  try {
    const stat = fsModule.lstatSync(manifestPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 64 * 1024) {
      return { useSnapshot: false, snapshotName: null, reason: 'snapshot-manifest-invalid', imageFingerprint: image.fingerprint };
    }
    manifest = JSON.parse(fsModule.readFileSync(manifestPath, 'utf8'));
  } catch {
    return { useSnapshot: false, snapshotName: null, reason: 'snapshot-missing', imageFingerprint: image.fingerprint };
  }
  if (
    !manifest
    || manifest.version !== 1
    || manifest.snapshotName !== CLEAN_SNAPSHOT_NAME
    || manifest.cleanVerified !== true
    || manifest.containsUserData !== false
    || manifest.imported === true
  ) {
    return { useSnapshot: false, snapshotName: null, reason: 'snapshot-unverified', imageFingerprint: image.fingerprint };
  }
  const snapshotDir = path.join(image.avdDir, 'snapshots', CLEAN_SNAPSHOT_NAME);
  try {
    const dirStat = fsModule.lstatSync(snapshotDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      return { useSnapshot: false, snapshotName: null, reason: 'snapshot-missing', imageFingerprint: image.fingerprint };
    }
  } catch {
    return { useSnapshot: false, snapshotName: null, reason: 'snapshot-missing', imageFingerprint: image.fingerprint };
  }
  if (manifest.imageFingerprint !== image.fingerprint) {
    return { useSnapshot: false, snapshotName: null, reason: 'image-version-mismatch', imageFingerprint: image.fingerprint };
  }
  return {
    useSnapshot: true,
    snapshotName: CLEAN_SNAPSHOT_NAME,
    reason: 'verified-clean-snapshot',
    imageFingerprint: image.fingerprint,
  };
}

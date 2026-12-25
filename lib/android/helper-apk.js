/** The device helper APK offered to the phone-side installer, with its SHA-256. */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { androidError } from './adb.js';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const DEFAULT_HELPER_APK = path.join(APP_ROOT, 'mobile/android/device-helper/build/outputs/apk/debug/device-helper-debug.apk');
const MAX_APK_BYTES = 20 * 1024 * 1024;

/**
 * Reads the APK once, so the checksum always belongs to the returned bytes. The
 * path comes from the server's environment or the build output, never a request.
 * @param {string} [file]
 */
export function readHelperApk(file = process.env.CRETLI_DEVICE_HELPER_APK || DEFAULT_HELPER_APK) {
  let data;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_APK_BYTES) throw new Error('size');
    data = fs.readFileSync(file);
  } catch {
    throw androidError('helper-apk-missing', 404);
  }
  return { data, size: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex') };
}

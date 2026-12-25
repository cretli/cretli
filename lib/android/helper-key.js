/**
 * The server's ECDSA P-256 key for the Android device helper
 * (docs/android-device-helper.md). Generated once; only the public half and
 * signatures ever leave this module, and errors carry a code, never content.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveDataPath } from '../runtime-paths.js';
import { androidError } from './adb.js';

export const HELPER_KEY_FILE = 'android-helper-key.json';

/** Creates the file unless it exists; a concurrent creator wins and its key is kept. */
function createKeyFile(file) {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const body = `${JSON.stringify({ schemaVersion: 1, privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }) })}\n`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temp, body, { mode: 0o600, flag: 'wx' });
  try {
    fs.linkSync(temp, file);
  } catch (err) {
    // Filesystems without hard links (Android) still refuse to overwrite with `wx`.
    if (err.code !== 'EEXIST') {
      try { fs.writeFileSync(file, body, { mode: 0o600, flag: 'wx' }); }
      catch (fallback) { if (fallback.code !== 'EEXIST') throw fallback; }
    }
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

/** @param {{ file?: string }} [options] */
export function createHelperKey(options = {}) {
  /** @type {crypto.KeyObject | null} */
  let cached = null;

  function load() {
    if (cached) return cached;
    try {
      const file = options.file || resolveDataPath(HELPER_KEY_FILE);
      if (!fs.existsSync(file)) createKeyFile(file);
      const key = crypto.createPrivateKey(JSON.parse(fs.readFileSync(file, 'utf8')).privateKey);
      if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error('curve');
      try { fs.chmodSync(file, 0o600); } catch { /* not supported on this filesystem */ }
      cached = key;
      return key;
    } catch {
      // Never regenerated over a damaged file: provisioned devices trust the old key.
      throw androidError('helper-key-unreadable', 500);
    }
  }

  return {
    /** Base64 DER SubjectPublicKeyInfo, the form the device is provisioned with. */
    publicKey: () => crypto.createPublicKey(load()).export({ type: 'spki', format: 'der' }).toString('base64'),
    /** Base64 DER ECDSA/SHA-256 signature. @param {Buffer} payload */
    sign: (payload) => crypto.sign('sha256', payload, load()).toString('base64'),
  };
}

let shared = null;
export function getHelperKey() {
  if (!shared) shared = createHelperKey();
  return shared;
}

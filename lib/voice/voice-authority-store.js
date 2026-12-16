/**
 * Server store of the opt-in "full voice authority" setting and its audit trail
 * (ADR docs/operator-internal-decision.md §10, owner amendment 2026-11-11).
 *
 *   <dataDir>/voice/authority.json         { enabled, passphrase: { salt, hash, iterations } | null, updatedAt }
 *   <dataDir>/voice/authority-audit.jsonl  one row per setting change and per voice resolution attempt
 *
 * The passphrase is derived in the browser (PBKDF2, `voice-decision-policy.js`); the
 * server stores the salted hash only and never sees the spoken text. The mode is off by
 * default, needs a passphrase to be switched on, and clearing the passphrase switches it off.
 */

import fs from 'node:fs';
import path from 'node:path';
import { isVoicePassphraseRecord } from './voice-decision-policy.js';

const AUDIT_MAX_TEXT = 200;

/** @param {string} dataDir */
function authorityFile(dataDir) {
  return path.join(dataDir, 'voice', 'authority.json');
}

/** @param {string} dataDir */
export function voiceAuthorityAuditFile(dataDir) {
  return path.join(dataDir, 'voice', 'authority-audit.jsonl');
}

/**
 * @param {string} dataDir
 * @returns {{ enabled: boolean, passphrase: { salt: string, hash: string, iterations: number } | null, updatedAt: string }}
 */
export function readVoiceAuthority(dataDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(authorityFile(dataDir), 'utf8'));
    const passphrase = isVoicePassphraseRecord(raw?.passphrase)
      ? { salt: String(raw.passphrase.salt), hash: String(raw.passphrase.hash), iterations: Number(raw.passphrase.iterations) }
      : null;
    // A record without a usable passphrase can never be enabled (fail closed).
    return { enabled: raw?.enabled === true && passphrase !== null, passphrase, updatedAt: String(raw?.updatedAt || '') };
  } catch {
    return { enabled: false, passphrase: null, updatedAt: '' };
  }
}

/**
 * Authority summary for the resolution policy (no hash).
 *
 * @param {string} dataDir
 * @returns {{ fullVoiceAuthority: boolean, passphraseSet: boolean }}
 */
export function readVoiceAuthorityPolicy(dataDir) {
  const state = readVoiceAuthority(dataDir);
  return { fullVoiceAuthority: state.enabled, passphraseSet: state.passphrase !== null };
}

/**
 * @param {string} dataDir
 * @param {Record<string, unknown>} row
 */
export function appendVoiceAuthorityAudit(dataDir, row) {
  const file = voiceAuthorityAuditFile(dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const clean = Object.fromEntries(Object.entries(row).map(([key, value]) => [key, typeof value === 'string' ? value.slice(0, AUDIT_MAX_TEXT) : value]));
  fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), source: 'voice', ...clean }) + '\n', { mode: 0o600 });
}

/**
 * @param {string} dataDir
 * @param {{ limit?: number }} [options]
 * @returns {Array<Record<string, unknown>>} newest last
 */
export function listVoiceAuthorityAudit(dataDir, options = {}) {
  const limit = Math.max(1, Math.min(200, Number(options.limit) || 50));
  try {
    const lines = fs.readFileSync(voiceAuthorityAuditFile(dataDir), 'utf8').split('\n').filter(Boolean);
    return lines.slice(-limit).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Applies an owner change. `passphrase: null` clears it (and turns the mode off);
 * `enabled: true` needs a stored or supplied passphrase.
 *
 * @param {string} dataDir
 * @param {{ enabled?: unknown, passphrase?: unknown }} patch
 * @returns {{ ok: true, state: ReturnType<typeof readVoiceAuthority> } | { ok: false, code: string }}
 */
export function updateVoiceAuthority(dataDir, patch) {
  const current = readVoiceAuthority(dataDir);
  let passphrase = current.passphrase;
  if (patch && 'passphrase' in patch) {
    if (patch.passphrase === null) passphrase = null;
    else if (isVoicePassphraseRecord(patch.passphrase)) {
      const value = /** @type {any} */ (patch.passphrase);
      passphrase = { salt: String(value.salt), hash: String(value.hash), iterations: Number(value.iterations) };
    } else return { ok: false, code: 'invalid_passphrase' };
  }
  let enabled = current.enabled;
  if (patch && 'enabled' in patch) {
    if (typeof patch.enabled !== 'boolean') return { ok: false, code: 'invalid_enabled' };
    enabled = patch.enabled;
  }
  // Explicitly asking for the mode without a passphrase is an error; clearing the passphrase turns it off.
  if (enabled && !passphrase && patch?.enabled === true) return { ok: false, code: 'passphrase_required' };
  if (!passphrase) enabled = false;
  const next = { enabled, passphrase, updatedAt: new Date().toISOString() };
  const file = authorityFile(dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  appendVoiceAuthorityAudit(dataDir, {
    event: 'setting',
    enabled,
    passphraseSet: passphrase !== null,
    passphraseChanged: Boolean(patch && 'passphrase' in patch),
  });
  return { ok: true, state: readVoiceAuthority(dataDir) };
}

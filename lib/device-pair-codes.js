/**
 * Ephemeral one-time device-pairing codes for onboarding a new Android phone via QR.
 *
 * Only SHA-256 hashes of codes live in process memory (like auth sessions and
 * companion pairing codes). A server restart invalidates pending codes.
 * Codes are removed synchronously on the first consume attempt, regardless of
 * whether downstream session creation succeeds.
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

export const DEVICE_PAIR_TTL_MS = 5 * 60 * 1000;
export const DEVICE_PAIR_MAX_PENDING_CODES = 5;
export const DEVICE_PAIR_CODE_BYTES = 32;
export const DEVICE_PAIR_QR_PREFIX = 'CRETLI:PAIR:1:';

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const PAIR_CODE_RE = /^[A-Za-z0-9_-]{43}$/;
// Reject whitespace and ASCII control characters anywhere in a QR payload.
// eslint-disable-next-line no-control-regex
const WHITESPACE_OR_CONTROL_RE = /[\s\u0000-\u001f\u007f]/;

/** @type {Map<string, { codeHash: string, expiresAt: number, createdBy: string }>} */
const pendingCodes = new Map();

/**
 * @param {string} value
 * @returns {string}
 */
function sha256Hex(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

/**
 * Constant-time comparison of two 64-char SHA-256 hex digests.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === 32 && left.length === right.length && timingSafeEqual(left, right);
}

/**
 * @param {number} [now]
 */
function prunePendingCodes(now = Date.now()) {
  for (const [id, entry] of pendingCodes) {
    if (!entry || entry.expiresAt <= now) pendingCodes.delete(id);
  }
}

/**
 * @param {string} origin
 * @returns {boolean}
 */
function isCanonicalHttpsOrigin(origin) {
  if (typeof origin !== 'string' || !origin.startsWith('https://')) return false;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  return parsed.protocol === 'https:'
    && !parsed.username
    && !parsed.password
    && parsed.pathname === '/'
    && !parsed.search
    && !parsed.hash
    && parsed.port !== '0'
    && parsed.origin === origin;
}

/**
 * Mint a single-use device-pairing code. The plaintext code is returned once;
 * only its SHA-256 digest is retained in memory.
 *
 * @param {{ createdBy?: string, now?: number }} [options]
 * @returns {{ code: string, expiresAt: string, ttlMs: number }}
 */
export function createDevicePairCode({ createdBy = '', now = Date.now() } = {}) {
  prunePendingCodes(now);
  if (pendingCodes.size >= DEVICE_PAIR_MAX_PENDING_CODES) {
    throw Object.assign(new Error('Too many pending pairing codes'), {
      code: 'tooManyCodes',
      status: 429,
    });
  }
  const code = randomBytes(DEVICE_PAIR_CODE_BYTES).toString('base64url');
  const expiresAt = now + DEVICE_PAIR_TTL_MS;
  pendingCodes.set(randomUUID(), {
    codeHash: sha256Hex(code),
    expiresAt,
    createdBy: String(createdBy || ''),
  });
  return {
    code,
    expiresAt: new Date(expiresAt).toISOString(),
    ttlMs: DEVICE_PAIR_TTL_MS,
  };
}

/**
 * Synchronously locate, delete, and verify a pending pairing code.
 * Scans every entry without short-circuiting so timing does not leak matches,
 * and deletes the matched entry before returning even if validation fails.
 *
 * @param {unknown} rawCode
 * @param {{ now?: number }} [options]
 * @returns {{ ok: true, createdBy: string } | { ok: false, code: 'invalidCode' }}
 */
export function consumeDevicePairCode(rawCode, { now = Date.now() } = {}) {
  prunePendingCodes(now);
  if (typeof rawCode !== 'string') return { ok: false, code: 'invalidCode' };
  const code = rawCode.trim();
  if (!code) return { ok: false, code: 'invalidCode' };

  const providedHash = sha256Hex(code);
  let matchedId = '';
  /** @type {{ codeHash: string, expiresAt: number, createdBy: string } | null} */
  let matchedEntry = null;
  for (const [id, entry] of pendingCodes) {
    if (safeEqualHex(entry.codeHash, providedHash)) {
      matchedId = id;
      matchedEntry = entry;
    }
  }
  if (!matchedId || !matchedEntry) return { ok: false, code: 'invalidCode' };
  pendingCodes.delete(matchedId);

  if (matchedEntry.expiresAt <= now || !safeEqualHex(matchedEntry.codeHash, providedHash)) {
    return { ok: false, code: 'invalidCode' };
  }
  return { ok: true, createdBy: matchedEntry.createdBy };
}

/**
 * Formats a validated QR payload in the `CRETLI:PAIR:1:<origin>|<caSha256Hex>|<code>` contract.
 *
 * @param {{ origin: string, caFingerprint: string, code: string }} input
 * @returns {string}
 */
export function formatDevicePairQrPayload({ origin, caFingerprint, code }) {
  if (!isCanonicalHttpsOrigin(origin)) {
    throw new Error('Invalid canonical HTTPS origin');
  }
  if (typeof caFingerprint !== 'string' || !SHA256_HEX_RE.test(caFingerprint)) {
    throw new Error('Invalid CA SHA-256 fingerprint');
  }
  if (typeof code !== 'string' || !PAIR_CODE_RE.test(code)) {
    throw new Error('Invalid pairing code format');
  }
  return `${DEVICE_PAIR_QR_PREFIX}${origin}|${caFingerprint}|${code}`;
}

/**
 * Strictly parses a `CRETLI:PAIR:1:<origin>|<caSha256Hex>|<code>` QR payload.
 * Returns null for any deviation.
 *
 * @param {unknown} raw
 * @returns {{ origin: string, caFingerprint: string, code: string } | null}
 */
export function parseDevicePairQrPayload(raw) {
  if (typeof raw !== 'string') return null;
  if (!raw.startsWith(DEVICE_PAIR_QR_PREFIX)) return null;
  if (WHITESPACE_OR_CONTROL_RE.test(raw)) return null;
  const parts = raw.slice(DEVICE_PAIR_QR_PREFIX.length).split('|');
  if (parts.length !== 3) return null;
  const [origin, caFingerprint, code] = parts;
  if (!isCanonicalHttpsOrigin(origin)) return null;
  if (!SHA256_HEX_RE.test(caFingerprint)) return null;
  if (!PAIR_CODE_RE.test(code)) return null;
  return { origin, caFingerprint, code };
}

/** Test hook: clear all pending pairing codes. */
export function __resetDevicePairCodesForTest() {
  pendingCodes.clear();
}

/**
 * Test hook: return shallow copies of pending code entries for storage inspection.
 * @returns {Array<{ id: string, codeHash: string, expiresAt: number, createdBy: string }>}
 */
export function __getPendingCodeEntriesForTest() {
  return [...pendingCodes.entries()].map(([id, entry]) => ({ id, ...entry }));
}

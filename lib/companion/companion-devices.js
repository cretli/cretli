/**
 * Companion device registry: paired Android companions and their bearer tokens.
 *
 * Pairing: a signed-in human mints a one-time pairing code (shown as a QR in the
 * UI); the phone exchanges it once for a long-lived device token. Only a SHA-256
 * of the token secret is stored, so a leaked data file does not leak tokens.
 * Tokens carry a fixed set of narrow scopes and can be revoked at any time.
 *
 * Token format: `cmp1.<deviceId>.<secret>` (secret = 32 random bytes, base64url).
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../persist/atomic-write.js';
import { resolveDataPath } from '../runtime-paths.js';

export const COMPANION_TOKEN_PREFIX = 'cmp1.';
export const COMPANION_PAIRING_TTL_MS = 5 * 60 * 1000;
export const COMPANION_MAX_DEVICES = 20;
export const COMPANION_MAX_PENDING_CODES = 10;

/** Scopes a paired device receives. There is deliberately no admin/chat-write scope. */
export const COMPANION_SCOPES = Object.freeze(['capture:upload', 'todo:create', 'context:write', 'status:read']);

/** Throttle for persisting `lastUsedAt`, so every request does not rewrite the file. */
const LAST_USED_WRITE_INTERVAL_MS = 60 * 1000;

/** @type {Map<string, { codeHash: string, expiresAt: number, createdBy: string }>} */
const pendingCodes = new Map();

function dataFile() {
  return resolveDataPath('companion-devices.json');
}

function sha256(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

function safeEqualHex(a, b) {
  const left = Buffer.from(String(a || ''), 'hex');
  const right = Buffer.from(String(b || ''), 'hex');
  return left.length > 0 && left.length === right.length && timingSafeEqual(left, right);
}

/**
 * @typedef {{
 *   id: string, name: string, tokenHash: string, scopes: string[],
 *   createdAt: string, lastUsedAt: string, revokedAt: string,
 * }} CompanionDevice
 */

/** @returns {{ devices: CompanionDevice[], reports: CompanionReport[] }} */
function loadDoc() {
  try {
    const parsed = JSON.parse(fs.readFileSync(dataFile(), 'utf8'));
    return {
      devices: Array.isArray(parsed?.devices) ? parsed.devices.filter((row) => row && typeof row.id === 'string') : [],
      reports: Array.isArray(parsed?.reports) ? parsed.reports.filter((row) => row && typeof row.todoId === 'string') : [],
    };
  } catch {
    return { devices: [], reports: [] };
  }
}

/** @param {{ devices: CompanionDevice[], reports: CompanionReport[] }} doc */
function saveDoc(doc) {
  const file = dataFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeJsonAtomic(file, doc);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Best effort on filesystems without POSIX modes.
  }
}

/** @param {CompanionDevice} device */
export function publicCompanionDevice(device) {
  return {
    id: device.id,
    name: device.name,
    scopes: [...(device.scopes || [])],
    createdAt: device.createdAt,
    lastUsedAt: device.lastUsedAt || '',
    revoked: Boolean(device.revokedAt),
    revokedAt: device.revokedAt || '',
  };
}

function companionError(message, code, status) {
  return Object.assign(new Error(message), { code, status });
}

function prunePendingCodes(now = Date.now()) {
  for (const [id, entry] of pendingCodes) {
    if (entry.expiresAt <= now) pendingCodes.delete(id);
  }
}

/**
 * Mint a one-time pairing code. The code itself is returned once and only its
 * hash is kept in memory, so a server restart invalidates every pending code.
 *
 * @param {{ createdBy?: string, now?: number }} [options]
 * @returns {{ code: string, expiresAt: string }}
 */
export function createCompanionPairingCode({ createdBy = '', now = Date.now() } = {}) {
  prunePendingCodes(now);
  if (pendingCodes.size >= COMPANION_MAX_PENDING_CODES) {
    throw companionError('Too many pending pairing codes', 'TOO_MANY_CODES', 429);
  }
  const code = randomBytes(24).toString('base64url');
  const expiresAt = now + COMPANION_PAIRING_TTL_MS;
  pendingCodes.set(randomUUID(), { codeHash: sha256(code), expiresAt, createdBy: String(createdBy || '') });
  return { code, expiresAt: new Date(expiresAt).toISOString() };
}

/** @param {unknown} raw */
function normalizeDeviceName(raw) {
  // Stripping control characters is the point of this pattern.
  // eslint-disable-next-line no-control-regex
  const name = String(raw || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  return name || 'Android';
}

/**
 * Exchange a pairing code for a device token. The code is consumed even when
 * the device limit is hit, so a code cannot be retried indefinitely.
 *
 * @param {{ code: unknown, name?: unknown, now?: number }} input
 * @returns {{ token: string, device: ReturnType<typeof publicCompanionDevice> }}
 */
export function pairCompanionDevice({ code, name, now = Date.now() }) {
  prunePendingCodes(now);
  const codeHash = sha256(String(code || '').trim());
  let matchId = '';
  for (const [id, entry] of pendingCodes) {
    if (safeEqualHex(entry.codeHash, codeHash)) matchId = id;
  }
  if (!matchId) throw companionError('Invalid or expired pairing code', 'INVALID_CODE', 401);
  pendingCodes.delete(matchId);

  const doc = loadDoc();
  const active = doc.devices.filter((row) => !row.revokedAt);
  if (active.length >= COMPANION_MAX_DEVICES) {
    throw companionError('Device limit reached; revoke an old device first', 'DEVICE_LIMIT', 409);
  }
  const id = randomUUID();
  const secret = randomBytes(32).toString('base64url');
  /** @type {CompanionDevice} */
  const device = {
    id,
    name: normalizeDeviceName(name),
    tokenHash: sha256(secret),
    scopes: [...COMPANION_SCOPES],
    createdAt: new Date(now).toISOString(),
    lastUsedAt: '',
    revokedAt: '',
  };
  doc.devices.push(device);
  saveDoc(doc);
  return { token: `${COMPANION_TOKEN_PREFIX}${id}.${secret}`, device: publicCompanionDevice(device) };
}

/** @param {unknown} token */
export function isCompanionDeviceToken(token) {
  return String(token || '').startsWith(COMPANION_TOKEN_PREFIX);
}

/** @type {Map<string, number>} */
const lastUsedWrites = new Map();

/**
 * Verify a device bearer token. Throws on any mismatch; never reveals which part failed.
 *
 * @param {unknown} token
 * @param {{ now?: number }} [options]
 * @returns {{ deviceId: string, name: string, scopes: string[] }}
 */
export function verifyCompanionDeviceToken(token, { now = Date.now() } = {}) {
  const raw = String(token || '').trim();
  if (!raw.startsWith(COMPANION_TOKEN_PREFIX)) throw companionError('Invalid device token', 'INVALID_TOKEN', 401);
  const rest = raw.slice(COMPANION_TOKEN_PREFIX.length);
  const dot = rest.indexOf('.');
  if (dot <= 0) throw companionError('Invalid device token', 'INVALID_TOKEN', 401);
  const id = rest.slice(0, dot);
  const secret = rest.slice(dot + 1);
  if (!secret) throw companionError('Invalid device token', 'INVALID_TOKEN', 401);
  const doc = loadDoc();
  const device = doc.devices.find((row) => row.id === id);
  if (!device || device.revokedAt || !safeEqualHex(device.tokenHash, sha256(secret))) {
    throw companionError('Invalid device token', 'INVALID_TOKEN', 401);
  }
  const lastWrite = lastUsedWrites.get(id) || 0;
  if (now - lastWrite >= LAST_USED_WRITE_INTERVAL_MS) {
    lastUsedWrites.set(id, now);
    device.lastUsedAt = new Date(now).toISOString();
    try {
      saveDoc(doc);
    } catch {
      // A failed bookkeeping write must not reject an otherwise valid request.
    }
  }
  return { deviceId: device.id, name: device.name, scopes: [...(device.scopes || [])] };
}

/** @returns {ReturnType<typeof publicCompanionDevice>[]} */
export function listCompanionDevices() {
  return loadDoc().devices.map(publicCompanionDevice);
}

/**
 * Revoke a device. Idempotent for an already revoked device.
 *
 * @param {string} id
 * @param {{ now?: number }} [options]
 */
export function revokeCompanionDevice(id, { now = Date.now() } = {}) {
  const doc = loadDoc();
  const device = doc.devices.find((row) => row.id === String(id || ''));
  if (!device) throw companionError('Device not found', 'NOT_FOUND', 404);
  if (!device.revokedAt) {
    device.revokedAt = new Date(now).toISOString();
    saveDoc(doc);
  }
  return publicCompanionDevice(device);
}

/**
 * Reports kept per device. The cap is per device on purpose: a report row is the
 * device's proof that it may attach images to that todo, so traffic from other
 * devices must never evict it. Devices are capped too, which bounds the file.
 */
export const COMPANION_MAX_REPORTS_PER_DEVICE = 1000;

/**
 * @typedef {{ todoId: string, workspaceId: string, homeFolder: string, deviceId: string, createdAt: string }} CompanionReport
 */

/** @returns {CompanionReport[]} */
function loadReports() {
  return loadDoc().reports;
}

/**
 * Remember that a device created a todo, so it may attach screenshots to that
 * todo (and only that one) afterwards.
 *
 * @param {Omit<CompanionReport, 'createdAt'> & { now?: number }} input
 */
export function recordCompanionReport({ todoId, workspaceId, homeFolder, deviceId, now = Date.now() }) {
  const doc = loadDoc();
  const others = doc.reports.filter((row) => row.todoId !== todoId && row.deviceId !== deviceId);
  const own = doc.reports.filter((row) => row.todoId !== todoId && row.deviceId === deviceId);
  own.push({ todoId, workspaceId, homeFolder, deviceId, createdAt: new Date(now).toISOString() });
  saveDoc({ ...doc, reports: [...others, ...own.slice(-COMPANION_MAX_REPORTS_PER_DEVICE)] });
}

/**
 * @param {string} todoId
 * @param {string} deviceId
 * @returns {CompanionReport | null}
 */
export function findCompanionReport(todoId, deviceId) {
  return loadReports().find((row) => row.todoId === todoId && row.deviceId === deviceId) || null;
}

/**
 * Newest reports of one device, newest first.
 *
 * @param {string} deviceId
 * @param {number} [limit]
 * @returns {CompanionReport[]}
 */
export function listCompanionReports(deviceId, limit = 20) {
  return loadReports().filter((row) => row.deviceId === deviceId).slice(-limit).reverse();
}

/** Test hook: forget in-memory pairing codes and write throttles. */
export function __resetCompanionStateForTest() {
  pendingCodes.clear();
  lastUsedWrites.clear();
}

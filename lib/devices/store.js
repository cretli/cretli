/**
 * Device registry persisted in `data/devices.json` (store.devices in
 * docs/storage-registry.json). Only whitelisted fields are stored, so an ADB
 * pairing code (a human-supplied, short-lived secret) can never reach the file.
 */

import { sanitizeSharedWith } from './scope.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { writeJsonAtomic } from '../persist/atomic-write.js';
import { bumpAccessRevision } from '../gui-use/access-revision.js';
import { resolveDataPath } from '../runtime-paths.js';
import { isValidHostSyntax, isValidPort, isValidSerial } from './endpoint-guard.js';

export const DEVICES_FILE = 'devices.json';
/** v2 adds Android fleet fields; v1 entries load with their defaults. */
export const DEVICES_SCHEMA_VERSION = 2;
export const PLATFORMS = Object.freeze(['android', 'macos', 'windows', 'ios']);
export const CONNECTION_KINDS = Object.freeze(['adb-wifi', 'chrome-cdp']);
export const FORM_FACTORS = Object.freeze(['phone', 'tablet', 'auto']);
/** Smallest-width threshold (dp) at which `formFactor=auto` resolves to tablet. */
export const TABLET_MIN_SW_DP = 600;

/** @typedef {{ id: string, name: string, platform: string, kind: string, host: string, port: number, cdpPort: number|null, serial: string, workspace: string, sharedWith?: string[], notes: string, separateProfile: boolean, formFactor?: string, testPool?: boolean, personal?: boolean, usedByMe?: boolean, keepAwake?: boolean, agentRelease?: 'permanent'|null, adbHelper?: { serial: string, mode: 'tcpip'|'wireless'|null }, autoTcpip?: boolean, adbEndpoints?: Array<{ host: string, port: number, via: string, lastConnectedAt: string|null }>, adbTcpPort?: number|null, hardware: Record<string, any>|null, androidFacts?: Record<string, any>|null, createdAt: string, updatedAt: string }} Device */

const finite = (v, min, max) => (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : null);
const text = (v, max) => (typeof v === 'string' && v.length <= max ? v : null);

/**
 * Keeps only the whitelisted Android facts with bounded types, so a corrupt
 * file or a hostile adb output can never inject arbitrary data.
 * @param {unknown} input
 * @returns {Record<string, any>|null}
 */
export function sanitizeAndroidFacts(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const src = /** @type {Record<string, any>} */ (input);
  const battery = src.battery && typeof src.battery === 'object' ? {
    level: finite(src.battery.level, 0, 100),
    charging: typeof src.battery.charging === 'boolean' ? src.battery.charging : null,
  } : null;
  return {
    model: text(src.model, 100),
    serialno: typeof src.serialno === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(src.serialno) ? src.serialno : null,
    androidVersion: text(src.androidVersion, 32),
    sdk: finite(src.sdk, 1, 1000),
    abis: Array.isArray(src.abis) ? src.abis.filter((a) => typeof a === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(a)).slice(0, 8) : [],
    width: finite(src.width, 1, 100000),
    height: finite(src.height, 1, 100000),
    density: finite(src.density, 1, 10000),
    smallestWidthDp: finite(src.smallestWidthDp, 1, 100000),
    battery,
    refreshedAt: text(src.refreshedAt, 40),
  };
}

/**
 * Addresses learned from the phone itself (LAN and VPN) with the `adb tcpip` port.
 * @param {unknown} input
 * @returns {Array<{ host: string, port: number, via: string, lastConnectedAt: string|null }>}
 */
export function sanitizeAdbEndpoints(input) {
  if (!Array.isArray(input)) return [];
  return input
    .filter((e) => e && typeof e.host === 'string' && /^\d{1,3}(?:\.\d{1,3}){3}$/.test(e.host) && isValidPort(e.port))
    .slice(0, 8)
    .map((e) => ({ host: e.host, port: Number(e.port), via: e.via === 'vpn' ? 'vpn' : 'lan', lastConnectedAt: text(e.lastConnectedAt, 40) }));
}

/**
 * Cretli device helper on the device (docs/android-device-helper.md): the serial
 * it was provisioned with and how the last signed request opened ADB.
 * @param {unknown} input
 * @returns {{ serial: string, mode: 'tcpip'|'wireless'|null }|null}
 */
export function sanitizeAdbHelper(input) {
  const src = /** @type {any} */ (input);
  if (!src || typeof src.serial !== 'string' || !/^[A-Za-z0-9._-]{4,64}$/.test(src.serial)) return null;
  return { serial: src.serial, mode: src.mode === 'tcpip' || src.mode === 'wireless' ? src.mode : null };
}

/**
 * Effective form factor: an explicit choice wins; `auto` uses the measured
 * smallest width (tablet at >= 600 dp) and stays `unknown` without facts.
 * @param {Partial<Device>} device
 */
export function resolveFormFactor(device) {
  if (device?.formFactor === 'phone' || device?.formFactor === 'tablet') return device.formFactor;
  const sw = device?.androidFacts?.smallestWidthDp;
  if (typeof sw !== 'number' || !sw) return 'unknown';
  return sw >= TABLET_MIN_SW_DP ? 'tablet' : 'phone';
}

/**
 * Validates and normalizes user input into a stored entry.
 * @param {Record<string, any>} input
 * @returns {{ ok: true, value: Omit<Device, 'id'|'createdAt'|'updatedAt'|'hardware'> } | { ok: false, errors: string[] }}
 */
export function validateDeviceInput(input) {
  const errors = [];
  const src = input && typeof input === 'object' ? input : {};
  const name = String(src.name ?? '').trim();
  if (!name || name.length > 80) errors.push('name must be 1-80 characters');
  if (!PLATFORMS.includes(src.platform)) errors.push(`platform must be one of ${PLATFORMS.join(', ')}`);
  if (!CONNECTION_KINDS.includes(src.kind)) errors.push(`kind must be one of ${CONNECTION_KINDS.join(', ')}`);
  const host = String(src.host ?? '').trim();
  if (host && !isValidHostSyntax(host)) errors.push('host has invalid characters');
  const port = src.port === undefined || src.port === null || src.port === '' ? 0 : Number(src.port);
  if (port && !isValidPort(port)) errors.push('port must be 1-65535');
  const cdpRaw = src.cdpPort;
  const cdpPort = cdpRaw === undefined || cdpRaw === null || cdpRaw === '' ? null : Number(cdpRaw);
  if (cdpPort !== null && !isValidPort(cdpPort)) errors.push('cdpPort must be 1-65535');
  const serial = String(src.serial ?? '').trim();
  if (serial && !isValidSerial(serial)) errors.push('serial has invalid characters');
  if (src.separateProfile !== undefined && typeof src.separateProfile !== 'boolean') errors.push('separateProfile must be boolean');
  const notes = String(src.notes ?? '');
  if (notes.length > 2000) errors.push('notes too long');
  // Fleet fields exist only for Android; absent values take safe defaults (v1 entries).
  const android = src.platform === 'android';
  if (src.formFactor !== undefined && !FORM_FACTORS.includes(src.formFactor)) errors.push(`formFactor must be one of ${FORM_FACTORS.join(', ')}`);
  if (src.testPool !== undefined && typeof src.testPool !== 'boolean') errors.push('testPool must be boolean');
  if (src.personal !== undefined && typeof src.personal !== 'boolean') errors.push('personal must be boolean');
  if (src.usedByMe !== undefined && typeof src.usedByMe !== 'boolean') errors.push('usedByMe must be boolean');
  if (src.autoTcpip !== undefined && typeof src.autoTcpip !== 'boolean') errors.push('autoTcpip must be boolean');
  if (src.keepAwake !== undefined && typeof src.keepAwake !== 'boolean') errors.push('keepAwake must be boolean');
  if (!android && src.testPool === true) errors.push('testPool is only supported for android devices');
  if (!android && src.usedByMe === true) errors.push('usedByMe is only supported for android devices');
  if (!android && src.keepAwake === true) errors.push('keepAwake is only supported for android devices');
  if (errors.length) return { ok: false, errors };
  const workspace = String(src.workspace ?? '').trim();
  const value = { separateProfile: src.separateProfile === true, name, platform: src.platform, kind: src.kind, host, port, cdpPort, serial, workspace, sharedWith: sanitizeSharedWith(src.sharedWith, workspace), notes };
  if (android) Object.assign(value, { formFactor: src.formFactor ?? 'auto', testPool: src.testPool === true, personal: src.personal !== false, usedByMe: src.usedByMe === true, keepAwake: src.keepAwake === true, autoTcpip: src.autoTcpip !== false });
  return { ok: true, value };
}

/** Fields of an entry the Android access policy depends on. */
const ACCESS_FIELDS = Object.freeze(['platform', 'kind', 'host', 'port', 'serial', 'workspace', 'testPool', 'personal', 'agentRelease']);

/** @param {{ file?: string }} [options] */
export function createDevicesStore(options = {}) {
  const file = options.file || resolveDataPath(DEVICES_FILE);
  /** @type {Device[] | null} */
  let cache = null;

  function load() {
    if (cache) return cache;
    cache = [];
    try {
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (doc && Array.isArray(doc.devices)) {
        for (const d of doc.devices) {
          const v = validateDeviceInput(d);
          if (v.ok && typeof d.id === 'string' && d.id) {
            const entry = { ...v.value, id: d.id, hardware: d.hardware && typeof d.hardware === 'object' ? d.hardware : null, createdAt: String(d.createdAt || ''), updatedAt: String(d.updatedAt || '') };
            if (v.value.platform === 'android') {
              entry.androidFacts = sanitizeAndroidFacts(d.androidFacts);
              entry.adbEndpoints = sanitizeAdbEndpoints(d.adbEndpoints);
              entry.adbTcpPort = isValidPort(d.adbTcpPort) ? Number(d.adbTcpPort) : null;
              entry.agentRelease = d.agentRelease === 'permanent' ? 'permanent' : null;
              const helper = sanitizeAdbHelper(d.adbHelper);
              if (helper) entry.adbHelper = helper;
            }
            cache.push(entry);
          }
        }
      }
    } catch { /* Missing or corrupt file starts empty. */ }
    return cache;
  }

  function save() {
    writeJsonAtomic(file, { schemaVersion: DEVICES_SCHEMA_VERSION, devices: load() });
  }

  return {
    file,
    list: () => load().map((d) => ({ ...d })),
    get: (id) => { const d = load().find((x) => x.id === id); return d ? { ...d } : null; },
    create(input) {
      const v = validateDeviceInput(input);
      if (!v.ok) return v;
      const now = new Date().toISOString();
      const device = { ...v.value, id: crypto.randomUUID(), hardware: null, createdAt: now, updatedAt: now };
      if (device.platform === 'android') {
        device.androidFacts = null;
        device.agentRelease = null;
      }
      load().push(device);
      save();
      bumpAccessRevision();
      return { ok: true, device: { ...device } };
    },
    update(id, patch) {
      const list = load();
      const idx = list.findIndex((x) => x.id === id);
      if (idx < 0) return { ok: false, notFound: true, errors: ['device not found'] };
      const v = validateDeviceInput({ ...list[idx], ...(patch || {}) });
      if (!v.ok) return v;
      const next = { ...list[idx], ...v.value, updatedAt: new Date().toISOString() };
      if (next.platform !== 'android') { delete next.formFactor; delete next.testPool; delete next.personal; delete next.usedByMe; delete next.keepAwake; delete next.autoTcpip; delete next.androidFacts; delete next.agentRelease; delete next.adbEndpoints; delete next.adbTcpPort; delete next.adbHelper; }
      else {
        if (next.androidFacts === undefined) next.androidFacts = null;
        if (next.agentRelease === undefined) next.agentRelease = null;
      }
      const changed = ACCESS_FIELDS.some((field) => list[idx][field] !== next[field])
        || JSON.stringify(list[idx].sharedWith) !== JSON.stringify(next.sharedWith);
      list[idx] = next;
      save();
      if (changed) bumpAccessRevision();
      return { ok: true, device: { ...list[idx] } };
    },
    setHardware(id, hardware) {
      const d = load().find((x) => x.id === id);
      if (!d) return false;
      d.hardware = hardware;
      save();
      return true;
    },
    /** Replaces Android facts (sanitized); a no-op for other platforms. */
    setAndroidFacts(id, facts) {
      const d = load().find((x) => x.id === id);
      if (!d || d.platform !== 'android') return false;
      d.androidFacts = sanitizeAndroidFacts(facts);
      save();
      return true;
    },
    /** Records TCP ADB port and learned addresses; a no-op for other platforms. */
    setAdbLink(id, { port, endpoints }) {
      const d = load().find((x) => x.id === id);
      if (!d || d.platform !== 'android') return false;
      d.adbTcpPort = isValidPort(port) ? Number(port) : null;
      d.adbEndpoints = sanitizeAdbEndpoints(endpoints);
      save();
      return true;
    },
    /** Marks or unmarks a helper-enabled Android device; a no-op for other platforms. */
    setAdbHelper(id, helper) {
      const d = load().find((x) => x.id === id);
      if (!d || d.platform !== 'android') return false;
      const value = sanitizeAdbHelper(helper);
      if (value) d.adbHelper = value;
      else delete d.adbHelper;
      save();
      return true;
    },
    /** Persists or clears permanent agent release; a no-op for other platforms. */
    setAgentRelease(id, mode) {
      const d = load().find((x) => x.id === id);
      if (!d || d.platform !== 'android') return false;
      d.agentRelease = mode === 'permanent' ? 'permanent' : null;
      d.updatedAt = new Date().toISOString();
      save();
      bumpAccessRevision();
      return true;
    },
    remove(id) {
      const list = load();
      const idx = list.findIndex((x) => x.id === id);
      if (idx < 0) return false;
      list.splice(idx, 1);
      save();
      bumpAccessRevision();
      return true;
    },
  };
}

/**
 * Server-side Android Wireless Debugging pairing service.
 *
 * Supports 6-digit code pairing and local QR (mDNS) pairing, switches the
 * paired device to `adb tcpip 5555`, connects to `host:5555`, and registers or
 * refreshes the device in the fleet registry (`data/devices.json`).
 *
 * Security invariants:
 * - Pairing secrets (6-digit codes and QR passwords) live only in session
 *   memory as a Buffer and are written only to `adb pair` stdin (never argv,
 *   logs, errors, GET responses, or disk). Buffers are zeroed after every
 *   attempt, error, cancellation, or TTL expiry.
 * - QR SVGs are generated locally offline (`lib/android/qr.js`) and returned
 *   only in the session-creating response with `no-store`.
 * - Every host/port (including mDNS-discovered endpoints) passes `checkEndpoint`.
 * - Before switching transport (`tcpip 5555`), all active transports sharing
 *   the device's hardware `ro.serialno` are grouped and locked atomically under
 *   a `pairing:<sessionId>` lease; any foreign lease or ambiguous identity on a
 *   leased transport aborts with `device-busy` without running `tcpip` or
 *   `disconnect`.
 */

import { deviceProjects, deviceVisible, shareWithProject } from '../devices/scope.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { checkEndpoint, isValidPort } from '../devices/endpoint-guard.js';
import { adbSerialFor } from '../devices/probe.js';
import { getDevicesService } from '../devices/service.js';
import { androidError, parseAndroidDevices, resolveAndroidAdbPath, runAdb } from './adb.js';
import { getDeviceLeaseManager } from './device-lease.js';
import { getAndroidFleet, parseConnectOutput } from './fleet.js';
import { renderQrSvg } from './qr.js';

export const PAIRING_INACTIVITY_TTL_MS = 3 * 60 * 1000;
export const PAIRING_HARD_TTL_MS = 10 * 60 * 1000;
export const PAIRING_TERMINAL_RETENTION_MS = 60 * 1000;
export const PAIRING_MAX_PER_WORKSPACE = 2;
export const PAIRING_MAX_TERMINAL_PER_WORKSPACE = 20;
export const QR_POLL_INTERVAL_MS = 1000;
export const QR_TIMEOUT_MS = 60 * 1000;
export const TCPIP_PORT = 5555;
export const TCPIP_POLL_INTERVAL_MS = 500;
export const TCPIP_TIMEOUT_MS = 10 * 1000;

const CODE_RE = /^\d{6}$/;
const ALNUM_LOWER = 'abcdefghijklmnopqrstuvwxyz0123456789';
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const TERMINAL_STATES = new Set(['done', 'failed', 'expired']);

/**
 * `adb pair` returns exit code 0 even on pairing failure on many versions, so
 * the outcome must be judged by stdout text.
 * @param {unknown} output
 */
export function parsePairOutput(output) {
  return /\bSuccessfully paired\b/i.test(String(output || ''));
}

/**
 * Parses `adb mdns services` output into `{ name, type, host, port }` entries.
 * @param {unknown} output
 * @returns {Array<{ name: string, type: string, host: string, port: number }>}
 */
export function parseMdnsServices(output) {
  const results = [];
  for (const rawLine of String(output || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^List of discovered/i.test(line)) continue;
    const parts = line.split(/\t+|\s+/);
    if (parts.length < 3) continue;
    const name = parts[0];
    const type = parts[1].replace(/\.$/, '');
    const endpoint = parts[2];
    const match = /^\[([^\]]+)\]:(\d+)$/.exec(endpoint) || /^([^:]+):(\d+)$/.exec(endpoint);
    if (!match) continue;
    const port = Number(match[2]);
    if (!isValidPort(port)) continue;
    results.push({ name, type, host: match[1], port });
  }
  return results;
}

/** @param {string} address @param {number} port */
function formatHostPort(address, port) {
  return address.includes(':') ? `[${address}]:${port}` : `${address}:${port}`;
}

/** @param {unknown} value @returns {number|null} */
function parseStrictPort(value) {
  if (typeof value === 'number') return isValidPort(value) ? value : null;
  if (typeof value === 'string' && /^\d{1,5}$/.test(value.trim())) {
    const n = Number(value.trim());
    return isValidPort(n) ? n : null;
  }
  return null;
}

/**
 * Unbiased random string from `alphabet` using `randomBytes`.
 * @param {number} length @param {string} alphabet @param {(n: number) => Buffer} randomBytes
 */
function randomChars(length, alphabet, randomBytes) {
  const max = Math.floor(256 / alphabet.length) * alphabet.length;
  let out = '';
  while (out.length < length) {
    const buf = randomBytes(length * 2);
    for (let i = 0; i < buf.length && out.length < length; i++) {
      if (buf[i] < max) out += alphabet[buf[i] % alphabet.length];
    }
  }
  return out;
}

/**
 * @param {{
 *   runner?: typeof runAdb,
 *   getAdbPath?: () => string,
 *   devices?: ReturnType<typeof getDevicesService>,
 *   fleet?: ReturnType<typeof getAndroidFleet>,
 *   leases?: ReturnType<typeof getDeviceLeaseManager>,
 *   lookup?: (host: string) => Promise<string>,
 *   now?: () => number,
 *   setTimer?: (fn: () => void, ms: number) => any,
 *   clearTimer?: (id: any) => void,
 *   readOsRelease?: () => string,
 *   platform?: string,
 *   randomBytes?: (n: number) => Buffer,
 *   inactivityTtlMs?: number,
 *   hardTtlMs?: number,
 *   terminalRetentionMs?: number,
 *   maxSessionsPerWorkspace?: number,
 *   maxTerminalPerWorkspace?: number,
 *   qrPollIntervalMs?: number,
 *   qrTimeoutMs?: number,
 *   tcpipPollIntervalMs?: number,
 *   tcpipTimeoutMs?: number,
 * }} [options]
 */
export function createAndroidPairingService(options = {}) {
  const runner = options.runner || runAdb;
  const getAdbPath = options.getAdbPath || resolveAndroidAdbPath;
  const devicesSvc = () => options.devices || getDevicesService();
  const fleetSvc = () => options.fleet || getAndroidFleet();
  const leaseMgr = () => options.leases || getDeviceLeaseManager();
  const lookup = options.lookup;
  const now = options.now || Date.now;
  const setTimer = options.setTimer || ((fn, ms) => {
    const id = setTimeout(fn, ms);
    if (id && typeof id.unref === 'function') id.unref();
    return id;
  });
  const clearTimer = options.clearTimer || clearTimeout;
  const readOsRelease = options.readOsRelease || (() => fs.readFileSync('/proc/sys/kernel/osrelease', 'utf8'));
  const platform = options.platform ?? process.platform;
  const randomBytes = options.randomBytes || crypto.randomBytes;
  const inactivityTtlMs = options.inactivityTtlMs ?? PAIRING_INACTIVITY_TTL_MS;
  const hardTtlMs = options.hardTtlMs ?? PAIRING_HARD_TTL_MS;
  const terminalRetentionMs = options.terminalRetentionMs ?? PAIRING_TERMINAL_RETENTION_MS;
  const maxSessionsPerWorkspace = options.maxSessionsPerWorkspace ?? PAIRING_MAX_PER_WORKSPACE;
  const maxTerminalPerWorkspace = options.maxTerminalPerWorkspace ?? PAIRING_MAX_TERMINAL_PER_WORKSPACE;
  const qrPollIntervalMs = options.qrPollIntervalMs ?? QR_POLL_INTERVAL_MS;
  const qrTimeoutMs = options.qrTimeoutMs ?? QR_TIMEOUT_MS;
  const tcpipPollIntervalMs = options.tcpipPollIntervalMs ?? TCPIP_POLL_INTERVAL_MS;
  const tcpipTimeoutMs = options.tcpipTimeoutMs ?? TCPIP_TIMEOUT_MS;

  /** @type {Map<string, any>} */
  const sessions = new Map();
  /** @type {Map<string, number>} */
  const pendingCreates = new Map();

  function clearSecret(session) {
    if (session.secretBuf) {
      session.secretBuf.fill(0);
      session.secretBuf = null;
    }
  }

  function clearTimers(session) {
    if (session.pollTimer !== null) {
      clearTimer(session.pollTimer);
      session.pollTimer = null;
    }
    if (session.sleepCancel) {
      const fn = session.sleepCancel;
      session.sleepCancel = null;
      fn();
    }
  }

  function releaseSessionLeases(session) {
    if (!session.heldLeases.length) return;
    const owner = `pairing:${session.id}`;
    const mgr = leaseMgr();
    if (typeof mgr.releaseGroup === 'function') {
      mgr.releaseGroup(session.heldLeases, owner);
    } else {
      for (const s of session.heldLeases) mgr.release(s, owner);
    }
    session.heldLeases = [];
  }

  function isTerminal(session) {
    return session.cancelled || TERMINAL_STATES.has(session.state);
  }

  function touch(session) {
    const t = now();
    session.updatedAt = t;
    session.expiresAt = Math.min(t + inactivityTtlMs, session.hardExpiresAt);
  }

  function pruneTerminalCap(workspace) {
    const ws = String(workspace || '').trim();
    const terminal = [];
    for (const s of sessions.values()) {
      if (s.workspace === ws && isTerminal(s) && !s.leaseScopeActive) terminal.push(s);
    }
    if (terminal.length <= maxTerminalPerWorkspace) return;
    terminal.sort((a, b) => (a.terminalAt ?? a.updatedAt) - (b.terminalAt ?? b.updatedAt));
    const excess = terminal.length - maxTerminalPerWorkspace;
    for (let i = 0; i < excess; i++) sessions.delete(terminal[i].id);
  }

  function transition(session, state) {
    session.state = state;
    touch(session);
    if (TERMINAL_STATES.has(state)) {
      session.terminalAt = session.terminalAt ?? session.updatedAt;
      pruneTerminalCap(session.workspace);
    }
  }

  function failSession(session, errorCode) {
    clearTimers(session);
    clearSecret(session);
    if (!session.leaseScopeActive) releaseSessionLeases(session);
    const t = now();
    session.state = 'failed';
    session.errorCode = errorCode;
    session.updatedAt = t;
    session.terminalAt = session.terminalAt ?? t;
    pruneTerminalCap(session.workspace);
  }

  function expireSession(session) {
    if (isTerminal(session)) return;
    clearTimers(session);
    clearSecret(session);
    if (!session.leaseScopeActive) releaseSessionLeases(session);
    const t = now();
    session.state = 'expired';
    session.updatedAt = t;
    session.terminalAt = session.terminalAt ?? t;
  }

  function checkExpiry(session) {
    if (!isTerminal(session) && now() >= session.expiresAt) {
      expireSession(session);
    }
    return session.state === 'expired';
  }

  function pruneExpired() {
    const t = now();
    /** @type {Set<string>} */
    const workspacesToCheck = new Set();
    for (const [id, session] of sessions) {
      checkExpiry(session);
      if (isTerminal(session) && !session.leaseScopeActive) {
        const endedAt = session.terminalAt ?? session.updatedAt;
        if (t - endedAt >= terminalRetentionMs) {
          sessions.delete(id);
        } else {
          workspacesToCheck.add(session.workspace);
        }
      }
    }
    for (const ws of workspacesToCheck) pruneTerminalCap(ws);
  }

  function publicView(session) {
    return {
      id: session.id,
      mode: session.mode,
      state: session.state,
      errorCode: session.errorCode,
      host: session.host,
      device: session.device,
      warnings: [...session.warnings],
      createdAt: new Date(session.createdAt).toISOString(),
      updatedAt: new Date(session.updatedAt).toISOString(),
      expiresAt: new Date(session.expiresAt).toISOString(),
      ...(session.qrServiceName ? { qrServiceName: session.qrServiceName } : {}),
    };
  }

  function requireSession(id, workspace) {
    pruneExpired();
    const session = sessions.get(String(id || ''));
    const ws = String(workspace || '').trim();
    if (!session || session.workspace !== ws) throw androidError('pairing-session-not-found', 404);
    checkExpiry(session);
    return session;
  }

  function isAddressBusy(address, excludeId) {
    pruneExpired();
    for (const s of sessions.values()) {
      if (s.id !== excludeId && !isTerminal(s) && s.address === address) return true;
    }
    return false;
  }

  /** @returns {Promise<void>} */
  function sleepCancellable(session, ms) {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        session.sleepCancel = null;
        resolve();
      };
      const id = setTimer(finish, ms);
      session.sleepCancel = () => {
        clearTimer(id);
        finish();
      };
    });
  }

  /**
   * Deterministic mDNS availability check before QR generation.
   * WSL NAT (or missing `wslinfo` on WSL) and failed `adb mdns check` both
   * report unavailable so no secret or QR SVG is generated.
   */
  async function checkMdnsAvailable() {
    if (platform === 'linux') {
      let osRelease = '';
      try { osRelease = String(readOsRelease() || ''); } catch { osRelease = ''; }
      if (/microsoft/i.test(osRelease)) {
        try {
          const out = await runner('wslinfo', ['--networking-mode'], { timeout: 3000, maxBuffer: 16 * 1024 });
          const mode = Buffer.isBuffer(out) ? out.toString('utf8').trim().toLowerCase() : String(out || '').trim().toLowerCase();
          if (mode !== 'mirrored') return { ok: false, reason: 'wsl-nat' };
        } catch {
          return { ok: false, reason: 'wsl-nat' };
        }
      }
    }
    try {
      const out = await runner(getAdbPath(), ['mdns', 'check'], { timeout: 5000, maxBuffer: 64 * 1024 });
      const text = Buffer.isBuffer(out) ? out.toString('utf8') : String(out || '');
      if (/unavailable|disabled|error/i.test(text)) return { ok: false, reason: 'adb-mdns-unavailable' };
      return { ok: true };
    } catch {
      return { ok: false, reason: 'adb-mdns-unavailable' };
    }
  }

  async function findMdnsConnectPort(address) {
    try {
      const out = await leaseMgr().withDeviceSlot(null, () =>
        runner(getAdbPath(), ['mdns', 'services'], { timeout: 5000, maxBuffer: 128 * 1024 }));
      const services = parseMdnsServices(out.toString('utf8'));
      for (const svc of services) {
        if (svc.type !== '_adb-tls-connect._tcp') continue;
        const guard = await checkEndpoint({ host: svc.host, port: svc.port, ...(lookup ? { lookup } : {}) });
        if (guard.ok && guard.address === address) return svc.port;
      }
    } catch { /* Best effort; fallback to manual connect port. */ }
    return null;
  }

  /**
   * Reads the hardware serial (`ro.serialno`, fallback `ro.boot.serialno`).
   * Read-only `getprop` so it is safe to probe even when a transport has a
   * foreign lease. Returns `null` on failure, timeout, or empty value.
   */
  async function readHardwareSerial(adb, serial) {
    const readProp = async (prop) => {
      try {
        const out = await leaseMgr().withDeviceSlot(null, () =>
          runner(adb, ['-s', serial, 'shell', 'getprop', prop], { timeout: 5000, maxBuffer: 4096 }));
        return String(out || '').trim();
      } catch {
        return '';
      }
    };
    const primary = await readProp('ro.serialno');
    if (primary) return primary;
    const fallback = await readProp('ro.boot.serialno');
    return fallback || null;
  }

  async function discoverDevices(adb) {
    const out = await leaseMgr().withDeviceSlot(null, () =>
      runner(adb, ['devices', '-l'], { timeout: 8000, maxBuffer: 256 * 1024 }));
    return parseAndroidDevices(out.toString('utf8'));
  }

  async function executeAdbPair(session, target) {
    const secretBuf = session.secretBuf;
    if (!secretBuf || secretBuf.length === 0) return { ok: false, code: 'pair-failed' };
    const stdinBuf = Buffer.concat([secretBuf, Buffer.from('\n')]);
    try {
      const out = await leaseMgr().withDeviceSlot(null, () => {
        if (isTerminal(session) || checkExpiry(session)) return null;
        return runner(getAdbPath(), ['pair', target], { input: stdinBuf, timeout: 15000, maxBuffer: 64 * 1024 });
      });
      if (out === null) return { ok: false, code: 'pair-failed' };
      return parsePairOutput(out.toString('utf8')) ? { ok: true } : { ok: false, code: 'pair-failed' };
    } catch (err) {
      const code = /** @type {any} */ (err)?.code === 'adb-missing' ? 'adb-missing' : 'pair-failed';
      return { ok: false, code };
    } finally {
      stdinBuf.fill(0);
      clearSecret(session);
    }
  }

  async function connectAndFinish(session, connectPort) {
    if (isTerminal(session) || checkExpiry(session)) return;
    const adb = getAdbPath();
    const address = session.address;
    const connectSerial = formatHostPort(address, connectPort);
    const tcpSerial = formatHostPort(address, TCPIP_PORT);
    const pairingOwner = `pairing:${session.id}`;
    const mgr = leaseMgr();

    const ownsLease = (serial) => {
      if (isTerminal(session) || checkExpiry(session)) return false;
      if (typeof mgr.holds === 'function') return mgr.holds(serial, pairingOwner);
      const lease = mgr.get(serial);
      return Boolean(lease && lease.owner === pairingOwner);
    };

    try {
      transition(session, 'connecting');
      try {
        const out = await mgr.withDeviceSlot(connectSerial, () => {
          if (isTerminal(session) || checkExpiry(session)) return null;
          return runner(adb, ['connect', connectSerial], { timeout: 10000, maxBuffer: 64 * 1024 });
        });
        if (out === null || isTerminal(session) || checkExpiry(session)) return;
        if (parseConnectOutput(out.toString('utf8')) !== 'connected') {
          failSession(session, 'connect-failed');
          return;
        }
      } catch (err) {
        if (isTerminal(session) || checkExpiry(session)) return;
        failSession(session, /** @type {any} */ (err)?.code === 'adb-missing' ? 'adb-missing' : 'connect-failed');
        return;
      }

      if (isTerminal(session) || checkExpiry(session)) return;

      // Identify all active transports belonging to this physical device via ro.serialno.
      let activeDevices;
      try {
        activeDevices = await discoverDevices(adb);
      } catch {
        if (isTerminal(session) || checkExpiry(session)) return;
        failSession(session, 'connect-failed');
        return;
      }
      if (isTerminal(session) || checkExpiry(session)) return;

      const targetHwSerial = await readHardwareSerial(adb, connectSerial);
      if (isTerminal(session) || checkExpiry(session)) return;

      const confirmedGroupSerials = new Set([connectSerial, tcpSerial]);
      const ambiguousSerials = new Set();
      const hasForeignLease = (serial) => {
        const lease = mgr.get(serial);
        return Boolean(lease && lease.owner !== pairingOwner);
      };

      for (const dev of activeDevices) {
        if (dev.serial === connectSerial) continue;
        const hw = await readHardwareSerial(adb, dev.serial);
        if (isTerminal(session) || checkExpiry(session)) return;
        if (!hw) {
          ambiguousSerials.add(dev.serial);
          if (hasForeignLease(dev.serial)) {
            session.warnings.push('ambiguous-device-identity');
            failSession(session, 'device-busy');
            return;
          }
          session.warnings.push('serial-probe-failed');
          continue;
        }
        if (!targetHwSerial) {
          ambiguousSerials.add(dev.serial);
          if (hasForeignLease(dev.serial)) {
            session.warnings.push('ambiguous-device-identity');
            failSession(session, 'device-busy');
            return;
          }
          continue;
        }
        if (hw === targetHwSerial) {
          confirmedGroupSerials.add(dev.serial);
        }
      }

      if (!targetHwSerial) {
        session.warnings.push('target-serial-probe-failed');
        for (const lease of mgr.list()) {
          if (lease.owner !== pairingOwner) {
            failSession(session, 'device-busy');
            return;
          }
        }
      }

      // Re-verify all ambiguous serials synchronously after all async reads so a
      // foreign lease acquired during a later identity probe cannot slip through.
      for (const serial of ambiguousSerials) {
        if (hasForeignLease(serial)) {
          session.warnings.push('ambiguous-device-identity');
          failSession(session, 'device-busy');
          return;
        }
      }

      if (isTerminal(session) || checkExpiry(session)) return;

      // Atomically acquire pairing:<sessionId> leases for all confirmed and
      // ambiguous candidate serials so no foreign owner can hold or acquire any
      // of them while transport switching is in progress.
      const leaseSerials = [...new Set([...confirmedGroupSerials, ...ambiguousSerials])];
      const leaseTtlMs = Math.max(1000, Math.min(inactivityTtlMs, session.hardExpiresAt - now()));
      try {
        if (typeof mgr.acquireGroup === 'function') {
          mgr.acquireGroup(leaseSerials, pairingOwner, { ttlMs: leaseTtlMs });
        } else {
          const acquired = [];
          try {
            for (const s of leaseSerials) {
              mgr.acquire(s, pairingOwner, { ttlMs: leaseTtlMs });
              acquired.push(s);
            }
          } catch (err) {
            for (const s of acquired) mgr.release(s, pairingOwner);
            throw err;
          }
        }
        session.heldLeases = leaseSerials;
        session.leaseScopeActive = true;
      } catch {
        failSession(session, 'device-busy');
        return;
      }

      const ownsGroupLeases = () => leaseSerials.every((s) => ownsLease(s));
      const abortIfLostLease = () => {
        if (!isTerminal(session) && !checkExpiry(session)) failSession(session, 'device-busy');
      };

      if (!ownsGroupLeases()) {
        abortIfLostLease();
        return;
      }
      transition(session, 'switching-tcp');

      // Switch device to TCP 5555.
      try {
        const tcpOut = await mgr.withDeviceSlot(connectSerial, () => {
          if (!ownsGroupLeases()) return null;
          return runner(adb, ['-s', connectSerial, 'tcpip', String(TCPIP_PORT)], { timeout: 10000, maxBuffer: 64 * 1024 });
        });
        if (tcpOut === null) {
          abortIfLostLease();
          return;
        }
        if (isTerminal(session) || checkExpiry(session)) return;
        const text = String(tcpOut || '');
        if (/\berror\b|cannot|failed/i.test(text)) {
          failSession(session, 'tcpip-switch-failed');
          return;
        }
      } catch {
        if (isTerminal(session) || checkExpiry(session)) return;
        failSession(session, 'tcpip-switch-failed');
        return;
      }

      // Wait up to tcpipTimeoutMs for `adb connect host:5555` + `get-state == device`.
      const deadline = now() + tcpipTimeoutMs;
      let tcpReady = false;
      let aborted = false;
      while (!tcpReady) {
        if (!ownsLease(tcpSerial)) {
          aborted = true;
          break;
        }
        try {
          const connOut = await mgr.withDeviceSlot(tcpSerial, () => {
            if (!ownsLease(tcpSerial)) return null;
            return runner(adb, ['connect', tcpSerial], { timeout: 5000, maxBuffer: 64 * 1024 });
          });
          if (connOut === null) {
            aborted = true;
            break;
          }
          if (parseConnectOutput(connOut.toString('utf8')) === 'connected') {
            const stateOut = await mgr.withDeviceSlot(null, () => {
              if (!ownsLease(tcpSerial)) return null;
              return runner(adb, ['-s', tcpSerial, 'get-state'], { timeout: 5000, maxBuffer: 4096 });
            });
            if (stateOut === null) {
              aborted = true;
              break;
            }
            if (stateOut.toString('utf8').trim() === 'device') {
              tcpReady = true;
              break;
            }
          }
        } catch { /* Retry until deadline. */ }
        if (isTerminal(session) || checkExpiry(session)) {
          aborted = true;
          break;
        }
        if (now() >= deadline) break;
        await sleepCancellable(session, tcpipPollIntervalMs);
      }

      if (aborted || isTerminal(session) || checkExpiry(session)) {
        abortIfLostLease();
        return;
      }
      if (!tcpReady) {
        failSession(session, 'tcpip-switch-failed');
        return;
      }

      // Disconnect temporary TLS connect port and confirmed mDNS alias from the
      // device group so there is no duplicate transport (never disconnect
      // ambiguous serials that might belong to another device).
      for (const serial of confirmedGroupSerials) {
        if (serial === tcpSerial) continue;
        if (serial === connectSerial || /_adb-tls-connect\._tcp/.test(serial)) {
          if (!ownsLease(serial)) {
            abortIfLostLease();
            return;
          }
          try {
            const discOut = await mgr.withDeviceSlot(serial, () => {
              if (!ownsLease(serial)) return null;
              return runner(adb, ['disconnect', serial], { timeout: 5000, maxBuffer: 16 * 1024 });
            });
            if (discOut === null) {
              abortIfLostLease();
              return;
            }
          } catch { /* Best effort cleanup. */ }
        }
      }

      if (!ownsLease(tcpSerial)) {
        abortIfLostLease();
        return;
      }
      transition(session, 'registering');

      // Check existing entries across ALL workspaces to detect foreign-workspace collisions.
      const devices = devicesSvc();
      const existing = devices.store.list().find((d) =>
        d.platform === 'android'
        && d.kind === 'adb-wifi'
        && (adbSerialFor(d) === tcpSerial || (d.host === address && Number(d.port) === TCPIP_PORT)));

      let deviceId;
      if (existing) {
        deviceId = existing.id;
        if (!deviceVisible(existing, session.workspace)) {
          // Paired again from another project: the same entry is shared with this one
          // (pool/personal flags kept) instead of failing or duplicating.
          const scope = shareWithProject(existing, session.workspace);
          if (!scope || !devices.update(existing.id, scope).ok) {
            failSession(session, 'registration-failed');
            return;
          }
        }
        // Update only empty name (never workspace, testPool or personal); facts are refreshed below.
        if (!existing.name || !existing.name.trim()) {
          const model = await readModel(adb, tcpSerial);
          if (!ownsLease(tcpSerial)) {
            abortIfLostLease();
            return;
          }
          if (model) devices.update(existing.id, { name: model });
        }
      } else {
        const model = await readModel(adb, tcpSerial);
        if (!ownsLease(tcpSerial)) {
          abortIfLostLease();
          return;
        }
        if (!session.workspace) {
          failSession(session, 'workspace-required');
          return;
        }
        const created = devices.create({
          name: model || `Android ${address}`,
          platform: 'android',
          kind: 'adb-wifi',
          host: address,
          port: TCPIP_PORT,
          serial: tcpSerial,
          workspace: session.workspace,
          // Pairing here means "test on this phone": join the pool right away.
          // Personal stays on, so agents still need an explicit human release.
          testPool: true,
          personal: true,
        });
        if (!created.ok) {
          failSession(session, 'registration-failed');
          return;
        }
        deviceId = created.device.id;
      }

      if (!ownsLease(tcpSerial)) {
        abortIfLostLease();
        return;
      }

      // Refresh Android facts (auto formFactor).
      try {
        session.device = await fleetSvc().refreshFacts(deviceId, { workspace: session.workspace });
      } catch {
        const stored = devices.store.get(deviceId);
        session.device = stored ? {
          id: stored.id, name: stored.name, host: stored.host, port: stored.port, workspace: stored.workspace, projects: deviceProjects(stored),
          formFactor: stored.formFactor || 'auto', testPool: stored.testPool === true, personal: stored.personal !== false,
          androidFacts: stored.androidFacts || null,
        } : null;
      }

      if (isTerminal(session) || checkExpiry(session)) return;
      transition(session, 'done');
    } catch {
      if (!isTerminal(session) && !checkExpiry(session)) {
        failSession(session, 'internal-error');
      }
    } finally {
      session.leaseScopeActive = false;
      releaseSessionLeases(session);
    }
  }

  async function readModel(adb, serial) {
    try {
      const out = await leaseMgr().withDeviceSlot(null, () =>
        runner(adb, ['-s', serial, 'shell', 'getprop', 'ro.product.model'], { timeout: 5000, maxBuffer: 4096 }));
      return out.toString('utf8').trim().slice(0, 80);
    } catch {
      return '';
    }
  }

  function startQrPolling(session) {
    const startedAt = now();
    let inFlight = false;

    const scheduleNext = () => {
      if (isTerminal(session) || session.state !== 'waiting-scan') return;
      session.pollTimer = setTimer(() => {
        session.pollTimer = null;
        void tick();
      }, qrPollIntervalMs);
    };

    const tick = async () => {
      if (inFlight || isTerminal(session) || session.state !== 'waiting-scan') return;
      if (checkExpiry(session)) return;
      if (now() - startedAt >= qrTimeoutMs) {
        failSession(session, 'qr-timeout');
        return;
      }
      inFlight = true;
      try {
        const out = await leaseMgr().withDeviceSlot(null, () =>
          runner(getAdbPath(), ['mdns', 'services'], { timeout: 5000, maxBuffer: 128 * 1024 }));
        if (isTerminal(session) || session.state !== 'waiting-scan' || checkExpiry(session)) return;
        const services = parseMdnsServices(out.toString('utf8'));
        const match = services.find((s) => s.type === '_adb-tls-pairing._tcp' && s.name === session.qrServiceName);
        if (!match) {
          if (now() - startedAt >= qrTimeoutMs) {
            failSession(session, 'qr-timeout');
          } else {
            scheduleNext();
          }
          return;
        }
        const guard = await checkEndpoint({ host: match.host, port: match.port, ...(lookup ? { lookup } : {}) });
        if (isTerminal(session) || checkExpiry(session)) return;
        if (guard.ok === false) {
          failSession(session, guard.code);
          return;
        }
        if (isAddressBusy(guard.address, session.id)) {
          failSession(session, 'pairing-address-busy');
          return;
        }
        session.address = guard.address;
        session.host = guard.address;
        transition(session, 'pairing');

        const pairRes = await executeAdbPair(session, formatHostPort(guard.address, match.port));
        if (isTerminal(session) || checkExpiry(session)) return;
        if (!pairRes.ok) {
          failSession(session, pairRes.code);
          return;
        }

        const connectPort = await findMdnsConnectPort(guard.address);
        if (isTerminal(session) || checkExpiry(session)) return;
        if (connectPort) {
          await connectAndFinish(session, connectPort);
        } else {
          transition(session, 'paired-needs-connect-port');
        }
      } catch {
        if (!isTerminal(session) && !checkExpiry(session)) {
          if (session.state === 'waiting-scan') {
            if (now() - startedAt >= qrTimeoutMs) failSession(session, 'qr-timeout');
            else scheduleNext();
          } else {
            failSession(session, 'internal-error');
          }
        }
      } finally {
        inFlight = false;
      }
    };

    scheduleNext();
  }

  return {
    /**
     * Creates a new pairing session (`code` or `qr`).
     * @param {{ mode: string, workspace?: string }} params
     */
    async create({ mode, workspace }) {
      if (mode !== 'code' && mode !== 'qr') throw androidError('invalid-pairing-mode', 400);
      const ws = String(workspace || '').trim();
      pruneExpired();
      const activeCount = [...sessions.values()].filter((s) => s.workspace === ws && !isTerminal(s)).length + (pendingCreates.get(ws) || 0);
      if (activeCount >= maxSessionsPerWorkspace) throw androidError('too-many-pairing-sessions', 429);

      const t = now();
      const id = crypto.randomUUID();
      const session = {
        id,
        mode,
        workspace: ws,
        state: mode === 'code' ? 'waiting-input' : 'waiting-scan',
        errorCode: null,
        host: null,
        address: null,
        device: null,
        warnings: [],
        qrServiceName: null,
        secretBuf: null,
        heldLeases: [],
        leaseScopeActive: false,
        pollTimer: null,
        sleepCancel: null,
        busy: false,
        cancelled: false,
        createdAt: t,
        updatedAt: t,
        terminalAt: null,
        hardExpiresAt: t + hardTtlMs,
        expiresAt: Math.min(t + inactivityTtlMs, t + hardTtlMs),
      };

      if (mode === 'qr') {
        pendingCreates.set(ws, (pendingCreates.get(ws) || 0) + 1);
        let mdns;
        try {
          mdns = await checkMdnsAvailable();
        } finally {
          const next = (pendingCreates.get(ws) || 1) - 1;
          if (next <= 0) pendingCreates.delete(ws); else pendingCreates.set(ws, next);
        }
        if (!mdns.ok) {
          const failedAt = now();
          session.state = 'failed';
          session.errorCode = 'mdns-unavailable';
          session.updatedAt = failedAt;
          session.terminalAt = failedAt;
          sessions.set(id, session);
          pruneTerminalCap(ws);
          return { session: publicView(session) };
        }
        const serviceName = `cretli-${randomChars(8, ALNUM_LOWER, randomBytes)}`;
        const password = randomChars(12, ALNUM, randomBytes);
        session.qrServiceName = serviceName;
        session.secretBuf = Buffer.from(password, 'utf8');
        const qrSvg = renderQrSvg(`WIFI:T:ADB;S:${serviceName};P:${password};;`);
        sessions.set(id, session);
        startQrPolling(session);
        return { session: publicView(session), qrSvg };
      }

      sessions.set(id, session);
      return { session: publicView(session) };
    },

    /**
     * Returns the public session state (never includes secret or QR SVG).
     * @param {string} id @param {{ workspace?: string }} [opts]
     */
    get(id, { workspace } = {}) {
      const session = requireSession(id, workspace);
      return publicView(session);
    },

    /**
     * Submits host, pairPort, 6-digit code and optional connectPort in `code` mode.
     * @param {string} id
     * @param {{ host?: unknown, pairPort?: unknown, code?: unknown, connectPort?: unknown }} body
     * @param {{ workspace?: string }} [opts]
     */
    async pair(id, body, { workspace } = {}) {
      const session = requireSession(id, workspace);
      if (session.state === 'expired') throw androidError('pairing-session-expired', 409);
      if (session.busy || session.mode !== 'code' || session.state !== 'waiting-input') throw androidError('invalid-pairing-state', 409);

      const src = body && typeof body === 'object' ? body : {};
      if (typeof src.code !== 'string' || !CODE_RE.test(src.code)) throw androidError('invalid-pairing-code', 400);
      const pairPort = parseStrictPort(src.pairPort);
      if (!pairPort) throw androidError('invalid-port', 400);

      let connectPort = null;
      if (src.connectPort !== undefined && src.connectPort !== null && src.connectPort !== '') {
        connectPort = parseStrictPort(src.connectPort);
        if (!connectPort) throw androidError('invalid-port', 400);
      }

      session.busy = true;
      try {
        const guard = await checkEndpoint({ host: src.host, port: pairPort, ...(lookup ? { lookup } : {}) });
        if (guard.ok === false) throw androidError(guard.code, 400);
        if (isTerminal(session) || checkExpiry(session)) return publicView(session);
        if (isAddressBusy(guard.address, session.id)) throw androidError('pairing-address-busy', 409);

        session.address = guard.address;
        session.host = guard.address;
        session.secretBuf = Buffer.from(src.code, 'utf8');
        transition(session, 'pairing');

        const pairRes = await executeAdbPair(session, formatHostPort(guard.address, pairPort));
        if (isTerminal(session) || checkExpiry(session)) return publicView(session);
        if (!pairRes.ok) {
          failSession(session, pairRes.code);
          return publicView(session);
        }

        let resolvedConnectPort = connectPort;
        if (!resolvedConnectPort) {
          const mdns = await checkMdnsAvailable();
          if (mdns.ok) resolvedConnectPort = await findMdnsConnectPort(guard.address);
        }
        if (isTerminal(session) || checkExpiry(session)) return publicView(session);

        if (!resolvedConnectPort) {
          transition(session, 'paired-needs-connect-port');
          return publicView(session);
        }

        await connectAndFinish(session, resolvedConnectPort);
        return publicView(session);
      } finally {
        session.busy = false;
      }
    },

    /**
     * Continuation after `paired-needs-connect-port`: connects without re-pairing.
     * @param {string} id @param {{ connectPort?: unknown }} body @param {{ workspace?: string }} [opts]
     */
    async connect(id, body, { workspace } = {}) {
      const session = requireSession(id, workspace);
      if (session.state === 'expired') throw androidError('pairing-session-expired', 409);
      if (session.busy || session.state !== 'paired-needs-connect-port') throw androidError('invalid-pairing-state', 409);

      const src = body && typeof body === 'object' ? body : {};
      const connectPort = parseStrictPort(src.connectPort);
      if (!connectPort) throw androidError('invalid-port', 400);

      session.busy = true;
      try {
        touch(session);
        await connectAndFinish(session, connectPort);
        return publicView(session);
      } finally {
        session.busy = false;
      }
    },

    /**
     * Cancels a session, zeroes any secret, stops polling and releases leases.
     * @param {string} id @param {{ workspace?: string }} [opts]
     */
    cancel(id, { workspace } = {}) {
      const session = requireSession(id, workspace);
      session.cancelled = true;
      session.terminalAt = session.terminalAt ?? now();
      clearTimers(session);
      clearSecret(session);
      if (!session.leaseScopeActive) releaseSessionLeases(session);
      sessions.delete(session.id);
      return { ok: true };
    },

    /** Internal test helper to verify secrets are zeroed without exposing them. */
    _hasSecret(id) {
      const s = sessions.get(String(id || ''));
      return Boolean(s && s.secretBuf && s.secretBuf.some((b) => b !== 0));
    },
  };
}

let shared = null;
/** Process-wide pairing service. */
export function getAndroidPairingService() {
  if (!shared) shared = createAndroidPairingService();
  return shared;
}
/** Test hook; null restores a fresh shared service on next use. */
export function setAndroidPairingService(service) { shared = service; }

/**
 * Android fleet = devices discovered by `adb devices -l` joined with the
 * device registry (`data/devices.json`) on the `host:port` serial.
 *
 * - Emulators (`emulator-N`) are always visible and allowed.
 * - Registered Android `adb-wifi` entries visible to the caller's workspace
 *   (global or same workspace) are fleet members; the registry fields
 *   `testPool`, `personal` and `formFactor` drive the access policy.
 * - Any other physical transport (USB, mDNS serial, unregistered or foreign
 *   workspace) is `unregistered` and never driven by an agent or the runner.
 *
 * With `autoLink` every debugging connection of a registered phone also keeps
 * `adb tcpip` on and records its LAN/VPN addresses (see adb-link.js), so
 * "Connect known" can fall back to the VPN address.
 *
 * Timed human-release windows and the `tcpip-lost` marker are process memory
 * only (a restart closes timed windows). Permanent releases are persisted in
 * the device registry (`agentRelease: 'permanent'`) so they survive restarts
 * until the owner explicitly revokes them.
 */

import { adbSerialFor } from '../devices/probe.js';
import { checkEndpoint, isValidPort, vpnHostsOf } from '../devices/endpoint-guard.js';
import { getDevicesService } from '../devices/service.js';
import { resolveFormFactor } from '../devices/store.js';
import { androidError, createAndroidService, EMULATOR_SERIAL, resolveAndroidAdbPath, runAdb, SERIAL } from './adb.js';
import { DEFAULT_TCPIP_PORT, inspectAndEnableTcpip, isStorableAddress, mergeEndpoints, switchAdbMode } from './adb-link.js';
import { classifyDeviceUse } from './device-use.js';
import { getDeviceLeaseManager } from './device-lease.js';
import { getAndroidEmulatorService } from './emulator.js';

export const RELEASE_MIN_MINUTES = 1;
export const RELEASE_MAX_MINUTES = 1440;
export const LINK_INTERVAL_MS = 60 * 1000;
const LINK_CONNECT_ATTEMPTS = 6;

/**
 * Normalizes IPv4, IPv4-mapped IPv6 and IPv6 literals for matching a browser
 * client address against an adb-wifi device host.
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeIp(raw) {
  let value = String(raw || '').trim().toLowerCase();
  if (!value) return '';
  const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(value);
  if (bracketed) value = bracketed[1];
  else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/.test(value)) value = value.slice(0, value.lastIndexOf(':'));
  value = value.replace(/%.*$/, '').replace(/^::ffff:/, '');
  if (value.includes(':')) {
    try {
      const url = new URL(`http://[${value}]/`);
      value = url.hostname.replace(/^\[|\]$/g, '');
    } catch { /* keep trimmed value */ }
  }
  return value;
}

/** Extracts the network host of an adb-wifi row (registered device or `host:port` serial). */
function hostOfRow(row) {
  if (row.device?.host) return normalizeIp(row.device.host);
  if (row.kind === 'emulator') return '';
  const serial = String(row.serial || '');
  const bracketed = /^\[([^\]]+)\]:(\d{1,5})$/.exec(serial);
  if (bracketed) return normalizeIp(bracketed[1]);
  const hostPort = /^([A-Za-z0-9.-]+):(\d{1,5})$/.exec(serial);
  return hostPort ? normalizeIp(hostPort[1]) : '';
}

/** @param {Record<string, any>} device @param {string|undefined} workspace */
const visible = (device, workspace) => !device.workspace || Boolean(workspace && device.workspace === workspace);

/** Hardware identity is independent of the ADB transport address. */
function hardwareSerial(raw) {
  const value = String(raw || '').trim();
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value) && !/^(?:unknown|null|none|0+)$/i.test(value) ? value : '';
}

/** USB uses the hardware serial; wireless debugging embeds it before a random suffix. */
function transportHardwareSerial(serial) {
  if (EMULATOR_SERIAL.test(serial) || serial.includes(':')) return '';
  const mdns = /^adb-(.+)-[^.]+\._adb-tls-connect\._tcp\.?$/.exec(serial);
  if (mdns) return hardwareSerial(mdns[1]);
  return serial.includes('._adb-') ? '' : hardwareSerial(serial);
}

const deviceModel = (row) => row.model && row.model !== row.serial ? row.model.replace(/_/g, ' ').trim().toLowerCase() : '';

/** Model key that ignores separators: adb prints `SM_S938B`, getprop `SM-S938B`, a user types `SM S938B`. */
const looseModel = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** True for a transport that is neither an emulator nor a `host:port` one (USB, mDNS). */
const isAliasTransport = (serial) => !EMULATOR_SERIAL.test(serial) && !serial.includes(':');

/**
 * Parses `adb mdns services` for the `ip:port` of one wireless-debugging service.
 * Lines look like `adb-TESTSERIAL1-Abc123<TAB>_adb-tls-connect._tcp<TAB>192.0.2.5:41234`.
 * @param {string} output @param {string} serial adb transport serial of the mDNS device
 * @returns {string} `host:port` or ''
 */
export function parseMdnsEndpoint(output, serial) {
  const name = String(serial || '').split('._adb-')[0];
  if (!name) return '';
  for (const line of String(output || '').split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 3 || cols[0] !== name || !cols[1].startsWith('_adb-tls-connect._tcp')) continue;
    const endpoint = cols[2];
    if (/^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/.test(endpoint)) return endpoint;
  }
  return '';
}

/** `wm size` / `wm density` print a physical value and optionally an override that wins. */
function lastValue(output, label, re) {
  let value = null;
  for (const line of String(output || '').split(/\r?\n/)) {
    if (!line.includes(label)) continue;
    const m = re.exec(line);
    if (m) value = m;
  }
  return value;
}

/**
 * Parses fixed-argv fact probes into registry `androidFacts`.
 * @param {{ model?: string, serialno?: string, release?: string, sdk?: string, abis?: string, size?: string, density?: string, battery?: string }} raw
 * @param {() => number} [now]
 */
export function parseAndroidFacts(raw, now = Date.now) {
  const trim = (v) => String(v || '').trim();
  const size = lastValue(raw.size, 'size:', /size:\s*(\d+)x(\d+)/);
  const density = lastValue(raw.density, 'density:', /density:\s*(\d+)/);
  const width = size ? Number(size[1]) : null, height = size ? Number(size[2]) : null;
  const dpi = density ? Number(density[1]) : null;
  const smallestWidthDp = width && height && dpi ? Math.round((Math.min(width, height) * 160) / dpi) : null;
  const battery = String(raw.battery || '');
  const level = /\blevel:\s*(\d+)/.exec(battery), status = /\bstatus:\s*(\d+)/.exec(battery);
  const powered = /\b(?:AC|USB|Wireless|Dock) powered:\s*true\b/.test(battery);
  const sdk = Number.parseInt(trim(raw.sdk), 10);
  return {
    model: trim(raw.model).slice(0, 100) || null,
    serialno: hardwareSerial(raw.serialno) || null,
    androidVersion: trim(raw.release).slice(0, 32) || null,
    sdk: Number.isFinite(sdk) ? sdk : null,
    abis: trim(raw.abis).split(',').map((a) => a.trim()).filter(Boolean),
    width, height, density: dpi, smallestWidthDp,
    battery: level ? { level: Math.min(100, Number(level[1])), charging: powered || (status ? status[1] === '2' || status[1] === '5' : false) } : null,
    refreshedAt: new Date(now()).toISOString(),
  };
}

/** `adb connect` reports failures on stdout with exit code 0 on most versions. */
export function parseConnectOutput(output) {
  const text = String(output || '');
  if (/\b(?:already )?connected to\b/i.test(text) && !/failed|unable|cannot/i.test(text)) return 'connected';
  if (/connection refused|\(111\)/i.test(text)) return 'tcpip-lost';
  return 'connect-failed';
}

/**
 * @param {{ devices?: { list: (o: { workspace?: string }) => { devices: any[] }, store: any },
 *   adbService?: { list: () => Promise<Array<{ serial: string, model: string }>> },
 *   runner?: typeof runAdb, getAdbPath?: () => string, classify?: typeof classifyDeviceUse,
 *   leases?: ReturnType<typeof getDeviceLeaseManager>, emulator?: any, lookup?: (h: string) => Promise<string>, now?: () => number,
 *   autoLink?: boolean, linkRetryMs?: number }} [options]
 */
export function createAndroidFleet(options = {}) {
  const devices = () => options.devices || getDevicesService();
  const adbService = options.adbService || createAndroidService();
  const runner = options.runner || runAdb;
  const getAdbPath = options.getAdbPath || resolveAndroidAdbPath;
  const classify = options.classify || classifyDeviceUse;
  const leases = () => options.leases || getDeviceLeaseManager();
  const emulator = () => options.emulator || getAndroidEmulatorService();
  const now = options.now || Date.now;
  /** @type {Map<string, number>} device id -> window end (ms) */
  const releases = new Map();
  /** @type {Map<string, { state: string, at: string }>} device id -> last reconnect outcome */
  const connectState = new Map();
  const autoLink = options.autoLink === true;
  const linkRetryMs = options.linkRetryMs ?? 500;
  /** @type {Map<string, number>} `<id> <serial>` -> last background link */
  const linkedAt = new Map();
  /** @type {Set<Promise<unknown>>} */
  const linking = new Set();

  /** Registered Android Wi-Fi entries visible to `workspace`, keyed by adb serial. */
  function registry(workspace) {
    const map = new Map();
    for (const d of devices().list({ workspace }).devices || []) {
      if (d.platform !== 'android' || d.kind !== 'adb-wifi' || !visible(d, workspace)) continue;
      const serial = adbSerialFor(d);
      if (serial) map.set(serial, d);
    }
    return map;
  }

  /**
   * Workspace folder of a registered Android Wi-Fi entry for `serial` that the
   * caller's workspace cannot see, so agents learn why a known device is
   * `unregistered` for them. Null when no such entry exists.
   * @param {string} serial @param {string|undefined} workspace
   */
  function otherWorkspaceOf(serial, workspace) {
    for (const d of devices().store?.list?.() || []) {
      if (d.platform !== 'android' || d.kind !== 'adb-wifi' || visible(d, workspace)) continue;
      if (adbSerialFor(d) === serial) return String(d.workspace);
    }
    return null;
  }

  /** @param {string} id */
  function releaseUntil(id) {
    const until = releases.get(id);
    if (until && now() >= until) { releases.delete(id); return null; }
    return until || null;
  }

  /** @param {Record<string, any> | null | undefined} entry */
  const isPermanentRelease = (entry) => Boolean(entry && entry.agentRelease === 'permanent');

  /** @param {string} id */
  function hasPermanentRelease(id) {
    const d = devices().store?.get?.(String(id || ''));
    return Boolean(d && d.platform === 'android' && d.kind === 'adb-wifi' && isPermanentRelease(d));
  }

  /** @param {string} id @param {string|undefined} workspace */
  function entryById(id, workspace) {
    const d = devices().store.get(String(id || ''));
    if (!d || d.platform !== 'android' || d.kind !== 'adb-wifi' || !visible(d, workspace)) throw androidError('device-not-found', 404);
    return d;
  }

  const profile = (d) => ({
    id: d.id, name: d.name, host: d.host, port: d.port, workspace: d.workspace,
    formFactor: d.formFactor || 'auto', resolvedFormFactor: resolveFormFactor(d),
    testPool: d.testPool === true, personal: d.personal !== false, usedByMe: d.usedByMe === true,
    androidFacts: d.androidFacts || null,
    autoTcpip: d.autoTcpip !== false,
    adbTcpPort: d.adbTcpPort || null,
    adbEndpoints: d.adbEndpoints || [],
  });

  /**
   * Collapse display aliases only. Authorization still resolves the original
   * registered host:port; USB/mDNS aliases never gain registry membership.
   */
  async function duplicateTransports(discovered, reg) {
    const registered = discovered.filter((row) => reg.has(row.serial));
    const unregistered = discovered.filter((row) => !reg.has(row.serial) && !EMULATOR_SERIAL.test(row.serial));
    const identities = new Map(discovered.map((row) => [row.serial,
      hardwareSerial(reg.get(row.serial)?.androidFacts?.serialno) || transportHardwareSerial(row.serial)]));
    const probes = new Set();
    for (const row of unregistered) {
      for (const member of registered) {
        if (!deviceModel(row) || deviceModel(row) !== deviceModel(member)) continue;
        // Known different serials are evidence of two phones, regardless of model.
        if (identities.get(row.serial) && identities.get(member.serial)) continue;
        if (!identities.get(row.serial)) probes.add(row.serial);
        if (!identities.get(member.serial)) probes.add(member.serial);
      }
    }
    // Only possible duplicates need a lightweight getprop, never dumpsys or a
    // full facts refresh. Failures leave identity unknown and the fleet usable.
    await Promise.all([...probes].map(async (serial) => {
      if (!SERIAL.test(serial)) return;
      try {
        const output = await leases().withDeviceSlot(null, () => runner(getAdbPath(), ['-s', serial, 'shell', 'getprop', 'ro.serialno'], { timeout: 2000, maxBuffer: 1024 }));
        identities.set(serial, hardwareSerial(output.toString('utf8')));
      } catch { /* Missing identity is handled conservatively below. */ }
    }));
    const duplicates = new Set();
    for (const row of unregistered) {
      const identity = identities.get(row.serial);
      if (identity && registered.some((member) => identities.get(member.serial) === identity)) {
        duplicates.add(row.serial);
        continue;
      }
      const model = deviceModel(row);
      const matches = registered.filter((member) => model && deviceModel(member) === model);
      // The model fallback is limited to one possible USB/mDNS alias of one
      // connected Wi-Fi member. Ambiguous groups and known mismatches stay visible.
      if (matches.length !== 1 || unregistered.filter((other) => deviceModel(other) === model).length !== 1
        || row.serial.includes(':')) continue;
      if (!identity || !identities.get(matches[0].serial)) duplicates.add(row.serial);
    }
    return duplicates;
  }

  /**
   * Offline registered members a live USB/mDNS transport could be the same phone as.
   * A known hardware serial decides; otherwise the model must match (separators
   * ignored). Two known different serials are never a match.
   * @param {{ serial: string, model: string }} row @param {Map<string, any>} reg @param {Set<string>} connected
   */
  function offlineCandidates(row, reg, connected) {
    const rowSerial = transportHardwareSerial(row.serial);
    const rowModel = looseModel(row.model);
    const out = [];
    for (const [serial, entry] of reg) {
      if (connected.has(serial)) continue;
      const known = hardwareSerial(entry.androidFacts?.serialno);
      if (known && rowSerial) { if (known === rowSerial) out.push(entry); continue; }
      const model = looseModel(entry.androidFacts?.model || entry.name);
      if (rowModel && model && rowModel === model) out.push(entry);
    }
    return out;
  }

  /** `adb connect` to a guarded address; adbd may still be restarting after `tcpip`. */
  async function connectEndpoint(entry, host, port, attempts = 1) {
    const guard = await checkEndpoint({ host, port, trustedVpnHosts: vpnHostsOf(entry), ...(options.lookup ? { lookup: options.lookup } : {}) });
    if (guard.ok === false) return { target: `${host}:${port}`, state: guard.code };
    const target = guard.address.includes(':') ? `[${guard.address}]:${port}` : `${guard.address}:${port}`;
    let state = 'connect-failed';
    for (let i = 0; i < attempts; i++) {
      if (i) await new Promise((resolve) => setTimeout(resolve, linkRetryMs));
      try { state = parseConnectOutput((await runner(getAdbPath(), ['connect', target], { timeout: 10000, maxBuffer: 64 * 1024 })).toString('utf8')); }
      catch (err) { state = /** @type {any} */ (err)?.code === 'adb-missing' ? 'adb-missing' : 'connect-failed'; }
      if (state === 'connected') break;
    }
    return { target, state };
  }

  /** The adb serial of the phone behind a transport, '' when it cannot be read. */
  async function readSerialNo(serial) {
    try {
      return hardwareSerial((await leases().withDeviceSlot(null, () => runner(getAdbPath(), ['-s', serial, 'shell', 'getprop', 'ro.serialno'], { timeout: 5000, maxBuffer: 1024 }))).toString('utf8'));
    } catch { return ''; }
  }

  /**
   * Points an entry at another endpoint of the same phone. Refused while either
   * address is leased or belongs to a different entry.
   */
  function repoint(entry, host, port) {
    const target = `${host}:${port}`;
    const current = adbSerialFor(entry);
    if (current === target) return entry;
    if (leases().get(target) || (current && leases().get(current))) return entry;
    const clash = (devices().store.list() || []).some((d) => d.id !== entry.id && d.platform === 'android' && d.kind === 'adb-wifi' && d.host === host && Number(d.port) === port);
    if (clash) return entry;
    const updated = devices().update(entry.id, { host, port, serial: target });
    return updated.ok ? updated.device : entry;
  }

  /**
   * Records TCP port and addresses of `entry` over its live transport `serial`.
   * When the registered address is not connected, the entry follows the one that
   * works (this transport, or a LAN/VPN address of the same phone).
   * @param {Record<string, any>} entry @param {string} serial
   */
  async function linkEntry(entry, serial, { enable = entry.autoTcpip !== false } = {}) {
    const current = adbSerialFor(entry);
    const known = hardwareSerial(entry.androidFacts?.serialno);
    // A transport other than the registered one proves nothing without a hardware serial match.
    if (serial !== current && !known) return null;
    const info = await inspectAndEnableTcpip({ serial, aliases: current ? [current] : [], expectedSerialNo: known, enable, runner, adbPath: getAdbPath(), leases: leases() });
    const tcp = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/.exec(serial);
    const at = new Date(now()).toISOString();
    // With TCP ADB left off the addresses are still worth keeping for later.
    const port = info.port || DEFAULT_TCPIP_PORT;
    const endpoints = mergeEndpoints(entry.adbEndpoints, info.addresses, { port, connectedHost: tcp?.[1] || '', at });
    // The address that works right now is worth keeping even when the phone does not list it (routed VPN).
    if (tcp && Number(tcp[2]) === info.port && !endpoints.some((e) => e.host === tcp[1])) {
      endpoints.unshift({ host: tcp[1], port: info.port, via: info.addresses.length ? 'vpn' : 'lan', lastConnectedAt: at });
    }
    devices().store.setAdbLink(entry.id, { port: info.port, endpoints });
    // Without a stored hardware serial there is nothing to verify a VPN address against later.
    if (!known && serial === current && hardwareSerial(info.serialno)) devices().store.setAndroidFacts(entry.id, { ...entry.androidFacts, serialno: info.serialno });
    if (!info.port) return info;
    const live = await adbService.list();
    if (!info.switched && live.some((d) => d.serial === adbSerialFor(entry))) return info;
    let fresh = devices().store.get(entry.id);
    // Candidates for the registered address: the transport in use, then the stored ones.
    const candidates = [...(tcp && Number(tcp[2]) === info.port ? [tcp[1]] : []), ...(fresh.host ? [fresh.host] : []), ...endpoints.map((e) => e.host)];
    const tryCandidates = async (attempts) => {
      let refused = false;
      for (const host of new Set(candidates)) {
        const attempt = await connectEndpoint(fresh, host, info.port, attempts);
        if (attempt.state !== 'connected') {
          refused ||= attempt.state === 'tcpip-lost';
          continue;
        }
        if (attempt.target !== serial && (!hardwareSerial(info.serialno) || await readSerialNo(attempt.target) !== info.serialno)) {
          await runner(getAdbPath(), ['disconnect', attempt.target], { timeout: 5000, maxBuffer: 16 * 1024 }).catch(() => {});
          continue;
        }
        fresh = repoint(fresh, host, info.port);
        connectState.set(fresh.id, { state: 'connected', at });
        devices().store.setAdbLink(fresh.id, { port: info.port, endpoints: mergeEndpoints(fresh.adbEndpoints, [], { port: info.port, connectedHost: host, at }) });
        return { connected: true, refused };
      }
      return { connected: false, refused };
    };
    const first = await tryCandidates(info.switched ? LINK_CONNECT_ATTEMPTS : 1);
    // The phone can report a TCP port while adbd no longer listens on it: switch it on again.
    if (!first.connected && first.refused && enable && !info.switched) {
      await switchAdbMode({ serial, aliases: current ? [current] : [], args: ['tcpip', String(info.port)], runner, adbPath: getAdbPath(), leases: leases() });
      await tryCandidates(LINK_CONNECT_ATTEMPTS);
    }
    return info;
  }

  /** Throttled, non-blocking variant used by fleet polling. */
  function linkInBackground(entry, serial) {
    const key = `${entry.id} ${serial}`;
    if (now() - (linkedAt.get(key) ?? -Infinity) < LINK_INTERVAL_MS) return;
    linkedAt.set(key, now());
    const job = linkEntry(entry, serial).catch(() => { /* Best effort: a busy or flaky phone is retried later. */ });
    linking.add(job);
    void job.finally(() => linking.delete(job));
  }

  /** @param {Array<Record<string, any>>} rows @param {Map<string, any>} reg */
  function linkConnected(rows, reg) {
    const offline = rows.filter((r) => r.kind === 'registered' && !r.connected);
    for (const row of rows) {
      if (row.kind === 'registered' && row.connected) linkInBackground(reg.get(row.serial), row.serial);
      else if (row.liveAlias) linkInBackground(reg.get(row.serial), row.liveAlias.serial);
    }
    // A manual `adb connect` to another address of an offline phone.
    for (const row of rows) {
      if (row.kind !== 'unregistered' || !row.connected || row.otherWorkspace) continue;
      const host = hostOfRow(row);
      if (!host) continue;
      for (const other of offline) {
        const entry = reg.get(other.serial);
        if (!entry) continue;
        // A new (for example VPN) address: the model picks candidates, linkEntry requires the hardware serial.
        const sameModel = looseModel(row.model) && looseModel(row.model) === looseModel(entry.androidFacts?.model || entry.name);
        if (sameModel || entry.adbEndpoints?.some((e) => e.host === host)) linkInBackground(entry, row.serial);
      }
    }
  }

  /** Registers a phone connected over USB or mDNS at its LAN address. */
  async function adoptAlias(serial, workspace) {
    const found = (await adbService.list()).find((d) => d.serial === serial);
    if (!found) throw androidError('device-not-active', 409);
    const info = await inspectAndEnableTcpip({ serial, runner, adbPath: getAdbPath(), leases: leases() });
    const serialno = hardwareSerial(info.serialno);
    const endpoints = mergeEndpoints([], info.addresses, { port: info.port, at: new Date(now()).toISOString() });
    if (!serialno || !endpoints.length) throw androidError('endpoint-unknown', 409);
    for (const endpoint of [...endpoints].sort((a, b) => Number(a.via === 'vpn') - Number(b.via === 'vpn'))) {
      const attempt = await connectEndpoint({ adbEndpoints: endpoints }, endpoint.host, info.port, info.switched ? LINK_CONNECT_ATTEMPTS : 1);
      if (attempt.state !== 'connected' || await readSerialNo(attempt.target) !== serialno) continue;
      const result = await fleet.adopt(attempt.target, { workspace });
      devices().store.setAdbLink(result.device.id, { port: info.port, endpoints });
      return { ...result, device: profile(devices().store.get(result.device.id)) };
    }
    throw androidError('connect-failed', 409);
  }

  const fleet = {
    /** Resolves when background address recording is done (tests). */
    settled: () => Promise.all([...linking]),

    /**
     * Resolves a serial for the access policy. Registry membership honours
     * the workspace filter, so an entry of another workspace is `unregistered`.
     * @param {string} serial @param {{ workspace?: string }} [opts]
     */
    resolve(serial, { workspace } = {}) {
      if (typeof serial !== 'string' || !SERIAL.test(serial)) throw androidError('invalid-serial', 400);
      if (EMULATOR_SERIAL.test(serial)) {
        const access = emulator()?.checkProjectAccess?.(serial, { workspace });
        if (access && !access.allowed) return { kind: 'forbidden-emulator', serial, reason: access.reason };
        return { kind: 'emulator', serial };
      }
      const entry = registry(workspace).get(serial);
      if (!entry) {
        const otherWorkspace = otherWorkspaceOf(serial, workspace);
        return otherWorkspace ? { kind: 'unregistered', serial, otherWorkspace } : { kind: 'unregistered', serial };
      }
      const permanent = isPermanentRelease(entry);
      return { kind: 'registered', serial, entry, releaseUntil: permanent ? null : releaseUntil(entry.id), releasePermanent: permanent };
    },

    /**
     * One-click "use this device here" for a connected `host:port` transport
     * the workspace cannot see. An entry of another workspace becomes global
     * (one device, every project; pool/personal flags kept, so agents still
     * need a human-release window). An unknown transport is registered in
     * this workspace as a personal pool device named after its model.
     * Only the REST owner route calls this; there is no MCP path.
     * @param {string} serial @param {{ workspace?: string }} [opts]
     */
    async adopt(serial, { workspace } = {}) {
      if (typeof serial !== 'string' || !SERIAL.test(serial)) throw androidError('invalid-serial', 400);
      const target = fleet.resolve(serial, { workspace });
      if (target.kind === 'registered') return { device: profile(target.entry), adopted: 'already' };
      if (autoLink && target.kind === 'unregistered' && isAliasTransport(serial)) return adoptAlias(serial, workspace);
      const m = /^([A-Za-z0-9.-]+):(\d{1,5})$/.exec(serial);
      if (target.kind !== 'unregistered' || !m) throw androidError('device-not-registrable', 400);
      // The same phone at another address updates its entry instead of creating a duplicate.
      const phone = autoLink ? await readSerialNo(serial) : '';
      const owned = phone && [...registry(workspace).values()].find((d) => hardwareSerial(d.androidFacts?.serialno) === phone);
      if (owned) {
        await linkEntry(owned, serial);
        return { device: profile(devices().store.get(owned.id)), adopted: 'already' };
      }
      const host = m[1], port = Number(m[2]);
      const svc = devices();
      const foreign = (svc.store.list() || []).find((d) => d.platform === 'android' && d.kind === 'adb-wifi' && adbSerialFor(d) === serial);
      if (foreign) {
        const r = svc.update(foreign.id, { workspace: '' });
        if (!r.ok) throw androidError('registration-failed', 400);
        return { device: profile(r.device), adopted: 'global' };
      }
      const found = (await adbService.list()).find((d) => d.serial === serial);
      if (!found) throw androidError('device-not-active', 409);
      const created = svc.create({ name: String(found.model || `Android ${host}`).slice(0, 80), platform: 'android', kind: 'adb-wifi', host, port, serial, workspace: workspace || '', testPool: true, personal: true });
      if (!created.ok) throw androidError('registration-failed', 400);
      try { return { device: await fleet.refreshFacts(created.device.id, { workspace }), adopted: 'created' }; }
      catch { return { device: profile(created.device), adopted: 'created' }; }
    },

    /**
     * Owner action "update address": points a registered (offline) entry at the
     * `host:port` a live USB/mDNS transport of the same phone currently uses, then
     * connects it. Authorization stays tied to the registry entry; the alias gets no
     * rights of its own. Only the REST owner route calls this; there is no MCP path.
     * @param {string} id registry id @param {string} aliasSerial live mDNS/USB serial
     * @param {{ workspace?: string }} [opts]
     */
    async rebind(id, aliasSerial, { workspace } = {}) {
      if (typeof aliasSerial !== 'string' || !SERIAL.test(aliasSerial) || !isAliasTransport(aliasSerial)) throw androidError('invalid-serial', 400);
      const entry = entryById(id, workspace);
      const discovered = await adbService.list();
      const live = discovered.find((d) => d.serial === aliasSerial);
      if (!live) throw androidError('device-not-active', 409);
      if (registry(workspace).has(aliasSerial)) throw androidError('device-not-registrable', 400);
      const current = adbSerialFor(entry);
      if (current && discovered.some((d) => d.serial === current)) throw androidError('device-already-online', 409);
      const known = hardwareSerial(entry.androidFacts?.serialno);
      const aliasSerialNo = transportHardwareSerial(aliasSerial);
      if (known && aliasSerialNo && known !== aliasSerialNo) throw androidError('device-mismatch', 409);
      if (!(known && aliasSerialNo) && looseModel(live.model) !== looseModel(entry.androidFacts?.model || entry.name)) throw androidError('device-mismatch', 409);
      const adb = getAdbPath();
      let services = '';
      try { services = (await runner(adb, ['mdns', 'services'], { timeout: 5000, maxBuffer: 64 * 1024 })).toString('utf8'); }
      catch { throw androidError('endpoint-unknown', 409); }
      const endpoint = parseMdnsEndpoint(services, aliasSerial);
      if (!endpoint) throw androidError('endpoint-unknown', 409);
      const [host, portText] = endpoint.split(':');
      const port = Number(portText);
      const guard = await checkEndpoint({ host, port, ...(options.lookup ? { lookup: options.lookup } : {}) });
      if (guard.ok === false) throw androidError(guard.code || 'endpoint-rejected', 400);
      const clash = (devices().store.list() || []).find((d) => d.id !== entry.id && d.platform === 'android' && d.kind === 'adb-wifi' && d.host === host && Number(d.port) === port);
      if (clash) throw androidError('endpoint-in-use', 409);
      const updated = devices().update(entry.id, { host, port, serial: endpoint });
      if (!updated.ok) throw androidError('registration-failed', 400);
      let state;
      try { state = parseConnectOutput((await runner(adb, ['connect', endpoint], { timeout: 10000, maxBuffer: 64 * 1024 })).toString('utf8')); }
      catch { state = 'connect-failed'; }
      connectState.set(entry.id, { state, at: new Date(now()).toISOString() });
      let device = profile(updated.device);
      if (state === 'connected') { try { device = await fleet.refreshFacts(entry.id, { workspace }); } catch { /* facts are best effort */ } }
      if (autoLink && state === 'connected') {
        await linkEntry(devices().store.get(entry.id), endpoint).catch(() => {});
        device = profile(devices().store.get(entry.id));
      }
      return { device, endpoint, state };
    },

    /**
     * Lease-holder check shared by every removal path (owner REST and the consent-gated MCP
     * tool). Re-evaluated on each call, so a lease taken after a consent card was raised still
     * blocks the deletion. Besides the stored `host:port` transport it covers USB/mDNS alias
     * serials of the same phone: a known hardware serial must match; when the entry has no
     * known hardware serial any live alias lease blocks (conservative, never a silent delete).
     * @param {Record<string, any>} entry
     */
    assertRemovable(entry) {
      const serial = adbSerialFor(entry);
      if (serial && leases().get(serial)) throw androidError('device-busy', 409);
      const known = hardwareSerial(entry.androidFacts?.serialno);
      for (const lease of leases().list?.() || []) {
        if (!lease || lease.serial === serial || !isAliasTransport(lease.serial)) continue;
        const aliasSerialNo = transportHardwareSerial(lease.serial);
        if (!known || !aliasSerialNo || known === aliasSerialNo) throw androidError('device-busy', 409);
      }
    },

    /**
     * Read-only description of a removable entry for a consent card. Throws the same
     * `device-not-found` / `device-busy` codes as `remove`, without deleting anything.
     * @param {string} id
     * @param {{ workspace?: string }} [opts]
     */
    inspectRemovable(id, { workspace } = {}) {
      const entry = entryById(id, workspace);
      fleet.assertRemovable(entry);
      return { id: entry.id, name: entry.name, host: entry.host, port: entry.port, serial: adbSerialFor(entry) || '', workspace: entry.workspace || '' };
    },

    /**
     * Merges two entries of one phone (same hardware serial, or the same
     * `host:port`). The older entry survives with its settings, gains the other
     * one's addresses and takes the address that is connected right now.
     * @param {string} id @param {string} otherId
     * @param {{ workspace?: string }} [opts]
     */
    async merge(id, otherId, { workspace } = {}) {
      if (id === otherId) throw androidError('invalid-input', 400);
      const [keep, drop] = [entryById(id, workspace), entryById(otherId, workspace)]
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
      const serials = [keep, drop].map((d) => hardwareSerial(d.androidFacts?.serialno));
      const samePhone = serials[0] && serials[1] ? serials[0] === serials[1] : adbSerialFor(keep) === adbSerialFor(drop);
      if (!samePhone) throw androidError('device-mismatch', 409);
      fleet.assertRemovable(drop);
      const live = new Set((await adbService.list()).map((d) => d.serial));
      const own = (d) => [
        ...(d.adbEndpoints || []),
        ...(d.host && !(d.adbEndpoints || []).some((e) => e.host === d.host) ? [{ host: d.host, port: d.port, via: 'lan', lastConnectedAt: null }] : []),
      ];
      const byHost = new Map();
      for (const endpoint of [...own(keep), ...own(drop)]) {
        const seen = byHost.get(endpoint.host);
        if (!seen || String(endpoint.lastConnectedAt || '') > String(seen.lastConnectedAt || '')) byHost.set(endpoint.host, endpoint);
      }
      const primary = [keep, drop].find((d) => live.has(adbSerialFor(d))) || keep;
      const { host, port } = primary;
      if (!devices().store.remove(drop.id)) throw androidError('device-not-found', 404);
      releases.delete(drop.id);
      connectState.delete(drop.id);
      const updated = devices().update(keep.id, {
        host, port, serial: `${host}:${port}`,
        usedByMe: keep.usedByMe === true || drop.usedByMe === true,
        workspace: keep.workspace === drop.workspace ? keep.workspace : '',
      });
      if (!updated.ok) throw androidError('registration-failed', 400);
      if (!serials[0] && serials[1]) devices().store.setAndroidFacts(keep.id, { ...keep.androidFacts, serialno: serials[1] });
      devices().store.setAdbLink(keep.id, { port: primary.adbTcpPort || keep.adbTcpPort || drop.adbTcpPort, endpoints: [...byHost.values()] });
      return { device: profile(devices().store.get(keep.id)), removedId: drop.id };
    },

    /**
     * Removes a visible registry entry after its active transport (and alias) leases end.
     * @param {string} id
     * @param {{ workspace?: string }} [opts]
     */
    remove(id, { workspace } = {}) {
      const entry = entryById(id, workspace);
      fleet.assertRemovable(entry);
      if (!devices().store.remove(entry.id)) throw androidError('device-not-found', 404);
      releases.delete(entry.id);
      connectState.delete(entry.id);
      return { id: entry.id };
    },

    /** True while a timed or permanent human-release is active for the registry id. */
    isReleased: (id) => hasPermanentRelease(id) || releaseUntil(id) !== null,

    /**
     * Opens a timed (minutes 1-1440) or permanent (`permanent: true`) human
     * release. Permanent releases are persisted in the device registry; timed
     * windows live only in process memory. Only the REST owner route calls this;
     * there is no MCP path.
     * @param {string} id
     * @param {number | { permanent?: boolean, minutes?: number, workspace?: string } | null | undefined} minutesOrOpts
     * @param {{ workspace?: string, permanent?: boolean }} [opts]
     */
    openRelease(id, minutesOrOpts, opts = {}) {
      const input = minutesOrOpts && typeof minutesOrOpts === 'object' ? minutesOrOpts : null;
      const workspace = opts?.workspace ?? input?.workspace;
      const permanent = opts?.permanent === true || input?.permanent === true;
      const minutes = input ? input.minutes : (typeof minutesOrOpts === 'number' ? minutesOrOpts : undefined);
      const d = entryById(id, workspace);
      if (permanent) {
        releases.delete(d.id);
        if (!devices().store.setAgentRelease(d.id, 'permanent')) throw androidError('release-persist-failed', 500);
        return { id: d.id, releaseUntil: null, releasePermanent: true };
      }
      if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < RELEASE_MIN_MINUTES || minutes > RELEASE_MAX_MINUTES) throw androidError('invalid-release-minutes', 400);
      if (isPermanentRelease(d) && !devices().store.setAgentRelease(d.id, null)) throw androidError('release-persist-failed', 500);
      const until = now() + minutes * 60 * 1000;
      releases.set(d.id, until);
      return { id: d.id, releaseUntil: new Date(until).toISOString(), releasePermanent: false };
    },

    /** Closes any timed or permanent release immediately ("take back now"). @param {string} id @param {{ workspace?: string }} [opts] */
    closeRelease(id, { workspace } = {}) {
      const d = entryById(id, workspace);
      releases.delete(d.id);
      if (isPermanentRelease(d) && !devices().store.setAgentRelease(d.id, null)) throw androidError('release-persist-failed', 500);
      return { id: d.id, releaseUntil: null, releasePermanent: false };
    },

    /**
     * Fleet view: discovered transports joined with the registry, plus
     * offline registry members. `classifyUse` probes connected pool members.
     * When `clientIp` matches an adb-wifi host, the row gets `isClient: true`.
     * @param {{ workspace?: string, classifyUse?: boolean, clientIp?: string | null }} [opts]
     */
    async list({ workspace, classifyUse = false, clientIp } = {}) {
      const discovered = await adbService.list();
      const reg = registry(workspace);
      const duplicates = await duplicateTransports(discovered, reg);
      const seen = new Set();
      const rows = [];
      const normalizedClient = normalizeIp(clientIp);
      for (const { serial, model } of discovered) {
        if (duplicates.has(serial)) continue;
        if (EMULATOR_SERIAL.test(serial)) {
          const access = emulator()?.checkProjectAccess?.(serial, { workspace });
          if (access && !access.allowed) continue;
        }
        seen.add(serial);
        const entry = reg.get(serial);
        const kind = EMULATOR_SERIAL.test(serial) ? 'emulator' : entry ? 'registered' : 'unregistered';
        const otherWorkspace = kind === 'unregistered' ? otherWorkspaceOf(serial, workspace) : null;
        rows.push({ serial, model, connected: true, kind, state: 'connected', ...(entry ? { device: profile(entry) } : {}), ...(otherWorkspace ? { otherWorkspace } : {}) });
      }
      for (const [serial, entry] of reg) {
        if (seen.has(serial)) continue;
        rows.push({ serial, model: entry.androidFacts?.model || entry.name, connected: false, kind: 'registered', state: connectState.get(entry.id)?.state === 'tcpip-lost' ? 'tcpip-lost' : 'offline', device: profile(entry) });
      }
      // A live USB/mDNS transport of a phone whose registered entry went offline (its
      // wireless-debugging address changed) is shown on that entry instead of as a second,
      // unusable "unregistered" card. Display only: authorization still follows host:port.
      const unmatched = rows.filter((r) => r.kind === 'unregistered' && r.connected && isAliasTransport(r.serial) && !r.otherWorkspace);
      const offlineRows = new Map(rows.filter((r) => r.kind === 'registered' && !r.connected).map((r) => [r.device.id, r]));
      const claimed = new Map();
      const pending = new Map();
      for (const row of unmatched) {
        const candidates = offlineCandidates(row, reg, seen).filter((entry) => offlineRows.has(entry.id));
        if (candidates.length === 1) {
          const list = claimed.get(candidates[0].id) || [];
          list.push(row);
          claimed.set(candidates[0].id, list);
        } else if (candidates.length > 1) pending.set(row.serial, candidates.map((entry) => entry.id));
      }
      for (const [id, aliasRows] of claimed) {
        // Two live transports for one offline entry stay visible: the owner picks.
        if (aliasRows.length !== 1) { for (const row of aliasRows) pending.set(row.serial, [id]); continue; }
        offlineRows.get(id).liveAlias = { serial: aliasRows[0].serial, model: aliasRows[0].model };
        rows.splice(rows.indexOf(aliasRows[0]), 1);
      }
      for (const row of rows) if (pending.has(row.serial)) row.candidates = pending.get(row.serial);
      for (const row of rows) {
        row.lease = leases().get(row.serial);
        const rowHost = hostOfRow(row);
        row.isClient = Boolean(normalizedClient && rowHost && rowHost === normalizedClient);
        if (row.device) {
          const entry = reg.get(row.serial);
          const permanent = isPermanentRelease(entry);
          const until = permanent ? null : releaseUntil(row.device.id);
          row.releaseUntil = until ? new Date(until).toISOString() : null;
          row.releasePermanent = permanent;
        }
      }
      if (classifyUse) {
        await Promise.all(rows.filter((r) => r.connected && r.kind === 'registered' && r.device.testPool)
          .map(async (r) => { r.use = await classify(r.serial, { runner, getAdbPath }); }));
      }
      if (autoLink) linkConnected(rows, reg);
      return rows;
    },

    /**
     * Refreshes `androidFacts` with fixed argv (`getprop`, `wm`, `dumpsys battery`).
     * @param {string} id
     * @param {{ workspace?: string }} [opts]
     */
    async refreshFacts(id, { workspace } = {}) {
      const d = entryById(id, workspace);
      const serial = adbSerialFor(d);
      if (!serial) throw androidError('invalid-serial', 400);
      if (!(await adbService.list()).some((x) => x.serial === serial)) throw androidError('device-not-active', 409);
      const adb = getAdbPath();
      const shell = async (...args) => (await runner(adb, ['-s', serial, 'shell', ...args], { timeout: 8000, maxBuffer: 256 * 1024 })).toString('utf8');
      const [model, serialno, release, sdk, abis, size, density, battery] = await Promise.all([
        shell('getprop', 'ro.product.model'),
        shell('getprop', 'ro.serialno').catch(() => ''),
        shell('getprop', 'ro.build.version.release'),
        shell('getprop', 'ro.build.version.sdk'),
        shell('getprop', 'ro.product.cpu.abilist'),
        shell('wm', 'size'),
        shell('wm', 'density'),
        shell('dumpsys', 'battery'),
      ]);
      const facts = parseAndroidFacts({ model, serialno, release, sdk, abis, size, density, battery }, now);
      devices().store.setAndroidFacts(d.id, facts);
      if (autoLink) await linkEntry(devices().store.get(d.id), serial).catch(() => {});
      return profile(devices().store.get(d.id));
    },

    /**
     * "Connect known": connects every pool member of the workspace (see
     * `connectEntry`). Reconnect never pairs or handles pairing codes.
     * @param {{ workspace?: string }} [opts]
     */
    async reconnect({ workspace } = {}) {
      const results = [];
      for (const entry of reg(workspace)) results.push(await connectEntry(entry));
      return results;
    },

    /** Connects one visible entry. @param {string} id @param {{ workspace?: string }} [opts] */
    async connect(id, { workspace } = {}) {
      return connectEntry(entryById(id, workspace));
    },

    /**
     * Owner switch of TCP ADB. On: `adb tcpip` and record the addresses, also
     * when automatic switching is off. Off: `adb usb`, and automatic switching
     * is turned off so the next connection does not undo it.
     * @param {string} id @param {boolean} enabled @param {{ workspace?: string }} [opts]
     */
    async setTcpip(id, enabled, { workspace } = {}) {
      const entry = entryById(id, workspace);
      const serial = await liveTransport(entry);
      if (enabled) {
        await linkEntry(entry, serial, { enable: true });
      } else {
        const current = adbSerialFor(entry);
        await switchAdbMode({ serial, aliases: current ? [current] : [], args: ['usb'], runner, adbPath: getAdbPath(), leases: leases() });
        devices().update(entry.id, { autoTcpip: false });
        devices().store.setAdbLink(entry.id, { port: null, endpoints: entry.adbEndpoints });
      }
      return { device: profile(devices().store.get(entry.id)) };
    },

    /**
     * Owner-typed address of the phone (for a VPN the phone does not report).
     * It is only ever used after the hardware serial behind it matches.
     * @param {string} id @param {{ host?: unknown, port?: unknown }} input @param {{ workspace?: string }} [opts]
     */
    async addEndpoint(id, { host, port } = {}, { workspace } = {}) {
      const entry = entryById(id, workspace);
      const address = String(host || '').trim();
      const portNumber = port === undefined || port === '' ? entry.adbTcpPort || DEFAULT_TCPIP_PORT : Number(port);
      if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(address) || !isValidPort(portNumber)) throw androidError('invalid-host', 400);
      if (!isStorableAddress({ host: address, via: 'vpn' })) throw androidError('endpoint-not-private', 400);
      const others = (entry.adbEndpoints || []).filter((e) => e.host !== address);
      if (others.length >= 8) throw androidError('endpoint-limit', 409);
      devices().store.setAdbLink(entry.id, { port: entry.adbTcpPort, endpoints: [...others, { host: address, port: portNumber, via: 'vpn', lastConnectedAt: null }] });
      return { device: profile(devices().store.get(entry.id)) };
    },

    /** Forgets one stored address. @param {string} id @param {string} host @param {{ workspace?: string }} [opts] */
    removeEndpoint(id, host, { workspace } = {}) {
      const entry = entryById(id, workspace);
      devices().store.setAdbLink(entry.id, { port: entry.adbTcpPort, endpoints: (entry.adbEndpoints || []).filter((e) => e.host !== host) });
      return { device: profile(devices().store.get(entry.id)) };
    },

    /**
     * Registers or updates a device whose TCP ADB (e.g. `tcpip:5555`) was enabled
     * by the mobile USB ADB helper, attempts `adb connect`, and stores its endpoint
     * so `android_connect` and the Android panel can use it immediately.
     * Owner browser session + CSRF + workspace scope only; no MCP path.
     * @param {{ host?: unknown, port?: unknown, name?: unknown, serialno?: unknown }} input
     * @param {{ workspace?: string }} [opts]
     */
    async registerTcpip({ host, port, name, serialno } = {}, { workspace } = {}) {
      const address = String(host || '').trim();
      const portNumber = port === undefined || port === null || port === '' ? DEFAULT_TCPIP_PORT : Number(port);
      if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(address) || !isValidPort(portNumber)) throw androidError('invalid-host', 400);
      const guard = await checkEndpoint({ host: address, port: portNumber, ...(options.lookup ? { lookup: options.lookup } : {}) });
      if (guard.ok === false) throw androidError(guard.code || 'endpoint-rejected', 400);
      if (!isStorableAddress({ host: address, via: 'lan' })) throw androidError('endpoint-not-private', 400);
      const endpoint = `${address}:${portNumber}`;
      const attempt = await connectEndpoint({}, address, portNumber, LINK_CONNECT_ATTEMPTS);
      const liveSerialNo = attempt.state === 'connected' ? await readSerialNo(attempt.target) : '';
      const resolvedSerialNo = liveSerialNo || hardwareSerial(serialno);
      const at = new Date(now()).toISOString();
      const svc = devices();
      const visibleEntries = [...registry(workspace).values()];
      // Only entries visible to the caller are updated; another workspace's entry is never touched
      // or widened (a client-supplied serialno/endpoint must not reach into it).
      let existing = (resolvedSerialNo && visibleEntries.find((d) => hardwareSerial(d.androidFacts?.serialno) === resolvedSerialNo))
        || visibleEntries.find((d) => adbSerialFor(d) === endpoint)
        || null;
      if (existing) {
        existing = repoint(existing, address, portNumber);
        const endpoints = mergeEndpoints(existing.adbEndpoints, [{ host: address, via: 'lan' }], {
          port: portNumber,
          connectedHost: attempt.state === 'connected' ? address : '',
          at,
        });
        svc.store.setAdbLink(existing.id, { port: portNumber, endpoints });
        if (resolvedSerialNo && !hardwareSerial(existing.androidFacts?.serialno)) {
          svc.store.setAndroidFacts(existing.id, { ...existing.androidFacts, serialno: resolvedSerialNo });
        }
        connectState.set(existing.id, { state: attempt.state, at });
        let device = profile(svc.store.get(existing.id));
        if (attempt.state === 'connected') {
          try { device = await fleet.refreshFacts(existing.id, { workspace }); } catch { /* facts are best effort */ }
        }
        return { device, endpoint, state: attempt.state, registered: 'updated' };
      }
      const cleanName = String(name || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80);
      const created = svc.create({
        name: cleanName || `Android ${address}`,
        platform: 'android',
        kind: 'adb-wifi',
        host: address,
        port: portNumber,
        serial: endpoint,
        workspace: workspace || '',
        testPool: true,
        personal: true,
      });
      if (!created.ok) throw androidError('registration-failed', 400);
      const endpoints = mergeEndpoints([], [{ host: address, via: 'lan' }], {
        port: portNumber,
        connectedHost: attempt.state === 'connected' ? address : '',
        at,
      });
      svc.store.setAdbLink(created.device.id, { port: portNumber, endpoints });
      if (resolvedSerialNo) {
        svc.store.setAndroidFacts(created.device.id, { ...created.device.androidFacts, serialno: resolvedSerialNo });
      }
      connectState.set(created.device.id, { state: attempt.state, at });
      let device = profile(svc.store.get(created.device.id));
      if (attempt.state === 'connected') {
        try { device = await fleet.refreshFacts(created.device.id, { workspace }); } catch { /* facts are best effort */ }
      }
      return { device, endpoint, state: attempt.state, registered: 'created' };
    },
  };

  /** A connected transport of `entry`: its address, or a USB/mDNS one with the same hardware serial. */
  async function liveTransport(entry) {
    const discovered = await adbService.list();
    const current = adbSerialFor(entry);
    if (current && discovered.some((d) => d.serial === current)) return current;
    const known = hardwareSerial(entry.androidFacts?.serialno);
    const alias = known && discovered.find((d) => transportHardwareSerial(d.serial) === known);
    if (!alias) throw androidError('device-not-active', 409);
    return alias.serial;
  }

  /**
   * `adb connect` for one entry, falling back to its stored LAN/VPN addresses.
   * Each host passes the endpoint guard and the resolved address is used, so DNS
   * cannot be re-pointed. A fallback is accepted only on a hardware serial match.
   */
  async function connectEntry(entry) {
    const known = hardwareSerial(entry.androidFacts?.serialno);
    let result = await connectEndpoint(entry, entry.host, entry.port);
    const primary = (entry.adbEndpoints || []).find((e) => e.host === entry.host);
    let via = result.state === 'connected' ? primary?.via || '' : '';
    for (const endpoint of known ? entry.adbEndpoints || [] : []) {
      if (result.state === 'connected' || result.state === 'adb-missing') break;
      if (endpoint.host === entry.host && endpoint.port === entry.port) continue;
      const attempt = await connectEndpoint(entry, endpoint.host, endpoint.port);
      if (attempt.state !== 'connected') continue;
      if (await readSerialNo(attempt.target) !== known) {
        await runner(getAdbPath(), ['disconnect', attempt.target], { timeout: 5000, maxBuffer: 16 * 1024 }).catch(() => {});
        continue;
      }
      repoint(entry, endpoint.host, endpoint.port);
      result = attempt;
      via = endpoint.via;
    }
    if (autoLink && result.state !== 'connected' && result.state !== 'adb-missing' && known) {
      // A USB or wireless-debugging transport of the same phone can switch TCP ADB on.
      const alias = (await adbService.list()).find((d) => transportHardwareSerial(d.serial) === known);
      if (alias) {
        await linkEntry(devices().store.get(entry.id), alias.serial).catch(() => {});
        const linked = devices().store.get(entry.id);
        const target = adbSerialFor(linked);
        if (target && (await adbService.list()).some((d) => d.serial === target)) {
          connectState.set(entry.id, { state: 'connected', at: new Date(now()).toISOString() });
          return { id: entry.id, name: entry.name, serial: target, state: 'connected' };
        }
      }
    }
    connectState.set(entry.id, { state: result.state, at: new Date(now()).toISOString() });
    if (autoLink && result.state === 'connected') await linkEntry(devices().store.get(entry.id), result.target).catch(() => {});
    return { id: entry.id, name: entry.name, serial: result.target, state: result.state, ...(via ? { via } : {}) };
  }

  /** Pool members (testPool=true) of the workspace registry. */
  function reg(workspace) { return [...registry(workspace).values()].filter((d) => d.testPool === true); }

  return fleet;
}

let shared = null;
/** Process-wide fleet (release windows must be shared by REST, MCP and runner). */
export function getAndroidFleet() {
  if (!shared) shared = createAndroidFleet({ autoLink: true });
  return shared;
}
export function setAndroidFleet(fleet) { shared = fleet; }

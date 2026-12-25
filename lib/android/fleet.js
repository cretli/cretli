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
 * A helper-enabled device (docs/android-device-helper.md) keeps its ADB port
 * closed: before `adb connect` the server sends it a signed request. It holds a
 * lease on every transport of the phone for the whole operation, reports
 * `connected` only after the hardware serial matches, and without an owner
 * action asks only a released pool device. With `autoLink` offline devices that
 * meet this are also recovered in the background.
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

import { ALL_PROJECTS, deviceHiddenFrom, deviceProjects, deviceVisible as visible, mergedProjects, shareWithProject } from '../devices/scope.js';
import { adbSerialFor } from '../devices/probe.js';
import { checkEndpoint, isValidPort, vpnHostsOf } from '../devices/endpoint-guard.js';
import { getDevicesService } from '../devices/service.js';
import { resolveFormFactor } from '../devices/store.js';
import { androidError, createAndroidService, EMULATOR_SERIAL, resolveAndroidAdbPath, runAdb, SERIAL } from './adb.js';
import { DEFAULT_TCPIP_PORT, inspectAndEnableTcpip, isStorableAddress, mergeEndpoints, switchAdbMode } from './adb-link.js';
import { classifyDeviceUse } from './device-use.js';
import { getDeviceLeaseManager } from './device-lease.js';
import { HELPER_ADB_PORT, HELPER_SERIAL } from './helper-client.js';
import { createHelperConnector } from './helper-connect.js';
import { getAndroidEmulatorService } from './emulator.js';
import { bumpAccessRevision } from '../gui-use/access-revision.js';

export const RELEASE_MIN_MINUTES = 1;
export const RELEASE_MAX_MINUTES = 1440;
export const LINK_INTERVAL_MS = 60 * 1000;
const LINK_CONNECT_ATTEMPTS = 6;
/** Longer than the slowest helper operation (reply, mDNS lookup, connect retries). */
const HELPER_LEASE_MS = 10 * 60 * 1000;
const HELPER_SERIAL_READS = 3;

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

/** Hardware identity is independent of the ADB transport address. */
export function hardwareSerial(raw) {
  const value = String(raw || '').trim();
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value) && !/^(?:unknown|null|none|0+)$/i.test(value) ? value : '';
}

/** USB uses the hardware serial; wireless debugging embeds it before a random suffix. */
export function transportHardwareSerial(serial) {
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
 *   autoLink?: boolean, linkRetryMs?: number, helperClient?: any, mdnsRetryMs?: number }} [options]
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

  const helper = createHelperConnector({
    client: options.helperClient, runner, getAdbPath, now, ...(options.mdnsRetryMs === undefined ? {} : { mdnsRetryMs: options.mdnsRetryMs }),
  });
  /** @type {Set<string>} device ids being recovered in the background */
  const recovering = new Set();
  /** @type {Map<string, Promise<unknown>>} device id -> tail of its helper operations */
  const helperQueue = new Map();
  let helperSequence = 0;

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
    const entry = hiddenEntry(serial, workspace);
    return entry ? String(entry.workspace) : null;
  }

  /** Entry at `serial` that `workspace` cannot see. */
  function hiddenEntry(serial, workspace) {
    return (devices().store?.list?.() || []).find((d) => d.platform === 'android' && d.kind === 'adb-wifi'
      && !visible(d, workspace) && adbSerialFor(d) === serial) || null;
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
    id: d.id, name: d.name, host: d.host, port: d.port, workspace: d.workspace, projects: deviceProjects(d),
    formFactor: d.formFactor || 'auto', resolvedFormFactor: resolveFormFactor(d),
    testPool: d.testPool === true, personal: d.personal !== false, usedByMe: d.usedByMe === true, keepAwake: d.keepAwake === true,
    androidFacts: d.androidFacts || null,
    autoTcpip: d.autoTcpip !== false,
    ...(d.adbHelper ? { adbHelper: { ...d.adbHelper } } : {}),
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

  /**
   * `adb connect` for one address. A helper-enabled device is asked to open ADB first.
   * @param {{ force?: boolean, owner?: boolean }} [opts] `force`: ignore the helper backoff;
   *   `owner`: an explicit owner action, not bound by the pool and release rules
   * @returns {Promise<{ target: string, state: string }>}
   */
  async function connectEndpoint(entry, host, port, attempts = 1, opts = {}) {
    if (!entry.adbHelper) return plainConnect(entry, host, port, attempts);
    const guard = await checkEndpoint({ host, port, trustedVpnHosts: vpnHostsOf(entry), ...(options.lookup ? { lookup: options.lookup } : {}) });
    if (guard.ok === false) return { target: `${host}:${port}`, state: guard.code };
    return serializeHelper(entry.id, () => helperConnect(entry.id, host, guard.address, port, attempts, opts));
  }

  /**
   * One helper operation per device at a time.
   * @template T
   * @param {string} id @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  function serializeHelper(id, fn) {
    const run = (helperQueue.get(id) || Promise.resolve()).then(fn);
    const tail = run.catch(() => {}).then(() => { if (helperQueue.get(id) === tail) helperQueue.delete(id); });
    helperQueue.set(id, tail);
    return run;
  }

  const joinEndpoint = (host, port) => (String(host).includes(':') ? `[${host}]:${port}` : `${host}:${port}`);

  /**
   * Why nothing may be sent to this phone without an explicit owner action, else ''.
   * Same pool and release rules as the access policy (docs/android-devices.md).
   */
  function helperDenied(entry) {
    if (entry.testPool !== true) return 'device-not-in-pool';
    if (entry.autoTcpip === false) return 'helper-tcpip-off';
    if (entry.personal !== false && !isPermanentRelease(entry) && releaseUntil(entry.id) === null) return 'device-not-released';
    return '';
  }

  /** True when an entry of another project claims this serial or one of these hosts. */
  function claimedElsewhere(entry, serialNo, hosts) {
    const wanted = new Set(hosts.filter(Boolean).map(normalizeIp));
    return (devices().store.list() || []).some((d) => d.id !== entry.id && d.platform === 'android' && d.kind === 'adb-wifi'
      && deviceHiddenFrom(entry, d)
      && (hardwareSerial(d.androidFacts?.serialno) === serialNo || d.adbHelper?.serial === serialNo
        || [d.host, ...(d.adbEndpoints || []).map((e) => e.host)].some((h) => h && wanted.has(normalizeIp(h)))));
  }

  /**
   * Leases every transport of one phone for a helper operation. `busy()` is true
   * once someone else holds any of them (also one that appeared later) or ours lapsed.
   * @param {string} serialNo @param {string[]} hosts network addresses of the phone
   */
  function holdPhone(serialNo, hosts) {
    const owner = `pairing:helper-${++helperSequence}`;
    const addresses = new Set(hosts.filter(Boolean).map(normalizeIp));
    const held = new Set();
    const samePhone = (serial) => {
      if (isAliasTransport(serial)) {
        const alias = transportHardwareSerial(serial);
        return !alias || alias === serialNo;
      }
      return !EMULATOR_SERIAL.test(serial) && addresses.has(hostOfRow({ serial }));
    };
    const busy = () => [...held].some((serial) => !leases().holds(serial, owner))
      || (leases().list?.() || []).some((lease) => lease && lease.owner !== owner && (held.has(lease.serial) || samePhone(lease.serial)));
    return {
      busy,
      /** Adds transports to the group; false when any of the phone's is taken. */
      take(serials) {
        const added = [...new Set(serials)].filter((serial) => serial && !held.has(serial));
        try { leases().acquireGroup(added, owner, { ttlMs: HELPER_LEASE_MS }); }
        catch (err) {
          if (/** @type {any} */ (err)?.code === 'device-busy') return false;
          throw err;
        }
        for (const serial of added) held.add(serial);
        return !busy();
      },
      release() { leases().releaseGroup(held, owner); },
    };
  }

  /** `connected` only when the phone behind `target` reports the provisioned serial. */
  async function verifyHelperTarget(entry, target, stopped, { disconnect }) {
    let serialNo = '';
    for (let i = 0; i < HELPER_SERIAL_READS && !serialNo; i++) {
      if (i) await new Promise((resolve) => setTimeout(resolve, linkRetryMs));
      serialNo = await readSerialNo(target);
    }
    if (serialNo === entry.adbHelper.serial) return { target, state: 'connected' };
    if (disconnect && !stopped()) await runner(getAdbPath(), ['disconnect', target], { timeout: 5000, maxBuffer: 16 * 1024 }).catch(() => {});
    return { target, state: serialNo ? 'device-mismatch' : 'helper-serial-unverified' };
  }

  async function helperConnect(id, host, address, port, attempts, { force = false, owner = false } = {}) {
    const target = joinEndpoint(address, port);
    // Read again: the entry may have changed while waiting for its turn.
    const entry = devices().store.get(id);
    if (!entry?.adbHelper) return { target, state: 'helper-error' };
    const serialNo = entry.adbHelper.serial;
    const hosts = [address, host, entry.host];
    if (claimedElsewhere(entry, serialNo, hosts)) return { target, state: 'helper-conflict' };
    const endpoints = entry.adbEndpoints || [];
    const known = [...hosts, ...endpoints.map((e) => e.host)];
    const live = (await adbService.list()).map((d) => d.serial);
    const phone = holdPhone(serialNo, known);
    const busy = { target, state: 'device-busy' };
    try {
      const transports = [
        target, adbSerialFor(entry), joinEndpoint(address, HELPER_ADB_PORT),
        entry.adbTcpPort ? joinEndpoint(address, entry.adbTcpPort) : '',
        ...endpoints.map((e) => joinEndpoint(e.host, e.port)),
        serialNo, ...live.filter((serial) => isAliasTransport(serial) && transportHardwareSerial(serial) === serialNo),
      ];
      if (!phone.take(transports)) return busy;
      /** Release, mark and leases can all change while the phone or mDNS is awaited. */
      const stopped = () => {
        if (phone.busy()) return 'device-busy';
        const current = devices().store.get(id);
        if (current?.adbHelper?.serial !== serialNo) return 'helper-error';
        if (claimedElsewhere(current, serialNo, [...hosts, current.host])) return 'helper-conflict';
        return owner ? '' : helperDenied(current);
      };
      // Already connected: nothing to open, only the identity to check.
      if (live.includes(target)) {
        const verified = await verifyHelperTarget(entry, target, stopped, { disconnect: false });
        return phone.busy() ? busy : verified;
      }
      const denied = stopped() || (force ? '' : helper.blocked(entry, address));
      if (denied) return { target, state: denied };
      const fail = (result) => {
        helper.failed(entry, address, result.state);
        return result;
      };
      const opened = await helper.open(entry, address, stopped);
      const afterOpen = stopped();
      if (afterOpen) return { target, state: afterOpen };
      // A refusal is final: a plain `adb connect` would hide it and prove no identity.
      if (!opened.ok) return fail({ target, state: opened.code });
      if (entry.adbHelper.mode !== opened.mode) devices().store.setAdbHelper(id, { serial: serialNo, mode: opened.mode });
      const tcpip = opened.mode === 'tcpip';
      const batches = tcpip ? [[joinEndpoint(address, HELPER_ADB_PORT)]] : helper.discover(serialNo, address);
      let last = { target, state: 'helper-mdns-not-found' };
      for await (const candidates of batches) {
        const denied = stopped();
        if (denied) return { target, state: denied };
        if (!candidates.length) continue;
        if (!phone.take(candidates)) return busy;
        for (const opening of candidates) {
          const adbPort = tcpip ? HELPER_ADB_PORT : Number(opening.split(':')[1]);
          const result = await plainConnect(entry, address, adbPort, tcpip ? Math.max(attempts, 3) : attempts, stopped);
          last = result.state === 'connected'
            ? await verifyHelperTarget(entry, result.target, stopped, { disconnect: true })
            : result;
          const stop = stopped();
          if (stop) return { target: result.target, state: stop };
          if (last.state === 'connected') {
            helper.succeeded(entry, address);
            return last;
          }
        }
      }
      return fail(last);
    } finally {
      phone.release();
    }
  }

  /** `adb connect` to a guarded address; adbd may still be restarting after `tcpip`. */
  async function plainConnect(entry, host, port, attempts = 1, stopped = () => '') {
    const guard = await checkEndpoint({ host, port, trustedVpnHosts: vpnHostsOf(entry), ...(options.lookup ? { lookup: options.lookup } : {}) });
    if (guard.ok === false) return { target: `${host}:${port}`, state: guard.code };
    const target = guard.address.includes(':') ? `[${guard.address}]:${port}` : `${guard.address}:${port}`;
    let state = 'connect-failed';
    for (let i = 0; i < attempts; i++) {
      if (i) await new Promise((resolve) => setTimeout(resolve, linkRetryMs));
      const stop = stopped();
      if (stop) return { target, state: stop };
      try { state = parseConnectOutput((await runner(getAdbPath(), ['connect', target], { timeout: 10000, maxBuffer: 64 * 1024 })).toString('utf8')); }
      catch (err) { state = /** @type {any} */ (err)?.code === 'adb-missing' ? 'adb-missing' : 'connect-failed'; }
      if (state === 'connected') break;
    }
    return { target, state };
  }

  // The helper lease has already been released when a caller checks a fallback.
  async function disconnectMismatch(entry, target, serialNo) {
    const hosts = [hostOfRow({ serial: target }), entry.host, ...(entry.adbEndpoints || []).map((e) => e.host)];
    const phone = holdPhone(entry.adbHelper?.serial || serialNo, hosts);
    if (phone.busy() || leases().get(target) || claimedElsewhere(entry, serialNo, hosts)) return;
    await runner(getAdbPath(), ['disconnect', target], { timeout: 5000, maxBuffer: 16 * 1024 }).catch(() => {});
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
  async function linkEntry(entry, serial, { enable = entry.autoTcpip !== false && !entry.adbHelper, owner = false } = {}) {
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
        const attempt = await connectEndpoint(fresh, host, info.port, attempts, { owner });
        if (attempt.state !== 'connected') {
          refused ||= attempt.state === 'tcpip-lost';
          continue;
        }
        if (attempt.target !== serial && (!hardwareSerial(info.serialno) || await readSerialNo(attempt.target) !== info.serialno)) {
          await disconnectMismatch(fresh, attempt.target, info.serialno);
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
    if (!first.connected && first.refused && enable && !info.switched && !entry.adbHelper) {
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

  // A serial supplied by the caller cannot override a provisioned address.
  function registrationMatch(workspace, endpoint, serialNo) {
    const entries = [...registry(workspace).values()];
    const bySerial = serialNo && entries.find((d) => hardwareSerial(d.androidFacts?.serialno) === serialNo || d.adbHelper?.serial === serialNo);
    const byAddress = entries.find((d) => adbSerialFor(d) === endpoint);
    if ((byAddress?.adbHelper && serialNo && byAddress.adbHelper.serial !== serialNo)
      || (bySerial && byAddress && bySerial.id !== byAddress.id && (bySerial.adbHelper || byAddress.adbHelper))) {
      throw androidError('helper-conflict', 409);
    }
    return bySerial || byAddress || null;
  }

  /** Adoption result for an entry this project already sees; `all` still widens it to every project. */
  function alreadyVisible(id, all) {
    const entry = devices().store.get(id);
    if (!all || !entry.workspace) return { device: profile(entry), adopted: 'already' };
    const widened = devices().update(id, ALL_PROJECTS);
    if (!widened.ok) throw androidError('registration-failed', 400);
    return { device: profile(widened.device), adopted: 'shared' };
  }

  /** Registers a phone connected over USB or mDNS at its LAN address. */
  async function adoptAlias(serial, workspace, all = false) {
    const found = (await adbService.list()).find((d) => d.serial === serial);
    if (!found) throw androidError('device-not-active', 409);
    const info = await inspectAndEnableTcpip({ serial, enable: false, runner, adbPath: getAdbPath(), leases: leases() });
    const serialno = hardwareSerial(info.serialno);
    const port = info.port || DEFAULT_TCPIP_PORT;
    const endpoints = mergeEndpoints([], info.addresses, { port, at: new Date(now()).toISOString() });
    if (!serialno || !endpoints.length) throw androidError('endpoint-unknown', 409);
    const match = (host) => registrationMatch(workspace, joinEndpoint(host, port), serialno);
    // Refuse before touching the phone when only a new entry could be created.
    if (!workspace && !all && !endpoints.some((e) => match(e.host))) throw androidError('workspace-required', 400);
    if (!info.port && !endpoints.some((e) => match(e.host)?.adbHelper)) {
      await switchAdbMode({ serial, args: ['tcpip', String(port)], runner, adbPath: getAdbPath(), leases: leases() });
      info.switched = true;
    }
    for (const endpoint of [...endpoints].sort((a, b) => Number(a.via === 'vpn') - Number(b.via === 'vpn'))) {
      const existing = match(endpoint.host);
      const attempt = await connectEndpoint(existing?.adbHelper ? existing : { adbEndpoints: endpoints }, endpoint.host, port, info.switched ? LINK_CONNECT_ATTEMPTS : 1, { owner: true, force: true });
      if (existing?.adbHelper) {
        if (attempt.state !== 'connected') throw androidError(attempt.state, 409);
        const livePort = Number(attempt.target.split(':').pop());
        repoint(devices().store.get(existing.id), endpoint.host, livePort);
        return alreadyVisible(existing.id, all);
      }
      if (attempt.state !== 'connected' || await readSerialNo(attempt.target) !== serialno) continue;
      const result = await fleet.adopt(attempt.target, { workspace, all });
      devices().store.setAdbLink(result.device.id, { port, endpoints });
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
     * Current address and hardware identity of a visible registry entry, without
     * ADB work or side effects. Throws `device-not-found` outside the workspace.
     * @param {string} id @param {{ workspace?: string }} [opts]
     */
    describeEntry(id, { workspace } = {}) {
      const entry = entryById(id, workspace);
      return { id: entry.id, serial: adbSerialFor(entry) || '', serialno: hardwareSerial(entry.androidFacts?.serialno), testPool: entry.testPool === true };
    },

    /** Registry id of the entry at `serial` that `workspace` cannot see, or ''. */
    hiddenEntryId: (serial, workspace) => hiddenEntry(serial, workspace)?.id || '',

    /** Outcome of the last reconnect of an entry (`connected`, `tcpip-lost`, ...), or ''. @param {string} id */
    connectionState: (id) => connectState.get(id)?.state || '',

    /**
     * One-click "use this device here" for a connected `host:port` transport
     * the workspace cannot see. An entry of another project is shared with
     * this one, or with every project when `all` is set (pool/personal flags
     * kept, so agents still need a human-release window). An unknown transport is registered in
     * this workspace as a personal pool device named after its model.
     * Only the REST owner route calls this; there is no MCP path.
     * `entryId` binds the answer to the entry the owner was asked about: when the address
     * belongs to another entry by now, nothing changes and `device-changed` is thrown.
     * @param {string} serial @param {{ workspace?: string, all?: boolean, entryId?: string }} [opts]
     */
    async adopt(serial, { workspace, all = false, entryId } = {}) {
      if (typeof serial !== 'string' || !SERIAL.test(serial)) throw androidError('invalid-serial', 400);
      const target = fleet.resolve(serial, { workspace });
      const bound = entryId !== undefined;
      if (target.kind === 'registered') {
        if (bound && target.entry.id !== entryId) throw androidError('device-changed', 409);
        // Shared with this project while the card waited: "every project" still has to be applied.
        return alreadyVisible(target.entry.id, all);
      }
      if (autoLink && target.kind === 'unregistered' && isAliasTransport(serial)) return adoptAlias(serial, workspace, all);
      const m = /^([A-Za-z0-9.-]+):(\d{1,5})$/.exec(serial);
      if (target.kind !== 'unregistered' || !m) throw androidError('device-not-registrable', 400);
      // The same phone at another address updates its entry instead of creating a duplicate.
      const phone = autoLink && !bound ? await readSerialNo(serial) : '';
      const owned = phone && [...registry(workspace).values()].find((d) => hardwareSerial(d.androidFacts?.serialno) === phone);
      if (owned) {
        await linkEntry(owned, serial, { owner: true });
        return alreadyVisible(owned.id, all);
      }
      // Without a project a new or shared entry would belong to every project.
      if (!workspace && !all) throw androidError('workspace-required', 400);
      const host = m[1], port = Number(m[2]);
      const svc = devices();
      const foreign = (svc.store.list() || []).find((d) => d.platform === 'android' && d.kind === 'adb-wifi' && adbSerialFor(d) === serial);
      if (bound && foreign?.id !== entryId) throw androidError('device-changed', 409);
      if (foreign) {
        const scope = all ? ALL_PROJECTS : shareWithProject(foreign, workspace);
        if (!scope) throw androidError('project-limit', 409);
        const r = svc.update(foreign.id, scope);
        if (!r.ok) throw androidError('registration-failed', 400);
        return { device: profile(r.device), adopted: 'shared' };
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
      const known = hardwareSerial(entry.androidFacts?.serialno) || hardwareSerial(entry.adbHelper?.serial);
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
      if (entry.adbHelper) {
        // The entry moves only to an address that proved to be the same phone.
        const result = await connectEndpoint(entry, host, port, 1, { force: true, owner: true });
        connectState.set(entry.id, { state: result.state, at: new Date(now()).toISOString() });
        if (result.state !== 'connected') return { device: profile(devices().store.get(entry.id)), endpoint, state: result.state };
        repoint(devices().store.get(entry.id), host, Number(result.target.slice(result.target.lastIndexOf(':') + 1)));
        let device = profile(devices().store.get(entry.id));
        try { device = await fleet.refreshFacts(entry.id, { workspace }); } catch { /* facts are best effort */ }
        return { device, endpoint: result.target, state: result.state };
      }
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
      // Read first: nothing may be awaited between reading the entries and writing the merged one,
      // or a project the owner removes meanwhile would come back.
      const live = new Set((await adbService.list()).map((d) => d.serial));
      const [keep, drop] = [entryById(id, workspace), entryById(otherId, workspace)]
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
      const serials = [keep, drop].map((d) => hardwareSerial(d.androidFacts?.serialno));
      const samePhone = serials[0] && serials[1] ? serials[0] === serials[1] : adbSerialFor(keep) === adbSerialFor(drop);
      if (!samePhone) throw androidError('device-mismatch', 409);
      const projects = mergedProjects(keep, drop);
      if (!projects) throw androidError('project-limit', 409);
      fleet.assertRemovable(drop);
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
        ...projects,
      });
      if (!updated.ok) throw androidError('registration-failed', 400);
      if (!serials[0] && serials[1]) devices().store.setAndroidFacts(keep.id, { ...keep.androidFacts, serialno: serials[1], refreshedAt: drop.androidFacts?.refreshedAt ? keep.androidFacts?.refreshedAt : null });
      devices().store.setAdbLink(keep.id, { port: primary.adbTcpPort || keep.adbTcpPort || drop.adbTcpPort, endpoints: [...byHost.values()] });
      if (!keep.adbHelper && drop.adbHelper) devices().store.setAdbHelper(keep.id, drop.adbHelper);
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
      bumpAccessRevision();
      return { id: d.id, releaseUntil: new Date(until).toISOString(), releasePermanent: false };
    },

    /** Closes any timed or permanent release immediately ("take back now"). @param {string} id @param {{ workspace?: string }} [opts] */
    closeRelease(id, { workspace } = {}) {
      const d = entryById(id, workspace);
      releases.delete(d.id);
      bumpAccessRevision();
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
      if (autoLink) {
        linkConnected(rows, reg);
        recoverHelpers(rows, reg);
      }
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
     * @param {{ workspace?: string, owner?: boolean }} [opts]
     */
    async reconnect({ workspace, owner = false } = {}) {
      const results = [];
      for (const entry of reg(workspace)) results.push(await connectEntry(entry, { owner }));
      return results;
    },

    /**
     * Owner action of the installer: marks a registered device as running the
     * device helper provisioned with `serial`, or removes the mark.
     * @param {string} id @param {{ enabled?: unknown, serial?: unknown }} input @param {{ workspace?: string }} [opts]
     */
    setHelper(id, { enabled, serial } = {}, { workspace } = {}) {
      const entry = entryById(id, workspace);
      if (typeof enabled !== 'boolean') throw androidError('invalid-input', 400);
      if (!enabled) devices().store.setAdbHelper(entry.id, null);
      else {
        const value = String(serial || '');
        if (!HELPER_SERIAL.test(value)) throw androidError('invalid-serial', 400);
        const known = hardwareSerial(entry.androidFacts?.serialno);
        if (known && known !== value) throw androidError('device-mismatch', 409);
        if (claimedElsewhere(entry, value, [entry.host, ...(entry.adbEndpoints || []).map((e) => e.host)])) throw androidError('helper-conflict', 409);
        const mode = entry.adbHelper?.serial === value ? entry.adbHelper.mode : null;
        devices().store.setAdbHelper(entry.id, { serial: value, mode });
      }
      return { device: profile(devices().store.get(entry.id)) };
    },

    /** Connects one visible entry. @param {string} id @param {{ workspace?: string, owner?: boolean }} [opts] */
    async connect(id, { workspace, owner = false } = {}) {
      return connectEntry(entryById(id, workspace), { owner });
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
        await linkEntry(entry, serial, { enable: true, owner: true });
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
      if (!workspace) throw androidError('workspace-required', 400);
      const address = String(host || '').trim();
      const portNumber = port === undefined || port === null || port === '' ? DEFAULT_TCPIP_PORT : Number(port);
      if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(address) || !isValidPort(portNumber)) throw androidError('invalid-host', 400);
      const guard = await checkEndpoint({ host: address, port: portNumber, ...(options.lookup ? { lookup: options.lookup } : {}) });
      if (guard.ok === false) throw androidError(guard.code || 'endpoint-rejected', 400);
      if (!isStorableAddress({ host: address, via: 'lan' })) throw androidError('endpoint-not-private', 400);
      const endpoint = `${address}:${portNumber}`;
      const svc = devices();
      // Only entries visible to the caller are updated; another workspace's entry is never touched
      // or widened (a client-supplied serialno/endpoint must not reach into it).
      const match = (sn) => registrationMatch(workspace, endpoint, sn);
      const helperAttempt = (entry) => connectEndpoint(entry, address, portNumber, LINK_CONNECT_ATTEMPTS, { force: true, owner: true });
      // A marked phone needs its signed request, so it is looked up before any adb call.
      const marked = match(hardwareSerial(serialno));
      let attempt = marked?.adbHelper ? await helperAttempt(marked) : await connectEndpoint({}, address, portNumber, LINK_CONNECT_ATTEMPTS);
      const liveSerialNo = attempt.state === 'connected' ? await readSerialNo(attempt.target) : '';
      const resolvedSerialNo = liveSerialNo || hardwareSerial(serialno);
      const at = new Date(now()).toISOString();
      // The phone itself proved it is the one another project registered: that entry is shared
      // with this project instead of adding a second one. Both sides must be proven: a serial the
      // caller only named is stored without `refreshedAt` and never leads to sharing.
      // Everything is checked before the first write, so a refusal leaves no access behind.
      let helperTried = marked?.id;
      if (liveSerialNo) {
        const planShares = () => {
          const proven = svc.store.list().filter((d) => d.platform === 'android' && d.kind === 'adb-wifi' && !visible(d, workspace)
            && d.androidFacts?.refreshedAt && hardwareSerial(d.androidFacts.serialno) === liveSerialNo);
          const atAddress = proven.length ? registry(workspace).get(endpoint) : null;
          if (atAddress && (atAddress.adbHelper || proven.some((d) => d.adbHelper))) throw androidError('helper-conflict', 409);
          const shares = proven.map((entry) => ({ entry, scope: shareWithProject(entry, workspace) }));
          if (shares.some(({ scope }) => !scope)) throw androidError('project-limit', 409);
          // Judged with the wider scope: a claim of any other project would make the helper refuse.
          if (shares.some(({ entry, scope }) => entry.adbHelper && claimedElsewhere({ ...entry, ...scope }, liveSerialNo, [address, entry.host]))) throw androidError('helper-conflict', 409);
          return shares;
        };
        const marks = planShares().find(({ entry }) => entry.adbHelper)?.entry;
        if (marks) {
          const signed = await helperAttempt(marks);
          if (signed.state !== 'connected') throw androidError(signed.state, 409);
          attempt = signed;
          helperTried = marks.id;
        }
        // Planned again: the owner may have changed the registry while the phone answered.
        for (const { entry, scope } of planShares()) svc.update(entry.id, scope);
      }
      let existing = match(resolvedSerialNo);
      if (existing?.adbHelper && existing.id !== helperTried) attempt = await helperAttempt(existing);
      if (existing) {
        let livePort = portNumber;
        if (existing.adbHelper) {
          if (attempt.state !== 'connected') {
            connectState.set(existing.id, { state: attempt.state, at });
            return { device: profile(svc.store.get(existing.id)), endpoint, state: attempt.state, registered: 'unchanged' };
          }
          // The helper may have opened another port than the one the caller named.
          livePort = Number(attempt.target.slice(attempt.target.lastIndexOf(':') + 1));
          existing = svc.store.get(existing.id);
        }
        existing = repoint(existing, address, livePort);
        const endpoints = mergeEndpoints(existing.adbEndpoints, [{ host: address, via: 'lan' }], {
          port: livePort,
          connectedHost: attempt.state === 'connected' ? address : '',
          at,
        });
        svc.store.setAdbLink(existing.id, { port: livePort, endpoints });
        const provenSerialNo = existing.adbHelper?.serial || resolvedSerialNo;
        if (provenSerialNo && !hardwareSerial(existing.androidFacts?.serialno)) {
          const proven = Boolean(liveSerialNo || existing.adbHelper?.serial);
          svc.store.setAndroidFacts(existing.id, { ...existing.androidFacts, serialno: provenSerialNo, ...(proven ? {} : { refreshedAt: null }) });
        }
        connectState.set(existing.id, { state: attempt.state, at });
        let device = profile(svc.store.get(existing.id));
        if (attempt.state === 'connected') {
          try { device = await fleet.refreshFacts(existing.id, { workspace }); } catch { /* facts are best effort */ }
        }
        return { device, endpoint: livePort === portNumber ? endpoint : attempt.target, state: attempt.state, registered: 'updated' };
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
  async function connectEntry(entry, { force = true, owner = false } = {}) {
    const known = hardwareSerial(entry.androidFacts?.serialno);
    let result = await connectEndpoint(entry, entry.host, entry.port, 1, { force, owner });
    // A helper may open another port than the registered one.
    if (entry.adbHelper && result.state === 'connected' && result.target !== adbSerialFor(entry)) {
      const at = result.target.lastIndexOf(':');
      repoint(entry, result.target.slice(0, at), Number(result.target.slice(at + 1)));
    }
    const primary = (entry.adbEndpoints || []).find((e) => e.host === entry.host);
    let via = result.state === 'connected' ? primary?.via || '' : '';
    for (const endpoint of known ? entry.adbEndpoints || [] : []) {
      if (result.state === 'connected' || result.state === 'adb-missing' || result.state === 'device-busy') break;
      if (endpoint.host === entry.host && endpoint.port === entry.port) continue;
      const attempt = await connectEndpoint(entry, endpoint.host, endpoint.port, 1, { force, owner });
      if (attempt.state !== 'connected') continue;
      if (await readSerialNo(attempt.target) !== known) {
        await disconnectMismatch(entry, attempt.target, known);
        continue;
      }
      repoint(entry, endpoint.host, entry.adbHelper ? Number(attempt.target.split(':').pop()) : endpoint.port);
      result = attempt;
      via = endpoint.via;
    }
    const refused = entry.adbHelper && (result.state === 'device-busy' || result.state === 'helper-conflict');
    if (autoLink && result.state !== 'connected' && result.state !== 'adb-missing' && known && !refused) {
      // A USB or wireless-debugging transport of the same phone can switch TCP ADB on.
      const alias = (await adbService.list()).find((d) => transportHardwareSerial(d.serial) === known);
      if (alias) {
        await linkEntry(devices().store.get(entry.id), alias.serial, { owner }).catch(() => {});
        const linked = devices().store.get(entry.id);
        const target = adbSerialFor(linked);
        // A transport that was there before proves nothing about a marked phone.
        if (target && (await adbService.list()).some((d) => d.serial === target)
          && (!entry.adbHelper || await readSerialNo(target) === entry.adbHelper.serial)) {
          connectState.set(entry.id, { state: 'connected', at: new Date(now()).toISOString() });
          return { id: entry.id, name: entry.name, serial: target, state: 'connected' };
        }
      }
    }
    connectState.set(entry.id, { state: result.state, at: new Date(now()).toISOString() });
    if (autoLink && result.state === 'connected') {
      try { await linkEntry(devices().store.get(entry.id), result.target, { owner }); }
      catch (err) {
        // Best effort, except that the phone behind a marked entry turned out to be another one.
        if (entry.adbHelper && /** @type {any} */ (err)?.code === 'device-mismatch') {
          result = { target: result.target, state: 'device-mismatch' };
          connectState.set(entry.id, { state: result.state, at: new Date(now()).toISOString() });
        }
      }
    }
    return { id: entry.id, name: entry.name, serial: result.target, state: result.state, ...(via ? { via } : {}) };
  }

  /**
   * Recovers offline helper-enabled pool devices while the fleet is being watched.
   * The connector's backoff keeps unreachable ones from being hammered.
   * @param {Array<Record<string, any>>} rows @param {Map<string, any>} reg
   */
  function recoverHelpers(rows, reg) {
    for (const row of rows) {
      if (row.kind !== 'registered' || row.connected || row.liveAlias) continue;
      const entry = reg.get(row.serial);
      if (!entry?.adbHelper || helperDenied(entry) || recovering.has(entry.id)) continue;
      recovering.add(entry.id);
      const job = connectEntry(entry, { force: false })
        .catch(() => { /* Best effort: retried after the backoff. */ })
        .finally(() => recovering.delete(entry.id));
      linking.add(job);
      void job.finally(() => linking.delete(job));
    }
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

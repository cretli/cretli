/**
 * Pure view model of the Android Lab: fleet tiles, release countdown, the
 * device × step result matrix, retry targets and run comparison. No DOM, no
 * fetch, so every rule is unit-testable (tests/android-lab-model.test.js).
 */

export const ACTIVE_RUN_STATUSES = Object.freeze(['awaiting-consent', 'building', 'running']);
/** Device results that "retry failed devices" repeats; `rejected` was skipped by policy, not failed. */
export const RETRY_STATUSES = Object.freeze(['failed', 'crash', 'error', 'interrupted']);
export const RELEASE_PRESETS = Object.freeze([15, 30, 60, 120, 240, 480, 1440]);
/** @type {'permanent'} */
export const RELEASE_PERMANENT = 'permanent';

/** Skip/stop reasons with their own translation; anything else uses `reason.other`. */
const KNOWN_REASONS = Object.freeze({
  'device-in-human-use': 'inHumanUse',
  'device-locked': 'locked',
  'device-not-released': 'notReleased',
  'device-not-in-pool': 'notInPool',
  'device-busy': 'busy',
  'device-offline': 'offline',
  'device-not-found': 'notFound',
  'tcpip-lost': 'tcpipLost',
  'abi-mismatch': 'abiMismatch',
  'sdk-below-min-sdk': 'sdkBelowMin',
  'lease-lost': 'leaseLost',
  'lease-failed': 'leaseFailed',
  'suite-timeout': 'suiteTimeout',
});

/** Status → tone used by the CSS (`data-tone`); every tone maps to a `--cr-*` token. */
const TONES = Object.freeze({
  passed: 'success', completed: 'success',
  failed: 'error', crash: 'error', error: 'error', 'build-failed': 'error', 'consent-denied': 'error', 'consent-timeout': 'error',
  'skipped-manual': 'manual',
  rejected: 'skipped', skipped: 'skipped',
  // Instrumentation testcase outcomes (lib/android/instrumentation-parser.js) that did not run.
  ignored: 'skipped', 'assumption-failure': 'skipped',
  interrupted: 'warning', cancelled: 'warning',
  pending: 'running', building: 'running', running: 'running', 'awaiting-consent': 'running',
});

const camel = (value) => String(value).replace(/-([a-z])/g, (_m, c) => c.toUpperCase());

/** @param {string} status */
export const statusTone = (status) => TONES[status] || 'neutral';

/** i18n key of a run or device status; unknown values fall back to a generic label. */
export function statusKey(status) {
  if (status === 'ignored' || status === 'assumption-failure') return 'androidLab.status.skipped';
  return Object.hasOwn(TONES, status) ? `androidLab.status.${camel(status)}` : 'androidLab.status.unknown';
}

/** @param {string|null|undefined} reason @returns {{ key: string, params: Record<string, string> } | null} */
export function reasonLabel(reason) {
  if (!reason) return null;
  const known = KNOWN_REASONS[reason];
  return known ? { key: `androidLab.reason.${known}`, params: {} } : { key: 'androidLab.reason.other', params: { code: String(reason) } };
}

export const isActiveRun = (run) => Boolean(run && ACTIVE_RUN_STATUSES.includes(run.status));

/** Registry id when the device is registered, otherwise the adb serial (emulators). */
export const deviceTarget = (row) => row?.device?.id || row?.serial || '';

/**
 * i18n key and params for a release duration option (`minutes` or `'permanent'`).
 * @param {number | 'permanent'} value
 * @returns {{ key: string, params: Record<string, number> }}
 */
export function releaseOptionLabel(value) {
  if (value === RELEASE_PERMANENT) return { key: 'androidLab.permanent', params: {} };
  const minutes = Number(value);
  if (minutes >= 60 && minutes % 60 === 0) return { key: 'androidLab.hours', params: { hours: minutes / 60 } };
  return { key: 'androidLab.minutes', params: { minutes } };
}

/**
 * i18n key and params for the release action button (`minutes` or `'permanent'`).
 * @param {number | 'permanent'} value
 * @returns {{ key: string, params: Record<string, number> }}
 */
export function releaseActionLabel(value) {
  if (value === RELEASE_PERMANENT) return { key: 'androidLab.releasePermanent', params: {} };
  const minutes = Number(value);
  if (minutes >= 60 && minutes % 60 === 0) return { key: 'androidLab.releaseHours', params: { hours: minutes / 60 } };
  return { key: 'androidLab.release', params: { minutes } };
}

/**
 * Remaining release window. Returns `{ permanent: true, ms: Infinity, minutes: Infinity, label: '' }`
 * for a permanent release, or null once a timed window ended so the tile switches
 * back to "not released" on the next tick without a fleet reload.
 * @param {string|null|undefined} releaseUntil @param {number} now @param {{ permanent?: boolean }} [opts]
 * @returns {{ ms: number, minutes: number, label: string, permanent?: boolean } | null}
 */
export function releaseRemaining(releaseUntil, now, opts = {}) {
  if (opts?.permanent === true || releaseUntil === RELEASE_PERMANENT) {
    return { permanent: true, ms: Infinity, minutes: Infinity, label: '' };
  }
  const end = releaseUntil ? Date.parse(releaseUntil) : NaN;
  if (!Number.isFinite(end) || end <= now) return null;
  const ms = end - now;
  const total = Math.ceil(ms / 1000);
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return { ms, minutes: Math.ceil(ms / 60000), label: h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}` };
}

/**
 * Whether the runner policy would accept the device right now. Mirrors the
 * server rule for the default selection only; the server stays authoritative.
 * @param {Record<string, any>} row @param {number} now
 */
export function isTestAllowed(row, now) {
  if (!row?.connected) return false;
  if (row.kind === 'emulator') return true;
  if (row.kind !== 'registered' || !row.device?.testPool) return false;
  const released = releaseRemaining(row.releaseUntil, now, { permanent: row.releasePermanent === true }) !== null;
  if (row.device.personal !== false && !released) return false;
  if (!row.use) return true;
  if (row.use.state === 'locked' || row.use.state === 'unknown') return false;
  return row.use.state === 'free' || (row.use.state === 'busy' && released);
}

/**
 * Places the user's current device first (exact client IP match before manual
 * `usedByMe` fallback) while keeping the relative order of other rows.
 * @param {Array<Record<string, any>>} fleet
 */
export function sortFleetRows(fleet) {
  const rank = (row) => (row?.isClient === true ? 0 : row?.device?.usedByMe === true ? 1 : 2);
  return [...(fleet || [])].sort((a, b) => rank(a) - rank(b));
}

/** Default multi-select: devices of the pool that are allowed now. */
export const defaultSelection = (fleet, now) => (fleet || []).filter((row) => isTestAllowed(row, now)).map(deviceTarget);

/**
 * Lease badge translation for a fleet tile. The `pairing` lease owner gets its
 * own label ("Pairing in progress"); other holders keep the generic label.
 * @param {{ ownerType?: string, owner?: string } | null | undefined} lease
 * @returns {{ ownerType: string, owner: string, key: string, params: Record<string, string> } | null}
 */
export function leaseBadge(lease) {
  if (!lease) return null;
  const ownerType = lease.ownerType || '';
  const owner = lease.owner || '';
  if (ownerType === 'pairing') {
    return { ownerType, owner, key: 'androidLab.leasePairing', params: {} };
  }
  return { ownerType, owner, key: 'androidLab.lease', params: { owner: ownerType || owner } };
}

/**
 * Tile presentation of a fleet row (labels are i18n keys).
 * @param {Record<string, any>} row @param {number} now
 */
export function fleetTile(row, now) {
  const device = row.device || null;
  const state = row.kind === 'unregistered' ? 'unregistered' : row.state || (row.connected ? 'connected' : 'offline');
  const facts = device?.androidFacts || null;
  const formFactor = device?.resolvedFormFactor || (row.kind === 'emulator' ? 'emulator' : '');
  return {
    target: deviceTarget(row),
    id: device?.id || '',
    serial: row.serial,
    name: device?.name || row.model || row.serial,
    model: facts?.model || row.model || '',
    android: facts?.androidVersion ? { version: facts.androidVersion, sdk: facts.sdk } : null,
    battery: facts?.battery || null,
    state,
    stateKey: `androidLab.state.${camel(state)}`,
    stateTone: state === 'connected' ? 'success' : state === 'tcpip-lost' || state === 'unregistered' ? 'warning' : 'neutral',
    formFactor,
    registered: Boolean(device),
    testPool: device?.testPool === true,
    personal: device ? device.personal !== false : false,
    usedByMe: device?.usedByMe === true,
    keepAwake: device?.keepAwake === true,
    isClient: row.isClient === true,
    tcpipPort: device?.adbTcpPort || 0,
    autoTcpip: device ? device.autoTcpip !== false : false,
    endpoints: device?.adbEndpoints || [],
    // Addresses the server learned for `adb connect`, newest first.
    adbAddresses: (device?.adbEndpoints || []).map((e) => `${e.via === 'vpn' ? 'VPN' : 'LAN'} ${e.host}:${e.port}`).join(' · '),
    isCurrentDevice: Boolean(row.isClient === true || device?.usedByMe === true),
    use: row.use?.state || '',
    useReason: row.use?.reason ? (row.use.foreground ? `${row.use.reason} (${row.use.foreground})` : row.use.reason) : '',
    lease: leaseBadge(row.lease),
    release: device ? releaseRemaining(row.releaseUntil, now, { permanent: row.releasePermanent === true }) : null,
    releasePermanent: Boolean(device && row.releasePermanent === true),
    allowed: isTestAllowed(row, now),
    // Registry scope: '' = global, otherwise the project folder name the device is assigned to.
    scope: device ? folderName(device.workspace) : '',
    // Every project folder of the device; empty = all projects.
    projects: device?.projects || (device?.workspace ? [device.workspace] : []),
    otherWorkspace: device ? '' : folderName(row.otherWorkspace),
    // A live USB/mDNS transport of this offline phone. Only a wireless-debugging one carries a new address.
    liveAlias: row.liveAlias?.serial ? { serial: row.liveAlias.serial, rebindable: /\._adb-tls-connect\._tcp\.?$/.test(row.liveAlias.serial) } : null,
    // Several offline entries could be this live phone; the owner has to tidy the registry first.
    ambiguous: Array.isArray(row.candidates) && row.candidates.length > 1,
    // An unregistered transport can be registered with one click.
    ...registerTarget(row),
  };
}

const HOST_PORT = /^([A-Za-z0-9.-]+):(\d{1,5})$/;
/**
 * `{ registerable, host, port }` for an unregistered connected transport. A USB or
 * mDNS one has no address yet: the server enables `adb tcpip` and reads it.
 * @param {Record<string, any>} row
 */
function registerTarget(row) {
  const none = { registerable: false, host: '', port: 0 };
  if (row.kind !== 'unregistered' || !row.connected) return none;
  const serial = String(row.serial || '');
  const m = HOST_PORT.exec(serial);
  if (!m) return serial && !serial.includes(':') && !serial.startsWith('emulator-') ? { ...none, registerable: true } : none;
  const port = Number(m[2]);
  return port >= 1 && port <= 65535 ? { registerable: true, host: m[1], port } : none;
}

/** Codes with a readable message in Settings → Devices (`androidLab.errorCode.*`); the rest show the raw code. */
const KNOWN_ERROR_CODES = Object.freeze({
  'device-busy': 'deviceBusy',
  'device-not-found': 'deviceNotFound',
  forbidden: 'forbidden',
  'csrf-required': 'csrfRequired',
  'use-android-fleet-route': 'useFleetRoute',
  'device-not-active': 'deviceNotActive',
  'device-mismatch': 'deviceMismatch',
  'projects-changed': 'projectsChanged',
  'project-limit': 'projectLimit',
  'helper-conflict': 'helperConflict',
  'tcpip-switch-failed': 'tcpipSwitchFailed',
  'endpoint-not-private': 'endpointNotPrivate',
  'endpoint-unknown': 'endpointUnknown',
  'endpoint-limit': 'endpointLimit',
  'invalid-host': 'invalidHost',
  'connect-failed': 'connectFailed',
});

/**
 * i18n key and params for an API error code. A bare `http-4xx` code means the server answered
 * without a JSON body (a layer in front of the route), which gets its own explanation instead of
 * a raw status string.
 * @param {string|null|undefined} code @returns {{ key: string, params: Record<string, string> }}
 */
export function errorCodeLabel(code) {
  const value = String(code || '');
  const known = KNOWN_ERROR_CODES[value];
  if (known) return { key: `androidLab.errorCode.${known}`, params: {} };
  const http = /^http-(\d{3})$/.exec(value);
  if (http) return { key: 'androidLab.errorCode.httpNoBody', params: { status: http[1] } };
  return { key: 'androidLab.errorCode.other', params: { code: value || 'unknown' } };
}

/** Hardware serial recorded in the facts of a registered entry, '' when unknown. @param {Record<string, any>} row */
const factsSerial = (row) => String(row?.device?.androidFacts?.serialno || '').trim().toLowerCase();
const looseKey = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Registered entries that stand for the same phone. `same` = identical hardware serial; `possible`
 * = no serial on either side but the same model. Keyed by the entry's registry id.
 * @param {Array<Record<string, any>>} rows fleet rows
 * @returns {Map<string, { kind: 'same' | 'possible', peers: string[] }>}
 */
export function findDuplicateEntries(rows) {
  const registered = (rows || []).filter((row) => row?.device?.id);
  /** @type {Map<string, { kind: 'same' | 'possible', peers: string[] }>} */
  const out = new Map();
  const group = (keyOf, kind) => {
    const buckets = new Map();
    for (const row of registered) {
      const key = keyOf(row);
      if (!key) continue;
      buckets.set(key, [...(buckets.get(key) || []), row]);
    }
    for (const members of buckets.values()) {
      if (members.length < 2) continue;
      for (const row of members) {
        if (out.get(row.device.id)?.kind === 'same') continue;
        out.set(row.device.id, { kind, peers: members.filter((m) => m !== row).map((m) => m.device.id) });
      }
    }
  };
  group((row) => factsSerial(row), 'same');
  group((row) => (factsSerial(row) ? '' : looseKey(row.device.androidFacts?.model || row.device.name)), 'possible');
  return out;
}

/**
 * The entry a row can safely be merged with: same hardware serial or the same
 * `host:port`. A shared model name alone is not enough.
 * @param {Record<string, any>} row @param {Array<Record<string, any>>} rows fleet rows
 * @returns {Record<string, any>|null}
 */
export function mergeCandidate(row, rows) {
  if (!row?.device?.id) return null;
  const serial = factsSerial(row);
  const address = (r) => (r.device.host ? `${r.device.host}:${r.device.port}` : '');
  return (rows || []).find((other) => other?.device?.id && other.device.id !== row.device.id
    && (serial && factsSerial(other) ? factsSerial(other) === serial : Boolean(address(row)) && address(other) === address(row))) || null;
}

/**
 * Offline registered entries that duplicate a connected one: the safe candidates of "Remove stale
 * entries". A connected entry is never returned.
 * @param {Array<Record<string, any>>} rows fleet rows
 * @returns {Array<{ id: string, name: string, serial: string }>}
 */
export function findStaleEntries(rows) {
  const duplicates = findDuplicateEntries(rows);
  const byId = new Map((rows || []).filter((row) => row?.device?.id).map((row) => [row.device.id, row]));
  const out = [];
  for (const row of byId.values()) {
    if (row.connected) continue;
    const dup = duplicates.get(row.device.id);
    if (dup && dup.peers.some((peer) => byId.get(peer)?.connected)) out.push({ id: row.device.id, name: row.device.name || row.serial, serial: row.serial });
  }
  return out;
}

/**
 * Splits the rows the Devices settings page can act on into its three groups.
 * @param {Array<Record<string, any>>} rows fleet rows @param {number} now
 * @returns {{ connected: any[], offline: any[], toRegister: any[] }}
 */
export function groupDeviceRows(rows, now) {
  const groups = { connected: [], offline: [], toRegister: [] };
  for (const row of rows || []) {
    const tile = fleetTile(row, now);
    if (tile.registered) (row.connected ? groups.connected : groups.offline).push(row);
    else if (tile.registerable || tile.ambiguous) groups.toRegister.push(row);
  }
  return groups;
}

/** Last path segment of a workspace folder (POSIX or Windows), '' when unset. @param {unknown} folder */
export function folderName(folder) {
  const parts = String(folder || '').split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

/**
 * Device × column matrix. Columns are flow steps, instrumentation tests or
 * runner steps, plus screenshots that no step references. Order follows the
 * first device that reported the column, so tablets and phones line up.
 * @param {Record<string, any>|null} run
 */
export function buildMatrix(run) {
  /** @type {Array<{ key: string, label: string, kind: 'step'|'test'|'shot' }>} */
  const columns = [];
  const seen = new Set();
  const addColumn = (key, label, kind) => { if (!seen.has(key)) { seen.add(key); columns.push({ key, label, kind }); } };
  const rows = (run?.devices || []).map((entry) => {
    /** @type {Record<string, { status: string, tone: string, screenshot?: string, error?: string }>} */
    const cells = {};
    const referenced = new Set();
    if (Array.isArray(entry.flow)) {
      for (const step of entry.flow) {
        const key = `flow:${step.index}`;
        addColumn(key, `${step.index + 1}. ${step.action}`, 'step');
        const file = step.detail?.file;
        if (file) referenced.add(file);
        cells[key] = { status: step.status, tone: statusTone(step.status), ...(file ? { screenshot: file } : {}), ...(step.detail?.error ? { error: step.detail.error } : {}) };
      }
    } else if (Array.isArray(entry.tests?.testcases)) {
      for (const test of entry.tests.testcases) {
        const key = `test:${test.classname}#${test.name}`;
        addColumn(key, test.name, 'test');
        cells[key] = { status: test.status, tone: statusTone(test.status) };
      }
    } else {
      for (const step of entry.steps || []) {
        const key = `step:${step.name}`;
        addColumn(key, step.name, 'step');
        cells[key] = { status: step.status, tone: statusTone(step.status) };
      }
    }
    for (const file of entry.artifacts?.screenshots || []) {
      if (referenced.has(file)) continue;
      const key = `shot:${file}`;
      addColumn(key, file.replace(/^screenshots\//, '').replace(/\.png$/, ''), 'shot');
      cells[key] = { status: 'passed', tone: 'success', screenshot: file };
    }
    return {
      key: entry.key,
      target: entry.deviceId || entry.serial || '',
      name: entry.name || entry.serial || entry.key,
      status: entry.status,
      tone: statusTone(entry.status),
      reason: reasonLabel(entry.reason),
      crashes: entry.crashes || [],
      anrs: entry.anrs || [],
      logcatTail: entry.crashes?.length || entry.anrs?.length || entry.status === 'crash' ? String(entry.logcatTail || '') : '',
      cells,
    };
  });
  return { columns, rows };
}

/** Devices of one column that have a screenshot (the preview switches between them). */
export function screenshotsForColumn(matrix, columnKey) {
  return matrix.rows.filter((row) => row.cells[columnKey]?.screenshot).map((row) => ({ rowKey: row.key, name: row.name, file: /** @type {string} */ (row.cells[columnKey].screenshot) }));
}

/** Targets of "retry failed devices": only devices that ran and failed, deduplicated. */
export function retryTargets(run) {
  const out = [];
  for (const entry of run?.devices || []) {
    if (!RETRY_STATUSES.includes(entry.status)) continue;
    const target = entry.deviceId || entry.serial;
    if (target && !out.includes(target)) out.push(target);
  }
  return out;
}

/** Status per device of two runs; `changed` marks a different result (missing counts as a change). */
export function compareRuns(before, after) {
  const map = new Map();
  for (const [side, run] of [['before', before], ['after', after]]) {
    for (const entry of run?.devices || []) {
      const row = map.get(entry.key) || { key: entry.key, name: entry.name || entry.key, before: null, after: null };
      row[side] = entry.status;
      map.set(entry.key, row);
    }
  }
  return [...map.values()].map((row) => ({ ...row, changed: row.before !== row.after }));
}

/** Device statuses of a run that has not finished on that device yet (the runner sets `running` on assignment). */
export const IN_RUN_DEVICE_STATUSES = Object.freeze(['pending', 'running']);
export const isDeviceInRun = (status) => IN_RUN_DEVICE_STATUSES.includes(status);

/** Compact progress of a run: finished devices out of all non-rejected ones. */
export function runProgress(run) {
  const devices = (run?.devices || []).filter((d) => d.status !== 'rejected');
  const done = devices.filter((d) => !isDeviceInRun(d.status)).length;
  return { done, total: devices.length };
}

/** Run timestamp in the Cretli UI language (not the browser locale). @param {string} iso @param {string} lang */
export function formatRunTime(iso, lang) {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString(lang || 'en');
}

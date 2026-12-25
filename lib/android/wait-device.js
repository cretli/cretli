/**
 * Bounded, read-only wait for one specified Android device (`android_wait_dev`).
 *
 * The wait only observes: it never takes or renews a lease, never connects or
 * reconnects a transport, never raises a consent card and never moves to
 * another target. The requested target is pinned at the first observation
 * (registry entry and hardware serial, or emulator instance generation); when
 * the same serial stops meaning the same hardware the wait ends with
 * `target-changed` / `emulator-uncertain` instead of following it.
 *
 * It deliberately does not use `fleet.list`, whose background address linking
 * can run `adb tcpip` / `adb connect` and repoint registry entries.
 *
 * Results never carry a lease owner, a workspace path or a foreground app; a
 * device of another project is just `not-accessible`.
 */

import { androidError, resolveAndroidAdbPath, runAdb, SERIAL } from './adb.js';
import { getAndroidAccessPolicy, POLICY_ERRORS } from './access-policy.js';
import { getAndroidDeviceAccessConsent } from './device-access-consent.js';
import { getDeviceLeaseManager } from './device-lease.js';
import { getAndroidEmulatorService } from './emulator.js';
import { getAndroidFleet, hardwareSerial, transportHardwareSerial } from './fleet.js';

export const WAIT_DEFAULT_TIMEOUT_MS = 20_000;
/** Stays under the 30 s HTTP budget of the MCP bridge; longer waits are repeated calls. */
export const WAIT_MAX_TIMEOUT_MS = 25_000;
export const WAIT_POLL_MS = 1000;
export const WAIT_MAX_PER_CALLER = 8;
/**
 * Observation budget of `timeout_ms: 0` ("observe once"). A positive timeout is
 * a strict bound of its own, including the first observation.
 */
export const WAIT_MIN_OBSERVATION_MS = 2000;
const SHARED_FRESH_MS = 500;
const MAX_SHARED_ENTRIES = 256;
const MAX_RESERVATION_RETRY_MS = 30_000;

/**
 * Every state the wait can report.
 * - `wait`: polling may resolve it, so the call keeps waiting.
 * - `retry`: `after-delay` repeats the same call, `after-action` needs
 *   `nextAction` first, `never` cannot succeed for this target.
 */
export const WAIT_STATES = Object.freeze({
  ready: { wait: false, retry: 'never', next: 'proceed', hint: 'The device is usable now. Take android_lease before a longer series of actions; this read reserved nothing.' },
  'needs-verification': { wait: false, retry: 'after-action', next: 'android_screenshot', hint: 'A person controlled the device. Read a fresh screenshot before any change.' },
  offline: { wait: true, retry: 'after-delay', next: 'android_connect', hint: 'The device is not connected. Run android_connect or ask the owner to check the phone and network.' },
  'tcpip-lost': { wait: false, retry: 'after-action', next: 'android_connect', hint: 'TCP ADB is not listening. Run android_connect; if it still fails the owner must connect USB and enable TCP ADB again.' },
  unauthorized: { wait: true, retry: 'after-delay', next: 'ask-owner-authorize', hint: 'The phone refuses this ADB host. The owner must accept the USB debugging prompt.' },
  booting: { wait: true, retry: 'after-delay', next: 'wait', hint: 'The emulator is still booting. Call again.' },
  locked: { wait: true, retry: 'after-delay', next: 'ask-owner-unlock', hint: 'The screen is locked. Ask the owner to unlock it; do not try to unlock it yourself.' },
  'in-human-use': { wait: true, retry: 'after-delay', next: 'wait', hint: 'A person is using the device. Wait, or ask the owner to hand it over.' },
  'use-unknown': { wait: true, retry: 'after-delay', next: 'wait', hint: 'The device use could not be determined, so it counts as in use. Call again.' },
  reserved: { wait: true, retry: 'after-delay', next: 'wait', hint: 'Another holder has a reservation. Wait for it to end; do not switch to another device without being asked.' },
  'consent-pending': { wait: true, retry: 'after-delay', next: 'ask-owner-answer-card', hint: 'The device access card is waiting for the user.' },
  'not-released': { wait: false, retry: 'after-action', next: 'request-access', hint: 'A personal device that was not handed over. android_screenshot raises the access card; the owner may also release it in Devices -> Android.' },
  'access-denied': { wait: false, retry: 'never', next: 'stop', hint: 'The user did not allow access. Do not run any device action and do not retry unless the user asks.' },
  'not-accessible': { wait: false, retry: 'never', next: 'android_fleet', hint: 'This device is not a test pool member available to this project.' },
  'target-changed': { wait: false, retry: 'after-action', next: 'android_fleet', hint: 'The requested address no longer means the same device. Check android_fleet and call again with an explicit target.' },
  'emulator-uncertain': { wait: false, retry: 'after-action', next: 'android_devices', hint: 'The emulator instance cannot be identified safely (replaced, closing or uncertain assignment). Check android_devices or use android_acquire.' },
  'adb-unavailable': { wait: false, retry: 'after-action', next: 'ask-owner-adb', hint: 'ADB is not available on the Cretli host.' },
  'probe-failed': { wait: true, retry: 'after-delay', next: 'wait', hint: 'The device could not be read. Call again.' },
  cancelled: { wait: false, retry: 'after-action', next: 'none', hint: 'The wait was cancelled. No device action was run.' },
});

/** Parses every `adb devices` row, including `offline` and `unauthorized` ones. */
export function parseAdbStates(output) {
  const states = new Map();
  for (const line of String(output || '').split(/\r?\n/)) {
    // Skip the header and adb daemon notices.
    if (/^\s*(?:List of devices|\*)/.test(line)) continue;
    const [serial, state] = line.trim().split(/\s+/);
    if (state && SERIAL.test(serial)) states.set(serial, state);
  }
  return states;
}

/** One in-flight (or just finished) read per key, shared by concurrent waiters. */
function createSharedReads({ now, freshMs }) {
  const entries = new Map();
  return (key, fn) => {
    const hit = entries.get(key);
    if (hit && (hit.pending || now() - hit.at < freshMs)) return hit.promise;
    const entry = { pending: true, at: 0, promise: null };
    entry.promise = Promise.resolve().then(fn).then(
      (value) => { entry.pending = false; entry.at = now(); return value; },
      (err) => { if (entries.get(key) === entry) entries.delete(key); throw err; },
    );
    // Every waiter may have left before the read fails.
    entry.promise.catch(() => {});
    if (entries.size >= MAX_SHARED_ENTRIES) entries.delete(entries.keys().next().value);
    entries.set(key, entry);
    return entry.promise;
  };
}

/** Settles with the value, or earlier on abort / after `ms`; the underlying read is not cancelled. */
function bounded(promise, signal, ms) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return resolve({ aborted: true });
    let timer = null;
    const finish = (settle, value) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      settle(value);
    };
    const onAbort = () => finish(resolve, { aborted: true });
    timer = setTimeout(() => finish(resolve, { expired: true }), Math.max(0, ms));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then((value) => finish(resolve, { value }), (err) => finish(reject, err));
  });
}

const sleep = (ms, signal) => bounded(new Promise(() => {}), signal, ms);

/**
 * @param {{
 *   fleet?: ReturnType<typeof getAndroidFleet>, policy?: ReturnType<typeof getAndroidAccessPolicy>,
 *   leases?: ReturnType<typeof getDeviceLeaseManager>, emulator?: any,
 *   accessConsent?: ReturnType<typeof getAndroidDeviceAccessConsent>,
 *   runner?: typeof runAdb, getAdbPath?: () => string, now?: () => number, pollMs?: number, freshMs?: number,
 * }} [options]
 */
export function createAndroidDeviceWait(options = {}) {
  const fleet = () => options.fleet || getAndroidFleet();
  const policy = () => options.policy || getAndroidAccessPolicy();
  const leases = () => options.leases || getDeviceLeaseManager();
  const emulator = () => options.emulator || getAndroidEmulatorService();
  const consent = () => options.accessConsent || getAndroidDeviceAccessConsent();
  const runner = options.runner || runAdb;
  const getAdbPath = options.getAdbPath || resolveAndroidAdbPath;
  const now = options.now || Date.now;
  const pollMs = options.pollMs ?? WAIT_POLL_MS;
  const shared = createSharedReads({ now, freshMs: options.freshMs ?? SHARED_FRESH_MS });
  /** @type {Map<string, Set<{ requestId: string | null, controller: AbortController }>>} */
  const waiters = new Map();

  const adbRead = (args, maxBuffer = 4096) => leases().withDeviceSlot(null, async () => (await runner(getAdbPath(), args, { timeout: 5000, maxBuffer })).toString('utf8'));
  const adbStates = () => shared('states', async () => parseAdbStates(await adbRead(['devices'], 256 * 1024)));
  const getprop = (serial, name) => shared(`prop ${name} ${serial}`, async () => (await adbRead(['-s', serial, 'shell', 'getprop', name])).trim());

  /** Shared access-policy verdict; concurrent waiters with the same view run the screen probes once. */
  const verdict = (serial, { workspace, allowPackages, requireScreenFree }) => {
    const packages = [...allowPackages].sort();
    return shared(`policy ${JSON.stringify([serial, workspace || '', packages, requireScreenFree])}`, async () => {
      try {
        await policy().check(serial, { workspace, allowPackages: packages, requireScreenFree });
        return { ok: true };
      } catch (err) {
        const { code, use, deviceId } = /** @type {any} */ (err);
        return { ok: false, code: String(code || ''), useState: use?.state || '', deviceId: deviceId || '' };
      }
    });
  };

  /** Registry entry by id in this workspace, or null. */
  const entryOf = (id, workspace) => {
    try { return fleet().describeEntry(id, { workspace }); } catch (err) {
      if (/** @type {any} */ (err)?.code === 'device-not-found') return null;
      throw err;
    }
  };

  /** A reservation of the target (or of a USB/mDNS alias of the same phone) held by someone else. */
  const foreignLease = (serial, hardware, owner) => {
    const direct = leases().get(serial);
    if (direct && direct.owner !== owner) return direct;
    if (!hardware) return null;
    return (leases().list() || []).find((lease) => lease.owner !== owner && lease.serial !== serial && transportHardwareSerial(lease.serial) === hardware) || null;
  };

  const leaseResult = (lease) => {
    const remaining = Date.parse(lease.expiresAt) - now();
    return {
      state: lease.ownerType === 'live' ? 'in-human-use' : 'reserved',
      ...(lease.ownerType === 'live' ? { reason: 'live-control' } : {}),
      lease: { ownerType: lease.ownerType, expiresAt: lease.expiresAt },
      retryAfterMs: Math.min(MAX_RESERVATION_RETRY_MS, Math.max(pollMs, Number.isFinite(remaining) ? remaining : pollMs)),
    };
  };

  /**
   * One observation of the pinned target. `pin` persists across the polls of
   * one call and is the only memory of what was asked for.
   */
  async function observe(pin, ctx) {
    const { workspace } = ctx;
    if (pin.id) {
      const entry = entryOf(pin.id, workspace);
      if (!entry) return { state: 'not-accessible' };
      if (!pin.serial) {
        if (!entry.serial) return { state: 'offline', reason: 'no-address' };
        pin.serial = entry.serial;
      }
      // The entry moved to another address: report it, never follow it.
      if (entry.serial !== pin.serial) return { state: 'target-changed', reason: 'address-changed', currentSerial: entry.serial || null };
      if (pin.hardware && entry.serialno && entry.serialno !== pin.hardware) return { state: 'target-changed', reason: 'hardware-mismatch' };
    }
    const target = fleet().resolve(pin.serial, { workspace });
    if (target.kind === 'forbidden-emulator') return target.reason === 'assignment-uncertain' ? { state: 'emulator-uncertain', reason: 'assignment-uncertain' } : { state: 'not-accessible' };
    if (target.kind === 'unregistered') return pin.id ? { state: 'target-changed', reason: 'registration-changed' } : { state: 'not-accessible' };
    if (target.kind === 'registered') {
      if (target.entry.testPool !== true) return { state: 'not-accessible' };
      if (pin.id && pin.id !== target.entry.id) return { state: 'target-changed', reason: 'registration-changed' };
      pin.id = target.entry.id;
      pin.hardware ||= hardwareSerial(target.entry.androidFacts?.serialno);
    } else if (pin.id) return { state: 'target-changed', reason: 'registration-changed' };
    return target.kind === 'emulator' ? observeEmulator(pin, ctx) : observePhone(pin, ctx);
  }

  async function observeEmulator(pin, ctx) {
    const record = emulator().getManagedRecord?.(pin.serial) || null;
    const state = (await adbStates()).get(pin.serial);
    const generation = record?.generation ?? null;
    if (pin.seen && pin.generation !== generation) return { state: 'emulator-uncertain', reason: 'instance-replaced' };
    // An unmanaged emulator has no generation, so one that left adb and returned,
    // or that lost and regained `device`, may be another instance. One that has
    // only been `offline` so far is just still coming up.
    if (generation === null && ((pin.vanished && state) || (pin.dropped && state === 'device'))) {
      return { state: 'emulator-uncertain', reason: 'instance-may-have-changed' };
    }
    if (record || state) { pin.seen = true; pin.generation = generation; }
    if (!state && pin.seen) pin.vanished = true;
    if (state === 'device') pin.wasDevice = true;
    else if (pin.wasDevice) pin.dropped = true;
    if (record?.closing) return { state: 'emulator-uncertain', reason: 'closing' };
    if (record?.projectUncertain) return { state: 'emulator-uncertain', reason: 'assignment-uncertain' };
    if (state !== 'device') {
      return record ? { state: 'booting', generation } : { state: 'offline' };
    }
    if (await getprop(pin.serial, 'sys.boot_completed') !== '1') return { state: 'booting', ...(generation !== null ? { generation } : {}) };
    return { ...(await usability(pin, ctx)), ...(generation !== null ? { generation } : {}) };
  }

  async function observePhone(pin, ctx) {
    const states = await adbStates();
    const state = states.get(pin.serial);
    if (state === 'unauthorized') return { state: 'unauthorized' };
    if (state !== 'device') {
      if (fleet().connectionState?.(pin.id) === 'tcpip-lost') return { state: 'tcpip-lost' };
      // The same phone on USB or wireless debugging: a hint only, the target stays.
      const alias = Boolean(pin.hardware) && [...states.keys()].some((serial) => serial !== pin.serial && transportHardwareSerial(serial) === pin.hardware);
      return { state: 'offline', ...(state ? { reason: `adb-${state.slice(0, 32)}` } : {}), ...(alias ? { aliasConnected: true } : {}) };
    }
    if (pin.hardware) {
      const actual = hardwareSerial(await getprop(pin.serial, 'ro.serialno'));
      if (!actual) return { state: 'probe-failed', reason: 'identity-unreadable' };
      if (actual !== pin.hardware) return { state: 'target-changed', reason: 'hardware-mismatch' };
    }
    return usability(pin, ctx);
  }

  /** Reservation, access policy and human use of a connected target. */
  async function usability(pin, { workspace, owner, chatId, allowPackages, requireScreenFree }) {
    const held = foreignLease(pin.serial, pin.hardware, owner);
    if (held) return leaseResult(held);
    const result = await verdict(pin.serial, { workspace, allowPackages: allowPackages(pin.serial), requireScreenFree });
    if (!result.ok) {
      const consentable = result.code === POLICY_ERRORS.notReleased || (result.code === POLICY_ERRORS.inHumanUse && result.useState === 'busy');
      const answer = consentable && chatId && result.deviceId ? consent().peek?.(chatId, result.deviceId) : null;
      if (answer === 'deny' || answer === 'timeout') return { state: 'access-denied', reason: answer === 'deny' ? 'denied' : 'consent-expired' };
      if (answer === 'pending') return { state: 'consent-pending' };
      if (result.code === POLICY_ERRORS.notReleased) return { state: 'not-released' };
      if (result.code === POLICY_ERRORS.locked) return { state: 'locked' };
      if (result.code === POLICY_ERRORS.inHumanUse) return { state: result.useState === 'busy' ? 'in-human-use' : 'use-unknown' };
      if (result.code === POLICY_ERRORS.notInPool) return { state: 'not-accessible' };
      if (result.code === 'emulator-assignment-uncertain') return { state: 'emulator-uncertain', reason: 'assignment-uncertain' };
      return { state: 'probe-failed' };
    }
    // The reservation may have been taken while the probes ran.
    const late = foreignLease(pin.serial, pin.hardware, owner);
    if (late) return leaseResult(late);
    try { leases().assertStateVerified?.(pin.serial, owner); } catch { return { state: 'needs-verification' }; }
    return { state: 'ready', ownLease: leases().holds(pin.serial, owner) };
  }

  const safeObserve = async (pin, ctx) => {
    try { return await observe(pin, ctx); } catch (err) {
      const code = /** @type {any} */ (err)?.code;
      return code === 'adb-missing' ? { state: 'adb-unavailable' } : { state: 'probe-failed' };
    }
  };

  function shape(pin, observation, { timedOut, startedAt }) {
    const spec = WAIT_STATES[observation.state];
    const { state, retryAfterMs, ...details } = observation;
    return {
      schemaVersion: 1,
      target: { ...(pin.serial ? { serial: pin.serial } : {}), ...(pin.id ? { id: pin.id } : {}) },
      state,
      ready: state === 'ready',
      ...details,
      nextAction: { code: spec.next, hint: spec.hint },
      retry: spec.retry,
      ...(spec.retry === 'after-delay' ? { retryAfterMs: retryAfterMs ?? Math.max(pollMs, 1) } : {}),
      timedOut,
      waitedMs: Math.max(0, now() - startedAt),
    };
  }

  return {
    /**
     * Waits until the target is ready, reaches a state that polling cannot
     * change, the timeout passes or the call is cancelled.
     * @param {{ serial?: string, id?: string, workspace?: string, chatId?: string, owner: string,
     *   allowPackages?: (serial: string) => Iterable<string>, requireScreenFree?: boolean,
     *   timeoutMs?: number, requestId?: string | null, signal?: AbortSignal | null }} input
     */
    async wait({ serial, id, workspace, chatId = '', owner, allowPackages = () => [], requireScreenFree = true, timeoutMs = WAIT_DEFAULT_TIMEOUT_MS, requestId = null, signal = null }) {
      if ((serial === undefined) === (id === undefined)) throw androidError('invalid-input', 400);
      if (serial !== undefined && (typeof serial !== 'string' || !SERIAL.test(serial))) throw androidError('invalid-serial', 400);
      if (id !== undefined && (typeof id !== 'string' || !id || id.length > 128)) throw androidError('invalid-input', 400);
      if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > WAIT_MAX_TIMEOUT_MS) throw androidError('invalid-input', 400);
      const callerKey = JSON.stringify([owner, workspace || '']);
      const own = waiters.get(callerKey) || new Set();
      if (own.size >= WAIT_MAX_PER_CALLER) throw androidError('wait-limit', 429);
      const waiter = { requestId, controller: new AbortController() };
      own.add(waiter);
      waiters.set(callerKey, own);
      const onAbort = () => waiter.controller.abort();
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });

      const startedAt = now();
      const deadline = startedAt + timeoutMs;
      const abort = waiter.controller.signal;
      /** @type {{ serial: string, id: string, hardware: string, seen: boolean, wasDevice: boolean, dropped: boolean, vanished: boolean, generation: number | null }} */
      const pin = { serial: serial || '', id: id || '', hardware: '', seen: false, wasDevice: false, dropped: false, vanished: false, generation: null };
      let last = null;
      try {
        for (;;) {
          const budget = timeoutMs === 0 ? WAIT_MIN_OBSERVATION_MS : deadline - now();
          const ctx = { workspace, chatId, owner, requireScreenFree, allowPackages };
          const read = await bounded(safeObserve(pin, ctx), abort, budget);
          if (read.aborted) return shape(pin, { state: 'cancelled' }, { timedOut: false, startedAt });
          if (read.expired) return shape(pin, last || { state: 'probe-failed', reason: 'observation-timeout' }, { timedOut: true, startedAt });
          last = read.value;
          if (!WAIT_STATES[last.state].wait) return shape(pin, last, { timedOut: false, startedAt });
          const remaining = deadline - now();
          if (remaining <= 0) return shape(pin, last, { timedOut: true, startedAt });
          const pause = await sleep(Math.min(pollMs, remaining), abort);
          if (pause.aborted) return shape(pin, { state: 'cancelled' }, { timedOut: false, startedAt });
          if (now() >= deadline) return shape(pin, last, { timedOut: true, startedAt });
        }
      } finally {
        signal?.removeEventListener('abort', onAbort);
        own.delete(waiter);
        if (!own.size && waiters.get(callerKey) === own) waiters.delete(callerKey);
      }
    },

    /** Cancels this caller's waits (all of them, or the one with `requestId`). */
    cancel({ owner, workspace, requestId = null }) {
      let cancelled = 0;
      for (const waiter of waiters.get(JSON.stringify([owner, workspace || ''])) || []) {
        if (requestId !== null && waiter.requestId !== requestId) continue;
        waiter.controller.abort();
        cancelled++;
      }
      return { cancelled };
    },
  };
}

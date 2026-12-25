import { createHash, randomBytes } from 'node:crypto';
import { loadSharp } from '../load-sharp.js';
import { getAndroidActionEvents } from './action-events.js';
import { androidError, MAX_SCREENSHOT_BYTES, parseAndroidDevices, resolveAndroidAdbPath, runAdb } from './adb.js';
import { getDeviceLeaseManager, MAX_LEASE_MS } from './device-lease.js';
import { getAndroidEmulatorService, normalizeProjectKey } from './emulator.js';

export const LIVE_QUALITY = Object.freeze({ low: { size: 960, quality: 45 }, medium: { size: 1280, quality: 65 }, high: { size: 1920, quality: 82 } });
const KEYS = new Set([3, 4, 187, 66, 67, 61, 111, 19, 20, 21, 22, 23, 24, 25, 26, 82]);
const MAX_SESSION_MS = 30 * 60 * 1000;
/** An idle events request is answered after this long; the view then asks again. */
const EVENTS_WAIT_MS = 8000;
export const LIVE_MODES = Object.freeze(['control', 'observe']);

/** Android versions use either a three- or four-word header, followed by packed RGBA. */
export function parseRawScreencap(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12 || bytes.length > MAX_SCREENSHOT_BYTES) throw androidError('invalid-screenshot');
  const width = bytes.readUInt32LE(0), height = bytes.readUInt32LE(4), format = bytes.readUInt32LE(8);
  if (!width || !height || width > 8192 || height > 8192 || width * height > 16000000 || format !== 1) throw androidError('invalid-screenshot');
  const offset = bytes.length - width * height * 4;
  if (offset !== 12 && offset !== 16) throw androidError('invalid-screenshot');
  return { width, height, orientation: width > height ? 'landscape' : 'portrait', pixels: bytes.subarray(offset) };
}

/** adb shell joins argv remotely: quote even validated printable ASCII as one shell word. */
export function quoteAndroidText(text) {
  return "'" + text.replaceAll("'", "'\\''").replaceAll(' ', '%s') + "'";
}

export function validateInput(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) throw androidError('invalid-input', 400);
  const clean = { type: event.type };
  const coordinate = (key) => {
    if (typeof event[key] !== 'number' || !Number.isFinite(event[key]) || event[key] < 0 || event[key] > 1) throw androidError('invalid-input', 400);
    clean[key] = event[key];
  };
  const duration = (key) => {
    if (!Number.isInteger(event[key]) || event[key] < 1 || event[key] > 3000) throw androidError('invalid-input', 400);
    clean[key] = event[key];
  };
  switch (event.type) {
    case 'tap': coordinate('x'); coordinate('y'); break;
    case 'hold': coordinate('x'); coordinate('y'); duration('ms'); break;
    case 'swipe': for (const key of ['x1', 'y1', 'x2', 'y2']) coordinate(key); duration('durationMs'); break;
    case 'key':
      if (!KEYS.has(event.code)) throw androidError('invalid-input', 400);
      clean.code = event.code; break;
    case 'text':
      if (typeof event.text !== 'string' || !event.text.length || event.text.length > 512) throw androidError('invalid-input', 400);
      if ([...event.text].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) > 126)) throw androidError('text-unsupported', 400);
      clean.text = event.text; break;
    default: throw androidError('invalid-input', 400);
  }
  return clean;
}

/** Coordinates refer to the current screencap, which ADB already rotates with the display. */
export function inputArgs(event, screen) {
  if (event.type === 'text') return ['input', 'text', quoteAndroidText(event.text)];
  if (event.type === 'key') return ['input', 'keyevent', String(event.code)];
  if (!screen) throw androidError('frame-required', 409);
  const x = (n) => String(Math.round(n * (screen.width - 1)));
  const y = (n) => String(Math.round(n * (screen.height - 1)));
  if (event.type === 'tap') return ['input', 'tap', x(event.x), y(event.y)];
  if (event.type === 'hold') return ['input', 'swipe', x(event.x), y(event.y), x(event.x), y(event.y), String(event.ms)];
  return ['input', 'swipe', x(event.x1), y(event.y1), x(event.x2), y(event.y2), String(event.durationMs)];
}

/** The action event of a validated live input; typed text is reduced to its length. */
function inputAction(event, workspace) {
  const action = { actor: /** @type {const} */ ('human'), tool: 'live', kind: event.type, unit: true, workspace };
  if (event.type === 'text') return { ...action, length: event.text.length };
  if (event.type === 'key') return { ...action, code: event.code };
  if (event.type === 'swipe') return { ...action, from: { x: event.x1, y: event.y1 }, to: { x: event.x2, y: event.y2 }, durationMs: event.durationMs };
  return { ...action, point: { x: event.x, y: event.y }, ...(event.type === 'hold' ? { durationMs: event.ms } : {}) };
}

async function encodeFrame(screen, preset) {
  const sharp = await loadSharp();
  if (!sharp) throw androidError('sharp-unavailable', 503);
  return sharp(screen.pixels, { raw: { width: screen.width, height: screen.height, channels: 4 } })
    .resize({ width: preset.size, height: preset.size, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: preset.quality }).toBuffer();
}

/**
 * Per-device sessions; input and capture have independent, bounded lanes with
 * no backlog. A `control` session holds the shared device lease
 * `live:<leaseId>` (renewed on every request), so it conflicts with MCP tools
 * and test runs. An `observe` session takes no lease, only receives frames and
 * may run next to a foreign lease; at most one observer per device.
 */
export function createAndroidLiveService({ runner = runAdb, getAdbPath = resolveAndroidAdbPath, encode = encodeFrame, now = Date.now, leaseMs = 15000, leases = getDeviceLeaseManager(), emulator = null, actions = getAndroidActionEvents(), eventsWaitMs = EVENTS_WAIT_MS } = {}) {
  const emulatorSvc = () => emulator || getAndroidEmulatorService();
  const sessions = new Map(), devices = new Map(), observers = new Map();
  const leaseTtl = Math.min(leaseMs, MAX_LEASE_MS);
  const leaseOwner = (s) => `live:${s.leaseId}`;
  function close(s) {
    if (s.closed) return;
    s.closed = true;
    clearTimeout(s.timer); s.abort.abort();
    sessions.delete(s.id);
    const slots = s.mode === 'observe' ? observers : devices;
    if (slots.get(s.serial) === s) slots.delete(s.serial);
    if (s.mode === 'control') leases.release(s.serial, leaseOwner(s));
    emulatorSvc()?.endLiveSession?.(s.serial, s.id);
  }
  function check(s) {
    if (sessions.get(s.id) !== s || now() >= s.started + MAX_SESSION_MS || now() >= s.touched + leaseMs) {
      close(s); throw androidError('session-expired', 410);
    }
  }
  function arm(s) {
    clearTimeout(s.timer);
    s.timer = setTimeout(() => close(s), Math.min(leaseMs, s.started + MAX_SESSION_MS - now()));
    s.timer.unref?.();
  }
  /** Session of this owner, without prolonging it. */
  function verify(owner, id, opts = {}) {
    const s = sessions.get(id);
    if (!s || !owner || s.owner !== owner) throw androidError('session-expired', 410);
    if (s.workspace && opts.workspace && normalizeProjectKey(s.workspace) !== normalizeProjectKey(opts.workspace)) {
      throw androidError('device-not-in-pool', 403);
    }
    check(s);
    const access = emulatorSvc()?.checkProjectAccess?.(s.serial, { workspace: s.workspace });
    if (access && !access.allowed) {
      close(s);
      throw androidError(access.reason === 'assignment-uncertain' ? 'emulator-assignment-uncertain' : 'device-not-in-pool', 403);
    }
    if (s.generation !== null && access?.record?.generation !== s.generation) {
      close(s);
      throw androidError('session-expired', 410);
    }
    return s;
  }
  function own(owner, id, opts = {}) {
    const s = verify(owner, id, opts);
    s.touched = now(); arm(s);
    // A control session whose lease vanished (expired and taken) must stop.
    if (s.mode === 'control' && !leases.renew(s.serial, leaseOwner(s), leaseTtl, { generation: s.generation })) { close(s); throw androidError('session-expired', 410); }
    return s;
  }
  function controlling(s) {
    if (s.mode === 'observe') throw androidError('observer-read-only', 403);
    return s;
  }
  async function connected(s) {
    const bytes = await runner(s.adb, ['devices', '-l'], { timeout: 8000, maxBuffer: 256 * 1024, signal: s.abort.signal });
    check(s);
    if (!parseAndroidDevices(bytes.toString('utf8')).some((d) => d.serial === s.serial)) {
      close(s); throw androidError('device-not-active', 409);
    }
  }
  function validateStartOwnership(s, opts = {}) {
    const current = emulatorSvc()?.checkProjectAccess?.(s.serial, { workspace: s.workspace });
    if (current && !current.allowed) {
      throw androidError(current.reason === 'assignment-uncertain' ? 'emulator-assignment-uncertain' : 'device-not-in-pool', 403);
    }
    if (s.generation !== null && current?.record?.generation !== s.generation) {
      throw androidError('session-expired', 410);
    }
    if (s.workspace && opts.workspace && normalizeProjectKey(s.workspace) !== normalizeProjectKey(opts.workspace)) {
      throw androidError('device-not-in-pool', 403);
    }
    check(s);
    if (s.mode === 'control' && !leases.renew(s.serial, leaseOwner(s), leaseTtl, { generation: s.generation })) {
      throw androidError('session-expired', 410);
    }
  }
  async function lane(s, name, fn) {
    if (s[name]) throw androidError('android-busy', 409);
    s[name] = true;
    try { await connected(s); own(s.owner, s.id); const value = await fn(); own(s.owner, s.id); return value; }
    catch (err) { if (!err.status || err.status >= 500 || err.status === 410) close(s); throw err; }
    finally { s[name] = false; }
  }
  return {
    async start(owner, serial, quality = 'medium', mode = 'control', opts = {}) {
      if (!owner) throw androidError('forbidden', 403);
      if (typeof serial !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(serial)) throw androidError('invalid-serial', 400);
      if (typeof quality !== 'string' || !Object.hasOwn(LIVE_QUALITY, quality)) throw androidError('invalid-quality', 400);
      if (typeof mode !== 'string' || !LIVE_MODES.includes(mode)) throw androidError('invalid-mode', 400);
      const access = emulatorSvc()?.assertAccessible?.(serial, { workspace: opts.workspace });
      if (access?.record?.closing) throw androidError('device-busy', 409);
      const slots = mode === 'observe' ? observers : devices;
      const previous = slots.get(serial);
      if (previous) { try { check(previous); } catch { /* Expired sessions release their device reservation. */ } }
      if (slots.has(serial)) throw androidError('android-busy', 409);
      const generation = access?.record?.generation ?? null;
      const s = { id: randomBytes(24).toString('hex'), leaseId: randomBytes(8).toString('hex'), mode, owner, serial, quality, workspace: opts.workspace || '', generation, adb: getAdbPath(), started: now(), touched: now(), abort: new AbortController(), control: false, frameBusy: false, inputBusy: false, screen: null, hash: '', closed: false, eventsAfter: actions.latest, eventsAbort: null };
      // Taking the lease first makes a foreign holder fail fast with device-busy.
      if (mode === 'control') leases.acquire(serial, leaseOwner(s), { ttlMs: leaseTtl, generation });
      sessions.set(s.id, s); slots.set(serial, s); arm(s);
      emulatorSvc()?.beginLiveSession?.(serial, s.id);
      try {
        await connected(s);
        validateStartOwnership(s, opts);
        return { id: s.id, serial, quality, mode, expiresInMs: MAX_SESSION_MS };
      }
      catch (err) { close(s); throw err; }
    },
    async frame(owner, id, opts = {}) {
      const s = own(owner, id, opts);
      return lane(s, 'frameBusy', async () => {
        const bytes = await runner(s.adb, ['-s', s.serial, 'exec-out', 'screencap'], { timeout: 15000, maxBuffer: MAX_SCREENSHOT_BYTES, signal: s.abort.signal });
        check(s);
        emulatorSvc()?.noteActivity?.(s.serial);
        const screen = parseRawScreencap(bytes), hash = createHash('sha256').update(bytes).digest('hex');
        const metadata = { width: screen.width, height: screen.height, orientation: screen.orientation };
        actions.noteScreen(s.serial, metadata);
        if (hash === s.hash) return { ...metadata, jpeg: null };
        const jpeg = await encode(screen, LIVE_QUALITY[s.quality]);
        check(s); s.screen = metadata; s.hash = hash;
        return { ...metadata, jpeg };
      });
    },
    control(owner, id, enabled, opts = {}) {
      const s = controlling(own(owner, id, opts));
      if (typeof enabled !== 'boolean') throw androidError('invalid-input', 400);
      s.control = enabled;
    },
    async input(owner, id, event, opts = {}) {
      const s = controlling(own(owner, id, opts)), clean = validateInput(event);
      if (!s.control) throw androidError('control-disabled', 403);
      return lane(s, 'inputBusy', async () => {
        if (!s.control) throw androidError('control-disabled', 403);
        const args = inputArgs(clean, s.screen);
        // Device-changing work shares the per-serial slot with MCP tools and the runner.
        await leases.withDeviceSlot(s.serial, () => {
          controlling(own(owner, id, opts));
          if (!s.control) throw androidError('control-disabled', 403);
          return actions.track(s.serial, inputAction(clean, s.workspace), () => runner(s.adb, ['-s', s.serial, 'shell', ...args], { timeout: 8000, maxBuffer: 64 * 1024, signal: s.abort.signal }));
        });
        emulatorSvc()?.noteActivity?.(s.serial);
      });
    },
    /**
     * Actions since `after`, only from this session's lifetime: an earlier use of the same
     * serial may belong to another project. One request waits per session; a newer one ends it.
     * Asking never prolongs the session or its lease: only frames and input do.
     */
    async events(owner, id, after = 0, { signal, ...opts } = /** @type {any} */ ({})) {
      if (!Number.isSafeInteger(after) || after < 0) throw androidError('invalid-input', 400);
      const s = verify(owner, id, opts);
      s.eventsAbort?.abort();
      const wait = s.eventsAbort = new AbortController();
      const events = await actions.next(s.serial, { after, since: s.eventsAfter, workspace: s.workspace }, { timeoutMs: eventsWaitMs, signal: AbortSignal.any([wait.signal, s.abort.signal, ...(signal ? [signal] : [])]) });
      if (s.eventsAbort === wait) s.eventsAbort = null;
      verify(owner, id, opts);
      return events;
    },
    stop(owner, id, opts = {}) { close(own(owner, id, opts)); },
    hasActiveSession(serial) {
      return devices.has(serial) || observers.has(serial);
    },
    dispose() { for (const s of [...sessions.values()]) close(s); },
  };
}

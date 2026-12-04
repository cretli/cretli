import { createHash, randomBytes } from 'node:crypto';
import { loadSharp } from '../load-sharp.js';
import { androidError, MAX_SCREENSHOT_BYTES, parseAndroidDevices, resolveAndroidAdbPath, runAdb } from './adb.js';

export const LIVE_QUALITY = Object.freeze({ low: { size: 960, quality: 45 }, medium: { size: 1280, quality: 65 }, high: { size: 1920, quality: 82 } });
const KEYS = new Set([3, 4, 187, 66, 67, 61, 111, 19, 20, 21, 22, 23, 24, 25, 26, 82]);
const MAX_SESSION_MS = 30 * 60 * 1000;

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

async function encodeFrame(screen, preset) {
  const sharp = await loadSharp();
  if (!sharp) throw androidError('sharp-unavailable', 503);
  return sharp(screen.pixels, { raw: { width: screen.width, height: screen.height, channels: 4 } })
    .resize({ width: preset.size, height: preset.size, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: preset.quality }).toBuffer();
}

/** Per-device leases; input and capture have independent, bounded lanes with no backlog. */
export function createAndroidLiveService({ runner = runAdb, getAdbPath = resolveAndroidAdbPath, encode = encodeFrame, now = Date.now, leaseMs = 15000 } = {}) {
  const sessions = new Map(), devices = new Map();
  function close(s) {
    clearTimeout(s.timer); s.abort.abort();
    sessions.delete(s.id);
    if (devices.get(s.serial) === s) devices.delete(s.serial);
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
  function own(owner, id) {
    const s = sessions.get(id);
    if (!s || !owner || s.owner !== owner) throw androidError('session-expired', 410);
    check(s); s.touched = now(); arm(s); return s;
  }
  async function connected(s) {
    const bytes = await runner(s.adb, ['devices', '-l'], { timeout: 8000, maxBuffer: 256 * 1024, signal: s.abort.signal });
    check(s);
    if (!parseAndroidDevices(bytes.toString('utf8')).some((d) => d.serial === s.serial)) {
      close(s); throw androidError('device-not-active', 409);
    }
  }
  async function lane(s, name, fn) {
    if (s[name]) throw androidError('android-busy', 409);
    s[name] = true;
    try { await connected(s); const value = await fn(); check(s); return value; }
    catch (err) { if (!err.status || err.status >= 500 || err.status === 410) close(s); throw err; }
    finally { s[name] = false; }
  }
  return {
    async start(owner, serial, quality = 'medium') {
      if (!owner) throw androidError('forbidden', 403);
      if (typeof serial !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(serial)) throw androidError('invalid-serial', 400);
      if (typeof quality !== 'string' || !Object.hasOwn(LIVE_QUALITY, quality)) throw androidError('invalid-quality', 400);
      const previous = devices.get(serial);
      if (previous) { try { check(previous); } catch { /* Expired leases release their device reservation. */ } }
      if (devices.has(serial)) throw androidError('android-busy', 409);
      const s = { id: randomBytes(24).toString('hex'), owner, serial, quality, adb: getAdbPath(), started: now(), touched: now(), abort: new AbortController(), control: false, frameBusy: false, inputBusy: false, screen: null, hash: '' };
      sessions.set(s.id, s); devices.set(serial, s); arm(s);
      try { await connected(s); return { id: s.id, serial, quality, expiresInMs: MAX_SESSION_MS }; }
      catch (err) { close(s); throw err; }
    },
    async frame(owner, id) {
      const s = own(owner, id);
      return lane(s, 'frameBusy', async () => {
        const bytes = await runner(s.adb, ['-s', s.serial, 'exec-out', 'screencap'], { timeout: 15000, maxBuffer: MAX_SCREENSHOT_BYTES, signal: s.abort.signal });
        check(s);
        const screen = parseRawScreencap(bytes), hash = createHash('sha256').update(bytes).digest('hex');
        const metadata = { width: screen.width, height: screen.height, orientation: screen.orientation };
        if (hash === s.hash) return { ...metadata, jpeg: null };
        const jpeg = await encode(screen, LIVE_QUALITY[s.quality]);
        check(s); s.screen = metadata; s.hash = hash;
        return { ...metadata, jpeg };
      });
    },
    control(owner, id, enabled) {
      const s = own(owner, id);
      if (typeof enabled !== 'boolean') throw androidError('invalid-input', 400);
      s.control = enabled;
    },
    async input(owner, id, event) {
      const s = own(owner, id), clean = validateInput(event);
      if (!s.control) throw androidError('control-disabled', 403);
      return lane(s, 'inputBusy', async () => {
        if (!s.control) throw androidError('control-disabled', 403);
        const args = inputArgs(clean, s.screen);
        await runner(s.adb, ['-s', s.serial, 'shell', ...args], { timeout: 8000, maxBuffer: 64 * 1024, signal: s.abort.signal });
      });
    },
    stop(owner, id) { close(own(owner, id)); },
    dispose() { for (const s of sessions.values()) close(s); },
  };
}

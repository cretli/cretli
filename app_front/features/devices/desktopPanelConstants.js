/** Shared constants and small helpers of the desktop panel (logic and view). */

/** @type {ReadonlyArray<[number, string]>} */
export const MODIFIER_KEYS = Object.freeze([
  [17, 'desktop.keyCtrl'],
  [18, 'desktop.keyAlt'],
  [16, 'desktop.keyShift'],
  [91, 'desktop.keyWin'],
]);

export const ACTION_KEYS = Object.freeze([
  { key: 27, labelKey: 'desktop.keyEsc' },
  { key: 9, labelKey: 'desktop.keyTab' },
  { key: 13, labelKey: 'desktop.keyEnter' },
  { key: 8, labelKey: 'desktop.keyBackspace', icon: 'mdi-backspace-outline' },
  { key: 46, labelKey: 'desktop.keyDel' },
  { key: 36, labelKey: 'desktop.keyHome' },
  { key: 35, labelKey: 'desktop.keyEnd' },
  { key: 37, labelKey: 'desktop.keyLeft', icon: 'mdi-arrow-left' },
  { key: 38, labelKey: 'desktop.keyUp', icon: 'mdi-arrow-up' },
  { key: 40, labelKey: 'desktop.keyDown', icon: 'mdi-arrow-down' },
  { key: 39, labelKey: 'desktop.keyRight', icon: 'mdi-arrow-right' },
]);

export const DOCK_MARGIN = 8;
export const FPS_OPTIONS = Object.freeze(['auto', 1, 2, 4, 8, 12, 15, 24, 30, 60]);
export const FPS_STORAGE_KEY = 'cretli-desktop-fps';
/** Capture presets: JPEG quality and the longest edge of the scaled frame sent by Windows. */
export const QUALITY_PRESETS = Object.freeze({
  low: { quality: 45, maxSize: 960 },
  medium: { quality: 65, maxSize: 1280 },
  high: { quality: 82, maxSize: 1920 },
});
export const QUALITY_STORAGE_KEY = 'cretli-desktop-quality';
/** Minutes the server holds the session while this page is hidden; 0 disconnects at once. */
export const BACKGROUND_OPTIONS = Object.freeze([0, 2, 5, 15]);
export const BACKGROUND_STORAGE_KEY = 'cretli-desktop-background';
/** The computer's own pointer in the picture (Linux); the panel draws its own one while controlling. */
export const AWAKE_STORAGE_KEY = 'cretli-desktop-keep-awake';
export const POINTER_STORAGE_KEY = 'cretli-desktop-pointer';
export const MONITOR_STORAGE_KEY = 'cretli-desktop-monitor';
export const MODE_STORAGE_KEY = 'cretli-desktop-mode';
export const TYPING_STORAGE_KEY = 'cretli-desktop-typing';
export const MAX_TEXT_CHUNK = 4096;
export const MAX_CLIPBOARD = 65536;
export const MAX_RECONNECTS = 5;
/** Frames the server may push before the page confirms one; decouples the frame rate from the RTT. */
export const STREAM_WINDOW = 3;
export const STREAM_HEADER_BYTES = 20;
export const FORMAT_STORAGE_KEY = 'cretli-desktop-format';
export const FORMATS = Object.freeze(['jpeg', 'h264']);
export const STREAM_FIRST_FRAME_MS = 8000;
export const STREAM_PING_MS = 2000;
export const LOCKED_RETRY_MS = 2000;
/**
 * Low latency (`desynchronized`) bypasses the page compositor. On Android, notably in an app WebView,
 * such a canvas can stay black although every frame is drawn, so Android uses the regular path.
 * @param {string} [userAgent]
 */
export function canvasOptions(userAgent = globalThis.navigator?.userAgent || '') {
  return { alpha: false, desynchronized: !/Android/i.test(userAgent) };
}
/** Errors after which a fresh helper usually works again: reconnect instead of giving up. */
export const RECONNECTABLE = new Set(['session-expired', 'helper-unavailable', 'helper-exited', 'helper-timeout', 'helper-response', 'capture-failed', 'network']);
/** Virtual-key codes the server accepts (mirror of lib/desktop/service.js). */
export const ALLOWED_KEYS = new Set([
  8, 9, 13, 16, 17, 18, 27, 32, 33, 34, 35, 36, 37, 38, 39, 40, 45, 46, 91, 93,
  ...Array.from({ length: 10 }, (_, i) => i + 48), ...Array.from({ length: 26 }, (_, i) => i + 65),
  ...Array.from({ length: 16 }, (_, i) => i + 96), ...Array.from({ length: 12 }, (_, i) => i + 112),
  186, 187, 188, 189, 190, 191, 192, 219, 220, 221, 222,
]);
/** Keys a live text field forwards as keys instead of editing its own text. */
export const LIVE_FORWARD_KEYS = new Set([9, 27, 33, 34, 35, 36, 37, 38, 39, 40, 45, 46, ...Array.from({ length: 12 }, (_, i) => i + 112)]);

export function loadSetting(key, allowed, fallback) {
  try {
    const raw = localStorage.getItem(key);
    const match = allowed.find((value) => String(value) === raw);
    if (match !== undefined) return match;
  } catch { /* Ignore storage errors in restricted contexts. */ }
  return fallback;
}

export function saveSetting(key, value) {
  try { localStorage.setItem(key, String(value)); } catch { /* Ignore storage errors. */ }
}

export const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Split text into chunks the server accepts without cutting a surrogate pair. */
export function chunkText(text, size = MAX_TEXT_CHUNK) {
  const chunks = [];
  let rest = String(text || '');
  while (rest.length > size) {
    let cut = size;
    const code = rest.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) chunks.push(rest);
  return chunks;
}

/** Turn an edit of a live field into Backspaces plus inserted text (keeps IME corrections in sync). */
export function diffLiveText(previous, next) {
  let prefix = 0;
  const max = Math.min(previous.length, next.length);
  while (prefix < max && previous.charCodeAt(prefix) === next.charCodeAt(prefix)) prefix++;
  return { backspaces: previous.length - prefix, text: next.slice(prefix) };
}

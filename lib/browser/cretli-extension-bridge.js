/**
 * Bridge to Cretli's own Chrome extension (`/ws-chrome-ext`).
 *
 * Separate from `chrome-extension-bridge.js`, which drives Anthropic's Claude
 * in Chrome. Contract: docs/chrome-extension-bridge.md sections 2-5.
 *
 * - first message authenticates (pair / auth, 5 s timeout), one live socket per owner;
 * - one command per owner at a time, server-enforced timeouts, MCP abort -> cancel;
 * - PDF/CSV bytes arrive as binary frames and are written under the chat's
 *   download directory; the server recomputes size and sha256;
 * - results are whitelisted field by field, so cookies, headers and credentials
 *   are excluded; free console text receives best-effort secret redaction.
 */

import { chromeHandedOff, withAgentAccess } from './handoff.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { chromeExtensionIdFromOrigin } from '../ws/ws-origin.ts';
import { consentHost, domainOfUrl, getChromeExtStore } from './chrome-ext-store.js';
import { getChromeExtDomainConsent } from './chrome-ext-domain-consent.js';
import { getChromeExtUploadConsent } from './chrome-ext-upload-consent.js';
import { resolveDataPath } from '../runtime-paths.js';
import { saveBrowserScreenshot } from './screenshot-file.js';
import { bumpAccessRevision } from '../gui-use/access-revision.js';

export const AUTH_TIMEOUT_MS = 5000;
export const FRAME_MAX_BYTES = 256 * 1024;
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_COMMAND_BYTES = 50 * 1024 * 1024;
export const MAX_FILES_PER_COMMAND = 10;
export const DEFAULT_TIMEOUT_MS = 30_000;
export const CAPTURE_TIMEOUT_MS = 60_000;
export const DOWNLOAD_TIMEOUT_MS = 120_000;
export const MAX_TIMEOUT_MS = 300_000;
/** `click` with expect_download: page-side wait for the blob capture (1-60 s, default 30 s). */
export const DEFAULT_CLICK_DOWNLOAD_TIMEOUT_MS = 30_000;
export const MIN_CLICK_DOWNLOAD_TIMEOUT_MS = 1_000;
export const MAX_CLICK_DOWNLOAD_TIMEOUT_MS = 60_000;
/** `type_text`: at most this many characters, plus a short list of whitelisted special keys. */
export const TYPE_TEXT_MAX_CHARS = 2000;
export const TYPE_TEXT_MAX_KEYS = 50;
export const TYPE_TEXT_KEYS = Object.freeze(['Enter', 'Tab', 'Escape', 'Backspace', 'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown']);
const TYPE_TEXT_KEY_SET = new Set(TYPE_TEXT_KEYS);
/** `scroll`: bound for a relative scroll in px. */
export const MAX_SCROLL_DELTA_PX = 100_000;
/** `wait_for`: page-side wait (1-60 s, default 10 s); the server deadline adds a grace period. */
export const DEFAULT_WAIT_FOR_TIMEOUT_MS = 10_000;
export const MIN_WAIT_FOR_TIMEOUT_MS = 1_000;
export const MAX_WAIT_FOR_TIMEOUT_MS = 60_000;
export const WAIT_FOR_GRACE_MS = 5_000;
const MAX_WAIT_FOR_TEXT = 200;
const MAX_TEXT_FRAME_BYTES = 1024 * 1024;

export const MAX_UPLOAD_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_UPLOAD_COMMAND_BYTES = 25 * 1024 * 1024;
/** Android bundles/packages (.aab/.apk, ZIP containers) are uploaded to store consoles; they are larger than images. */
export const MAX_UPLOAD_PACKAGE_BYTES = 32 * 1024 * 1024;
export const MAX_UPLOAD_FILES = 10;
/** Chunk size for streaming large uploads over WebSocket to the extension (1 MiB raw; keeps each executeScript argument small). */
export const UPLOAD_CHUNK_BYTES = 1024 * 1024;
/** Small uploads up to this total byte size are sent inline in one upload_files command. */
export const UPLOAD_INLINE_MAX_BYTES = 512 * 1024;
/** Maximum reconnect retries during a chunked upload after an unexpected WebSocket disconnect. */
export const UPLOAD_MAX_RETRIES = 2;
/** Default wait for the extension to reconnect before retrying a chunked upload. */
export const UPLOAD_RECONNECT_WAIT_MS = 10_000;
/** Post-upload observation window for DOM/network reaction (200-15000 ms, default 3000 ms). */
export const DEFAULT_UPLOAD_VERIFY_TIMEOUT_MS = 3_000;
export const MIN_UPLOAD_VERIFY_TIMEOUT_MS = 200;
export const MAX_UPLOAD_VERIFY_TIMEOUT_MS = 15_000;
/** Content types of other uploads; unlisted extensions are sent as application/octet-stream. */
const UPLOAD_MIME_BY_EXT = Object.freeze({
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.gif': 'image/gif', '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf', '.zip': 'application/zip', '.json': 'application/json', '.csv': 'text/csv', '.txt': 'text/plain',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
});

export const DEFAULT_READ_MAX_CHARS = 20_000;
export const MAX_READ_MAX_CHARS = 60_000;
export const DEFAULT_WIREFRAME_MAX_NODES = 250;
export const MAX_WIREFRAME_MAX_NODES = 500;
export const MAX_LIST_TABS = 50;
const MAX_WIREFRAME_NODE_TEXT = 120;
const MAX_WIREFRAME_DEPTH = 20;
const REF_RE = /^e[0-9a-f]{8}-[1-9]\d*$/;

export const ERROR_CODES = Object.freeze([
  'E_NOT_PAIRED', 'E_DISCONNECTED', 'E_KILLED', 'E_DOMAIN_NOT_ALLOWED', 'E_INTERACT_NOT_ALLOWED', 'E_UPLOAD_NOT_APPROVED', 'E_UPLOAD_NOT_OBSERVED', 'E_PERMISSION_DENIED',
  'E_NO_TAB', 'E_NO_SESSION', 'E_TAB_NOT_ACTIVE', 'E_CAPTURE_NEEDS_GESTURE', 'E_SELECTOR', 'E_NOT_CLICKABLE', 'E_STALE_REF', 'E_INVALID_ARGS', 'E_TYPE', 'E_LIMIT', 'E_HTTP', 'E_TIMEOUT', 'E_CANCELLED', 'E_BUSY', 'E_INTERNAL',
  'E_DOWNLOAD_AMBIGUOUS', 'E_STOPPED_BY_USER', 'E_FIELD_FORBIDDEN', 'E_DEBUG_DISABLED', 'E_ADVANCED_DISABLED', 'E_OPTIONAL_PERMISSION',
  'E_SELF_RESTRICTED',
]);
const DIAGNOSTIC_TOOLS = Object.freeze({ console_capture: 'chrome_ext_console', network_capture: 'chrome_ext_network', perf_metrics: 'chrome_ext_perf', record_session: 'chrome_ext_record', diagnostics_session: 'chrome_ext_diag', profile_session: 'chrome_ext_profile' });
const CODE_SET = new Set(ERROR_CODES);
const ALLOWED_MIME = new Map([['application/pdf', '.pdf'], ['text/csv', '.csv'], ['video/webm', '.webm'], ['application/json', '.json']]);

function sniffImageMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return '';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return 'image/png';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return '';
}

/** Reads up to `length` bytes from an open file descriptor starting at `offset`. */
function readFileSlice(fd, offset, length) {
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const read = fs.readSync(fd, buf, total, length - total, offset + total);
    if (read <= 0) break;
    total += read;
  }
  return total === length ? buf : buf.subarray(0, total);
}

/** Reads only the leading bytes of a file for magic-number sniffing without loading the whole file. */
function readFileHeader(realPath, maxBytes = 12) {
  const fd = fs.openSync(realPath, 'r');
  try {
    return readFileSlice(fd, 0, maxBytes);
  } finally {
    fs.closeSync(fd);
  }
}

/** Computes SHA-256 of a file in bounded chunks without loading the whole file into memory. */
function hashFileChunked(realPath, chunkBytes = 256 * 1024) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(realPath, 'r');
  const buf = Buffer.allocUnsafe(chunkBytes);
  try {
    for (;;) {
      const read = fs.readSync(fd, buf, 0, buf.length, null);
      if (read <= 0) break;
      hash.update(read === buf.length ? buf : buf.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function parseJpegDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  let frame = null;
  let marker = null;
  let scanSeen = false;
  while (offset < buf.length) {
    if (marker === null) {
      if (buf[offset] !== 0xff) return null;
      while (offset < buf.length && buf[offset] === 0xff) offset += 1;
      if (offset >= buf.length) return null;
      marker = buf[offset++];
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) return null;
    if (marker === 0xd9) return scanSeen && offset === buf.length && frame ? frame : null;
    if (offset + 2 > buf.length) return null;
    const length = buf.readUInt16BE(offset);
    if (length < 2 || offset + length > buf.length) return null;
    const end = offset + length;
    if (marker === 0xda) {
      const components = buf[offset + 2];
      if (!frame || components < 1 || components > 4 || length !== 6 + 2 * components) return null;
      offset = end;
      marker = null;
      let entropyBytes = 0;
      let nextMarkerOffset = -1;
      while (offset < buf.length) {
        if (buf[offset] !== 0xff) {
          entropyBytes += 1;
          offset += 1;
          continue;
        }
        if (offset + 1 >= buf.length) return null;
        const code = buf[offset + 1];
        if (code === 0x00) {
          entropyBytes += 1;
          offset += 2;
          continue;
        }
        if (code === 0xff) {
          offset += 1;
          continue;
        }
        if (code >= 0xd0 && code <= 0xd7) {
          offset += 2;
          continue;
        }
        if (entropyBytes === 0) return null;
        marker = code;
        nextMarkerOffset = offset;
        offset += 2;
        break;
      }
      if (nextMarkerOffset < 0) return null;
      scanSeen = true;
      if (marker === 0xd9) return offset === buf.length && frame ? frame : null;
      offset = nextMarkerOffset + 2;
      continue;
    }
    if (marker === 0xc8 || marker === 0xcc) return null;
    if (!((marker >= 0xc0 && marker <= 0xcf) || [0xc4, 0xdb, 0xdd, 0xdc, 0xfe].includes(marker)
      || (marker >= 0xe0 && marker <= 0xef))) return null;
    if ((marker >= 0xc0 && marker <= 0xcf) && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (frame || length < 8) return null;
      const precision = buf[offset + 2];
      const components = buf[offset + 7];
      if (precision !== 8 || components < 1 || components > 4 || length !== 8 + 3 * components) return null;
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      if (width <= 0 || height <= 0) return null;
      frame = { width, height };
    }
    offset = end;
    marker = null;
  }
  return null;
}

const MAX_SCREENSHOT_BYTES = 700 * 1024;

const fail = (code, message) => ({ ok: false, error: { code, message } });

const clip = (value, max) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);

const clipMultiline = (value, max) => String(value ?? '')
  .replace(/\r\n?/g, '\n')
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
  .slice(0, max);

function safeRef(value) {
  const cleaned = clip(value, 32);
  return REF_RE.test(cleaned) ? cleaned : '';
}

function sanitizeWireframeNodes(rawNodes, budget, depth = 0) {
  if (!Array.isArray(rawNodes) || depth > MAX_WIREFRAME_DEPTH) return [];
  const out = [];
  for (const raw of rawNodes) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    if (budget.remaining <= 0) {
      budget.clipped = true;
      break;
    }
    budget.remaining -= 1;
    budget.count += 1;
    const node = {
      tag: clip(raw.tag, 32),
      x: Number.isFinite(raw.x) ? Math.round(raw.x) : 0,
      y: Number.isFinite(raw.y) ? Math.round(raw.y) : 0,
      w: Number.isFinite(raw.w) ? Math.round(raw.w) : 0,
      h: Number.isFinite(raw.h) ? Math.round(raw.h) : 0,
    };
    const role = clip(raw.role, 32);
    if (role) node.role = role;
    const type = clip(raw.type, 32);
    if (type) node.type = type;
    const name = clip(raw.name, 100);
    if (name) node.name = name;
    const label = clip(raw.label, MAX_WIREFRAME_NODE_TEXT);
    if (label) node.label = label;
    const placeholder = clip(raw.placeholder, MAX_WIREFRAME_NODE_TEXT);
    if (placeholder) node.placeholder = placeholder;
    const text = clip(raw.text, MAX_WIREFRAME_NODE_TEXT);
    if (text) node.text = text;
    const ref = safeRef(raw.ref);
    if (ref) node.ref = ref;
    if (raw.disabled === true) node.disabled = true;
    if (Array.isArray(raw.children) && raw.children.length) {
      if (depth >= MAX_WIREFRAME_DEPTH) {
        budget.clipped = true;
      } else {
        const children = sanitizeWireframeNodes(raw.children, budget, depth + 1);
        if (children.length) node.children = children;
      }
    }
    out.push(node);
  }
  return out;
}

/** https URL without userinfo, or '' for anything else (including unparsable values). */
function safeUrl(value) {
  try {
    const parsed = new URL(String(value ?? '').trim());
    if (parsed.protocol !== 'https:') return '';
    parsed.username = '';
    parsed.password = '';
    return clip(parsed.href, 2000);
  } catch {
    return '';
  }
}

// Mirror the self-contained MAIN-world helper in diagnostics.js; never trust extension output.
function redactConsoleSecrets(value) {
  let text = String(value ?? '');
  // Fail closed rather than truncate a credential or scan unbounded page input.
  if (text.length > 16384) return '[redacted: oversized console text]';
  text = text.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[redacted]').replace(/(?:https?|wss?):\/\/[^\s<>"']+/gi, (value) => {
    try { const url = new URL(value); url.search = ''; url.hash = ''; url.username = ''; url.password = ''; return url.href; } catch { return '[URL]'; }
  }).replace(/[^\s<>"']+/g, (value) => value.split(/[?#]/, 1)[0]);
  const sensitive = /password|passwd|pwd|pass|token|secret|api[_-]?key|authorization|auth|cookie|session|sid|credential|private[_-]?key/i;
  const keys = /[A-Za-z_][A-Za-z0-9_-]*/g;
  const nextKey = /[A-Za-z_][A-Za-z0-9_-]*["'`]?[ \t]*[:=]/y;
  // Index unescaped quotes once, so missing closers never cause repeated suffix scans.
  const quotes = { '"': [], "'": [], '`': [] };
  const cursors = { '"': 0, "'": 0, '`': 0 };
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    if (escaped) { escaped = false; continue; }
    if (text[i] === '\\') { escaped = true; continue; }
    quotes[text[i]]?.push(i);
  }
  const pieces = [];
  let copied = 0;
  let match;
  while ((match = keys.exec(text))) {
    if (!sensitive.test(match[0])) continue;
    let start = keys.lastIndex;
    if ('"\'`'.includes(text[start] || '\u0000')) start++;
    const afterKey = start;
    while (text[start] === ' ' || text[start] === '\t') start++;
    if (text[start] === ':' || text[start] === '=') {
      start++;
      while (text[start] === ' ' || text[start] === '\t') start++;
    } else if (start === afterKey) continue;
    if (start >= text.length || /[\r\n&;,}\])]/.test(text[start])) continue;
    const quote = '"\'`'.includes(text[start]) ? text[start] : '';
    let end = start + (quote ? 1 : 0);
    let closed = false;
    if (quote) {
      while (cursors[quote] < quotes[quote].length && quotes[quote][cursors[quote]] <= start) cursors[quote]++;
      const closing = quotes[quote][cursors[quote]];
      if (closing !== undefined) { end = closing + 1; closed = true; }
    }
    // Each consumed value is skipped by the outer scanner. No regex retries on suffixes.
    while (!closed && end < text.length && text[end] !== '\n' && text[end] !== '\r') {
      if (!quote && text.startsWith('[redacted]', end)) { end += 10; continue; }
      if (quote) {
        if (text[end] === quote) { end++; closed = true; break; }
        if (text[end] === '\\' && end + 1 < text.length && text[end + 1] !== '\n' && text[end + 1] !== '\r') { end += 2; continue; }
      } else {
        if ('&;,}])'.includes(text[end])) break;
        if (text[end] === ' ' || text[end] === '\t') {
          const space = end;
          while (text[end] === ' ' || text[end] === '\t') end++;
          nextKey.lastIndex = end;
          if (nextKey.test(text)) { end = space; break; }
          continue;
        }
      }
      end++;
    }
    pieces.push(text.slice(copied, start), quote + '[redacted]' + (closed ? quote : ''));
    copied = end;
    keys.lastIndex = end;
  }
  pieces.push(text.slice(copied));
  return pieces.join('')
    .replace(/[A-Za-z0-9_.-]+/g, (run) => /^eyJ[A-Za-z0-9_-]*\.eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+/.test(run) ? '[redacted]' : run)
    .replace(/\b(Bearer|Basic)[ \t]+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
    .replace(/[A-Za-z0-9_+/-]+={0,2}/g, (run) =>
      /^[A-Fa-f0-9]{32,}$/.test(run) || run.length >= 40 ? '[redacted]' : run);
}

function safeControlState(raw) {
  const state = {};
  if (typeof raw.checked === 'boolean') state.checked = raw.checked;
  for (const key of ['aria-checked', 'aria-disabled', 'aria-expanded', 'aria-selected']) {
    const value = raw[key];
    if (value === 'true' || value === 'false' || (key === 'aria-checked' && value === 'mixed')) state[key] = value;
  }
  return state;
}

/**
 * Whitelists a command result. Unknown fields are dropped, so credentials or
 * headers an extension might add never survive.
 * @returns {Record<string, any>}
 */
export function sanitizeResult(name, data) {
  const raw = data && typeof data === 'object' ? data : {};
  const number = (value) => Number.isFinite(value) && value >= 0 ? value : null;
  const diagnosticUrl = (value) => {
    try { const url = new URL(String(value)); if (!['http:', 'https:'].includes(url.protocol)) return ''; url.search = ''; url.hash = ''; url.username = ''; url.password = ''; return clip(url.href, 2000); } catch { return ''; }
  };
  const diagnosticText = (value) => redactConsoleSecrets(value).slice(0, 500);
  if (name === 'console_capture') {
    return { entries: (Array.isArray(raw.entries) ? raw.entries : []).slice(0, 200).filter((e) => e && typeof e === 'object').map((e) => ({
      level: ['error', 'warn', 'info', 'log'].includes(e.level) ? e.level : 'log', time: number(e.time), text: diagnosticText(e.text),
    })) };
  }
  if (name === 'network_capture') {
    return { entries: (Array.isArray(raw.entries) ? raw.entries : []).slice(0, 300).filter((e) => e && typeof e === 'object').map((e) => ({
      method: clip(e.method, 16).replace(/[^A-Z]/g, ''), url: diagnosticUrl(e.url), status: Number.isInteger(e.status) && e.status >= 100 && e.status <= 599 ? e.status : null,
      type: clip(e.type, 40), duration_ms: number(e.duration_ms), fromCache: e.fromCache === true,
      error: clip(e.error, 100).replace(/[^A-Za-z0-9_:.-]/g, ''), transferSize: number(e.transferSize), encodedBodySize: number(e.encodedBodySize),
    })) };
  }
  if (name === 'perf_metrics') {
    return { ...Object.fromEntries(['lcp', 'cls', 'inp', 'ttfb', 'domContentLoaded', 'load', 'longtask_count', 'longtask_duration'].map((key) => [key, number(raw[key])])),
      inp_partial: raw.inp_partial === true, ...(number(raw.inp) === null ? { inp_reason: 'no_interaction' } : {}) };
  }
  if (name === 'emulate_device') {
    return { preset: ['phone', 'tablet', 'desktop'].includes(raw.preset) ? raw.preset : 'desktop', enabled: raw.enabled === true,
      width: number(raw.width), height: number(raw.height), device_scale_factor: number(raw.device_scale_factor), touch: raw.touch === true };
  }
  if (name === 'record_session' || name === 'diagnostics_session' || name === 'profile_session') {
    const result = { session_id: /^[0-9a-f-]{36}$/.test(String(raw.session_id || '')) ? raw.session_id : '',
      state: ['recording', 'ready', 'cancelled'].includes(raw.state) ? raw.state : 'failed',
      kind: name === 'record_session' ? 'video' : name === 'profile_session' ? 'performance' : 'diagnostics', partial: raw.partial === true, elapsed_ms: number(raw.elapsed_ms) };
    if (name === 'record_session') return { ...result, frames: number(raw.frames) };
    if (name === 'profile_session') return { ...result, event_count: number(raw.event_count), cpu_samples: number(raw.cpu_samples) };
    for (const [channel, command] of [['console', 'console_capture'], ['network', 'network_capture'], ['performance', 'perf_metrics']]) {
      if (raw[channel]) result[channel] = raw[channel].unavailable === true ? { unavailable: true } : sanitizeResult(command, raw[channel]);
    }
    return result;
  }
  if (name === 'open_url' || name === 'page_state') {
    return {
      tabId: Number.isInteger(raw.tabId) ? raw.tabId : -1,
      url: safeUrl(raw.url),
      title: clip(raw.title, 200),
    };
  }
  if (name === 'list_tabs') {
    const rawTabs = Array.isArray(raw.tabs) ? raw.tabs : [];
    const tabs = [];
    let truncatedByServer = false;
    for (const item of rawTabs) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      if (!Number.isInteger(item.tabId) || item.tabId <= 0) continue;
      if (tabs.length >= MAX_LIST_TABS) {
        truncatedByServer = true;
        break;
      }
      const openerTabId = Number.isInteger(item.openerTabId) && item.openerTabId > 0 ? item.openerTabId : null;
      const cleanedUrl = item.host_permission === false || item.url == null ? '' : safeUrl(item.url);
      const hasPermission = item.host_permission !== false && Boolean(cleanedUrl);
      tabs.push({
        tabId: item.tabId,
        url: hasPermission ? cleanedUrl : null,
        title: hasPermission ? clip(item.title, 200) : null,
        active: item.active === true,
        openerTabId,
        host_permission: hasPermission,
      });
    }
    return { tabs, truncated: raw.truncated === true || truncatedByServer };
  }
  if (name === 'focus_tab') {
    return {
      focused: raw.focused === true,
      tabId: Number.isInteger(raw.tabId) && raw.tabId > 0 ? raw.tabId : -1,
      windowId: Number.isInteger(raw.windowId) && raw.windowId >= 0 ? raw.windowId : null,
    };
  }
  if (name === 'close_tab') {
    return {
      closed: raw.closed === true,
      tabId: Number.isInteger(raw.tabId) && raw.tabId > 0 ? raw.tabId : -1,
    };
  }
  if (name === 'list_documents') {
    const items = Array.isArray(raw.items) ? raw.items.slice(0, 200) : [];
    return {
      items: items.filter((item) => item && typeof item === 'object').map((item) => ({
        selector: clip(item.selector, 500),
        href: safeUrl(item.href),
        text: clip(item.text, 200),
        mimeHint: clip(item.mimeHint, 100),
      })),
    };
  }
  if (name === 'page_read') {
    const pending = {
      ...(raw.tables_pending === true ? { tables_pending: true } : {}),
      ...(raw.rendering_stalled === true ? { rendering_stalled: true } : {}),
    };
    if (raw.mode === 'wireframe') {
      const vp = raw.viewport && typeof raw.viewport === 'object' ? raw.viewport : {};
      const budget = { remaining: MAX_WIREFRAME_MAX_NODES, count: 0, clipped: false };
      const nodes = sanitizeWireframeNodes(raw.nodes, budget, 0);
      return {
        mode: 'wireframe',
        ...pending,
        url: safeUrl(raw.url),
        title: clip(raw.title, 200),
        viewport: {
          w: Number.isFinite(vp.w) && vp.w >= 0 ? Math.round(vp.w) : 0,
          h: Number.isFinite(vp.h) && vp.h >= 0 ? Math.round(vp.h) : 0,
        },
        nodes,
        node_count: budget.count,
        truncated: raw.truncated === true || budget.clipped,
      };
    }
    const offset = Number.isInteger(raw.offset) && raw.offset >= 0 ? raw.offset : 0;
    const rawText = String(raw.text ?? '');
    const normalized = rawText
      .replace(/\r\n?/g, '\n')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ');
    const trimmedByServer = normalized.length > MAX_READ_MAX_CHARS;
    const text = clipMultiline(normalized, MAX_READ_MAX_CHARS);
    const totalChars = Number.isInteger(raw.total_chars) && raw.total_chars >= offset + text.length
      ? raw.total_chars
      : offset + normalized.length;
    const truncated = raw.truncated === true || trimmedByServer;
    const nextOffset = truncated
      ? (Number.isInteger(raw.next_offset) && raw.next_offset > offset && !trimmedByServer
        ? raw.next_offset
        : offset + text.length)
      : null;
    return {
      mode: 'text',
      ...pending,
      url: safeUrl(raw.url),
      title: clip(raw.title, 200),
      text,
      offset,
      next_offset: nextOffset,
      total_chars: totalChars,
      truncated,
    };
  }
  if (name === 'list_elements') {
    const elements = Array.isArray(raw.elements) ? raw.elements.slice(0, 200) : [];
    return {
      elements: elements.filter((el) => el && typeof el === 'object').map((el) => {
        const ref = safeRef(el.ref);
        return {
          ...(ref ? { ref } : {}),
          selector: clip(el.selector, 500),
          tag: clip(el.tag, 32),
          type: clip(el.type, 32),
          role: clip(el.role, 32),
          name: clip(el.name, 100),
          label: clip(el.label, 200),
          placeholder: clip(el.placeholder, 200),
          text: clip(el.text, 200),
          disabled: el.disabled === true,
          ...safeControlState(el),
        };
      }),
    };
  }
  if (name === 'human_login') return { filled: raw.filled === true };
  if (name === 'fill') {
    const ref = safeRef(raw.ref);
    const selector = clip(raw.selector, 500);
    return {
      filled: raw.filled === true,
      ...(typeof raw.verified === 'boolean' ? { verified: raw.verified } : {}),
      ...(Number.isInteger(raw.length) && raw.length >= 0 ? { length: raw.length } : {}),
      ...(selector || !ref ? { selector } : {}),
      ...(ref ? { ref } : {}),
    };
  }
  if (name === 'click') {
    const ref = safeRef(raw.ref);
    const selector = clip(raw.selector, 500);
    return { clicked: raw.clicked === true,
      ...safeControlState(raw),
      ...(typeof raw.target_received === 'boolean' ? { target_received: raw.target_received } : {}),
      ...(typeof raw.selection_changed === 'boolean' ? { selection_changed: raw.selection_changed } : {}),
      ...(['none', 'dom', 'navigation', 'unknown'].includes(raw.effect) ? { effect: raw.effect } : {}),
      ...(['synthetic', 'debugger'].includes(raw.input) ? { input: raw.input } : {}),
      ...(selector || !ref ? { selector } : {}), ...(ref ? { ref } : {}) };
  }
  if (name === 'type_text') {
    const ref = safeRef(raw.ref);
    const selector = clip(raw.selector, 500);
    return {
      typed: Number.isInteger(raw.typed) && raw.typed >= 0 ? Math.min(raw.typed, TYPE_TEXT_MAX_CHARS) : 0,
      keys: Number.isInteger(raw.keys) && raw.keys >= 0 ? Math.min(raw.keys, TYPE_TEXT_MAX_KEYS) : 0,
      ...(raw.cleared === true ? { cleared: true } : {}),
      ...(selector || !ref ? { selector } : {}),
      ...(ref ? { ref } : {}),
    };
  }
  if (name === 'scroll') {
    const ref = safeRef(raw.ref);
    const selector = clip(raw.selector, 500);
    const px = (value) => (Number.isFinite(value) && value >= 0 ? Math.min(Math.round(value), 10_000_000) : 0);
    return {
      scrolled: raw.scrolled === true,
      target: raw.target === 'element' ? 'element' : 'page',
      x: px(raw.x),
      y: px(raw.y),
      height: px(raw.height),
      viewport_height: px(raw.viewport_height),
      at_end: raw.at_end === true,
      ...(selector ? { selector } : {}),
      ...(ref ? { ref } : {}),
    };
  }
  if (name === 'wait_for') {
    // Only the outcome of the condition survives; no page text is ever returned.
    const condition = ['selector', 'text', 'navigation'].includes(raw.condition) ? raw.condition : 'selector';
    const elapsed = Number.isInteger(raw.elapsed_ms) && raw.elapsed_ms >= 0 ? Math.min(raw.elapsed_ms, MAX_TIMEOUT_MS) : 0;
    if (condition === 'navigation') {
      return { met: raw.met === true, condition, navigated: raw.navigated === true, elapsed_ms: elapsed, url: safeUrl(raw.url), title: clip(raw.title, 200) };
    }
    return {
      met: raw.met === true,
      condition,
      gone: raw.gone === true,
      elapsed_ms: elapsed,
      ...(condition === 'selector' ? { matches: Number.isInteger(raw.matches) && raw.matches >= 0 ? Math.min(raw.matches, 1000) : 0 } : {}),
    };
  }
  if (name === 'upload_files' || name === 'upload_commit') {
    const dropSelector = clip(raw.dropSelector, 500);
    const observedBy = ['network', 'dom', 'both'].includes(raw.observedBy) ? raw.observedBy : '';
    return {
      uploaded: Number.isInteger(raw.uploaded) && raw.uploaded >= 0 ? raw.uploaded : 0,
      selector: clip(raw.selector, 500),
      ...(dropSelector ? { dropSelector } : {}),
      ...(typeof raw.observed === 'boolean' ? { observed: raw.observed } : {}),
      ...(observedBy ? { observedBy } : {}),
    };
  }
  if (name === 'upload_begin') {
    return {
      uploadId: clip(raw.uploadId, 64),
      ready: raw.ready === true,
    };
  }
  if (name === 'upload_chunk') {
    return {
      received: Number.isInteger(raw.received) && raw.received >= 0 ? raw.received : 0,
    };
  }
  if (name === 'upload_abort') {
    return { aborted: raw.aborted === true };
  }
  return {};
}

/** @returns {{ code: string, message: string }} */
/** The Cretli address reported by the extension (https only). */
function normalizeSelfOrigin(value) {
  try {
    const parsed = new URL(String(value || ''));
    if (parsed.username || parsed.password) return '';
    if (parsed.protocol !== 'https:') return '';
    return parsed.origin;
  } catch {
    return '';
  }
}

/** Consent hosts never contain a scheme, so only the approved Cretli origin does. */
const isSelfScope = (scope) => String(scope || '').includes('://');

/** Consent scope of a URL for this connection: the approved Cretli origin, or the consent host. */
function scopeOfUrl(conn, url) {
  if (conn?.selfOrigin && normalizeSelfOrigin(url) === conn.selfOrigin) return conn.selfOrigin;
  return domainOfUrl(url);
}

export const SAFE_MESSAGES = Object.freeze({
  E_SELF_RESTRICTED: 'On the Cretli page the agent may only read, measure, scroll and click navigation.',
  E_ADVANCED_DISABLED: 'Enable emulation and recording in the Cretli extension popup.',
  E_NO_SESSION: 'No background session belongs to this chat and tab.',
  E_DEBUG_DISABLED: 'A human must enable Diagnostics in Settings before using diagnostics tools.',
  E_OPTIONAL_PERMISSION: 'A required Chrome permission is unavailable. Check the extension installation and popup permissions.',
  E_NOT_PAIRED: 'No Chrome extension is paired.',
  E_DISCONNECTED: 'The Chrome extension disconnected.',
  E_KILLED: 'The Chrome extension was switched off.',
  E_DOMAIN_NOT_ALLOWED: 'The host is not on the allowed list.',
  E_INTERACT_NOT_ALLOWED: 'Interactive form access is not enabled for this host.',
  E_UPLOAD_NOT_APPROVED: 'The user has to approve this file before uploading.',
  E_UPLOAD_NOT_OBSERVED: 'The file was attached to the input, but the page showed no network or DOM reaction to the upload.',
  E_PERMISSION_DENIED: 'Chrome host permission is not granted.',
  E_NO_TAB: 'The tab was not found.',
  E_TAB_NOT_ACTIVE: 'The agent tab is not active. Use chrome_ext_focus to activate it.',
  E_CAPTURE_NEEDS_GESTURE: 'Ask the user to click the Cretli icon on this tab, then retry.',
  E_NOT_CLICKABLE: 'The element is disabled, hidden or covered. Read the page again.',
  E_SELECTOR: 'The selector did not match exactly one element.',
  E_STALE_REF: 'The element reference is unknown or stale. Read the page again for fresh refs.',
  E_INVALID_ARGS: 'Invalid command arguments.',
  E_TYPE: 'The file format or content is unsupported.',
  E_LIMIT: 'A size or count limit was exceeded.',
  E_HTTP: 'HTTP error',
  E_TIMEOUT: 'The command timed out.',
  E_CANCELLED: 'The command was cancelled.',
  E_BUSY: 'Another command is running.',
  E_INTERNAL: 'The Chrome extension reported an internal error.',
  E_DOWNLOAD_AMBIGUOUS: 'User interaction was detected in the agent tab, so the download was left to Chrome and not captured.',
  E_STOPPED_BY_USER: 'The user stopped the agent in Chrome. Do not retry without the user\'s consent; only the user can resume it in the Cretli extension popup.',
  E_FIELD_FORBIDDEN: 'Password fields are disabled for the agent. Ask the user to type it themselves.',
});

/** Fixed vocabulary of E_INTERNAL causes the extension may report; free-form text is never forwarded. */
const INTERNAL_REASONS = new Set(['page_unavailable', 'host_changed', 'document_changed', 'document_unavailable', 'upload_session_lost', 'unexpected']);

export function sanitizeError(error) {
  const raw = error && typeof error === 'object' ? error : {};
  const code = CODE_SET.has(raw.code) ? raw.code : 'E_INTERNAL';
  if (code === 'E_HTTP') {
    const status = Number.isInteger(raw.status) && raw.status >= 100 && raw.status <= 599 ? raw.status : 0;
    return { code, message: status ? `HTTP ${status}` : 'HTTP error' };
  }
  // The extension's own message is never forwarded: it could carry header or cookie values.
  if (code === 'E_NOT_CLICKABLE' && ['disabled', 'aria_disabled', 'zero_box', 'covered', 'rendering_stalled'].includes(raw.reason)) {
    if (raw.reason === 'rendering_stalled') {
      return { code, reason: raw.reason, message: 'Page rendering did not resume. No click was dispatched. If the computer screen may be locked, call desktop_request instead of asking the user in text.' };
    }
    const hit = raw.reason === 'covered' && ['div', 'span', 'button', 'a', 'input', 'iframe', 'dialog', 'label', 'svg', 'body'].includes(raw.hit_tag)
      ? raw.hit_tag : '';
    return { code, reason: raw.reason, ...(hit ? { hit_tag: hit } : {}),
      message: `${SAFE_MESSAGES[code]} (${raw.reason}${hit ? ', hit: ' + hit : ''})` };
  }
  const reason = code === 'E_INTERNAL' && INTERNAL_REASONS.has(raw.reason) ? raw.reason : '';
  return {
    code,
    message: reason ? `${SAFE_MESSAGES[code]} (${reason})` : SAFE_MESSAGES[code],
    ...(raw.clicked === true ? { clicked: true } : {}),
  };
}

/** Safe file name: `[A-Za-z0-9._-]`, max 120 chars, extension forced to match the MIME type. */
export function sanitizeFileName(name, mime) {
  const ext = ALLOWED_MIME.get(mime) || '';
  let base = String(name || 'document').split(/[\\/]/).pop().replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '');
  if (base.toLowerCase().endsWith(ext)) base = base.slice(0, -ext.length);
  base = base.slice(0, 120 - ext.length) || 'document';
  return `${base}${ext}`;
}

function safeSegment(value) {
  return String(value || 'chat').replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_').slice(0, 120) || 'chat';
}

/** Commands whose result carries files streamed as download.begin / frames / download.end. */
function receivesFiles(cmd) {
  return (['record_session', 'profile_session'].includes(cmd.name) && cmd.recordStop === true) || cmd.name === 'download' || (cmd.name === 'click' && cmd.expectDownload === true);
}

function uuidBytes(id) {
  return Buffer.from(String(id).replace(/-/g, ''), 'hex');
}

/**
 * @param {{
 *   store?: ReturnType<typeof import('./chrome-ext-store.js').createChromeExtStore>,
 *   domainConsent?: ReturnType<typeof import('./chrome-ext-domain-consent.js').createChromeExtDomainConsent>,
 *   uploadConsent?: ReturnType<typeof import('./chrome-ext-upload-consent.js').createChromeExtUploadConsent>,
 *   downloadsDir?: string,
 *   authTimeoutMs?: number,
 *   uploadChunkBytes?: number,
 *   uploadInlineMaxBytes?: number,
 *   uploadMaxRetries?: number,
 *   uploadReconnectWaitMs?: number,
 * }} [options]
 */
export function createCretliExtensionBridge(options = {}) {
  const getStore = () => options.store || getChromeExtStore();
  const getDomainConsent = () => options.domainConsent || getChromeExtDomainConsent();
  const getUploadConsent = () => options.uploadConsent || getChromeExtUploadConsent();
  const getDownloadsDir = () => options.downloadsDir || resolveDataPath('chrome-ext-downloads');
  const authTimeoutMs = options.authTimeoutMs ?? AUTH_TIMEOUT_MS;
  const uploadChunkBytes = Number.isInteger(options.uploadChunkBytes) && options.uploadChunkBytes > 0
    ? options.uploadChunkBytes
    : UPLOAD_CHUNK_BYTES;
  const uploadInlineMaxBytes = Number.isInteger(options.uploadInlineMaxBytes) && options.uploadInlineMaxBytes >= 0
    ? options.uploadInlineMaxBytes
    : UPLOAD_INLINE_MAX_BYTES;
  const uploadMaxRetries = Number.isInteger(options.uploadMaxRetries) && options.uploadMaxRetries >= 0
    ? options.uploadMaxRetries
    : UPLOAD_MAX_RETRIES;
  const uploadReconnectWaitMs = Number.isInteger(options.uploadReconnectWaitMs) && options.uploadReconnectWaitMs > 0
    ? options.uploadReconnectWaitMs
    : UPLOAD_RECONNECT_WAIT_MS;
  /** @type {Map<string, any>} owner -> live connection */
  const conns = new Map();
  /** @type {Set<string>} owners with an in-progress multi-step chunked upload */
  const activeUploads = new Set();
  /** @type {Map<string, Set<(conn: any) => void>>} owner -> reconnect waiters */
  const reconnectWaiters = new Map();
  // Sticky user stop per paired installation (`ownerId` + `installId`), in memory only:
  // set by `agent.state { stopped: true }`, cleared only by `agent.resumed` (sent by the
  // extension solely from its popup's resume), by the kill switch or by unpairing.
  // `agent.state { stopped: false }` never clears it, so an extension that lost an
  // unsaved stop (worker restart) stays blocked here. A server restart forgets it.
  const stoppedInstalls = new Set();
  const stopKey = (ownerId, installId) => `${String(ownerId || '')}\u0000${String(installId || '')}`;
  const isStopped = (conn) => !!conn && stoppedInstalls.has(stopKey(conn.ownerId, conn.installId));
  const clearOwnerStops = (ownerId) => {
    const prefix = `${String(ownerId || '')}\u0000`;
    for (const key of [...stoppedInstalls]) if (key.startsWith(prefix) && stoppedInstalls.delete(key)) bumpAccessRevision();
  };

  const send = (ws, message) => {
    try { ws.send(JSON.stringify(message)); } catch { /* socket already closing */ }
  };

  function pushDomains(ownerId) {
    const conn = conns.get(ownerId);
    if (conn) send(conn.ws, { type: 'domains', ...getStore().listDomains(ownerId), diagnosticsEnabled: getStore().isDiagnosticsEnabled(ownerId) });
  }

  function dropPartial(cmd) {
    const current = cmd.current;
    if (!current) return;
    cmd.current = null;
    try { fs.closeSync(current.fd); } catch { /* already closed */ }
    try { fs.rmSync(current.partPath, { force: true }); } catch { /* best effort */ }
  }

  /** Ends a command exactly once; removes partial and (on error) completed files. */
  function finish(conn, cmd, outcome) {
    if (cmd.done) return;
    cmd.done = true;
    clearTimeout(cmd.timer);
    cmd.signal?.removeEventListener?.('abort', cmd.onAbort);
    dropPartial(cmd);
    if (conn.active === cmd) conn.active = null;
    const store = getStore();
    if (receivesFiles(cmd)) {
      if (outcome.ok) {
        for (const file of cmd.files) {
          store.appendAudit({ owner: conn.ownerId, chatId: cmd.chatId, domain: file.sourceHost, file: file.name, size: file.size, sha256: file.sha256, result: 'ok' });
        }
      } else {
        for (const file of cmd.files) fs.rmSync(file.path, { force: true });
        store.appendAudit({
          owner: conn.ownerId, chatId: cmd.chatId, domain: cmd.currentHost || cmd.domain || '',
          file: cmd.currentName || '', size: cmd.totalBytes, sha256: '', result: outcome.error.code,
        });
      }
    }
    cmd.resolve(outcome);
  }

  function abortCommand(conn, cmd, code, message, { notify = true } = {}) {
    if (cmd.done) return;
    if (notify && conn.ws.readyState === 1) {
      send(conn.ws, { type: 'cmd', id: crypto.randomUUID(), name: 'cancel', timeoutMs: 5000, args: { targetId: cmd.id } });
    }
    finish(conn, cmd, fail(code, message));
  }

  function onDownloadBegin(conn, cmd, msg) {
    if (cmd.current) return abortCommand(conn, cmd, 'E_INTERNAL', 'Overlapping download transfers.');
    const mime = String(msg.mime || '').split(';')[0].trim().toLowerCase();
    if (!(cmd.name === 'profile_session' ? mime === 'application/json' : cmd.name === 'record_session' ? mime === 'video/webm' : ['application/pdf', 'text/csv'].includes(mime))) return abortCommand(conn, cmd, 'E_TYPE', 'The file type is not supported by this command.');
    if (cmd.files.length >= MAX_FILES_PER_COMMAND) return abortCommand(conn, cmd, 'E_LIMIT', `At most ${MAX_FILES_PER_COMMAND} files per command.`);
    // A captured blob has no network origin: it must be attributed to the agent tab's own host, once.
    if (cmd.name === 'click' || ['record_session', 'profile_session'].includes(cmd.name)) {
      if (cmd.files.length >= 1) return abortCommand(conn, cmd, 'E_LIMIT', 'A click delivers at most one file.');
      if (consentHost(msg.sourceHost) !== consentHost(cmd.domain)) {
        return abortCommand(conn, cmd, 'E_DOMAIN_NOT_ALLOWED', 'The download host is not the agent tab host.');
      }
    }
    // The extension reports the final host of the fetch; it must be currently approved.
    cmd.currentHost = String(msg.sourceHost || '').toLowerCase().slice(0, 253);
    const sourceHost = consentHost(msg.sourceHost);
    if (!sourceHost || !getStore().isDomainAllowed(conn.ownerId, sourceHost)) {
      return abortCommand(conn, cmd, 'E_DOMAIN_NOT_ALLOWED', 'The download host is not on the allowed list.');
    }
    const declared = Number.isFinite(msg.size) ? msg.size : 0;
    if (declared > MAX_FILE_BYTES || cmd.totalBytes + declared > MAX_COMMAND_BYTES) {
      return abortCommand(conn, cmd, 'E_LIMIT', 'File or command size limit exceeded.');
    }
    const dir = path.join(getDownloadsDir(), safeSegment(cmd.chatId));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const name = sanitizeFileName(msg.name, mime);
    const partPath = path.join(dir, `.${crypto.randomUUID()}.part`);
    cmd.currentName = name;
    cmd.currentHost = sourceHost;
    cmd.current = {
      fd: fs.openSync(partPath, 'wx', 0o600), partPath, dir, name, mime, bytes: 0,
      declared, hash: crypto.createHash('sha256'), head: Buffer.alloc(0),
      decoder: ['text/csv', 'application/json'].includes(mime) ? new TextDecoder('utf-8', { fatal: true }) : null,
      sourceHost: cmd.currentHost, badContent: false,
    };
  }

  function onDownloadFrame(conn, cmd, payload) {
    const current = cmd.current;
    if (!current) return;
    if (payload.length > FRAME_MAX_BYTES) return abortCommand(conn, cmd, 'E_LIMIT', 'Binary frame too large.');
    if (current.bytes + payload.length > MAX_FILE_BYTES || cmd.totalBytes + current.bytes + payload.length > MAX_COMMAND_BYTES) {
      return abortCommand(conn, cmd, 'E_LIMIT', 'File or command size limit exceeded.');
    }
    if (['application/pdf', 'video/webm'].includes(current.mime) && current.head.length < 5) {
      current.head = Buffer.concat([current.head, payload.subarray(0, 5 - current.head.length)]);
    }
    if (current.decoder) {
      if (payload.includes(0)) current.badContent = true;
      else {
        try { current.decoder.decode(payload, { stream: true }); } catch { current.badContent = true; }
      }
    }
    fs.writeSync(current.fd, payload);
    current.hash.update(payload);
    current.bytes += payload.length;
  }

  function onDownloadEnd(conn, cmd, msg) {
    const current = cmd.current;
    if (!current) return;
    const sha256 = current.hash.digest('hex');
    if (current.decoder && !current.badContent) {
      try { current.decoder.decode(new Uint8Array(0)); } catch { current.badContent = true; }
    }
    if (current.mime === 'application/json' && !current.badContent) {
      try {
        const trace = JSON.parse(fs.readFileSync(current.partPath, 'utf8'));
        if (!Array.isArray(trace.traceEvents) || !trace.traceEvents.length || trace.traceEvents.length > 200000
          || !trace.traceEvents.every((event) => event && typeof event === 'object' && typeof event.name === 'string')) current.badContent = true;
      } catch { current.badContent = true; }
    }
    const sniffOk = current.mime === 'application/pdf'
      ? current.head.toString('latin1') === '%PDF-'
      : current.mime === 'video/webm' ? current.head.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) : !current.badContent;
    if (!current.bytes || !sniffOk) return abortCommand(conn, cmd, 'E_TYPE', 'File content does not match its declared type.');
    if (String(msg.sha256 || '').toLowerCase() !== sha256) return abortCommand(conn, cmd, 'E_INTERNAL', 'sha256 mismatch.');
    if (current.declared && current.declared !== current.bytes) return abortCommand(conn, cmd, 'E_INTERNAL', 'Size mismatch.');
    fs.closeSync(current.fd);
    let finalPath = path.join(current.dir, current.name);
    const ext = path.extname(current.name);
    for (let n = 1; fs.existsSync(finalPath); n += 1) {
      // Reserve room for "-N" so the final name still fits the 120-character cap.
      const suffix = `-${n}`;
      const stem = current.name.slice(0, current.name.length - ext.length).slice(0, 120 - ext.length - suffix.length);
      finalPath = path.join(current.dir, `${stem}${suffix}${ext}`);
    }
    fs.renameSync(current.partPath, finalPath);
    cmd.current = null;
    cmd.totalBytes += current.bytes;
    cmd.files.push({
      path: finalPath, name: path.basename(finalPath), size: current.bytes, sha256, mime: current.mime, sourceHost: current.sourceHost,
    });
  }

  function onResult(conn, msg) {
    const cmd = conn.active;
    if (!cmd || !msg || typeof msg !== 'object' || typeof msg.id !== 'string' || msg.id !== cmd.id) return;
    // A hostile or malformed result (e.g. object-valued fields whose coercion throws)
    // must fail only the active command, never the socket handler.
    try {
      if (msg.ok !== true) {
        const error = sanitizeError(msg.error);
        if (error.code === 'E_NO_TAB' && cmd.tabId !== null) conn.tabs.delete(cmd.tabId);
        return finish(conn, cmd, { ok: false, error });
      }
      if (['record_session', 'profile_session'].includes(cmd.name) && cmd.recordStop) {
        if (cmd.current || cmd.files.length !== 1) return abortCommand(conn, cmd, 'E_INTERNAL', 'Capture did not deliver one complete file.', { notify: false });
        return finish(conn, cmd, { ok: true, data: { ...sanitizeResult(cmd.name, msg.data), files: cmd.files.map((file) => ({ ...file })) } });
      }
      if (cmd.name === 'download') {
        if (cmd.current) return abortCommand(conn, cmd, 'E_INTERNAL', 'Download ended with an unfinished file.', { notify: false });
        return finish(conn, cmd, { ok: true, data: { files: cmd.files.map((file) => ({ ...file })) } });
      }
      if (cmd.name === 'click' && cmd.expectDownload) {
        if (cmd.current) return abortCommand(conn, cmd, 'E_INTERNAL', 'Download ended with an unfinished file.', { notify: false });
        if (cmd.files.length !== 1) return abortCommand(conn, cmd, 'E_INTERNAL', 'The click reported success without a file.', { notify: false });
        const clicked = sanitizeResult('click', msg.data);
        return finish(conn, cmd, { ok: true, data: { ...clicked, clicked: true, files: cmd.files.map((file) => ({ ...file })) } });
      }
      let data;
      if (cmd.name === 'capture_tab') {
        const raw = msg.data && typeof msg.data === 'object' ? msg.data : {};
        const encoded = String(raw.data || '');
        if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
          return abortCommand(conn, cmd, 'E_TYPE', 'Screenshot must be a JPEG under the size limit.', { notify: false });
        }
        const image = Buffer.from(encoded, 'base64');
        const dimensions = parseJpegDimensions(image);
        if (raw.mimeType !== 'image/jpeg' || sniffImageMime(image) !== 'image/jpeg' || image.length > MAX_SCREENSHOT_BYTES
          || !dimensions || dimensions.width > 1280
          || (Number.isInteger(raw.width) && raw.width !== dimensions.width)
          || (Number.isInteger(raw.height) && raw.height !== dimensions.height)) {
          return abortCommand(conn, cmd, 'E_TYPE', 'Screenshot must be a JPEG under the size limit.', { notify: false });
        }
        const frame = { data: encoded, mimeType: 'image/jpeg', width: dimensions.width, height: dimensions.height };
        const saved = saveBrowserScreenshot(cmd.chatId, frame);
        data = { path: saved.path, width: dimensions.width, height: dimensions.height };
      } else data = sanitizeResult(cmd.name, msg.data);
      if ((cmd.name === 'open_url' || cmd.name === 'page_state') && data.tabId >= 0 && data.url) {
        conn.tabs.set(data.tabId, data.url);
        // open_url may redirect onto a different exact host (including www).
        // Request consent now instead of reporting success and failing the next read.
        const denied = requireDomain(conn.ownerId, cmd.chatId, cmd.name, scopeOfUrl(conn, data.url));
        if (denied) return finish(conn, cmd, denied);
      } else if (cmd.name === 'wait_for' && data.condition === 'navigation' && cmd.tabId !== null && data.url) {
        // The tab finished a navigation: later commands are checked against its new host.
        conn.tabs.set(cmd.tabId, data.url);
      } else if (cmd.name === 'list_tabs') {
        const store = getStore();
        // Rebuild conn.tabs only when the worker returned the complete registry;
        // when truncated (>50 tabs), preserve previously known tabs outside the cap.
        const complete = !data.truncated;
        const nextTabs = complete ? new Map() : conn.tabs;
        for (const tab of data.tabs) {
          if (tab.host_permission && tab.url) {
            const domain = scopeOfUrl(conn, tab.url);
            if (!domain || (!isSelfScope(domain) && !store.isDomainAllowed(conn.ownerId, domain))) {
              tab.url = null;
              tab.title = null;
              tab.host_permission = false;
              if (!complete) nextTabs.delete(tab.tabId);
            } else {
              nextTabs.set(tab.tabId, tab.url);
            }
          } else if (!complete) {
            nextTabs.delete(tab.tabId);
          }
        }
        conn.tabs = nextTabs;
      } else if (cmd.name === 'close_tab' && cmd.tabId !== null) {
        conn.tabs.delete(cmd.tabId);
      }
      if (cmd.name === 'focus_tab') conn.focusedBy = data.focused && data.tabId === cmd.tabId
        ? { chatId: cmd.chatId, tabId: cmd.tabId } : null;
      return finish(conn, cmd, { ok: true, data });
    } catch {
      abortCommand(conn, cmd, 'E_INTERNAL', 'Invalid extension result.', { notify: false });
    }
  }

  function onMessage(conn, raw, isBinary) {
    const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    const cmd = conn.active;
    if (isBinary) {
      if (cmd && receivesFiles(cmd) && buffer.length > 16 && buffer.subarray(0, 16).equals(uuidBytes(cmd.id))) {
        try { onDownloadFrame(conn, cmd, buffer.subarray(16)); } catch (err) { abortCommand(conn, cmd, 'E_INTERNAL', clip(err.message, 120)); }
      }
      return;
    }
    if (buffer.length > MAX_TEXT_FRAME_BYTES) {
      if (cmd) abortCommand(conn, cmd, 'E_LIMIT', 'Extension response exceeded frame size limit.', { notify: false });
      return;
    }
    let msg;
    try { msg = JSON.parse(buffer.toString('utf8')); } catch { return; }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    if (msg.type === 'extension.status') {
      conn.selfOrigin = normalizeSelfOrigin(msg.selfOrigin);
      conn.chatOriginSupported = msg.chatOriginSupported === true;
      conn.suggestedOrigin = normalizeSelfOrigin(msg.suggestedOrigin);
      const version = (value) => typeof value === 'string' && /^\d+(?:\.\d+){0,3}$/.test(value) && value.length <= 24 ? value : null;
      conn.extensionStatus = {
        webRequest: typeof msg.webRequest === 'boolean' ? msg.webRequest : null,
        debugger: msg.debugger === true,
        advancedEnabled: msg.advancedEnabled === true,
        version: version(msg.version),
        update: msg.update && typeof msg.update === 'object' ? {
          latestVersion: version(msg.update.latestVersion),
          available: msg.update.available === true,
          localInstall: msg.update.localInstall === true,
          failed: !!msg.update.error,
        } : null,
      };
      return;
    }
    if (msg.type === 'ping') return send(conn.ws, { type: 'pong' });
    if (msg.type === 'result') return onResult(conn, msg);
    // The extension reports the user stop; both sides enforce it (see stoppedInstalls).
    if (msg.type === 'agent.state') {
      if (msg.stopped === true) {
        stoppedInstalls.add(stopKey(conn.ownerId, conn.installId));
        bumpAccessRevision();
      }
      return;
    }
    if (msg.type === 'agent.resumed') {
      if (stoppedInstalls.delete(stopKey(conn.ownerId, conn.installId))) bumpAccessRevision();
      return;
    }
    if (!cmd || !receivesFiles(cmd) || msg.requestId !== cmd.id) return;
    try {
      if (msg.type === 'download.begin') onDownloadBegin(conn, cmd, msg);
      else if (msg.type === 'download.end') onDownloadEnd(conn, cmd, msg);
    } catch (err) {
      abortCommand(conn, cmd, 'E_INTERNAL', clip(err.message, 120));
    }
  }

  function register(ws, install) {
    const store = getStore();
    const ownerId = install.ownerId;
    const previous = conns.get(ownerId);
    if (previous) {
      conns.delete(ownerId);
      previous.ws.close(4409, 'replaced');
    }
    if (store.isKilled(ownerId)) {
      ws.close(4403, 'killed');
      return null;
    }
    const conn = { ws, ownerId, installId: install.installId, active: null, tabs: new Map(), selfOrigin: '' };
    conns.set(ownerId, conn);
    ws.on('message', (raw, isBinary) => onMessage(conn, raw, isBinary));
    ws.once('close', () => {
      if (conns.get(ownerId) === conn) conns.delete(ownerId);
      if (conn.active) finish(conn, conn.active, fail('E_DISCONNECTED', 'The Chrome extension disconnected.'));
    });
    // `stopped` hands a remembered stop back to an extension that may have lost it.
    send(ws, { type: 'authed', installId: install.installId, ...store.listDomains(ownerId), diagnosticsEnabled: store.isDiagnosticsEnabled(ownerId), stopped: isStopped(conn) });
    const waiters = reconnectWaiters.get(ownerId);
    if (waiters) {
      reconnectWaiters.delete(ownerId);
      for (const wake of waiters) wake(conn);
    }
    return conn;
  }

  /** Waits for an authenticated extension socket for `ownerId` up to `waitMs`. */
  function waitForReconnect(ownerId, waitMs, signal) {
    const existing = conns.get(ownerId);
    if (existing && existing.ws.readyState === 1) return Promise.resolve(existing);
    if (waitMs <= 0 || signal?.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      let settled = false;
      const done = (conn) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
        const set = reconnectWaiters.get(ownerId);
        if (set) {
          set.delete(done);
          if (!set.size) reconnectWaiters.delete(ownerId);
        }
        resolve(conn);
      };
      const onAbort = () => done(null);
      const timer = setTimeout(() => done(null), waitMs);
      signal?.addEventListener?.('abort', onAbort, { once: true });
      let set = reconnectWaiters.get(ownerId);
      if (!set) {
        set = new Set();
        reconnectWaiters.set(ownerId, set);
      }
      set.add(done);
    });
  }

  // A QR identifies a waiting socket only. Approval still requires an interactive owner.
  const qrWaiters = new Map();
  function waitForPhone(ws) {
    if (qrWaiters.size >= 16) return ws.close(4429, 'too many pairing requests');
    const ticket = crypto.randomBytes(24).toString('hex');
    const expires = Date.now() + 120000;
    const timeout = setTimeout(() => ws.close(4401, 'QR expired'), 120000);
    const remove = () => {
      clearTimeout(timeout);
      qrWaiters.delete(ticket);
    };
    ws.once('close', remove);
    ws.once('message', () => { remove(); ws.close(4403, 'unexpected message'); });
    qrWaiters.set(ticket, ownerId => {
      remove();
      if (Date.now() >= expires || ws.readyState !== 1) return false;
      const { code } = getStore().createPairingCode(ownerId);
      ws.send(JSON.stringify({ type: 'qr-approved', code }));
      ws.close(1000);
      return true;
    });
    send(ws, { type: 'qr-ticket', ticket });
  }

  /** Handles one new `/ws-chrome-ext` socket whose Origin already passed the gate. */
  function handleConnection(ws, req) {
    const originId = chromeExtensionIdFromOrigin(String(req?.headers?.origin || ''));
    if (!originId) {
      ws.close(4403, 'origin not allowed');
      return;
    }
    const timer = setTimeout(() => ws.close(4401, 'auth timeout'), authTimeoutMs);
    ws.once('close', () => clearTimeout(timer));
    const onFirst = (raw, isBinary) => {
      ws.off('message', onFirst);
      clearTimeout(timer);
      let msg;
      try {
        if (isBinary) throw new Error('binary');
        msg = JSON.parse(Buffer.from(raw).toString('utf8'));
      } catch {
        ws.close(4403, 'invalid auth message');
        return;
      }
      // The first frame is untrusted: only plain string fields reach the store, and
      // any unexpected throw closes the socket instead of escaping the handler.
      try {
        if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.type !== 'string') {
          return ws.close(4403, 'invalid auth message');
        }
        const store = getStore();
        if (msg.type === 'qr-wait') return waitForPhone(ws);
        if (msg.type === 'pair') {
          if (typeof msg.code !== 'string' || typeof msg.extensionId !== 'string'
            || (msg.label !== undefined && typeof msg.label !== 'string')) {
            return ws.close(4403, 'invalid auth message');
          }
          if (msg.extensionId !== originId) return ws.close(4403, 'extension id mismatch');
          const redeemed = store.redeemPairingCode(msg.code, { extensionId: originId, label: msg.label });
          if (!redeemed?.ok || !redeemed.install || typeof redeemed.token !== 'string') return ws.close(4403, 'pairing failed');
          send(ws, { type: 'paired', installId: redeemed.install.installId, token: redeemed.token });
          register(ws, redeemed.install);
          return;
        }
        if (msg.type === 'auth') {
          if (typeof msg.installId !== 'string' || typeof msg.token !== 'string') return ws.close(4403, 'invalid auth message');
          const install = store.authenticate(msg.installId, msg.token, originId);
          if (!install) return ws.close(4403, 'invalid credentials');
          register(ws, install);
          return;
        }
        ws.close(4403, 'invalid auth message');
      } catch {
        try { ws.close(4403, 'invalid auth message'); } catch { /* transport already closed */ }
      }
    };
    // A WebSocket must always observe transport errors, including before pairing.
    const onError = () => {
      clearTimeout(timer);
      ws.off('message', onFirst);
      try { ws.close(1011, 'socket error'); } catch { /* the transport may already be closed */ }
    };
    ws.on('error', onError);
    ws.once('close', () => ws.off('error', onError));
    ws.on('message', onFirst);
  }

  function requireDomain(ownerId, chatId, name, domain, selfUrl = '') {
    const store = getStore();
    if (!domain) {
      let consentId = '';
      if (chatId && selfUrl) {
        try { consentId = getDomainConsent().prompt({ chatId, ownerId, domain: '', selfUrl, toolName: name }); } catch { /* Best-effort chat card. */ }
      }
      return fail('E_DOMAIN_NOT_ALLOWED', consentId
        ? 'This address requires manual Chrome setup. A chat card offers a page link and setup instructions; access is not granted automatically.'
        : 'Only HTTPS URLs on an approved host or an explicitly configured Cretli origin can be used.');
    }
    // A scope with a scheme is the Cretli origin the user approved in the extension popup.
    if (isSelfScope(domain)) return null;
    if (store.isDomainAllowed(ownerId, domain)) return null;
    store.requestDomain(ownerId, domain, chatId);
    pushDomains(ownerId);
    if (chatId) {
      try { getDomainConsent().prompt({ chatId, ownerId, domain, toolName: name }); } catch { /* Best-effort chat card. */ }
    }
    return fail('E_DOMAIN_NOT_ALLOWED', `The domain ${domain} is not on your allowed list. Approve it in the chat card or in Settings, then retry.`);
  }

  /** @returns {{ args?: Record<string, any>, uploadPlan?: any, error?: ReturnType<typeof fail> }} */
  function validateArgs(conn, name, args, ownerId, chatId) {
    const store = getStore();
    const input = args && typeof args === 'object' ? args : {};
    const needDomain = (domain) => requireDomain(ownerId, chatId, name, domain);
    if (name === 'open_url') {
      const denied = requireDomain(ownerId, chatId, name, scopeOfUrl(conn, input.url), input.url);
      if (denied) return { error: denied };
      return { args: { url: String(input.url).slice(0, 2000), reuseTab: input.reuseTab === true } };
    }
    // Tab registry commands do not require an approved page domain: list_tabs only
    // enumerates agent-owned tabs (scrubbing url/title without permission), and
    // focus_tab/close_tab act solely on agent-owned tabs (foreign tab -> E_NO_TAB).
    if (name === 'list_tabs') {
      return { args: {} };
    }
    if (name === 'focus_tab' || name === 'close_tab') {
      if (!Number.isInteger(input.tabId) || input.tabId <= 0) {
        return { error: fail('E_NO_TAB', 'tabId is required.') };
      }
      return { args: { tabId: input.tabId } };
    }
    if (!Number.isInteger(input.tabId)) return { error: fail('E_NO_TAB', 'tabId is required.') };
    const tabUrl = conn.tabs.get(input.tabId);
    if (!tabUrl) return { error: fail('E_NO_TAB', 'Unknown tab. Open the page with chrome_ext_open first.') };
    const tabDomain = scopeOfUrl(conn, tabUrl);
    const tabDenied = needDomain(tabDomain);
    if (tabDenied) return { error: tabDenied };
    if (isSelfScope(tabDomain) && (['fill', 'type_text', 'upload_files', 'list_documents', 'download'].includes(name)
      || (name === 'click' && input.expect_download === true))) {
      return { error: fail('E_SELF_RESTRICTED', SAFE_MESSAGES.E_SELF_RESTRICTED) };
    }
    if (name === 'emulate_device') {
      if (!isSelfScope(tabDomain) && !store.isInteractAllowed(ownerId, tabDomain)) return { error: fail('E_INTERACT_NOT_ALLOWED', SAFE_MESSAGES.E_INTERACT_NOT_ALLOWED) };
      if (!['phone', 'tablet', 'desktop'].includes(input.preset)) return { error: fail('E_INVALID_ARGS', SAFE_MESSAGES.E_INVALID_ARGS) };
      for (const [key, min, max] of [['width', 240, 1920], ['height', 240, 2560], ['device_scale_factor', 1, 4]]) {
        if (input[key] !== undefined && (!Number.isFinite(input[key]) || input[key] < min || input[key] > max || (key !== 'device_scale_factor' && !Number.isInteger(input[key])))) return { error: fail('E_INVALID_ARGS', SAFE_MESSAGES.E_INVALID_ARGS) };
      }
      return { args: { tabId: input.tabId, preset: input.preset, ...(input.width ? { width: input.width } : {}), ...(input.height ? { height: input.height } : {}), ...(input.device_scale_factor ? { device_scale_factor: input.device_scale_factor } : {}) } };
    }
    if (name === 'record_session' || name === 'diagnostics_session' || name === 'profile_session') {
      if (!['start', 'status', 'stop', 'cancel'].includes(input.action)) return { error: fail('E_INVALID_ARGS', SAFE_MESSAGES.E_INVALID_ARGS) };
      const kind = name === 'record_session' ? 'video' : name === 'profile_session' ? 'performance' : 'diagnostics';
      if (input.action !== 'start') {
        if (typeof input.session_id !== 'string' || !/^[0-9a-f-]{36}$/.test(input.session_id)) return { error: fail('E_INVALID_ARGS', SAFE_MESSAGES.E_INVALID_ARGS) };
        return { args: { tabId: input.tabId, action: input.action, kind, session_id: input.session_id, chatId } };
      }
      const duration = input.duration_ms ?? 60000;
      if (!Number.isInteger(duration) || duration < 1000 || duration > 120000) return { error: fail('E_INVALID_ARGS', SAFE_MESSAGES.E_INVALID_ARGS) };
      const channels = input.channels ?? ['console', 'performance'];
      if (!Array.isArray(channels) || channels.length < 1 || channels.length > 3 || !channels.every((channel) => ['console', 'network', 'performance'].includes(channel))) return { error: fail('E_INVALID_ARGS', SAFE_MESSAGES.E_INVALID_ARGS) };
      return { args: { tabId: input.tabId, action: 'start', kind, duration_ms: duration, channels: [...new Set(channels)], chatId } };
    }
    if (DIAGNOSTIC_TOOLS[name]) {
      const duration = input.duration_ms === undefined ? 5000 : input.duration_ms;
      if (!Number.isInteger(duration) || duration < 1000 || duration > 30000) return { error: fail('E_INVALID_ARGS', SAFE_MESSAGES.E_INVALID_ARGS) };
      return { args: { tabId: input.tabId, duration_ms: duration } };
    }
    if (name === 'page_state') {
      return { args: { tabId: input.tabId } };
    }
    if (name === 'page_read') {
      const mode = input.mode === undefined ? 'text' : input.mode;
      if (mode !== 'text' && mode !== 'wireframe') {
        return { error: fail('E_INVALID_ARGS', 'page_read mode must be "text" or "wireframe".') };
      }
      const selector = typeof input.selector === 'string' && input.selector.trim()
        ? input.selector.trim().slice(0, 500)
        : '';
      const viewport_only = input.viewport_only === true;
      const offset = Number.isInteger(input.offset) && input.offset >= 0 ? input.offset : 0;
      const max_chars = Number.isInteger(input.max_chars)
        ? Math.min(MAX_READ_MAX_CHARS, Math.max(1, input.max_chars))
        : DEFAULT_READ_MAX_CHARS;
      const max_nodes = Number.isInteger(input.max_nodes)
        ? Math.min(MAX_WIREFRAME_MAX_NODES, Math.max(1, input.max_nodes))
        : DEFAULT_WIREFRAME_MAX_NODES;
      return {
        args: {
          tabId: input.tabId,
          mode,
          ...(selector ? { selector } : {}),
          viewport_only,
          ...(mode === 'text' ? { offset, max_chars } : { max_nodes }),
        },
      };
    }
    if (name === 'capture_tab') {
      const quality = input.quality === undefined ? 60 : input.quality;
      if (!Number.isInteger(quality) || quality < 30 || quality > 90) return { error: fail('E_INVALID_ARGS', 'quality must be an integer from 30 to 90.') };
      return { args: { tabId: input.tabId, quality } };
    }
    if (name === 'list_documents') {
      const match = input.match && typeof input.match === 'object' ? input.match : {};
      const limit = Number.isInteger(input.limit) ? Math.min(200, Math.max(1, input.limit)) : 50;
      return {
        args: {
          tabId: input.tabId, limit,
          ...(typeof input.selector === 'string' && input.selector ? { selector: input.selector.slice(0, 500) } : {}),
          match: {
            ...(typeof match.hrefPattern === 'string' ? { hrefPattern: match.hrefPattern.slice(0, 200) } : {}),
            ...(typeof match.textPattern === 'string' ? { textPattern: match.textPattern.slice(0, 200) } : {}),
          },
        },
      };
    }
    if (name === 'wait_for') {
      // Needs an approved domain only (checked above), not `interact`.
      const selector = typeof input.selector === 'string' ? input.selector.trim() : '';
      const text = typeof input.text === 'string' ? input.text.replace(/\s+/g, ' ').trim() : '';
      if ((input.selector !== undefined && typeof input.selector !== 'string') || (input.text !== undefined && typeof input.text !== 'string')
        || (input.navigation !== undefined && typeof input.navigation !== 'boolean') || (input.gone !== undefined && typeof input.gone !== 'boolean')) {
        return { error: fail('E_INVALID_ARGS', 'wait_for arguments have the wrong type.') };
      }
      const conditions = [selector, text, input.navigation === true].filter(Boolean).length;
      if (conditions !== 1) return { error: fail('E_INVALID_ARGS', 'wait_for needs exactly one of selector, text or navigation:true.') };
      if (selector.length > 500 || text.length > MAX_WAIT_FOR_TEXT) return { error: fail('E_INVALID_ARGS', 'wait_for selector or text is too long.') };
      if (input.gone === true && input.navigation === true) return { error: fail('E_INVALID_ARGS', 'gone applies to selector or text only.') };
      const wait = input.timeout_ms === undefined ? DEFAULT_WAIT_FOR_TIMEOUT_MS : input.timeout_ms;
      if (!Number.isInteger(wait) || wait < MIN_WAIT_FOR_TIMEOUT_MS || wait > MAX_WAIT_FOR_TIMEOUT_MS) {
        return { error: fail('E_INVALID_ARGS', 'timeout_ms must be an integer from 1000 to 60000.') };
      }
      return {
        args: {
          tabId: input.tabId,
          ...(selector ? { selector } : {}),
          ...(text ? { text } : {}),
          ...(input.navigation === true ? { navigation: true } : { gone: input.gone === true }),
          timeout_ms: wait,
        },
      };
    }
    if (name === 'list_elements' || name === 'fill' || name === 'click' || name === 'upload_files' || name === 'type_text' || name === 'scroll') {
      if (!isSelfScope(tabDomain) && !store.isInteractAllowed(ownerId, tabDomain)) {
        return {
          error: fail(
            'E_INTERACT_NOT_ALLOWED',
            `Interactive form access is not enabled for ${tabDomain}. Enable interact for this host in Settings, then retry.`,
          ),
        };
      }
      if (name === 'list_elements') {
        const limit = Number.isInteger(input.limit) ? Math.min(200, Math.max(1, input.limit)) : 80;
        const selector = typeof input.selector === 'string' ? input.selector.trim().slice(0, 500) : '';
        const ref = typeof input.ref === 'string' ? input.ref.trim().slice(0, 32) : '';
        if (selector && ref) {
          return { error: fail('E_SELECTOR', 'list_elements accepts either selector or ref, not both.') };
        }
        return {
          args: {
            tabId: input.tabId,
            limit,
            ...(selector ? { selector } : {}),
            ...(ref ? { ref } : {}),
          },
        };
      }
      const selector = typeof input.selector === 'string' ? input.selector.trim().slice(0, 500) : '';
      const ref = typeof input.ref === 'string' ? input.ref.trim().slice(0, 32) : '';
      if (name === 'type_text') {
        if (selector && ref) return { error: fail('E_SELECTOR', 'type_text accepts either selector or ref, not both.') };
        if (!selector && !ref) return { error: fail('E_SELECTOR', 'type_text requires either a CSS selector or an element ref.') };
        if ((input.text !== undefined && typeof input.text !== 'string') || (input.keys !== undefined && !Array.isArray(input.keys))) {
          return { error: fail('E_INVALID_ARGS', 'type_text needs text as a string and keys as an array.') };
        }
        if (input.clear !== undefined && typeof input.clear !== 'boolean') return { error: fail('E_INVALID_ARGS', 'type_text clear must be a boolean.') };
        const clear = input.clear === true;
        const text = (input.text || '').replace(/\r\n?/g, '\n');
        const keys = input.keys || [];
        if (Array.from(text).length > TYPE_TEXT_MAX_CHARS) return { error: fail('E_LIMIT', `type_text types at most ${TYPE_TEXT_MAX_CHARS} characters.`) };
        if (keys.length > TYPE_TEXT_MAX_KEYS) return { error: fail('E_LIMIT', `type_text presses at most ${TYPE_TEXT_MAX_KEYS} keys.`) };
        if (/[\u0000-\u0009\u000b-\u001f\u007f]/.test(text)) return { error: fail('E_INVALID_ARGS', 'type_text text may not contain control characters; use keys for Tab.') };
        if (!keys.every((key) => TYPE_TEXT_KEY_SET.has(key))) {
          return { error: fail('E_INVALID_ARGS', `type_text keys must be one of ${TYPE_TEXT_KEYS.join(', ')}.`) };
        }
        if (!text && !keys.length && !clear) return { error: fail('E_INVALID_ARGS', 'type_text needs text, keys or clear.') };
        return { args: { tabId: input.tabId, ...(ref ? { ref } : { selector }), text, keys: [...keys], ...(clear ? { clear: true } : {}) } };
      }
      if (name === 'scroll') {
        if (selector && ref) return { error: fail('E_SELECTOR', 'scroll accepts either selector or ref, not both.') };
        if (input.to !== undefined && input.to !== 'top' && input.to !== 'bottom') return { error: fail('E_INVALID_ARGS', 'scroll to must be "top" or "bottom".') };
        if (input.delta_y !== undefined && (!Number.isInteger(input.delta_y) || Math.abs(input.delta_y) > MAX_SCROLL_DELTA_PX)) {
          return { error: fail('E_INVALID_ARGS', `scroll delta_y must be an integer from -${MAX_SCROLL_DELTA_PX} to ${MAX_SCROLL_DELTA_PX}.`) };
        }
        if (input.to !== undefined && input.delta_y !== undefined) return { error: fail('E_INVALID_ARGS', 'scroll accepts either to or delta_y, not both.') };
        if (!selector && !ref && input.to === undefined && input.delta_y === undefined) {
          return { error: fail('E_INVALID_ARGS', 'scroll needs a target element, to or delta_y.') };
        }
        return {
          args: {
            tabId: input.tabId,
            ...(ref ? { ref } : selector ? { selector } : {}),
            ...(input.to !== undefined ? { to: input.to } : {}),
            ...(input.delta_y !== undefined ? { delta_y: input.delta_y } : {}),
          },
        };
      }
      if (name === 'click' || name === 'fill') {
        if (selector && ref) return { error: fail('E_SELECTOR', `${name} accepts either selector or ref, not both.`) };
        if (!selector && !ref) return { error: fail('E_SELECTOR', `${name} requires either a CSS selector or an element ref.`) };
        const target = ref ? { ref } : { selector };
        if (name === 'click') {
          if (input.expect_download === undefined || input.expect_download === false) {
            if (input.download_timeout_ms !== undefined) return { error: fail('E_INVALID_ARGS', 'download_timeout_ms needs expect_download: true.') };
            return { args: { tabId: input.tabId, ...target } };
          }
          if (input.expect_download !== true) return { error: fail('E_INVALID_ARGS', 'expect_download must be a boolean.') };
          const wait = input.download_timeout_ms === undefined ? DEFAULT_CLICK_DOWNLOAD_TIMEOUT_MS : input.download_timeout_ms;
          if (!Number.isInteger(wait) || wait < MIN_CLICK_DOWNLOAD_TIMEOUT_MS || wait > MAX_CLICK_DOWNLOAD_TIMEOUT_MS) {
            return { error: fail('E_INVALID_ARGS', 'download_timeout_ms must be an integer from 1000 to 60000.') };
          }
          return { args: { tabId: input.tabId, ...target, expect_download: true, download_timeout_ms: wait } };
        }
        if (typeof input.value !== 'string') return { error: fail('E_INTERNAL', 'fill requires a string value.') };
        return { args: { tabId: input.tabId, ...target, value: input.value.slice(0, 10000) } };
      }
      if (!selector) return { error: fail('E_SELECTOR', `${name} requires a CSS selector.`) };
      // upload_files
      if (input.dropSelector !== undefined && typeof input.dropSelector !== 'string') {
        return { error: fail('E_INVALID_ARGS', 'dropSelector must be a string.') };
      }
      const dropSelector = typeof input.dropSelector === 'string' ? input.dropSelector.trim().slice(0, 500) : '';
      if (input.dropSelector !== undefined && !dropSelector) {
        return { error: fail('E_INVALID_ARGS', 'dropSelector must be a non-empty CSS selector.') };
      }
      if (input.verify !== undefined && typeof input.verify !== 'boolean') {
        return { error: fail('E_INVALID_ARGS', 'verify must be a boolean.') };
      }
      if (input.verify_timeout_ms !== undefined
        && (!Number.isInteger(input.verify_timeout_ms) || input.verify_timeout_ms < MIN_UPLOAD_VERIFY_TIMEOUT_MS || input.verify_timeout_ms > MAX_UPLOAD_VERIFY_TIMEOUT_MS)) {
        return { error: fail('E_INVALID_ARGS', `verify_timeout_ms must be an integer from ${MIN_UPLOAD_VERIFY_TIMEOUT_MS} to ${MAX_UPLOAD_VERIFY_TIMEOUT_MS}.`) };
      }
      const rawFiles = Array.isArray(input.files) ? input.files : [];
      if (!rawFiles.length) return { error: fail('E_LIMIT', 'upload_files needs at least one file.') };
      if (rawFiles.length > MAX_UPLOAD_FILES) return { error: fail('E_LIMIT', `At most ${MAX_UPLOAD_FILES} files per upload.`) };
      const planned = [];
      const unapproved = [];
      let totalBytes = 0;
      for (const entry of rawFiles) {
        const filePath = typeof entry?.path === 'string' ? entry.path.trim() : '';
        if (!filePath || !path.isAbsolute(filePath)) return { error: fail('E_TYPE', 'Each upload file needs an absolute path.') };
        // The consent card shows the resolved target, never the name of a symlink.
        let realPath;
        let stat;
        try {
          realPath = fs.realpathSync(filePath);
          stat = fs.statSync(realPath);
        } catch { return { error: fail('E_TYPE', 'Upload file not found.') }; }
        if (!stat.isFile()) return { error: fail('E_TYPE', 'Upload path must be a regular file.') };
        // Images stay on the smaller limit; every other type shares the package limit.
        const sourceExt = path.extname(realPath).toLowerCase();
        const image = /^\.(jpe?g|png|webp)$/.test(sourceExt);
        const fileLimit = image ? MAX_UPLOAD_FILE_BYTES : MAX_UPLOAD_PACKAGE_BYTES;
        if (stat.size <= 0 || stat.size > fileLimit) return { error: fail('E_LIMIT', 'Upload file exceeds size limit.') };
        totalBytes += stat.size;
        if (totalBytes > (image ? MAX_UPLOAD_COMMAND_BYTES : MAX_UPLOAD_PACKAGE_BYTES)) return { error: fail('E_LIMIT', 'Total upload size limit exceeded.') };
        // Sniff only the leading magic bytes; never load a large package into RAM at once.
        let header;
        try { header = readFileHeader(realPath, 12); } catch { return { error: fail('E_TYPE', 'Upload file could not be read.') }; }
        // Images and ZIP-based .aab/.apk packages need only the host grant; anything else needs the user's card.
        const zipPackage = /^\.(aab|apk)$/.test(sourceExt) && header.length >= 4 && header[0] === 0x50 && header[1] === 0x4b && header[2] === 0x03 && header[3] === 0x04;
        const imageMime = zipPackage ? '' : sniffImageMime(header);
        const mime = zipPackage ? 'application/octet-stream' : imageMime || UPLOAD_MIME_BY_EXT[sourceExt] || 'application/octet-stream';
        const ext = imageMime ? { 'image/png': '.png', 'image/webp': '.webp' }[imageMime] || '.jpg' : sourceExt;
        const rawName = typeof entry?.name === 'string' && entry.name.trim() ? entry.name.trim() : path.basename(filePath);
        const safeName = rawName.split(/[\\/]/).pop().replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 110) || `upload${ext}`;
        if (!zipPackage && !imageMime) {
          let sha256;
          try { sha256 = hashFileChunked(realPath); } catch { return { error: fail('E_TYPE', 'Upload file could not be read.') }; }
          if (!getUploadConsent().isGranted({ chatId, domain: tabDomain, sha256 })) {
            unapproved.push({ name: safeName, path: realPath, size: stat.size, sha256 });
          }
        }
        planned.push({ realPath, name: safeName, mime, size: stat.size });
      }
      if (unapproved.length) {
        const consentId = getUploadConsent().prompt({ chatId, domain: tabDomain, files: unapproved });
        return {
          error: fail('E_UPLOAD_NOT_APPROVED', consentId
            ? 'The user has to approve this file in the chat card. Stop and wait; the chat resumes after the answer.'
            : 'This file type needs the user\'s approval and no card could be raised in this chat.'),
        };
      }
      return {
        args: {
          tabId: input.tabId,
          selector,
          ...(dropSelector ? { dropSelector } : {}),
          ...(input.verify !== undefined ? { verify: input.verify } : {}),
          ...(input.verify_timeout_ms !== undefined ? { verify_timeout_ms: input.verify_timeout_ms } : {}),
        },
        uploadPlan: { files: planned, totalBytes },
      };
    }
    const items = Array.isArray(input.items) ? input.items : [];
    if (!items.length) return { error: fail('E_SELECTOR', 'download needs at least one item.') };
    if (items.length > MAX_FILES_PER_COMMAND) return { error: fail('E_LIMIT', `At most ${MAX_FILES_PER_COMMAND} files per command.`) };
    const clean = [];
    for (const item of items) {
      const selector = typeof item?.selector === 'string' ? item.selector.slice(0, 500) : '';
      const href = typeof item?.href === 'string' ? item.href.slice(0, 2000) : '';
      if (!selector && !href) return { error: fail('E_SELECTOR', 'Each item needs a selector or href.') };
      if (href) {
        const hrefDomain = scopeOfUrl(conn, href);
        if (!hrefDomain) return { error: fail('E_DOMAIN_NOT_ALLOWED', 'Document links must be https URLs.') };
        if (hrefDomain !== tabDomain) {
          const denied = needDomain(hrefDomain);
          if (denied) return { error: denied };
        }
      }
      clean.push({ ...(selector ? { selector } : {}), ...(href ? { href } : {}) });
    }
    return { args: { tabId: input.tabId, items: clean } };
  }

  /**
   * Runs one command for the owner. Never throws for protocol failures: those
   * come back as `{ ok: false, error }`. `ctx.authorize` may throw (tool gates).
   * @returns {Promise<any>} `{ ok: true, data }` or `{ ok: false, error: { code, message } }`
   */
  async function execute(ctx, name, args, signal) {
    if (!DIAGNOSTIC_TOOLS[name]) return executeCommand(ctx, name, args, signal);
    const owner = String(ctx.ownerSessionId || '');
    const domain = scopeOfUrl(conns.get(owner), conns.get(owner)?.tabs.get(args?.tabId));
    let outcome;
    try {
      outcome = await executeCommand(ctx, name, args, signal);
      return outcome;
    } catch (error) {
      outcome = { ok: false, error: sanitizeError(error) };
      throw error;
    } finally {
      getStore().appendAudit({ owner, chatId: ctx.chatId, domain,
        tool: DIAGNOSTIC_TOOLS[name], result: outcome?.ok ? 'ok' : (outcome?.error?.code || 'E_INTERNAL') });
    }
  }

  function sendWireCommand(conn, { name, args, chatId, expectDownload = false }, timeoutMs, signal) {
    if (!conn || conn.ws.readyState !== 1) {
      return Promise.resolve(fail('E_DISCONNECTED', 'The Chrome extension disconnected.'));
    }
    if (conn.active) {
      return Promise.resolve(fail('E_BUSY', 'Another Chrome extension command is running.'));
    }
    return new Promise((resolve) => {
      const cmd = {
        id: crypto.randomUUID(),
        name,
        recordStop: ['record_session', 'profile_session'].includes(name) && args.action === 'stop',
        chatId: String(chatId || ''),
        resolve,
        done: false,
        expectDownload,
        tabId: Number.isInteger(args?.tabId) ? args.tabId : null,
        files: [],
        totalBytes: 0,
        current: null,
        currentName: '',
        currentHost: '',
        domain: scopeOfUrl(conn, conn.tabs.get(args.tabId) || args.url),
        signal,
        timer: null,
        onAbort: null,
      };
      cmd.timer = setTimeout(() => abortCommand(conn, cmd, 'E_TIMEOUT', 'The Chrome extension command timed out.'), timeoutMs);
      cmd.onAbort = () => abortCommand(conn, cmd, 'E_CANCELLED', 'The command was cancelled.');
      conn.active = cmd;
      if (signal?.aborted) return cmd.onAbort();
      signal?.addEventListener?.('abort', cmd.onAbort, { once: true });
      send(conn.ws, { type: 'cmd', id: cmd.id, name, timeoutMs, args });
    });
  }

  /**
   * Streams large upload files in bounded chunks (`upload_begin` -> `upload_chunk`* -> `upload_commit`),
   * retrying after an unexpected WebSocket disconnect up to `uploadMaxRetries` times and cleaning
   * up partial buffers in the tab via `upload_abort` on error or reconnect.
   */
  async function executeChunkedUpload(ctx, ownerId, initialConn, baseArgs, plan, timeoutMs, signal) {
    const tabUrl = initialConn.tabs.get(baseArgs.tabId) || '';
    const tabDomain = scopeOfUrl(initialConn, tabUrl);
    const deadline = Date.now() + timeoutMs;
    const remainingMs = () => Math.max(0, deadline - Date.now());
    let currentConn = initialConn;
    let staleUploadId = '';
    activeUploads.add(ownerId);
    try {
      for (let retry = 0; retry <= uploadMaxRetries; retry += 1) {
        if (signal?.aborted) return fail('E_CANCELLED', 'The command was cancelled.');
        if (remainingMs() <= 0) return fail('E_TIMEOUT', 'The Chrome extension command timed out.');
        if (retry > 0) {
          const waitBudget = Math.min(uploadReconnectWaitMs, remainingMs());
          const reconnected = await waitForReconnect(ownerId, waitBudget, signal);
          if (signal?.aborted) return fail('E_CANCELLED', 'The command was cancelled.');
          if (!reconnected || reconnected.ws.readyState !== 1) {
            return fail('E_DISCONNECTED', 'The Chrome extension disconnected.');
          }
          await ctx.authorize?.();
          const currentStore = getStore();
          if (currentStore.isKilled(ownerId)) return fail('E_KILLED', 'The Chrome extension was switched off with the kill switch.');
          const currentInstall = currentStore.getInstallForOwner(ownerId);
          if (!currentInstall) return fail('E_NOT_PAIRED', 'No Chrome extension is paired for this user.');
          if (conns.get(ownerId) !== reconnected || reconnected.ws.readyState !== 1 || reconnected.installId !== currentInstall.installId) {
            return fail('E_DISCONNECTED', 'The Chrome extension disconnected.');
          }
          if (isStopped(reconnected)) return fail('E_STOPPED_BY_USER', SAFE_MESSAGES.E_STOPPED_BY_USER);
          if (!isSelfScope(tabDomain) && (!currentStore.isDomainAllowed(ownerId, tabDomain) || !currentStore.isInteractAllowed(ownerId, tabDomain))) {
            return fail('E_INTERACT_NOT_ALLOWED', SAFE_MESSAGES.E_INTERACT_NOT_ALLOWED);
          }
          if (!reconnected.tabs.has(baseArgs.tabId) && tabUrl) reconnected.tabs.set(baseArgs.tabId, tabUrl);
          currentConn = reconnected;
          if (staleUploadId && remainingMs() > 0) {
            const abortRes = await sendWireCommand(
              currentConn,
              { name: 'upload_abort', args: { tabId: baseArgs.tabId, uploadId: staleUploadId }, chatId: ctx.chatId },
              Math.min(5_000, remainingMs()),
              signal,
            );
            staleUploadId = '';
            if (!abortRes.ok && abortRes.error.code === 'E_DISCONNECTED') continue;
          }
        }
        const uploadId = crypto.randomUUID();
        const filesMeta = plan.files.map((file) => ({
          name: file.name,
          mime: file.mime,
          size: file.size,
          chunks: Math.max(1, Math.ceil(file.size / uploadChunkBytes)),
        }));
        const beginRes = await sendWireCommand(
          currentConn,
          {
            name: 'upload_begin',
            args: {
              tabId: baseArgs.tabId,
              uploadId,
              selector: baseArgs.selector,
              ...(baseArgs.dropSelector ? { dropSelector: baseArgs.dropSelector } : {}),
              files: filesMeta,
            },
            chatId: ctx.chatId,
          },
          remainingMs(),
          signal,
        );
        if (!beginRes.ok) {
          if (beginRes.error.code === 'E_DISCONNECTED' && retry < uploadMaxRetries) {
            staleUploadId = uploadId;
            continue;
          }
          return beginRes;
        }
        let chunkFailure = null;
        for (let fileIndex = 0; fileIndex < plan.files.length && !chunkFailure; fileIndex += 1) {
          const file = plan.files[fileIndex];
          const totalChunks = filesMeta[fileIndex].chunks;
          let fd;
          try {
            fd = fs.openSync(file.realPath, 'r');
          } catch {
            chunkFailure = fail('E_TYPE', 'Upload file could not be read.');
            break;
          }
          try {
            for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
              if (signal?.aborted) { chunkFailure = fail('E_CANCELLED', 'The command was cancelled.'); break; }
              const left = remainingMs();
              if (left <= 0) { chunkFailure = fail('E_TIMEOUT', 'The Chrome extension command timed out.'); break; }
              const offset = chunkIndex * uploadChunkBytes;
              const length = Math.min(uploadChunkBytes, file.size - offset);
              const slice = readFileSlice(fd, offset, length);
              const chunkRes = await sendWireCommand(
                currentConn,
                {
                  name: 'upload_chunk',
                  args: {
                    tabId: baseArgs.tabId,
                    uploadId,
                    fileIndex,
                    chunkIndex,
                    base64: slice.toString('base64'),
                  },
                  chatId: ctx.chatId,
                },
                left,
                signal,
              );
              if (!chunkRes.ok) {
                chunkFailure = chunkRes;
                break;
              }
            }
          } finally {
            try { fs.closeSync(fd); } catch { /* already closed */ }
          }
        }
        if (chunkFailure) {
          if (chunkFailure.error.code === 'E_DISCONNECTED' && retry < uploadMaxRetries) {
            staleUploadId = uploadId;
            continue;
          }
          if (currentConn.ws.readyState === 1 && !currentConn.active && remainingMs() > 0) {
            await sendWireCommand(
              currentConn,
              { name: 'upload_abort', args: { tabId: baseArgs.tabId, uploadId }, chatId: ctx.chatId },
              Math.min(5_000, remainingMs()),
            ).catch(() => null);
          }
          return chunkFailure;
        }
        const commitLeft = remainingMs();
        if (commitLeft <= 0) {
          if (currentConn.ws.readyState === 1 && !currentConn.active) {
            await sendWireCommand(
              currentConn,
              { name: 'upload_abort', args: { tabId: baseArgs.tabId, uploadId }, chatId: ctx.chatId },
              5_000,
            ).catch(() => null);
          }
          return fail('E_TIMEOUT', 'The Chrome extension command timed out.');
        }
        const commitRes = await sendWireCommand(
          currentConn,
          {
            name: 'upload_commit',
            args: {
              tabId: baseArgs.tabId,
              uploadId,
              selector: baseArgs.selector,
              ...(baseArgs.dropSelector ? { dropSelector: baseArgs.dropSelector } : {}),
              ...(baseArgs.verify !== undefined ? { verify: baseArgs.verify } : {}),
              ...(baseArgs.verify_timeout_ms !== undefined ? { verify_timeout_ms: baseArgs.verify_timeout_ms } : {}),
            },
            chatId: ctx.chatId,
          },
          commitLeft,
          signal,
        );
        if (!commitRes.ok && commitRes.error.code === 'E_DISCONNECTED' && retry < uploadMaxRetries) {
          staleUploadId = uploadId;
          continue;
        }
        return commitRes;
      }
      return fail('E_DISCONNECTED', 'The Chrome extension disconnected.');
    } finally {
      activeUploads.delete(ownerId);
    }
  }

  async function executeCommand(ctx, name, args, signal) {
    const ownerId = String(ctx.ownerSessionId || '');
    const store = getStore();
    await ctx.authorize?.();
    if (DIAGNOSTIC_TOOLS[name] && !store.isDiagnosticsEnabled(ownerId)) return fail('E_DEBUG_DISABLED', SAFE_MESSAGES.E_DEBUG_DISABLED);
    if (store.isKilled(ownerId)) return fail('E_KILLED', 'The Chrome extension was switched off with the kill switch.');
    if (!store.getInstallForOwner(ownerId)) return fail('E_NOT_PAIRED', 'No Chrome extension is paired for this user.');
    const conn = conns.get(ownerId);
    if (!conn || conn.ws.readyState !== 1) return fail('E_DISCONNECTED', 'The Chrome extension is not connected.');
    if (isStopped(conn)) return fail('E_STOPPED_BY_USER', SAFE_MESSAGES.E_STOPPED_BY_USER);
    if (conn.active || activeUploads.has(ownerId)) return fail('E_BUSY', 'Another Chrome extension command is running.');
    const checked = validateArgs(conn, name, args, ownerId, ctx.chatId);
    if (checked.error) return checked.error;
    const requested = Number.isFinite(args?.timeoutMs) ? args.timeoutMs : 0;
    const expectDownload = name === 'click' && checked.args.expect_download === true;
    const fileTimeout = name === 'download' || expectDownload || name === 'upload_files';
    let timeoutMs = Math.min(MAX_TIMEOUT_MS, requested > 0 ? requested : (fileTimeout ? DOWNLOAD_TIMEOUT_MS : (name === 'capture_tab' ? CAPTURE_TIMEOUT_MS : DEFAULT_TIMEOUT_MS)));
    // The server deadline must outlive the page-side capture wait plus the transfer.
    if (expectDownload) timeoutMs = Math.max(timeoutMs, DOWNLOAD_TIMEOUT_MS);
    // wait_for: the extension ends the wait with E_TIMEOUT first; the server deadline adds a grace period.
    if (name === 'wait_for') timeoutMs = Math.min(MAX_TIMEOUT_MS, checked.args.timeout_ms + WAIT_FOR_GRACE_MS);
    if (['console_capture', 'network_capture', 'perf_metrics'].includes(name)) timeoutMs = checked.args.duration_ms + 5000;
    await ctx.authorize?.();
    // The second authorize may wait on a consent card: recheck kill, pairing and the
    // live connection so nothing is sent to a socket that was closed or replaced meanwhile.
    const currentStore = getStore();
    if (currentStore.isKilled(ownerId)) return fail('E_KILLED', 'The Chrome extension was switched off with the kill switch.');
    if (DIAGNOSTIC_TOOLS[name] && !currentStore.isDiagnosticsEnabled(ownerId)) return fail('E_DEBUG_DISABLED', SAFE_MESSAGES.E_DEBUG_DISABLED);
    const currentInstall = currentStore.getInstallForOwner(ownerId);
    if (!currentInstall) return fail('E_NOT_PAIRED', 'No Chrome extension is paired for this user.');
    if (conns.get(ownerId) !== conn || conn.ws.readyState !== 1 || conn.installId !== currentInstall.installId) {
      return fail('E_DISCONNECTED', 'The Chrome extension is not connected.');
    }
    if (isStopped(conn)) return fail('E_STOPPED_BY_USER', SAFE_MESSAGES.E_STOPPED_BY_USER);
    const tabScope = scopeOfUrl(conn, conn.tabs.get(checked.args.tabId));
    if (DIAGNOSTIC_TOOLS[name] && !isSelfScope(tabScope) && !currentStore.isDomainAllowed(ownerId, tabScope)) return fail('E_DOMAIN_NOT_ALLOWED', SAFE_MESSAGES.E_DOMAIN_NOT_ALLOWED);
    if (conn.active || activeUploads.has(ownerId)) return fail('E_BUSY', 'Another Chrome extension command is running.');
    if (name === 'upload_files' && checked.uploadPlan) {
      const inlineLimit = Math.min(uploadInlineMaxBytes, uploadChunkBytes);
      if (checked.uploadPlan.totalBytes > inlineLimit) {
        return executeChunkedUpload(ctx, ownerId, conn, checked.args, checked.uploadPlan, timeoutMs, signal);
      }
      const inlineFiles = [];
      for (const file of checked.uploadPlan.files) {
        let fd;
        try {
          fd = fs.openSync(file.realPath, 'r');
          const slice = readFileSlice(fd, 0, file.size);
          inlineFiles.push({ name: file.name, mime: file.mime, base64: slice.toString('base64') });
        } catch {
          return fail('E_TYPE', 'Upload file could not be read.');
        } finally {
          if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* already closed */ } }
        }
      }
      return sendWireCommand(conn, { name, args: { ...checked.args, files: inlineFiles }, chatId: ctx.chatId }, timeoutMs, signal);
    }
    return sendWireCommand(conn, { name, args: checked.args, chatId: ctx.chatId, expectDownload }, timeoutMs, signal);
  }

  return {
    handleConnection,
    approvePhonePairing(ownerId, ticket) {
      return qrWaiters.get(ticket)?.(ownerId) ?? false;
    },
    execute(ctx, name, args, signal) {
      if (name === 'human_login') return Promise.resolve(fail('E_PERMISSION_DENIED', 'Human input only.'));
      if (chromeHandedOff()) return Promise.resolve(fail('E_BUSY', 'The human controls Chrome.'));
      return withAgentAccess(null, () => execute(ctx, name, args, signal));
    },
    async fillHandoff(owner, chatId, tabId, origin, username, password) {
      const conn = conns.get(owner);
      if (!chromeHandedOff() || !conn || isStopped(conn) || getStore().isKilled(owner)
          || this.handoffOrigin(owner, chatId, tabId) !== origin
          || !getStore().isInteractAllowed(owner, new URL(origin).hostname)) return false;
      const result = await sendWireCommand(conn, {
        name: 'human_login', chatId, args: { tabId, origin, username, password },
      }, 8000);
      return result.ok && result.data?.filled === true;
    },
    handoffOrigin(owner, chatId, tabId) {
      const conn = conns.get(owner);
      if (!conn || conn.active || conn.ws.readyState !== 1 || conn.focusedBy?.chatId !== chatId ||
          conn.focusedBy.tabId !== tabId || getStore().isDiagnosticsEnabled(owner)) return '';
      if (!conn.tabs.has(tabId)) return '';
      const url = new URL(conn.tabs.get(tabId));
      if (!getStore().isDomainAllowed(owner, url.hostname)) return '';
      return url.protocol === 'https:' ? url.origin : '';
    },
    pushDomains,

    requestSelfAccess(ownerId, origin) {
      const conn = conns.get(ownerId);
      if (!conn?.chatOriginSupported || conn.ws.readyState !== 1 || conn.selfOrigin
        || !origin || normalizeSelfOrigin(origin) !== origin || isStopped(conn) || getStore().isKilled(ownerId)) return false;
      send(conn.ws, { type: 'chat.selfOrigin', origin });
      return true;
    },

    // A card can check its own target without revealing another configured address.
    selfAccess(ownerId, origin) {
      const conn = conns.get(ownerId);
      if (conn?.ws.readyState !== 1) return 'offline';
      if (stoppedInstalls.has(stopKey(ownerId, conn.installId)) || getStore().isKilled(ownerId)) return 'stopped';
      if (!conn.selfOrigin) {
        if (!conn.chatOriginSupported) return 'setup';
        return conn.suggestedOrigin === origin ? 'confirm' : 'available';
      }
      return conn.selfOrigin === origin ? 'ready' : 'mismatch';
    },

    /** Read-only snapshot for chrome_ext_status and the REST status route. No secrets. */
    status(ownerId) {
      const store = getStore();
      const install = store.getInstallForOwner(ownerId);
      const conn = conns.get(String(ownerId || ''));
      const domains = store.listDomains(ownerId);
      return {
        paired: !!install,
        connected: !!conn && conn.ws.readyState === 1,
        killed: store.isKilled(ownerId),
        diagnosticsEnabled: store.isDiagnosticsEnabled(ownerId),
        extensionStatus: conn?.ws.readyState === 1 ? conn.extensionStatus || null : null,
        // User stop in Chrome ("Stop agent"); separate from the kill switch and only cleared in the popup.
        stopped: !!install && stoppedInstalls.has(stopKey(ownerId, install.installId)),
        label: install?.label || '',
        lastSeenAt: install?.lastSeenAt || null,
        allowedDomains: domains.allowed,
        interactDomains: domains.interact,
        pendingDomains: domains.pending.map((item) => item.domain),
      };
    },

    setDiagnosticsEnabled(ownerId, enabled) {
      getStore().setDiagnosticsEnabled(ownerId, enabled);
      const conn = conns.get(ownerId);
      if (conn) send(conn.ws, { type: 'diagnostics', enabled: enabled === true });
      if (!enabled && conn?.active && DIAGNOSTIC_TOOLS[conn.active.name]) {
        abortCommand(conn, conn.active, 'E_DEBUG_DISABLED', SAFE_MESSAGES.E_DEBUG_DISABLED);
      }
    },

    /** Unpair: delete the token hash and close the socket with 4403 revoked. */
    revoke(ownerId) {
      const removed = getStore().revokeOwner(ownerId);
      // The installation is gone; a new pairing starts without the old stop.
      clearOwnerStops(ownerId);
      const conn = conns.get(String(ownerId || ''));
      if (conn) {
        conns.delete(conn.ownerId);
        conn.ws.close(4403, 'revoked');
      }
      return !!removed;
    },

    /** Server-side kill switch: refuses commands with E_KILLED and drops the socket. */
    setKilled(ownerId, killed) {
      getStore().setKilled(ownerId, killed === true);
      // Design section 2 point 6: the kill switch also deletes the token hash, so a re-pair is needed.
      if (killed === true) {
        getStore().revokeOwner(ownerId);
        clearOwnerStops(ownerId);
      }
      const conn = conns.get(String(ownerId || ''));
      if (killed === true && conn) {
        conns.delete(conn.ownerId);
        conn.ws.close(4403, 'killed');
      }
    },
  };
}

export const cretliExtensionBridge = createCretliExtensionBridge();

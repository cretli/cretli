/**
 * Latest screen context each paired Companion device reported (foreground app, page
 * URL, in-app screen). Kept in memory only: it describes "now", and a server
 * restart simply waits for the next heartbeat.
 */

const MAX_FIELD = 300;
const MAX_URL = 2048;

/**
 * @typedef {{
 *   packageName: string, url: string, screen: string, title: string,
 *   workspaceId: string, source: string, reportedAt: string, since: string,
 * }} CompanionContext
 */

/** @type {Map<string, CompanionContext>} */
const contexts = new Map();

/** @param {unknown} raw @param {number} [max] */
function clean(raw, max = MAX_FIELD) {
  // Stripping control characters is the point of this pattern.
  // eslint-disable-next-line no-control-regex
  return String(raw ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

/** Only http(s) URLs without credentials; anything else is dropped. */
function cleanUrl(raw) {
  const value = clean(raw, MAX_URL);
  if (!value) return '';
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  } catch {
    return '';
  }
}

const PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/;
const SOURCES = new Set(['usage-stats', 'accessibility', 'app-hook', 'manual']);

/**
 * Normalise one context report from a device.
 *
 * @param {Record<string, unknown>} input
 */
export function normalizeCompanionContextInput(input = {}) {
  const packageName = clean(input.packageName ?? input.package, 255);
  const source = clean(input.source, 40);
  return {
    packageName: PACKAGE_RE.test(packageName) ? packageName : '',
    url: cleanUrl(input.url),
    screen: clean(input.screen),
    title: clean(input.title),
    workspaceId: clean(input.workspaceId, 1024),
    source: SOURCES.has(source) ? source : 'manual',
  };
}

/**
 * Store a device's context. `since` keeps the time the same screen was first
 * seen, so later stages can tell how long the user has stayed on it.
 *
 * @param {string} deviceId
 * @param {Record<string, unknown>} input
 * @param {{ now?: number }} [options]
 * @returns {CompanionContext}
 */
export function setCompanionContext(deviceId, input, { now = Date.now() } = {}) {
  const next = normalizeCompanionContextInput(input);
  const previous = contexts.get(deviceId);
  const nowIso = new Date(now).toISOString();
  const sameScreen = previous
    && previous.packageName === next.packageName
    && previous.url === next.url
    && previous.screen === next.screen;
  /** @type {CompanionContext} */
  const stored = { ...next, reportedAt: nowIso, since: sameScreen ? previous.since : nowIso };
  contexts.set(deviceId, stored);
  return stored;
}

/** @param {string} deviceId */
export function getCompanionContext(deviceId) {
  return contexts.get(deviceId) || null;
}

/** @param {string} deviceId */
export function clearCompanionContext(deviceId) {
  contexts.delete(deviceId);
}

/** Test hook. */
export function __resetCompanionContextsForTest() {
  contexts.clear();
}

/**
 * Widget security settings persisted under data/ (`chat-widget-security.json`):
 * - `uiServers`: allowlist of MCP server ids whose Views may render in chat. Empty by default, so
 *   no external server gets UI until the user allows it in Settings; a View of any other server
 *   renders a text fallback.
 * - `limits`: optional overrides of the sandbox limits (HTML size, active widgets per chat,
 *   `tools/call` per minute), clamped to safe ranges.
 *
 * Written through `writeJsonAtomic` like the other data/ stores.
 */

import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../../persist/atomic-write.js';

export const WIDGET_SECURITY_FILE = 'chat-widget-security.json';
export const MAX_UI_SERVERS = 100;
/** MCP server ids are free strings (a UUID by default); only control characters are refused. */
// eslint-disable-next-line no-control-regex
const SERVER_ID_RE = /^[^\s\u0000-\u001f\u007f][^\u0000-\u001f\u007f]{0,127}$/;

/** Defaults and hard bounds of the sandbox limits. */
export const DEFAULT_WIDGET_LIMITS = Object.freeze({
  /** View HTML size; matches the server resource cap (`MCP_APP_HTML_MAX_BYTES`). */
  maxHtmlBytes: 2 * 1024 * 1024,
  /** Sandbox sessions (rendered iframe widgets) open at the same time in one chat. */
  maxActivePerChat: 8,
  /** `tools/call` requests per widget per minute. */
  toolCallsPerMinute: 30,
});
const LIMIT_BOUNDS = Object.freeze({
  maxHtmlBytes: [1024, 2 * 1024 * 1024],
  maxActivePerChat: [1, 32],
  toolCallsPerMinute: [1, 600],
});

/**
 * @param {unknown} value
 * @returns {string} normalized server id or ''
 */
export function normalizeUiServerId(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  return SERVER_ID_RE.test(id) ? id : '';
}

/**
 * @param {unknown} list
 * @returns {string[]} unique valid ids, at most MAX_UI_SERVERS
 */
export function normalizeUiServerList(list) {
  const out = [];
  const seen = new Set();
  for (const entry of Array.isArray(list) ? list : []) {
    const id = normalizeUiServerId(entry);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_UI_SERVERS) break;
  }
  return out;
}

/**
 * @param {unknown} raw
 * @returns {{ maxHtmlBytes: number, maxActivePerChat: number, toolCallsPerMinute: number }}
 */
export function normalizeWidgetLimits(raw) {
  const record = raw && typeof raw === 'object' && !Array.isArray(raw) ? /** @type {Record<string, unknown>} */ (raw) : {};
  /** @type {Record<string, number>} */
  const out = {};
  for (const [key, fallback] of Object.entries(DEFAULT_WIDGET_LIMITS)) {
    const [min, max] = LIMIT_BOUNDS[/** @type {keyof typeof LIMIT_BOUNDS} */ (key)];
    const value = Number(record[key]);
    out[key] = Number.isFinite(value) && value > 0 ? Math.round(Math.min(max, Math.max(min, value))) : fallback;
  }
  return /** @type {any} */ (out);
}

/**
 * @param {{ dataDir: string }} options
 */
export function createWidgetSecuritySettings({ dataDir }) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) throw new TypeError('Widget security settings need dataDir');
  const file = path.join(path.resolve(dataDir), WIDGET_SECURITY_FILE);

  function read() {
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) throw new Error('unsafe');
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return { uiServers: normalizeUiServerList(parsed?.uiServers), limits: normalizeWidgetLimits(parsed?.limits) };
    } catch {
      // Missing or unreadable: the safe default (no server may render UI).
      return { uiServers: [], limits: normalizeWidgetLimits(null) };
    }
  }

  /** @param {{ uiServers: string[], limits: Record<string, number> }} next */
  function write(next) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeJsonAtomic(file, { version: 1, uiServers: next.uiServers, limits: next.limits });
  }

  return Object.freeze({
    file,
    read,
    getAllowlist: () => read().uiServers,
    getLimits: () => read().limits,
    /** @param {unknown} serverId */
    isServerAllowed(serverId) {
      const id = normalizeUiServerId(serverId);
      return Boolean(id) && read().uiServers.includes(id);
    },
    /** @param {unknown} list */
    setAllowlist(list) {
      const current = read();
      const uiServers = normalizeUiServerList(list);
      write({ ...current, uiServers });
      return uiServers;
    },
  });
}

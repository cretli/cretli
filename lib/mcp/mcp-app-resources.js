/**
 * MCP Apps (`io.modelcontextprotocol/ui`, spec 2026-01-26) on the server side:
 * - reads `_meta.ui` from tool definitions and call results;
 * - hides `visibility: ["app"]` tools from the model list;
 * - reads the `ui://` resource on the call's own connection, caches it by URI and content hash,
 *   enforces the HTML size cap and stores the HTML in a per-chat sidecar (never in history or
 *   widget props), returning the `ui` descriptor a `tool_call` event carries.
 *
 * Decisions and measurements: docs/mcp-apps-spike.md; contract: docs/mcp-apps.md.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { chatMediaDir } from '../chat-media.js';

export const MCP_APP_UI_EXTENSION = 'io.modelcontextprotocol/ui';
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';
/** Hard cap on one View's HTML (UTF-8 bytes of `text` or decoded `blob`); above it no `ui`. */
export const MCP_APP_HTML_MAX_BYTES = 2 * 1024 * 1024;
/** Above this size the View still renders, but a warning is logged. */
export const MCP_APP_HTML_WARN_BYTES = 1024 * 1024;
/** Sidecar directory inside one chat's media directory. */
export const MCP_APP_SIDECAR_DIR = 'mcp-apps';
export const MCP_APP_SIDECAR_FILE_RE = /^[a-f0-9]{64}\.html$/;

const RESOURCE_CACHE_TTL_MS = 5 * 60 * 1000;
const RESOURCE_CACHE_MAX_ENTRIES = 64;
const MAX_URI_CHARS = 2048;
const VISIBILITY_VALUES = new Set(['model', 'app']);

/** Client capabilities Cretli advertises to every external MCP server. */
export function mcpAppClientCapabilities() {
  return { extensions: { [MCP_APP_UI_EXTENSION]: { mimeTypes: [MCP_APP_MIME_TYPE] } } };
}

/** @param {unknown} value */
function asRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? /** @type {Record<string, any>} */ (value) : null;
}

/** @param {unknown} value */
function readUri(value) {
  if (typeof value !== 'string') return '';
  const uri = value.trim();
  return uri.startsWith('ui://') && uri.length <= MAX_URI_CHARS ? uri : '';
}

/**
 * JSON-safe copy of a small metadata object; anything that does not survive JSON is dropped.
 * @param {unknown} value
 */
function cloneJson(value) {
  const record = asRecord(value);
  if (!record) return undefined;
  try {
    return JSON.parse(JSON.stringify(record));
  } catch {
    return undefined;
  }
}

/**
 * Normalized `_meta.ui` of a tool definition or call result, or null when it has none.
 * `resourceUri` falls back to the legacy flat key `_meta["ui/resourceUri"]`.
 *
 * @param {unknown} meta the `_meta` object
 * @returns {{ resourceUri?: string, visibility?: string[], csp?: Record<string, any>, permissions?: Record<string, any>, prefersBorder?: boolean } | null}
 */
export function readMcpUiMeta(meta) {
  const record = asRecord(meta);
  if (!record) return null;
  const ui = asRecord(record.ui) || {};
  /** @type {Record<string, any>} */
  const out = {};
  const resourceUri = readUri(ui.resourceUri) || readUri(record['ui/resourceUri']);
  if (resourceUri) out.resourceUri = resourceUri;
  if (Array.isArray(ui.visibility)) {
    const visibility = [...new Set(ui.visibility.filter((entry) => VISIBILITY_VALUES.has(entry)))];
    if (visibility.length) out.visibility = visibility;
  }
  const csp = cloneJson(ui.csp);
  if (csp) out.csp = csp;
  const permissions = cloneJson(ui.permissions);
  if (permissions) out.permissions = permissions;
  if (typeof ui.prefersBorder === 'boolean') out.prefersBorder = ui.prefersBorder;
  return Object.keys(out).length ? out : null;
}

/**
 * A tool is hidden from the model only when it declares a visibility list without `model`
 * (`["app"]`). Such tools stay in the catalog and callable for the widget bridge.
 *
 * @param {Record<string, any> | null | undefined} tool catalog row
 */
export function isMcpToolVisibleToModel(tool) {
  const visibility = tool?.ui?.visibility;
  if (!Array.isArray(visibility) || visibility.length === 0) return true;
  return visibility.includes('model');
}

/**
 * Resolves the View resource for one call: the result's `_meta.ui.resourceUri` (or the flat
 * legacy key) wins, then the tool definition.
 *
 * @param {unknown} rawResult raw `CallToolResult`
 * @param {Record<string, any> | null | undefined} toolDef catalog row
 */
export function resolveMcpUiResourceUri(rawResult, toolDef) {
  const fromResult = readMcpUiMeta(asRecord(rawResult)?._meta)?.resourceUri;
  return fromResult || readUri(toolDef?.ui?.resourceUri) || '';
}

/** @type {Map<string, { expiresAt: number, sha256: string, bytes: number, html: Buffer, meta: Record<string, any> | null }>} */
const resourceCache = new Map();

/**
 * Per-client cache scope. A `ui://` URI is only meaningful inside one MCP session: isolated
 * connections of the same server (other chat session or workspace) may serve different HTML
 * under an identical URI, so a cached View is never shared across client objects. A reconnect
 * creates a new client and therefore starts with an empty scope.
 *
 * @type {WeakMap<object, string>}
 */
const clientScopes = new WeakMap();
let nextClientScope = 0;

/** @param {object} client */
function clientScope(client) {
  let scope = clientScopes.get(client);
  if (!scope) {
    nextClientScope += 1;
    scope = `c${nextClientScope}`;
    clientScopes.set(client, scope);
  }
  return scope;
}

/** Drops cached resources of one server (all connections) or everything. */
export function clearMcpAppResourceCache(serverId = '') {
  const id = String(serverId || '');
  if (!id) {
    resourceCache.clear();
    return;
  }
  for (const key of resourceCache.keys()) {
    if (key.startsWith(`${id}\u0000`)) resourceCache.delete(key);
  }
}

/**
 * HTML of a `resources/read` result. Only an HTML content item is accepted.
 * @param {unknown} result
 * @param {string} uri
 * @returns {{ html: Buffer, meta: Record<string, any> | null } | { error: string, bytes?: number }}
 */
function extractHtml(result, uri) {
  const listed = asRecord(result)?.contents;
  /** @type {any[]} */
  const contents = Array.isArray(listed) ? listed : [];
  const item = contents.find((entry) => asRecord(entry) && (!entry.uri || entry.uri === uri)) || contents[0];
  const record = asRecord(item);
  if (!record) return { error: 'resource has no content' };
  const mime = String(record.mimeType || '').toLowerCase();
  if (mime && !mime.startsWith('text/html')) return { error: `unsupported mimeType ${mime}` };
  let html;
  if (typeof record.text === 'string') html = Buffer.from(record.text, 'utf8');
  else if (typeof record.blob === 'string') {
    // Reject before decoding a blob that is certainly too large.
    if (Math.floor(record.blob.length * 3 / 4) > MCP_APP_HTML_MAX_BYTES + 3) return { error: 'too_large', bytes: Math.floor(record.blob.length * 3 / 4) };
    html = Buffer.from(record.blob, 'base64');
  } else return { error: 'resource content has no text or blob' };
  return { html, meta: readMcpUiMeta(record._meta) };
}

/**
 * Writes the HTML once per content hash into the chat sidecar. Returns the reference or null
 * when the chat has no media store (disabled, operator or invalid id).
 *
 * @param {string} chatId
 * @param {Buffer} html
 * @param {string} sha256
 */
export function saveMcpAppSidecar(chatId, html, sha256) {
  const base = chatMediaDir(chatId);
  if (!base || !/^[a-f0-9]{64}$/.test(sha256)) return null;
  const dir = path.join(base, MCP_APP_SIDECAR_DIR);
  const file = `${sha256}.html`;
  const full = path.join(dir, file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(full)) {
    // Atomic replace: a concurrent reader never sees a half-written View.
    const temp = `${full}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(temp, html, { mode: 0o600 });
    fs.renameSync(temp, full);
  }
  return { file, path: full, mediaUrl: mcpAppMediaUrl(chatId, file) };
}

/**
 * Reference to a sidecar View. The authenticated read route that serves it belongs to the
 * sandbox host (docs/mcp-apps.md); history and widget props only carry this reference.
 *
 * @param {string} chatId
 * @param {string} file
 */
export function mcpAppMediaUrl(chatId, file) {
  return `/api/chats/${encodeURIComponent(chatId)}/mcp-apps/${encodeURIComponent(file)}`;
}

/**
 * @param {string} message
 * @param {Record<string, unknown>} [details]
 */
function defaultWarn(message, details) {
  console.warn(`[cretli] ${message}`, details || '');
}

/**
 * Reads the View of one call and returns the `ui` descriptor, or null (no View, unreadable,
 * oversize, or no sidecar store for this chat). Never throws: a failed View never fails the call.
 * `cacheKey` is the connection key; the cache is additionally scoped to the `client` object.
 *
 * @param {{
 *   client: { readResource: (params: { uri: string }, options?: Record<string, any>) => Promise<unknown> },
 *   cacheKey: string,
 *   serverId: string,
 *   chatId: string,
 *   toolName: string,
 *   raw: unknown,
 *   toolDef?: Record<string, any> | null,
 *   signal?: AbortSignal,
 *   warn?: (message: string, details?: Record<string, unknown>) => void,
 *   now?: number,
 * }} input
 * @returns {Promise<Record<string, any> | null>}
 */
export async function resolveMcpAppUi(input) {
  const warn = input.warn || defaultWarn;
  const uri = resolveMcpUiResourceUri(input.raw, input.toolDef);
  if (!uri) return null;
  const logDetails = { serverId: input.serverId, tool: input.toolName, uri };
  if (typeof input.client?.readResource !== 'function') return null;
  const now = Number.isFinite(input.now) ? Number(input.now) : Date.now();
  // serverId stays the first segment so clearMcpAppResourceCache(serverId) still matches.
  const cacheKey = `${input.serverId}\u0000${input.cacheKey}\u0000${clientScope(input.client)}\u0000${uri}`;
  let cached = resourceCache.get(cacheKey);
  if (cached && cached.expiresAt <= now) {
    resourceCache.delete(cacheKey);
    cached = undefined;
  }
  if (!cached) {
    let read;
    try {
      read = await input.client.readResource({ uri }, input.signal ? { signal: input.signal } : undefined);
    } catch (error) {
      warn('MCP app resource read failed', { ...logDetails, error: String(/** @type {any} */ (error)?.message || error) });
      return null;
    }
    const extracted = extractHtml(read, uri);
    if ('error' in extracted) {
      if (extracted.error === 'too_large') {
        warn('MCP app HTML over the size limit; tool call has no ui', { ...logDetails, bytes: extracted.bytes, limit: MCP_APP_HTML_MAX_BYTES });
      } else {
        warn('MCP app resource not usable', { ...logDetails, error: extracted.error });
      }
      return null;
    }
    const bytes = extracted.html.length;
    if (bytes > MCP_APP_HTML_MAX_BYTES) {
      warn('MCP app HTML over the size limit; tool call has no ui', { ...logDetails, bytes, limit: MCP_APP_HTML_MAX_BYTES });
      return null;
    }
    if (bytes > MCP_APP_HTML_WARN_BYTES) {
      warn('MCP app HTML is large', { ...logDetails, bytes, warnAt: MCP_APP_HTML_WARN_BYTES });
    }
    const sha256 = createHash('sha256').update(extracted.html).digest('hex');
    cached = { expiresAt: now + RESOURCE_CACHE_TTL_MS, sha256, bytes, html: extracted.html, meta: extracted.meta };
    resourceCache.set(cacheKey, cached);
    while (resourceCache.size > RESOURCE_CACHE_MAX_ENTRIES) {
      resourceCache.delete(/** @type {string} */ (resourceCache.keys().next().value));
    }
  }
  let saved;
  try {
    saved = saveMcpAppSidecar(input.chatId, cached.html, cached.sha256);
  } catch (error) {
    warn('MCP app sidecar write failed', { ...logDetails, error: String(/** @type {any} */ (error)?.message || error) });
    return null;
  }
  if (!saved) return null;
  // UIResourceMeta on the content item wins over the tool definition (draft-compatible).
  const contentMeta = cached.meta || {};
  const defMeta = input.toolDef?.ui || {};
  /** @type {Record<string, any>} */
  const ui = { uri, mediaUrl: saved.mediaUrl, sha256: cached.sha256, serverId: input.serverId };
  const csp = contentMeta.csp || defMeta.csp;
  if (csp) ui.csp = csp;
  const permissions = contentMeta.permissions || defMeta.permissions;
  if (permissions) ui.permissions = permissions;
  const prefersBorder = typeof contentMeta.prefersBorder === 'boolean' ? contentMeta.prefersBorder : defMeta.prefersBorder;
  if (typeof prefersBorder === 'boolean') ui.prefersBorder = prefersBorder;
  if (Array.isArray(defMeta.visibility)) ui.visibility = [...defMeta.visibility];
  return ui;
}

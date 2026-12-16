/**
 * Security enforcement of the sandbox host (`cr-mcp-app`), DOM-free for Node tests
 * (docs/mcp-apps.md, "Threat model"):
 * - validation of every View → host message (shape and size) before the bridge sees it;
 * - audit entries of View ↔ host messages: method, direction, size and outcome only, never
 *   params, results or text;
 * - the sandbox session request (trust gate) and how its answer maps to what the host shows;
 * - the `X-Cretli-Widget-Token` header of server calls made for the View.
 */

/** Largest View → host message the host accepts (serialized JSON, UTF-16 code units). */
export const MAX_VIEW_MESSAGE_CHARS = 512 * 1024;
export const WIDGET_TOKEN_HEADER = 'X-Cretli-Widget-Token';
/** JSON-RPC error codes the host adds for security refusals. */
export const MCP_APP_SECURITY_ERRORS = Object.freeze({
  INVALID_REQUEST: -32600,
  /** `tools/call` over the per-minute budget. */
  RATE_LIMITED: -32003,
});

const METHOD_RE = /^[A-Za-z][A-Za-z0-9/_.-]{0,127}$/;
const RESOURCE_HASH_RE = /\/mcp-apps\/([a-f0-9]{64})\.html$/;

/**
 * @param {unknown} message
 * @returns {{ ok: true, chars: number, kind: 'request' | 'notification' | 'response' }
 *   | { ok: false, code: string, chars: number, id?: string | number }}
 */
export function validateViewMessage(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return { ok: false, code: 'not_an_object', chars: 0 };
  const msg = /** @type {Record<string, any>} */ (message);
  let chars = 0;
  try { chars = JSON.stringify(msg).length; } catch { return { ok: false, code: 'unserializable', chars: 0 }; }
  const id = typeof msg.id === 'string' || typeof msg.id === 'number' ? msg.id : undefined;
  const withId = (/** @type {string} */ code) => ({ ok: /** @type {false} */ (false), code, chars, ...(id !== undefined ? { id } : {}) });
  if (msg.jsonrpc !== '2.0') return withId('not_jsonrpc');
  if (chars > MAX_VIEW_MESSAGE_CHARS) return withId('message_too_large');
  if (msg.id !== undefined && msg.id !== null && id === undefined) return withId('invalid_id');
  if (typeof msg.id === 'string' && msg.id.length > 128) return { ok: false, code: 'invalid_id', chars };
  if (msg.method !== undefined) {
    if (typeof msg.method !== 'string' || !METHOD_RE.test(msg.method)) return withId('invalid_method');
    if (msg.params !== undefined && (msg.params === null || typeof msg.params !== 'object')) return withId('invalid_params');
    return { ok: true, chars, kind: id !== undefined ? 'request' : 'notification' };
  }
  if (id === undefined) return withId('invalid_response');
  return { ok: true, chars, kind: 'response' };
}

/**
 * Metadata-only audit entry of one message.
 * @param {'view->host' | 'host->view'} dir
 * @param {Record<string, any>} message
 * @param {{ outcome?: string, code?: string | number, chars?: number }} [extra]
 */
export function auditEntryFor(dir, message, extra = {}) {
  const method = typeof message?.method === 'string' && METHOD_RE.test(message.method) ? message.method : undefined;
  const kind = method ? (message.id !== undefined && message.id !== null ? 'request' : 'notification') : 'response';
  const code = extra.code !== undefined ? extra.code : (message?.error && typeof message.error.code === 'number' ? message.error.code : undefined);
  let bytes = extra.chars;
  if (bytes === undefined) { try { bytes = JSON.stringify(message).length; } catch { bytes = 0; } }
  return {
    dir,
    ...(method ? { method } : {}),
    kind,
    outcome: extra.outcome || (message?.error ? 'error' : 'ok'),
    ...(code !== undefined ? { code } : {}),
    bytes,
  };
}

/**
 * Buffers audit entries and flushes them in batches (size or delay).
 * @param {{
 *   flush: (entries: Array<Record<string, unknown>>) => void,
 *   max?: number,
 *   delayMs?: number,
 *   setTimer?: (fn: () => void, ms: number) => unknown,
 *   clearTimer?: (handle: unknown) => void,
 * }} options
 */
export function createAuditBuffer({ flush, max = 50, delayMs = 2000, setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (h) => clearTimeout(/** @type {any} */ (h)) }) {
  /** @type {Array<Record<string, unknown>>} */
  let entries = [];
  /** @type {unknown} */
  let timer = null;
  const drain = () => {
    if (timer) { clearTimer(timer); timer = null; }
    if (!entries.length) return;
    const batch = entries;
    entries = [];
    try { flush(batch); } catch { /* Audit transport errors never reach the View. */ }
  };
  return {
    /** @param {Record<string, unknown>} entry */
    push(entry) {
      entries.push(entry);
      if (entries.length >= max) drain();
      else if (!timer) timer = setTimer(drain, delayMs);
    },
    flush: drain,
    get size() { return entries.length; },
  };
}

/**
 * Sidecar content hash of a View (`/api/chats/<id>/mcp-apps/<sha256>.html`), or ''.
 * @param {unknown} mediaUrl
 */
export function resourceHashFromMediaUrl(mediaUrl) {
  const match = typeof mediaUrl === 'string' ? RESOURCE_HASH_RE.exec(mediaUrl) : null;
  return match ? match[1] : '';
}

/**
 * Body of `POST /api/chat-widgets/:id/sandbox-session`.
 * @param {{ chatId: string, source: { mediaUrl?: string, csp?: unknown, permissions?: unknown } }} input
 */
export function sandboxSessionBody({ chatId, source }) {
  return {
    chatId,
    resourceHash: resourceHashFromMediaUrl(source.mediaUrl),
    csp: source.csp && typeof source.csp === 'object' ? source.csp : null,
    permissions: source.permissions && typeof source.permissions === 'object' ? source.permissions : null,
  };
}

/**
 * What the host does with a sandbox-session answer.
 * @param {number} httpStatus
 * @param {Record<string, any> | null} body
 * @returns {{ phase: 'allowed', token: string, csp: Record<string, string[]>, permissions: string[], limits: Record<string, number> }
 *   | { phase: 'blocked', reason: string, messageKey: string, params?: Record<string, unknown>, retryOnChange: boolean }}
 */
export function interpretSessionResponse(httpStatus, body) {
  const data = body && typeof body === 'object' ? body : {};
  if (httpStatus >= 200 && httpStatus < 300 && data.ok === true && typeof data.token === 'string') {
    return {
      phase: 'allowed',
      token: data.token,
      csp: data.csp && typeof data.csp === 'object' ? data.csp : {},
      permissions: Array.isArray(data.permissions) ? data.permissions.filter((name) => typeof name === 'string') : [],
      limits: data.limits && typeof data.limits === 'object' ? data.limits : {},
    };
  }
  const status = String(data.status || data.code || `http_${httpStatus}`);
  switch (status) {
    case 'not_allowlisted':
      return { phase: 'blocked', reason: status, messageKey: 'chatWidgets.mcpApp.notAllowlisted', params: { server: String(data.serverId || '') }, retryOnChange: false };
    case 'consent_required':
      return { phase: 'blocked', reason: status, messageKey: data.stale ? 'chatWidgets.mcpApp.consentChanged' : 'chatWidgets.mcpApp.consentRequired', retryOnChange: true };
    case 'denied':
      return { phase: 'blocked', reason: status, messageKey: 'chatWidgets.mcpApp.consentDenied', retryOnChange: false };
    case 'unsupported':
      return { phase: 'blocked', reason: status, messageKey: 'chatWidgets.mcpApp.unsupported', retryOnChange: false };
    case 'html_too_large':
    case 'widget_html_too_large':
      return { phase: 'blocked', reason: 'html_too_large', messageKey: 'chatWidgets.mcpApp.htmlTooLarge', params: { max: formatKiB(data.maxBytes) }, retryOnChange: false };
    case 'too_many_active_widgets':
      return { phase: 'blocked', reason: 'too_many_active_widgets', messageKey: 'chatWidgets.mcpApp.tooManyActive', params: { limit: Number(data.limit) || 0 }, retryOnChange: true };
    case 'widget_not_live':
      return { phase: 'blocked', reason: status, messageKey: 'chatWidgets.mcpApp.notLive', retryOnChange: false };
    default:
      return { phase: 'blocked', reason: status, messageKey: 'chatWidgets.mcpApp.sessionError', params: { code: status }, retryOnChange: false };
  }
}

/** @param {unknown} bytes */
function formatKiB(bytes) {
  const value = Number(bytes);
  return Number.isFinite(value) && value > 0 ? Math.round(value / 1024) : 0;
}

/**
 * iframe `allow` attribute of granted permissions.
 * @param {string[]} permissions
 */
export function permissionsAllowAttribute(permissions) {
  const names = { camera: 'camera', microphone: 'microphone', geolocation: 'geolocation', clipboardWrite: 'clipboard-write' };
  return (Array.isArray(permissions) ? permissions : [])
    .filter((name) => Object.hasOwn(names, name))
    .map((name) => names[/** @type {keyof typeof names} */ (name)])
    .join('; ');
}

/**
 * Whether the host should grant a fullscreen request right away: only for a live widget and only
 * while the user is interacting (transient activation, which a click inside the View frame also
 * gives the host page). Otherwise the host asks with its own dialog.
 * @param {{ live: boolean, userActive: boolean }} input
 * @returns {'grant' | 'ask' | 'refuse'}
 */
export function fullscreenDecision({ live, userActive }) {
  if (!live) return 'refuse';
  return userActive ? 'grant' : 'ask';
}

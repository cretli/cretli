/**
 * Fail-closed self-approval lock for an agent that controls the host desktop.
 *
 * While an agent holds `control` consent, everything it could use to approve its own
 * access (cards, plans, policy, permission replies, new tokens, ...) is refused at three
 * choke points: HTTP (middleware in server.js), WebSocket (open + frames, ws-router.ts) and
 * MCP (callContextTool + the external `/mcp` endpoint). This module is the single place
 * that owns the lock state and EVERY exception list, so widening one means changing this
 * file and the test that pins its exact contents (tests/desktop-agent-lock.test.js).
 *
 * States: `inactive` -> `active` -> `releasing` -> `inactive`. `releasing` lasts until the
 * helper confirmed `release` (or died) plus one second; elapsed time alone never lifts it.
 *
 * Exceptions are exact matches (method + path, path + frame type, tool name). There are no
 * prefix patterns anywhere in this file.
 */

import { isSpaShellPath } from '../spa-routes.js';

export const DESKTOP_AGENT_ACTIVE = 'desktop-agent-active';
export const DESKTOP_LOCK_STATES = Object.freeze(['inactive', 'active', 'releasing']);

/** @type {() => { state: string, chatId: string, consentId: string, retryAfterMs: number }} */
let provider = () => ({ state: 'inactive', chatId: '', consentId: '', retryAfterMs: 0 });

/**
 * The session manager registers itself here, so this module needs no imports.
 * @param {(() => { state: string, chatId: string, consentId: string, retryAfterMs: number }) | null} fn
 */
export function setDesktopLockProvider(fn) {
  provider = typeof fn === 'function' ? fn : () => ({ state: 'inactive', chatId: '', consentId: '', retryAfterMs: 0 });
}

/** Current lock snapshot (always one of DESKTOP_LOCK_STATES). */
export function getDesktopLock() {
  let value;
  try { value = provider(); } catch { value = null; }
  // A broken provider must not silently lift the lock: treat it as active.
  if (!value || !DESKTOP_LOCK_STATES.includes(value.state)) return { state: 'active', chatId: '', consentId: '', retryAfterMs: 0 };
  return value;
}

export const isDesktopLocked = () => getDesktopLock().state !== 'inactive';

/**
 * HTTP exceptions: exact `METHOD path`. Reads (GET/HEAD/OPTIONS) are never blocked.
 * Each entry says why it cannot approve or change anything.
 */
export const HTTP_LOCK_EXCEPTIONS = Object.freeze([
  // Owner controls for the running agent session: they only REDUCE agent power.
  'POST /api/desktop/agent/stop',
  'POST /api/desktop/agent/pause',
  'POST /api/desktop/agent/resume',
  'POST /api/desktop/agent/takeover',
  // Reads sent as POST (body carries parameters only); handlers checked: they return a frame / catalog.
  'POST /api/desktop/frame',
  'POST /api/desktop/displays',
  // Login must stay possible, logout ends the owner's consent.
  'POST /api/login',
  'POST /api/logout',
  // Transport only: the MCP bridge applies the MCP lock to every tool call (callContextTool).
  'POST /api/mcp/bridge/call',
  // Title and summary only (no approval power).
  'POST /api/set-chat-title-from-agent',
  'POST /api/set-chat-summary-from-agent',
  // Transport of /mcp for tokens that were already issued; tool calls are refused by the MCP lock.
  'POST /mcp',
]);

/**
 * Reads (GET/HEAD/OPTIONS) are NOT exempt wholesale: an audit of the routes that mutate or issue credentials on
 * GET found `/api/logout`, `/api/widget-authorize/:id`, `/widget-authorize/:id`, the OAuth `/oauth/authorize`
 * (mounted with `app.use`, so it answers GET), `/.well-known/*` and `/mcp`. Reads are therefore allowed only by
 * this explicit policy: exact pages and static assets outside `/api`, and `/api/*` reads minus the exact denies.
 * The SPA view paths (`isSpaShellPath`, e.g. `/chat`, `/settings/watcher`) serve the same static shell as `/`, so a
 * reload or deep link during the lock must open the UI with its Stop / Pause banner, not the JSON refusal.
 */
export const HTTP_READ_EXACT_ALLOWED = Object.freeze(['/', '/login', '/favicon.ico', '/icon.svg', '/sandbox-proxy']);
/** Static mounts served by express.static (bundle, model and app icons): file reads only. */
export const HTTP_READ_STATIC_PREFIXES = Object.freeze(['/dist/', '/harness-icons/', '/icons/']);
/** `/api` reads that change state or hand out credentials. Exact path or the given id-parameter prefix. */
export const HTTP_API_READ_DENIED_EXACT = Object.freeze(['/api/logout']);
export const HTTP_API_READ_DENIED_PREFIX = Object.freeze(['/api/widget-authorize/']);

/**
 * Normalises a request path the way Express would route it, so a case or encoding variant cannot slip past an
 * exact comparison: unreserved percent-escapes are decoded, duplicate slashes collapse, the trailing slash goes,
 * the path is case-folded (Express routing is case-insensitive). Anything that could hide a different route
 * (encoded slash or backslash, encoded NUL, malformed escape, dot segments) returns null and is always denied.
 * @param {unknown} raw
 * @returns {string | null}
 */
export function normalizeHttpPath(raw) {
  let path = String(raw ?? '');
  if (!path.startsWith('/') || path.includes('\\') || path.includes('\0')) return null;
  if (/%(?![0-9a-fA-F]{2})/.test(path)) return null;
  if (/%(2f|5c|00)/i.test(path)) return null;
  path = path.replace(/%([0-9a-fA-F]{2})/g, (match, hex) => {
    const char = String.fromCharCode(parseInt(hex, 16));
    return /[A-Za-z0-9\-._~]/.test(char) ? char : match.toUpperCase();
  });
  path = path.replace(/\/{2,}/g, '/').toLowerCase();
  const segments = path.split('/');
  if (segments.some((segment) => segment === '.' || segment === '..')) return null;
  return path.replace(/\/+$/, '') || '/';
}

/** @param {string} path normalised path (no trailing slash) */
export function isReadAllowedPath(path) {
  if (HTTP_READ_EXACT_ALLOWED.includes(path) || isSpaShellPath(path)) return true;
  if (!path.includes('..') && HTTP_READ_STATIC_PREFIXES.some((prefix) => path.startsWith(prefix))) return true;
  if (!path.startsWith('/api/')) return false;
  if (HTTP_API_READ_DENIED_EXACT.includes(path)) return false;
  return !HTTP_API_READ_DENIED_PREFIX.some((prefix) => path.startsWith(prefix));
}

/**
 * @param {{ method?: string, path?: string }} request
 * @returns {{ blocked: boolean, lock: ReturnType<typeof getDesktopLock> }}
 */
export function evaluateHttpRequest({ method, path }) {
  const lock = getDesktopLock();
  if (lock.state === 'inactive') return { blocked: false, lock };
  const verb = String(method || 'GET').toUpperCase();
  const clean = normalizeHttpPath(path);
  if (clean === null) return { blocked: true, lock };
  if (verb === 'GET' || verb === 'HEAD' || verb === 'OPTIONS') return { blocked: !isReadAllowedPath(clean), lock };
  return { blocked: !HTTP_LOCK_EXCEPTIONS.includes(`${verb} ${clean}`), lock };
}

// Owner-only writes from another device. Match actual decision IDs so named
// routes such as request and resolve-by-token cannot inherit this exception.
function isParallelWorkPath(path) {
  return ['/api/upload-file', '/api/upload-screenshot', '/api/upload-video', '/api/chats',
    '/api/chats/history-batch', '/api/chats/history-revisions-batch'].includes(path)
    || /^\/api\/chats\/[a-zA-Z0-9_-]+\/seen$/.test(path)
    || /^\/api\/decisions\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?:\/(?:dismiss|undo|reopen|explain|continuation\/retry|effects\/retry))?$/.test(path);
}

/**
 * Express middleware, registered right after `requireAuth` and before any route.
 * @returns {import('express').RequestHandler}
 */
export function desktopLockMiddleware(isRemoteOwner = (_req) => false) {
  return (req, res, next) => {
    const { blocked, lock } = evaluateHttpRequest({ method: req.method, path: req.path });
    if (!blocked) return next();
    if (lock.chatId && lock.consentId && req.method === 'POST'
      && isParallelWorkPath(req.path) && isRemoteOwner(req)) return next();
    return res.status(423).json(lockedBody(lock));
  };
}

/** @param {ReturnType<typeof getDesktopLock>} lock */
export function lockedBody(lock = getDesktopLock()) {
  return {
    ok: false,
    error: DESKTOP_AGENT_ACTIVE,
    code: DESKTOP_AGENT_ACTIVE,
    message: 'An agent is controlling the desktop. Retry after the control ends or is paused.',
    retryAfterMs: lock.retryAfterMs || 1000,
  };
}

/** WebSocket paths a NEW socket may open while locked (exact pathname after normalisation). */
export const WS_OPEN_EXCEPTIONS = Object.freeze({
  chat: '/ws-agent-sdk',
  desktop: '/ws-desktop',
  serverLogs: '/ws-server-logs',
  chromeExt: '/ws-chrome-ext',
});

/**
 * Classifies a WebSocket path into a filter category, or '' when sockets on it may not open.
 * @param {string} urlPath
 * @returns {'chat' | 'desktop' | 'serverLogs' | 'chromeExt' | ''}
 */
export function classifyWsPath(urlPath) {
  const path = String(urlPath || '');
  for (const [name, suffix] of Object.entries(WS_OPEN_EXCEPTIONS)) {
    if (path === suffix) return /** @type {any} */ (name);
  }
  return '';
}

/** Frame types accepted while locked, per socket category. Everything else is rejected. */
export const WS_FRAME_EXCEPTIONS = Object.freeze({
  // Reads and ping, plus send / steer / cancel of messages in the controlling chat. No mode change,
  // no permission or question replies (`opencodePermissionReply`, `opencodeQuestionReply`).
  chat: Object.freeze(['ping']),
  // The owner's own desktop stream: reads only (the owner session cannot start while the agent holds the host).
  desktop: Object.freeze(['ping', 'ack', 'hello']),
  serverLogs: Object.freeze(['ping']),
  // The extension returns results of commands that were started earlier; `agent.resumed` (it would undo a
  // human "Stop") and `pair` are NOT here.
  chromeExt: Object.freeze(['auth', 'ping', 'extension.status', 'result', 'agent.state', 'download.begin', 'download.end']),
});

/**
 * Message frames of the chat socket that count as "send, queue and cancel" and are allowed only on the socket
 * of the controlling chat or a separate owner device; a `mode` field is allowed only when it equals the chat's current mode
 * (a different one would bypass the blocked mode change).
 */
export const WS_CHAT_CONTROLLING_FRAMES = Object.freeze(['send', 'steer', 'cancel', 'queueRemove', 'queueMove', 'queueHold', 'queueSteer', 'queueForceSend']);

/**
 * @param {string} urlPath
 * @returns {{ blocked: boolean, lock: ReturnType<typeof getDesktopLock> }} whether a new socket must be refused
 */
export function evaluateWsOpen(urlPath) {
  const lock = getDesktopLock();
  if (lock.state === 'inactive') return { blocked: false, lock };
  return { blocked: classifyWsPath(urlPath) === '', lock };
}

/**
 * @param {string} urlPath
 * @param {{ type?: unknown } | null} message parsed JSON frame, or null for a binary/non-JSON frame
 * @param {{ remoteOwner?: () => boolean, binary?: boolean, socketChatId?: string, modeMatches?: boolean }} [options] `socketChatId`: chat id the chat socket is routed to;
 *   `modeMatches`: the caller verified that the frame's `mode` equals the chat's current mode
 * @returns {{ blocked: boolean, lock: ReturnType<typeof getDesktopLock>, type: string, needsModeCheck?: boolean }}
 */
export function evaluateWsFrame(urlPath, message, { remoteOwner = () => false, binary = false, socketChatId = '', modeMatches = false } = {}) {
  const lock = getDesktopLock();
  if (lock.state === 'inactive') return { blocked: false, lock, type: '' };
  const category = classifyWsPath(urlPath);
  if (!category) return { blocked: true, lock, type: '' };
  // Downloaded file parts of the Chrome extension are binary frames of an already running command.
  if (binary) return { blocked: category !== 'chromeExt', lock, type: '' };
  const type = typeof message?.type === 'string' ? message.type : '';
  if (category === 'chat' && WS_CHAT_CONTROLLING_FRAMES.includes(type)) {
    const own = !!lock.chatId && !!socketChatId && (socketChatId === lock.chatId || (!!lock.consentId && remoteOwner()));
    const hasMode = !!message && Object.prototype.hasOwnProperty.call(message, 'mode');
    // The UI attaches the chat's own mode to every prompt frame: that is allowed, a different mode is a mode change.
    if (own && hasMode && !modeMatches) return { blocked: true, lock, type, needsModeCheck: true };
    return { blocked: !own, lock, type };
  }
  return { blocked: !type || !WS_FRAME_EXCEPTIONS[category].includes(type), lock, type };
}

/**
 * MCP: while `active`, only the built-in Cretli server and exactly these tools, for the chat that
 * holds the consent. While `releasing` only status and the idempotent release of that same session.
 * `desktop_request` and `desktop_test`-like names are never allowed during the lock.
 */
export const MCP_ACTIVE_TOOL_EXCEPTIONS = Object.freeze([
  'desktop_status', 'desktop_release', 'desktop_screenshot', 'desktop_click', 'desktop_move',
  'desktop_drag', 'desktop_scroll', 'desktop_type', 'desktop_key',
  // Only reduces the agent's power: it releases the input before the lock comes off.
  'desktop_pause',
]);
export const MCP_RELEASING_TOOL_EXCEPTIONS = Object.freeze(['desktop_status', 'desktop_release']);

/**
 * @param {{ builtin: boolean, toolName: string, chatId: string, interactive?: boolean }} call
 *   `builtin` is true only when the server was resolved to the built-in Cretli server by the caller.
 * @returns {{ blocked: boolean, lock: ReturnType<typeof getDesktopLock> }}
 */
export function evaluateMcpToolCall({ builtin, toolName, chatId, interactive = true }) {
  const lock = getDesktopLock();
  if (lock.state === 'inactive') return { blocked: false, lock };
  const allowed = lock.state === 'active' ? MCP_ACTIVE_TOOL_EXCEPTIONS : MCP_RELEASING_TOOL_EXCEPTIONS;
  const ok = builtin === true
    && interactive === true
    && typeof toolName === 'string' && allowed.includes(toolName)
    && typeof chatId === 'string' && chatId !== '' && chatId === lock.chatId;
  return { blocked: !ok, lock };
}

/** MCP error raised before the tool handler runs. */
export function desktopLockError(lock = getDesktopLock()) {
  return Object.assign(new Error(`${DESKTOP_AGENT_ACTIVE}: an agent is controlling the desktop; retry after the control ends or is paused`), {
    code: DESKTOP_AGENT_ACTIVE,
    status: 423,
    retryAfterMs: lock.retryAfterMs || 1000,
  });
}

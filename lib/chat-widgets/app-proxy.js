/**
 * App proxy of `app` chat widgets with `view: "embed"` (docs/apps-and-ports.md, "Chat widget";
 * docs/mcp-apps.md, "Threat model").
 *
 * A registry app (`.cretli/apps.json`) that declares `widget { port, path, ... }` is shown in the
 * chat in an iframe with `sandbox="allow-scripts allow-forms"` (never `allow-same-origin`) that
 * loads `/widget-proxy/<instanceId>/<path>` from Cretli. Cretli forwards those requests to
 * `127.0.0.1:<widget.port>` only: no `port_expose`, no LAN traffic to the app.
 *
 * Access model:
 * - The host page (logged-in UI) opens a proxy instance for one `(chat, widget)` after the trust
 *   gate gave it a sandbox session (`POST /api/chat-widgets/:id/sandbox-session`). The instance id
 *   is a random 256-bit capability carried in the path, so the opaque-origin frame needs no
 *   Cretli cookie and its relative URLs stay inside the instance.
 * - The first request must also present a one-time launch token (`?cretli_widget_launch=`) that
 *   expires after `APP_PROXY_LAUNCH_TTL_MS`; until then the instance serves nothing. A used,
 *   expired or foreign launch token, an unknown or idle-expired instance answer 401.
 * - Every request re-reads the app definition: the port must still be the `widget.port` of that
 *   app and one of its `http` ports, else 403. A request can never name another host or port.
 * - Cretli cookies, `Authorization`, Cretli headers and hop-by-hop headers never reach the app;
 *   `Set-Cookie`, CSP, framing and other origin-wide headers of the app never reach the browser
 *   (the app shares the Cretli origin by URL, so they would act on Cretli itself).
 * - Responses carry the leaf-7 sandbox CSP (`buildSandboxProxyCsp`) plus the instance path as
 *   the only own-origin source and a CSP `sandbox` directive, so the document stays in an opaque
 *   origin even when opened directly in a tab. Redirects are rewritten into the instance or
 *   refused (no open redirect), dot segments and encoded slashes are refused.
 * - Response size and the number of open instances per chat follow the widget limits
 *   (`maxHtmlBytes`, `maxActivePerChat`); every denial is audited without header values or bodies.
 * - CORS: the frame has an opaque origin, so even its relative module scripts and `fetch('./api')`
 *   are cross-origin. The PROXY (never the app) therefore answers every authorised instance path
 *   with `Access-Control-Allow-Origin: *` and answers the preflight itself. The capability is the
 *   instance path, no cookie is sent or accepted, so credentials are never allowed and `Origin` is
 *   never reflected; the app's own `Access-Control-*` headers are dropped.
 * - The launch token is single use: a valid one activates the instance and a redirect removes it
 *   from the URL; any later request that carries the parameter answers 401.
 * - Instances expire on their own (an unref'd sweep timer): idle ones and those whose widget left
 *   `live` are closed together with their WebSocket tunnels, no further request needed. A tunnel
 *   needs an upstream handshake within `APP_PROXY_HANDSHAKE_TIMEOUT_MS` and an instance holds at
 *   most `APP_PROXY_MAX_TUNNELS` of them.
 */

import http from 'node:http';
import net from 'node:net';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { CHAT_ID_RE } from '../chat-media.js';
import { buildSandboxPermissionsPolicy, buildSandboxProxyCsp, SANDBOX_FRAME_FLAGS } from './sandbox-proxy.js';
import { createRateLimiter } from './security/limits.js';
import { WIDGET_TOKEN_HEADER } from './security/sessions.js';
import { readAppWidgetProps } from './types/app.js';

export const WIDGET_PROXY_PREFIX = '/widget-proxy/';
export const APP_PROXY_LAUNCH_PARAM = 'cretli_widget_launch';
/** The host loads the frame right after it got the URL; an unused launch token dies quickly. */
export const APP_PROXY_LAUNCH_TTL_MS = 60_000;
/** An instance nobody requested for this long is closed (same idle rule as sandbox sessions). */
export const APP_PROXY_IDLE_MS = 30 * 60_000;
/** Hard ceiling over all chats, on top of the per-chat `maxActivePerChat` limit. */
export const APP_PROXY_MAX_INSTANCES = 256;
/** An upstream that accepted the TCP connection must answer the WebSocket handshake within this. */
export const APP_PROXY_HANDSHAKE_TIMEOUT_MS = 10_000;
/** Concurrent WebSocket tunnels (pending or open) of one instance. */
export const APP_PROXY_MAX_TUNNELS = 8;
/** Background expiry sweep of idle instances and instances of widgets that are no longer live. */
export const APP_PROXY_SWEEP_MS = 5_000;
const CORS_METHODS = 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS';
const CORS_HEADERS = 'Content-Type, Accept, X-Requested-With, Range, If-None-Match';
const CORS_MAX_AGE_SECONDS = '600';
/** Request bodies the frame may send to the app (forms, fetch). */
export const APP_PROXY_MAX_REQUEST_BYTES = 8 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 30_000;
const LIVE_CHECK_INTERVAL_MS = 5_000;
/** The only upstream host: the app's own loopback listener. */
const UPSTREAM_HOST = '127.0.0.1';
const ID_RE = /^[A-Za-z0-9_-]{43}$/;
const PROXY_URL_RE = /^\/widget-proxy\/([^/?#]*)([^?#]*)(\?[^#]*)?/;

/** Request headers never forwarded to the app. */
const DROP_REQUEST_HEADERS = new Set([
  'host', 'connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'http2-settings',
  'cookie', 'authorization', 'origin', 'referer',
  'forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'x-real-ip',
]);
/** Response headers of the app that would act on the Cretli origin or the connection. */
const DROP_RESPONSE_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'te', 'trailer', 'transfer-encoding', 'upgrade',
  'set-cookie', 'set-cookie2', 'clear-site-data', 'strict-transport-security', 'public-key-pins', 'alt-svc',
  'content-security-policy', 'content-security-policy-report-only', 'x-frame-options', 'permissions-policy', 'feature-policy',
  'cross-origin-opener-policy', 'cross-origin-embedder-policy', 'cross-origin-resource-policy', 'origin-agent-cluster',
  'service-worker-allowed', 'refresh', 'link', 'report-to', 'reporting-endpoints', 'nel', 'location',
  'x-content-type-options', 'referrer-policy', 'cache-control',
]);

const CORS_RESPONSE_HEADERS = [
  'Access-Control-Allow-Origin', 'Access-Control-Allow-Credentials', 'Access-Control-Allow-Methods',
  'Access-Control-Allow-Headers', 'Access-Control-Expose-Headers', 'Access-Control-Max-Age', 'Access-Control-Allow-Private-Network',
];

/** @param {string} token */
const digest = (token) => createHash('sha256').update(token).digest();

/** @param {string} name */
const isCretliHeader = (name) => name.startsWith('x-cretli') || name.startsWith('x-csrf');

/**
 * Names listed in a `Connection` header are hop-by-hop as well.
 * @param {unknown} value
 */
function connectionTokens(value) {
  return new Set(String(Array.isArray(value) ? value.join(',') : value || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
}

/**
 * Splits `/widget-proxy/<id><rest>?<query>`.
 * @param {unknown} rawUrl
 * @returns {{ instanceId: string, rest: string, query: string } | null}
 */
export function parseWidgetProxyUrl(rawUrl) {
  const match = PROXY_URL_RE.exec(typeof rawUrl === 'string' ? rawUrl : '');
  if (!match) return null;
  return { instanceId: match[1], rest: match[2] || '/', query: match[3] ? match[3].slice(1) : '' };
}

/** @param {unknown} rawUrl */
export function isWidgetProxyPath(rawUrl) {
  return typeof rawUrl === 'string' && rawUrl.startsWith(WIDGET_PROXY_PREFIX);
}

/**
 * The upstream path of a proxied request, still percent-encoded as the browser sent it, or ''
 * when it could escape the app root or confuse a parser: dot segments (also encoded), encoded
 * slashes or backslashes, control characters and a leading `//`.
 *
 * @param {string} rest path after the instance id
 */
export function normalizeProxyPath(rest) {
  const value = rest || '/';
  if (!value.startsWith('/') || value.startsWith('//')) return '';
  // eslint-disable-next-line no-control-regex
  if (/[\\\u0000-\u001f\u007f\s]/.test(value)) return '';
  for (const segment of value.split('/')) {
    let decoded;
    try { decoded = decodeURIComponent(segment); } catch { return ''; }
    if (decoded === '.' || decoded === '..') return '';
    // eslint-disable-next-line no-control-regex
    if (/[/\\\u0000]/.test(decoded)) return '';
  }
  return value;
}

/**
 * Counts occurrences of the launch parameter name anywhere in a raw query (names or values) after
 * folding every encoding an app-side parser might undo: repeated percent-decoding (up to 4 rounds,
 * malformed escapes are left as they are, never thrown on), `+` as space, `&amp;` and `;` as
 * separators, lowercase. One conservative rule instead of a list of variants: the substring
 * anywhere counts, so a harmless value such as `?next=cretli_widget_launch` is refused after
 * activation too (accepted trade-off).
 * @param {string} query raw query without `?`
 */
function countLaunchOccurrences(query) {
  let folded = query;
  for (let round = 0; round < 4; round += 1) {
    const next = folded.replace(/%([0-9a-fA-F]{2})/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)));
    if (next === folded) break;
    folded = next;
  }
  folded = folded.replace(/\+/g, ' ').replace(/&amp;/gi, '&').toLowerCase();
  return folded.split(APP_PROXY_LAUNCH_PARAM).length - 1;
}

/**
 * Splits the launch token off a raw query. `present` is true when the name occurs in any form.
 * Only exactly one occurrence that is a plain, unencoded `cretli_widget_launch=<token>` pair (its
 * own `&` field) yields a `launch` value; every other shape yields '' and so can never activate.
 * A query without any occurrence is returned untouched (empty fields and all).
 * @param {string} query
 * @returns {{ query: string, launch: string, present: boolean }}
 */
function stripLaunchParam(query) {
  if (!query) return { query: '', launch: '', present: false };
  const occurrences = countLaunchOccurrences(query);
  if (occurrences === 0) return { query, launch: '', present: false };
  if (occurrences > 1) return { query: '', launch: '', present: true };
  const parts = query.split('&');
  const index = parts.findIndex((part) => part.startsWith(`${APP_PROXY_LAUNCH_PARAM}=`));
  if (index === -1) return { query: '', launch: '', present: true };
  const launch = parts[index].slice(APP_PROXY_LAUNCH_PARAM.length + 1);
  parts.splice(index, 1);
  return { query: parts.join('&'), launch, present: true };
}

/**
 * CSP of a proxied response: the leaf-7 sandbox CSP (restrictive default, no Cretli/loopback
 * source, `object-src 'none'`, `frame-ancestors` pinned to the Cretli page) plus the instance path
 * as the only own-origin source (so the app's relative scripts, styles, fetch, WebSocket and form
 * posts work) and a `sandbox` directive (opaque origin even as a top-level document).
 *
 * A custom package instance passes the domains its approved manifest declared (`csp`); an app
 * instance passes none.
 *
 * @param {{ hostOrigin: string, instanceId: string, csp?: unknown }} input
 */
export function buildAppProxyCsp({ hostOrigin, instanceId, csp = null }) {
  const base = buildSandboxProxyCsp({ hostOrigin, csp });
  const scoped = `${hostOrigin}${WIDGET_PROXY_PREFIX}${instanceId}/`;
  const wsScoped = scoped.replace(/^http/, 'ws');
  /** @type {Record<string, string>} */
  const extra = {
    'script-src': scoped,
    'style-src': scoped,
    'img-src': scoped,
    'font-src': scoped,
    'media-src': scoped,
    'connect-src': `${scoped} ${wsScoped}`,
    'form-action': scoped,
  };
  const directives = base.split(';').map((part) => part.trim()).filter(Boolean).map((directive) => {
    const [name, ...values] = directive.split(/\s+/);
    if (!extra[name]) return directive;
    const kept = values.filter((v) => v !== "'none'");
    return [name, ...kept, extra[name]].join(' ');
  });
  directives.push(`sandbox ${SANDBOX_FRAME_FLAGS}`);
  return directives.join('; ');
}

/**
 * Maps an app redirect into the instance: only a relative location or one that points at the
 * app's own loopback listener stays; anything else (other host, other port, `//host`) is refused.
 *
 * @param {unknown} location
 * @param {{ instanceId: string, port: number, upstreamPath: string }} input
 * @returns {string} rewritten location or '' when refused
 */
export function rewriteProxyLocation(location, { instanceId, port, upstreamPath }) {
  if (typeof location !== 'string' || !location || location.length > 4096) return '';
  let url;
  try { url = new URL(location, `http://${UPSTREAM_HOST}:${port}${upstreamPath || '/'}`); } catch { return ''; }
  if (url.protocol !== 'http:') return '';
  const host = url.hostname.toLowerCase();
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) return '';
  if (Number(url.port || 80) !== port) return '';
  if (url.username || url.password) return '';
  const pathname = normalizeProxyPath(url.pathname);
  if (!pathname) return '';
  return `${WIDGET_PROXY_PREFIX}${instanceId}${pathname}${url.search}${url.hash}`;
}

/**
 * The validated widget target of an app definition: `widget.port` that is one of the app's own
 * `http` ports. `requestedPort` (when given) must be exactly that port.
 *
 * @param {Record<string, any> | null | undefined} app
 * @param {number | undefined} [requestedPort]
 * @returns {{ ok: true, port: number, path: string, title: string, height: number | null } | { ok: false, status: number, code: string }}
 */
export function resolveWidgetTarget(app, requestedPort) {
  if (!app) return { ok: false, status: 404, code: 'app_not_found' };
  const widget = app.widget;
  if (!widget || !Number.isInteger(widget.port)) return { ok: false, status: 409, code: 'app_has_no_widget' };
  const httpPort = Array.isArray(app.ports) && app.ports.some((p) => p?.port === widget.port && p?.role === 'http');
  if (!httpPort) return { ok: false, status: 403, code: 'widget_proxy_port_forbidden' };
  if (requestedPort !== undefined && requestedPort !== widget.port) return { ok: false, status: 403, code: 'widget_proxy_port_forbidden' };
  return {
    ok: true,
    port: widget.port,
    path: typeof widget.path === 'string' && widget.path ? widget.path : '/',
    title: typeof widget.title === 'string' ? widget.title : '',
    height: Number.isInteger(widget.height) ? widget.height : null,
  };
}

/** Content types of static (custom package) files; anything else is served as bytes. */
const STATIC_CONTENT_TYPES = Object.freeze({
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', json: 'application/json; charset=utf-8',
  map: 'application/json; charset=utf-8', txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', ico: 'image/x-icon', woff: 'font/woff', woff2: 'font/woff2', wasm: 'application/wasm',
});

/**
 * Content type of a static file by its extension.
 * @param {string} file
 */
export function staticContentType(file) {
  const ext = /\.([a-z0-9]+)$/i.exec(file)?.[1]?.toLowerCase() || '';
  return /** @type {Record<string, string>} */ (STATIC_CONTENT_TYPES)[ext] || 'application/octet-stream';
}

/**
 * The file key of a static request path: percent-decoded segments joined by `/`. '' for the root,
 * a directory (trailing `/`) or anything `normalizeProxyPath` refuses: no listing, no traversal.
 * @param {string} upstreamPath normalized path (leading `/`)
 */
export function staticFileKey(upstreamPath) {
  if (!upstreamPath || upstreamPath === '/' || upstreamPath.endsWith('/')) return '';
  const segments = upstreamPath.slice(1).split('/');
  try {
    const decoded = segments.map((segment) => decodeURIComponent(segment));
    if (decoded.some((segment) => !segment || segment === '.' || segment === '..' || segment.includes('/') || segment.includes('\\') || segment.includes('\0'))) return '';
    return decoded.join('/');
  } catch {
    return '';
  }
}

/**
 * @typedef {{ files: Map<string, Buffer>, csp: unknown, isAllowed: () => boolean }} StaticSource
 * @typedef {{
 *   id: string, chatId: string, widgetId: string, workspaceDir: string, appId: string, port: number,
 *   launchDigest: Buffer | null, launchExpiresAt: number, activated: boolean,
 *   createdAt: number, lastSeen: number, sockets: Set<import('node:net').Socket>, tunnels: number,
 *   static: StaticSource | null,
 * }} ProxyInstance `static`: a custom package instance served from its approved snapshot (in
 *   memory) instead of an app's loopback port.
 */

/**
 * @param {{
 *   loadApp: (workspaceDir: string, appId: string) => Record<string, any> | null,
 *   getLimits: () => { maxActivePerChat: number, maxHtmlBytes: number },
 *   audit?: (entry: Record<string, any>) => void,
 *   isWidgetLive?: (chatId: string, widgetId: string) => boolean,
 *   now?: () => number,
 *   upstreamTimeoutMs?: number,
 *   handshakeTimeoutMs?: number,
 *   sweepIntervalMs?: number,
 * }} options `loadApp` re-reads `.cretli/apps.json` on every request, so a changed definition
 *   applies at once.
 */
export function createAppProxy(options) {
  const now = options.now || (() => Date.now());
  /** @type {Map<string, ProxyInstance>} */
  const instances = new Map();
  // Denials for unknown ids are audited under one shared budget, so probing cannot flood the log.
  const unknownAudit = createRateLimiter({ limit: 60, now });

  /**
   * @param {{ chatId: string, widgetId: string } | null} instance
   * @param {string} method
   * @param {string} code
   */
  function auditDenial(instance, method, code) {
    if (!options.audit) return;
    if (!instance && !unknownAudit.hit('unknown').ok) return;
    try {
      options.audit({
        chatId: instance?.chatId || '', widgetId: instance?.widgetId || '', type: 'app',
        dir: 'view->host', method, kind: 'request', outcome: 'refused', code,
      });
    } catch {
      // Auditing never breaks the proxy.
    }
  }

  /** @param {ProxyInstance} instance */
  function destroy(instance) {
    instances.delete(instance.id);
    // Both sides of every tunnel (browser and app) are in the set.
    for (const socket of instance.sockets) socket.destroy();
    instance.sockets.clear();
    instance.tunnels = 0;
  }

  let lastLiveCheck = -Infinity;
  /** @type {ReturnType<typeof setInterval> | null} */
  let sweeper = null;

  /** Expires instances on a timer, so a tunnel does not outlive its widget without new requests. */
  function ensureSweeper() {
    if (sweeper) return;
    sweeper = setInterval(() => {
      prune();
      if (!instances.size && sweeper) { clearInterval(sweeper); sweeper = null; }
    }, options.sweepIntervalMs || APP_PROXY_SWEEP_MS);
    sweeper.unref?.();
  }

  function prune() {
    const at = now();
    // The widget store is a file: its liveness is re-read at most every few seconds, not per asset.
    const checkLive = typeof options.isWidgetLive === 'function' && at - lastLiveCheck >= LIVE_CHECK_INTERVAL_MS;
    if (checkLive) lastLiveCheck = at;
    for (const instance of instances.values()) {
      const expiredLaunch = !instance.activated && at > instance.launchExpiresAt;
      let live = true;
      if (checkLive && typeof options.isWidgetLive === 'function') {
        try { live = options.isWidgetLive(instance.chatId, instance.widgetId); } catch { live = true; }
      }
      if (expiredLaunch || !live || at - instance.lastSeen > APP_PROXY_IDLE_MS) destroy(instance);
    }
  }

  /** @param {string} chatId @param {string} [exceptWidgetId] */
  function countForChat(chatId, exceptWidgetId = '') {
    let count = 0;
    for (const instance of instances.values()) if (instance.chatId === chatId && instance.widgetId !== exceptWidgetId) count += 1;
    return count;
  }

  /**
   * Looks the instance up and checks it may serve this request. A launch parameter is valid only
   * on the first (activating) request: once the instance is active, any request that still
   * carries one (a replayed, foreign or wrong token) answers 401.
   * @param {{ instanceId: string, launch: string, launchPresent: boolean, allowLaunch: boolean, touch?: boolean }} input
   * @returns {{ ok: true, instance: ProxyInstance, port: number, activatedNow: boolean } | { ok: false, status: number, code: string, instance: ProxyInstance | null }}
   */
  function authorize({ instanceId, launch, launchPresent, allowLaunch, touch = true }) {
    prune();
    const instance = ID_RE.test(instanceId) ? instances.get(instanceId) || null : null;
    const invalid = { ok: /** @type {const} */ (false), status: 401, code: 'widget_proxy_token_invalid', instance };
    if (!instance) return invalid;
    let activatedNow = false;
    if (instance.activated) {
      if (launchPresent) return invalid;
    } else {
      const given = allowLaunch && typeof launch === 'string' && ID_RE.test(launch) ? digest(launch) : null;
      const valid = Boolean(given && instance.launchDigest && given.length === instance.launchDigest.length
        && timingSafeEqual(given, instance.launchDigest) && now() <= instance.launchExpiresAt);
      if (!valid) return invalid;
      // One-time: the launch token is gone once it was presented.
      instance.activated = true;
      instance.launchDigest = null;
      activatedNow = true;
    }
    if (instance.static) {
      // A package instance lives only while the consent of its exact version does.
      let allowed = false;
      try { allowed = instance.static.isAllowed() === true; } catch { allowed = false; }
      if (!allowed) return { ok: false, status: 403, code: 'widget_consent_invalid', instance };
      if (touch) instance.lastSeen = now();
      return { ok: true, instance, port: 0, activatedNow };
    }
    let app = null;
    try { app = options.loadApp(instance.workspaceDir, instance.appId); } catch { app = null; }
    const target = resolveWidgetTarget(app, instance.port);
    if (target.ok === false) return { ok: false, status: target.status === 404 ? 403 : target.status, code: target.code === 'app_not_found' ? 'widget_proxy_port_forbidden' : target.code, instance };
    if (touch) instance.lastSeen = now();
    return { ok: true, instance, port: target.port, activatedNow };
  }

  /**
   * @param {import('express').Request} req
   */
  function hostOriginOf(req) {
    const host = String(req.get?.('host') || req.headers?.host || '').trim();
    return `${req.protocol === 'https' ? 'https' : 'http'}://${host}`;
  }

  /**
   * @param {import('http').IncomingHttpHeaders} headers
   * @param {{ port: number, websocket?: boolean }} input
   */
  function forwardRequestHeaders(headers, { port, websocket = false }) {
    const listed = connectionTokens(headers.connection);
    /** @type {Record<string, string | string[]>} */
    const out = {};
    for (const [rawName, value] of Object.entries(headers)) {
      const name = rawName.toLowerCase();
      if (value === undefined) continue;
      if (websocket && name.startsWith('sec-websocket-')) { out[name] = value; continue; }
      if (DROP_REQUEST_HEADERS.has(name) || listed.has(name) || isCretliHeader(name)) continue;
      out[name] = value;
    }
    out.host = `${UPSTREAM_HOST}:${port}`;
    if (websocket) {
      out.connection = 'Upgrade';
      out.upgrade = 'websocket';
    }
    return out;
  }

  /**
   * @param {import('http').IncomingHttpHeaders} headers
   */
  function forwardResponseHeaders(headers) {
    const listed = connectionTokens(headers.connection);
    /** @type {Record<string, string | string[]>} */
    const out = {};
    for (const [rawName, value] of Object.entries(headers)) {
      const name = rawName.toLowerCase();
      if (value === undefined || DROP_RESPONSE_HEADERS.has(name) || listed.has(name) || name.startsWith('access-control-')) continue;
      out[name] = value;
    }
    return out;
  }

  /**
   * @param {import('express').Response} res
   * @param {string} hostOrigin
   * @param {string} instanceId
   * @param {unknown} [csp] declared domains of a custom package
   */
  function applySecurityHeaders(res, hostOrigin, instanceId, csp = null) {
    res.removeHeader('X-Frame-Options');
    res.removeHeader('Set-Cookie');
    res.setHeader('Content-Security-Policy', buildAppProxyCsp({ hostOrigin, instanceId, csp }));
    res.setHeader('Permissions-Policy', buildSandboxPermissionsPolicy([]));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    // No CORP: the frame is an opaque origin, so every subresource load is cross-origin to it.
    res.removeHeader('Cross-Origin-Resource-Policy');
    applyCorsHeaders(res);
  }

  /**
   * The proxy's own CORS policy for an authorised instance path (never the app's): any origin may
   * read the response because the capability is the path, but no credentials are ever allowed and
   * the request `Origin` is never reflected.
   * @param {import('express').Response} res
   */
  function applyCorsHeaders(res) {
    for (const name of CORS_RESPONSE_HEADERS) res.removeHeader(name);
    res.setHeader('Access-Control-Allow-Origin', '*');
  }

  /**
   * Answers a CORS preflight itself (it is never forwarded to the app).
   * @param {import('express').Response} res
   */
  function sendPreflight(res) {
    res.removeHeader('Set-Cookie');
    for (const name of CORS_RESPONSE_HEADERS) res.removeHeader(name);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', CORS_METHODS);
    res.setHeader('Access-Control-Allow-Headers', CORS_HEADERS);
    res.setHeader('Access-Control-Max-Age', CORS_MAX_AGE_SECONDS);
    res.status(204).end();
  }

  /**
   * @param {import('express').Response} res
   * @param {number} status
   * @param {string} code
   */
  function deny(res, status, code) {
    res.removeHeader('Set-Cookie');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
    res.status(status).type('text/plain').send(`Widget proxy: ${code}`);
  }

  /**
   * Answers one request of a static (custom package) instance from its snapshot files.
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   * @param {ProxyInstance} instance
   * @param {string} upstreamPath
   * @param {string} method
   */
  function serveStatic(req, res, instance, upstreamPath, method) {
    const source = /** @type {StaticSource} */ (instance.static);
    if (method !== 'GET' && method !== 'HEAD') {
      auditDenial(instance, 'proxy/static', 'widget_proxy_method_not_allowed');
      applyCorsHeaders(res);
      res.setHeader('Allow', 'GET, HEAD');
      return deny(res, 405, 'widget_proxy_method_not_allowed');
    }
    const key = staticFileKey(upstreamPath);
    const body = key ? source.files.get(key) : undefined;
    if (!body) {
      applyCorsHeaders(res);
      return deny(res, 404, 'not_found');
    }
    applySecurityHeaders(res, hostOriginOf(req), instance.id, source.csp);
    res.setHeader('Content-Type', staticContentType(key));
    res.setHeader('Content-Length', String(body.length));
    res.status(200);
    if (method === 'HEAD') return res.end();
    return res.end(body);
  }

  return Object.freeze({
    /**
     * Opens (or replaces) the proxy instance of one widget. The caller already verified the
     * widget session and that the app runs.
     *
     * @param {{ chatId: string, widgetId: string, workspaceDir: string, appId: string, app: Record<string, any> | null, port?: number }} input
     * @returns {{ ok: true, url: string, title: string, height: number | null, port: number } | { ok: false, status: number, code: string, limit?: number }}
     */
    open({ chatId, widgetId, workspaceDir, appId, app, port }) {
      prune();
      const target = resolveWidgetTarget(app, port);
      if (target.ok === false) {
        if (target.code === 'widget_proxy_port_forbidden') auditDenial({ chatId, widgetId }, 'proxy/open', target.code);
        return target;
      }
      for (const instance of instances.values()) {
        if (instance.chatId === chatId && instance.widgetId === widgetId) destroy(instance);
      }
      const limit = Math.max(1, Math.floor(Number(options.getLimits().maxActivePerChat) || 1));
      if (countForChat(chatId) >= limit || instances.size >= APP_PROXY_MAX_INSTANCES) {
        auditDenial({ chatId, widgetId }, 'proxy/open', 'too_many_active_widgets');
        return { ok: false, status: 429, code: 'too_many_active_widgets', limit };
      }
      const id = randomBytes(32).toString('base64url');
      const launch = randomBytes(32).toString('base64url');
      instances.set(id, {
        id, chatId, widgetId, workspaceDir, appId, port: target.port,
        launchDigest: digest(launch), launchExpiresAt: now() + APP_PROXY_LAUNCH_TTL_MS, activated: false,
        createdAt: now(), lastSeen: now(), sockets: new Set(), tunnels: 0, static: null,
      });
      ensureSweeper();
      const [pathPart, queryPart] = target.path.split(/\?(.*)/s);
      const query = [queryPart, `${APP_PROXY_LAUNCH_PARAM}=${launch}`].filter(Boolean).join('&');
      return { ok: true, url: `${WIDGET_PROXY_PREFIX}${id}${pathPart}?${query}`, title: target.title, height: target.height, port: target.port };
    },

    /**
     * Opens (or replaces) the static instance of a custom package widget: files come from the
     * approved snapshot held in memory, the request path selects a file by exact name (no
     * filesystem access, no listing), and `isAllowed` is checked on every request.
     *
     * @param {{ chatId: string, widgetId: string, files: Map<string, Buffer>, entry: string, csp?: unknown, isAllowed: () => boolean }} input
     * @returns {{ ok: true, url: string } | { ok: false, status: number, code: string, limit?: number }}
     */
    openStatic({ chatId, widgetId, files, entry, csp = null, isAllowed }) {
      prune();
      if (!(files instanceof Map) || !files.has(entry) || typeof isAllowed !== 'function') return { ok: false, status: 409, code: 'widget_snapshot_unavailable' };
      for (const instance of instances.values()) {
        if (instance.chatId === chatId && instance.widgetId === widgetId) destroy(instance);
      }
      const limit = Math.max(1, Math.floor(Number(options.getLimits().maxActivePerChat) || 1));
      if (countForChat(chatId) >= limit || instances.size >= APP_PROXY_MAX_INSTANCES) {
        auditDenial({ chatId, widgetId }, 'proxy/open', 'too_many_active_widgets');
        return { ok: false, status: 429, code: 'too_many_active_widgets', limit };
      }
      const id = randomBytes(32).toString('base64url');
      const launch = randomBytes(32).toString('base64url');
      instances.set(id, {
        id, chatId, widgetId, workspaceDir: '', appId: '', port: 0,
        launchDigest: digest(launch), launchExpiresAt: now() + APP_PROXY_LAUNCH_TTL_MS, activated: false,
        createdAt: now(), lastSeen: now(), sockets: new Set(), tunnels: 0,
        static: { files, csp, isAllowed },
      });
      ensureSweeper();
      const entryPath = entry.split('/').map((segment) => encodeURIComponent(segment)).join('/');
      return { ok: true, url: `${WIDGET_PROXY_PREFIX}${id}/${entryPath}?${APP_PROXY_LAUNCH_PARAM}=${launch}` };
    },

    /** Audits a refusal decided before an instance exists (metadata only). */
    auditRefusal(/** @type {{ chatId: string, widgetId: string }} */ owner, /** @type {string} */ method, /** @type {string} */ code) {
      auditDenial(owner, method, code);
    },

    /** Closes the instance of one widget (the host released its frame). */
    close(/** @type {string} */ chatId, /** @type {string} */ widgetId) {
      let closed = 0;
      for (const instance of instances.values()) {
        if (instance.chatId === chatId && instance.widgetId === widgetId) { destroy(instance); closed += 1; }
      }
      return closed;
    },

    /** @param {string} chatId */
    countActive(chatId) {
      prune();
      return countForChat(chatId);
    },

    /**
     * Express handler of `/widget-proxy/...` (HTTP).
     * @param {import('express').Request} req
     * @param {import('express').Response} res
     */
    handleRequest(req, res) {
      const parsed = parseWidgetProxyUrl(req.originalUrl || req.url);
      if (!parsed) return deny(res, 404, 'not_found');
      const { query, launch, present } = stripLaunchParam(parsed.query);
      const method = String(req.method || 'GET').toUpperCase();
      const preflight = method === 'OPTIONS' && Boolean(req.headers['access-control-request-method']);
      // Only a navigation may carry the launch token: it is answered by a redirect that drops it.
      const auth = authorize({ instanceId: parsed.instanceId, launch, launchPresent: present, allowLaunch: method === 'GET' || method === 'HEAD' });
      if (auth.ok === false) {
        auditDenial(auth.instance, 'proxy/http', auth.code);
        return deny(res, auth.status, auth.code);
      }
      const { instance, port } = auth;
      const upstreamPath = normalizeProxyPath(parsed.rest);
      if (!upstreamPath) {
        auditDenial(instance, 'proxy/http', 'widget_proxy_path_invalid');
        return deny(res, 400, 'widget_proxy_path_invalid');
      }
      if (auth.activatedNow) {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Location', `${WIDGET_PROXY_PREFIX}${instance.id}${upstreamPath}${query ? `?${query}` : ''}`);
        res.status(302).end();
        return undefined;
      }
      if (preflight) {
        sendPreflight(res);
        return undefined;
      }
      if (instance.static) return serveStatic(req, res, instance, upstreamPath, method);
      const declared = Number(req.headers['content-length']);
      if (Number.isFinite(declared) && declared > APP_PROXY_MAX_REQUEST_BYTES) {
        auditDenial(instance, 'proxy/http', 'widget_proxy_request_too_large');
        return deny(res, 413, 'widget_proxy_request_too_large');
      }
      const hostOrigin = hostOriginOf(req);
      const maxBytes = Math.max(1024, Math.floor(Number(options.getLimits().maxHtmlBytes) || 0));
      const path = `${upstreamPath}${query ? `?${query}` : ''}`;
      const upstream = http.request({
        host: UPSTREAM_HOST,
        port,
        method: req.method,
        path,
        headers: forwardRequestHeaders(req.headers, { port }),
        timeout: options.upstreamTimeoutMs || UPSTREAM_TIMEOUT_MS,
      });
      let finished = false;
      const fail = (/** @type {number} */ status, /** @type {string} */ code, audit = true) => {
        if (finished) return;
        finished = true;
        upstream.destroy();
        if (audit) auditDenial(instance, 'proxy/http', code);
        if (!res.headersSent) {
          applyCorsHeaders(res); // the frame can read why a fetch failed
          deny(res, status, code);
        } else res.destroy();
      };
      upstream.on('timeout', () => fail(504, 'widget_proxy_upstream_timeout', false));
      upstream.on('error', () => fail(502, 'widget_proxy_upstream_unavailable', false));
      upstream.on('response', (upstreamRes) => {
        if (finished) return;
        const status = Number(upstreamRes.statusCode) || 502;
        const length = Number(upstreamRes.headers['content-length']);
        if (Number.isFinite(length) && length > maxBytes) { upstreamRes.resume(); return fail(413, 'widget_proxy_response_too_large'); }
        /** @type {string} */
        let location = '';
        if (upstreamRes.headers.location !== undefined) {
          location = rewriteProxyLocation(upstreamRes.headers.location, { instanceId: instance.id, port, upstreamPath });
          if (!location) { upstreamRes.resume(); return fail(502, 'widget_proxy_redirect_blocked'); }
        }
        const headers = forwardResponseHeaders(upstreamRes.headers);
        for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
        if (location) res.setHeader('Location', location);
        applySecurityHeaders(res, hostOrigin, instance.id);
        res.status(status);
        let total = 0;
        upstreamRes.on('data', (chunk) => {
          if (finished) return;
          total += chunk.length;
          if (total > maxBytes) {
            auditDenial(instance, 'proxy/http', 'widget_proxy_response_too_large');
            finished = true;
            upstreamRes.destroy();
            res.destroy();
            return;
          }
          if (!res.write(chunk)) upstreamRes.pause();
        });
        res.on('drain', () => upstreamRes.resume());
        upstreamRes.on('end', () => { if (!finished) { finished = true; res.end(); } });
        upstreamRes.on('error', () => { if (!finished) { finished = true; res.destroy(); } });
      });
      res.on('close', () => { if (!finished) { finished = true; upstream.destroy(); } });
      let sent = 0;
      req.on('data', (chunk) => {
        sent += chunk.length;
        if (sent > APP_PROXY_MAX_REQUEST_BYTES) { fail(413, 'widget_proxy_request_too_large'); return; }
        if (!upstream.write(chunk)) req.pause();
      });
      upstream.on('drain', () => req.resume());
      req.on('end', () => { if (!finished) upstream.end(); });
      req.on('error', () => fail(400, 'widget_proxy_request_aborted', false));
      return undefined;
    },

    /**
     * WebSocket upgrade of `/widget-proxy/...`: the same checks as HTTP (an instance must already
     * be activated by its document load), then a raw tunnel to the app's loopback port. The app's
     * handshake response is filtered like an HTTP response (no `Set-Cookie` and friends).
     *
     * @param {import('http').IncomingMessage} req
     * @param {import('node:stream').Duplex} socket
     * @param {Buffer} head
     */
    handleUpgrade(req, socket, head) {
      const refuse = (/** @type {number} */ status, /** @type {string} */ code) => {
        try { socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status] || 'Error'}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${code.length}\r\n\r\n${code}`); } catch { /* gone */ }
        socket.destroy();
      };
      const parsed = parseWidgetProxyUrl(req.url);
      if (!parsed) return refuse(404, 'not_found');
      if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket') return refuse(400, 'widget_proxy_upgrade_invalid');
      const { query, present } = stripLaunchParam(parsed.query);
      // A pending or stalled tunnel is not activity: lastSeen moves only after the handshake.
      const auth = authorize({ instanceId: parsed.instanceId, launch: '', launchPresent: present, allowLaunch: false, touch: false });
      if (auth.ok === false) {
        auditDenial(auth.instance, 'proxy/websocket', auth.code);
        return refuse(auth.status, auth.code);
      }
      const { instance, port } = auth;
      if (instance.static) {
        auditDenial(instance, 'proxy/websocket', 'widget_proxy_static_no_websocket');
        return refuse(404, 'not_found');
      }
      const upstreamPath = normalizeProxyPath(parsed.rest);
      if (!upstreamPath) {
        auditDenial(instance, 'proxy/websocket', 'widget_proxy_path_invalid');
        return refuse(400, 'widget_proxy_path_invalid');
      }
      if (instance.tunnels >= APP_PROXY_MAX_TUNNELS) {
        auditDenial(instance, 'proxy/websocket', 'widget_proxy_too_many_tunnels');
        return refuse(429, 'widget_proxy_too_many_tunnels');
      }
      let handshakeDone = false;
      let closed = false;
      const upstream = net.connect({ host: UPSTREAM_HOST, port });
      const client = /** @type {import('node:net').Socket} */ (socket);
      instance.tunnels += 1;
      instance.sockets.add(client);
      instance.sockets.add(upstream);
      const handshakeTimer = setTimeout(() => {
        if (handshakeDone) return;
        auditDenial(instance, 'proxy/websocket', 'widget_proxy_handshake_timeout');
        refuse(504, 'widget_proxy_handshake_timeout');
      }, options.handshakeTimeoutMs || APP_PROXY_HANDSHAKE_TIMEOUT_MS);
      handshakeTimer.unref?.();
      const cleanup = () => {
        clearTimeout(handshakeTimer);
        if (!closed) {
          closed = true;
          instance.tunnels = Math.max(0, instance.tunnels - 1);
        }
        instance.sockets.delete(client);
        instance.sockets.delete(upstream);
        upstream.destroy();
        client.destroy();
      };
      client.on('error', cleanup);
      client.on('close', cleanup);
      upstream.on('error', () => {
        if (!handshakeDone) return refuse(502, 'widget_proxy_upstream_unavailable');
        cleanup();
      });
      upstream.on('close', cleanup);
      upstream.on('connect', () => {
        const headers = forwardRequestHeaders(req.headers, { port, websocket: true });
        const lines = [`GET ${upstreamPath}${query ? `?${query}` : ''} HTTP/1.1`];
        for (const [name, value] of Object.entries(headers)) {
          for (const entry of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${String(entry).replace(/[\r\n]/g, '')}`);
        }
        upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
        if (head?.length) upstream.write(head);
      });
      // Read the upstream handshake response head, filter its headers, then tunnel raw bytes.
      let buffered = Buffer.alloc(0);
      const onHead = (/** @type {Buffer} */ chunk) => {
        buffered = Buffer.concat([buffered, chunk]);
        const end = buffered.indexOf('\r\n\r\n');
        if (end === -1) {
          if (buffered.length > 64 * 1024) cleanup();
          return;
        }
        upstream.off('data', onHead);
        handshakeDone = true;
        clearTimeout(handshakeTimer);
        instance.lastSeen = now();
        const [statusLine, ...headerLines] = buffered.subarray(0, end).toString('latin1').split('\r\n');
        const kept = headerLines.filter((line) => {
          const name = line.slice(0, line.indexOf(':')).trim().toLowerCase();
          if (!name) return false;
          if (['connection', 'upgrade'].includes(name) || name.startsWith('sec-websocket-')) return true;
          return !DROP_RESPONSE_HEADERS.has(name) && !name.startsWith('access-control-');
        });
        client.write(`${[statusLine, ...kept].join('\r\n')}\r\n\r\n`);
        const rest = buffered.subarray(end + 4);
        if (rest.length) client.write(rest);
        // Frames count as activity while the instance exists; the sweep closes it with its widget.
        const touch = () => { if (instances.get(instance.id) === instance) instance.lastSeen = now(); };
        upstream.on('data', touch);
        client.on('data', touch);
        upstream.pipe(client);
        client.pipe(upstream);
      };
      upstream.on('data', onHead);
      return undefined;
    },

    /** Stops the expiry sweep and closes every instance with its tunnel sockets (server shutdown). */
    dispose() {
      if (sweeper) { clearInterval(sweeper); sweeper = null; }
      for (const instance of [...instances.values()]) destroy(instance);
      instances.clear();
    },

    /** Test/diagnostic view of the open instances (no secrets). */
    list() {
      return [...instances.values()].map((i) => ({ id: i.id, chatId: i.chatId, widgetId: i.widgetId, appId: i.appId, port: i.port, activated: i.activated }));
    },
  });
}

/**
 * Trust resolver of `app` widgets (`registerTrustResolver` of the widget security layer): only
 * view `embed` is a sandboxed frame. Rendering a running registry app needs no consent (no
 * declared domains or permissions), so the gate only applies the per-chat limit and issues the
 * session token the proxy routes require.
 *
 * @param {Record<string, any>} item
 */
export function resolveAppEmbedTrust(item) {
  const { appId, view } = readAppWidgetProps(item?.props);
  if (view !== 'embed' || !appId) return /** @type {const} */ ({ ok: false, status: 'unsupported' });
  return /** @type {const} */ ({
    ok: true,
    subject: {
      kind: 'app',
      subject: `app ${appId}`,
      resourceHash: createHash('sha256').update(`app\n${appId}`).digest('hex'),
      htmlBytes: 0,
      label: appId,
      requiresAllowlist: false,
    },
  });
}

/** @type {ReturnType<typeof createAppProxy> | null} */
let shared = null;

/** Process-wide proxy set by the route registration; the HTTP server's upgrade hook reads it. */
export function getAppProxy() {
  return shared;
}

/** @param {ReturnType<typeof createAppProxy> | null} proxy */
export function setAppProxy(proxy) {
  shared = proxy || null;
}

/**
 * Routes WebSocket upgrades of `/widget-proxy/...` to the app proxy and every other upgrade to
 * the listeners that were already installed (the Cretli `ws` server). Call it after the
 * `WebSocketServer` is attached to `server`; calling it again is a no-op.
 *
 * @param {import('node:http').Server} server
 * @param {() => ReturnType<typeof createAppProxy> | null} [getProxy]
 */
export function installWidgetProxyUpgrade(server, getProxy = getAppProxy) {
  const marked = /** @type {any} */ (server);
  if (marked.__cretliWidgetProxyUpgrade) return;
  marked.__cretliWidgetProxyUpgrade = true;
  const existing = server.listeners('upgrade');
  server.removeAllListeners('upgrade');
  server.on('upgrade', (req, socket, head) => {
    if (isWidgetProxyPath(req.url)) {
      const proxy = getProxy();
      if (proxy) proxy.handleUpgrade(req, socket, head);
      else socket.destroy();
      return;
    }
    for (const listener of existing) /** @type {Function} */ (listener).call(server, req, socket, head);
  });
}

/**
 * @param {import('express').Response} res
 * @param {number} status
 * @param {string} code
 * @param {Record<string, unknown>} [extra]
 */
function sendError(res, status, code, extra = {}) {
  return res.status(status).json({ ok: false, error: 'App widget request failed', code, ...extra });
}

/**
 * Proxy routes: `/widget-proxy/*` (token in the path, no Cretli login) and the host page routes
 * that open and close an instance (logged-in UI; widget and MCP tokens are refused).
 *
 * - `POST   /api/chat-widgets/:id/app-proxy` `{ chatId, port? }` + `X-Cretli-Widget-Token` of the
 *   widget's sandbox session: answers `{ ok, url, title, height }`, or 409 `app_not_running` with
 *   `canStart` (the frame is never started by this route).
 * - `DELETE /api/chat-widgets/:id/app-proxy?chatId=` + token: closes the instance.
 *
 * @param {any} app Express application.
 * @param {{
 *   proxy: ReturnType<typeof createAppProxy>,
 *   store: { get: (id: string, chatId?: string) => any },
 *   verifySession: (req: any, owner: { chatId: string, widgetId: string }) => any,
 *   resolveWorkspaceDir: (req: any) => Promise<string>,
 *   loadApp: (workspaceDir: string, appId: string) => Record<string, any> | null,
 *   getAppStatus: (workspaceDir: string, appId: string) => Promise<Record<string, any> | null>,
 * }} deps
 */
export function registerAppProxyRoutes(app, deps) {
  app.use((/** @type {any} */ req, /** @type {any} */ res, /** @type {any} */ next) => {
    if (!isWidgetProxyPath(req.originalUrl || req.url)) return next();
    return deps.proxy.handleRequest(req, res);
  });

  /** @param {any} req @param {any} res */
  const readEmbedWidget = (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.widgetAccess || req.mcpIntegration) { sendError(res, 403, 'forbidden'); return null; }
    const id = String(req.params?.id || '').trim();
    const chatId = String(req.body?.chatId || req.query?.chatId || '').trim();
    if (!id || id.length > 128 || !CHAT_ID_RE.test(chatId)) { sendError(res, 400, 'invalid_widget_reference'); return null; }
    let item;
    try { item = deps.store.get(id, chatId); } catch { sendError(res, 500, 'widget_store_unavailable'); return null; }
    if (!item) { sendError(res, 404, 'widget_not_found'); return null; }
    if (item.type !== 'app' || readAppWidgetProps(item.props).view !== 'embed') { sendError(res, 409, 'widget_not_app_embed'); return null; }
    return { item, chatId, owner: { chatId, widgetId: item.id } };
  };

  app.post('/api/chat-widgets/:id/app-proxy', async (/** @type {any} */ req, /** @type {any} */ res) => {
    const ref = readEmbedWidget(req, res);
    if (!ref) return undefined;
    const { item, chatId, owner } = ref;
    if (item.state !== 'live') return sendError(res, 409, 'widget_not_live');
    if (!deps.verifySession(req, owner)) return sendError(res, 403, 'widget_token_invalid');
    const rawPort = req.body?.port;
    if (rawPort !== undefined && !Number.isInteger(rawPort)) return sendError(res, 400, 'invalid_port');
    let workspaceDir = '';
    try { workspaceDir = await deps.resolveWorkspaceDir(req); } catch (err) {
      const e = /** @type {any} */ (err);
      return sendError(res, Number(e?.status) || 400, String(e?.code || 'workspace-scope-required'));
    }
    const { appId } = readAppWidgetProps(item.props);
    let definition = null;
    try { definition = deps.loadApp(workspaceDir, appId); } catch { definition = null; }
    const target = resolveWidgetTarget(definition, rawPort);
    if (target.ok === false) {
      if (target.code === 'widget_proxy_port_forbidden') deps.proxy.auditRefusal(owner, 'proxy/open', target.code);
      return sendError(res, target.status, target.code);
    }
    let status = null;
    try { status = await deps.getAppStatus(workspaceDir, appId); } catch { status = null; }
    const running = status?.status === 'running';
    if (!running) {
      // Showing the widget never starts the app: the human clicks Start (the Apps API).
      return sendError(res, 409, 'app_not_running', { status: String(status?.status || 'stopped'), canStart: !status?.external });
    }
    const opened = deps.proxy.open({ chatId, widgetId: item.id, workspaceDir, appId, app: definition, port: rawPort });
    if (opened.ok === false) {
      const { status: httpStatus, ...rest } = opened;
      return res.status(httpStatus).json({ ...rest, error: 'App widget request failed' });
    }
    return res.json(opened);
  });

  app.delete('/api/chat-widgets/:id/app-proxy', (/** @type {any} */ req, /** @type {any} */ res) => {
    const ref = readEmbedWidget(req, res);
    if (!ref) return undefined;
    if (!deps.verifySession(req, ref.owner)) return sendError(res, 403, 'widget_token_invalid');
    return res.json({ ok: true, closed: deps.proxy.close(ref.chatId, ref.item.id) });
  });
}

export { WIDGET_TOKEN_HEADER };

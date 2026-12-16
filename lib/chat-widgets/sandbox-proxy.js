/**
 * Sandbox host routes for MCP Apps Views and other iframe widgets (docs/mcp-apps.md, "Front").
 *
 * - `GET /sandbox-proxy` serves the trusted proxy shell. The front loads it in an iframe with
 *   `sandbox="allow-scripts allow-forms"` and WITHOUT `allow-same-origin`, so the proxy (and the
 *   View it creates in a nested `srcdoc` iframe with the same flags) runs in an opaque origin: it
 *   cannot read Cretli cookies, `localStorage` or DOM. The per-resource CSP is an HTTP header of
 *   this response, which the `srcdoc` View inherits.
 * - `GET /api/chats/:chatId/mcp-apps/:file` serves the sidecar HTML of a View to the
 *   authenticated host as inert text; the host passes it to the proxy in one `postMessage`.
 * - `POST /api/chat-widgets/:id/tools-call` runs a View's `tools/call` on the View's own MCP
 *   server, only for a live `mcp-app` instance and only for tools whose `visibility` includes `app`.
 *   For custom packages (`custom:<id>`) and app embeds (`app`) it runs a builtin Cretli tool after
 *   the shared tool gate (lib/chat-widgets/custom/tool-gate.js) allowed it; the same token check,
 *   rate limit and audit apply.
 */

import fs from 'node:fs';
import path from 'node:path';
import { CHAT_ID_RE, chatMediaDir } from '../chat-media.js';
import { MCP_APP_SIDECAR_DIR, MCP_APP_SIDECAR_FILE_RE } from '../mcp/mcp-app-resources.js';
import { auditArguments, auditArgumentKeys } from './security/audit.js';

/** Sandbox flags of the proxy and of the View frame: never `allow-same-origin`. */
export const SANDBOX_FRAME_FLAGS = 'allow-scripts allow-forms';

/** Declared CSP domain lists the proxy accepts (MCP Apps `UIResourceMeta.csp`). */
const CSP_DOMAIN_KEYS = Object.freeze(['connectDomains', 'resourceDomains', 'frameDomains', 'baseUriDomains']);
const MAX_DOMAINS_PER_KEY = 32;
/** One origin-like source: scheme, optional `*.` wildcard label, host, optional port. No paths. */
const CSP_DOMAIN_RE = /^(?:https?|wss?):\/\/(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::\d{1,5})?$/i;
const HOST_ORIGIN_RE = /^(https?):\/\/([^/?#\s]+)$/i;
const MAX_TOOL_NAME = 256;
const MAX_TOOL_ARGS_BYTES = 256 * 1024;
/** Serialized result of one builtin tool call returned to a widget; larger results are refused. */
export const MAX_WIDGET_TOOL_RESULT_BYTES = 512 * 1024;
/** Codes the builtin widget tool runner throws for refusals (before the handler ran) and their HTTP status. */
export const WIDGET_RUN_REFUSAL_CODES = Object.freeze({
  tool_not_found: 404,
  tool_arguments_invalid: 400,
  tool_scope_violation: 403,
  plan_mode_denied: 403,
  workspace_unavailable: 409,
});

/** Permissions a View may declare (MCP Apps `UIResourceMeta.permissions`) and their policy names. */
export const SANDBOX_PERMISSIONS = Object.freeze({
  camera: 'camera',
  microphone: 'microphone',
  geolocation: 'geolocation',
  clipboardWrite: 'clipboard-write',
});

const PRIVATE_IPV4_RE = /^(?:127\.|0\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.)\d{1,3}\.\d{1,3}(?:\.\d{1,3})?$/;

/**
 * Hostname of a Cretli origin (`http://host:port` → `host`), lower case; '' when unparseable.
 * @param {unknown} hostOrigin
 */
function ownHostname(hostOrigin) {
  const match = HOST_ORIGIN_RE.exec(typeof hostOrigin === 'string' ? hostOrigin.trim() : '');
  if (!match) return '';
  return match[2].toLowerCase().replace(/:\d+$/, '');
}

/**
 * Whether a declared source would let the View reach Cretli itself or the local machine/LAN:
 * the Cretli hostname on any port (also through a wildcard that covers it), `localhost` and
 * `*.localhost`, loopback and private IPv4 literals. Such sources are never put in the CSP.
 *
 * @param {string} source normalized `scheme://[*.]host[:port]`
 * @param {string} ownHost
 */
export function isForbiddenCspSource(source, ownHost) {
  const authority = source.replace(/^[a-z]+:\/\//, '');
  const wildcard = authority.startsWith('*.');
  const host = authority.replace(/^\*\./, '').replace(/:\d+$/, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (PRIVATE_IPV4_RE.test(host)) return true;
  if (ownHost && (host === ownHost || (wildcard && ownHost.endsWith(`.${host}`)))) return true;
  return false;
}

/**
 * Validated declared domains; anything that is not a plain origin is dropped, and so is every
 * source that points at Cretli's own host, `localhost` or a loopback/private address
 * (docs/mcp-apps.md, "Threat model").
 *
 * @param {unknown} csp
 * @param {{ hostOrigin?: string }} [options] origin of the Cretli page (its host is stripped)
 * @returns {{ connectDomains: string[], resourceDomains: string[], frameDomains: string[], baseUriDomains: string[] }}
 */
export function normalizeDeclaredCsp(csp, options = {}) {
  /** @type {Record<string, string[]>} */
  const out = { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] };
  const ownHost = ownHostname(options.hostOrigin);
  const record = csp && typeof csp === 'object' && !Array.isArray(csp) ? /** @type {Record<string, unknown>} */ (csp) : {};
  for (const key of CSP_DOMAIN_KEYS) {
    const list = Array.isArray(record[key]) ? record[key] : [];
    const seen = new Set();
    for (const entry of /** @type {unknown[]} */ (list)) {
      if (typeof entry !== 'string') continue;
      const value = entry.trim().toLowerCase();
      if (!CSP_DOMAIN_RE.test(value) || seen.has(value) || isForbiddenCspSource(value, ownHost)) continue;
      seen.add(value);
      if (seen.size > MAX_DOMAINS_PER_KEY) break;
      out[key].push(value);
    }
  }
  return /** @type {any} */ (out);
}

/** @param {ReturnType<typeof normalizeDeclaredCsp>} csp */
export function hasDeclaredDomains(csp) {
  return CSP_DOMAIN_KEYS.some((key) => /** @type {any} */ (csp)[key].length > 0);
}

/**
 * Declared permissions as a sorted list of known names. Accepts the MCP Apps object form
 * (`{ camera: {}, clipboardWrite: {} }`) and a plain list of names.
 *
 * @param {unknown} permissions
 * @returns {string[]}
 */
export function normalizeDeclaredPermissions(permissions) {
  const names = Array.isArray(permissions)
    ? permissions.filter((entry) => typeof entry === 'string')
    : permissions && typeof permissions === 'object'
      ? Object.entries(/** @type {Record<string, unknown>} */ (permissions)).filter(([, value]) => value !== false && value !== null && value !== undefined).map(([name]) => name)
      : [];
  return [...new Set(names.filter((name) => Object.hasOwn(SANDBOX_PERMISSIONS, name)))].sort();
}

/**
 * iframe `allow` attribute for granted permissions ('' when none).
 * @param {unknown} permissions
 */
export function permissionsAllowAttribute(permissions) {
  return normalizeDeclaredPermissions(permissions).map((name) => SANDBOX_PERMISSIONS[/** @type {keyof typeof SANDBOX_PERMISSIONS} */ (name)]).join('; ');
}

/**
 * `Permissions-Policy` header of the proxy: granted permissions are delegable to the View frame,
 * every other one is disabled.
 * @param {unknown} permissions
 */
export function buildSandboxPermissionsPolicy(permissions) {
  const granted = new Set(normalizeDeclaredPermissions(permissions));
  return Object.entries(SANDBOX_PERMISSIONS).map(([name, feature]) => `${feature}=${granted.has(name) ? '*' : '()'}`).join(', ');
}

/**
 * Content-Security-Policy header of the proxy document (inherited by the `srcdoc` View):
 * the MCP Apps restrictive default plus declared domains, `object-src 'none'` and
 * `frame-ancestors` pinned to the Cretli host origin.
 *
 * @param {{ hostOrigin: string, csp?: unknown }} input
 */
export function buildSandboxProxyCsp({ hostOrigin, csp }) {
  const declared = normalizeDeclaredCsp(csp, { hostOrigin });
  const resources = declared.resourceDomains.join(' ');
  const join = (/** @type {string[]} */ ...parts) => parts.filter(Boolean).join(' ');
  return [
    "default-src 'none'",
    `script-src ${join("'unsafe-inline'", resources)}`,
    `style-src ${join("'unsafe-inline'", resources)}`,
    `img-src ${join('data:', 'blob:', resources)}`,
    `font-src ${join('data:', resources)}`,
    `media-src ${join('data:', 'blob:', resources)}`,
    `connect-src ${declared.connectDomains.length ? declared.connectDomains.join(' ') : "'none'"}`,
    `frame-src ${join('about:', declared.frameDomains.join(' '))}`,
    "object-src 'none'",
    `base-uri ${declared.baseUriDomains.length ? declared.baseUriDomains.join(' ') : "'none'"}`,
    "form-action 'none'",
    `frame-ancestors ${hostOrigin}`,
  ].join('; ');
}

/**
 * The `host` query parameter must name the origin of the Cretli page that frames the proxy: same
 * host (and port) as this request. Returns the normalized origin or '' when it does not match.
 *
 * @param {unknown} raw
 * @param {unknown} requestHost the request `Host` header
 */
export function parseSandboxHostOrigin(raw, requestHost) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  const match = HOST_ORIGIN_RE.exec(value);
  if (!match) return '';
  const host = String(requestHost || '').trim().toLowerCase();
  if (!host || match[2].toLowerCase() !== host) return '';
  return `${match[1].toLowerCase()}://${host}`;
}

/**
 * Proxy shell. The script only relays JSON-RPC between the host (parent, fixed origin) and the
 * View frame, creates the View once on `ui/notifications/sandbox-resource-ready`, and keeps the
 * `ui/notifications/sandbox-*` methods between host and proxy.
 *
 * The View frame gets an `allow` attribute only for permissions the host passes (declared AND
 * consented; filtered to the known names here again).
 *
 * @param {string} hostOrigin
 * @param {{ permissions?: unknown }} [options]
 */
export function renderSandboxProxyHtml(hostOrigin, options = {}) {
  const host = JSON.stringify(hostOrigin).replace(/</g, '\\u003c');
  const flags = JSON.stringify(SANDBOX_FRAME_FLAGS);
  const allow = JSON.stringify(permissionsAllowAttribute(options.permissions));
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Cretli sandbox</title>
<style>html,body{margin:0;padding:0;height:100%;background:transparent;overflow:hidden}iframe{display:block;border:0;width:100%;height:100%}</style>
</head><body><script>
(function () {
  var HOST = ${host};
  var FLAGS = ${flags};
  var ALLOW = ${allow};
  var inner = null;
  function isSandboxMethod(method) { return typeof method === 'string' && method.indexOf('ui/notifications/sandbox-') === 0; }
  window.addEventListener('message', function (event) {
    var msg = event.data;
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;
    if (event.source === window.parent && event.origin === HOST) {
      if (msg.method === 'ui/notifications/sandbox-resource-ready') {
        if (inner) return;
        var html = msg.params && typeof msg.params.html === 'string' ? msg.params.html : '';
        inner = document.createElement('iframe');
        inner.setAttribute('sandbox', FLAGS);
        if (ALLOW) inner.setAttribute('allow', ALLOW);
        inner.setAttribute('title', 'MCP App');
        inner.srcdoc = html;
        document.body.appendChild(inner);
        return;
      }
      if (isSandboxMethod(msg.method)) return;
      if (inner && inner.contentWindow) inner.contentWindow.postMessage(msg, '*');
      return;
    }
    if (inner && event.source === inner.contentWindow) {
      if (isSandboxMethod(msg.method)) return;
      window.parent.postMessage(msg, HOST);
    }
  });
  window.parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/sandbox-proxy-ready', params: {} }, HOST);
})();
</script></body></html>`;
}

/**
 * MCP Apps default visibility is `["model", "app"]`: a tool without a declared list is callable
 * from its View; a declared list must contain `app`.
 *
 * @param {Record<string, any> | null | undefined} tool catalog row
 */
export function isToolVisibleToApp(tool) {
  const visibility = tool?.ui?.visibility;
  if (!Array.isArray(visibility) || visibility.length === 0) return true;
  return visibility.includes('app');
}

/**
 * Normalizes what a catalog reader returns into the tool-descriptor array this module works on.
 * Main's `getCachedTools(serverId)` returns `{ tools, fetchedAt }`; a plain array is accepted too.
 *
 * @param {unknown} entry
 * @returns {Record<string, any>[]}
 */
export function toolRowsFromCatalog(entry) {
  if (Array.isArray(entry)) return entry;
  const tools = /** @type {any} */ (entry)?.tools;
  return Array.isArray(tools) ? tools : [];
}

/**
 * Wraps a catalog reader (`serverId -> { tools, fetchedAt }`) into the array contract of this module.
 *
 * @param {(serverId: string) => unknown} getCachedTools
 * @returns {(serverId: string) => Record<string, any>[]}
 */
export function createCachedToolRowsReader(getCachedTools) {
  return (serverId) => toolRowsFromCatalog(getCachedTools(serverId));
}

/**
 * Adds `host.tools` (`[{ name, visibility }]` of the View's MCP server) to a live `mcp-app`
 * instance, so the host can refuse a non-`app` tool before any request. The server route stays
 * the authority.
 *
 * @param {{ getCachedTools: (serverId: string) => unknown }} deps
 */
export function createMcpAppHostEnricher({ getCachedTools }) {
  return {
    /** @param {Record<string, any>} item */
    enrich(item) {
      if (item?.type !== 'mcp-app') return item;
      const serverId = typeof item?.props?.server_id === 'string' ? item.props.server_id : '';
      let rows = [];
      try { rows = serverId ? toolRowsFromCatalog(getCachedTools(serverId)) : []; } catch { rows = []; }
      const tools = rows
        .filter((row) => row && typeof row.name === 'string')
        .map((row) => ({ name: row.name, visibility: Array.isArray(row?.ui?.visibility) ? [...row.ui.visibility] : ['model', 'app'] }));
      return { ...item, host: { ...(item.host || {}), tools } };
    },
  };
}

/**
 * MCP runtime context of a chat while its agent session is live (same shape the bridge builds
 * from an integration token), or null.
 *
 * @param {(parts: { chatId: string }) => any} lookup
 * @param {string} chatId
 */
export function mcpContextForChat(lookup, chatId) {
  const live = lookup({ chatId });
  if (!live) return null;
  const mode = typeof live.getMode === 'function' ? live.getMode() : live.mode;
  if (!mode) return null;
  return {
    sessionId: live.sessionId,
    chatId: live.chatId || chatId,
    workspaceId: live.workspaceId,
    workspaceFile: live.workspaceFile,
    workspaceFolder: live.workspaceFolder,
    harness: live.harness,
    mode,
  };
}

/**
 * Widgets whose `tools/call` reaches builtin Cretli tools through the shared tool gate: custom
 * packages and app embeds.
 * @param {Record<string, any> | null | undefined} item
 */
export function isBuiltinToolWidget(item) {
  const type = String(item?.type || '');
  if (/^custom:[a-z0-9][a-z0-9-]{0,62}$/.test(type)) return true;
  return type === 'app' && item?.props?.view === 'embed';
}

/**
 * @param {import('express').Response} res
 * @param {number} status
 * @param {string} code
 */
function sendError(res, status, code) {
  return res.status(status).json({ ok: false, error: 'Sandbox host request failed', code });
}

/**
 * @typedef {{
 *   verify: (req: any, owner: { chatId: string, widgetId: string }) => any,
 *   isServerAllowed: (serverId: string) => boolean,
 *   hitToolCall: (owner: { chatId: string, widgetId: string }) => { ok: boolean, retryAfterMs?: number, limit?: number },
 *   audit: (entry: Record<string, any>) => void,
 * }} SandboxCallSecurity
 */

/**
 * @param {any} app Express application.
 * @param {{
 *   store: { get: (id: string, chatId: string) => any },
 *   getCachedTools: (serverId: string) => unknown,
 *   callContextTool: (context: any, serverId: string, toolName: string, args: unknown, signal?: AbortSignal) => Promise<any>,
 *   lookupMcpExecutionContext: (parts: { chatId: string }) => any,
 *   chatExists?: (chatId: string) => Promise<boolean> | boolean,
 *   getMediaDir?: (chatId: string) => string,
 *   security?: SandboxCallSecurity | null,
 *   widgetTools?: {
 *     gate: { decide: (input: { item: Record<string, any>, session: any, name: string }) => Promise<any> },
 *     run: (input: { chatId: string, name: string, args: Record<string, unknown>, mode: 'plan' | 'agent', signal?: AbortSignal }) => Promise<any>,
 *     maxResultBytes?: number,
 *   } | null,
 * }} deps `security` (lib/chat-widgets/security/) enforces the widget token, the UI allowlist,
 *   the `tools/call` rate limit and the audit log on View calls; production always passes it.
 *   `widgetTools` enables builtin tools for `custom:<id>` and `app` widgets (without it they are
 *   refused as before).
 */
export function registerSandboxProxyRoutes(app, deps) {
  const getMediaDir = deps.getMediaDir || chatMediaDir;

  /**
   * `tools/call` of a custom package or app embed: token, rate limit, then the shared tool gate
   * (consent, permission list, `readOnly`), then the builtin tool. Every outcome is audited;
   * argument values only once the tool's schema is known (else key names only).
   * @param {any} req
   * @param {any} res
   * @param {{ item: Record<string, any>, chatId: string, id: string, name: string, args: Record<string, unknown>, argsBytes: number }} call
   */
  async function handleBuiltinWidgetCall(req, res, { item, chatId, id, name, args, argsBytes }) {
    const security = /** @type {SandboxCallSecurity} */ (deps.security);
    const widgetTools = /** @type {NonNullable<typeof deps.widgetTools>} */ (deps.widgetTools);
    const owner = { chatId, widgetId: id };
    /** @type {Record<string, any> | null} */
    let tool = null;
    /** @param {string} outcome @param {string} [code] */
    const audit = (outcome, code) => security.audit({
      chatId, widgetId: id, type: item.type, dir: 'host->server', method: 'tools/call', kind: 'request', outcome,
      ...(code ? { code } : {}), tool: name, bytes: argsBytes,
      args: tool?.inputSchema ? auditArguments(args, tool.inputSchema) : auditArgumentKeys(args),
    });
    const session = security.verify(req, owner);
    if (!session) { audit('refused', 'widget_token_invalid'); return sendError(res, 403, 'widget_token_invalid'); }
    const budget = security.hitToolCall(owner);
    if (!budget.ok) {
      audit('refused', 'tool_call_rate_limited');
      const retryAfterMs = Math.max(1, Number(budget.retryAfterMs) || 1000);
      res.setHeader('Retry-After', String(Math.ceil(retryAfterMs / 1000)));
      return res.status(429).json({ ok: false, error: 'Sandbox host request failed', code: 'tool_call_rate_limited', retryAfterMs, limit: budget.limit });
    }
    let decision;
    try { decision = await widgetTools.gate.decide({ item, session, name }); } catch { decision = { ok: false, httpStatus: 500, code: 'tool_gate_failed', tool: null }; }
    tool = decision?.tool || null;
    if (!decision?.ok) {
      const code = String(decision?.code || 'tool_call_denied');
      audit('refused', code);
      return res.status(Number(decision?.httpStatus) || 403).json({
        ok: false, error: 'Sandbox host request failed', code,
        ...(decision?.consentId ? { consentId: decision.consentId } : {}),
        ...(decision?.stale ? { stale: true } : {}),
      });
    }
    const controller = new AbortController();
    const onClose = () => { if (!res.headersSent) controller.abort(); };
    req.on('close', onClose);
    try {
      const result = await widgetTools.run({ chatId, name, args, mode: decision.mode, signal: controller.signal });
      const callResult = {
        content: Array.isArray(result?.content) ? result.content : [],
        ...(result?.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
        ...(result?.isError === true ? { isError: true } : {}),
      };
      // Every builtin tool a widget can reach shares one cap: an oversized result is refused, never truncated silently.
      let resultBytes = 0;
      try { resultBytes = Buffer.byteLength(JSON.stringify(callResult), 'utf8'); } catch { resultBytes = Infinity; }
      const resultCap = Number(widgetTools.maxResultBytes) > 0 ? Number(widgetTools.maxResultBytes) : MAX_WIDGET_TOOL_RESULT_BYTES;
      if (resultBytes > resultCap) {
        audit('refused', 'tool_result_too_large');
        return res.status(413).json({ ok: false, error: 'Sandbox host request failed', code: 'tool_result_too_large', maxBytes: resultCap });
      }
      audit(callResult.isError ? 'tool_error' : 'ok');
      return res.json({ ok: true, result: callResult });
    } catch (error) {
      const code = String(/** @type {any} */ (error)?.code || '');
      if (Object.hasOwn(WIDGET_RUN_REFUSAL_CODES, code)) {
        // Refusals before the handler ran (argument validation, scope, chat mode): key names only, never values.
        tool = null;
        audit('refused', code);
        return sendError(res, WIDGET_RUN_REFUSAL_CODES[/** @type {keyof typeof WIDGET_RUN_REFUSAL_CODES} */ (code)], code);
      }
      audit('failed', 'tool_call_failed');
      return sendError(res, 502, 'tool_call_failed');
    } finally {
      req.off('close', onClose);
    }
  }

  app.get('/sandbox-proxy', (req, res) => {
    const hostOrigin = parseSandboxHostOrigin(req.query?.host, req.get('host'));
    if (!hostOrigin) return res.status(403).type('text/plain').send('Forbidden');
    let csp = null;
    if (typeof req.query?.csp === 'string' && req.query.csp.length <= 8192) {
      try { csp = JSON.parse(req.query.csp); } catch { csp = null; }
    }
    // Granted permissions (`perm=camera,clipboardWrite`); unknown names are dropped.
    const permissions = typeof req.query?.perm === 'string' && req.query.perm.length <= 256
      ? normalizeDeclaredPermissions(req.query.perm.split(','))
      : [];
    // The global SAMEORIGIN frame header would be redundant next to `frame-ancestors`.
    res.removeHeader('X-Frame-Options');
    res.setHeader('Content-Security-Policy', buildSandboxProxyCsp({ hostOrigin, csp }));
    res.setHeader('Permissions-Policy', buildSandboxPermissionsPolicy(permissions));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-site');
    return res.status(200).type('html').send(renderSandboxProxyHtml(hostOrigin, { permissions }));
  });

  app.get('/api/chats/:chatId/mcp-apps/:file', async (req, res) => {
    if (req.widgetAccess || req.mcpIntegration) return sendError(res, 403, 'forbidden');
    const chatId = String(req.params?.chatId || '');
    const file = String(req.params?.file || '');
    if (!CHAT_ID_RE.test(chatId) || !MCP_APP_SIDECAR_FILE_RE.test(file)) return sendError(res, 400, 'invalid_path');
    if (typeof deps.chatExists === 'function' && !(await deps.chatExists(chatId))) return sendError(res, 404, 'chat_not_found');
    const base = getMediaDir(chatId);
    if (!base) return sendError(res, 404, 'not_found');
    const dir = path.join(base, MCP_APP_SIDECAR_DIR);
    const full = path.join(dir, file);
    try {
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink() || !st.isFile() || path.dirname(fs.realpathSync(full)) !== fs.realpathSync(dir)) {
        return sendError(res, 400, 'invalid_path');
      }
    } catch {
      return sendError(res, 404, 'not_found');
    }
    // Inert on the Cretli origin: plain text, never rendered as a page even when opened directly.
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    return res.send(fs.readFileSync(full));
  });

  app.post('/api/chat-widgets/:id/tools-call', async (req, res) => {
    if (req.widgetAccess || req.mcpIntegration) return sendError(res, 403, 'forbidden');
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const id = String(req.params?.id || '').trim();
    const chatId = typeof body.chatId === 'string' ? body.chatId.trim() : '';
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const args = body.arguments === undefined ? {} : body.arguments;
    if (!id || !CHAT_ID_RE.test(chatId)) return sendError(res, 400, 'invalid_widget_reference');
    if (!name || name.length > MAX_TOOL_NAME) return sendError(res, 400, 'invalid_tool_name');
    if (!args || typeof args !== 'object' || Array.isArray(args)) return sendError(res, 400, 'invalid_tool_arguments');
    let argsBytes = 0;
    try { argsBytes = Buffer.byteLength(JSON.stringify(args), 'utf8'); } catch { return sendError(res, 400, 'invalid_tool_arguments'); }
    if (argsBytes > MAX_TOOL_ARGS_BYTES) return sendError(res, 413, 'tool_arguments_too_large');
    let item;
    try { item = deps.store.get(id, chatId); } catch { return sendError(res, 500, 'widget_store_unavailable'); }
    if (!item) return sendError(res, 404, 'widget_not_found');
    const builtinWidget = isBuiltinToolWidget(item);
    if (builtinWidget) {
      if (!deps.widgetTools || !deps.security) return sendError(res, 409, 'widget_has_no_server_tools');
      if (item.state !== 'live') return sendError(res, 409, 'widget_not_live');
      return handleBuiltinWidgetCall(req, res, { item, chatId, id, name, args, argsBytes });
    }
    if (item.type !== 'mcp-app') return sendError(res, 409, 'widget_has_no_server_tools');
    if (item.state !== 'live') return sendError(res, 409, 'widget_not_live');
    const serverId = String(item.props?.server_id || '');
    const security = deps.security || null;
    const owner = { chatId, widgetId: id };
    /** @type {Record<string, any> | null} */
    let tool = null;
    /** @param {string} outcome @param {string} [code] */
    const audit = (outcome, code) => {
      if (!security) return;
      security.audit({
        chatId, widgetId: id, type: item.type, dir: 'host->server', method: 'tools/call', kind: 'request', outcome,
        ...(code ? { code } : {}), serverId, tool: name, bytes: argsBytes, // Without a resolved schema (early refusals) no value may be logged: only key names.
        args: tool ? auditArguments(args, tool.inputSchema) : auditArgumentKeys(args),
      });
    };
    if (security) {
      // The call must come from the host of this exact (chat, widget) sandbox session.
      if (!security.verify(req, owner)) { audit('refused', 'widget_token_invalid'); return sendError(res, 403, 'widget_token_invalid'); }
      if (!security.isServerAllowed(serverId)) { audit('refused', 'widget_server_not_allowlisted'); return sendError(res, 403, 'widget_server_not_allowlisted'); }
      const budget = security.hitToolCall(owner);
      if (!budget.ok) {
        audit('refused', 'tool_call_rate_limited');
        const retryAfterMs = Math.max(1, Number(budget.retryAfterMs) || 1000);
        res.setHeader('Retry-After', String(Math.ceil(retryAfterMs / 1000)));
        return res.status(429).json({ ok: false, error: 'Sandbox host request failed', code: 'tool_call_rate_limited', retryAfterMs, limit: budget.limit });
      }
    }
    let rows = [];
    try { rows = toolRowsFromCatalog(deps.getCachedTools(serverId)); } catch { rows = []; }
    tool = rows.find((row) => row?.name === name) || null;
    if (!tool) { audit('refused', 'tool_not_found'); return sendError(res, 404, 'tool_not_found'); }
    if (!isToolVisibleToApp(tool)) { audit('refused', 'tool_not_visible_to_app'); return sendError(res, 403, 'tool_not_visible_to_app'); }
    const context = mcpContextForChat(deps.lookupMcpExecutionContext, chatId);
    if (!context) { audit('refused', 'mcp_context_unavailable'); return sendError(res, 409, 'mcp_context_unavailable'); }
    const controller = new AbortController();
    const onClose = () => { if (!res.headersSent) controller.abort(); };
    req.on('close', onClose);
    try {
      const result = await deps.callContextTool(context, serverId, name, args, controller.signal);
      if (result?.denied) { audit('refused', 'tool_call_denied'); return sendError(res, 403, 'tool_call_denied'); }
      const raw = result?.raw && typeof result.raw === 'object' ? result.raw : null;
      const callResult = raw
        ? { content: Array.isArray(raw.content) ? raw.content : [], ...(raw.structuredContent !== undefined ? { structuredContent: raw.structuredContent } : {}), ...(raw.isError === true || result?.ok === false ? { isError: true } : {}) }
        : { content: [{ type: 'text', text: String(result?.output || result?.error || '') }], ...(result?.ok === false ? { isError: true } : {}) };
      audit(callResult.isError ? 'tool_error' : 'ok');
      return res.json({ ok: true, result: callResult });
    } catch {
      audit('failed', 'tool_call_failed');
      return sendError(res, 502, 'tool_call_failed');
    } finally {
      req.off('close', onClose);
    }
  });
}

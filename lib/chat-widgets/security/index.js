/**
 * Security layer of sandboxed chat widgets (docs/mcp-apps.md, "Threat model"): one object that
 * wires the UI allowlist and limits (settings.js), the trust-consent registry (consent.js), the
 * per-widget sandbox sessions and their tokens (sessions.js), the `tools/call` rate limit
 * (limits.js) and the audit log (audit.js).
 *
 * The trust gate (`evaluateTrust`) decides whether one widget instance may render as an iframe:
 * 1. a resolver of its type names the trust subject (built in: `mcp-app`; `app` embed and
 *    `custom:<id>` register theirs with `registerTrustResolver`); no resolver → `unsupported`;
 * 2. an `mcp-app` server must be on the UI allowlist → else `not_allowlisted` (text fallback);
 * 3. the View HTML must fit `maxHtmlBytes` → else `html_too_large`;
 * 4. declared CSP domains (after stripping Cretli/loopback sources) or permissions need a consent
 *    for the exact `{ kind, subject, hash }` → `consent_required` (a card in the chat) or `denied`;
 * 5. the chat must have room for one more active widget → else `too_many_active_widgets`.
 * Only then a session token is issued, together with the exact CSP and permissions to apply.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createWidgetSecuritySettings } from './settings.js';
import { MULTI_HASH_CONSENT_KINDS, createWidgetConsentRegistry, widgetConsentHash } from './consent.js';
import { createWidgetSessionRegistry, WIDGET_TOKEN_HEADER } from './sessions.js';
import { createRateLimiter } from './limits.js';
import { createWidgetAuditLog } from './audit.js';
import { hasDeclaredDomains, normalizeDeclaredCsp, normalizeDeclaredPermissions } from '../sandbox-proxy.js';
import { MCP_APP_SIDECAR_DIR } from '../../mcp/mcp-app-resources.js';
import { chatMediaDir } from '../../chat-media.js';

const RESOURCE_HASH_RE = /^[a-f0-9]{64}$/;

/**
 * @typedef {{
 *   kind: 'mcp-app' | 'app' | 'custom',
 *   subject: string,
 *   resourceHash: string,
 *   htmlBytes: number,
 *   serverId?: string,
 *   resourceUri?: string,
 *   label?: string,
 *   requiresAllowlist?: boolean,
 *   alwaysConsent?: boolean,
 *   csp?: unknown,
 *   permissions?: unknown,
 *   tools?: string[],
 *   sessionData?: Record<string, unknown>,
 * }} TrustSubject `alwaysConsent`: a consent is needed even without declared domains (custom
 *   packages). `csp` / `permissions`, when set, come from the server-side source (a package
 *   manifest) and replace what the host sent. `sessionData` is stored on the sandbox session.
 * @typedef {{ ok: true, subject: TrustSubject } | { ok: false, status: string, code?: string, httpStatus?: number }} TrustResolution
 * @typedef {(item: Record<string, any>, input: { resourceHash: string, context?: Record<string, any> }) => TrustResolution} TrustResolver
 */

/**
 * @param {{
 *   dataDir: string,
 *   store: { get: (id: string, chatId?: string) => any },
 *   getMediaDir?: (chatId: string) => string,
 *   now?: () => number,
 *   consentTimeoutMs?: number,
 * }} options
 */
export function createWidgetSecurity(options) {
  const { dataDir, store } = options;
  const getMediaDir = options.getMediaDir || chatMediaDir;
  const now = options.now || (() => Date.now());
  const settings = createWidgetSecuritySettings({ dataDir });
  const consents = createWidgetConsentRegistry({ dataDir, now, timeoutMs: options.consentTimeoutMs });
  const sessions = createWidgetSessionRegistry({
    maxActivePerChat: () => settings.getLimits().maxActivePerChat,
    now,
    isLive: (chatId, widgetId) => {
      try { return store.get(widgetId, chatId)?.state === 'live'; } catch { return true; }
    },
  });
  const toolCalls = createRateLimiter({ limit: () => settings.getLimits().toolCallsPerMinute, now });
  const auditBatches = createRateLimiter({ limit: 120, now });
  const audit = createWidgetAuditLog({ dataDir });
  /** @type {Array<{ match: (type: string) => boolean, resolve: TrustResolver }>} */
  const resolvers = [];

  /** Built-in resolver of `mcp-app`: the sidecar file named by its content hash. */
  function resolveMcpApp(/** @type {Record<string, any>} */ item, /** @type {{ resourceHash: string }} */ input) {
    const serverId = String(item.props?.server_id || '');
    const resourceUri = String(item.props?.resource_uri || '');
    const resourceHash = String(input.resourceHash || '').toLowerCase();
    if (!RESOURCE_HASH_RE.test(resourceHash)) return /** @type {TrustResolution} */ ({ ok: false, status: 'error', code: 'invalid_resource_hash', httpStatus: 400 });
    const base = getMediaDir(item.chatId);
    if (!base) return { ok: false, status: 'error', code: 'resource_not_found', httpStatus: 404 };
    let htmlBytes = 0;
    try {
      const stat = fs.lstatSync(path.join(base, MCP_APP_SIDECAR_DIR, `${resourceHash}.html`));
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('unsafe');
      htmlBytes = stat.size;
    } catch {
      return { ok: false, status: 'error', code: 'resource_not_found', httpStatus: 404 };
    }
    return {
      ok: true,
      subject: { kind: 'mcp-app', subject: `${serverId} ${resourceUri}`, resourceHash, htmlBytes, serverId, resourceUri, requiresAllowlist: true },
    };
  }

  /**
   * @param {Record<string, any>} item
   * @returns {TrustResolver | null}
   */
  function resolverFor(item) {
    const type = String(item?.type || '');
    if (type === 'mcp-app') return /** @type {TrustResolver} */ (resolveMcpApp);
    return resolvers.find((entry) => entry.match(type))?.resolve || null;
  }

  /**
   * Trust gate of one widget instance (see the module comment).
   *
   * @param {{
   *   item: Record<string, any>,
   *   resourceHash?: string,
   *   csp?: unknown,
   *   permissions?: unknown,
   *   hostOrigin?: string,
   *   context?: Record<string, any>,
   * }} input `context`: data a type prepared asynchronously before this synchronous gate (the
   *   custom package read from disk), passed to its resolver.
   */
  function evaluateTrust({ item, resourceHash = '', csp, permissions, hostOrigin = '', context = {} }) {
    const chatId = String(item.chatId || '');
    const widgetId = String(item.id || '');
    const resolve = resolverFor(item);
    if (!resolve) return { ok: false, status: 'unsupported' };
    const resolved = resolve(item, { resourceHash, context });
    if (!resolved.ok) return resolved;
    const subject = resolved.subject;
    const limits = settings.getLimits();
    if (subject.requiresAllowlist && !settings.isServerAllowed(subject.serverId)) {
      return { ok: false, status: 'not_allowlisted', serverId: subject.serverId || '' };
    }
    if (subject.htmlBytes > limits.maxHtmlBytes) {
      return { ok: false, status: 'html_too_large', code: 'widget_html_too_large', httpStatus: 413, bytes: subject.htmlBytes, maxBytes: limits.maxHtmlBytes };
    }
    // A server-side source (package manifest) decides the capabilities, never the host's request.
    const declaredCsp = normalizeDeclaredCsp(subject.csp !== undefined ? subject.csp : csp, { hostOrigin });
    const declaredPermissions = normalizeDeclaredPermissions(subject.permissions !== undefined ? subject.permissions : permissions);
    const needsConsent = subject.alwaysConsent === true || hasDeclaredDomains(declaredCsp) || declaredPermissions.length > 0;
    const key = {
      kind: subject.kind,
      subject: subject.subject,
      hash: widgetConsentHash({ resourceHash: subject.resourceHash, csp: declaredCsp, permissions: declaredPermissions }),
    };
    const details = {
      serverId: subject.serverId,
      resourceUri: subject.resourceUri,
      label: /** @type {{ label?: string }} */ (subject).label,
      domains: /** @type {Record<string, string[]>} */ (/** @type {unknown} */ (declaredCsp)),
      permissions: declaredPermissions,
      ...(Array.isArray(subject.tools) ? { tools: subject.tools, notice: 'custom_package' } : {}),
    };
    if (needsConsent) {
      const decision = consents.check(key, chatId);
      if (decision.status === 'denied') return { ok: false, status: 'denied' };
      if (decision.status !== 'granted') {
        const prompt = consents.request({ chatId, widgetId, key, details, stale: decision.stale });
        if (!prompt.ok) return { ok: false, status: 'error', code: /** @type {{ code?: string }} */ (prompt).code, httpStatus: 429 };
        return { ok: false, status: 'consent_required', consentId: prompt.id, stale: decision.stale };
      }
    }
    const opened = sessions.open({
      chatId,
      widgetId,
      consentKey: needsConsent ? key : null,
      // The consent hash is kept so later calls (tool gate) check the exact approved version.
      data: { ...(subject.sessionData || {}), serverId: subject.serverId || '', kind: subject.kind, consentHash: key.hash },
    });
    if (!opened.ok) {
      const refused = /** @type {{ code?: string, limit?: number }} */ (opened);
      return { ok: false, status: 'too_many_active_widgets', code: refused.code, httpStatus: 429, limit: refused.limit };
    }
    return {
      ok: true,
      status: 'allowed',
      token: opened.token,
      csp: declaredCsp,
      permissions: declaredPermissions,
      limits: { maxHtmlBytes: limits.maxHtmlBytes, toolCallsPerMinute: limits.toolCallsPerMinute, maxActivePerChat: limits.maxActivePerChat },
    };
  }

  /** @param {any} req @param {{ chatId: string, widgetId: string }} owner */
  const verifyRequest = (req, owner) => sessions.verify(req?.get?.(WIDGET_TOKEN_HEADER) ?? req?.headers?.[WIDGET_TOKEN_HEADER], owner);

  return {
    settings,
    consents,
    sessions,
    audit,
    evaluateTrust,
    verifyRequest,
    /** Audit batches from the host page share one per-widget budget. */
    hitAuditBatch: (/** @type {{ chatId: string, widgetId: string }} */ owner) => auditBatches.hit(`${owner.chatId}\n${owner.widgetId}`),

    /**
     * Registers the trust resolver of another sandboxed type (`app` embed, `custom:<id>`).
     * @param {(type: string) => boolean} match
     * @param {TrustResolver} resolve
     */
    registerTrustResolver(match, resolve) {
      if (typeof match === 'function' && typeof resolve === 'function') resolvers.push({ match, resolve });
    },

    /** Removes servers from the allowlist and kills their open sessions. */
    setAllowlist(/** @type {unknown} */ list) {
      const next = settings.setAllowlist(list);
      sessions.revokeWhere((data) => data.kind === 'mcp-app' && !next.includes(String(data.serverId || '')));
      return next;
    },

    /** Revokes a persisted consent and kills the sessions opened under it. */
    revokeConsent(/** @type {string} */ id) {
      const row = consents.revoke(id);
      if (row && MULTI_HASH_CONSENT_KINDS.includes(row.kind)) {
        // One record per version: only the sessions opened under THIS version end.
        sessions.revokeWhere((data) => data.kind === row.kind && data.subject === row.subject && data.consentHash === row.hash);
      } else if (row) {
        sessions.revokeSubject(row);
      }
      return row;
    },

    /** Dependencies of the View `tools/call` route (lib/chat-widgets/sandbox-proxy.js). */
    callSecurity: Object.freeze({
      verify: verifyRequest,
      isServerAllowed: (/** @type {string} */ serverId) => settings.isServerAllowed(serverId),
      hitToolCall: (/** @type {{ chatId: string, widgetId: string }} */ owner) => toolCalls.hit(`${owner.chatId}\n${owner.widgetId}`),
      audit: (/** @type {Record<string, any>} */ entry) => { audit.append(/** @type {any} */ (entry)); },
    }),
  };
}

/** @type {ReturnType<typeof createWidgetSecurity> | null} */
let shared = null;

/** Process-wide instance set by the route registration (leaves 9/10 register resolvers on it). */
export function getWidgetSecurity() {
  return shared;
}

/** @param {ReturnType<typeof createWidgetSecurity> | null} security */
export function setWidgetSecurity(security) {
  shared = security || null;
}

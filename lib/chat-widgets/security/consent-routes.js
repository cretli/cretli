/**
 * HTTP routes of the widget security layer (docs/mcp-apps.md, "Threat model").
 *
 * Host page (logged-in UI; widget and MCP-integration tokens are refused):
 * - `POST   /api/chat-widgets/:id/sandbox-session` `{ chatId, resourceHash?, csp?, permissions? }`:
 *   runs the trust gate; on success returns the session token bound to (chat, widget) and the
 *   exact CSP and permissions the host must apply. Gate refusals answer 200 `{ ok: false, status }`
 *   (`not_allowlisted`, `consent_required` + `consentId`, `denied`, `unsupported`) so the host can
 *   show its text fallback; limits answer 413/429 with a code.
 * - `DELETE /api/chat-widgets/:id/sandbox-session?chatId=` + token header: releases the session.
 * - `POST   /api/chat-widgets/:id/sandbox-audit` `{ chatId, entries }` + token header: metadata of
 *   the View↔host messages the host saw (no bodies; see audit.js).
 *
 * Human UI only (same caller check as the secret side channel: no agent login, no agent-driven
 * Browser page, no widget/MCP token):
 * - `POST   /api/chat-widget-security/consent/:id` `{ chatId, decision: once|allow|deny }`;
 * - `PUT    /api/chat-widget-security/allowlist` `{ servers: string[] }`;
 * - `DELETE /api/chat-widget-security/consents/:id` (revoke).
 * - `GET    /api/chat-widget-security` lists the allowlist, consents and limits (any UI caller).
 */

import { CHAT_ID_RE } from '../../chat-media.js';
import { normalizeFrontAuditEntry } from './audit.js';
import { WIDGET_TOKEN_HEADER } from './sessions.js';

export const MAX_AUDIT_BATCH = 50;

/** @param {any} req */
const isRestrictedCaller = (req) => Boolean(req?.widgetAccess || req?.mcpIntegration);

/**
 * @param {import('express').Response} res
 * @param {number} status
 * @param {string} code
 * @param {Record<string, unknown>} [extra]
 */
function sendError(res, status, code, extra = {}) {
  return res.status(status).json({ ok: false, error: 'Widget security request failed', code, ...extra });
}

/**
 * Origin of the page as the browser sees it; only its host is used (to strip Cretli itself from
 * declared CSP sources).
 * @param {any} req
 */
function requestHostOrigin(req) {
  const host = String(req.get?.('host') || '').trim();
  return host ? `${req.protocol === 'https' ? 'https' : 'http'}://${host}` : '';
}

/**
 * @param {any} app Express application.
 * @param {{
 *   security: ReturnType<typeof import('./index.js').createWidgetSecurity>,
 *   store: { get: (id: string, chatId?: string) => any },
 *   isHumanCaller: (req: any) => boolean,
 *   prepareTrust?: (item: Record<string, any>) => Promise<Record<string, any>>,
 *   afterTrust?: (item: Record<string, any>, context: Record<string, any>) => Promise<void> | void,
 * }} deps `prepareTrust` reads what a type's resolver needs asynchronously (a custom package from
 *   disk) before the synchronous gate; `afterTrust` runs once the gate allowed the session (the
 *   approved snapshot is written there). A failing `afterTrust` closes the session again.
 */
export function registerWidgetSecurityRoutes(app, { security, store, isHumanCaller, prepareTrust, afterTrust }) {
  /** @param {any} req @param {any} res */
  const readWidget = (req, res) => {
    const id = String(req.params?.id || '').trim();
    const chatId = String(req.body?.chatId || req.query?.chatId || '').trim();
    if (!id || id.length > 128 || !CHAT_ID_RE.test(chatId)) { sendError(res, 400, 'invalid_widget_reference'); return null; }
    let item;
    try { item = store.get(id, chatId); } catch { sendError(res, 500, 'widget_store_unavailable'); return null; }
    if (!item) { sendError(res, 404, 'widget_not_found'); return null; }
    return item;
  };

  app.post('/api/chat-widgets/:id/sandbox-session', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (isRestrictedCaller(req)) return sendError(res, 403, 'forbidden');
    const item = readWidget(req, res);
    if (!item) return undefined;
    if (item.state !== 'live') return sendError(res, 409, 'widget_not_live');
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    /** @type {Record<string, any>} */
    let context = {};
    if (typeof prepareTrust === 'function') {
      try { context = (await prepareTrust(item)) || {}; } catch { return sendError(res, 500, 'widget_trust_unavailable'); }
    }
    /** @type {any} */
    let result = security.evaluateTrust({
      item,
      resourceHash: typeof body.resourceHash === 'string' ? body.resourceHash : '',
      csp: body.csp,
      permissions: body.permissions,
      hostOrigin: requestHostOrigin(req),
      context,
    });
    if (result.ok && typeof afterTrust === 'function') {
      try {
        await afterTrust(item, context);
      } catch {
        security.sessions.close(result.token, { chatId: item.chatId, widgetId: item.id });
        result = { ok: false, status: 'error', code: 'widget_snapshot_failed', httpStatus: 500 };
      }
    }
    security.audit.append({
      chatId: item.chatId, widgetId: item.id, type: item.type, dir: 'host->server', method: 'sandbox/session', kind: 'request',
      outcome: /** @type {{ status?: string }} */ (result).status, ...(/** @type {any} */ (result).code ? { code: /** @type {any} */ (result).code } : {}),
      ...(item.props?.server_id ? { serverId: String(item.props.server_id) } : {}),
    });
    if (result.ok) return res.json(result);
    const { httpStatus, ...rest } = /** @type {any} */ (result);
    return res.status(httpStatus || 200).json(rest);
  });

  app.delete('/api/chat-widgets/:id/sandbox-session', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (isRestrictedCaller(req)) return sendError(res, 403, 'forbidden');
    const id = String(req.params?.id || '').trim();
    const chatId = String(req.query?.chatId || '').trim();
    if (!id || !CHAT_ID_RE.test(chatId)) return sendError(res, 400, 'invalid_widget_reference');
    const closed = security.sessions.close(req.get(WIDGET_TOKEN_HEADER), { chatId, widgetId: id });
    return closed ? res.json({ ok: true }) : sendError(res, 403, 'widget_token_invalid');
  });

  app.post('/api/chat-widgets/:id/sandbox-audit', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (isRestrictedCaller(req)) return sendError(res, 403, 'forbidden');
    const item = readWidget(req, res);
    if (!item) return undefined;
    const owner = { chatId: item.chatId, widgetId: item.id };
    if (!security.verifyRequest(req, owner)) return sendError(res, 403, 'widget_token_invalid');
    const entries = Array.isArray(req.body?.entries) ? req.body.entries : null;
    if (!entries || entries.length > MAX_AUDIT_BATCH) return sendError(res, 400, 'invalid_audit_batch', { max: MAX_AUDIT_BATCH });
    const budget = security.hitAuditBatch(owner);
    if (!budget.ok) return sendError(res, 429, 'audit_rate_limited', { retryAfterMs: /** @type {{ retryAfterMs?: number }} */ (budget).retryAfterMs });
    let accepted = 0;
    for (const raw of entries) {
      const entry = normalizeFrontAuditEntry(raw);
      if (!entry) continue;
      security.audit.append({ ...entry, chatId: item.chatId, widgetId: item.id, type: item.type });
      accepted += 1;
    }
    return res.json({ ok: true, accepted });
  });

  app.post('/api/chat-widget-security/consent/:id', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isHumanCaller(req)) return sendError(res, 403, 'forbidden');
    const chatId = String(req.body?.chatId || '').trim();
    const decision = String(req.body?.decision || '');
    const result = security.consents.answer(String(req.params?.id || ''), decision, { chatId });
    if (!result.ok) {
      const code = /** @type {{ code?: string }} */ (result).code;
      const status = code === 'not-found' ? 404 : code === 'forbidden-chat' ? 403 : 400;
      return sendError(res, status, code);
    }
    security.audit.append({ chatId, widgetId: '', dir: 'host->server', method: 'sandbox/consent', kind: 'request', outcome: decision });
    return res.json({ ok: true, decision: result.decision });
  });

  app.get('/api/chat-widget-security', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (isRestrictedCaller(req)) return sendError(res, 403, 'forbidden');
    const current = security.settings.read();
    return res.json({ ok: true, allowlist: current.uiServers, limits: current.limits, consents: security.consents.list() });
  });

  app.put('/api/chat-widget-security/allowlist', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isHumanCaller(req)) return sendError(res, 403, 'forbidden');
    const servers = req.body?.servers;
    if (!Array.isArray(servers)) return sendError(res, 400, 'invalid_allowlist');
    try {
      return res.json({ ok: true, allowlist: security.setAllowlist(servers) });
    } catch {
      return sendError(res, 500, 'allowlist_not_saved');
    }
  });

  app.delete('/api/chat-widget-security/consents/:id', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isHumanCaller(req)) return sendError(res, 403, 'forbidden');
    const row = security.revokeConsent(String(req.params?.id || ''));
    return row ? res.json({ ok: true, id: row.id }) : sendError(res, 404, 'consent_not_found');
  });
}

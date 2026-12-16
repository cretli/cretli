/**
 * HTTP routes of custom widget packages (docs/chat-widgets.md, "Custom widgets").
 *
 * Host page (logged-in UI; widget and MCP-integration tokens are refused):
 * - `POST   /api/chat-widgets/:id/custom-frame` `{ chatId }` + `X-Cretli-Widget-Token` of the
 *   widget's sandbox session: opens a static widget-proxy instance that serves the APPROVED
 *   snapshot bound to the session (never the working directory) and answers
 *   `{ ok, url, title, height }`. The consent of that exact version must still be granted.
 * - `DELETE /api/chat-widgets/:id/custom-frame?chatId=` + token: closes the instance.
 *
 * Settings (any UI caller reads; changes need the human caller check):
 * - `GET /api/chat-widget-custom?workspaceFolder=`: packages of a registered workspace and the
 *   global ones, with validation errors, files, hash, enabled flag and consent state (preview).
 * - `PUT /api/chat-widget-custom/enabled` `{ subject, enabled }`: turns a package on or off; off
 *   kills its open sessions.
 */

import path from 'node:path';
import { CHAT_ID_RE } from '../../chat-media.js';
import { customWidgetIdOf } from './package.js';

const SUBJECT_RE = /^(?:global [a-z0-9][a-z0-9-]{0,62}|workspace \S.{0,2300} [a-z0-9][a-z0-9-]{0,62})$/s;

/** @param {any} req */
const isRestrictedCaller = (req) => Boolean(req?.widgetAccess || req?.mcpIntegration);

/**
 * @param {import('express').Response} res
 * @param {number} status
 * @param {string} code
 * @param {Record<string, unknown>} [extra]
 */
function sendError(res, status, code, extra = {}) {
  return res.status(status).json({ ok: false, error: 'Custom widget request failed', code, ...extra });
}

/**
 * @param {any} app Express application.
 * @param {{
 *   service: ReturnType<typeof import('./index.js').createCustomWidgetService>,
 *   security: ReturnType<typeof import('../security/index.js').createWidgetSecurity>,
 *   proxy: ReturnType<typeof import('../app-proxy.js').createAppProxy>,
 *   store: { get: (id: string, chatId?: string) => any },
 *   isHumanCaller: (req: any) => boolean,
 *   isRegisteredFolder: (folder: string) => boolean,
 * }} deps
 */
export function registerCustomWidgetRoutes(app, deps) {
  const { service, security, proxy, store } = deps;

  /** @param {any} req @param {any} res */
  const readCustomWidget = (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (isRestrictedCaller(req)) { sendError(res, 403, 'forbidden'); return null; }
    const id = String(req.params?.id || '').trim();
    const chatId = String(req.body?.chatId || req.query?.chatId || '').trim();
    if (!id || id.length > 128 || !CHAT_ID_RE.test(chatId)) { sendError(res, 400, 'invalid_widget_reference'); return null; }
    let item;
    try { item = store.get(id, chatId); } catch { sendError(res, 500, 'widget_store_unavailable'); return null; }
    if (!item) { sendError(res, 404, 'widget_not_found'); return null; }
    const packageId = customWidgetIdOf(item.type);
    if (!packageId) { sendError(res, 409, 'widget_not_custom'); return null; }
    return { item, chatId, packageId, owner: { chatId, widgetId: item.id } };
  };

  app.post('/api/chat-widgets/:id/custom-frame', (/** @type {any} */ req, /** @type {any} */ res) => {
    const ref = readCustomWidget(req, res);
    if (!ref) return undefined;
    const { item, chatId, packageId, owner } = ref;
    if (item.state !== 'live') return sendError(res, 409, 'widget_not_live');
    const session = security.verifyRequest(req, owner);
    const data = session?.data || {};
    if (!session || data.kind !== 'custom' || data.packageId !== packageId || typeof data.packageHash !== 'string') {
      return sendError(res, 403, 'widget_token_invalid');
    }
    const key = { kind: 'custom', subject: String(data.subject || ''), hash: String(data.consentHash || '') };
    const allowed = () => security.consents.check(key, chatId).status === 'granted' && service.isEnabled(String(data.enableSubject || ''));
    if (!allowed()) return sendError(res, 403, 'widget_consent_invalid');
    const frame = service.readApprovedFrame({ packageHash: data.packageHash, id: packageId });
    if (!frame) return sendError(res, 409, 'widget_snapshot_unavailable');
    const opened = proxy.openStatic({ chatId, widgetId: item.id, files: frame.files, entry: frame.manifest.entry, csp: frame.manifest.csp, isAllowed: allowed });
    if (opened.ok === false) {
      const { status, ...rest } = opened;
      return res.status(status).json({ ...rest, error: 'Custom widget request failed' });
    }
    return res.json({ ok: true, url: opened.url, title: frame.manifest.title, height: frame.manifest.height });
  });

  app.delete('/api/chat-widgets/:id/custom-frame', (/** @type {any} */ req, /** @type {any} */ res) => {
    const ref = readCustomWidget(req, res);
    if (!ref) return undefined;
    if (!security.verifyRequest(req, ref.owner)) return sendError(res, 403, 'widget_token_invalid');
    return res.json({ ok: true, closed: proxy.close(ref.chatId, ref.item.id) });
  });

  app.get('/api/chat-widget-custom', (/** @type {any} */ req, /** @type {any} */ res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (isRestrictedCaller(req)) return sendError(res, 403, 'forbidden');
    const raw = typeof req.query?.workspaceFolder === 'string' ? req.query.workspaceFolder.trim() : '';
    const workspaceDir = raw && path.isAbsolute(raw) && deps.isRegisteredFolder(raw) ? path.resolve(raw) : '';
    try {
      return res.json({ ok: true, workspaceFolder: workspaceDir, packages: service.list({ workspaceDir, consentsList: () => security.consents.list() }) });
    } catch {
      return sendError(res, 500, 'custom_widgets_unavailable');
    }
  });

  app.put('/api/chat-widget-custom/enabled', (/** @type {any} */ req, /** @type {any} */ res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!deps.isHumanCaller(req)) return sendError(res, 403, 'forbidden');
    const subject = typeof req.body?.subject === 'string' ? req.body.subject : '';
    const enabled = req.body?.enabled;
    if (!SUBJECT_RE.test(subject) || typeof enabled !== 'boolean') return sendError(res, 400, 'invalid_custom_widget_toggle');
    try {
      service.setEnabled(subject, enabled);
    } catch {
      return sendError(res, 500, 'custom_widget_toggle_not_saved');
    }
    if (!enabled) {
      // A global package has one consent subject per workspace: match on the toggle subject instead.
      security.sessions.revokeSubject({ kind: 'custom', subject });
      security.sessions.revokeWhere((data) => data.kind === 'custom' && data.enableSubject === subject);
    }
    security.audit.append({ chatId: '', widgetId: '', type: 'custom', dir: 'host->server', method: 'custom/enabled', kind: 'request', outcome: enabled ? 'enabled' : 'disabled' });
    return res.json({ ok: true, subject, enabled });
  });
}

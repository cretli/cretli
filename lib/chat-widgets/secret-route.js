/**
 * Side channel of the `secret_request` widget: `POST /api/chat-widgets/:instanceId/secret`.
 *
 * Only a human UI session may call it (cookie session; the global `requireAuth` also enforces
 * CSRF on mutating requests). Widget bearer tokens, MCP integration tokens, agent login sessions
 * and agent-driven Browser pages (a preview self-login session, or any request carrying the
 * Browser agent-page header) are refused. The body carries the one-time token of the instance
 * (handed out only by `GET /api/chat-widgets/:id` to the same kind of caller), so a reused or
 * foreign token answers 401.
 *
 * Body: `{ token, chatId?, action: 'store' | 'cancel', value?, replace? }`. The response is never
 * more than `{ ok, stored, name, length, fingerprint }`; the value is not echoed or logged.
 */

import { getSecretRequestBridge } from './types/secret-request.js';
import { redactSecretValue } from '../secret-scan.js';
import { isBrowserAgentPageRequest } from '../local-login.js';

/**
 * @typedef {{
 *   getSessionId?: (req: any) => unknown,
 *   isAgentSession?: (req: any) => boolean,
 *   isOwnerSession?: (req: any) => boolean,
 *   isAgentPage?: (req: any) => boolean,
 * }} SecretCallerDeps
 * `isOwnerSession` answers whether the request carries an owner-capable human login session
 * (production: `isBrowserOwnerSessionActive`, which is false for Browser preview and agent
 * sessions); `isAgentPage` defaults to the Browser agent-page header check.
 */

/**
 * True only for a human UI caller of the secret side channel: a cookie session that is neither a
 * widget/MCP token, an agent login, a Browser preview session nor a page an agent Browser drives.
 * The same check gates the token handout, the submit route and the e2e hook.
 *
 * @param {any} req
 * @param {SecretCallerDeps} [deps]
 */
export function isSecretHumanCaller(req, deps = {}) {
  if (!req || req.widgetAccess || req.mcpIntegration) return false;
  const isAgentPage = typeof deps.isAgentPage === 'function' ? deps.isAgentPage : isBrowserAgentPageRequest;
  if (isAgentPage(req)) return false;
  if (typeof deps.getSessionId === 'function' && !deps.getSessionId(req)) return false;
  if (typeof deps.isAgentSession === 'function' && deps.isAgentSession(req)) return false;
  if (typeof deps.isOwnerSession === 'function' && !deps.isOwnerSession(req)) return false;
  return true;
}

/**
 * @param {any} app Express application.
 * @param {SecretCallerDeps & {
 *   bridge?: ReturnType<typeof getSecretRequestBridge>,
 *   warn?: (message: string, details?: Record<string, unknown>) => void,
 * }} [deps]
 */
export function registerChatWidgetSecretRoute(app, deps = {}) {
  const bridge = () => deps.bridge || getSecretRequestBridge();
  const warn = deps.warn || ((message, details) => console.warn(`[cretli] ${message}`, details || ''));
  app.post('/api/chat-widgets/:instanceId/secret', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isSecretHumanCaller(req, deps)) return res.status(401).json({ ok: false, code: 'unauthorized' });
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const value = typeof body.value === 'string' ? body.value : undefined;
    try {
      const result = bridge().submit({
        widgetId: String(req.params?.instanceId || ''),
        chatId: typeof body.chatId === 'string' && body.chatId ? body.chatId : undefined,
        token: body.token,
        action: body.action === undefined ? 'store' : body.action,
        value,
        replace: body.replace === true,
      });
      return res.status(result.status).json(result.body);
    } catch (error) {
      // The submitted value is masked by literal as well as by pattern before anything is logged.
      warn('secret submit failed', redactSecretValue({ code: /** @type {any} */ (error)?.code || 'internal', message: String(/** @type {any} */ (error)?.message || error) }, value ? [value] : []));
      return res.status(500).json({ ok: false, code: 'secret_submit_failed' });
    }
  });
  registerSecretRequestTestHook(app, deps);
}

/** Env flag of the e2e-only hook below; never set on a normal user process. */
export const SECRET_REQUEST_TEST_HOOK_ENV = 'CRETLI_TEST_SECRET_REQUEST_HOOK';

/**
 * E2E-only: `POST /api/test/chat-widgets/secret-request` runs the real `secret_request` tool handler
 * for a chat as if its agent had called it (the tool otherwise needs a live agent run), and returns
 * the tool result. Registered only when `CRETLI_TEST_SECRET_REQUEST_HOOK=1`; it still sits behind
 * the global auth and accepts only a human UI session, like the side channel.
 *
 * Body: `{ chatId, workspaceFolder, name, label, validate?, wait_ms? }`.
 *
 * @param {any} app
 * @param {SecretCallerDeps} deps
 * @param {NodeJS.ProcessEnv} [env]
 */
export function registerSecretRequestTestHook(app, deps = {}, env = process.env) {
  if (String(env[SECRET_REQUEST_TEST_HOOK_ENV] || '') !== '1') return;
  app.post('/api/test/chat-widgets/secret-request', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isSecretHumanCaller(req, deps)) return res.status(401).json({ ok: false, code: 'unauthorized' });
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    try {
      const { WIDGET_MCP_TOOLS } = await import('../mcp/builtin/widget-tools.js');
      const tool = WIDGET_MCP_TOOLS.find((entry) => entry.name === 'secret_request');
      const { chatId, workspaceFolder, ...args } = body;
      const result = await tool.handler(args, { client: null, session: { chatId: String(chatId || ''), workspaceFolder: String(workspaceFolder || '') } });
      return res.json({ ok: true, result });
    } catch (error) {
      return res.status(400).json({ ok: false, code: String(/** @type {any} */ (error)?.code || 'secret_request_failed'), error: String(/** @type {any} */ (error)?.message || error) });
    }
  });
}

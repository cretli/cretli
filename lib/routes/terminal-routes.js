import { getSessionIdFromRequest, isBrowserOwnerSessionActive, requireAuth } from '../auth.js';
import { admin } from '../mcp/builtin/admin-tools.js';
import { terminalConsents } from '../mcp/builtin/terminal-run.js';

/**
 * @typedef {Object} TerminalRoutesContext
 * @property {() => boolean} isSessionSyncEnabled
 * @property {Map<string, Record<string, any>>} terminalSessions
 * @property {() => string|null} getLastTerminalSessionId
 * @property {(sessionId: string|null) => void} setLastTerminalSessionId
 */

/**
 * @param {import('express').Express} app
 * @param {TerminalRoutesContext} ctx
 */
export function registerTerminalRoutes(app, ctx) {
  app.post('/api/admin/history', requireAuth, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.headers.authorization || !isBrowserOwnerSessionActive(getSessionIdFromRequest(req))) {
      return res.status(403).json({ ok: false, error: 'owner-required' });
    }
    if (req.query.alerts === '1') return res.json({ items: admin.pendingAlerts() });
    return res.json({ items: admin.history() });
  });

  app.post('/api/admin/consents/:id/review', requireAuth, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.headers.authorization || !isBrowserOwnerSessionActive(getSessionIdFromRequest(req))) {
      return res.status(403).json({ ok: false, error: 'owner-required' });
    }
    const result = await admin.review(req.params.id, req.body?.chatId, req.body?.lang, req.body?.after);
    return result ? res.json(result) : res.status(404).json({ ok: false });
  });

  app.post('/api/admin/consents/:id', requireAuth, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.headers.authorization || !isBrowserOwnerSessionActive(getSessionIdFromRequest(req))) {
      return res.status(403).json({ ok: false, error: 'owner-required' });
    }
    const result = await admin.answer(req.params.id, req.body?.chatId, req.body?.decision);
    return res.status(result.status || 200).json(result);
  });

  app.post('/api/terminal/consents/:id', requireAuth, (req, res) => {
    if (req.headers.authorization || !isBrowserOwnerSessionActive(getSessionIdFromRequest(req))) {
      return res.status(403).json({ ok: false, error: 'owner-required' });
    }
    const result = terminalConsents.resolve(req.params.id, req.body?.decision, { chatId: req.body?.chatId });
    return res.status(result.status || 200).json(result);
  });

  app.get('/api/terminal-session', (_req, res) => {
    if (!ctx.isSessionSyncEnabled()) return res.json({ ok: false });
    const lastId = ctx.getLastTerminalSessionId();
    if (lastId && ctx.terminalSessions.has(lastId)) {
      return res.json({ ok: true, sessionId: lastId });
    }
    const first = ctx.terminalSessions.keys().next();
    if (!first.done) {
      ctx.setLastTerminalSessionId(first.value);
      return res.json({ ok: true, sessionId: first.value });
    }
    ctx.setLastTerminalSessionId(null);
    res.json({ ok: false });
  });
}

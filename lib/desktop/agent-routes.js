/**
 * Owner-only HTTP surface of the desktop agent: consent answer, state, Stop / Pause / Resume / Takeover.
 * Same access rule as the manual desktop routes: a real signed-in browser owner session (no widget,
 * MCP integration, agent or preview session) with the CSRF check of `requireAuth`.
 * The lock exceptions for these paths live in agent-lock.js (they only reduce the agent's power).
 */

import { requireAuth, getSessionIdFromRequest, isBrowserOwnerSessionActive } from '../auth.js';
import { getDesktopAgent } from './agent-runtime.js';
import { DESKTOP_AGENT_CONSENT_KIND } from './agent-session.js';

/**
 * @param {import('express').Express} app
 * @param {{ agent?: ReturnType<typeof getDesktopAgent> | (() => ReturnType<typeof getDesktopAgent>) }} [options]
 */
export function registerDesktopAgentRoutes(app, options = {}) {
  const agentOf = () => (typeof options.agent === 'function' ? options.agent() : options.agent || getDesktopAgent());
  const access = [requireAuth, (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.widgetAccess || req.mcpIntegration || !isBrowserOwnerSessionActive(getSessionIdFromRequest(req))) return res.status(403).json({ error: 'forbidden' });
    next();
  }];
  const route = (fn) => async (req, res) => {
    try { await fn(req, res, getSessionIdFromRequest(req)); }
    catch (err) {
      const code = typeof err?.code === 'string' ? err.code : 'desktop-failed';
      res.status(err?.status || 502).json({ ok: false, error: code });
    }
  };

  app.get('/api/desktop/agent/state', ...access, route((req, res) => {
    const chatId = typeof req.query?.chatId === 'string' ? req.query.chatId.trim().slice(0, 128) : '';
    res.json({ ok: true, ...agentOf().state(chatId) });
  }));
  app.post('/api/desktop/agent/consents/:id', ...access, route(async (req, res, ownerSessionId) => {
    const body = req.body || {};
    const result = await agentOf().resolve(req.params.id, {
      decision: body.decision, remember: body.remember === true, keepAwake: body.keepAwake !== false, level: body.level, minutes: Number(body.minutes), actions: Number(body.actions), wireframe: body.wireframe === true, chooseSource: body.chooseSource === true, allMonitors: body.allMonitors === true,
    }, { chatId: typeof body.chatId === 'string' ? body.chatId.trim() : '', ownerSessionId });
    if (!result.ok) return res.status(result.status || 400).json({ ok: false, error: result.error });
    return res.json({ ok: true, decision: result.decision, ...(result.unlock ? { unlock: result.unlock } : {}) });
  }));
  // The owner asks again after a session ended: this raises a new card, it grants nothing.
  app.post('/api/desktop/agent/consents/:id/again', ...access, route(async (req, res) => {
    const result = await agentOf().requestAgain(req.params.id, typeof req.body?.chatId === 'string' ? req.body.chatId.trim() : '');
    if (!result.ok) return res.status(result.error === 'desktop-request-unknown' ? 404 : 409).json({ ok: false, error: result.error });
    return res.json({ ok: true });
  }));
  for (const action of ['stop', 'pause', 'resume', 'takeover']) {
    app.post(`/api/desktop/agent/${action}`, ...access, route(async (_req, res, ownerSessionId) => {
      const state = await agentOf()[action]({ ownerSessionId });
      res.json({ ok: true, ...state });
    }));
  }
}

export { DESKTOP_AGENT_CONSENT_KIND };

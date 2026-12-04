import { parsePlayJson } from './body.js';
import path from 'node:path';
import { requireAuth, getSessionIdFromRequest, getHumanIdentity, verifyCsrfToken } from '../../auth.js';
import { loadSettings } from '../../persist/settings.js';
import { workspaceScopeMiddleware } from '../../workspace-scope.js';
import { PlayService } from './service.js';
import { CALLBACK } from './oauth.js';
import { fail } from './vault.js';

export function registerPlayRoutes(app, { service = new PlayService(), readSettings = loadSettings } = {}) {
  const access = [requireAuth, (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('Referrer-Policy', 'no-referrer');
    const session = getSessionIdFromRequest(req), owner = getHumanIdentity(session);
    if (!owner || req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'owner-session-required' });
    if (req.method !== 'GET' && !verifyCsrfToken(req)) return res.status(403).json({ ok: false, error: 'csrf-required' });
    req.playOwner = owner; req.playSession = session; next();
  }];
  const scope = workspaceScopeMiddleware({ loadSettings: readSettings });
  const handle = fn => async (req, res) => {
    try { res.json({ ok: true, ...await fn(req) }); }
    catch (e) { res.status(e.status || 500).json({ ok: false, error: e.code && /^[a-z0-9-]+$/.test(e.code) ? e.code : 'play-operation-failed' }); }
  };
  const key = req => {
    const folder = req.requestScope?.folder;
    if (!folder || !path.isAbsolute(folder) || req.requestScope?.ambiguous) throw fail('explicit-workspace-folder-required');
    return req.playOwner + '\n' + path.resolve(folder);
  };
  const base = '/api/devices/android/play';
  app.get(CALLBACK, ...access, handle(async req => {
    await service.finishOAuth(req.query.state, req.query.code, req.playSession, req.playOwner);
    return { state: 'connected', message: 'Google Play connected. Close this tab and refresh the Android panel.' };
  }));
  app.get(base + '/status', ...access, scope, handle(req => service.status(key(req))));
  // Body parser is bounded locally; the host's global parser may impose a smaller bound.
  const bounded = parsePlayJson;
  app.post(base + '/oauth/configure', ...access, scope, bounded, handle(async req => service.exclusive(key(req), () => { service.oauth.configure(key(req), req.body || {}); return { state: 'configured' }; })));
  app.post(base + '/oauth/connect', ...access, scope, handle(req => ({ authorizationUrl: service.oauth.start(key(req), req.playSession) })));
  app.post(base + '/oauth/disconnect', ...access, scope, handle(req => service.exclusive(key(req), () => service.oauth.disconnect(key(req)))));
  app.post(base + '/signing', ...access, scope, bounded, handle(req => service.exclusive(key(req), () => { service.signing(key(req), req.body || {}); return { state: 'signing-configured' }; })));
  app.post(base + '/catalog', ...access, scope, bounded, handle(async req => ({ catalog: await service.catalog(key(req), req.body?.packageName) })));
  app.post(base + '/reconcile', ...access, scope, bounded, handle(req => service.exclusive(key(req), () => service.reconcile(key(req), req.body?.id, req.body?.confirmation))));
  app.post(base + '/prepare', ...access, scope, bounded, handle(async req => ({ release: await service.prepare(key(req), req.requestScope.folder, req.body || {}) })));
  app.post(base + '/submit', ...access, scope, bounded, handle(async req => ({ release: await service.submit(key(req), req.body || {}) })));
}

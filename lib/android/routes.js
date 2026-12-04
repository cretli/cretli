import { requireAuth, verifyCsrfToken, getSessionIdFromRequest, isBrowserOwnerSessionActive } from '../auth.js';
import { loadSettings } from '../persist/settings.js';
import { workspaceScopeMiddleware } from '../workspace-scope.js';
import { createAndroidService } from './adb.js';
import { createAndroidLiveService } from './live.js';
import { createAndroidEmulatorService } from './emulator.js';

/** Session-only host ADB access, scoped like Tasks; no screenshots are persisted. */
export function registerAndroidRoutes(app, { service = createAndroidService(), emulatorService = createAndroidEmulatorService(), readSettings = loadSettings, liveService = createAndroidLiveService() } = {}) {
  const access = [requireAuth, (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'forbidden' });
    if (req.method !== 'GET' && !verifyCsrfToken(req)) return res.status(403).json({ ok: false, error: 'csrf-required' });
    next();
  }, workspaceScopeMiddleware({ loadSettings: readSettings })];
  const handle = (fn) => async (req, res) => {
    try { await fn(req, res); }
    catch (err) { res.status(err.status || 502).json({ ok: false, error: err.code || 'android-failed' }); }
  };
  const liveAccess = [...access, (req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (!isBrowserOwnerSessionActive(getSessionIdFromRequest(req))) return res.status(403).json({ ok: false, error: 'forbidden' });
    next();
  }];
  const live = (name, fn) => app.post(`/api/devices/android/live/${name}`, ...liveAccess, handle((req, res) => fn(req, res, getSessionIdFromRequest(req))));
  live('start', async (req, res, owner) => res.json({ ok: true, ...await liveService.start(owner, req.body?.serial, req.body?.quality) }));
  live('frame', async (req, res, owner) => {
    const frame = await liveService.frame(owner, req.body?.id);
    res.setHeader('X-Android-Width', String(frame.width));
    res.setHeader('X-Android-Height', String(frame.height));
    res.setHeader('X-Android-Orientation', frame.orientation);
    if (!frame.jpeg) return res.status(204).end();
    res.type('jpeg').send(frame.jpeg);
  });
  live('control', async (req, res, owner) => { await liveService.control(owner, req.body?.id, req.body?.enabled); res.json({ ok: true }); });
  live('input', async (req, res, owner) => { await liveService.input(owner, req.body?.id, req.body?.event); res.json({ ok: true }); });
  live('stop', (req, res, owner) => { liveService.stop(owner, req.body?.id); res.json({ ok: true }); });
  app.get('/api/devices/android/emulator/status', ...access, handle(async (_req, res) => res.json({ ok: true, ...await emulatorService.status() })));
  app.post('/api/devices/android/emulator/start', ...access, handle(async (req, res) => res.status(202).json({ ok: true, ...await emulatorService.start(req.body?.avd) })));
  app.post('/api/devices/android/emulator/stop', ...access, handle(async (req, res) => res.json({ ok: true, ...await emulatorService.stop(req.body?.serial) })));
  app.get('/api/devices/android/active', ...access, handle(async (_req, res) => res.json({ ok: true, devices: await service.list() })));
  app.post('/api/devices/android/screenshot', ...access, handle(async (req, res) => {
    const bytes = await service.screenshot(req.body?.serial);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.type('png').send(bytes);
  }));
}

import { requireAuth, getSessionIdFromRequest, isBrowserOwnerSessionActive } from '../auth.js';
import { fileURLToPath } from 'node:url';
import { getDesktopService } from './service.js';
import { forgetSecureStatus, getSecureInstaller, setSecureEnabled } from './secure.js';
import { getDesktopUnlockRequests } from './unlock-request.js';

/** Host-wide access is limited to a real signed-in browser owner, including CSRF checks. */
export function registerDesktopRoutes(app, { service = getDesktopService(), secureInstaller = getSecureInstaller, secureSwitch = setSecureEnabled, unlockRequests = getDesktopUnlockRequests } = {}) {
  const access = [requireAuth, (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.widgetAccess || req.mcpIntegration || !isBrowserOwnerSessionActive(getSessionIdFromRequest(req))) return res.status(403).json({ error: 'forbidden' });
    next();
  }];
  const route = (fn) => async (req, res) => {
    try { await fn(req, res, getSessionIdFromRequest(req)); }
    catch (err) {
      const code = err.code || (err.type === 'entity.too.large' ? 'invalid-input' : 'desktop-failed');
      res.status(err.status || 502).json({ error: typeof code === 'string' ? code : 'desktop-failed' });
    }
  };
  const windowsOnly = (fn) => route((req, res, owner) => {
    if (service.status(owner).platform === 'linux') { res.status(400).json({ error: 'windows-only' }); return; }
    return fn(req, res, owner);
  });
  app.get('/api/desktop/virtual/setup', ...access, windowsOnly((_req, res) => res.download(fileURLToPath(new URL('../../scripts/windows/install-cretli-display.ps1', import.meta.url)), 'install-cretli-display.ps1')));
  app.get('/api/desktop/status', ...access, route((_req, res, owner) => res.json(service.status(owner))));
  app.post('/api/desktop/start', ...access, route(async (req, res, owner) => res.json(await service.start(owner, { client: req.body?.client, resume: req.body?.resume, hideCursor: req.body?.hideCursor, keepAwake: req.body?.keepAwake !== false }))));
  app.post('/api/desktop/virtual/install', ...access, windowsOnly(async (req, res) => res.json(await service.installVirtual(req.body?.width, req.body?.height))));
  app.post('/api/desktop/displays', ...access, route(async (req, res, owner) => res.json(await service.displays(owner, req.body?.id))));
  app.post('/api/desktop/display', ...access, route(async (req, res, owner) => res.json(await service.configureDisplay(owner, req.body?.id, req.body?.selection))));
  app.post('/api/desktop/monitor', ...access, route(async (req, res, owner) => res.json(await service.selectMonitor(owner, req.body?.id, req.body?.monitor))));
  app.post('/api/desktop/display/restore', ...access, route(async (req, res, owner) => res.json(await service.restoreDisplay(owner, req.body?.id))));
  app.post('/api/desktop/frame', ...access, route(async (req, res, owner) => {
    const frame = await service.frame(owner, req.body?.id, req.body);
    for (const axis of ['X', 'Y']) {
      const value = frame[`cursor${axis}`];
      if (Number.isFinite(value) && value >= 0 && value <= 1) res.setHeader(`X-Desktop-Cursor-${axis}`, String(value));
    }
    // 204: the screen did not change since the previous frame of this session.
    if (!frame.jpeg) { res.status(204).end(); return; }
    res.type('jpeg').send(frame.jpeg);
  }));
  app.post('/api/desktop/control', ...access, route(async (req, res, owner) => { await service.control(owner, req.body?.id, req.body?.enabled); res.json({ ok: true }); }));
  app.post('/api/desktop/input', ...access, route(async (req, res, owner) => { await service.input(owner, req.body?.id, req.body?.event); res.json({ ok: true }); }));
  app.post('/api/desktop/keepalive', ...access, route(async (req, res, owner) => res.json(await service.keepalive(owner, req.body?.id, { background: req.body?.background === true, minutes: Number(req.body?.minutes) }))));
  app.post('/api/desktop/clipboard', ...access, route(async (req, res, owner) => { await service.clipboardSet(owner, req.body?.id, req.body?.text, req.body?.paste === true); res.json({ ok: true }); }));
  app.post('/api/desktop/clipboard/read', ...access, route(async (req, res, owner) => res.json(await service.clipboardGet(owner, req.body?.id))));
  // Secure desktop service: the elevated installer runs only after a UAC confirmation on the PC; the
  // client picks the action from a fixed list and never supplies a path or argument.
  app.get('/api/desktop/secure', ...access, windowsOnly((_req, res) => res.json({ ...secureInstaller().describe(), ...secureInstaller().progress() })));
  app.post('/api/desktop/secure/install', ...access, windowsOnly(async (req, res, owner) => {
    const status = service.status(owner);
    if (!status.enabled || !status.supported) { res.status(403).json({ error: 'desktop-disabled' }); return; }
    const result = await secureInstaller().execute(String(req.body?.action || ''));
    forgetSecureStatus();
    res.status(result.status).json(result);
  }));
  // Cretli-side switch: off means Cretli no longer presents its token, so the service runs nothing.
  app.post('/api/desktop/secure/enabled', ...access, windowsOnly((req, res, owner) => {
    if (typeof req.body?.enabled !== 'boolean') { res.status(400).json({ error: 'invalid-input' }); return; }
    if (!secureSwitch(req.body.enabled)) { res.status(409).json({ error: 'secure-not-installed' }); return; }
    res.json({ ok: true, secure: service.status(owner).secure });
  }));
  // Linux only: the owner signs the exact unlock command on a Cretli Admin card shown in the given chat.
  app.post('/api/desktop/unlock', ...access, route(async (req, res, owner) => {
    const status = service.status(owner);
    if (status.platform !== 'linux') { res.status(400).json({ error: 'linux-only' }); return; }
    if (!status.enabled || !status.supported) { res.status(403).json({ error: 'desktop-disabled' }); return; }
    res.json(await unlockRequests().request(req.body?.chatId));
  }));
  app.post('/api/desktop/stop', ...access, route((req, res, owner) => { service.stop(owner, req.body?.id); res.json({ ok: true }); }));
  return service;
}

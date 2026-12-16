import { getSessionIdFromRequest, isBrowserOwnerSessionActive } from '../auth.js';
import { createProjectModuleService } from '../projects/module-service.js';
import { getAppsService } from '../apps/runtime.js';
import { createWebPreviewService } from '../apps/web-preview.js';

/**
 * Register authenticated Web preview leases after the Apps runtime is configured.
 * @param {import('express').Express} app
 * @param {{ modules?: ReturnType<typeof createProjectModuleService>, previews?: ReturnType<typeof createWebPreviewService>,
 * apps?: ReturnType<typeof getAppsService>, browserManager?: import('../browser/session-manager.js').BrowserSessionManager }} [options]
 */
export function registerWebPreviewRoutes(app, { modules, previews, apps, browserManager } = {}) {
  const moduleService = modules || createProjectModuleService();
  const projectIds = new Set();
  const previewService = previews || createWebPreviewService({
    apps: apps || getAppsService(), isOwnerActive: isBrowserOwnerSessionActive,
    protectedApps: (dir) => moduleService.getWebApiAppIds?.(dir) || [...projectIds].flatMap(id => moduleService.getModules(id).manifest.modules
      .filter(module => module.repoFolder === dir).flatMap(module => [module.web?.apiAppId]).filter(Boolean)),
    isTabActive: (binding, owner) => {
      const session = browserManager?.sessions.get(binding.sessionId);
      return Boolean(session && session.ownerSessionId === owner && session.tabs.has(binding.tabId));
    },
  });
  const session = (req) => {
    const id = getSessionIdFromRequest(req) || '';
    return isBrowserOwnerSessionActive(id) ? id : '';
  };
  const respond = (res, result) => res.status(result.ok ? 200 : (result.status || 500)).json(result);
  const guard = (req, res, next) => {
    if (req.widgetAccess || req.mcpIntegration || !session(req)) return res.status(403).json({ ok: false, error: 'sessionRequired' });
    next();
  };
  app.post('/api/projects/:id/modules/:moduleId/web/previews', guard, async (req, res) => {
    try {
      const { manifest } = moduleService.getModules(req.params.id);
      projectIds.add(req.params.id);
      const module = manifest.modules.find((item) => item.id === req.params.moduleId);
      if (!module?.web) return respond(res, { ok: false, status: 404, error: 'web-profile-not-found' });
      respond(res, await previewService.acquire({ dir: module.repoFolder, moduleId: module.id, web: module.web, owner: session(req), route: req.body?.route }));
    } catch (error) {
      respond(res, { ok: false, status: error?.status || 503, error: error?.code || 'web-preview-unavailable' });
    }
  });
  app.get('/api/web/previews/:leaseId', guard, async (req, res) => {
    try { respond(res, await previewService.status(req.params.leaseId, session(req))); }
    catch { respond(res, { ok: false, status: 503, error: 'web-preview-unavailable' }); }
  });
  app.post('/api/web/previews/:leaseId/binding', guard, async (req, res) => {
    try { respond(res, await previewService.bind(req.params.leaseId, session(req), req.body)); }
    catch { respond(res, { ok: false, status: 503, error: 'web-preview-unavailable' }); }
  });
  app.delete('/api/web/previews/:leaseId', guard, async (req, res) => {
    try { respond(res, await previewService.release(req.params.leaseId, session(req))); }
    catch { respond(res, { ok: false, status: 503, error: 'web-preview-unavailable' }); }
  });
  return previewService;
}

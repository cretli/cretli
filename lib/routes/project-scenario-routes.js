import { getSessionIdFromRequest, isBrowserOwnerSessionActive } from '../auth.js';
import { createProjectModuleService } from '../projects/module-service.js';
import { createProjectScenarioService } from '../projects/scenario-service.js';
import { getAppsService } from '../apps/runtime.js';

/** Mount after the shared auth/CSRF gate and Apps runtime initialization. */
export function registerProjectScenarioRoutes(app, { modules = createProjectModuleService(), apps = getAppsService() } = {}) {
  const service = createProjectScenarioService({ modules, apps });
  app.post('/api/projects/:id/scenarios/:scenarioId/run', async (req, res) => {
    if (req.widgetAccess || req.mcpIntegration || !isBrowserOwnerSessionActive(getSessionIdFromRequest(req) || '')) return res.status(403).json({ ok: false, error: 'sessionRequired' });
    // Only the persisted scenario is executable; request bodies cannot override scope or mode.
    if (Object.keys(req.body || {}).length || Object.keys(req.query || {}).length) return res.status(400).json({ ok: false, error: 'scenario-overrides-forbidden' });
    const controller = new AbortController();
    const cancel = () => { if (!res.writableEnded) controller.abort(); };
    res.on('close', cancel);
    try {
      const result = await service.run(req.params.id, req.params.scenarioId, { signal: controller.signal });
      res.status(result.ok ? 200 : (result.status || 503)).json(result);
    } catch (error) { res.status(error.status || 503).json({ ok: false, error: error.code || 'scenario-unavailable' }); }
    finally { res.off('close', cancel); }
  });
  return service;
}

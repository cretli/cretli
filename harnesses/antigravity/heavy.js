import { antigravityLogin, registerAntigravityLoginRoutes } from './antigravity-login.js';
import { handleAntigravityAgentWebSocket, disposeAntigravityRoom, getAntigravityRoomDiag, syncAntigravityRoomModelFromChat } from './antigravity-agent-ws.js';
import { readAntigravityContextUsage } from './antigravity-context-usage.js';
import { getAntigravityPlanLimits, refreshAntigravityPlanLimits } from './antigravity-plan-limits.js';
import { isAntigravityCliFound, fallbackCatalog, getAntigravityModelsCached, normalizeAntigravityEnabledModels } from './antigravity-config.js';
import { loadSettings } from '../../lib/persist/settings.js';
import { registerAntigravityInstallRoute } from './antigravity-install.js';

export default {
  provider: {
    handler: handleAntigravityAgentWebSocket, handlerLabel: 'Antigravity agent handler',
    room: { dispose: disposeAntigravityRoom, getDiag: getAntigravityRoomDiag, syncModel: syncAntigravityRoomModelFromChat, readContextUsage: readAntigravityContextUsage, refreshPlanLimits: refreshAntigravityPlanLimits },
    checkCreateReady: async () => isAntigravityCliFound() ? null : 'Install Antigravity CLI (agy), then sign in in Settings → Harness → Antigravity. Configure ANTIGRAVITY_BIN if needed.',
    chatTitlePrefix: 'Antigravity', historyStatusTail: true,
    processLifecycle: { id: 'antigravity', label: 'Antigravity login', beginStop: () => antigravityLogin.cancel(antigravityLogin.state().attemptId) },
    registerRoutes(app) {
      registerAntigravityLoginRoutes(app);
      registerAntigravityInstallRoute(app);
      app.get('/api/antigravity/status', (_req, res) => {
        const cliFound = isAntigravityCliFound();
        res.json({ ok: true, ready: cliFound, cliFound, authentication: 'checked_on_session_start' });
      });
      app.get('/api/antigravity/plan-limits', async (_req, res) => {
        // Wait briefly for a fresh `agy /usage` read; a slow CLI still answers from stored readings.
        let timer;
        await Promise.race([
          refreshAntigravityPlanLimits().catch(() => null),
          new Promise((resolve) => { timer = setTimeout(resolve, 3000); }),
        ]).finally(() => clearTimeout(timer));
        res.json({ ok: true, ...getAntigravityPlanLimits() });
      });
      app.get('/api/antigravity/models', async (_req, res) => {
        const chatEnabledModels = normalizeAntigravityEnabledModels(loadSettings().antigravityChatEnabledModels);
        try {
          res.json({ ok: true, ...await getAntigravityModelsCached(), chatEnabledModels });
        } catch {
          const catalog = fallbackCatalog();
          res.json({ ok: true, models: catalog.map((row) => ({ id: row.value, name: row.label })), catalog, modelsSource: 'fallback', chatEnabledModels });
        }
      });
    },
  },
};

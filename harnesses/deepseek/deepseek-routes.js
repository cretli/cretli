/**
 * DeepSeek Harness HTTP routes — health and model catalog.
 */

import { getDeepSeekApiKeyMetaForClient } from './deepseek-api-key.js';
import { isDeepSeekCliFound, resolveDeepSeekCli } from './deepseek-cli.js';
import { isDeepSeekSdkAvailable } from './deepseek-sdk.js';
import {
  getDeepSeekChatEnabledModels,
  listDeepSeekModels,
  resolveDefaultDeepSeekModel,
} from './deepseek-models.js';

/**
 * @param {import('express').Express} app
 */
export function registerDeepSeekRoutes(app) {
  app.get('/api/deepseek/status', async (_req, res) => {
    try {
      const sdkAvailable = await isDeepSeekSdkAvailable();
      const cliFound = isDeepSeekCliFound();
      const keyMeta = getDeepSeekApiKeyMetaForClient();
      const ready = sdkAvailable && cliFound && keyMeta.deepseekApiKeyEffective;
      return res.json({
        ok: true,
        ready,
        sdkAvailable,
        cliFound,
        cliPath: resolveDeepSeekCli(),
        defaultModel: resolveDefaultDeepSeekModel(),
        ...keyMeta,
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.get('/api/deepseek/models', async (req, res) => {
    try {
      const listed = await listDeepSeekModels({ refresh: req.query?.refresh === '1' });
      const chatEnabledModels = getDeepSeekChatEnabledModels();
      return res.json({
        ok: true,
        models: listed.models,
        catalog: listed.catalog,
        chatEnabledModels,
        defaultModel: listed.defaultModel,
        ...(req.query?.refresh === '1' ? { refreshRequested: true } : {}),
        modelsSource: listed.modelsSource,
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });
}

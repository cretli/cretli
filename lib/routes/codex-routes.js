import { getSessionIdFromRequest } from '../auth.js';
import { resolveCodexProfileContext, assertCodexProfileLive, getCodexProfileCapabilities, hasCodexProfileCredentials, logoutCodexProfile, withCodexProfileRun, buildCodexProfileEnv, CODEX_API_PROFILE_METHOD } from '../codex/codex-profile.ts';
import { createCodexProfileLoginManager } from '../codex/codex-profile-login.ts';
import { runCodexCatalogProbe } from '../codex/codex-models-refresh.ts';
import { isIntegrationProfilesEnabled } from '../integration-profiles/contract.js';
/**
 * Codex SDK HTTP routes — health, model catalog, ChatGPT device login.
 */

import { getCodexPlanLimits } from '../codex/codex-plan-limits.ts';
import { normalizeChatEnabledModels } from '../model-catalog.js';
import { getCodexAuthMode } from '../codex/codex-auth-mode.ts';
import { getCodexApiKeyMetaForClient } from '../codex/codex-api-key.ts';
import { getCodexChatGptAuthMetaForClient } from '../codex/codex-chatgpt-auth.ts';
import { hasCodexCredentials } from '../codex/codex-credentials.ts';
import {
  cancelCodexDeviceLogin,
  getCodexLoginState,
  logoutCodexChatGpt,
  startCodexDeviceLogin,
} from '../codex/codex-device-login.ts';
import { isCodexCliFound, resolveCodexCli, getCodexCliMissingHint } from '../codex/codex-cli.ts';
import { isCodexSdkAvailable } from '../codex/codex-sdk.ts';
import {
  listCodexModels,
  resolveDefaultCodexModel,
} from '../codex/codex-models.ts';
import { loadSettings } from '../persist/settings.js';

/**
 * @param {import('express').Express} app
 */
export function registerCodexRoutes(app) {
  app.get('/api/codex/plan-limits', async (req, res) => {
    if (await handleProfileCodexRequest(req, res, 'limits')) return;
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'Forbidden' });
    return res.json({ ok: true, ...(await getCodexPlanLimits()) });
  });

  app.get('/api/codex/status', async (req, res) => {
    if (await handleProfileCodexRequest(req, res, 'status')) return;
    try {
      const sdkAvailable = await isCodexSdkAvailable();
      const cliFound = isCodexCliFound();
      const keyMeta = getCodexApiKeyMetaForClient();
      const chatgptMeta = getCodexChatGptAuthMetaForClient();
      const authMode = getCodexAuthMode();
      const ready = sdkAvailable && cliFound && hasCodexCredentials();
      return res.json({
        ok: true,
        ready,
        sdkAvailable,
        cliFound,
        cliPath: resolveCodexCli(),
        cliHint: cliFound ? '' : getCodexCliMissingHint(),
        defaultModel: resolveDefaultCodexModel(),
        codexAuthMode: authMode,
        login: getCodexLoginState(),
        ...keyMeta,
        ...chatgptMeta,
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.get('/api/codex/models', async (req, res) => {
    if (await handleProfileCodexRequest(req, res, 'models')) return;
    try {
      const refresh = String(req.query.refresh || '') === '1';
      const listed = await listCodexModels({ refresh });
      const chatEnabledModels = normalizeChatEnabledModels(loadSettings().codexChatEnabledModels);
      return res.json({
        ok: true,
        models: listed.models,
        catalog: listed.catalog,
        chatEnabledModels,
        defaultModel: listed.defaultModel,
        modelsSource: listed.modelsSource,
        reloginHint: listed.reloginHint === true,
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/codex/login/start', async (req, res) => {
    if (await handleProfileCodexRequest(req, res, 'start')) return;
    const started = startCodexDeviceLogin();
    if (!started.ok) {
      return res.status(503).json({ ok: false, error: started.error || 'Unable to start Codex login.' });
    }
    return res.json({ ok: true, login: getCodexLoginState() });
  });

  app.get('/api/codex/login/status', async (req, res) => {
    if (await handleProfileCodexRequest(req, res, 'login-status')) return;
    return res.json({
      ok: true,
      login: getCodexLoginState(),
      ...getCodexChatGptAuthMetaForClient(),
      ready: hasCodexCredentials(),
    });
  });

  app.post('/api/codex/login/cancel', async (req, res) => {
    if (await handleProfileCodexRequest(req, res, 'cancel')) return;
    cancelCodexDeviceLogin();
    return res.json({ ok: true, login: getCodexLoginState() });
  });

  app.post('/api/codex/logout', async (req, res) => {
    if (await handleProfileCodexRequest(req, res, 'logout')) return;
    const result = logoutCodexChatGpt();
    if (!result.ok) {
      return res.status(500).json({ ok: false, error: result.error || 'Logout failed.' });
    }
    return res.json({
      ok: true,
      ...getCodexChatGptAuthMetaForClient(),
      login: getCodexLoginState(),
    });
  });
}

const profileLogin = createCodexProfileLoginManager({
  resolve: ctx => resolveCodexProfileContext({ credentialProfileId: ctx.profileId, credentialProfileGeneration: ctx.generation }),
});
/** All profile routes consume the supplied generation; never fall back to legacy auth. */
async function handleProfileCodexRequest(req, res, operation) {
  const query = req.query || {};
  const body = req.body || {};
  const hasBodyId = Object.hasOwn(body, 'credentialProfileId');
  const hasQueryId = Object.hasOwn(query, 'credentialProfileId');
  const hasBodyGeneration = Object.hasOwn(body, 'credentialProfileGeneration');
  const hasQueryGeneration = Object.hasOwn(query, 'credentialProfileGeneration');
  if (!hasBodyId && !hasQueryId && !hasBodyGeneration && !hasQueryGeneration) return false;
  if (req.widgetAccess || req.mcpIntegration) {
    res.status(403).json({ ok: false, error: 'Forbidden' });
    return true;
  }
  if (hasBodyId && hasQueryId && body.credentialProfileId !== query.credentialProfileId) {
    res.status(409).json({ ok: false, error: 'profile_pin_conflict' });
    return true;
  }
  const id = hasBodyId ? body.credentialProfileId : query.credentialProfileId;
  if (typeof id !== 'string' || !id.trim()) {
    res.status(409).json({ ok: false, error: 'profile_id_required' });
    return true;
  }
  const hasGeneration = hasBodyGeneration || hasQueryGeneration;
  if (hasBodyGeneration && hasQueryGeneration && String(body.credentialProfileGeneration) !== String(query.credentialProfileGeneration)) {
    res.status(409).json({ ok: false, error: 'profile_pin_conflict' });
    return true;
  }
  const generation = hasBodyGeneration ? body.credentialProfileGeneration : query.credentialProfileGeneration;
  if (!hasGeneration && id === 'legacy:codex') return false;
  if (!hasGeneration || generation == null || String(generation).trim() === '') {
    res.status(409).json({ ok: false, error: 'profile_generation_required' });
    return true;
  }
  if (!Number.isSafeInteger(Number(generation)) || Number(generation) < 1) {
    res.status(409).json({ ok: false, error: 'profile_generation_invalid' });
    return true;
  }
  if (!isIntegrationProfilesEnabled() && String(id) !== 'legacy:codex') {
    res.status(409).json({ ok: false, error: 'integration_profiles_disabled' });
    return true;
  }
  try {
    const ctx = resolveCodexProfileContext({ credentialProfileId: id, credentialProfileGeneration: generation });
    if (ctx.legacy) return false;
    const capabilities = getCodexProfileCapabilities(ctx);
    const owner = String(getSessionIdFromRequest(req) || req.get?.('x-cretli-client-id') || 'local').slice(0, 200);
    const attemptId = String(body.attemptId ?? query.attemptId ?? '');
    if (operation === 'status') {
      res.json({ ok: true, credentialProfileId: ctx.profileId, credentialProfileGeneration: ctx.generation, capabilities,
        ready: capabilities.status && hasCodexProfileCredentials(ctx), codexAuthMode: ctx.authMethod === CODEX_API_PROFILE_METHOD ? 'api-key' : 'chatgpt' });
    } else if (operation === 'start') {
      res.json({ ok: true, login: profileLogin.start(ctx, owner, body.apiKey) });
    } else if (operation === 'login-status') {
      assertCodexProfileLive(ctx);
      res.json({ ok: true, login: profileLogin.status(ctx, owner, attemptId), ready: hasCodexProfileCredentials(ctx) });
    } else if (operation === 'cancel') {
      res.json({ ok: true, login: profileLogin.cancel(ctx, owner, attemptId) });
    } else if (operation === 'logout') {
      profileLogin.cancelProfile(ctx);
      res.json(logoutCodexProfile(ctx));
    } else if (operation === 'models') {
      const listed = await withCodexProfileRun(ctx, async () => {
        const env = buildCodexProfileEnv(process.env, ctx);
        const result = await listCodexModels({ refresh: String(query.refresh || '') === '1', homeDir: ctx.homeDir,
          authMode: ctx.authMethod === CODEX_API_PROFILE_METHOD ? 'api-key' : 'chatgpt',
          runProbe: opts => runCodexCatalogProbe({ ...opts, env }),
        });
        assertCodexProfileLive(ctx);
        return result;
      });
      res.json({ ok: true, ...listed, chatEnabledModels: normalizeChatEnabledModels(loadSettings().codexChatEnabledModels) });
    } else if (operation === 'limits') {
      // A managed account is "unknown" (never the host account's quota); the reader decides.
      res.json({ ok: true, ...(await getCodexPlanLimits({ credentialProfile: { credentialProfileId: ctx.profileId, credentialProfileGeneration: ctx.generation } })) });
    } else {
      throw Object.assign(new Error('codex_profile_limits_unavailable'), { code: 'codex_profile_limits_unavailable' });
    }
  } catch (error) { res.status(['forbidden', 'login_attempt_owner_mismatch', 'login_attempt_profile_mismatch'].includes(error.code) ? 403 : error.code === 'login_attempt_unknown' ? 404 : 409).json({ ok: false, error: error.code || 'codex_profile_error' }); }
  return true;
}

/**
 * Claude Agent SDK HTTP routes — health and model catalog.
 */

import { normalizeChatEnabledModels } from '../model-catalog.js';
import { getClaudeApiKeyMetaForClient, isClaudeHarnessConfigured } from '../claude/claude-api-key.ts';
import { getClaudeAuthMode } from '../claude/claude-auth-mode.ts';
import { hasClaudeSubscriptionAuth } from '../claude/claude-subscription.ts';
import {
  cancelClaudePlanLogin,
  completeClaudePlanLogin,
  getClaudePlanLoginState,
  startClaudePlanLogin,
} from '../claude/claude-plan-login.ts';
import { isClaudeSdkAvailable } from '../claude/claude-sdk.ts';
import {
  listClaudeModels,
  resolveDefaultClaudeModel,
} from '../claude/claude-models.ts';
import { loadSettings } from '../persist/settings.js';
import { getChatByIdAsync } from '../persist/chats-persist.js';
import { getClaudePlanLimits } from '../claude/claude-plan-limits.ts';
import { getClaudeRoomQuery } from '../claude/claude-agent-ws.ts';
import {
  claudeProfileRefOf,
  getClaudeProfileCapabilities,
  logoutClaudeProfile,
  readClaudeProfileStatus,
  resolveClaudeProfileContext,
  resolveClaudeProfileContextById,
} from '../claude/claude-profile.ts';
import { isIntegrationProfilesEnabled, isLegacyProfileId } from '../integration-profiles/contract.js';
import { explicitProfileSelection } from '../integration-profiles/read-context.js';
import { createClaudeProfileLoginManager } from '../claude/claude-profile-login.ts';
import { createOfficialClaudeLoginClient } from '../claude/claude-profile-login-client.ts';

const PROFILE_ERROR_STATUS = {
  profile_generation_required: 409, profile_selector_invalid: 400, profile_selector_incomplete: 400, profile_selector_conflict: 400, integration_profiles_disabled: 409,
  profile_unavailable: 404, claude_profile_capability_unverified: 409, login_attempt_unknown: 404,
  login_attempt_owner_mismatch: 403, login_attempt_profile_mismatch: 403,
};

/** Owner of a login attempt: the browser client that started it ('local' without a client id). */
function loginOwnerOf(req) {
  return String(req.get?.('x-cretli-client-id') || 'local').trim().slice(0, 80) || 'local';
}

/**
 * Account-level profile selector of a request. An absent id (or the explicit legacy id) means the
 * legacy flow, unchanged. An explicit managed id is never silently downgraded to the host account:
 * with the rollout gate off it is refused, and a mutating call must name the current generation.
 * @param {import('express').Request} req
 * @param {{ mutating?: boolean }} [options]
 * @returns {import('../claude/claude-profile.ts').ClaudeProfileContext}
 */
function profileCtxOf(req, options = {}) {
  const selector = claudeSelectorOf(req);
  const id = selector?.id || '';
  if (id && !isLegacyProfileId(id) && !isIntegrationProfilesEnabled()) throw Object.assign(new Error('integration_profiles_disabled'), { code: 'integration_profiles_disabled' });
  const ctx = resolveClaudeProfileContextById(id);
  const generation = selector?.generation;
  if (!ctx.legacy) {
    if (options.mutating && generation === undefined) throw Object.assign(new Error('profile_generation_required'), { code: 'profile_generation_required' });
    if (generation !== undefined && generation !== ctx.generation) throw Object.assign(new Error('profile_identity_generation_stale'), { code: 'profile_identity_generation_stale' });
  }
  return ctx;
}

/**
 * Strict selector of a request: body and query must agree, values must be a non-empty string id
 * and a positive integer generation (no arrays, null or coercion), and a generation never stands
 * alone. Returns null only when no selector field is present at all (the legacy flow).
 * @param {import('express').Request} req
 * @returns {{ id: string, generation: number | undefined } | null}
 */
function claudeSelectorOf(req) {
  const parsed = [];
  for (const source of [req.body, req.query]) {
    if (!source || typeof source !== 'object') continue;
    // Validate each raw source on its own: an equivalent array or a duplicate can never hide behind
    // the other source's valid value.
    let selection;
    try {
      selection = explicitProfileSelection(source);
    } catch (error) {
      throw Object.assign(new Error(error.code), { code: error.code });
    }
    if (selection) parsed.push(selection);
  }
  if (parsed.length === 2 && (parsed[0].id !== parsed[1].id || parsed[0].generation !== parsed[1].generation)) {
    // Body and query must describe the same selection, field by field; a half-present side conflicts.
    throw Object.assign(new Error('profile_selector_conflict'), { code: 'profile_selector_conflict' });
  }
  return parsed[0] || null;
}

function profileError(res, error) {
  const code = String(error?.code || 'claude_profile_error');
  return res.status(PROFILE_ERROR_STATUS[code] || (code.startsWith('login_') || code.startsWith('integration_profiles_') || code.startsWith('profile_') || code.startsWith('claude_profile_') ? 409 : 500)).json({ ok: false, error: code });
}

/**
 * @param {import('express').Express} app
 */
export function registerClaudeRoutes(app, ctx = {}) {
  // One manager for the process: attempts are keyed by profile generation, so profiles never share state.
  const profileLogins = ctx.profileLogins || createClaudeProfileLoginManager({
    createClient: (profileCtx) => createOfficialClaudeLoginClient({ ctx: profileCtx }),
    resolve: (c) => resolveClaudeProfileContext({ credentialProfileId: c.profileId, credentialProfileGeneration: c.generation }),
  });
  // Plan quotas; a chat id lets the read go through that chat's live session.
  app.get('/api/claude/plan-limits', async (req, res) => {
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'Forbidden' });
    try {
      const chatId = String(req.query?.chatId || req.body?.chatId || '').trim();
      const chat = chatId ? await getChatByIdAsync(chatId) : null;
      if (chatId && !chat) throw Object.assign(new Error('profile_chat_unavailable'), { code: 'profile_chat_unavailable' });
      const selector = claudeSelectorOf(req);
      const profile = chat ? resolveClaudeProfileContext(claudeProfileRefOf(chat)) : profileCtxOf(req);
      if (selector && selector.id !== profile.profileId) throw Object.assign(new Error('profile_resume_mismatch'), { code: 'profile_resume_mismatch' });
      if (selector?.generation !== undefined && selector.generation !== profile.generation) throw Object.assign(new Error('profile_identity_generation_stale'), { code: 'profile_identity_generation_stale' });
      const query = chat?.cursorSessionId ? getClaudeRoomQuery(chat.cursorSessionId) : null;
      return res.json({ ok: true, ...(await getClaudePlanLimits({ dataDir: ctx.dataDir, query, allowEphemeral: true, credentialProfile: { credentialProfileId: profile.profileId, credentialProfileGeneration: profile.generation } })) });
    } catch (error) { return profileError(res, error); }
  });

  app.get('/api/claude/status', async (req, res) => {
    try {
      const profile = profileCtxOf(req);
      if (!profile.legacy) {
        // A profile answers only from its own directory: never the host login, API key or provider env.
        const status = readClaudeProfileStatus(profile);
        const sdkAvailable = await isClaudeSdkAvailable();
        return res.json({
          ok: true, sdkAvailable, ready: status.signedIn && sdkAvailable, credentialsConfigured: status.signedIn, credentialProfileId: profile.profileId,
          credentialProfileGeneration: profile.generation, claudeSubscriptionSignedIn: status.signedIn,
          capabilities: getClaudeProfileCapabilities(), login: profileLogins.state({ ctx: profile, owner: loginOwnerOf(req) }),
        });
      }
      const sdkAvailable = await isClaudeSdkAvailable();
      const keyMeta = getClaudeApiKeyMetaForClient();
      const credentialsConfigured = isClaudeHarnessConfigured();
      const claudeAuthMode = getClaudeAuthMode();
      const claudeSubscriptionSignedIn = claudeAuthMode === 'subscription'
        && hasClaudeSubscriptionAuth();
      const ready = sdkAvailable && credentialsConfigured;
      return res.json({
        ok: true,
        ready,
        sdkAvailable,
        credentialsConfigured,
        claudeAuthMode,
        claudeSubscriptionSignedIn,
        login: getClaudePlanLoginState(),
        defaultModel: resolveDefaultClaudeModel(),
        ...keyMeta,
      });
    } catch (err) {
      if (err?.code) return profileError(res, err);
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.get('/api/claude/models', async (req, res) => {
    try {
      const profile = profileCtxOf(req);
      const listed = await listClaudeModels(profile.legacy ? {} : { credentialProfile: { credentialProfileId: profile.profileId, credentialProfileGeneration: profile.generation } });
      const chatEnabledModels = normalizeChatEnabledModels(loadSettings().claudeChatEnabledModels);
      return res.json({
        ok: true,
        models: listed.models,
        catalog: listed.catalog,
        chatEnabledModels,
        defaultModel: listed.defaultModel,
        modelsSource: listed.modelsSource,
      });
    } catch (err) {
      if (err?.code) return profileError(res, err);
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/claude/login/start', async (req, res) => {
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'Forbidden' });
    try {
      const profile = profileCtxOf(req, { mutating: true });
      if (!profile.legacy) {
        const login = await profileLogins.start({ ctx: profile, owner: loginOwnerOf(req) });
        return res.json({ ok: true, login });
      }
    } catch (error) { return profileError(res, error); }
    const started = startClaudePlanLogin();
    return res.json({ ok: true, login: started.login });
  });

  app.post('/api/claude/login/complete', async (req, res) => {
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'Forbidden' });
    try {
      const profile = profileCtxOf(req, { mutating: true });
      if (!profile.legacy) {
        const login = await profileLogins.complete({ ctx: profile, owner: loginOwnerOf(req), attemptId: req.body?.attemptId, code: req.body?.code });
        return res.json({ ok: true, login, credentialProfileId: profile.profileId, claudeSubscriptionSignedIn: true });
      }
    } catch (error) { return profileError(res, error); }
    /** @type {Record<string, any>} */
    const result = await completeClaudePlanLogin(req.body?.code);
    if (!result.ok) {
      return res.status(400).json({ ok: false, error: result.error, login: result.login });
    }
    return res.json({
      ok: true,
      login: result.login,
      claudeAuthMode: 'subscription',
      claudeSubscriptionSignedIn: true,
    });
  });

  app.post('/api/claude/login/cancel', (req, res) => {
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'Forbidden' });
    try {
      const profile = profileCtxOf(req, { mutating: true });
      if (!profile.legacy) return res.json({ ok: true, login: profileLogins.cancel({ ctx: profile, owner: loginOwnerOf(req), attemptId: req.body?.attemptId }) });
    } catch (error) { return profileError(res, error); }
    const cancelled = cancelClaudePlanLogin();
    return res.json({ ok: true, login: cancelled.login });
  });

  // Profile-only: removes that profile generation's login and its in-flight attempts. Legacy has no logout here.
  app.post('/api/claude/login/logout', (req, res) => {
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'Forbidden' });
    try {
      const profile = profileCtxOf(req, { mutating: true });
      if (profile.legacy) return res.status(400).json({ ok: false, error: 'claude_profile_required' });
      profileLogins.cancelProfile(profile);
      return res.json({ ok: true, ...logoutClaudeProfile(profile) });
    } catch (error) { return profileError(res, error); }
  });

}

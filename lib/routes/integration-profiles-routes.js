/**
 * Account (credential profile) management routes.
 *
 * Authorization is Cretli's existing HTTP model: the global session/CSRF/origin
 * middleware runs before these handlers, widget and MCP integration tokens are
 * refused here, and there is no per-user role. Sign-in, status, cancel and
 * logout of one account stay on the harness routes (`/api/claude/login/*`,
 * `/api/codex/login/*`), which validate profile, generation, attempt and owner.
 * Responses and errors carry no secret, path or environment value.
 */
import { readClaudeLoginEmail } from '../claude/claude-login-email.js';
import {
  archiveManagedProfile,
  createManagedProfile,
  listProfileViews,
  renameManagedProfile,
  setDefaultManagedProfile,
} from '../integration-profiles/management.js';

const STATUS_BY_CODE = {
  profile_unavailable: 404,
  profile_legacy_immutable: 403,
  profile_harness_unmanaged: 400,
  profile_label_invalid: 400,
  profile_auth_method_unsupported: 400,
  profile_generation_required: 409,
};

/**
 * Error body for profile failures. Only the stable code is exposed; the client
 * maps it to a localized message.
 * @param {import('express').Response} res
 * @param {any} error
 */
export function sendProfileError(res, error) {
  const code = String(error?.code || '');
  if (!code.startsWith('profile_') && !code.startsWith('integration_profiles_') && !code.startsWith('claude_profile_') && !code.startsWith('codex_profile_')) {
    return res.status(500).json({ ok: false, error: 'profile_internal_error' });
  }
  return res.status(STATUS_BY_CODE[code] || 409).json({ ok: false, error: code, code });
}

function forbidden(req, res) {
  if (!req.widgetAccess && !req.mcpIntegration) return false;
  res.status(403).json({ ok: false, error: 'Forbidden' });
  return true;
}

/** @param {import('express').Express} app */
export function registerIntegrationProfilesRoutes(app, options = {}) {
  const adapters = options.adapters;
  async function sendListing(res, listing) {
    const host = listing.profiles.find(row => row.id === 'legacy:claude' && row.status === 'active');
    if (host && listing.enabled) {
      const email = await (options.readClaudeLoginEmail || readClaudeLoginEmail)();
      if (email) host.loginEmail = email;
    }
    return res.json({ ok: true, ...listing });
  }
  app.get('/api/integration-profiles', async (req, res) => {
    if (forbidden(req, res)) return;
    try { return await sendListing(res, listProfileViews({ adapters })); } catch (error) { return sendProfileError(res, error); }
  });

  app.post('/api/integration-profiles', (req, res) => {
    if (forbidden(req, res)) return;
    try {
      const profile = createManagedProfile({ harness: req.body?.harness, label: req.body?.label, authMethod: req.body?.authMethod }, { adapters });
      return res.json({ ok: true, profile });
    } catch (error) { return sendProfileError(res, error); }
  });

  app.patch('/api/integration-profiles/:id', (req, res) => {
    if (forbidden(req, res)) return;
    try { return res.json({ ok: true, profile: renameManagedProfile(req.params.id, req.body?.label, { adapters }) }); } catch (error) { return sendProfileError(res, error); }
  });

  app.post('/api/integration-profiles/:id/archive', (req, res) => {
    if (forbidden(req, res)) return;
    try { return res.json({ ok: true, profile: archiveManagedProfile(req.params.id, req.body?.credentialProfileGeneration, { adapters }) }); } catch (error) { return sendProfileError(res, error); }
  });

  app.put('/api/integration-profiles/defaults/:harness', async (req, res) => {
    if (forbidden(req, res)) return;
    try {
      const listing = setDefaultManagedProfile(req.params.harness, req.body?.credentialProfileId, req.body?.credentialProfileGeneration, { adapters });
      return await sendListing(res, listing);
    } catch (error) { return sendProfileError(res, error); }
  });
}

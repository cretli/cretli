// @ts-nocheck
/**
 * Account (credential profile) API client. Secrets never pass through here except the one-time
 * Codex API key / Claude sign-in code the user types, which is sent once and not retained.
 */
import { apiFetchJson } from './runtime.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const post = (url, body, label, method = 'POST') => apiFetchJson(url, {
  method, headers: JSON_HEADERS, body: JSON.stringify(body || {}),
}, label);

/** @returns {Promise<{ ok: boolean, enabled?: boolean, adapters?: object, defaults?: object, profiles?: object[], error?: string }>} */
export async function getIntegrationProfiles() {
  return apiFetchJson('/api/integration-profiles', undefined, 'getIntegrationProfiles');
}

export async function createIntegrationProfile({ harness, label, authMethod }) {
  return post('/api/integration-profiles', { harness, label, ...(authMethod ? { authMethod } : {}) }, 'createIntegrationProfile');
}

export async function renameIntegrationProfile(id, label) {
  return post(`/api/integration-profiles/${encodeURIComponent(id)}`, { label }, 'renameIntegrationProfile', 'PATCH');
}

export async function archiveIntegrationProfile(id, generation) {
  return post(`/api/integration-profiles/${encodeURIComponent(id)}/archive`, { credentialProfileGeneration: generation }, 'archiveIntegrationProfile');
}

export async function setDefaultIntegrationProfile(harness, id, generation) {
  return post(`/api/integration-profiles/defaults/${encodeURIComponent(harness)}`, { credentialProfileId: id, credentialProfileGeneration: generation }, 'setDefaultIntegrationProfile', 'PUT');
}

const sel = (profile) => ({ credentialProfileId: profile.id, credentialProfileGeneration: profile.identityGeneration });

/** Per-account sign-in actions; the harness routes validate profile, generation, attempt and owner. */
export async function accountLoginStart(profile, extra = {}) {
  const url = profile.harness === 'claude' ? '/api/claude/login/start' : '/api/codex/login/start';
  return post(url, { ...sel(profile), ...extra }, 'accountLoginStart');
}

export async function accountLoginComplete(profile, attemptId, code) {
  return post('/api/claude/login/complete', { ...sel(profile), attemptId, code }, 'accountLoginComplete');
}

export async function accountLoginCancel(profile, attemptId) {
  const url = profile.harness === 'claude' ? '/api/claude/login/cancel' : '/api/codex/login/cancel';
  return post(url, { ...sel(profile), attemptId }, 'accountLoginCancel');
}

export async function accountLoginStatus(profile, attemptId) {
  if (profile.harness !== 'codex') return { ok: false, error: 'profile_login_status_unsupported' };
  const q = new URLSearchParams({ credentialProfileId: profile.id, credentialProfileGeneration: String(profile.identityGeneration), attemptId: attemptId || '' });
  return apiFetchJson(`/api/codex/login/status?${q}`, undefined, 'accountLoginStatus');
}

export async function accountLogout(profile) {
  const url = profile.harness === 'claude' ? '/api/claude/login/logout' : '/api/codex/logout';
  return post(url, sel(profile), 'accountLogout');
}

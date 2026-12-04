/**
 * Secret values for MCP connections. API responses never include raw values.
 * Mutations go through mutateMcpConfiguration so a 409 cannot change secrets.
 */

import { getMcpSecretsPath as persistSecretsPath, loadMcpSecretsDocument } from '../persist/mcp-persist.js';

/**
 * @returns {string}
 */
export function getMcpSecretsPath() {
  return persistSecretsPath();
}

/**
 * @param {string} serverId
 * @returns {Record<string, string>}
 */
export function getMcpSecrets(serverId) {
  const id = String(serverId || '').trim();
  if (!id) return {};
  return { ...(loadMcpSecretsDocument().secrets[id] || {}) };
}

/**
 * Every stored secret value (all servers), for scrubbing free text. Values
 * shorter than 6 characters are skipped: masking them would mangle normal words.
 *
 * @returns {string[]}
 */
export function listAllMcpSecretValues() {
  const out = new Set();
  for (const bag of Object.values(loadMcpSecretsDocument().secrets)) {
    for (const value of Object.values(bag || {})) {
      if (typeof value !== 'string' || value.length < 6) continue;
      out.add(value);
      // OAuth tokens and client registrations are stored as JSON blobs; a server
      // echoes the inner access/refresh token or client secret, never the blob.
      collectJsonSecretLeaves(value, out);
    }
  }
  return [...out].sort((a, b) => b.length - a.length);
}

/** Keys of JSON secret blobs whose values are identifiers, not credentials. */
const NON_SECRET_JSON_KEYS = new Set(['token_type', 'scope', 'expires_in', 'expires_at', 'redirect_uris', 'grant_types', 'response_types', 'token_endpoint_auth_method', 'client_name', 'issuer']);

/**
 * @param {string} value
 * @param {Set<string>} out
 */
function collectJsonSecretLeaves(value, out) {
  const head = value.trimStart()[0];
  if (head !== '{' && head !== '[') return;
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    return;
  }
  /** @param {unknown} node @param {string} key @param {number} depth */
  const walk = (node, key, depth) => {
    if (depth > 6) return;
    if (typeof node === 'string') {
      if (node.length >= 6 && !NON_SECRET_JSON_KEYS.has(key)) out.add(node);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item, key, depth + 1);
      return;
    }
    if (node && typeof node === 'object') {
      for (const [childKey, child] of Object.entries(node)) walk(child, childKey, depth + 1);
    }
  };
  walk(parsed, '', 0);
}

/**
 * @param {string} serverId
 * @returns {string[]}
 */
export function listMcpSecretKeys(serverId) {
  return Object.keys(getMcpSecrets(serverId));
}

/**
 * Apply a secret patch onto an in-memory map (no disk write).
 *
 * @param {Record<string, Record<string, string>>} secrets
 * @param {string} serverId
 * @param {Record<string, string | null | undefined>} patch
 * @returns {Record<string, Record<string, string>>}
 */
export function applySecretPatchToMap(secrets, serverId, patch) {
  const id = String(serverId || '').trim();
  if (!id || !patch || typeof patch !== 'object') return secrets;
  const next = { ...secrets };
  const current = { ...(next[id] || {}) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete current[key];
      continue;
    }
    if (typeof value === 'string' && value) current[key] = value;
  }
  if (Object.keys(current).length === 0) delete next[id];
  else next[id] = current;
  return next;
}

/**
 * @param {Record<string, Record<string, string>>} secrets
 * @param {string} serverId
 * @returns {Record<string, Record<string, string>>}
 */
export function deleteSecretsFromMap(secrets, serverId) {
  const id = String(serverId || '').trim();
  if (!id) return secrets;
  const next = { ...secrets };
  delete next[id];
  return next;
}

/**
 * @param {Record<string, unknown>} bag
 * @param {Record<string, string>} secrets
 * @returns {Record<string, string>}
 */
export function resolveSecretMap(bag, secrets) {
  /** @type {Record<string, string>} */
  const out = {};
  if (!bag || typeof bag !== 'object' || Array.isArray(bag)) return out;
  for (const [key, raw] of Object.entries(bag)) {
    if (typeof raw === 'string') {
      out[key] = raw;
      continue;
    }
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'secret' in raw) {
      const secretKey = typeof raw.secret === 'string' && raw.secret.trim()
        ? raw.secret.trim()
        : key;
      const value = secrets[secretKey];
      if (typeof value === 'string') out[key] = value;
    }
  }
  return out;
}

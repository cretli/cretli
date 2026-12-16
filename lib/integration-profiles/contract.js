/** Shared contract for credential profiles and harness adapters. */
import { VALID_TRANSPORTS } from '../agent-transport.js';

/**
 * Rollout gate. Read on every call (not at import) so a process, and the tests,
 * see the current environment; it defaults off until the whole rollout tree ships.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function isIntegrationProfilesEnabled(env = process.env) {
  return env.CRETLI_INTEGRATION_PROFILES_ENABLED === '1';
}

const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const HARNESS_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const PROFILE_ISOLATION = Object.freeze({ PROFILE: 'profile', SINGLETON: 'singleton' });
const PROFILE_HARNESSES = VALID_TRANSPORTS;
const LEGACY_ONLY_HARNESSES = new Set(['antigravity', 'openrouter', 'zai', 'mimo']);
export const INTEGRATION_PROFILE_ADAPTERS = createIntegrationProfileRegistry(PROFILE_HARNESSES.map(harness => ({
  harness,
  isolation: LEGACY_ONLY_HARNESSES.has(harness) ? 'singleton' : 'profile',
  capabilities: {},
})), { legacyLocal: true });

export function normalizeCredentialProfile(profile) {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) throw coded('profile_invalid');
  const id = String(profile.id || '').trim();
  const harness = String(profile.harness || '').trim().toLowerCase();
  const isolation = String(profile.isolation || 'profile');
  if (typeof profile.id !== 'string' || typeof profile.harness !== 'string' || !ID_RE.test(id) || !HARNESS_RE.test(harness)) throw coded('profile_invalid');
  const authMethod = metadataText(profile.authMethod ?? 'legacy', 40);
  const billingAccountId = metadataText(profile.billingAccountId ?? '', 200);
  if (looksLikeSecret(id)) throw coded('profile_secret_metadata_rejected');
  if (isolation !== 'profile' && isolation !== 'singleton') throw coded('profile_invalid');
  const status = ['active', 'archived', 'unavailable'].includes(profile.status) ? profile.status : 'active';
  const label = String(profile.label || '').trim().slice(0, 80);
  const secretRef = String(profile.secretRef || '').trim();
  const endpoint = normalizeEndpoint(profile.endpoint);
  if (looksLikeSecret(label) || looksLikeSecret(secretRef)) throw coded('profile_secret_metadata_rejected');
  return {
    id, harness, label, isolation, status,
    authMethod,
    identityGeneration: Math.max(1, Math.floor(Number(profile.identityGeneration) || 1)),
    endpoint,
    billingAccountId,
    secretRef,
  };
}

/**
 * Endpoint metadata is a plain origin/path. Embedded userinfo or query strings
 * can carry credentials, so they are rejected rather than stripped.
 * @param {unknown} value
 */
function normalizeEndpoint(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  if (raw.length > 200 || looksLikeSecret(raw)) throw coded('profile_secret_metadata_rejected');
  let url;
  try { url = new URL(raw); } catch { throw coded('profile_invalid'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw coded('profile_invalid');
  if (url.username || url.password || url.search || url.hash) throw coded('profile_secret_metadata_rejected');
  return `${url.origin}${url.pathname === '/' ? '' : url.pathname}`;
}

function metadataText(value, maxLength) {
  if (typeof value !== 'string' || value.length > maxLength) throw coded('profile_invalid');
  if (looksLikeSecret(value)) throw coded('profile_secret_metadata_rejected');
  return value.trim();
}

function looksLikeSecret(value) {
  return /(?:bearer\s+|sk-[A-Za-z0-9_-]{12,}|eyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{12,}\.|(?:access|refresh)[_-]?token\s*[:=])/i.test(value);
}

export function createLegacyProfile(harness) {
  const normalizedHarness = String(harness || '').trim().toLowerCase();
  if (!normalizedHarness) throw coded('profile_invalid');
  return normalizeCredentialProfile({
    id: legacyProfileId(normalizedHarness), harness: normalizedHarness, label: 'Legacy',
    isolation: INTEGRATION_PROFILE_ADAPTERS.getAdapter(normalizedHarness)?.isolation || 'singleton', status: 'active', authMethod: 'legacy', identityGeneration: 1,
    billingAccountId: '', secretRef: '',
  });
}

/** @param {string} harness */
export function legacyProfileId(harness) {
  return `legacy:${String(harness || '').trim().toLowerCase()}`;
}

/** @param {unknown} id */
export function isLegacyProfileId(id) {
  return /^legacy:[a-z0-9][a-z0-9_-]{0,63}$/.test(String(id || ''));
}

export function createIntegrationProfileRegistry(adapters = [], options = {}) {
  const adapterMap = new Map();
  for (const adapter of adapters) registerIntegrationAdapter(adapterMap, adapter);
  return Object.freeze({
    registerAdapter(adapter) { registerIntegrationAdapter(adapterMap, adapter); },
    getAdapter(harness) {
      const token = String(harness || '').trim().toLowerCase();
      if (!adapterMap.has(token) && options.legacyLocal && HARNESS_RE.test(token)) {
        registerIntegrationAdapter(adapterMap, { harness: token, isolation: 'singleton' });
      }
      return adapterMap.get(token) || null;
    },
    validate(profile) { return validateCredentialProfile(profile, this); },
  });
}

function registerIntegrationAdapter(map, adapter) {
  if (!adapter || typeof adapter !== 'object') throw new TypeError('Adapter is required');
  const harness = String(adapter.harness || '').trim().toLowerCase();
  if (!HARNESS_RE.test(harness)) throw coded('adapter_invalid');
  const isolation = adapter.isolation;
  if (isolation !== 'profile' && isolation !== 'singleton') throw coded('adapter_invalid');
  map.set(harness, Object.freeze({
    harness, isolation,
    capabilities: Object.freeze({
      login: adapter.capabilities?.login === true,
      refresh: adapter.capabilities?.refresh === true,
      resume: adapter.capabilities?.resume === true,
      status: adapter.capabilities?.status === true,
      identity: adapter.capabilities?.identity === true,
      limits: adapter.capabilities?.limits === true,
    }),
  }));
}

export function validateCredentialProfile(profile, adapters) {
  const normalized = normalizeCredentialProfile(profile);
  const adapter = adapters instanceof Map ? adapters.get(normalized.harness) : adapters?.getAdapter?.(normalized.harness);
  if (!adapter) throw coded('profile_harness_unavailable');
  if (normalized.status !== 'active') throw coded('profile_unavailable');
  if (normalized.isolation !== adapter.isolation) throw coded('profile_harness_mismatch');
  if (adapter.isolation === 'singleton' && normalized.id !== legacyProfileId(normalized.harness)) throw coded('profile_singleton_only');
  return { profile: normalized, adapter };
}

/**
 * Look up and validate one profile for a harness. Never substitutes another
 * profile: a missing, inactive or foreign-harness profile throws.
 * @param {{ profiles: any[] }} registry
 * @param {string} profileId
 * @param {string} harness
 * @param {any} [adapters]
 */
export function requireCredentialProfile(registry, profileId, harness, adapters = INTEGRATION_PROFILE_ADAPTERS) {
  const id = String(profileId || '').trim();
  if (!id) throw coded('profile_unavailable');
  const row = (registry?.profiles || []).find(profile => profile?.id === id);
  if (!row) throw coded('profile_unavailable');
  const { profile } = validateCredentialProfile(row, adapters);
  if (profile.harness !== String(harness || '').trim().toLowerCase()) throw coded('profile_harness_mismatch');
  return profile;
}

/**
 * Secret-free execution snapshot persisted on runs, recovery attempts and queue
 * entries. `accountId` stays '' (unknown billing identity) until an adapter has
 * confirmed one and stored it on the profile; it is never inferred here.
 * @param {ReturnType<typeof normalizeCredentialProfile>} profile
 */
export function buildCredentialProfileSnapshot(profile) {
  const normalized = normalizeCredentialProfile(profile);
  return {
    id: normalized.id,
    harness: normalized.harness,
    identityGeneration: normalized.identityGeneration,
    authMethod: normalized.authMethod,
    endpoint: normalized.endpoint,
    accountId: normalized.billingAccountId,
  };
}

/**
 * Tolerant reader for a persisted snapshot. Returns null for a missing or
 * malformed value so old rows (written before the snapshot existed) stay readable.
 * @param {unknown} raw
 */
export function normalizeCredentialProfileSnapshot(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const src = /** @type {Record<string, unknown>} */ (raw);
  const id = String(src.id || '').trim();
  const harness = String(src.harness || '').trim().toLowerCase();
  if (!ID_RE.test(id) || !HARNESS_RE.test(harness) || looksLikeSecret(id)) return null;
  let authMethod, accountId;
  try {
    authMethod = metadataText(src.authMethod ?? '', 40);
    accountId = metadataText(src.accountId ?? '', 200);
  } catch { return null; }
  let endpoint = '';
  try { endpoint = normalizeEndpoint(src.endpoint); } catch { endpoint = ''; }
  return {
    id,
    harness,
    identityGeneration: Math.max(1, Math.floor(Number(src.identityGeneration) || 1)),
    authMethod,
    endpoint,
    accountId,
  };
}

/**
 * Record fields for a persisted run, attempt or queue entry: the profile id for
 * cheap filtering plus the full snapshot. Empty without a valid snapshot, so
 * records written while the gate is off keep their previous shape.
 * @param {unknown} raw
 */
export function profileSnapshotFields(raw) {
  const snapshot = normalizeCredentialProfileSnapshot(raw);
  return snapshot ? { credentialProfileId: snapshot.id, credentialProfile: snapshot } : {};
}

/**
 * Gate before a native session or a recovered run continues: the snapshot's
 * profile must still exist, be usable for the same harness and carry the same
 * identity generation. A re-authorized identity is a new generation and never
 * inherits a native session started under the previous one.
 * @param {unknown} snapshot
 * @param {{ profiles: any[] }} registry
 * @param {any} [adapters]
 */
export function assertCredentialProfileSnapshotCurrent(snapshot, registry, adapters = INTEGRATION_PROFILE_ADAPTERS) {
  const pinned = normalizeCredentialProfileSnapshot(snapshot);
  if (!pinned) throw coded('profile_snapshot_missing');
  const current = requireCredentialProfile(registry, pinned.id, pinned.harness, adapters);
  if (current.identityGeneration !== pinned.identityGeneration) throw coded('profile_identity_generation_stale');
  return current;
}

/**
 * Sanitize a `{ harness: profileId }` map. Unknown shapes are dropped.
 * @param {unknown} raw
 * @returns {Record<string, string>}
 */
export function normalizeCredentialProfileMap(raw) {
  /** @type {Record<string, string>} */
  const result = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result;
  for (const [key, value] of Object.entries(raw)) {
    const harness = String(key || '').trim().toLowerCase();
    const id = String(value ?? '').trim();
    if (HARNESS_RE.test(harness) && ID_RE.test(id)) result[harness] = id;
  }
  return result;
}

/**
 * Freeze the currently selected default profile of every harness into an
 * explicit map. Called once when a chat or a watcher cycle is created; later
 * retries, recoveries and delegations read the stored map and never re-read
 * the defaults. Harnesses whose default is missing or invalid are left out, so
 * a delegation to them fails closed.
 * @param {{ profiles: any[], defaults: Record<string, string> }} registry
 * @param {any} [adapters]
 */
export function snapshotDefaultProfileMap(registry, adapters = INTEGRATION_PROFILE_ADAPTERS) {
  /** @type {Record<string, string>} */
  const map = {};
  for (const [harness, id] of Object.entries(registry?.defaults || {})) {
    try { map[harness] = requireCredentialProfile(registry, id, harness, adapters).id; } catch { /* left unmapped */ }
  }
  return map;
}

/**
 * Profile for a delegated child, resolved once before the job is queued.
 *  - same harness as the parent: inherits the parent pin (an explicit different id is refused);
 *  - another harness: explicit id, else the parent's persisted map entry, else
 *    — only for a parent pinned to a legacy profile — that harness's legacy
 *    profile (legacy chats keep the pre-profile behaviour on every harness);
 *  - otherwise `profile_cross_harness_unmapped`. No default is consulted.
 * @param {{ parent: Record<string, any>, parentTransport: string, childTransport: string, explicitProfileId?: unknown, registry: { profiles: any[] }, adapters?: any }} input
 * @returns {{ profile: ReturnType<typeof normalizeCredentialProfile>, source: 'inherited'|'explicit'|'map'|'legacy' }}
 */
export function resolveDelegationCredentialProfile(input) {
  const adapters = input.adapters || INTEGRATION_PROFILE_ADAPTERS;
  const parentTransport = String(input.parentTransport || '').trim().toLowerCase();
  const childTransport = String(input.childTransport || '').trim().toLowerCase();
  const parentPin = String(input.parent?.credentialProfileId || '').trim();
  const explicit = String(input.explicitProfileId ?? '').trim();
  if (!parentPin) throw coded('profile_chat_unpinned');
  if (childTransport === parentTransport) {
    if (explicit && explicit !== parentPin) throw coded('profile_pin_conflict');
    return { profile: requireCredentialProfile(input.registry, parentPin, childTransport, adapters), source: 'inherited' };
  }
  if (explicit) return { profile: requireCredentialProfile(input.registry, explicit, childTransport, adapters), source: 'explicit' };
  const mapped = normalizeCredentialProfileMap(input.parent?.credentialProfileMap)[childTransport];
  if (mapped) return { profile: requireCredentialProfile(input.registry, mapped, childTransport, adapters), source: 'map' };
  if (isLegacyProfileId(parentPin)) {
    return { profile: requireCredentialProfile(input.registry, legacyProfileId(childTransport), childTransport, adapters), source: 'legacy' };
  }
  throw coded('profile_cross_harness_unmapped');
}

/**
 * @param {string} code
 * @returns {Error & { code: string }}
 */
export function coded(code) {
  const error = /** @type {Error & { code: string }} */ (new Error(code));
  error.code = code;
  return error;
}

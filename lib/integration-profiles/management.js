/**
 * Account (credential profile) management on top of the shared registry.
 *
 * This module never stores authentication material and never opens a second
 * registry: it reads and writes `data/integration-profiles.json` through
 * `registry.js` and asks each harness adapter for its own capability and
 * sign-in state. Login, logout and refresh stay in the harness routes
 * (`/api/claude/login/*`, `/api/codex/login/*`).
 *
 * Views are secret-free: no secret reference, endpoint, key material, path or
 * environment value is ever returned.
 */
import {
  INTEGRATION_PROFILE_ADAPTERS,
  coded,
  buildCredentialProfileSnapshot,
  isIntegrationProfilesEnabled,
  isLegacyProfileId,
  legacyProfileId,
  requireCredentialProfile,
  snapshotDefaultProfileMap,
} from './contract.js';
import { ensureLegacyProfile, loadProfileRegistry, newCredentialProfileId, saveProfileRegistry } from './registry.js';
import {
  CLAUDE_PROFILE_AUTH_METHOD,
  getClaudeProfileCapabilities,
  readClaudeProfileStatus,
  resolveClaudeProfileContext,
} from '../claude/claude-profile.ts';
import {
  CODEX_API_PROFILE_METHOD,
  CODEX_CHATGPT_PROFILE_METHOD,
  getCodexProfileCapabilities,
  hasCodexProfileCredentials,
  resolveCodexProfileContext,
} from '../codex/codex-profile.ts';

const NO_CAPABILITIES = Object.freeze({ login: false, status: false, run: false, models: false, logout: false });

/**
 * Harness adapters that can own more than one account. A harness absent here
 * (including Antigravity, a singleton adapter) only has its `legacy:<harness>`
 * profile: it is listed, selectable and never creatable.
 * @type {Record<string, { methods: string[], capabilities: (method: string) => Record<string, boolean>, signedIn: (profile: Record<string, any>) => boolean }>}
 */
export const MANAGED_PROFILE_ADAPTERS = {
  claude: {
    methods: [CLAUDE_PROFILE_AUTH_METHOD],
    capabilities() {
      const caps = getClaudeProfileCapabilities();
      return { login: caps.officialLogin, status: caps.status, run: caps.run, models: caps.models, logout: caps.logout };
    },
    signedIn(profile) {
      const ctx = resolveClaudeProfileContext({ credentialProfileId: profile.id, credentialProfileGeneration: profile.identityGeneration });
      return readClaudeProfileStatus(ctx).signedIn;
    },
  },
  codex: {
    methods: [CODEX_CHATGPT_PROFILE_METHOD, CODEX_API_PROFILE_METHOD],
    capabilities(method) {
      const caps = getCodexProfileCapabilities(/** @type {any} */ ({ authMethod: method }));
      return { login: caps.login, status: caps.status, run: caps.run, models: caps.models, logout: caps.logout };
    },
    signedIn(profile) {
      const ctx = resolveCodexProfileContext({ credentialProfileId: profile.id, credentialProfileGeneration: profile.identityGeneration });
      return hasCodexProfileCredentials(ctx);
    },
  },
};

/** Harnesses that allow account management; everything else is legacy-only. */
export function listManagedHarnesses(adapters = MANAGED_PROFILE_ADAPTERS) {
  return Object.keys(adapters).filter(harness => INTEGRATION_PROFILE_ADAPTERS.getAdapter(harness)?.isolation === 'profile');
}

/**
 * Capability matrix by harness for the account UI. `managed` false means the
 * harness exposes only its legacy account (singleton adapter or no adapter).
 * @param {typeof MANAGED_PROFILE_ADAPTERS} [adapters]
 */
export function describeAdapters(adapters = MANAGED_PROFILE_ADAPTERS) {
  const managed = new Set(listManagedHarnesses(adapters));
  return Object.fromEntries(['claude', 'codex', 'antigravity'].map(harness => {
    const adapter = adapters[harness];
    if (!managed.has(harness) || !adapter) return [harness, { harness, managed: false, methods: [], capabilities: { ...NO_CAPABILITIES } }];
    return [harness, {
      harness,
      managed: true,
      methods: adapter.methods.map(method => ({ method, capabilities: safeCapabilities(adapter, method) })),
      capabilities: safeCapabilities(adapter, adapter.methods[0]),
    }];
  }));
}

function safeCapabilities(adapter, method) {
  try { return { ...NO_CAPABILITIES, ...adapter.capabilities(method) }; } catch { return { ...NO_CAPABILITIES }; }
}

/**
 * Secret-free view of one registry profile with the state the UI needs:
 * `ready`, `disconnected` (signed out), `unverified` (adapter capability not
 * attested for this platform/method), `archived` or `legacy`.
 * @param {Record<string, any>} profile
 * @param {{ defaults: Record<string, string> }} registry
 * @param {typeof MANAGED_PROFILE_ADAPTERS} adapters
 */
export function describeProfile(profile, registry, adapters = MANAGED_PROFILE_ADAPTERS) {
  const legacy = isLegacyProfileId(profile.id);
  const adapter = adapters[profile.harness];
  const capabilities = !legacy && adapter ? safeCapabilities(adapter, profile.authMethod) : { ...NO_CAPABILITIES };
  let state;
  if (profile.status === 'archived') state = 'archived';
  else if (profile.status !== 'active') state = 'unavailable';
  else if (legacy) state = 'legacy';
  else if (!adapter || !capabilities.run) state = 'unverified';
  else {
    let signedIn = false;
    try { signedIn = adapter.signedIn(profile); } catch { signedIn = false; }
    state = signedIn ? 'ready' : 'disconnected';
  }
  return {
    id: profile.id,
    harness: profile.harness,
    label: profile.label || '',
    legacy,
    authMethod: profile.authMethod,
    status: profile.status,
    identityGeneration: profile.identityGeneration,
    isDefault: registry.defaults?.[profile.harness] === profile.id,
    state,
    usable: state === 'ready' || state === 'legacy',
    capabilities,
  };
}

function withLegacyRows(registry) {
  const rows = [...registry.profiles];
  for (const harness of ['claude', 'codex', 'antigravity']) {
    const id = legacyProfileId(harness);
    if (!rows.some(row => row.id === id)) {
      rows.push({ id, harness, label: 'Legacy', isolation: harness === 'antigravity' ? 'singleton' : 'profile', status: 'active', authMethod: 'legacy', identityGeneration: 1 });
    }
  }
  return rows;
}

/** Full account listing: virtual legacy rows are synthesized, never written by a read. */
export function listProfileViews(options = {}) {
  const adapters = options.adapters || MANAGED_PROFILE_ADAPTERS;
  const registry = options.registry || loadProfileRegistry();
  const defaults = { ...registry.defaults };
  for (const harness of ['claude', 'codex', 'antigravity']) {
    // A harness without an explicit default implicitly uses its legacy account (as chat creation does).
    if (!defaults[harness]) defaults[harness] = legacyProfileId(harness);
  }
  const view = { defaults };
  return {
    enabled: isIntegrationProfilesEnabled(),
    adapters: describeAdapters(adapters),
    defaults,
    profiles: withLegacyRows(registry).map(row => describeProfile(row, view, adapters)),
  };
}

/** One profile that a NEW chat may be created for: active, capable and signed in. */
function assertSelectable(profile, adapters) {
  const view = describeProfile(profile, { defaults: {} }, adapters);
  if (view.state === 'disconnected') throw coded('profile_disconnected');
  if (view.state === 'unverified') throw coded('profile_capability_unverified');
  if (!view.usable) throw coded('profile_unavailable');
  return view;
}

/**
 * Resolve an explicit account selection for a NEW chat or a fork into the
 * persisted pin. Validates registry membership, harness, status, generation,
 * capability and sign-in; never substitutes another profile. The frozen map
 * keeps every harness default except the selected harness, which is the pick.
 * @param {{ harness: string, profileId: unknown, generation?: unknown, registry?: any, adapters?: typeof MANAGED_PROFILE_ADAPTERS }} input
 */
export function resolveSelectedProfilePin(input) {
  const harness = String(input.harness || '').trim().toLowerCase();
  const adapters = input.adapters || MANAGED_PROFILE_ADAPTERS;
  const profileId = String(input.profileId ?? '').trim();
  if (!profileId) throw coded('profile_unavailable');
  if (!isIntegrationProfilesEnabled()) {
    // The gate is off: only the host account exists and nothing is pinned.
    if (isLegacyProfileId(profileId) && profileId === legacyProfileId(harness)) return null;
    throw coded('integration_profiles_disabled');
  }
  if (isLegacyProfileId(profileId)) ensureLegacyProfile(harness);
  const registry = input.registry || loadProfileRegistry();
  const profile = requireCredentialProfile(registry, profileId, harness);
  if (input.generation !== undefined && input.generation !== null && input.generation !== '') {
    if (Number(input.generation) !== profile.identityGeneration) throw coded('profile_identity_generation_stale');
  }
  assertSelectable(profile, adapters);
  const map = snapshotDefaultProfileMap(registry);
  map[harness] = profile.id;
  return {
    credentialProfileId: profile.id,
    credentialProfileGeneration: profile.identityGeneration,
    credentialProfileMap: map,
    credentialProfileSnapshot: buildCredentialProfileSnapshot(profile),
  };
}

function requireEnabled() {
  if (!isIntegrationProfilesEnabled()) throw coded('integration_profiles_disabled');
}

function normalizeLabel(value) {
  const label = String(value ?? '').trim();
  if (!label || label.length > 80) throw coded('profile_label_invalid');
  return label;
}

function findRow(registry, id) {
  const row = registry.profiles.find(profile => profile.id === id);
  if (!row) throw coded('profile_unavailable');
  return row;
}

function assertGeneration(row, generation) {
  if (generation === undefined || generation === null || generation === '') throw coded('profile_generation_required');
  if (!Number.isSafeInteger(Number(generation)) || Number(generation) !== row.identityGeneration) throw coded('profile_identity_generation_stale');
}

/**
 * Create a managed account. Metadata only: the registry row is created signed
 * out, and sign-in is a separate adapter action whose capability the adapter
 * decides. A harness without a profile-isolating adapter is refused.
 * @param {{ harness: string, label: unknown, authMethod?: unknown }} input
 */
export function createManagedProfile(input, options = {}) {
  requireEnabled();
  const adapters = options.adapters || MANAGED_PROFILE_ADAPTERS;
  const harness = String(input.harness || '').trim().toLowerCase();
  const adapter = adapters[harness];
  if (!adapter || !listManagedHarnesses(adapters).includes(harness)) throw coded('profile_harness_unmanaged');
  const authMethod = String(input.authMethod || adapter.methods[0]);
  if (!adapter.methods.includes(authMethod)) throw coded('profile_auth_method_unsupported');
  const label = normalizeLabel(input.label);
  ensureLegacyProfile(harness);
  const registry = loadProfileRegistry();
  if (registry.profiles.some(row => row.harness === harness && row.status === 'active' && row.label.toLowerCase() === label.toLowerCase())) {
    throw coded('profile_label_duplicate');
  }
  const profile = {
    id: newCredentialProfileId(), harness, label, isolation: 'profile', status: 'active',
    authMethod, identityGeneration: 1, billingAccountId: '', secretRef: '', endpoint: '',
  };
  registry.profiles = [...registry.profiles, profile];
  saveProfileRegistry(registry);
  return describeProfile(profile, registry, adapters);
}

export function renameManagedProfile(id, label, options = {}) {
  requireEnabled();
  const registry = loadProfileRegistry();
  const row = findRow(registry, String(id || ''));
  if (isLegacyProfileId(row.id)) throw coded('profile_legacy_immutable');
  const next = normalizeLabel(label);
  if (registry.profiles.some(other => other.id !== row.id && other.harness === row.harness && other.status === 'active' && other.label.toLowerCase() === next.toLowerCase())) {
    throw coded('profile_label_duplicate');
  }
  row.label = next;
  saveProfileRegistry(registry);
  return describeProfile(row, registry, options.adapters || MANAGED_PROFILE_ADAPTERS);
}

/**
 * Archive an account. New runs, new chats and new delegations are refused
 * (`requireCredentialProfile` only accepts active rows); history, chat pins and
 * the credential store stay untouched, so an already running turn is not cut off.
 * There is no fallback: the default moves back to the harness legacy account
 * only when it pointed at this profile.
 */
export function archiveManagedProfile(id, generation, options = {}) {
  requireEnabled();
  let registry = loadProfileRegistry();
  let row = findRow(registry, String(id || ''));
  if (isLegacyProfileId(row.id)) throw coded('profile_legacy_immutable');
  assertGeneration(row, generation);
  const adapters = options.adapters || MANAGED_PROFILE_ADAPTERS;
  if (row.status === 'archived') return describeProfile(row, registry, adapters);
  if (registry.defaults[row.harness] === row.id) {
    ensureLegacyProfile(row.harness);
    registry = loadProfileRegistry();
    registry.defaults = { ...registry.defaults, [row.harness]: legacyProfileId(row.harness) };
    row = findRow(registry, row.id);
  }
  row.status = 'archived';
  saveProfileRegistry(registry);
  return describeProfile(row, registry, adapters);
}

/** Default account for NEW chats only; existing chats and queued runs keep their pin. */
export function setDefaultManagedProfile(harness, id, generation, options = {}) {
  requireEnabled();
  const adapters = options.adapters || MANAGED_PROFILE_ADAPTERS;
  const token = String(harness || '').trim().toLowerCase();
  if (isLegacyProfileId(id)) ensureLegacyProfile(token);
  const registry = loadProfileRegistry();
  const profile = requireCredentialProfile(registry, String(id || ''), token);
  assertGeneration(profile, generation);
  assertSelectable(profile, adapters);
  registry.defaults = { ...registry.defaults, [token]: profile.id };
  saveProfileRegistry(registry);
  return listProfileViews({ registry, adapters });
}

/** Freeze watcher account selection before any tick/start availability gate. */
import { isIntegrationProfilesEnabled, buildCredentialProfileSnapshot, requireCredentialProfile } from './integration-profiles/contract.js';
import { ensureLegacyProfile, loadProfileRegistry } from './integration-profiles/registry.js';
import { getWorkspaceWatcher, mutateWorkspaceWatcherRow } from './persist/workspace-watchers-persist.js';

export function watcherUsageProfiles(watcher) {
  const cycle = (Array.isArray(watcher?.activeCycles) ? watcher.activeCycles : [watcher?.activeCycle]).find((row) => row?.credentialProfileId || row?.credentialProfiles);
  if (cycle?.credentialProfiles) return cycle.credentialProfiles;
  const configured = watcher?.policy?.credentialProfiles || null;
  if (!cycle) return configured;
  let registry;
  const ids = { ...cycle.credentialProfileMap, [cycle.harness || cycle.requestedHarness]: cycle.credentialProfileId };
  const out = {};
  for (const [harness, id] of Object.entries(ids)) {
    const frozen = configured?.[harness];
    if (frozen?.id === id) { out[harness] = frozen; continue; }
    registry ||= loadProfileRegistry();
    const profile = registry.profiles.find((p) => p.id === id);
    out[harness] = frozen?.id === id ? frozen : profile ? { ...buildCredentialProfileSnapshot(profile), ...(id === cycle.credentialProfileId ? { identityGeneration: cycle.credentialProfileGeneration } : {}) } : { id };
  }
  return out;
}

export function ensureWatcherUsageProfiles(watcher, workspaceFolder, dataDir) {
  if (!watcher || watcher.mode === 'off' || watcherUsageProfiles(watcher) || !isIntegrationProfilesEnabled()) return watcher;
  const registry = loadProfileRegistry();
  const profiles = {};
  for (const [harness, id] of Object.entries(registry.defaults || {})) {
    profiles[harness] = buildCredentialProfileSnapshot(requireCredentialProfile(registry, id, harness));
  }
  // Do not persist an empty map: a fresh server with no seeded defaults yet
  // freezes the harness pin when a cycle first resolves that harness.
  if (Object.keys(profiles).length === 0) return watcher;
  // Recheck under the row lock: concurrent ticks must use the same winner.
  const saved = mutateWorkspaceWatcherRow(workspaceFolder, ({ row }) => ({
    policy: { ...row.policy, credentialProfiles: watcherUsageProfiles(row) || profiles },
  }), { dataDir, createIfMissing: false });
  if (!saved.ok && saved.reason === 'no_row' && watcher.mode === 'off') return watcher;
  if (!saved.ok) throw Object.assign(new Error('profile_watcher_pin_failed'), { code: 'profile_watcher_pin_failed' });
  return { ...watcher, policy: { ...watcher.policy, credentialProfiles: watcherUsageProfiles(saved.row) || profiles } };
}

/**
 * Ensure the resolved orchestrator harness has a frozen profile entry on the
 * watcher without overwriting any existing pin. Seeds `legacy:<harness>` only
 * when the registry has no profiles for `harness` at all; a configured harness
 * whose default was removed still fails closed (`profile_watcher_unpinned`).
 *
 * @param {Record<string, any> | null | undefined} watcher
 * @param {string} harness
 * @param {string} workspaceFolder
 * @param {string} [dataDir]
 * @returns {{ watcher: Record<string, any> | null | undefined, frozen: Record<string, any> | null }}
 */
export function ensureWatcherHarnessProfile(watcher, harness, workspaceFolder, dataDir) {
  if (!watcher || !isIntegrationProfilesEnabled()) {
    return { watcher, frozen: watcherUsageProfiles(watcher) };
  }
  const token = String(harness || '').trim().toLowerCase();
  if (!token) return { watcher, frozen: watcherUsageProfiles(watcher) };
  const latest = getWorkspaceWatcher(workspaceFolder, { dataDir });
  const frozen = watcherUsageProfiles(latest) || watcherUsageProfiles(watcher);
  if (frozen?.[token]) return { watcher: latest || watcher, frozen };
  let registry = loadProfileRegistry();
  if (!registry.profiles.some((p) => p.harness === token)) {
    ensureLegacyProfile(token);
    registry = loadProfileRegistry();
  }
  const defaultId = String(registry.defaults?.[token] || '').trim();
  if (!defaultId) return { watcher: latest || watcher, frozen };
  const snapshot = buildCredentialProfileSnapshot(requireCredentialProfile(registry, defaultId, token));
  let winner = snapshot;
  const saved = mutateWorkspaceWatcherRow(workspaceFolder, ({ row }) => {
    const existing = watcherUsageProfiles(row);
    if (existing?.[token]) {
      winner = existing[token];
      return false;
    }
    return {
      policy: {
        ...row.policy,
        credentialProfiles: { ...(row.policy?.credentialProfiles || {}), [token]: snapshot },
      },
    };
  }, { dataDir, createIfMissing: false });
  const nextRow = saved.ok && saved.row ? saved.row : (getWorkspaceWatcher(workspaceFolder, { dataDir }) || watcher);
  return { watcher: nextRow, frozen: { ...(frozen || {}), [token]: winner } };
}

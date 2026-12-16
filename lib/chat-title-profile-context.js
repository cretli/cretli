import { resolveCodexProfileContext, assertCodexProfileUsable } from './codex/codex-profile.ts';
/** Execution profile for one selected title provider; never consult harness defaults. */
import {
  buildCredentialProfileSnapshot,
  coded,
  isIntegrationProfilesEnabled,
  isLegacyProfileId,
  requireCredentialProfile,
  resolveDelegationCredentialProfile,
} from './integration-profiles/contract.js';
import { loadProfileRegistry } from './integration-profiles/registry.js';

/**
 * Codex titles support the pinned profile store; other title adapters require legacy authentication. Nonlegacy source
 * chats may explicitly map another harness to legacy; inheriting an unsupported
 * nonlegacy store must fail before an adapter can use host credentials.
 * @param {Record<string, any> | null | undefined} source
 * @param {string} provider
 * @returns {Record<string, any> | null}
 */
export function resolveTitleCredentialProfile(source, provider) {
  const id = String(source?.credentialProfileId ?? source?.credentialProfile?.id ?? '').trim();
  if (!isIntegrationProfilesEnabled()) {
    if (id && !isLegacyProfileId(id)) throw coded('integration_profiles_disabled');
    return null;
  }
  if (!id || isLegacyProfileId(id)) return null;
  const registry = loadProfileRegistry();
  const row = registry.profiles.find((profile) => profile.id === id);
  if (!row) throw coded('profile_unavailable');
  const transport = String(source?.agentTransport || row.harness);
  const parent = requireCredentialProfile(registry, id, transport);
  const generation = Number(source?.credentialProfileGeneration ?? source?.credentialProfile?.identityGeneration ?? 1);
  if (generation !== parent.identityGeneration) throw coded('profile_identity_generation_stale');
  const harness = provider === 'claude-api' ? 'claude' : provider;
  const { profile } = resolveDelegationCredentialProfile({
    parent: { ...source, credentialProfileId: id }, parentTransport: parent.harness,
    childTransport: harness, registry,
  });
  if (!isLegacyProfileId(profile.id)) {
    if (harness !== 'codex') throw coded('title_provider_profile_unsupported');
    try {
      assertCodexProfileUsable(resolveCodexProfileContext({ credentialProfileId: profile.id, credentialProfileGeneration: profile.identityGeneration }));
    } catch { throw coded('title_provider_profile_unsupported'); }
  }
  return Object.freeze({
    credentialProfileId: profile.id,
    credentialProfileGeneration: profile.identityGeneration,
    agentTransport: profile.harness,
    credentialProfile: Object.freeze(buildCredentialProfileSnapshot(profile)),
  });
}

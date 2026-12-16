/**
 * Execution-time profile rules shared by chat creation, chat runs, delegations
 * and watcher cycles. Pure functions over a loaded registry document; callers
 * own persistence.
 */
import {
  INTEGRATION_PROFILE_ADAPTERS,
  buildCredentialProfileSnapshot,
  coded,
  requireCredentialProfile,
  snapshotDefaultProfileMap,
} from './contract.js';

/**
 * Pin for a NEW chat (or a new watcher orchestrator): the harness default plus a
 * frozen map of every harness default for later cross-harness delegations.
 * Defaults are read here and nowhere else.
 * @param {{ harness: string, registry: { profiles: any[], defaults: Record<string, string> }, adapters?: any }} input
 */
export function pinNewChatProfile(input) {
  const harness = String(input.harness || '').trim().toLowerCase();
  const adapters = input.adapters || INTEGRATION_PROFILE_ADAPTERS;
  const defaultId = String(input.registry?.defaults?.[harness] || '').trim();
  let profile;
  try {
    profile = requireCredentialProfile(input.registry, defaultId, harness, adapters);
  } catch (error) {
    throw Object.assign(coded('profile_default_unavailable'), { cause: error });
  }
  return {
    credentialProfileId: profile.id,
    credentialProfileGeneration: profile.identityGeneration,
    credentialProfileMap: snapshotDefaultProfileMap(input.registry, adapters),
    // Full safe snapshot (account/auth method) frozen with the pin, so later
    // lockout/picker/guard scopes never re-read a re-bound registry.
    credentialProfileSnapshot: buildCredentialProfileSnapshot(profile),
  };
}

/**
 * Resolve the pinned profile of a chat before a run is queued or spawned.
 * A native session started under another identity generation is refused
 * (`profile_identity_generation_stale`); a chat without a native session just
 * adopts the current generation (`generationPatch`).
 * @param {{ chat: Record<string, any>, transport: string, nativeSessionId?: string, registry: { profiles: any[] }, adapters?: any }} input
 */
export function resolveChatRunProfile(input) {
  const profileId = String(input.chat?.credentialProfileId || '').trim();
  if (!profileId) throw coded('profile_chat_unpinned');
  const profile = requireCredentialProfile(input.registry, profileId, input.transport, input.adapters || INTEGRATION_PROFILE_ADAPTERS);
  const chatGeneration = Math.max(1, Math.floor(Number(input.chat?.credentialProfileGeneration) || 1));
  let generationPatch = null;
  if (chatGeneration !== profile.identityGeneration) {
    if (String(input.nativeSessionId || '').trim()) throw coded('profile_identity_generation_stale');
    generationPatch = { credentialProfileGeneration: profile.identityGeneration };
  }
  return { profile, snapshot: buildCredentialProfileSnapshot(profile), generationPatch };
}

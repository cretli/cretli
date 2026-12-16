/** Restart-safe legacy profile migration for both chat metadata backends. */
import { getChatAgentTransport } from '../agent-transport.js';
import { createLegacyProfile } from './contract.js';
import { loadProfileRegistry, saveProfileRegistry, seedLegacyProfileDefaults } from './registry.js';

/**
 * Materialize one secret-free legacy profile per stored harness and pin existing chats to it.
 * Each durable write is atomic and replayable; the profile is committed before chat rows reference it.
 * @param {{ chats: { loadChatsAsync: () => Promise<any[]>, updateChatAsync: (id: string, patch: any) => Promise<any>, migrateChatCredentialProfilesAsync?: (targets: { id: string, profileId: string, generation: number }[]) => Promise<number> }, registry?: { filePath?: string } }} input
 */
export async function migrateLegacyChatProfiles(input) {
  const chatsApi = input.chats;
  const chats = await chatsApi.loadChatsAsync();
  const document = loadProfileRegistry(input.registry);
  const byId = new Map(document.profiles.map(profile => [profile.id, profile]));
  const targets = [];
  const byChatId = new Map(chats.filter(chat => chat && typeof chat.id === 'string').map(chat => [chat.id, chat]));
  const resolved = new Map();
  function resolveHistoricalPin(chat, seen = new Set()) {
    if (chat.credentialProfileId) return byId.get(chat.credentialProfileId) || null;
    if (resolved.has(chat.id)) return resolved.get(chat.id);
    // No creation-time cutoff: a parentless unpinned chat can only have been created while the
    // flag was off (planAddChat pins every new chat when on), so legacy is correct for it.
    // Fallback protection comes from the parent/map rule below.
    if (seen.has(chat.id)) return null;
    seen.add(chat.id);
    const harness = getChatAgentTransport(chat);
    const parent = byChatId.get(chat.forkParentChatId || chat.delegationParentChatId);
    let profile;
    if (parent) {
      const parentProfile = resolveHistoricalPin(parent, seen);
      if (!parentProfile) return null;
      if (getChatAgentTransport(parent) === harness) profile = parentProfile;
      else {
        const mapped = parent.credentialProfileMap?.[harness];
        if (mapped) {
          profile = byId.get(mapped);
          if (!profile) return null;
        }
        else if (!parentProfile.id.startsWith('legacy:')) return null;
      }
    }
    if (!profile) {
      const existing = byId.get(`legacy:${harness}`);
      profile = existing || createLegacyProfile(harness);
      byId.set(profile.id, profile);
      if (!existing && !document.defaults[harness]) document.defaults[harness] = profile.id;
    }
    if (profile.harness !== harness) return null;
    resolved.set(chat.id, profile);
    return profile;
  }
  for (const chat of chats) {
    if (!chat || typeof chat.id !== 'string' || String(chat.credentialProfileId || '').trim()) continue;
    const profile = resolveHistoricalPin(chat);
    if (profile) targets.push({ id: chat.id, profileId: profile.id, generation: profile.identityGeneration });
  }
  document.profiles = [...byId.values()];
  seedLegacyProfileDefaults(document);
  saveProfileRegistry(document, input.registry);
  if (typeof chatsApi.migrateChatCredentialProfilesAsync === 'function') {
    const pinned = await chatsApi.migrateChatCredentialProfilesAsync(targets);
    return { profiles: document.profiles.length, pinned };
  }
  let pinned = 0;
  for (const target of targets) {
    const current = byChatId.get(target.id);
    if (current?.credentialProfileId) continue;
    const result = await chatsApi.updateChatAsync(target.id, { credentialProfileId: target.profileId, credentialProfileGeneration: target.generation, credentialProfileMigration: true });
    if (!result) throw Object.assign(new Error('profile_migration_chat_missing'), { code: 'profile_migration_chat_missing' });
    pinned += 1;
  }
  return { profiles: document.profiles.length, pinned };
}

/** Validated account selectors shared by catalog reads and chat creation. Never resolves defaults. */
import { coded, isIntegrationProfilesEnabled, isLegacyProfileId, assertCredentialProfileSnapshotCurrent } from './contract.js';
import { resolveSelectedProfilePin, describeProfile } from './management.js';
import { loadProfileRegistry } from './registry.js';
import { getChatByIdAsync } from '../persist/chats-persist.js';

export function explicitProfileSelection(input, { requireGeneration = false } = {}) {
  const hasId = Object.hasOwn(input || {}, 'credentialProfileId');
  const hasGeneration = Object.hasOwn(input || {}, 'credentialProfileGeneration');
  if (!hasId && !hasGeneration) return null;
  if (!hasId || typeof input.credentialProfileId !== 'string' || !input.credentialProfileId.trim()) throw coded('profile_selector_invalid');
  const generation = input.credentialProfileGeneration;
  if (requireGeneration && !hasGeneration) throw coded('profile_selector_incomplete');
  if (hasGeneration && !((typeof generation === 'number' || typeof generation === 'string') && /^\d+$/.test(String(generation)) && Number.isSafeInteger(Number(generation)) && Number(generation) > 0)) throw coded('profile_selector_invalid');
  return { id: input.credentialProfileId.trim(), generation: hasGeneration ? Number(generation) : undefined };
}

export async function resolveProfileReadContext(query = {}) {
  const explicit = explicitProfileSelection(query, { requireGeneration: true });
  const hasChat = Object.hasOwn(query, 'chatId');
  if (!explicit && !hasChat) return null;
  if (hasChat && (typeof query.chatId !== 'string' || !query.chatId.trim())) throw coded('profile_selector_invalid');
  const chat = hasChat ? await getChatByIdAsync(query.chatId) : null;
  if (hasChat && !chat) throw coded('profile_chat_unavailable');
  const registry = loadProfileRegistry();
  const ownHarness = String(chat?.agentTransport || '').trim().toLowerCase();
  const requestedHarness = query.harness === undefined ? (ownHarness || registry.profiles.find(row => row.id === explicit?.id)?.harness || (explicit?.id.startsWith('legacy:') ? explicit.id.slice(7) : '')) : query.harness;
  if (typeof requestedHarness !== 'string' || !requestedHarness.trim()) throw coded('profile_harness_mismatch');
  const harness = requestedHarness.trim().toLowerCase();
  const pinnedId = chat ? (harness === ownHarness ? chat.credentialProfileId : chat.credentialProfileMap?.[harness]) : '';
  if (chat && !pinnedId && isIntegrationProfilesEnabled()) throw coded('profile_cross_harness_unmapped');
  if (explicit && pinnedId && explicit.id !== pinnedId) throw coded('profile_pin_conflict');
  const id = explicit?.id || pinnedId || `legacy:${harness}`;
  const generation = explicit?.generation ?? (harness === ownHarness ? chat?.credentialProfileGeneration : registry.profiles.find(row => row.id === id)?.identityGeneration) ?? 1;
  if (!isIntegrationProfilesEnabled() && !isLegacyProfileId(id)) throw coded('integration_profiles_disabled');
  const pin = resolveSelectedProfilePin({ harness, profileId: id, generation });
  let snapshot = pin?.credentialProfileSnapshot || { id, harness, identityGeneration: generation, authMethod: 'legacy', accountId: '' };
  if (chat?.credentialProfileSnapshot && harness === ownHarness && isIntegrationProfilesEnabled()) {
    if (chat.credentialProfileSnapshot.id !== id || chat.credentialProfileSnapshot.harness !== harness) throw coded('profile_pin_conflict');
    assertCredentialProfileSnapshotCurrent(chat.credentialProfileSnapshot, registry);
    snapshot = chat.credentialProfileSnapshot;
  }
  return { harness, credentialProfile: snapshot, managed: !isLegacyProfileId(id), modelsAllowed: isLegacyProfileId(id) || describeProfile(registry.profiles.find(row => row.id === id), registry).capabilities.models === true };
}

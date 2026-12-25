/**
 * Pure helpers for the account (credential profile) UI: grouping, state labels, selector options,
 * error mapping and the request fields for chat creation/forks. No DOM, no network.
 */
import { t } from '../../i18n/index.js';

export const ACCOUNT_HARNESSES = Object.freeze(['claude', 'codex', 'antigravity']);

const STATE_KEYS = Object.freeze({
  ready: 'accounts.state.ready',
  legacy: 'accounts.state.legacy',
  disconnected: 'accounts.state.disconnected',
  unverified: 'accounts.state.unverified',
  archived: 'accounts.state.archived',
  unavailable: 'accounts.state.unavailable',
});

/** Server error codes that have a localized message; anything else is a generic failure. */
const ERROR_KEYS = Object.freeze({
  integration_profiles_disabled: 'accounts.error.disabled',
  profile_disconnected: 'accounts.error.disconnected',
  claude_profile_not_authenticated: 'accounts.error.disconnected',
  codex_profile_not_authenticated: 'accounts.error.disconnected',
  profile_generation_logged_out: 'accounts.error.disconnected',
  profile_capability_unverified: 'accounts.error.unverified',
  claude_profile_capability_unverified: 'accounts.error.unverified',
  codex_profile_capability_unverified: 'accounts.error.unverified',
  profile_unavailable: 'accounts.error.unavailable',
  profile_identity_generation_stale: 'accounts.error.stale',
  profile_label_duplicate: 'accounts.error.labelDuplicate',
  profile_label_invalid: 'accounts.error.labelInvalid',
  profile_harness_unmanaged: 'accounts.error.unmanaged',
  profile_legacy_immutable: 'accounts.error.legacyImmutable',
  profile_harness_mismatch: 'accounts.error.mismatch',
  profile_cross_harness_unmapped: 'accounts.error.mismatch',
});

/**
 * Localized message for a failed account response; '' when the failure is not an account error.
 * @param {{ code?: string, error?: string } | null | undefined} data
 */
export function accountErrorMessage(data) {
  const code = String(data?.code || data?.error || '');
  const key = ERROR_KEYS[code];
  return key ? t(key) : '';
}

/** @param {{ state?: string }} profile */
export function accountStateLabel(profile) {
  return t(STATE_KEYS[profile?.state] || STATE_KEYS.unavailable);
}

/** Visual tone of a state chip (maps to cr status tones). */
export function accountStateTone(profile) {
  if (profile?.state === 'ready' || profile?.state === 'legacy') return 'ok';
  if (profile?.state === 'disconnected' || profile?.state === 'unverified') return 'warn';
  return 'muted';
}

/** The host login is a display name only. Routing still uses the profile id. */
export function accountDisplayName(profile) {
  if (!profile) return '';
  if (profile.id === 'legacy:claude' && profile.loginEmail) return profile.loginEmail;
  return profile.legacy ? t('accounts.hostAccount') : (profile.label || t('accounts.unnamed'));
}

/**
 * Account rows of one harness; archived rows sort last.
 * @param {{ profiles?: any[] } | null | undefined} listing
 * @param {string} harness
 */
export function profilesOfHarness(listing, harness) {
  const rows = (listing?.profiles || []).filter((p) => p.harness === harness);
  const rank = (p) => (p.status === 'archived' ? 2 : p.legacy ? 0 : 1);
  return rows.sort((a, b) => rank(a) - rank(b) || String(a.label).localeCompare(String(b.label)));
}

/** True when the harness has real multi-account support in this build. */
export function isManagedHarness(listing, harness) {
  return listing?.adapters?.[harness]?.managed === true;
}

/**
 * Options of the new-chat account selector. Capabilities are respected: accounts that cannot run
 * (signed out, unverified) stay visible but disabled with the reason; archived accounts are hidden.
 * @returns {{ value: string, label: string, disabled: boolean, profile: any }[]}
 */
export function buildAccountOptions(listing, harness) {
  return profilesOfHarness(listing, harness)
    .filter((p) => p.status !== 'archived')
    .map((p) => ({
      value: p.id,
      label: p.usable ? `${accountDisplayName(p)}${p.isDefault ? ` · ${t('accounts.default')}` : ''}` : `${accountDisplayName(p)} · ${accountStateLabel(p)}`,
      disabled: !p.usable,
      profile: p,
    }));
}

/**
 * Usable accounts a picker lists separately, the default one first. Empty when there is nothing to
 * choose between, so a single account keeps the plain harness group.
 * @param {any} listing
 * @param {string} harness
 * @returns {any[]}
 */
export function splitAccountsOfHarness(listing, harness) {
  if (!listing?.enabled || !isManagedHarness(listing, harness)) return [];
  const rows = profilesOfHarness(listing, harness).filter((p) => p.status !== 'archived' && p.usable);
  return rows.length < 2 ? [] : rows.sort((a, b) => Number(b.isDefault === true) - Number(a.isDefault === true));
}

/**
 * The account preselected for a new chat: the harness default when usable, else the first usable one.
 * @param {any} listing
 * @param {string} harness
 */
export function defaultAccountValue(listing, harness) {
  const opts = buildAccountOptions(listing, harness);
  const preferred = opts.find((o) => o.profile.isDefault)
    || (!listing?.defaults?.[harness] ? opts.find((o) => !o.disabled) : null);
  return preferred?.value || '';
}

/**
 * Request fields for chat creation/fork. Empty when the feature is off, the harness has no choice,
 * or (for a fork) the selection equals the source chat's account, which the server inherits anyway.
 * @param {{ listing: any, harness: string, value: string, sourceChat?: any }} input
 */
export function accountRequestFields({ listing, harness, value, sourceChat = null }) {
  if (!listing?.enabled || !value) return {};
  const profile = (listing.profiles || []).find((p) => p.id === value && p.harness === harness);
  if (!profile) return {};
  if (sourceChat && sourceChat.credentialProfileId === profile.id
    && String(sourceChat.agentTransport || '') === harness) return {};
  return { credentialProfileId: profile.id, credentialProfileGeneration: profile.identityGeneration };
}

/**
 * Header state of a chat's pinned account.
 * @returns {{ visible: boolean, name: string, state: string, tone: string, title: string }}
 */
export function describeChatAccount(listing, chat) {
  const id = String(chat?.credentialProfileId || '');
  if (!listing?.enabled || !id) return { visible: false, name: '', state: '', tone: 'muted', title: '' };
  const profile = (listing.profiles || []).find((p) => p.id === id);
  if (!profile) {
    return { visible: true, name: t('accounts.unknownAccount'), state: t(STATE_KEYS.unavailable), tone: 'muted', title: t('accounts.pinnedTitle', { name: t('accounts.unknownAccount') }) };
  }
  const name = accountDisplayName(profile);
  const stale = Number(chat.credentialProfileGeneration || 1) !== Number(profile.identityGeneration);
  const state = stale ? t('accounts.state.stale') : accountStateLabel(profile);
  return {
    visible: true,
    name,
    state,
    tone: stale ? 'warn' : accountStateTone(profile),
    title: t('accounts.pinnedTitle', { name }) + (profile.usable && !stale ? '' : ` — ${state}`),
  };
}

/**
 * Account whose limits a harness health card shows: the harness default when it is a managed
 * account (even a disconnected one, so the card reports unknown instead of falling back to the
 * host). Legacy or absent defaults and a disabled feature yield null, the unscoped legacy view.
 *
 * @param {any} listing
 * @param {string} harness
 * @returns {{ credentialProfileId: string, credentialProfileGeneration: number } | null}
 */
export function healthProfileOfHarness(listing, harness) {
  if (!listing?.enabled) return null;
  const profile = (listing.profiles || []).find((p) => p.harness === harness && p.isDefault && !p.legacy);
  if (!profile || !Number.isSafeInteger(profile.identityGeneration)) return null;
  return { credentialProfileId: profile.id, credentialProfileGeneration: profile.identityGeneration };
}

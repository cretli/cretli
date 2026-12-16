/**
 * Account selector of the new-chat modal and the pinned-account badge of the chat header.
 * The selector lists only the accounts of the chosen harness, respects adapter capabilities
 * (signed-out/unverified accounts are disabled with the reason) and preselects the harness default
 * (or, for a fork, the account of the source chat). Nothing here falls back to another account.
 */
import { getIntegrationProfiles } from '../../core/api/index.js';
import { t } from '../../i18n/index.js';
import { chats } from '../chat/state/chatRuntimeState.js';
import { newChatModalState } from '../chat/state/newChatModalState.js';
import {
  ACCOUNT_HARNESSES, accountRequestFields, buildAccountOptions, defaultAccountValue, describeChatAccount, isManagedHarness,
} from './accountsModel.js';

export const NEW_CHAT_ACCOUNT_CHANGE_EVENT = 'chat-new-account-change';
const LISTING_TTL_MS = 15000;

/** @type {any} */
let listing = null;
let loadedAt = 0;
/** @type {Promise<any> | null} */
let inFlight = null;
/** harness -> value the user picked in this modal session */
const picked = new Map();

const rowEl = () => document.getElementById('chat-new-account-row');
const selectEl = () => /** @type {any} */ (document.getElementById('chat-new-account'));

/** Listing cache; `force` re-reads it (e.g. after the modal opens). Failures preserve the last known account context. */
export function loadAccountListing({ force = false } = {}) {
  if (!force && listing && Date.now() - loadedAt < LISTING_TTL_MS) return Promise.resolve(listing);
  if (inFlight) return inFlight;
  inFlight = getIntegrationProfiles().then((data) => {
    if (data?.ok) { listing = data; loadedAt = Date.now(); }
    // Keep an already selected account during a transient read failure. Dropping
    // its selector would turn the next status/models request into a host read.
    return listing;
  }).catch(() => listing).finally(() => { inFlight = null; });
  return inFlight;
}

export function getAccountListingSnapshot() { return listing; }

function forkSource() {
  const id = newChatModalState.forkSourceChatId;
  return id ? chats.find((chat) => chat.id === id) || null : null;
}

/** Reset the per-modal choice (called when the modal opens/closes). */
export function resetNewChatAccountChoice() { picked.clear(); }

/** Render the selector for the chosen harness; hidden when the feature is off or the harness has no accounts. */
export function syncNewChatAccountRow(harness) {
  const row = rowEl();
  const select = selectEl();
  if (!row || !select) return;
  const hint = document.getElementById('chat-new-account-hint');
  const hide = () => { row.hidden = true; };
  if (!listing) { hide(); void loadAccountListing().then((l) => { if (l) syncNewChatAccountRow(harness); }); return; }
  if (!listing.enabled || !ACCOUNT_HARNESSES.includes(harness)) { hide(); return; }
  row.hidden = false;
  if (!isManagedHarness(listing, harness)) {
    select.hidden = true;
    if (hint) hint.textContent = t('accounts.newChat.hostOnly');
    return;
  }
  select.hidden = false;
  const options = buildAccountOptions(listing, harness);
  const source = forkSource();
  const sourceValue = source && String(source.agentTransport || '') === harness ? String(source.credentialProfileId || '') : '';
  const wanted = picked.get(harness);
  const valid = (value) => options.some((o) => o.value === value);
  // A fork keeps its source account even when that account is signed out (the fork then reports it clearly).
  const value = (wanted && valid(wanted)) ? wanted
    : (sourceValue && options.some((o) => o.value === sourceValue)) ? sourceValue
      : defaultAccountValue(listing, harness);
  select.options = options.map((o) => ({ value: o.value, label: o.label, disabled: o.disabled }));
  select.value = value;
  const generation = listing.profiles?.find(profile => profile.id === value)?.identityGeneration || 1;
  const scope = `${harness}:${value}@${generation}`;
  if (select.dataset.accountScope !== scope) {
    select.dataset.accountScope = scope;
    queueMicrotask(() => document.dispatchEvent(new CustomEvent(NEW_CHAT_ACCOUNT_CHANGE_EVENT, { detail: { harness, value } })));
  }
  select.disabled = options.length === 0 || newChatModalState.chatCreateInFlight === true;
  if (hint) {
    hint.textContent = !value ? t('accounts.newChat.none') : (source ? t('accounts.newChat.forkHint') : '');
  }
}

/** Account fields for the create/fork request ({} when nothing explicit applies). */
export function readNewChatAccountFields(harness, sourceChat = null) {
  const row = rowEl();
  if (!row || row.hidden || !listing) return {};
  return accountRequestFields({ listing, harness, value: String(selectEl()?.value || ''), sourceChat });
}

/** Account used to warm a new-chat harness before its selector is visible. */
export function readHarnessAccountSelector(harness) {
  if (!listing?.enabled || !ACCOUNT_HARNESSES.includes(harness)) return null;
  const selected = selectEl()?.value;
  const source = forkSource();
  const id = picked.get(harness)
    || (source?.agentTransport === harness ? source.credentialProfileId : '')
    || (listing.profiles?.some(row => row.id === selected && row.harness === harness) && !rowEl()?.hidden ? selected : '')
    || defaultAccountValue(listing, harness);
  const profile = listing.profiles?.find(row => row.id === id && row.harness === harness);
  return profile && !profile.legacy ? { credentialProfileId: profile.id, credentialProfileGeneration: profile.identityGeneration } : null;
}

/** Selected account of the visible selector (for limits/health queries); null when none or legacy. */
export function readSelectedAccountSelector(harness) {
  const fields = readNewChatAccountFields(harness);
  return fields.credentialProfileId && !fields.credentialProfileId.startsWith('legacy:')
    ? { credentialProfileId: fields.credentialProfileId, credentialProfileGeneration: fields.credentialProfileGeneration }
    : null;
}

let wired = false;
export function initNewChatAccountRow() {
  if (wired) return;
  wired = true;
  selectEl()?.addEventListener('cr-change', (event) => {
    const select = selectEl();
    const value = String(event?.detail?.value ?? select?.value ?? '');
    const harness = (listing?.profiles || []).find((p) => p.id === value)?.harness;
    if (harness) picked.set(harness, value);
    document.dispatchEvent(new CustomEvent(NEW_CHAT_ACCOUNT_CHANGE_EVENT, { detail: { harness, value } }));
  });
}

/** Header badge of the active chat: pinned account name and state. Hidden without a pin. */
export function syncChatAccountBadge(chat) {
  const el = document.getElementById('chat-account-badge');
  if (!el) return;
  const view = describeChatAccount(listing, chat);
  if (!listing && chat?.credentialProfileId) void loadAccountListing().then(() => syncChatAccountBadge(chat));
  el.hidden = !view.visible;
  if (!view.visible) { el.textContent = ''; return; }
  el.textContent = '';
  const icon = document.createElement('span');
  icon.className = 'mdi mdi-account-outline';
  icon.setAttribute('aria-hidden', 'true');
  const name = document.createElement('span');
  name.className = 'chat-account-badge-name';
  name.textContent = view.name;
  el.append(icon, name);
  // A usable account needs no chip: it only repeats the name and crowds the toolbar.
  if (view.tone !== 'ok') {
    const state = document.createElement('span');
    state.className = 'cr-badge';
    state.dataset.tone = view.tone;
    state.textContent = view.state;
    el.append(state);
  }
  el.dataset.tone = view.tone;
  el.title = view.title;
  // The name is hidden on narrow screens, so the icon-only badge still needs a label.
  el.setAttribute('role', 'img');
  el.setAttribute('aria-label', view.title);
}

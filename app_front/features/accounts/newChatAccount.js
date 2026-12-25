/**
 * Account selector of the new-chat modal and the pinned-account badge of the chat header.
 * The selector lists only the accounts of the chosen harness, respects adapter capabilities
 * (signed-out/unverified accounts are disabled with the reason) and preselects the harness default
 * (or, for a fork, the account of the source chat). With usage balancing on, a new chat preselects
 * the least used account instead of the default. A picked account never falls back to another one.
 */
import { getIntegrationProfiles } from '../../core/api/index.js';
import { t } from '../../i18n/index.js';
import { chats } from '../chat/state/chatRuntimeState.js';
import { newChatModalState } from '../chat/state/newChatModalState.js';
import {
  ACCOUNT_HARNESSES, accountRequestFields, buildAccountOptions, defaultAccountValue, describeChatAccount, isManagedHarness,
  splitAccountsOfHarness,
} from './accountsModel.js';
import { orderAccountsByUsage } from './balancedAccounts.js';
import { isBalanceAccountsEnabled, isSplitAccountsEnabled } from './splitAccountsPreference.js';
import { loadPickerUsage, readPickerUsage } from '../chat/services/pickerUsage.js';

export const NEW_CHAT_ACCOUNT_CHANGE_EVENT = 'chat-new-account-change';
const LISTING_TTL_MS = 15000;
/** Two evenly used accounts would otherwise swap places while the list is open. */
const ORDER_HOLD_MS = 60_000;

/** @type {any} */
let listing = null;
let loadedAt = 0;
/** @type {Promise<any> | null} */
let inFlight = null;
/** harness -> value the user picked in this modal session */
const picked = new Map();
/** harness -> last order by usage */
const heldOrder = new Map();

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

/** Accounts the pickers show as separate groups; empty when the option is off or there is no choice. */
export function getPickerAccounts(harness) {
  return isSplitAccountsEnabled() ? orderedAccounts(harness) : [];
}

/** Usable accounts of a harness with a choice: least used first, or the default first without balancing. */
function orderedAccounts(harness) {
  const accounts = splitAccountsOfHarness(listing, harness);
  if (accounts.length < 2 || !isBalanceAccountsEnabled()) return accounts;
  const order = orderAccountsByUsage(accounts, harness, (id) => readPickerUsage(harness, id));
  const held = heldOrder.get(harness);
  if (held?.key === order.key && Date.now() - held.at < ORDER_HOLD_MS) {
    return held.ids.map((id) => accounts.find((profile) => profile.id === id));
  }
  if (order.known) heldOrder.set(harness, { key: order.key, at: Date.now(), ids: order.profiles.map((profile) => profile.id) });
  return order.profiles;
}

/** Account preselected for a new chat. An unusable default stays selected, so its problem is visible. */
function preselectedAccount(harness) {
  const fallback = defaultAccountValue(listing, harness);
  const source = forkSource();
  // A fork without a pinned account must not move to another subscription.
  if (source && String(source.agentTransport || '') === harness) return fallback;
  const accounts = orderedAccounts(harness);
  return accounts.some((profile) => profile.id === fallback) ? accounts[0].id : fallback;
}

/**
 * Request fields for a chat created without an account choice (voice, quick menu, harness switch).
 * {} leaves the choice to the server, which uses the harness default.
 */
export async function autoAccountFields(harness) {
  if (!ACCOUNT_HARNESSES.includes(harness) || !isBalanceAccountsEnabled()) return {};
  await Promise.all([loadAccountListing(), loadPickerUsage()]);
  const id = orderedAccounts(harness)[0]?.id;
  const fallback = defaultAccountValue(listing, harness);
  return id && id !== fallback && orderedAccounts(harness).some((profile) => profile.id === fallback)
    ? accountFieldsById(harness, id) : {};
}

/** Request fields that pin a chat to the given account ({} when it is unknown). */
export function accountFieldsById(harness, value) {
  return accountRequestFields({ listing, harness, value });
}

/** Remember the account picked together with a model; `syncNewChatAccountRow` applies it. */
export function pickNewChatAccount(harness, value) { picked.set(harness, value); }

/** Reset the per-modal choice (called when the modal opens/closes). */
export function resetNewChatAccountChoice() { picked.clear(); }

/** Render the selector for the chosen harness; hidden when the feature is off or the harness has no accounts. */
export function syncNewChatAccountRow(harness) {
  const row = rowEl();
  const select = selectEl();
  if (!row || !select) return;
  delete select.dataset.activeHarness;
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
      : preselectedAccount(harness);
  // Keep the underlying selection active for requests even when the model picker owns the choice.
  select.dataset.activeHarness = harness;
  const usable = options.filter(option => !option.disabled);
  row.hidden = !source && usable.some(option => option.value === value)
    && (options.length === 1 || getPickerAccounts(harness).some(profile => profile.id === value));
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
  const select = selectEl();
  if (select?.dataset.activeHarness !== harness || !listing) return {};
  return accountRequestFields({ listing, harness, value: String(select.value || ''), sourceChat });
}

/** Id of the account a new chat on this harness would use, including the host account; '' when none. */
export function readHarnessAccountId(harness) {
  if (!listing?.enabled || !ACCOUNT_HARNESSES.includes(harness)) return '';
  const selected = selectEl()?.value;
  const source = forkSource();
  return picked.get(harness)
    || (source?.agentTransport === harness ? source.credentialProfileId : '')
    || (listing.profiles?.some(row => row.id === selected && row.harness === harness) && selectEl()?.dataset.activeHarness === harness ? selected : '')
    || preselectedAccount(harness);
}

/** Account used to warm a new-chat harness before its selector is visible. */
export function readHarnessAccountSelector(harness) {
  const id = readHarnessAccountId(harness);
  const profile = id && listing.profiles?.find(row => row.id === id && row.harness === harness);
  return profile && !profile.legacy ? { credentialProfileId: profile.id, credentialProfileGeneration: profile.identityGeneration } : null;
}

/** Selected account of the active harness (for limits/health queries); null when none or legacy. */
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
  // A usable account needs no mark in the toolbar; only one that needs attention is worth the room.
  el.hidden = !view.visible || view.tone === 'ok';
  if (el.hidden) { el.textContent = ''; return; }
  el.textContent = '';
  const icon = document.createElement('span');
  icon.className = 'mdi mdi-account-outline';
  icon.setAttribute('aria-hidden', 'true');
  const name = document.createElement('span');
  name.className = 'chat-account-badge-name';
  name.textContent = view.name;
  el.append(icon, name);
  const state = document.createElement('span');
  state.className = 'cr-badge';
  state.dataset.tone = view.tone;
  state.textContent = view.state;
  el.append(state);
  el.dataset.tone = view.tone;
  el.title = view.title;
  // The name is hidden on narrow screens, so the icon-only badge still needs a label.
  el.setAttribute('role', 'img');
  el.setAttribute('aria-label', view.title);
}

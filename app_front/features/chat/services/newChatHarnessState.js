/** New-chat modal: harness readiness, model catalogs, usage limits and picker sync. */
import * as api from '../../../core/api/index.js';
import { t } from '../../../i18n/index.js';
import { effortBarCount, formatModelDisplay } from '../modelDisplay.js';
import { getModelIconSrc } from '../modelIcon.js';
import { buildModelRecency, newChatRecencyStamp, sortModelOptionsByRecency } from '../newChatRecency.js';
import {
  buildNewChatModelOptions,
  encodeNewChatModelChoice,
  decodeNewChatModelChoice,
} from '../newChatModelOptions.js';
import { resolveNewChatUsageLimit, getNewChatLimitResetTime } from '../newChatUsageLimit.js';
import { resolveHarnessSelectValue } from '../harnessSettingsLoad.js';
import { getHarnessUiMeta, normalizeHarnessUiId, resolveHarnessUiMeta } from '../../../core/harness/harnessUiRegistry.js';
import {
  resolveCatalogConfirmedReadiness,
  createNewChatHarnessStatusTracker,
  createNewChatCatalogCache,
  normalizeNewChatHarnessId,
  listEnabledLocalChatHarnessOptions,
  resolveNewChatHarnessUiState,
} from '../newChatHarnessStatus.js';
import { createNewChatHarnessPersist } from '../newChatHarnessPersist.js';
import { chatRuntime, chats } from '../state/chatRuntimeState.js';
import { newChatModalState } from '../state/newChatModalState.js';
import { chatHost } from './chatHost.js';
import {
  syncNewChatAccountRow, readHarnessAccountSelector, readHarnessAccountId, getPickerAccounts, loadAccountListing,
} from '../../accounts/newChatAccount.js';
import { accountDisplayName } from '../../accounts/accountsModel.js';
import { weeklyUsageMeters } from '../../usage/weeklyUsage.js';
import { readPickerUsage, refreshPickerUsage } from './pickerUsage.js';

/**
 * Open the “New chat” modal. Workspace comes from the header/sidebar context,
 * and in the form the user can change only the folder.
 */
/** New-chat readiness per harness id: true ready, false not ready, null/undefined not checked yet. */
const harnessReadyCache = new Map();
const lastFailure = new Map();

/**
 * Enabled local `capabilities.chat` plugin ids, refreshed from the harness
 * catalog. Only ids in this set survive `normalizeNewChatHarness`; everything
 * else still collapses to `sdk`. The create request itself is verified again on
 * the server, so this list is a UI convenience, not a trust boundary.
 */
export const localChatHarnessIds = new Set();

/**
 * Resolve whether the given harness is known ready, unknown (null) or known not ready.
 * A `null` cache must not be reported as an error.
 * @param {string} harness
 * @returns {boolean | null}
 */
function getNewChatHarnessReadiness(harness) {
  // The server loads and verifies the plugin at create time; the only UI
  // precondition is that the id is an enabled local chat plugin.
  if (localChatHarnessIds.has(harness)) return true;
  if (getHarnessUiMeta(harness)?.catalogConfirmedReadiness) {
    // The catalog must confirm models for the current catalog/settings generation; a cleared
    // catalog downgrades a stale `true` to unknown.
    return resolveCatalogConfirmedReadiness(readHarnessReady(harness), newChatCatalogCache.get(harness));
  }
  return readHarnessReady(harness);
}

/**
 * @param {string} harness
 * @returns {boolean | null}
 */
export function readHarnessReady(harness) {
  const id = normalizeHarnessUiId(harness, 'sdk');
  return harnessReadyCache.has(id) ? harnessReadyCache.get(id) : null;
}

/**
 * @param {string} harness
 * @param {boolean | null} ready
 */
export function setNewChatHarnessReadyCache(harness, ready, profile = null) {
  if (localChatHarnessIds.has(harness)) return;
  const id = normalizeHarnessUiId(harness, 'sdk');
  harnessReadyCache.set(id, ready);
  if (ready === false) lastFailure.set(id, Date.now());
  else lastFailure.delete(id);
  // `null` means "not checked"; only a real answer changes the persisted snapshot.
  // SDK readiness is persisted with its status payload (`persistNewChatSdkStatus`); here it can
  // only be revoked.
  if (ready === null || ready === undefined || (id === 'sdk' && ready === true)) return;
  newChatHarnessPersist.writeReadiness(id, ready === true, undefined, profile);
}

/**
 * Persist the SDK status payload: it carries both readiness and the SDK model list.
 * @param {unknown} status
 */
export function persistNewChatSdkStatus(status) {
  const r = /** @type {any} */ (status);
  newChatHarnessPersist.writeReadiness('sdk', !!(r && r.ok && r.ready), r && r.ok && r.ready ? r : undefined);
}

/** Survives page reloads so the modal opens with the last known models instead of waiting. */
export const newChatHarnessPersist = createNewChatHarnessPersist();

let newChatPersistHydrated = false;

/**
 * The enabled-model list comes from current Settings; a persisted copy could re-enable or hide
 * models the user changed since, so a restored payload contributes the catalog only.
 * @param {unknown} payload
 */
function withoutEnabledModels(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  const { chatEnabledModels: _ignored, ...rest } = /** @type {any} */ (payload);
  return rest;
}

/**
 * Restore persisted readiness and catalogs once per page, before the first render of the
 * new-chat modal or toolbar picker. Restored catalogs are stale and revalidated in the
 * background; restored readiness only ever says "ready" (failures are never persisted).
 */
export function hydrateNewChatHarnessCache() {
  if (newChatPersistHydrated) return;
  const modelApi = chatRuntime.chatModelSelectApi;
  if (!modelApi) return;
  newChatPersistHydrated = true;
  for (const id of newChatHarnessPersist.harnesses()) {
    const entry = newChatHarnessPersist.read(id);
    if (!entry) continue;
    if (entry.ready === true && !harnessReadyCache.has(id)) harnessReadyCache.set(id, true);
    if (id === 'sdk') {
      if (entry.sdkStatus) modelApi.applyAvailableModelsFromSdkStatus(withoutEnabledModels(entry.sdkStatus));
      continue;
    }
    if (entry.catalog && !newChatCatalogCache.get(id)) {
      newChatCatalogCache.seedStale(id, entry.catalog);
      modelApi.applyAvailableModels(id, withoutEnabledModels(entry.catalog));
    }
  }
}

/** Restore a managed catalog only after the account selector has resolved.
 * Keep it out of the host catalog cache, which has no account dimension. */
export function restoreNewChatProfileModels(harness) {
  const profile = readHarnessAccountSelector(harness);
  if (!profile) return false;
  const entry = newChatHarnessPersist.read(harness, profile);
  if (!entry?.catalog) return false;
  if (entry.ready && newChatHarnessPersist.isFresh(harness, profile)) harnessReadyCache.set(harness, true);
  return chatRuntime.chatModelSelectApi.applyAvailableModels(harness, withoutEnabledModels(entry.catalog));
}

/**
 * Whether the harness was confirmed ready recently enough that opening the modal does not
 * need to re-check it.
 * @param {string} harness
 */
export function isNewChatHarnessStatusFresh(harness) {
  const id = normalizeHarnessUiId(harness, 'sdk');
  return harnessReadyCache.get(id) === true && newChatHarnessPersist.isFresh(id, readHarnessAccountSelector(id));
}

/**
 * Status-request generation, tracked per harness. A response may always update its own harness'
 * readiness cache, but only reaches the hint/button/model picker while that harness is selected
 * and its token is still the newest for that harness.
 */
export const newChatHarnessStatusTracker = createNewChatHarnessStatusTracker();

export const newChatCatalogCache = createNewChatCatalogCache({
  onStore: (harness, data) => newChatHarnessPersist.writeCatalog(harness, data),
  onClear: (harness) => {
    if (harness) lastFailure.delete(harness);
    else lastFailure.clear();
    newChatHarnessPersist.clear(harness);
  },
});

const newChatHarnessErrors = new Map();

let newChatUsageLockouts = [];
let usageLoadedAt = 0;

export let newChatUsageCheckFailed = false;

/**
 * Replace the usage lockouts without a network round trip (test seam).
 * @param {object[]} lockouts
 */
export function setNewChatUsageLockoutsForTest(lockouts) {
  newChatUsageLockouts = lockouts;
}

export const newChatModelCatalogChecked = new Set();

/**
 * Last built picker options with the signature of every input that shaped them. The expensive
 * part (strength sorting) reruns only when the signature changes, so unchanged chat-state
 * refreshes hand the picker the same object references and Lit skips the update.
 * @type {{ key: string, recency: string, built: any[], result: { harnesses: Array<{ id: string, label: string, models: object[] }>, options: object[], harnessLabels: Record<string, string> } } | null}
 */
let combinedPickerMemo = null;

/** Drop the memoized picker options (test seam; production relies on the content signature). */
export function resetCombinedModelPickerMemo() {
  combinedPickerMemo = null;
  pickerLabelsMemo = null;
}

/**
 * Accounts of a harness listed as separate picker groups. The status check covers only the account
 * a new chat would use, so the other ones rely on the readiness reported by the account list.
 *
 * @param {string} harness
 * @param {{ ready: boolean | null, checking: boolean }} status
 */
function buildPickerAccounts(harness, { ready, checking }) {
  const current = readHarnessAccountId(harness);
  return getPickerAccounts(harness).map((profile) => {
    const usage = readPickerUsage(harness, profile.id);
    const isCurrent = profile.id === current;
    return {
      id: profile.id, label: accountDisplayName(profile),
      ready: isCurrent ? ready : true, checking: isCurrent && checking,
      lockouts: isCurrent ? newChatUsageLockouts.filter((row) => row.harness === harness) : usage.lockouts,
      meters: weeklyUsageMeters(usage.planLimits, harness, t),
    };
  });
}

/** Account part of the picker value of a chat; '' when its harness is not split by account. */
export function pickerAccountOfChat(chat) {
  const harness = normalizeNewChatHarness(chat?.agentTransport || 'sdk');
  return getPickerAccounts(harness).length ? String(chat?.credentialProfileId || `legacy:${harness}`) : '';
}

/**
 * Grouped harness+model rows shared by the new-chat modal and the chat toolbar picker.
 * Memoized on a content signature of its inputs: harness list/labels, model catalogs,
 * enabled flags, readiness, in-flight/catalog-checked, errors, usage lockouts,
 * locale and favorite presets. Gathering the inputs is cheap; sorting is what is skipped.
 * @returns {{ harnesses: Array<{ id: string, label: string, models: object[] }>, options: object[], harnessLabels: Record<string, string> } | null}
 */
export function buildCombinedModelPickerOptions() {
  const select = document.getElementById('chat-new-harness-select');
  if (!(select instanceof HTMLSelectElement) || !chatRuntime.chatModelSelectApi) return null;
  const harnesses = Array.from(select.options, (option) => ({
    id: option.value,
    label: option.dataset.baseLabel || option.textContent,
    models: localChatHarnessIds.has(option.value)
      ? [{ value: 'auto', label: t('chat.newPluginDefault') }]
      : chatRuntime.chatModelSelectApi.getCombinedPickerModels?.(option.value)
        ?? chatRuntime.chatModelSelectApi.getModelOptionsForHarness(option.value, { includeDisabled: true }).map((model) => ({
        ...model, settingsDisabled: !chatRuntime.chatModelSelectApi.isModelEnabled(option.value, model.value),
      })),
    ready: getNewChatHarnessReadiness(option.value),
    checking: !!newChatHarnessStatusTracker.getInFlight(option.value)
      || (!localChatHarnessIds.has(option.value) && !newChatModelCatalogChecked.has(option.value)
        && getNewChatHarnessReadiness(option.value) === null),
    checkFailed: newChatHarnessErrors.has(option.value) && getNewChatHarnessReadiness(option.value) === null,
    error: newChatHarnessErrors.get(option.value) || getNewChatHarnessError(option.value),
  })).map((row) => ({
    ...row,
    accounts: buildPickerAccounts(row.id, row),
    meters: weeklyUsageMeters(readPickerUsage(row.id, readHarnessAccountId(row.id)).planLimits, row.id, t),
  }));
  const locale = document.documentElement.lang || undefined;
  const favoriteChoices = chatHost.chatPresets.getPresets().map((preset) => encodeNewChatModelChoice(preset.harness, preset.model));
  const key = JSON.stringify([
    harnesses.map(({ models, ...meta }) => meta), newChatUsageLockouts, locale || '', favoriteChoices,
    // Membership drives `favoriteable` of the mapped rows even when the harness data is identical.
    Array.from(localChatHarnessIds).sort(),
    // Translated strings feed the rows; a probe pair catches an i18n language switch.
    t('chat.newNoModels'), t('chat.newChecking'),
    // Limit countdowns read the clock, so live lockouts re-key once a minute.
    newChatUsageLockouts.length || harnesses.some((row) => row.accounts.some((account) => account.lockouts.length))
      ? Math.floor(Date.now() / 60000) : 0,
  ]);
  const recency = newChatRecencyStamp(chats);
  const sameCatalog = combinedPickerMemo?.key === key && harnesses.every(({ models }, i) => {
    const previous = combinedPickerMemo.result.harnesses[i].models;
    return models === previous || JSON.stringify(models) === JSON.stringify(previous);
  });
  if (sameCatalog && combinedPickerMemo.recency === recency) return combinedPickerMemo.result;
  // Opening a chat changes recency alone. Reuse the formatted, strength-sorted rows.
  const built = sameCatalog ? combinedPickerMemo.built : buildNewChatModelOptions(harnesses, newChatUsageLockouts, t, { locale });
  const ordered = sortModelOptionsByRecency(built, buildModelRecency(chats));
  // A new timestamp often leaves the order intact. Keep the Lit list and its swipe index.
  if (sameCatalog && ordered.every((row, i) => row === combinedPickerMemo.ordered[i])) {
    combinedPickerMemo.recency = recency;
    return combinedPickerMemo.result;
  }
  const favoriteSet = new Set(favoriteChoices);
  const options = ordered.map((row) => {
    const choice = decodeNewChatModelChoice(row.value);
    return { ...row, favoriteable: !!choice?.model && !localChatHarnessIds.has(choice.harness),
      // A favorite is a harness+model pair, so it marks the model on every account.
      favorite: !!choice && favoriteSet.has(encodeNewChatModelChoice(choice.harness, choice.model)) };
  });
  const result = {
    harnesses, options,
    harnessLabels: Object.fromEntries(harnesses.map((row) => [row.id, row.label])),
  };
  combinedPickerMemo = { key, recency, built, ordered, result };
  return result;
}

/** Cached toolbar picker label bundle; same strings (and favorites default) => same object. */
let pickerLabelsMemo = null;

/**
 * @param {boolean} defaultFavoritesOnly
 * @returns {Record<string, string | boolean>}
 */
function getSdkModeBarPickerLabels(defaultFavoritesOnly) {
  const labels = {
    favoritesEnabled: true, favoritesFilterEnabled: true, availableFilterEnabled: true,
    defaultFavoritesOnly,
    availableOptionsLabel: t('chat.newAvailableModels'), allOptionsLabel: t('chat.newAllModels'),
    favoriteOptionsLabel: t('chat.newFavoriteModels'), emptyFavoritesLabel: t('chat.favoritePresetEmpty'),
    addFavoriteLabel: t('chat.addFavoritePreset'), removeFavoriteLabel: t('chat.removeFavoritePreset'),
    searchPlaceholder: t('chat.newSearchModels'), emptyLabel: t('chat.newNoMatchingModels'),
  };
  const key = JSON.stringify(labels);
  if (pickerLabelsMemo?.key === key) return pickerLabelsMemo.labels;
  pickerLabelsMemo = { key, labels };
  return labels;
}

/** Apply shared labels and filter flags to a `cr-searchable-select` model picker. */
function applyCombinedModelPickerLabels(picker) {
  picker.favoritesEnabled = true;
  picker.favoritesFilterEnabled = true;
  picker.availableFilterEnabled = true;
  picker.availableOptionsLabel = t('chat.newAvailableModels');
  picker.allOptionsLabel = t('chat.newAllModels');
  picker.favoriteOptionsLabel = t('chat.newFavoriteModels');
  picker.emptyFavoritesLabel = t('chat.favoritePresetEmpty');
  picker.addFavoriteLabel = t('chat.addFavoritePreset');
  picker.removeFavoriteLabel = t('chat.removeFavoritePreset');
  picker.searchPlaceholder = t('chat.newSearchModels');
  picker.emptyLabel = t('chat.newNoMatchingModels');
}

/** Feed the toolbar picker with the same grouped options as the new-chat modal. */
export function syncSdkModeBarPicker(bar, chat) {
  const combined = buildCombinedModelPickerOptions();
  if (!bar || !combined) return;
  // Assign only changed references: every assignment of a new object makes Lit re-render the bar.
  if (bar.pickerOptions !== combined.options) bar.pickerOptions = combined.options;
  if (bar.pickerHarnessLabels !== combined.harnessLabels) bar.pickerHarnessLabels = combined.harnessLabels;
  bar.pickerHarness = normalizeNewChatHarness(chat?.agentTransport || bar.harness || 'sdk');
  bar.pickerAccount = pickerAccountOfChat(chat);
  const labels = getSdkModeBarPickerLabels(chatHost.chatPresets.getPresets().length > 0);
  if (bar.pickerLabels !== labels) bar.pickerLabels = labels;
}

/** Rebuild both pickers from the current accounts, limits and catalogs. */
export function syncModelPickers() {
  syncNewChatAgentModelPicker();
  syncSdkModeBarPicker(chatRuntime.sharedSdkModeBar, chats.find((c) => c.id === chatRuntime.activeChatId) || null);
}

/** Load accounts and weekly usage for an opened picker; every update repaints the visible list. */
export async function refreshPickerAccounts(onChange = syncModelPickers) {
  if (isEmbedWidgetMode()) return;
  const select = /** @type {HTMLSelectElement | null} */ (document.getElementById('chat-new-harness-select'));
  await loadAccountListing();
  onChange();
  await refreshPickerUsage(Array.from(select?.options || [], (option) => option.value), onChange);
}

/**
 * Closed-trigger look of the new-chat model picker: model name, family glyph before it and
 * signal bars for the thinking level after it. Also used for the live label while swiping.
 *
 * @param {any} picker
 * @param {{ harness: string, harnessLabel: string, model: string, option?: any }} info
 */
export function applyNewChatPickerDisplay(picker, { harness, harnessLabel, model, option }) {
  const display = formatModelDisplay(model, option?.name || option?.label || '');
  picker.displayLabel = display.name
    || chatRuntime.chatModelSelectApi.getModelLabelByValue(model, harness) || t('chat.newNoModels');
  picker.displayIconSrc = getModelIconSrc(model, harness);
  picker.displayEffortBars = effortBarCount(display.effort);
  picker.displayEffortMax = display.effort === 'max' || display.effort === 'ultra';
  picker.displayEffortTitle = display.effort ? t(`sdkBlock.effortLevel.${display.effort}`) : '';
  picker.displayTitle = `${harnessLabel} · ${model}`;
}

/** Mirror the selected pair and all known catalogs into the combined Lit picker. */
export function syncNewChatAgentModelPicker() {
  const picker = document.getElementById('chat-new-agent-model');
  const combined = buildCombinedModelPickerOptions();
  if (!picker || !combined) return;
  const { harnesses, options } = combined;
  const pickerEl = /** @type {any} */ (picker);
  if (pickerEl.options !== options) pickerEl.options = options;
  const harness = getSelectedNewChatHarness();
  const model = document.getElementById('chat-new-model-select')?.value || '';
  const profiles = getPickerAccounts(harness);
  const account = profiles.length ? readHarnessAccountId(harness) : '';
  const choice = encodeNewChatModelChoice(harness, model, account);
  const selected = picker.options.find((row) => row.value === choice);
  const label = harnesses.find((row) => row.id === harness)?.label || harness;
  picker.value = choice;
  applyNewChatPickerDisplay(picker, { harness, harnessLabel: label, model, option: selected });
  const hint = document.getElementById('chat-new-sdk-hint');
  if (!model && hint?.dataset.tone === 'checking') picker.displayLabel = t('chat.newChecking');
  const note = hint ? hint.textContent : selected?.status || '';
  // The harness is no longer in the title (the model glyph and bars take its place), so it leads the note.
  picker.displayDescription = [label, accountDisplayName(profiles.find(profile => profile.id === account)), note].filter(Boolean).join(' · ');
  applyCombinedModelPickerLabels(picker);
}

/** Warm grouped catalogs lazily, with a small concurrency bound and existing request deduplication. */
export async function loadNewChatModelCatalogs({ fromToolbar = false } = {}) {
  hydrateNewChatHarnessCache();
  const sequence = ++newChatModalState.newChatModelCatalogLoadSequence;
  const select = document.getElementById('chat-new-harness-select');
  const fresh = newChatHarnessPersist.freshHarnesses(readHarnessAccountSelector);
  const queue = Array.from(select?.options || [], (option) => option.value)
    .filter((id) => !localChatHarnessIds.has(id)
      // Only suppress speculative retries. Selecting a harness can always retry it.
      && Date.now() - (lastFailure.get(id) || 0) >= 30_000
      // Confirmed ready recently (possibly before a reload) with its models already on screen.
      && !(fresh.has(id) && harnessReadyCache.get(id) === true
        && chatRuntime.chatModelSelectApi.getModelOptionsForHarness(id, { includeDisabled: true }).length > 0)
      && (
      !newChatModelCatalogChecked.has(id) || getNewChatHarnessReadiness(id) !== true
      || chatRuntime.chatModelSelectApi.getModelOptionsForHarness(id, { includeDisabled: true }).length === 0
    ));
  async function loadNext() {
    while (queue.length && sequence === newChatModalState.newChatModelCatalogLoadSequence
      && (fromToolbar || (!newChatModalState.chatCreateInFlight
        && document.getElementById('chat-new-modal')?.hidden === false
        && document.getElementById('chat-new-agent-model')?.isDropdownOpen?.()))) {
      const id = queue.shift();
      newChatModelCatalogChecked.add(id);
      // Joining an active check must not evict its pending model request.
      const pending = newChatHarnessStatusTracker.getInFlight(id);
      if (!pending && newChatCatalogCache.get(id) && !readHarnessAccountSelector(id)
        && !chatRuntime.chatModelSelectApi.getModelOptionsForHarness(id, { includeDisabled: true }).length) {
        newChatCatalogCache.clear(id);
      }
      await (pending || chatHost.runNewChatHarnessStatusCheck(id, { allowCached: true }));
      if (fromToolbar) {
        syncSdkModeBarPicker(chatRuntime.sharedSdkModeBar, chats.find((c) => c.id === chatRuntime.activeChatId) || null);
      }
    }
  }
  await Promise.allSettled(Array.from({ length: 3 }, loadNext));
}

/** Mark harness-wide limits in the picker while keeping their explanation accessible. */
function syncNewChatHarnessLimitLabels() {
  const select = document.getElementById('chat-new-harness-select');
  if (!(select instanceof HTMLSelectElement)) return;
  for (const option of select.options) {
    const label = option.dataset.baseLabel || option.textContent;
    option.dataset.baseLabel = label;
    const limit = resolveNewChatUsageLimit(newChatUsageLockouts, option.value, '');
    option.textContent = limit ? `${label} · ${t('chat.newLimitedBadge')}` : label;
  }
}

/** Re-enable expired selections while the dialog stays open, without polling the server. */
function scheduleNewChatLimitExpiry() {
  clearTimeout(newChatModalState.newChatLimitExpiryTimer);
  const now = Date.now();
  const resets = newChatUsageLockouts.map((row) => Date.parse(row?.resetAt)).filter((time) => time > now);
  if (!resets.length) return;
  newChatModalState.newChatLimitExpiryTimer = setTimeout(() => {
    syncNewChatHarnessLimitLabels();
    syncNewChatHarnessUi();
    syncNewChatAgentModelPicker();
    syncSdkModeBarPicker(chatRuntime.sharedSdkModeBar, chats.find((c) => c.id === chatRuntime.activeChatId) || null);
    scheduleNewChatLimitExpiry();
  // Wake at least every 30 s so the visible reset countdown stays current.
  }, Math.min(Math.min(...resets) - now + 100, 30000));
}

/**
 * Read all known provider limits once per open, without probing each harness. This never gates
 * Create: the previous lockouts stay in force until the fresh ones arrive.
 */
export async function refreshNewChatUsageLimits({ reuseRecent = false } = {}) {
  if (reuseRecent && (newChatModalState.newChatUsageCheckPending || Date.now() - usageLoadedAt < 10_000)) return;
  const sequence = ++newChatModalState.newChatUsageCheckSequence;
  newChatModalState.newChatUsageCheckPending = !isEmbedWidgetMode();
  newChatUsageCheckFailed = false;
  syncNewChatHarnessUi();
  if (isEmbedWidgetMode()) return;
  try {
    const result = await api.getUsagePlanLimits({ lockoutsOnly: true });
    if (sequence !== newChatModalState.newChatUsageCheckSequence) return;
    if (!result?.ok || !Array.isArray(result.lockouts)) throw new Error('Limit check failed');
    newChatUsageLockouts = result.lockouts;
    // Warm picker rows use the same selected/default account as status and models,
    // even before their harness is selected. Host quota must never block that choice.
    await loadAccountListing();
    if (sequence !== newChatModalState.newChatUsageCheckSequence) return;
    for (const harness of ['claude', 'codex']) {
      const account = readHarnessAccountSelector(harness);
      if (!account) continue;
      newChatUsageLockouts = newChatUsageLockouts.filter((row) => row.harness !== harness);
      try {
        const scoped = await api.getUsagePlanLimits({ lockoutsOnly: true, profile: account });
        if (sequence !== newChatModalState.newChatUsageCheckSequence) return;
        if (scoped?.ok && Array.isArray(scoped.lockouts)) newChatUsageLockouts = [...newChatUsageLockouts, ...scoped.lockouts.filter((row) => row.harness === harness)];
      } catch { /* Unknown account quota never falls back to the host. */ }
    }
  } catch {
    if (sequence !== newChatModalState.newChatUsageCheckSequence) return;
    newChatUsageCheckFailed = true;
  } finally {
    if (sequence === newChatModalState.newChatUsageCheckSequence) {
      newChatModalState.newChatUsageCheckPending = false;
      usageLoadedAt = newChatUsageCheckFailed ? 0 : Date.now();
      syncNewChatHarnessLimitLabels();
      scheduleNewChatLimitExpiry();
      syncNewChatHarnessUi();
    }
  }
}

/**
 * @param {string} harness
 * @returns {{ harness: string, seq: number }}
 */
export function beginNewChatHarnessStatusCheck(harness) {
  return newChatHarnessStatusTracker.begin(harness);
}

/**
 * Whether a token is the newest request for its own harness, independent of the current
 * selection. Use this to gate cache writes; UI writes additionally require it to be selected.
 *
 * @param {{ harness: string, seq: number } | null | undefined} token
 * @returns {boolean}
 */
export function isNewChatHarnessStatusLatest(token) {
  return newChatHarnessStatusTracker.isLatest(token);
}

/**
 * Toggle the loading/disabled state of the “Create chat” button while a chat is being created.
 * @param {boolean} busy
 */
export function setNewChatCreateBusy(busy) {
  const btn = document.getElementById('chat-new-create');
  if (!btn) return;
  btn.classList.toggle('is-loading', busy);
  btn.setAttribute('aria-busy', busy ? 'true' : 'false');
  if (busy) {
    if (btn.dataset.originalLabel === undefined) btn.dataset.originalLabel = btn.textContent;
    btn.textContent = t('chat.creating');
    btn.disabled = true;
  } else {
    if (btn.dataset.originalLabel !== undefined) {
      btn.textContent = btn.dataset.originalLabel;
      delete btn.dataset.originalLabel;
    }
    if (!document.getElementById('chat-new-modal')?.hidden) syncNewChatHarnessUi();
  }
}

/**
 * @param {unknown} value
 * @returns {'sdk' | 'openrouter' | 'opencode' | 'codebuddy' | 'deepseek' | 'mistral' | 'zai' | 'mimo' | 'antigravity' | 'codex' | 'qwen' | 'claude'}
 */
export function normalizeNewChatHarness(value) {
  return normalizeNewChatHarnessId(value, { localIds: localChatHarnessIds });
}

export function getSelectedNewChatHarness() {
  const harnessSel = document.getElementById('chat-new-harness-select');
  return normalizeNewChatHarness(harnessSel?.value || 'sdk');
}

/**
 * Keep a visible selection when an inherited harness is disabled or not loaded yet.
 * @param {HTMLSelectElement} select
 * @param {string} harness
 */
export function selectNewChatHarness(select, harness) {
  select.value = resolveHarnessSelectValue({
    current: harness,
    options: Array.from(select.options, (option) => option.value),
    fallback: select.value,
  });
}

/**
 * Rebuild the injected local `<option>` rows from enabled local `capabilities.chat`
 * plugins and update the allowlist used by {@link normalizeNewChatHarness}.
 * Labels come from the plugin manifest and are written as textContent only.
 *
 * @param {unknown} catalog `{ items: [...] }` GET /api/harness-catalog/harnesses
 */
function applyLocalChatHarnessOptions(catalog) {
  const options = listEnabledLocalChatHarnessOptions(catalog);
  localChatHarnessIds.clear();
  for (const option of options) {
    localChatHarnessIds.add(option.id);
  }
  const select = document.getElementById('chat-new-harness-select');
  if (!(select instanceof HTMLSelectElement)) return;
  const previousValue = select.value;
  for (const existing of Array.from(select.querySelectorAll('option[data-local-harness="1"]'))) {
    existing.remove();
  }
  for (const option of options) {
    const element = document.createElement('option');
    element.value = option.id;
    element.textContent = option.label;
    element.dataset.localHarness = '1';
    select.appendChild(element);
  }
  if (Array.from(select.options).some((option) => option.value === previousValue)) select.value = previousValue;
  syncNewChatAgentModelPicker();
}

let localCatalogRequest;
let localCatalogScope;
let localCatalogLoadedAt = 0;

/**
 * Fetch and apply the enabled local chat plugins. Best-effort: a catalog failure
 * keeps the previous allowlist and never breaks the new-chat modal.
 *
 * @returns {Promise<void>}
 */
export async function refreshLocalChatHarnessOptions() {
  try {
    const harness = getSelectedNewChatHarness();
    const profile = readHarnessAccountSelector(harness);
    const scope = JSON.stringify(profile ? { harness, profile } : {});
    if (localCatalogRequest?.scope === scope) return await localCatalogRequest.promise;
    // A previous account's response may arrive after switching back to a cached scope.
    localCatalogRequest = null;
    if (scope === localCatalogScope && Date.now() - localCatalogLoadedAt < 30_000) return;
    const promise = api.getHarnessCatalog(profile ? { harness, profile } : {}).then((catalog) => {
      if (localCatalogRequest?.promise !== promise) return;
      applyLocalChatHarnessOptions(catalog);
      localCatalogScope = scope;
      localCatalogLoadedAt = Date.now();
    }).finally(() => {
      if (localCatalogRequest?.promise === promise) localCatalogRequest = null;
    });
    localCatalogRequest = { scope, promise };
    await promise;
  } catch {
    // Keep the previous allowlist.
  }
}

/** Harness readiness error shown in the new-chat modal. Resolved lazily so i18n is initialized. */
function getNewChatHarnessError(harness) {
  return t(resolveHarnessUiMeta(harness).newChatErrorKey);
}

/** Whether the modal creates a plain chat through `POST /api/chats`, not a fork or delegation. */
function isPlainNewChat() {
  return !(newChatModalState.forkSourceChatId || newChatModalState.monitorSourceChatId
    || newChatModalState.buildPlanSourceChatId || newChatModalState.passMessageSourceChatId
    || newChatModalState.todoAgentModalSubmit);
}

/**
 * Write readiness to the new-chat hint and Create button.
 * A check in flight never holds back a plain new chat: `POST /api/chats` verifies readiness again,
 * and neither does a check that could not finish. Only a known problem (limit, not ready, no
 * model) blocks it. A blocked button stays clickable so that a tap can show the reason; it is
 * really disabled only while a create request runs.
 * @param {string} resolvedHarness
 * @param {boolean | null} readiness
 * @param {string} [errorMessage]
 */
function renderNewChatHarnessUi(resolvedHarness, readiness, errorMessage) {
  const model = document.getElementById('chat-new-model-select')?.value || '';
  const hasModel = localChatHarnessIds.has(resolvedHarness)
    || chatRuntime.chatModelSelectApi?.getModelOptionsForHarness(resolvedHarness).some((row) => row.value === model);
  const limit = resolveNewChatUsageLimit(newChatUsageLockouts, resolvedHarness, model);
  const statusPending = !!newChatHarnessStatusTracker.getInFlight(resolvedHarness)
    || (readiness === null && !newChatHarnessStatusTracker.isSelectionSettled(resolvedHarness));
  const checking = statusPending && readiness !== false && (readiness === null || !hasModel);
  // Forks and delegations have no server readiness gate, so they still wait for the check.
  const serverVerifiesCreate = isPlainNewChat();
  const unverified = checking || (readiness === null && hasModel);
  const uiState = resolveNewChatHarnessUiState(
    limit ? false : unverified ? (serverVerifiesCreate ? true : null) : hasModel ? readiness : false,
    newChatModalState.chatCreateInFlight,
  );
  const createBtn = document.getElementById('chat-new-create');
  const hint = document.getElementById('chat-new-sdk-hint');
  if (createBtn) {
    createBtn.disabled = newChatModalState.chatCreateInFlight === true;
    createBtn.setAttribute('aria-disabled', uiState.disableCreate ? 'true' : 'false');
    createBtn.setAttribute('aria-describedby', 'chat-new-sdk-hint');
  }
  if (!hint) return;
  hint.hidden = false;
  hint.dataset.tone = limit || readiness === false || ((!hasModel || readiness === null) && !checking)
    ? 'error' : checking ? 'checking' : 'success';
  if (limit) {
    const time = getNewChatLimitResetTime(limit);
    hint.textContent = limit.code === 'model_unavailable'
      ? t('chat.newUnavailable')
      : time ? t('chat.newLimitReset', { time }) : t('chat.newLimit');
  } else if (readiness === false) {
    hint.textContent = errorMessage || newChatHarnessErrors.get(resolvedHarness) || getNewChatHarnessError(resolvedHarness);
  } else {
    hint.textContent = checking ? (serverVerifiesCreate ? '' : t('chat.newChecking'))
      : readiness === null || !hasModel ? t('chat.newAvailabilityUnknown')
        : t(newChatUsageCheckFailed ? 'chat.newLimitsUnknown' : 'chat.newReady');
  }
  syncNewChatAgentModelPicker();
}

/**
 * Synchronously mirror the cached readiness of a harness into the hint and Create button.
 * Used on modal open and on harness change, before the status request resolves.
 * @param {string} [harness]
 * @returns {boolean | null}
 */
export function syncNewChatHarnessUi(harness = getSelectedNewChatHarness()) {
  const resolvedHarness = normalizeNewChatHarness(harness);
  const readiness = getNewChatHarnessReadiness(resolvedHarness);
  renderNewChatHarnessUi(resolvedHarness, readiness);
  syncNewChatAccountRow(resolvedHarness);
  return readiness;
}

/**
 * Apply a status response for a harness.
 *
 * A superseded response (a newer request for the same harness exists) is dropped entirely.
 * Otherwise the harness' readiness cache is always updated — even when it is not selected —
 * while only the selected harness reaches the hint/button/model picker.
 *
 * @param {string} harness
 * @param {boolean | null} ready
 * @param {string} [errorMessage]
 * @param {{ harness: string, seq: number } | null} [token]
 */
export function applyNewChatHarnessStatus(harness, ready, errorMessage, token, profile = null) {
  const resolvedHarness = normalizeNewChatHarness(harness);
  if (token && !isNewChatHarnessStatusLatest(token)) return;
  if (errorMessage) newChatHarnessErrors.set(resolvedHarness, errorMessage);
  else newChatHarnessErrors.delete(resolvedHarness);
  setNewChatHarnessReadyCache(resolvedHarness, ready, profile);
  if (resolvedHarness !== getSelectedNewChatHarness()) return syncNewChatAgentModelPicker();
  // Render the effective readiness: for OpenCode a raw `true` stays unknown until its catalog
  // confirmed models for the current catalog/settings generation.
  renderNewChatHarnessUi(resolvedHarness, getNewChatHarnessReadiness(resolvedHarness), errorMessage);
}

/**
 * The status request itself failed (timeout, dropped connection). That says nothing about the
 * harness, so a confirmed readiness stays and anything else becomes unknown, never "not ready".
 *
 * @param {string} harness
 * @param {string} message
 * @param {{ harness: string, seq: number } | null} [token]
 */
export function applyNewChatHarnessCheckFailure(harness, message, token) {
  if (token && !isNewChatHarnessStatusLatest(token)) return;
  const known = readHarnessReady(harness) === true;
  applyNewChatHarnessStatus(harness, known ? true : null, known ? undefined : message, token);
  // Background preloading still waits before it asks again.
  lastFailure.set(normalizeHarnessUiId(harness, 'sdk'), Date.now());
}

export function isEmbedWidgetMode() {
  return typeof document !== 'undefined' && document.body?.classList.contains('embed-mode');
}

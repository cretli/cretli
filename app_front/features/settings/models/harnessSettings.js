import { html, render } from 'lit';
import { apiFetchJson } from '../../../core/api/runtime.js';
import { resolveSettingsNodeIcon } from '../settingsTreeIcons.js';
import { accountDisplayName, accountStateLabel, isManagedHarness } from '../../accounts/accountsModel.js';
import { checkProvider, hasConnectionCheck, selectedAccount } from './providerCheck.js';
import { navigateSpa } from '../../../app/appShell/spaNavigationBridge.js';
import { configurationState } from '../../../state/index.js';
/**
 * Harness tab: enable/disable backends and the default new-chat harness.
 */
import * as api from '../../../core/api/index.js';
import { t } from '../../../i18n/index.js';
import {
  DEFAULT_HARNESS_ORDER,
  isHarnessEnabled,
  listEnabledHarnesses,
  normalizeHarnessOrder,
} from '../../../../lib/harness-enabled.js';
import { readLastNewChatExecutor } from '../../chat/services/newChatLastSelection.js';
import { initHarnessOrderDrag } from '../../chat/harnessOrderDrag.js';
import {
  loadHarnessModelUsage,
  readHarnessModelUsage,
} from '../../chat/harnessModelUsage.js';
import { shouldLoadHarnessModelCatalogs, resolveHarnessSelectValue } from '../../chat/harnessSettingsLoad.js';
import { favoriteStarHtml, hasFavoriteHarness, subscribeToFavoriteModelChanges } from '../../chat/modelFavoriteMarker.js';
import { initLocalHarnessPlugins, refreshLocalHarnessPlugins } from '../localHarnessPlugins.js';
import { attachHarnessHealthRow } from '../../harness-health/harnessHealthCard.js';
import { initHarnessDiagnostics, refreshHarnessDiagnosticsPanel } from '../../harness-health/harnessDiagnostics.js';
import { initHarnessModelRoleConfig, refreshHarnessModelRoleConfigPanel } from '../../harness-health/harnessModelRoleConfig.js';
import { initHarnessBenchmarkSources, refreshHarnessBenchmarkSourcesPanel } from '../../harness-health/harnessBenchmarkSources.js';
import { initHarnessModelStats, refreshHarnessModelStatsPanel } from '../../harness-health/harnessModelStats.js';
import { listHarnessUiMeta, normalizeHarnessUiId } from '../../../core/harness/harnessUiRegistry.js';
import { initHarnessVersionCards } from '../harnessVersionCard.js';
import { harnessTierOf } from '../../../../lib/harness-tiers.js';
import { harnessStateText, resolveHarnessState } from '../settingsHarnessState.js';

/** @typedef {'sdk' | 'openrouter' | 'opencode' | 'codebuddy' | 'deepseek' | 'mistral' | 'zai' | 'mimo' | 'antigravity' | 'codex' | 'qwen' | 'claude'} NewChatHarness */

/** @type {NewChatHarness} */
let cachedDefaultHarness = 'sdk';
/** @type {string[]} */
let cachedHarnessOrder = DEFAULT_HARNESS_ORDER.slice();
/** @type {string[]} */
let cachedEnabledHarnesses = listEnabledHarnesses(undefined, cachedHarnessOrder);
/** @type {object|null} */
let cachedHarnessStatus = null;
/** @type {Record<string, { enabled: number, total: number }>} */
let cachedHarnessModelUsage = Object.create(null);
let harnessSettingsLoadSeq = 0;
let accountListing = null;
const openPage = settingsTab => navigateSpa({ panel: 'settings', settingsTab }, { explicit: true });
const providerText = (key, params = {}) => t('settings.ai.provider.' + key, params);

function renderDefaultSummary() {
  const host = document.getElementById('harness-new-chat-summary');
  if (!host) return;
  const last = readLastNewChatExecutor();
  const provider = harnessCatalog().find(row => row.id === last.harness);
  const choice = provider && last.model ? provider.label + ' · ' + last.model : '';
  render(html`
    ${choice ? providerText('last', { choice }) : ''}
    <button class="provider-roles-link" type="button" @click=${() => openPage('harness-overview-roles')}>
      ${providerText('roles')}
    </button>
  `, host);
}

function renderProviderActions(host, row) {
  const listing = accountListing;
  const profile = selectedAccount(listing, row.id);
  const managed = listing?.enabled && isManagedHarness(listing, row.id);
  const account = profile ? accountDisplayName(profile) + (profile.usable ? '' : ' · ' + accountStateLabel(profile))
    : providerText('chooseAccount');
  let result = '';
  const check = async () => {
    if (result === 'checking') return;
    result = 'checking';
    paint();
    result = await checkProvider(row.id, listing, path =>
      apiFetchJson(path, { cache: 'no-store' }, 'checkProvider', { timeoutMs: 15000 }));
    if (host.isConnected) paint();
  };
  const paint = () => render(html`
    ${managed ? html`<button type="button" class="provider-account" @click=${() => openPage('accounts')}>
      <span class="mdi mdi-account-outline" aria-hidden="true"></span>
      ${providerText('account', { account })}
    </button>` : ''}
    <div class="cr-row">
      <cr-bar-button @click=${() => openPage(row.tab)}>${t('settings.ai.pages.keys')}</cr-bar-button>
      <cr-bar-button data-check-provider=${row.id} ?disabled=${result === 'checking'} @click=${check}>
        ${providerText(hasConnectionCheck(row.id) ? 'test' : 'verify')}
      </cr-bar-button>
    </div>
    <div role="status" class="cr-hint" data-result=${result}>${result ? providerText(result) : ''}</div>
  `, host);
  paint();
}

function updateModelCount(button, id) {
  const usage = readHarnessModelUsage(cachedHarnessModelUsage, id);
  const label = t('settings.ai.pages.models');
  button.textContent = usage.total ? label + ' · ' + usage.enabled + '/' + usage.total : label;
  button.title = usage.total ? t('settings.harnessModelUsageHint', usage) : t('settings.ai.usageNoneHint');
  button.setAttribute('aria-label', label + ' · ' + button.title);
}


/**
 * @param {unknown} value
 * @returns {NewChatHarness}
 */
function normalizeDefaultHarness(value) {
  return /** @type {NewChatHarness} */ (normalizeHarnessUiId(value, 'sdk'));
}

/**
 * @returns {NewChatHarness}
 */
export function getDefaultNewChatHarness() {
  return cachedDefaultHarness;
}

/**
 * @returns {string[]}
 */
export function getEnabledHarnessIds() {
  return cachedEnabledHarnesses.slice();
}

/**
 * @returns {string[]}
 */
export function getHarnessOrder() {
  return cachedHarnessOrder.slice();
}

/**
 * @param {unknown} ids
 */
export function applyHarnessOrder(ids) {
  cachedHarnessOrder = normalizeHarnessOrder(ids);
}

/**
 * @param {unknown} harness
 * @returns {boolean}
 */
export function isHarnessEnabledInSettings(harness) {
  return isHarnessEnabled(harness, cachedEnabledHarnesses);
}

/**
 * @param {unknown} ids
 */
export function applyEnabledHarnesses(ids) {
  cachedEnabledHarnesses = listEnabledHarnesses(ids, cachedHarnessOrder);
  if (!isHarnessEnabled(cachedDefaultHarness, cachedEnabledHarnesses)) {
    cachedDefaultHarness = /** @type {NewChatHarness} */ (cachedEnabledHarnesses[0] || 'sdk');
  }
  fillHarnessChoiceSelects();
}

/**
 * Applies default harness to the new-chat modal select when present.
 */
export function applyDefaultNewChatHarnessToModal() {
  const harnessSel = document.getElementById('chat-new-harness-select');
  if (!(harnessSel instanceof HTMLSelectElement)) return;
  fillNativeHarnessSelect(harnessSel);
  if (isHarnessEnabled(cachedDefaultHarness, cachedEnabledHarnesses)) {
    harnessSel.value = cachedDefaultHarness;
  }
}

function harnessCatalog() {
  return listHarnessUiMeta().map((meta) => ({
    id: meta.id,
    tab: meta.settingsTab,
    label: t(meta.settingsLabelKey),
    statusMissingKey: meta.statusMissingKey,
  }));
}

function harnessRows() {
  const byId = new Map(harnessCatalog().map((row) => [row.id, row]));
  return cachedHarnessOrder.map((id) => byId.get(id)).filter(Boolean);
}

function enabledHarnessOptions() {
  return harnessRows()
    .filter((row) => isHarnessEnabled(row.id, cachedEnabledHarnesses))
    .map((row) => ({
      value: row.id,
      label: row.label,
    }));
}

/**
 * @param {HTMLSelectElement} selectEl
 */
function fillNativeHarnessSelect(selectEl) {
  const current = selectEl.value;
  const options = enabledHarnessOptions();
  const localOptions = Array.from(selectEl.querySelectorAll('option[data-local-harness="1"]'));
  selectEl.replaceChildren();
  for (const option of options) {
    const el = document.createElement('option');
    el.value = option.value;
    el.textContent = option.label;
    selectEl.appendChild(el);
  }
  selectEl.append(...localOptions);
  // A usage/cache refresh must never drop the user's current choice when it is still available.
  const nextValue = resolveHarnessSelectValue({
    current,
    options: Array.from(selectEl.options, (option) => option.value),
    fallback: cachedDefaultHarness,
  });
  if (nextValue) selectEl.value = nextValue;
}

function fillHarnessChoiceSelects() {
  const defaultEl = document.getElementById('default-new-chat-harness-select');
  if (defaultEl?.tagName === 'CR-BAR-SELECT') {
    defaultEl.options = enabledHarnessOptions();
    defaultEl.value = cachedDefaultHarness;
  }
  const newChatEl = document.getElementById('chat-new-harness-select');
  if (newChatEl instanceof HTMLSelectElement) fillNativeHarnessSelect(newChatEl);
}

function renderHarnessSetupStatus(data) {
  const listEl = document.getElementById('harness-setup-status');
  if (!listEl) return;
  const status = data?.harnessStatus || cachedHarnessStatus;
  if (data?.harnessStatus) cachedHarnessStatus = data.harnessStatus;
  if (!status) {
    listEl.replaceChildren();
    return;
  }
  listEl.replaceChildren();
  for (const row of harnessRows()) {
    const item = document.createElement('li');
    item.className = 'cr-card harness-setup-status-row';
    item.dataset.harnessId = row.id;
    const dragBtn = document.createElement('button');
    dragBtn.type = 'button';
    dragBtn.className = 'harness-setup-drag';
    dragBtn.setAttribute('aria-label', t('settings.harnessReorderHandle', { label: row.label }));
    const dragIcon = document.createElement('span');
    dragIcon.className = 'mdi mdi-drag';
    dragIcon.setAttribute('aria-hidden', 'true');
    dragBtn.append(dragIcon);
    const enableLabel = document.createElement('label');
    enableLabel.className = 'cr-check harness-setup-enable';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.dataset.harnessId = row.id;
    checkbox.checked = isHarnessEnabled(row.id, cachedEnabledHarnesses);
    checkbox.setAttribute('aria-label', `${row.label}: ${t('settings.harnessEnabledLabel')}`);
    checkbox.addEventListener('change', () => {
      void saveEnabledHarnessesFromUi();
    });
    const enableText = document.createElement('span');
    enableText.textContent = t(checkbox.checked ? 'settings.harnessEnabledLabel' : 'settings.harnessDisabledLabel');
    enableLabel.append(checkbox, enableText);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'harness-setup-status-item';
    const state = resolveHarnessState(status, row.id);
    const ready = state === 'ready';
    const detail = harnessStateText(state, row, t);
    btn.classList.toggle('is-ready', ready);
    btn.classList.toggle('is-missing', !ready && state !== 'unverified');
    btn.classList.toggle('is-disabled-harness', !checkbox.checked);
    const name = document.createElement('strong');
    name.textContent = row.label;
    const icon = resolveSettingsNodeIcon({ id: 'harness-' + row.id });
    if (icon?.kind === 'img') {
      const logo = document.createElement('img');
      logo.src = icon.src;
      logo.alt = '';
      btn.append(logo);
    }
    btn.append(name);
    if (row.id === cachedDefaultHarness) {
      const badge = document.createElement('span');
      badge.className = 'cr-badge provider-default';
      badge.textContent = providerText('default');
      btn.append(' ', badge);
    }
    if (hasFavoriteHarness(row.id)) {
      btn.insertAdjacentHTML('beforeend', ` ${favoriteStarHtml()}`);
    }
    btn.addEventListener('click', () => openPage(row.tab));
    const usageEl = document.createElement('button');
    usageEl.type = 'button';
    usageEl.className = 'harness-setup-usage';
    usageEl.addEventListener('click', () => openPage(`harness-${row.id}-models`));
    updateModelCount(usageEl, row.id);
    // The tier pill flows inside the status button (like the favourite star) so it never
    // takes width from the row on narrow screens.
    const tier = harnessTierOf(row.id);
    if (tier !== 'available') {
      const tierEl = document.createElement('span');
      tierEl.className = 'cr-badge harness-tier-badge';
      tierEl.dataset.tier = tier;
      tierEl.textContent = t(tier === 'recommended' ? 'settings.harnessTierRecommended' : 'settings.harnessTierExperimental');
      tierEl.title = t(tier === 'recommended' ? 'settings.harnessTierRecommendedHint' : 'settings.harnessTierExperimentalHint');
      btn.append(' ', tierEl);
    }
    const description = document.createElement('span');
    description.className = 'harness-setup-detail';
    description.textContent = selectedAccount(accountListing, row.id)?.legacy === false
      ? providerText('hostStatus', { detail }) : detail;
    btn.append(description);
    item.append(dragBtn, enableLabel, btn, usageEl);
    listEl.appendChild(item);
    // Lazy health card: chevron lives in the row, the card wraps to its own line.
    attachHarnessHealthRow(item, row.id, row.label);
    const actions = document.createElement('div');
    actions.className = 'provider-actions';
    item.querySelector('.harness-health-toggle').after(actions);
    renderProviderActions(actions, row);
  }
}

function emitHarnessListChanged() {
  configurationState.enabledHarnesses.set({
    enabledHarnesses: getEnabledHarnessIds(),
    harnessOrder: getHarnessOrder(),
  });
}

async function saveHarnessOrderFromUi(ids) {
  const statusEl = document.getElementById('harness-enabled-save-status');
  applyHarnessOrder(ids);
  applyEnabledHarnesses(cachedEnabledHarnesses);
  fillHarnessChoiceSelects();
  if (statusEl) statusEl.textContent = t('settings.harnessEnabledSaving');
  try {
    const data = await api.patchSettings({ harnessOrder: normalizeHarnessOrder(ids) });
    if (!data?.ok) {
      if (statusEl) statusEl.textContent = data?.error || t('settings.harnessOrderSaveError');
      return;
    }
    applyHarnessOrder(data.harnessOrder);
    applyEnabledHarnesses(data.enabledHarnesses);
    cachedDefaultHarness = normalizeDefaultHarness(data.defaultNewChatHarness);
    defaultsLoadedAt = Date.now();
    fillHarnessChoiceSelects();
    if (statusEl) statusEl.textContent = t('settings.harnessOrderSaved');
    emitHarnessListChanged();
  } catch {
    if (statusEl) statusEl.textContent = t('settings.harnessOrderSaveError');
  }
}

function readEnabledHarnessesFromUi() {
  const listEl = document.getElementById('harness-setup-status');
  if (!listEl) return [];
  return [...listEl.querySelectorAll('input[data-harness-id]')]
    .filter((el) => el instanceof HTMLInputElement && el.checked)
    .map((el) => String(el.dataset.harnessId || ''))
    .filter(Boolean);
}

async function saveEnabledHarnessesFromUi() {
  const statusEl = document.getElementById('harness-enabled-save-status');
  const next = readEnabledHarnessesFromUi();
  if (next.length === 0) {
    applyEnabledHarnesses(cachedEnabledHarnesses);
    renderHarnessSetupStatus({ harnessStatus: cachedHarnessStatus });
    if (statusEl) statusEl.textContent = t('settings.harnessEnabledNeedOne');
    return;
  }
  const seq = ++harnessSettingsLoadSeq;
  const previous = cachedEnabledHarnesses;
  const previousDefault = cachedDefaultHarness;
  const restore = () => {
    cachedDefaultHarness = previousDefault;
    applyEnabledHarnesses(previous);
    renderHarnessSetupStatus({ harnessStatus: cachedHarnessStatus });
  };
  applyEnabledHarnesses(next);
  renderHarnessSetupStatus({ harnessStatus: cachedHarnessStatus });
  if (statusEl) statusEl.textContent = t('settings.harnessEnabledSaving');
  try {
    const data = await api.patchSettings({ enabledHarnesses: next });
    if (seq !== harnessSettingsLoadSeq) return;
    if (!data?.ok) {
      restore();
      if (statusEl) statusEl.textContent = data?.error || t('settings.harnessEnabledSaveError');
      return;
    }
    applyHarnessOrder(data.harnessOrder);
    applyEnabledHarnesses(data.enabledHarnesses || next);
    cachedDefaultHarness = normalizeDefaultHarness(data.defaultNewChatHarness);
    defaultsLoadedAt = Date.now();
    fillHarnessChoiceSelects();
    renderHarnessSetupStatus(data);
    if (statusEl) statusEl.textContent = t('settings.harnessEnabledSaved');
    emitHarnessListChanged();
  } catch {
    if (seq !== harnessSettingsLoadSeq) return;
    restore();
    if (statusEl) statusEl.textContent = t('settings.harnessEnabledSaveError');
  }
}

let defaultsLoadedAt = 0;

/**
 * @param {{ includeModelUsage?: boolean }} [options]
 */
async function loadDefaultHarnessFromServer(options = {}) {
  const includeModelUsage = options.includeModelUsage === true;
  const seq = ++harnessSettingsLoadSeq;
  const field = document.getElementById('harness-default-field');
  const loading = document.getElementById('harness-setup-loading');
  const showLoadState = (key) => {
    if (!field?.hidden || !loading) return;
    loading.dataset.i18n = key;
    loading.textContent = t(key);
  };
  showLoadState('settings.ai.stateChecking');
  try {
    const [data, profiles] = await Promise.all([
      api.getSettings(),
      includeModelUsage ? api.getIntegrationProfiles().catch(() => null) : accountListing,
    ]);
    if (seq !== harnessSettingsLoadSeq) return;
    accountListing = profiles;
    if (!data?.ok) {
      showLoadState('settings.ai.stateNoData');
      return;
    }
    applyHarnessOrder(data.harnessOrder);
    applyEnabledHarnesses(data.enabledHarnesses);
    cachedDefaultHarness = normalizeDefaultHarness(data.defaultNewChatHarness);
    defaultsLoadedAt = Date.now();
    fillHarnessChoiceSelects();
    renderDefaultSummary();
    if (field) field.hidden = false;
    if (loading) loading.hidden = true;
    renderHarnessSetupStatus(data);
    if (!includeModelUsage) return;
    void loadHarnessModelUsage(data).catch(() => Object.create(null)).then(usage => {
      if (seq !== harnessSettingsLoadSeq) return;
      cachedHarnessModelUsage = usage;
      for (const button of document.querySelectorAll('#harness-setup-status .harness-setup-usage')) {
        updateModelCount(button, button.closest('li').dataset.harnessId);
      }
    });
  } catch {
    if (seq === harnessSettingsLoadSeq) showLoadState('settings.ai.stateNoData');
  }
}

function isHarnessSettingsPanelActive() {
  const panel = document.getElementById('settings-panel');
  if (!panel?.classList.contains('active')) return false;
  const tab = panel.dataset?.activeSettingsTab
    || document.querySelector('#settings-tabs .settings-tab.active')?.dataset?.settingsTab;
  return tab === 'harness';
}

/**
 * Settings defaults for New chat (GET /api/settings only — no model catalogs).
 *
 * @returns {Promise<void>}
 */
export function ensureHarnessDefaultsLoaded() {
  if (Date.now() - defaultsLoadedAt < 30_000) return Promise.resolve();
  return loadDefaultHarnessFromServer({ includeModelUsage: false });
}

/**
 * Initializes harness defaults UI (Settings → Harness).
 */
export function initHarnessSettings() {
  initHarnessVersionCards();
  initLocalHarnessPlugins();
  initHarnessDiagnostics();
  initHarnessModelRoleConfig();
  initHarnessBenchmarkSources();
  initHarnessModelStats();
  const selectEl = document.getElementById('default-new-chat-harness-select');
  const saveBtn = document.getElementById('default-new-chat-harness-save-btn');
  const statusEl = document.getElementById('default-new-chat-harness-save-status');
  subscribeToFavoriteModelChanges(() => {
    if (isHarnessSettingsPanelActive()) renderHarnessSetupStatus({ harnessStatus: cachedHarnessStatus });
  });
  window.addEventListener('cr-lang-changed', () => {
    fillHarnessChoiceSelects();
    void loadDefaultHarnessFromServer({ includeModelUsage: false });
  });
  for (const meta of listHarnessUiMeta()) {
    configurationState.onModelsChanged(meta.id, () => {
      if (!isHarnessSettingsPanelActive()) return;
      if (!shouldLoadHarnessModelCatalogs('models-changed')) return;
      void loadDefaultHarnessFromServer({ includeModelUsage: true });
    });
  }
  const listEl = document.getElementById('harness-setup-status');
  if (listEl) {
    initHarnessOrderDrag({
      listEl,
      onOrderChange: (ids) => {
        void saveHarnessOrderFromUi(ids);
      },
    });
  }
  if (!selectEl || !saveBtn) return;
  saveBtn.addEventListener('click', () => {
    const value = normalizeDefaultHarness(selectEl.value);
    if (statusEl) statusEl.textContent = t('settings.harnessDefaultsSaving');
    api.patchSettings({ defaultNewChatHarness: value }).then((data) => {
      if (!data?.ok) {
        if (statusEl) statusEl.textContent = data?.error || t('settings.harnessDefaultsSaveError');
        return;
      }
      cachedDefaultHarness = normalizeDefaultHarness(data.defaultNewChatHarness);
      defaultsLoadedAt = Date.now();
      applyHarnessOrder(data.harnessOrder);
      applyEnabledHarnesses(data.enabledHarnesses);
      if (statusEl) statusEl.textContent = t('settings.harnessDefaultsSaved');
      renderHarnessSetupStatus(data);
      configurationState.defaultHarness.set(cachedDefaultHarness);
    }).catch(() => {
      if (statusEl) statusEl.textContent = t('settings.harnessDefaultsSaveError');
    });
  });
}

export function refreshHarnessSettingsPanel(tabId = 'harness') {
  if (tabId === 'harness') void loadDefaultHarnessFromServer({ includeModelUsage: shouldLoadHarnessModelCatalogs('settings') });
  if (tabId === 'harness-overview-plugins') void refreshLocalHarnessPlugins();
  if (tabId === 'harness-overview-diagnostics') void refreshHarnessDiagnosticsPanel();
  if (tabId === 'harness-overview-roles') void refreshHarnessModelRoleConfigPanel();
  if (tabId === 'harness-overview-sources') void refreshHarnessBenchmarkSourcesPanel();
  if (tabId === 'harness-overview-statistics') void refreshHarnessModelStatsPanel();
}

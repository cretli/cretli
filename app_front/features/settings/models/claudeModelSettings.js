import { withSavedClaudeVariants } from '../../chat/savedClaudeVariants.js';
import { configurationState } from '../../../state/index.js';
/**
 * Settings UI: Claude Agent SDK model catalog and chat visibility toggles.
 */
import * as api from '../../../core/api/index.js';
import { t } from '../../../i18n/index.js';
import {
  enrichCatalogEntryMetaList,
  groupModelCatalogForSettings,
  normalizeModelCatalogSortMode,
} from '../../../../lib/model-catalog-meta.js';
import { readStorageValueWithAlias, writeStorageValueWithAlias } from '../../../lib/storageKeyAlias.js';
import { replaceChildrenWithHtml } from './renderHtmlList.js';
import { escapeHtml } from '../../chat/chatHtmlUtils.js';
import { bindFavoriteModelList, favoriteModelButtonHtml, isFavoriteModel, subscribeToFavoriteModelChanges } from '../../chat/modelFavoriteMarker.js';
import { bindModelRoleShortcut, modelRoleButtonHtml } from './modelRoleShortcut.js';
import { decodeModelValue, encodeModelValue } from '../../../../lib/model-catalog.js';

const CLAUDE_MODEL_SETTINGS_SORT_LS_KEY = 'cretli-claude-models-sort';
const CLAUDE_MODEL_SETTINGS_HARNESS = 'claude';

/** @type {import('../../../../lib/model-catalog.js').ModelCatalogEntry[]} */
let settingsModelCatalog = [];
/** @type {Set<string>} */
let draftEnabledKeys = new Set();
/** @type {boolean} */
let settingsLoaded = false;
/** @type {import('../../../../lib/model-catalog-meta.js').ModelCatalogSortMode} */
let settingsSortMode = 'provider';

/**
 * @param {Array<{ id?: string, name?: string, value?: string, label?: string, modelId?: string, group?: string, params?: unknown[], variantLabel?: string, contextWindowTokens?: number|null }>} models
 * @returns {import('../../../../lib/model-catalog.js').ModelCatalogEntry[]}
 */
function buildCatalogFromClaudeModels(models) {
  if (!Array.isArray(models)) return [];
  const hasEffortCatalog = models.some((row) => {
    const params = Array.isArray(row?.params) ? row.params : decodeModelValue(row?.value || row?.id).params;
    return params?.some((param) => param?.id === 'effort');
  });
  const effortRows = hasEffortCatalog
    ? models.filter((row) => {
      const params = Array.isArray(row?.params) ? row.params : decodeModelValue(row?.value || row?.id).params;
      return params?.some((param) => param?.id === 'effort');
    })
    : models.flatMap((row) => {
      const id = String(row?.value || row?.id || '').trim();
      if (!id) return [];
      const name = String(row?.label || row?.name || id).trim();
      return ['low', 'medium', 'high', 'xhigh', 'max'].map((effort) => ({
        ...row,
        value: encodeModelValue(id, [{ id: 'effort', value: effort }]),
        label: `${name} — ${effort.toUpperCase()}`,
        modelId: id,
        group: name,
        params: [{ id: 'effort', value: effort }],
        variantLabel: effort.toUpperCase(),
      }));
    });
  return effortRows
    .map((row) => {
      const id = String(row?.value || row?.id || '').trim();
      if (!id) return null;
      const name = String(row?.label || row?.name || id).trim();
      /** @type {import('../../../../lib/model-catalog.js').ModelCatalogEntry} */
      const entry = {
        value: id,
        label: name,
        modelId: String(row?.modelId || row?.id || id).trim(),
        group: String(row?.group || row?.name || row?.modelId || id).trim(),
        provider: 'anthropic',
      };
      if (Array.isArray(row?.params) && row.params.length > 0) entry.params = row.params;
      if (row?.variantLabel) entry.variantLabel = String(row.variantLabel);
      if (Number.isFinite(row?.contextWindowTokens)) entry.contextWindowTokens = row.contextWindowTokens;
      return entry;
    })
    .filter(Boolean);
}

function readSettingsSortMode() {
  try {
    const stored = readStorageValueWithAlias(localStorage, CLAUDE_MODEL_SETTINGS_SORT_LS_KEY, '');
    return normalizeModelCatalogSortMode(stored);
  } catch {
    return 'provider';
  }
}

function persistSettingsSortMode(mode) {
  settingsSortMode = normalizeModelCatalogSortMode(mode);
  try {
    writeStorageValueWithAlias(localStorage, CLAUDE_MODEL_SETTINGS_SORT_LS_KEY, settingsSortMode);
  } catch {
    /* ignore */
  }
}

/**
 * @param {Element | null} el
 * @returns {boolean}
 */
function isSortSelect(el) {
  return el instanceof HTMLSelectElement || el?.tagName === 'CR-BAR-SELECT';
}

/**
 * @param {Element | null} sortEl
 */
function fillSortOptions(sortEl) {
  if (!sortEl || sortEl.tagName !== 'CR-BAR-SELECT') return;
  sortEl.options = [
    { value: 'provider', label: t('settings.chatModelsSortProvider') },
    { value: 'alpha', label: t('settings.chatModelsSortAlpha') },
  ];
}

function syncSortSelectUi() {
  const sortEl = document.getElementById('claude-model-settings-sort');
  if (!isSortSelect(sortEl)) return;
  fillSortOptions(sortEl);
  sortEl.value = settingsSortMode;
}

/**
 * @param {string} query
 * @returns {import('../../../../lib/model-catalog.js').ModelCatalogEntry[]}
 */
function filterCatalogForSearch(query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return settingsModelCatalog.slice();
  return settingsModelCatalog.filter((row) => {
    const haystack = [row.label, row.group, row.modelId, row.providerLabel, row.value]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  });
}

/**
 * @param {import('../../../../lib/model-catalog.js').ModelCatalogEntry} entry
 * @param {string} groupName
 * @returns {string}
 */
function renderModelRowHtml(entry, groupName) {
  const checked = draftEnabledKeys.has(entry.value);
  const rowLabel = entry.label !== groupName ? entry.label : (entry.modelId || entry.value);
  const costLabel = entry.costLabel || '—';
  const favorite = isFavoriteModel(CLAUDE_MODEL_SETTINGS_HARNESS, entry.value);
  return (
    '<label class="chat-model-settings-row">'
    + '<input type="checkbox" class="claude-model-settings-checkbox" data-model-value="'
    + escapeHtml(entry.value)
    + '"'
    + (checked ? ' checked' : '')
    + ' />'
    + '<span class="chat-model-settings-row-body">'
    + '<span class="chat-model-settings-label">'
    + favoriteModelButtonHtml(CLAUDE_MODEL_SETTINGS_HARNESS, entry.value, favorite)
    + escapeHtml(rowLabel)
    + modelRoleButtonHtml(CLAUDE_MODEL_SETTINGS_HARNESS, entry.value)
    + '</span>'
    + '<span class="chat-model-settings-cost" title="'
    + escapeHtml(t('settings.chatModelsCostTooltip'))
    + '" aria-label="'
    + escapeHtml(t('settings.chatModelsCostTooltip'))
    + '">'
    + escapeHtml(costLabel)
    + '</span>'
    + '</span>'
    + '</label>'
  );
}

function renderModelSettingsList() {
  const listEl = document.getElementById('claude-model-settings-list');
  const searchInput = document.getElementById('claude-model-settings-search');
  if (!listEl) return;
  const query = searchInput ? String(searchInput.value || '') : '';
  const visibleRows = filterCatalogForSearch(query);
  if (visibleRows.length === 0) {
    replaceChildrenWithHtml(listEl, '<p class="settings-hint">' + escapeHtml(t('settings.harnessClaudeModelsEmpty')) + '</p>');
    updateModelSettingsSummary();
    updateToggleAllButtonLabel();
    return;
  }
  const grouped = groupModelCatalogForSettings(visibleRows, settingsSortMode);
  const html = [];
  for (const block of grouped) {
    if (block.type === 'flat') {
      html.push('<div class="chat-model-settings-group chat-model-settings-group-flat">');
      for (const entry of block.entries) {
        const groupName = entry.group || entry.modelId || entry.label;
        html.push(renderModelRowHtml(entry, groupName));
      }
      html.push('</div>');
      continue;
    }
    html.push(
      '<section class="chat-model-settings-provider" data-provider="'
      + escapeHtml(block.provider)
      + '">',
    );
    html.push(
      '<div class="chat-model-settings-provider-title">'
      + '<span class="chat-model-settings-provider-name">' + escapeHtml(block.providerLabel) + '</span>'
      + '<span class="chat-model-settings-provider-count">'
      + escapeHtml(t('settings.chatModelsProviderCount', {
        count: block.models.reduce((sum, model) => sum + model.entries.length, 0),
      }))
      + '</span>'
      + '</div>',
    );
    for (const model of block.models) {
      html.push('<div class="chat-model-settings-group">');
      html.push(
        '<div class="chat-model-settings-group-title">'
        + escapeHtml(model.group)
        + '</div>',
      );
      for (const entry of model.entries) {
        html.push(renderModelRowHtml(entry, model.group));
      }
      html.push('</div>');
    }
    html.push('</section>');
  }
  replaceChildrenWithHtml(listEl, html.join(''));
  updateModelSettingsSummary();
  updateToggleAllButtonLabel();
}

function getAllCatalogModelValues() {
  return settingsModelCatalog.map((row) => row.value);
}

function areAllCatalogModelsSelected() {
  const allValues = getAllCatalogModelValues();
  if (allValues.length === 0) return false;
  return allValues.every((value) => draftEnabledKeys.has(value));
}

function updateToggleAllButtonLabel() {
  const btn = document.getElementById('claude-model-settings-toggle-all-btn');
  if (!btn) return;
  btn.textContent = areAllCatalogModelsSelected()
    ? t('settings.chatModelsDeselectAll')
    : t('settings.chatModelsSelectAll');
}

function updateModelSettingsSummary() {
  const summaryEl = document.getElementById('claude-model-settings-summary');
  if (!summaryEl) return;
  const total = settingsModelCatalog.length;
  const enabled = draftEnabledKeys.size;
  if (total === 0) {
    summaryEl.textContent = t('settings.chatModelsLoading');
    return;
  }
  if (enabled === 0) {
    summaryEl.textContent = t('settings.chatModelsAllVisible', { total });
    return;
  }
  summaryEl.textContent = t('settings.chatModelsSelected', { enabled, total });
}

function setDraftEnabledKeys(keys) {
  const catalogValues = new Set(settingsModelCatalog.map((row) => row.value));
  draftEnabledKeys = new Set(
    (Array.isArray(keys) ? keys : [])
      .map((item) => String(item || '').trim())
      .filter(Boolean),
  );
  for (const key of [...draftEnabledKeys]) {
    if (catalogValues.has(key)) continue;
    const legacyDefault = settingsModelCatalog.find((row) => (
      row.modelId === key
      && Array.isArray(row.params)
      && row.params.some((param) => param?.id === 'effort' && param?.value === 'medium')
    ));
    if (!legacyDefault) continue;
    draftEnabledKeys.delete(key);
    draftEnabledKeys.add(legacyDefault.value);
  }
}

function readDraftEnabledKeysFromUi() {
  const listEl = document.getElementById('claude-model-settings-list');
  if (!listEl) return;
  // Only rendered rows are in the DOM; keys hidden by search or missing from the catalog must survive.
  listEl.querySelectorAll('.claude-model-settings-checkbox[data-model-value]').forEach((el) => {
    if (!(el instanceof HTMLInputElement)) return;
    const value = String(el.getAttribute('data-model-value') || '').trim();
    if (!value) return;
    if (el.checked) draftEnabledKeys.add(value);
    else draftEnabledKeys.delete(value);
  });
  updateModelSettingsSummary();
}

async function refreshClaudeStatusPanel() {
  const statusEl = document.getElementById('claude-harness-status');
  if (!statusEl) return;
  try {
    const data = await api.getClaudeStatus();
    if (data?.credentialsConfigured === false) {
      statusEl.textContent = t('settings.harnessClaudeNotReadyNoKey');
      return;
    }
    if (!data?.ok || !data.ready) {
      if (data?.sdkAvailable === false) {
        statusEl.textContent = t('settings.harnessClaudeNotReadySdkMissing');
        return;
      }
      statusEl.textContent = data?.error || t('settings.harnessClaudeNotReady');
      return;
    }
    statusEl.textContent = t('settings.harnessClaudeReady');
  } catch {
    statusEl.textContent = t('settings.harnessClaudeNotReady');
  }
}

async function loadClaudeModelSettingsData() {
  const statusEl = document.getElementById('claude-model-settings-status');
  const summaryEl = document.getElementById('claude-model-settings-summary');
  if (statusEl) statusEl.textContent = t('settings.chatModelsLoading');
  if (summaryEl) summaryEl.textContent = t('settings.chatModelsLoading');
  void refreshClaudeStatusPanel();
  try {
    const settingsData = await api.getSettings();
    const modelsData = await api.getClaudeModels();
    if (!modelsData?.ok) {
      settingsModelCatalog = [];
      settingsLoaded = true;
      syncSortSelectUi();
      renderModelSettingsList();
      if (statusEl) {
        statusEl.textContent = modelsData?.error || t('settings.harnessClaudeModelsEmpty');
      }
      return;
    }
    const enabledFromSettings = Array.isArray(settingsData?.claudeChatEnabledModels)
      ? settingsData.claudeChatEnabledModels
      : (Array.isArray(modelsData?.chatEnabledModels) ? modelsData.chatEnabledModels : []);
    settingsModelCatalog = enrichCatalogEntryMetaList(
      withSavedClaudeVariants(buildCatalogFromClaudeModels(
        Array.isArray(modelsData.catalog) && modelsData.catalog.length > 0
          ? modelsData.catalog
          : modelsData.models,
      ), enabledFromSettings),
    );
    if (enabledFromSettings.length > 0) {
      setDraftEnabledKeys(enabledFromSettings);
    } else if (!settingsLoaded) {
      setDraftEnabledKeys(settingsModelCatalog.map((row) => row.value));
    }
    settingsLoaded = true;
    syncSortSelectUi();
    renderModelSettingsList();
    if (statusEl) statusEl.textContent = '';
  } catch {
    settingsModelCatalog = [];
    settingsLoaded = true;
    syncSortSelectUi();
    renderModelSettingsList();
    if (statusEl) statusEl.textContent = t('settings.chatModelsLoadError');
  }
}

function toggleAllCatalogModelSettings() {
  const select = !areAllCatalogModelsSelected();
  for (const value of getAllCatalogModelValues()) {
    if (select) draftEnabledKeys.add(value);
    else draftEnabledKeys.delete(value);
  }
  renderModelSettingsList();
}

/**
 * Initializes Claude model settings panel (Settings → Harness).
 */
export function initClaudeModelSettings() {
  const listEl = document.getElementById('claude-model-settings-list');
  const saveBtn = document.getElementById('claude-model-settings-save-btn');
  const toggleAllBtn = document.getElementById('claude-model-settings-toggle-all-btn');
  const clearBtn = document.getElementById('claude-model-settings-clear-btn');
  const searchInput = document.getElementById('claude-model-settings-search');
  const sortSelect = document.getElementById('claude-model-settings-sort');
  const statusEl = document.getElementById('claude-model-settings-status');
  if (!listEl || !saveBtn) return;
  bindFavoriteModelList(listEl, () => renderModelSettingsList());
  bindModelRoleShortcut(listEl);
  subscribeToFavoriteModelChanges(() => renderModelSettingsList());
  settingsSortMode = readSettingsSortMode();
  syncSortSelectUi();
  window.addEventListener('cr-lang-changed', () => syncSortSelectUi());
  configurationState.onCredentialsChanged('claude', () => {
    void loadClaudeModelSettingsData();
  });
  listEl.addEventListener('change', (event) => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement)) return;
    if (!target.classList.contains('claude-model-settings-checkbox')) return;
    readDraftEnabledKeysFromUi();
  });
  if (searchInput) {
    searchInput.addEventListener('input', () => renderModelSettingsList());
  }
  if (sortSelect) {
    sortSelect.addEventListener('change', () => {
      if (!isSortSelect(sortSelect)) return;
      persistSettingsSortMode(sortSelect.value);
      renderModelSettingsList();
    });
  }
  if (toggleAllBtn) {
    toggleAllBtn.addEventListener('click', () => toggleAllCatalogModelSettings());
  }
  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      setDraftEnabledKeys([]);
      renderModelSettingsList();
    });
  }
  saveBtn.addEventListener('click', () => {
    readDraftEnabledKeysFromUi();
    const payload = Array.from(draftEnabledKeys);
    if (statusEl) statusEl.textContent = t('settings.chatModelsSaving');
    api.patchSettings({ claudeChatEnabledModels: payload }).then((data) => {
      if (!data?.ok) {
        if (statusEl) statusEl.textContent = data?.error || t('settings.chatModelsSaveError');
        return;
      }
      const savedKeys = data.claudeChatEnabledModels || payload;
      if (statusEl) statusEl.textContent = t('settings.chatModelsSaved');
      configurationState.publishModels('claude', { claudeChatEnabledModels: savedKeys });
    }).catch(() => {
      if (statusEl) statusEl.textContent = t('settings.chatModelsSaveError');
    });
  });
}

export function refreshClaudeModelSettingsPanel() {
  void loadClaudeModelSettingsData();
}

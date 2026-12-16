import { getCurrentLang, t } from '../../i18n/index.js';
import { getSettings, patchSettings } from '../../core/api/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { loadWhenShown } from './loadWhenShown.js';
import { navigateSpa } from '../../app/appShell/spaNavigationBridge.js';
import { getDefaultQuickReplies, setChatQuickRepliesSettings } from '../chat/chatQuickReplies.js';
import {
  QUICK_REPLY_AI_ACTION_TYPES,
  QUICK_REPLY_AI_INSTRUCTIONS_MAX_LENGTH,
  QUICK_REPLY_AI_MAX_COUNT,
  QUICK_REPLY_AI_MIN_COUNT,
  QUICK_REPLY_AI_MODES,
  getChatQuickRepliesSettings,
  isValidQuickRepliesList,
} from '../../../lib/chat-quick-replies.js';

const GLOBAL_SCOPE = '__global__';

/**
 * @param {string} tag
 * @param {Record<string, string>} [attrs]
 * @param {string} [text]
 * @returns {HTMLElement}
 */
function el(tag, attrs = {}, text = '') {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  if (text) node.textContent = text;
  return node;
}

/**
 * Labelled `cr-bar-select` field with an optional hint.
 *
 * @param {string} id
 * @param {string} label
 * @param {Array<{ value: string, label: string }>} options
 * @param {string} [hint]
 * @returns {{ field: HTMLElement, select: any }}
 */
function selectField(id, label, options, hint = '') {
  const field = el('div', { class: 'cr-field' });
  const select = /** @type {any} */ (el('cr-bar-select', { id, 'aria-label': label }));
  select.options = options;
  field.append(el('label', { class: 'cr-field-label', for: id }, label), select);
  if (hint) field.append(el('p', { class: 'cr-hint' }, hint));
  return { field, select };
}

/**
 * Build the "AI suggestions" settings card (layout, kinds, count, form, tone, context, custom
 * instructions and the per-workspace override). It is created here so the static shell only
 * carries the base quick-reply fields.
 *
 * @param {HTMLElement} anchorCard the card the new one is inserted after
 */
function buildAiSuggestionSettingsCard(anchorCard) {
  const card = el('div', { class: 'cr-card cr-settings-card', id: 'chat-quick-replies-ai-settings' });
  card.append(el('h4', { class: 'cr-section-title' }, t('quickReplies.aiSettingsTitle')));
  const grid = el('div', { class: 'auto-title-grid' });
  const layout = selectField('chat-quick-replies-ai-layout', t('quickReplies.aiLayout'), [
    { value: 'rows', label: t('quickReplies.aiLayoutRows') },
    { value: 'single', label: t('quickReplies.aiLayoutSingle') },
    { value: 'staticOnly', label: t('quickReplies.aiLayoutStaticOnly') },
  ]);
  const countOptions = [];
  for (let n = QUICK_REPLY_AI_MIN_COUNT; n <= QUICK_REPLY_AI_MAX_COUNT; n++) countOptions.push({ value: String(n), label: String(n) });
  const count = selectField('chat-quick-replies-ai-count', t('quickReplies.aiCount'), countOptions);
  const form = selectField('chat-quick-replies-ai-form', t('quickReplies.aiForm'), [
    { value: 'chip', label: t('quickReplies.aiFormChip') },
    { value: 'prompt', label: t('quickReplies.aiFormPrompt') },
  ]);
  const tone = selectField('chat-quick-replies-ai-tone', t('quickReplies.aiTone'), [
    { value: 'neutral', label: t('quickReplies.aiToneNeutral') },
    { value: 'concise', label: t('quickReplies.aiToneConcise') },
    { value: 'mine', label: t('quickReplies.aiToneMine') },
  ]);
  grid.append(layout.field, count.field, form.field, tone.field);
  // Global (not part of the workspace override): fix typos copied from the user's own replies.
  const fixTyposGroup = el('div', { class: 'cr-check-group' });
  const fixTypos = /** @type {any} */ (el('cr-checkbox', { id: 'chat-quick-replies-ai-fix-typos' }));
  fixTypos.append(el('span', {}, t('quickReplies.aiFixTypos')));
  fixTyposGroup.append(fixTypos, el('p', { class: 'cr-hint' }, t('quickReplies.aiFixTyposHint')));
  const context = selectField('chat-quick-replies-ai-context', t('quickReplies.aiContext'), [
    { value: 'last', label: t('quickReplies.aiContextLast') },
    { value: 'tail', label: t('quickReplies.aiContextTail') },
    { value: 'tailSummary', label: t('quickReplies.aiContextTailSummary') },
  ], t('quickReplies.aiContextHint'));

  // Kinds and instructions can be overridden per workspace (scope selector above).
  const wsGroup = el('div', { class: 'cr-check-group', id: 'chat-quick-replies-ai-ws-group' });
  const wsOverride = /** @type {any} */ (el('cr-checkbox', { id: 'chat-quick-replies-ai-ws-override' }));
  wsOverride.append(el('span', {}, t('quickReplies.aiWorkspaceOverride')));
  wsGroup.append(wsOverride, el('p', { class: 'cr-hint' }, t('quickReplies.aiWorkspaceOverrideHint')));
  wsGroup.hidden = true;

  const modesField = el('div', { class: 'cr-field', role: 'group', 'aria-label': t('quickReplies.aiModesLabel') });
  modesField.append(el('span', { class: 'cr-field-label' }, t('quickReplies.aiModesLabel')));
  const modesList = el('div', { class: 'settings-checkbox-list' });
  const modesAuto = /** @type {any} */ (el('cr-checkbox', { id: 'chat-quick-replies-ai-modes-auto' }));
  modesAuto.append(el('span', {}, t('quickReplies.aiModesAuto')));
  modesList.append(modesAuto);
  /** @type {Record<string, any>} */
  const modeBoxes = {};
  for (const mode of QUICK_REPLY_AI_MODES) {
    const box = /** @type {any} */ (el('cr-checkbox', { id: `chat-quick-replies-ai-mode-${mode}`, 'data-ai-mode': mode }));
    box.append(el('span', {}, t(`quickReplies.aiModes.${mode}`)));
    modeBoxes[mode] = box;
    modesList.append(box);
  }
  modesField.append(modesList, el('p', { class: 'cr-hint' }, t('quickReplies.aiModesHint')));

  const instructionsField = el('div', { class: 'cr-field' });
  const instructions = /** @type {any} */ (el('cr-bar-textarea', {
    id: 'chat-quick-replies-ai-instructions',
    rows: '3',
    'aria-label': t('quickReplies.aiInstructions'),
  }));
  instructionsField.append(
    el('label', { class: 'cr-field-label', for: 'chat-quick-replies-ai-instructions' }, t('quickReplies.aiInstructions')),
    instructions,
    el('p', { class: 'cr-hint' }, t('quickReplies.aiInstructionsHint')),
  );

  // Action suggestions are global (not part of the workspace override).
  const actionsField = el('div', { class: 'cr-field', role: 'group', 'aria-label': t('quickReplies.aiActionsLabel') });
  actionsField.append(el('span', { class: 'cr-field-label' }, t('quickReplies.aiActionsLabel')));
  const actionsList = el('div', { class: 'settings-checkbox-list' });
  const actionsEnabled = /** @type {any} */ (el('cr-checkbox', { id: 'chat-quick-replies-ai-actions-enabled' }));
  actionsEnabled.append(el('span', {}, t('quickReplies.aiActionsEnabled')));
  actionsList.append(actionsEnabled);
  /** @type {Record<string, any>} */
  const actionBoxes = {};
  for (const type of QUICK_REPLY_AI_ACTION_TYPES) {
    const box = /** @type {any} */ (el('cr-checkbox', { id: `chat-quick-replies-ai-action-${type}`, 'data-ai-action': type }));
    box.append(el('span', {}, t(`quickReplies.aiActions.${type}`)));
    actionBoxes[type] = box;
    actionsList.append(box);
  }
  const actionsCatalog = /** @type {any} */ (el('cr-checkbox', { id: 'chat-quick-replies-ai-actions-catalog' }));
  actionsCatalog.append(el('span', {}, t('quickReplies.aiActionsIncludeCatalog')));
  actionsList.append(actionsCatalog);
  actionsField.append(actionsList, el('p', { class: 'cr-hint' }, t('quickReplies.aiActionsHint')));

  card.append(grid, fixTyposGroup, context.field, wsGroup, modesField, instructionsField, actionsField);
  anchorCard.after(card);
  return {
    layout: layout.select,
    count: count.select,
    form: form.select,
    tone: tone.select,
    fixTypos,
    context: context.select,
    wsGroup,
    wsOverride,
    modesAuto,
    modeBoxes,
    instructions,
    actionsEnabled,
    actionBoxes,
    actionsCatalog,
  };
}

/**
 * @param {string} reason
 * @param {string} fallback
 * @returns {string}
 */
function reasonLabel(reason, fallback) {
  if (reason === 'http_only') return t('quickReplies.aiReasonHttpOnly');
  const key = `settings.autoTitleReason.${reason}`;
  const text = t(key);
  return text && text !== key ? text : fallback || reason;
}

/**
 * @param {string} path
 */
async function fetchJsonOptional(path) {
  try {
    const res = await cretliApiFetch(path, {
      method: 'GET',
      headers: { Accept: 'application/json', 'Accept-Language': getCurrentLang() },
      credentials: 'include',
    });
    if (!res.ok) return null;
    return await res.json().catch(() => null);
  } catch {
    return null;
  }
}

export function initChatQuickRepliesSettings() {
  const enabled = /** @type {any} */ (document.getElementById('chat-quick-replies-enabled'));
  const sendImmediately = /** @type {any} */ (document.getElementById('chat-quick-replies-send-immediately'));
  const scopeSelect = /** @type {any} */ (document.getElementById('chat-quick-replies-scope'));
  const scopeHint = document.getElementById('chat-quick-replies-scope-hint');
  const input = /** @type {any} */ (document.getElementById('chat-quick-replies-input'));
  const aiEnabled = /** @type {any} */ (document.getElementById('chat-quick-replies-ai-enabled'));
  const aiLearn = /** @type {any} */ (document.getElementById('chat-quick-replies-ai-learn'));
  const aiSummaryMode = /** @type {any} */ (document.getElementById('chat-quick-replies-ai-summary-mode'));
  const aiProvider = /** @type {any} */ (document.getElementById('chat-quick-replies-ai-provider'));
  const aiModel = /** @type {any} */ (document.getElementById('chat-quick-replies-ai-model'));
  const aiWarning = document.getElementById('chat-quick-replies-ai-warning');
  const aiKeysBtn = document.getElementById('chat-quick-replies-ai-keys');
  const save = /** @type {any} */ (document.getElementById('chat-quick-replies-save'));
  const reset = document.getElementById('chat-quick-replies-reset');
  const status = document.getElementById('chat-quick-replies-status');
  if (!enabled || !sendImmediately || !input || !save || !status) return;
  const aiAnchorCard = /** @type {HTMLElement | null} */ (aiEnabled?.closest('.cr-card'));
  const aiUi = aiAnchorCard ? buildAiSuggestionSettingsCard(aiAnchorCard) : null;
  // The tone select supersedes the legacy "learn from history" checkbox (`mine` = learn).
  aiLearn?.closest('.cr-check-group')?.setAttribute('hidden', '');

  let currentConfig = getChatQuickRepliesSettings();
  let selectedScope = GLOBAL_SCOPE;
  /** True when the global editor still points to localized defaults (null). */
  let useGlobalDefaults = true;
  /** True when the selected workspace currently inherits global replies (no override). */
  let workspaceInheritsGlobal = true;
  /** @type {Array<{ id: string, label: string }>} */
  let workspaces = [];
  /** @type {Array<{ id: string, label: string, available: boolean, reason: string, reasonText: string, defaultModel: string, models: Array<{ id: string, label: string }> }>} */
  let providers = [];
  let effectiveAutoTitleProvider = '';
  let effectiveAutoTitleReason = '';
  let effectiveAutoTitleMessage = '';

  const aiSettingControls = () => (aiUi ? [
    aiUi.layout, aiUi.count, aiUi.form, aiUi.tone, aiUi.context, aiUi.wsOverride, aiUi.modesAuto,
    ...Object.values(aiUi.modeBoxes), aiUi.instructions,
    aiUi.actionsEnabled, ...Object.values(aiUi.actionBoxes), aiUi.actionsCatalog,
  ] : []);
  const interactiveControls = () => [
    enabled, sendImmediately, scopeSelect, input, aiEnabled, aiLearn, aiSummaryMode, aiProvider, aiModel, save,
    ...aiSettingControls(),
  ].filter(Boolean);

  if (aiSummaryMode) {
    aiSummaryMode.options = [
      { value: 'off', label: t('quickReplies.aiSummaryModeOff') },
      { value: 'on_title_change', label: t('quickReplies.aiSummaryModeOnTitleChange') },
      { value: 'every_turn', label: t('quickReplies.aiSummaryModeEveryTurn') },
    ];
  }

  function setBusy(busy) {
    for (const control of interactiveControls()) control.disabled = busy;
    if (reset) {
      if (busy) reset.setAttribute('disabled', '');
      else reset.removeAttribute('disabled');
    }
    if (!busy) syncAiControlsDisabled();
  }

  function syncAiControlsDisabled() {
    if (!aiEnabled) return;
    const off = !aiEnabled.checked;
    if (aiLearn) aiLearn.disabled = off;
    if (aiSummaryMode) aiSummaryMode.disabled = off;
    if (aiProvider) aiProvider.disabled = off;
    if (aiModel) {
      const inherit = aiProvider?.value === 'inherit';
      aiModel.disabled = off || inherit || !(aiModel.options?.length > 0);
    }
    if (aiUi) {
      for (const control of [aiUi.layout, aiUi.count, aiUi.form, aiUi.tone, aiUi.fixTypos, aiUi.context, aiUi.wsOverride]) control.disabled = off;
      // In a workspace scope, kinds and instructions are editable only with the override on.
      const locked = off || (selectedScope !== GLOBAL_SCOPE && !aiUi.wsOverride.checked);
      aiUi.modesAuto.disabled = locked;
      aiUi.instructions.disabled = locked;
      for (const box of Object.values(aiUi.modeBoxes)) box.disabled = locked || aiUi.modesAuto.checked;
      aiUi.actionsEnabled.disabled = off;
      const actionsOff = off || !aiUi.actionsEnabled.checked;
      for (const box of Object.values(aiUi.actionBoxes)) box.disabled = actionsOff;
      aiUi.actionsCatalog.disabled = actionsOff;
    }
  }

  /**
   * @param {'auto' | string[]} modes
   * @param {string} instructions
   */
  function showAiModesAndInstructions(modes, instructions) {
    if (!aiUi) return;
    aiUi.modesAuto.checked = modes === 'auto';
    for (const [mode, box] of Object.entries(aiUi.modeBoxes)) box.checked = Array.isArray(modes) && modes.includes(mode);
    aiUi.instructions.value = instructions || '';
  }

  /** Kinds and instructions for the selected scope: the workspace override or the global values. */
  function renderAiScope() {
    if (!aiUi) return;
    const ai = currentConfig.aiSuggestions;
    const isWorkspace = selectedScope !== GLOBAL_SCOPE;
    const override = isWorkspace ? ai.workspaceAi?.[selectedScope] : undefined;
    aiUi.wsGroup.hidden = !isWorkspace;
    aiUi.wsOverride.checked = !!override;
    showAiModesAndInstructions(
      override?.modes !== undefined ? override.modes : ai.modes,
      override?.customInstructions !== undefined ? override.customInstructions : ai.customInstructions,
    );
    syncAiControlsDisabled();
  }

  /** @returns {'auto' | string[] | null} null when no kind is picked */
  function readAiModes() {
    if (!aiUi || aiUi.modesAuto.checked) return 'auto';
    const modes = QUICK_REPLY_AI_MODES.filter((mode) => aiUi.modeBoxes[mode].checked);
    return modes.length ? modes : null;
  }

  function renderScopeOptions() {
    if (!scopeSelect) return;
    const overrides = currentConfig.workspaceReplies || {};
    const options = [{ value: GLOBAL_SCOPE, label: t('quickReplies.scopeGlobal') }];
    const seen = new Set();
    for (const ws of workspaces) {
      if (!ws?.id || seen.has(ws.id)) continue;
      seen.add(ws.id);
      const customMark = Array.isArray(overrides[ws.id]) ? ` (${t('quickReplies.scopeCustomBadge')})` : '';
      options.push({ value: ws.id, label: `${ws.label || ws.id}${customMark}` });
    }
    for (const key of Object.keys(overrides)) {
      if (seen.has(key)) continue;
      seen.add(key);
      options.push({ value: key, label: `${key} (${t('quickReplies.scopeCustomBadge')})` });
    }
    scopeSelect.options = options;
    if (!options.some((o) => o.value === selectedScope)) selectedScope = GLOBAL_SCOPE;
    scopeSelect.value = selectedScope;
  }

  function renderScopeEditor() {
    if (selectedScope === GLOBAL_SCOPE) {
      useGlobalDefaults = currentConfig.replies === null;
      input.value = (currentConfig.replies ?? getDefaultQuickReplies()).join('\n');
      if (scopeHint) scopeHint.textContent = t('quickReplies.scopeGlobalHint');
      return;
    }
    const override = currentConfig.workspaceReplies?.[selectedScope];
    if (Array.isArray(override)) {
      workspaceInheritsGlobal = false;
      input.value = override.join('\n');
      if (scopeHint) scopeHint.textContent = t('quickReplies.scopeWorkspaceCustomHint');
    } else {
      workspaceInheritsGlobal = true;
      input.value = (currentConfig.replies ?? getDefaultQuickReplies()).join('\n');
      if (scopeHint) scopeHint.textContent = t('quickReplies.scopeWorkspaceInheritHint');
    }
  }

  function fillAiModels(providerId, wanted) {
    if (!aiModel) return;
    if (providerId === 'inherit') {
      aiModel.options = [{ value: '', label: t('quickReplies.aiModelInherit') }];
      aiModel.value = '';
      syncAiControlsDisabled();
      return;
    }
    const effective = providerId === 'auto'
      ? providers.find((p) => p.available)
      : providers.find((p) => p.id === providerId);
    const models = effective ? effective.models : [];
    const options = models.map((m) => ({ value: m.id, label: m.label || m.id }));
    const keepWanted = !!wanted && !models.some((m) => m.id === wanted) && effective?.id === 'openrouter';
    if (keepWanted) options.push({ value: wanted, label: wanted });
    aiModel.options = options;
    aiModel.value = models.some((m) => m.id === wanted) || keepWanted
      ? wanted
      : (effective?.defaultModel || '');
    syncAiControlsDisabled();
  }

  function fillAiProviders(selectedProvider, selectedModel) {
    if (!aiProvider) return;
    const options = [
      { value: 'inherit', label: t('quickReplies.aiProviderInherit') },
      { value: 'auto', label: t('settings.autoTitleProviderAuto') },
    ];
    for (const p of providers) {
      options.push(p.available
        ? { value: p.id, label: p.label }
        : {
            value: p.id,
            disabled: true,
            label: p.label,
            description: `${t('settings.autoTitleUnavailable')}: ${reasonLabel(p.reason, p.reasonText)}`,
          });
    }
    aiProvider.options = options;
    aiProvider.value = options.some((o) => o.value === selectedProvider) ? selectedProvider : 'inherit';
    fillAiModels(aiProvider.value, selectedModel);
    updateAiWarning();
  }

  function updateAiWarning() {
    if (!aiWarning) return;
    if (!aiEnabled?.checked || !providers.length) {
      aiWarning.textContent = '';
      aiWarning.hidden = true;
      return;
    }
    const anyAvailable = providers.some((p) => p.available);
    const selected = aiProvider?.value || 'inherit';
    const chosen = providers.find((p) => p.id === selected);
    let text = '';
    if (!anyAvailable) text = t('quickReplies.aiNoProvider');
    else if (selected === 'inherit' && !effectiveAutoTitleProvider && effectiveAutoTitleReason) {
      text = t('quickReplies.aiInheritUnavailable', { reason: reasonLabel(effectiveAutoTitleReason, effectiveAutoTitleMessage) });
    } else if (selected !== 'inherit' && selected !== 'auto' && chosen && !chosen.available) {
      text = t('quickReplies.aiSelectedUnavailable', { reason: reasonLabel(chosen.reason, chosen.reasonText) });
    }
    aiWarning.textContent = text;
    aiWarning.hidden = !text;
  }

  function apply(value) {
    currentConfig = getChatQuickRepliesSettings({ chatQuickReplies: value });
    setChatQuickRepliesSettings(currentConfig);
    enabled.checked = currentConfig.enabled;
    sendImmediately.checked = currentConfig.sendImmediately;
    if (aiEnabled) aiEnabled.checked = currentConfig.aiSuggestions.enabled;
    if (aiLearn) aiLearn.checked = currentConfig.aiSuggestions.learnFromHistory;
    if (aiSummaryMode) aiSummaryMode.value = currentConfig.aiSuggestions.summaryMode || 'on_title_change';
    if (aiUi) {
      const ai = currentConfig.aiSuggestions;
      aiUi.layout.value = ai.layout;
      aiUi.count.value = String(ai.count);
      aiUi.form.value = ai.form;
      aiUi.tone.value = ai.tone;
      aiUi.fixTypos.checked = ai.fixTypos !== false;
      aiUi.context.value = ai.context;
      aiUi.actionsEnabled.checked = ai.actions.enabled;
      for (const [type, box] of Object.entries(aiUi.actionBoxes)) box.checked = /** @type {string[]} */ (ai.actions.types).includes(type);
      aiUi.actionsCatalog.checked = ai.actions.includeSkillCatalog;
    }
    renderScopeOptions();
    renderScopeEditor();
    renderAiScope();
    fillAiProviders(currentConfig.aiSuggestions.provider, currentConfig.aiSuggestions.model);
    syncAiControlsDisabled();
  }

  input.setAttribute('aria-label', t('quickReplies.title'));
  input.addEventListener('input', () => {
    if (selectedScope === GLOBAL_SCOPE) useGlobalDefaults = false;
    else workspaceInheritsGlobal = false;
    status.textContent = '';
  });

  const onScopeChange = () => {
    selectedScope = scopeSelect?.value || GLOBAL_SCOPE;
    renderScopeEditor();
    renderAiScope();
    status.textContent = '';
  };
  scopeSelect?.addEventListener('change', onScopeChange);
  scopeSelect?.addEventListener('cr-change', onScopeChange);

  if (aiUi) {
    aiUi.actionsEnabled.addEventListener('change', () => {
      syncAiControlsDisabled();
      status.textContent = '';
    });
    for (const control of [aiUi.wsOverride, aiUi.modesAuto]) {
      control.addEventListener('change', () => {
        // Turning a workspace override off shows the global values it falls back to.
        if (control === aiUi.wsOverride && !aiUi.wsOverride.checked) {
          showAiModesAndInstructions(currentConfig.aiSuggestions.modes, currentConfig.aiSuggestions.customInstructions);
        }
        syncAiControlsDisabled();
        status.textContent = '';
      });
    }
  }

  aiEnabled?.addEventListener('change', () => {
    syncAiControlsDisabled();
    updateAiWarning();
    status.textContent = '';
  });

  aiProvider?.addEventListener('change', () => {
    fillAiModels(aiProvider.value, '');
    updateAiWarning();
    status.textContent = '';
  });

  aiKeysBtn?.addEventListener('click', () => {
    const selected = aiProvider?.value || 'inherit';
    const provider = selected === 'inherit' || selected === 'auto' ? effectiveAutoTitleProvider : selected;
    // Gemini/OpenAI keys live with the voice settings; with no usable provider yet, that is
    // also the quickest place to add one key that works for every HTTP-only feature.
    const anyAvailable = providers.some((p) => p.available);
    const settingsTab = provider === 'gemini' || provider === 'openai' || !anyAvailable
      ? 'interface-voice-engines'
      : (provider ? `harness-${provider === 'claude-api' ? 'claude' : provider}-keys` : 'harness');
    void navigateSpa({ panel: 'settings', settingsTab }, { explicit: true });
  });

  reset?.addEventListener('click', () => {
    if (selectedScope === GLOBAL_SCOPE) {
      input.value = getDefaultQuickReplies().join('\n');
      useGlobalDefaults = true;
    } else {
      input.value = (currentConfig.replies ?? getDefaultQuickReplies()).join('\n');
      workspaceInheritsGlobal = true;
    }
    status.textContent = '';
  });

  function applyProvidersPayload(provJson) {
    if (!provJson?.ok || !Array.isArray(provJson.providers)) return false;
    providers = provJson.providers;
    effectiveAutoTitleProvider = provJson.effective?.provider || '';
    effectiveAutoTitleReason = provJson.effective?.reason || '';
    effectiveAutoTitleMessage = provJson.effective?.message || '';
    return true;
  }

  async function refreshAiProviders() {
    const provJson = await fetchJsonOptional('/api/settings/auto-title/providers?httpOnly=true');
    if (!applyProvidersPayload(provJson)) return;
    fillAiProviders(aiProvider?.value || currentConfig.aiSuggestions.provider, aiModel?.value || currentConfig.aiSuggestions.model);
    syncAiControlsDisabled();
  }

  /** Workspace scopes and AI providers only feed this section's pickers. */
  async function refreshPickerData() {
    const [wsJson] = await Promise.all([fetchJsonOptional('/api/workspaces'), refreshAiProviders()]);
    if (!Array.isArray(wsJson?.workspaces)) return;
    workspaces = wsJson.workspaces.map((ws) => ({
      id: String(ws.id || '').trim(),
      label: String(ws.label || ws.name || ws.id || '').trim(),
    })).filter((ws) => ws.id);
    renderScopeOptions();
  }

  // The pickers load when the section is shown; boot only needs the saved
  // config below, which also drives the chat's quick-reply bar.
  const reloadPickers = loadWhenShown(input, () => { void refreshPickerData(); });
  window.addEventListener('cr-title-provider-settings-changed', reloadPickers);

  setBusy(true);
  getSettings().then((json) => {
    if (json?.ok !== true) throw new Error('settings_load_failed');
    apply(json.chatQuickReplies);
    setBusy(false);
  }).catch(() => {
    status.textContent = t('quickReplies.loadFailed');
    status.dataset.tone = 'error';
  });

  save.addEventListener('click', async () => {
    const parsedLines = input.value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    /** @type {Record<string, any>} */
    const patch = {
      enabled: enabled.checked,
      sendImmediately: sendImmediately.checked,
    };

    if (selectedScope === GLOBAL_SCOPE) {
      const replies = useGlobalDefaults ? null : parsedLines;
      if (!isValidQuickRepliesList(replies)) {
        status.textContent = t('quickReplies.limit');
        status.dataset.tone = 'error';
        return;
      }
      patch.replies = replies;
    } else {
      const wsReplies = workspaceInheritsGlobal ? null : parsedLines;
      if (!isValidQuickRepliesList(wsReplies)) {
        status.textContent = t('quickReplies.limit');
        status.dataset.tone = 'error';
        return;
      }
      patch.workspaceReplies = { [selectedScope]: wsReplies };
    }

    if (aiEnabled) {
      const tone = aiUi ? aiUi.tone.value : '';
      patch.aiSuggestions = {
        enabled: aiEnabled.checked,
        // Kept for older readers: `mine` is the tone that learns from history.
        learnFromHistory: tone ? tone === 'mine' : (aiLearn ? aiLearn.checked : true),
        summaryMode: aiSummaryMode?.value || 'on_title_change',
        provider: aiProvider?.value || 'inherit',
        model: aiProvider?.value === 'inherit' ? '' : (aiModel?.value || ''),
      };
      if (aiUi) {
        Object.assign(patch.aiSuggestions, {
          layout: aiUi.layout.value,
          count: Number.parseInt(aiUi.count.value, 10),
          form: aiUi.form.value,
          tone,
          fixTypos: aiUi.fixTypos.checked === true,
          context: aiUi.context.value,
        });
        const scopeEditable = selectedScope === GLOBAL_SCOPE || aiUi.wsOverride.checked;
        const modes = scopeEditable ? readAiModes() : 'auto';
        const instructions = String(aiUi.instructions.value || '').trim();
        if (!modes) {
          status.textContent = t('quickReplies.aiModesRequired');
          status.dataset.tone = 'error';
          return;
        }
        if (instructions.length > QUICK_REPLY_AI_INSTRUCTIONS_MAX_LENGTH) {
          status.textContent = t('quickReplies.aiInstructionsLimit');
          status.dataset.tone = 'error';
          return;
        }
        const actionTypes = QUICK_REPLY_AI_ACTION_TYPES.filter((type) => aiUi.actionBoxes[type].checked);
        if (aiUi.actionsEnabled.checked && !actionTypes.length) {
          status.textContent = t('quickReplies.aiActionsTypesRequired');
          status.dataset.tone = 'error';
          return;
        }
        patch.aiSuggestions.actions = {
          enabled: aiUi.actionsEnabled.checked,
          // With actions off and nothing ticked, keep the stored types (an empty list is invalid).
          types: actionTypes.length ? actionTypes : [...currentConfig.aiSuggestions.actions.types],
          includeSkillCatalog: aiUi.actionsCatalog.checked,
        };
        if (selectedScope === GLOBAL_SCOPE) {
          patch.aiSuggestions.modes = modes;
          patch.aiSuggestions.customInstructions = instructions;
        } else {
          patch.aiSuggestions.workspaceAi = {
            [selectedScope]: aiUi.wsOverride.checked ? { modes, customInstructions: instructions } : null,
          };
        }
      }
    }

    setBusy(true);
    status.textContent = t('quickReplies.saving');
    status.dataset.tone = '';
    try {
      const json = await patchSettings({ chatQuickReplies: patch });
      if (json?.ok !== true || !json.chatQuickReplies) throw new Error('settings_save_failed');
      apply(json.chatQuickReplies);
      status.textContent = t('quickReplies.saved');
      status.dataset.tone = 'success';
    } catch {
      status.textContent = t('quickReplies.saveFailed');
      status.dataset.tone = 'error';
    } finally {
      setBusy(false);
    }
  });
}

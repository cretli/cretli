/**
 * Settings → Chat → Titles: the only UI owner of the `autoTitle` settings (mode, source, provider,
 * model, test). Archiving and Auxiliary AI share the same provider/model, so they only show it and
 * link to the editor.
 */

import { t } from '../../i18n/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { navigateSpa } from '../../app/appShell/spaNavigationBridge.js';
import { getCurrentLang } from '../../i18n/index.js';
import { loadWhenShown } from './loadWhenShown.js';

/**
 * @param {string} path
 * @param {{ method?: string, body?: unknown }} [options]
 */
async function api(path, options = {}) {
  const headers = { Accept: 'application/json', 'Accept-Language': getCurrentLang() };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await cretliApiFetch(path, {
    method: options.method || 'GET',
    headers,
    credentials: 'include',
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

/**
 * @param {string} reason
 * @param {string} fallback
 * @returns {string}
 */
function reasonLabel(reason, fallback) {
  const key = `settings.autoTitleReason.${reason}`;
  const text = t(key);
  return text && text !== key ? text : fallback || reason;
}

/** Wires the section once; no-op when the markup is absent. */
export function initAutoTitleSettings() {
  wireTitleEditor();
  wireSharedModelSummary('archive-provider');
  wireSharedModelSummary('aux-ai');
  wireAuxAiExtras();
}

/**
 * Resolves the Settings sub-tab where API keys for a one-shot provider live.
 * Voice-shared providers (Gemini / OpenAI) live under Interface → Voice, and
 * `claude-api` shares the Claude harness key tab.
 *
 * @param {string} provider
 * @returns {string}
 */
function keySettingsTabForProvider(provider) {
  if (provider === 'gemini' || provider === 'openai') return 'interface-voice-engines';
  if (provider === 'claude-api') return 'harness-claude-keys';
  return provider ? `harness-${provider}-keys` : 'harness';
}

function wireAuxAiExtras() {
  document.getElementById('aux-ai-voice-keys')?.addEventListener('click', () => {
    void navigateSpa({ panel: 'settings', settingsTab: 'interface-voice-engines' }, { explicit: true });
  });
  document.getElementById('aux-ai-open-titles')?.addEventListener('click', () => {
    void navigateSpa({ panel: 'settings', settingsTab: 'chat-titles' }, { explicit: true });
  });
  document.getElementById('aux-ai-open-quick-replies')?.addEventListener('click', () => {
    void navigateSpa({ panel: 'settings', settingsTab: 'chat-quick-replies' }, { explicit: true });
  });
  document.getElementById('aux-ai-open-archive')?.addEventListener('click', () => {
    void navigateSpa({ panel: 'settings', settingsTab: 'chat-archive' }, { explicit: true });
  });

  const checkbox = /** @type {any} */ (document.getElementById('aux-ai-decision-explain'));
  const statusEl = /** @type {HTMLElement | null} */ (document.getElementById('aux-ai-decision-explain-status'));
  if (!checkbox) return;

  let saving = false;
  const setStatus = (text, isError = false) => {
    if (!statusEl) return;
    statusEl.textContent = text;
    statusEl.classList.toggle('is-error', isError);
  };

  async function loadExplain() {
    const { status, json } = await api('/api/decisions/explain/settings');
    if (status !== 200 || !json?.ok || !json.settings) return;
    checkbox.checked = Boolean(json.settings.enabled);
  }

  checkbox.addEventListener('cr-change', async (event) => {
    if (saving) return;
    saving = true;
    checkbox.disabled = true;
    setStatus('');
    try {
      const enabled = Boolean(event.detail?.checked);
      const { status, json } = await api('/api/decisions/explain/settings', {
        method: 'PUT',
        body: { enabled },
      });
      if (status !== 200 || !json?.ok) {
        setStatus(t('decisions.explain.settingsError'), true);
        await loadExplain().catch(() => {});
        return;
      }
      checkbox.checked = Boolean(json.settings?.enabled);
      setStatus(t('settings.autoTitleSaved'));
      window.dispatchEvent(new Event('cr-decision-explain-settings-changed'));
    } catch {
      setStatus(t('decisions.explain.settingsError'), true);
    } finally {
      saving = false;
      checkbox.disabled = false;
    }
  });

  // Loads whenever the section is shown, so a tab switch while it stays hidden costs nothing.
  const reload = loadWhenShown(checkbox, () => { void loadExplain().catch(() => {}); });
  window.addEventListener('cr-title-provider-settings-changed', reload);
  window.addEventListener('cr-decision-explain-settings-changed', reload);
}

/**
 * @param {string} prefix Element id prefix of the card.
 * @param {() => string} getProvider Provider whose key tab the button opens.
 */
function wireKeysButton(prefix, getProvider) {
  document.getElementById(`${prefix}-keys`)?.addEventListener('click', () => {
    void navigateSpa({ panel: 'settings', settingsTab: keySettingsTabForProvider(getProvider()) }, { explicit: true });
  });
}

/**
 * @param {any} statusEl
 * @returns {(text: string, isError?: boolean) => void}
 */
function statusSetter(statusEl) {
  return (text, isError = false) => {
    statusEl.textContent = text;
    statusEl.classList.toggle('is-error', isError);
  };
}

/**
 * Shows the "no provider" / "selected provider unavailable" warning of a card.
 *
 * @param {any} warningEl
 * @param {Array<{ id: string, available: boolean, reason: string, reasonText: string }>} providers
 * @param {string} selected
 * @param {boolean} httpOnly Card serves features that cannot use subscription agents.
 */
function showProviderWarning(warningEl, providers, selected, httpOnly) {
  const chosen = providers.find((p) => p.id === selected);
  let text = '';
  if (!providers.some((p) => p.available)) {
    text = t(httpOnly ? 'settings.archivistNoProvider' : 'settings.autoTitleNoProvider');
  } else if (selected !== 'auto' && chosen && !chosen.available) {
    text = t(httpOnly ? 'settings.archivistSelectedUnavailable' : 'settings.autoTitleSelectedUnavailable', { reason: reasonLabel(chosen.reason, chosen.reasonText) });
  }
  warningEl.textContent = text;
  warningEl.hidden = !text;
}

/** Read-only view of the shared provider/model for the HTTP-only features, with a link to the editor. */
function wireSharedModelSummary(prefix) {
  const providerEl = document.getElementById(`${prefix}-provider`);
  const modelEl = document.getElementById(`${prefix}-model`);
  const statusEl = document.getElementById(`${prefix}-status`);
  const warningEl = document.getElementById(`${prefix}-warning`);
  if (!providerEl || !modelEl || !statusEl || !warningEl) return;
  const setStatus = statusSetter(statusEl);
  let keysProvider = '';

  async function load() {
    const { status, json } = await api('/api/settings/auto-title/providers?httpOnly=true');
    if (status !== 200 || !json?.ok) {
      setStatus(`${t('settings.autoTitleLoadFailed')} (HTTP ${status})`, true);
      return;
    }
    const providers = json.providers || [];
    const labelOf = (id) => providers.find((p) => p.id === id)?.label || id;
    const selected = json.selected?.provider || 'auto';
    const effective = json.effective?.provider || '';
    keysProvider = selected === 'auto' ? effective : selected;
    if (selected !== 'auto') providerEl.textContent = labelOf(selected);
    else {
      providerEl.textContent = effective
        ? t('settings.sharedModelAuto', { provider: labelOf(effective) })
        : t('settings.autoTitleProviderAuto');
    }
    modelEl.textContent = json.effective?.model || '—';
    setStatus('');
    showProviderWarning(warningEl, providers, selected, true);
  }

  wireKeysButton(prefix, () => keysProvider);
  document.getElementById(`${prefix}-edit`)?.addEventListener('click', () => {
    void navigateSpa({ panel: 'settings', settingsTab: 'chat-titles' }, { explicit: true });
  });
  const reload = loadWhenShown(providerEl, () => load().catch(() => setStatus(t('settings.autoTitleLoadFailed'), true)));
  window.addEventListener('cr-title-provider-settings-changed', reload);
}

/** The canonical editor: the only place that saves `autoTitle`. */
function wireTitleEditor() {
  const modeEl = /** @type {any} */ (document.getElementById('auto-title-mode'));
  const sourceEl = /** @type {any} */ (document.getElementById('auto-title-source'));
  const providerEl = /** @type {any} */ (document.getElementById('auto-title-provider'));
  const modelEl = /** @type {any} */ (document.getElementById('auto-title-model'));
  const testBtn = /** @type {any} */ (document.getElementById('auto-title-test'));
  const statusEl = /** @type {any} */ (document.getElementById('auto-title-status'));
  const warningEl = /** @type {any} */ (document.getElementById('auto-title-warning'));
  if (!providerEl || !modelEl || !testBtn || !statusEl || !warningEl) return;

  if (modeEl) modeEl.options = [
    { value: 'off', label: t('settings.autoTitleModeOff') },
    { value: 'first', label: t('settings.autoTitleModeFirst') },
    { value: 'continuous', label: t('settings.autoTitleModeContinuous') },
  ];
  if (sourceEl) sourceEl.options = [
    { value: 'server', label: t('settings.autoTitleSourceServer') },
    { value: 'agent', label: t('settings.autoTitleSourceAgent') },
    { value: 'both', label: t('settings.autoTitleSourceBoth') },
    { value: 'quick_replies', label: t('settings.autoTitleSourceQuickReplies') },
  ];

  /** @type {Array<{ id: string, label: string, available: boolean, reason: string, reasonText: string, defaultModel: string, models: Array<{ id: string, label: string }> }>} */
  let providers = [];
  let effectiveProvider = '';
  let saving = false;

  const setStatus = statusSetter(statusEl);

  function fillModels(providerId, wanted) {
    const effective = providerId === 'auto'
      ? providers.find((p) => p.available)
      : providers.find((p) => p.id === providerId);
    const models = effective ? effective.models : [];
    const options = models.map((m) => ({ value: m.id, label: m.label || m.id }));
    // OpenRouter accepts any model id, so keep a saved id that is not in the list.
    const keepWanted = !!wanted && !models.some((m) => m.id === wanted) && effective?.id === 'openrouter';
    if (keepWanted) options.push({ value: wanted, label: wanted });
    modelEl.options = options;
    modelEl.disabled = options.length === 0;
    modelEl.value = models.some((m) => m.id === wanted) || keepWanted
      ? wanted
      : (effective?.defaultModel || '');
  }

  function fillProviders(selected) {
    const options = [{ value: 'auto', label: t('settings.autoTitleProviderAuto') }];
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
    providerEl.options = options;
    providerEl.value = options.some((o) => o.value === selected) ? selected : 'auto';
  }

  async function load() {
    const { status, json } = await api('/api/settings/auto-title/providers');
    if (status !== 200 || !json?.ok) {
      setStatus(`${t('settings.autoTitleLoadFailed')} (HTTP ${status})`, true);
      return;
    }
    providers = json.providers || [];
    effectiveProvider = json.effective?.provider || '';
    if (modeEl) modeEl.value = json.selected?.mode || 'first';
    if (sourceEl) sourceEl.value = json.selected?.source || 'server';
    fillProviders(json.selected?.provider || 'auto');
    fillModels(providerEl.value, json.selected?.model);
    showProviderWarning(warningEl, providers, json.selected?.provider || 'auto', false);
  }

  async function save(patch) {
    if (saving) return false;
    saving = true;
    const controls = [modeEl, sourceEl, providerEl, modelEl, testBtn].filter(Boolean);
    controls.forEach((control) => { control.disabled = true; });
    try {
      const { status, json } = await api('/api/settings', { method: 'PATCH', body: { autoTitle: patch } });
      if (status !== 200 || json?.ok === false) {
        setStatus(json?.error || t('settings.autoTitleSaveFailed'), true);
        return false;
      }
      setStatus(t('settings.autoTitleSaved'));
      window.dispatchEvent(new Event('cr-title-provider-settings-changed'));
      return true;
    } catch {
      setStatus(t('settings.autoTitleSaveFailed'), true);
      return false;
    } finally {
      saving = false;
      controls.forEach((control) => { control.disabled = false; });
      await load().catch(() => {});
    }
  }

  modeEl?.addEventListener('change', () => { save({ mode: modeEl.value }); });
  sourceEl?.addEventListener('change', () => { save({ source: sourceEl.value }); });
  providerEl.addEventListener('change', () => {
    fillModels(providerEl.value, '');
    // Back to Auto is the reset: no pinned model, the picked provider decides.
    save({ provider: providerEl.value, model: providerEl.value === 'auto' ? '' : modelEl.value });
  });
  modelEl.addEventListener('change', () => { save({ model: modelEl.value }); });
  testBtn.addEventListener('click', async () => {
    testBtn.disabled = true;
    setStatus(t('settings.autoTitleTesting'));
    try {
      const { json } = await api('/api/settings/auto-title/test', {
        method: 'POST',
        body: { provider: providerEl.value, model: modelEl.value },
      });
      if (json?.ok) setStatus(t('settings.autoTitleTestOk', { title: json.title, provider: json.provider }));
      else setStatus(t('settings.autoTitleTestFailed', { error: json?.error || 'error' }), true);
    } catch (err) {
      setStatus(t('settings.autoTitleTestFailed', { error: err?.message || 'error' }), true);
    } finally {
      testBtn.disabled = false;
    }
  });

  wireKeysButton('auto-title', () => (providerEl.value === 'auto' ? effectiveProvider : providerEl.value));

  // Loads whenever the section is shown, so a tab switch while it stays hidden costs nothing.
  const reload = loadWhenShown(providerEl, () => load().catch(() => setStatus(t('settings.autoTitleLoadFailed'), true)));
  window.addEventListener('cr-title-provider-settings-changed', reload);
}

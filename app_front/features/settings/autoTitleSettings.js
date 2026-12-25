import { keySettingsTabForProvider, providerLabel, wireProviderGuide } from './aiProviderAccess.js';
// The global provider and chat title preferences use the same persisted autoTitle record.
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
  wireProviderGuide('auto-title');
  wireTitleEditor();
  wireSharedModelSummary('archive-provider');
  wireSharedModelSummary('aux-ai');
  wireAuxAiExtras();
  wireOllamaDiagnostics();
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
    const labelOf = (id) => providerLabel(providers.find((p) => p.id === id) || { id, label: id });
    const selected = json.selected?.provider || 'auto';
    const effective = json.effective?.provider || '';
    const keys = document.getElementById(`${prefix}-keys`);
    if (keys) keys.hidden = selected === 'ollama';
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
    void navigateSpa({ panel: 'settings', settingsTab: 'chat-aux-ai' }, { explicit: true });
  });
  const reload = loadWhenShown(providerEl, () => load().catch(() => setStatus(t('settings.autoTitleLoadFailed'), true)));
  window.addEventListener('cr-title-provider-settings-changed', reload);
}

function wireAdminAi() {
  const field = name => /** @type {any} */ (document.getElementById('admin-ai-' + name));
  const enabled = field('enabled');
  const models = field('models');
  const save = field('save');
  const consent = field('consent');
  const external = field('external');
  const report = statusSetter(field('status'));
  let rows = [];
  let dirty = false;
  let saving = false;
  const selected = () => rows.filter(row => row.check.checked).map(row => row.target);

  function refresh() {
    const targets = selected();
    external.hidden = !targets.some(row => row.provider !== 'ollama');
    save.disabled = saving || !dirty || !targets.length || targets.length > 6 || (!external.hidden && !consent.checked);
    report(t('settings.adminAiCount', { count: targets.length }), !targets.length || targets.length > 6);
  }
  function change() {
    dirty = true;
    refresh();
  }
  enabled.addEventListener('cr-change', change);
  consent.addEventListener('cr-change', change);
  save.addEventListener('click', async () => {
    if (save.disabled || saving) return;
    const adminAi = { enabled: enabled.checked, targets: selected(), allowExternal: !external.hidden && consent.checked };
    saving = true;
    const controls = [enabled, consent, save, ...rows.map(row => row.check)].filter(control => !control.disabled);
    controls.forEach(control => { control.disabled = true; });
    try {
      const result = await api('/api/settings', { method: 'PATCH', body: { adminAi } });
      if (result.status !== 200 || result.json?.ok === false) throw new Error();
      dirty = false;
      report(t('settings.autoTitleSaved'));
      document.getElementById('ollama-diag-refresh')?.click?.();
    } catch {
      report(t('settings.autoTitleSaveFailed'), true);
    } finally {
      saving = false;
      controls.forEach(control => { control.disabled = false; });
      save.disabled = !dirty;
    }
  });

  return (settings, providers) => {
    if (!settings?.targets || dirty || saving) return;
    enabled.checked = settings.enabled;
    enabled.disabled = false;
    consent.checked = settings.allowExternal;
    rows = [];
    models.replaceChildren();
    const groups = new Map(providers.map(p => [p.id, { ...p, models: [...p.models] }]));
    for (const { provider, model } of settings.targets) {
      if (!groups.has(provider)) groups.set(provider, { id: provider, label: provider, models: [] });
      const group = groups.get(provider);
      if (!group.models.some(m => m.id === model)) group.models.push({ id: model, missing: true });
    }
    for (const p of groups.values()) {
      if (!p.models.length) continue;
      const group = document.createElement('details');
      group.className = 'cr-disclosure';
      const summary = document.createElement('summary');
      summary.textContent = providerLabel(p);
      group.append(summary);
      for (const m of p.models) {
        const check = /** @type {HTMLElement & { checked: boolean, disabled: boolean }} */ (document.createElement('cr-checkbox'));
        check.checked = settings.targets.some(row => row.provider === p.id && row.model === m.id);
        const unavailable = !p.available || m.missing;
        check.disabled = unavailable && !check.checked;
        check.textContent = m.id + (unavailable ? ' — ' + t('settings.autoTitleUnavailable') : '');
        if (check.checked) group.open = true;
        check.addEventListener('cr-change', () => {
          if (p.id !== 'ollama' && check.checked) consent.checked = false;
          change();
        });
        const line = document.createElement('div');
        line.append(check);
        group.append(line);
        rows.push({ check, target: { provider: p.id, model: m.id } });
      }
      models.append(group);
    }
    refresh();
  };
}

/** The canonical editor: the only place that saves `autoTitle`. */
function wireTitleEditor() {
  const showAdmin = wireAdminAi();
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

  /** @type {Array<{ id: string, label: string, autoPick?: boolean, available: boolean, reason: string, reasonText: string, viaPlan?: boolean, defaultModel: string, models: Array<{ id: string, label: string }> }>} */
  let providers = [];
  let effectiveProvider = '';
  let saving = false;

  const setStatus = statusSetter(statusEl);

  function fillModels(providerId, wanted) {
    const effective = providerId === 'auto'
      ? providers.find((p) => p.available && p.autoPick !== false)
      : providers.find((p) => p.id === providerId);
    const models = effective ? effective.models : [];
    const options = models.map((m) => ({ value: m.id, label: m.label || m.id }));
    // OpenRouter accepts any model id, so keep a saved id that is not in the list.
    const keepWanted = !!wanted && !models.some((m) => m.id === wanted) && (effective?.id === 'openrouter' || effective?.id === 'ollama');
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
        ? { value: p.id, label: providerLabel(p) }
        : {
            value: p.id,
            disabled: true,
            label: providerLabel(p),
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
    showAdmin(json.adminAi, providers);
    effectiveProvider = json.effective?.provider || '';
    if (modeEl) modeEl.value = json.selected?.mode || 'first';
    if (sourceEl) sourceEl.value = json.selected?.source || 'server';
    const keys = document.getElementById('auto-title-keys');
    if (keys) {
      const current = providers.find(p => p.id === (effectiveProvider || json.selected?.provider));
      keys.hidden = current?.id === 'ollama';
      keys.textContent = t(current?.viaPlan ? 'settings.accessLogin' : 'settings.archivistProviderKeys');
    }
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
  if (modeEl) loadWhenShown(modeEl, () => load().catch(() => setStatus(t('settings.autoTitleLoadFailed'), true)));
  const reload = loadWhenShown(providerEl, () => load().catch(() => setStatus(t('settings.autoTitleLoadFailed'), true)));
  window.addEventListener('cr-title-provider-settings-changed', reload);
}

function wireOllamaDiagnostics() {
  const field = (name) => document.getElementById('ollama-diag-' + name);
  const button = /** @type {import('../../components/ui/cr-bar-button.js').CrBarButton | null} */ (field('refresh'));
  if (!button) return;
  const label = (key) => t('settings.ollamaDiag' + key);
  async function refresh() {
    if (button.disabled) return;
    button.disabled = true;
    const status = field('status');
    status.textContent = label('Loading');
    status.classList.toggle('is-error', false);
    try {
      const { json } = await api('/api/settings/ollama/diagnostics');
      if (!json?.ok) throw new Error();
      const { model, online, loaded, stats, gpus } = json;
      field('model').textContent = model || label('Unset');
      field('last').textContent = stats
        ? new Date(stats.lastAt).toLocaleString(getCurrentLang()) + ' · ' + stats.lastMs + ' ms'
        : '—';
      field('errors').textContent = stats
        ? stats.failures + ' / ' + stats.calls + (stats.lastError
          ? ' · ' + label('Previous') + ' — ' + label('Error_' + stats.lastError) : '')
        : '—';
      field('gpu').textContent = gpus.map((gpu, i) =>
        `GPU ${i} · ${gpu.percent}% · ${gpu.usedMiB} / ${gpu.totalMiB} MiB`).join(' · ') || label('Unavailable');
      status.textContent = label(!online ? 'Offline' : !model ? 'Online' : loaded ? 'Loaded' : 'Idle');
      if (!online) status.classList.toggle('is-error', true);
    } catch {
      for (const key of ['model', 'last', 'errors', 'gpu']) field(key).textContent = '—';
      status.textContent = label('Failed');
      status.classList.toggle('is-error', true);
    } finally {
      button.disabled = false;
    }
  }
  button.addEventListener('click', refresh);
  loadWhenShown(button, refresh);
}

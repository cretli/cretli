/** Settings UI: browser storage usage charts/actions and the Browser panel policy form. */
import '../../components/ui/cr-storage-donut.js';
import * as api from '../../core/api/index.js';
import { t } from '../../i18n/index.js';
import { state as siteState } from '../../features/settings/chromeExtModel.js';
import {
  clearAppStorageData,
  clearCacheStorageAppData,
  clearIndexedDbAppData,
  clearLocalStorageAppData,
  clearSessionStorageAppData,
  collectCookieStats,
  collectLocalStorageStats,
  collectSessionStorageStats,
  formatBytes,
  formatPercent,
  getBrowserEnvironmentLines,
  listCacheStorageNames,
  listIndexedDbNames,
  readStorageEstimate,
  readStoragePersistence,
} from './storageStats.js';
import { crConfirm } from '../../lib/crDialogs.js';

function renderBrowserStorageCharts(container, charts, onAction) {
  if (!container) return;
  container.textContent = '';
  if (!Array.isArray(charts) || charts.length === 0) return;
  const fragment = document.createDocumentFragment();
  for (const chart of charts) {
    if (!chart || typeof chart !== 'object') continue;
    const donut = /** @type {any} */ (document.createElement('cr-storage-donut'));
    donut.label = chart.label || '';
    donut.subtitle = chart.subtitle || '';
    donut.hint = chart.hint || '';
    donut.value = Number(chart.value) || 0;
    donut.total = Number(chart.total) || 0;
    donut.tone = chart.tone || 'primary';
    if (chart.actionId && chart.actionLabel) {
      donut.actionLabel = chart.actionLabel;
      donut.dataset.browserStorageInlineAction = chart.actionId;
      donut.addEventListener('cr-clear', () => onAction(chart.actionId));
    }
    fragment.appendChild(donut);
  }
  container.appendChild(fragment);
}

export function initBrowserStorageTools() {
  const refreshBtn = /** @type {HTMLButtonElement | null} */ (document.getElementById('browser-storage-refresh-btn'));
  const clearLocalBtn = /** @type {HTMLButtonElement | null} */ (document.getElementById('browser-storage-clear-local-btn'));
  const clearIdbBtn = /** @type {HTMLButtonElement | null} */ (document.getElementById('browser-storage-clear-idb-btn'));
  const clearCacheBtn = /** @type {HTMLButtonElement | null} */ (document.getElementById('browser-storage-clear-cache-btn'));
  const clearAllBtn = /** @type {HTMLButtonElement | null} */ (document.getElementById('browser-storage-clear-all-btn'));
  const chartsEl = document.getElementById('browser-storage-charts');
  const summaryEl = document.getElementById('browser-storage-summary');
  const detailsEl = document.getElementById('browser-storage-details');
  const envEl = document.getElementById('browser-storage-environment');
  const statusEl = document.getElementById('browser-storage-status');
  if (!refreshBtn || !clearLocalBtn || !clearIdbBtn || !clearCacheBtn || !clearAllBtn) return;
  if (!chartsEl || !summaryEl || !detailsEl || !envEl || !statusEl) return;

  const setStatus = (text, isError = false) => {
    statusEl.textContent = text;
    statusEl.style.color = isError ? 'var(--cr-error)' : '';
  };

  const clearLocalAction = () => runClearAction(t('settings.browserStorageConfirmLocal'), async () => {
    clearLocalStorageAppData();
    clearSessionStorageAppData();
  });
  const clearIdbAction = () => runClearAction(t('settings.browserStorageConfirmIdb'), () => clearIndexedDbAppData());
  const clearCacheAction = () => runClearAction(t('settings.browserStorageConfirmCache'), () => clearCacheStorageAppData());
  const clearAllAction = () => runClearAction(t('settings.browserStorageConfirmAll'), async () => {
    await clearAppStorageData();
    setTimeout(() => window.location.reload(), 450);
  });
  const runInlineAction = (actionId) => {
    if (actionId === 'clear-local') {
      void clearLocalAction();
      return;
    }
    if (actionId === 'clear-idb') {
      void clearIdbAction();
      return;
    }
    if (actionId === 'clear-cache') {
      void clearCacheAction();
    }
  };

  const renderSnapshot = async () => {
    setStatus(t('common.loading'));
    const [estimate, localStats, sessionStats, idbNames, cacheNames, persisted] = await Promise.all([
      readStorageEstimate(),
      Promise.resolve(collectLocalStorageStats()),
      Promise.resolve(collectSessionStorageStats()),
      listIndexedDbNames(),
      listCacheStorageNames(),
      readStoragePersistence(),
    ]);
    const cookieStats = collectCookieStats();
    const usagePct = formatPercent(estimate.usage, estimate.quota);
    const idbUsage = Number(estimate.usageDetails?.indexedDB) || 0;
    const cacheUsage = Number(estimate.usageDetails?.caches) || 0;
    const localShareValue = localStats.appBytes;
    const localShareTotal = localStats.allBytes;
    const sessionShareValue = sessionStats.appBytes;
    const sessionShareTotal = sessionStats.allBytes;

    renderBrowserStorageCharts(chartsEl, [
      {
        label: t('settings.browserStorageChartOrigin'),
        subtitle: `${formatBytes(estimate.usage)} / ${formatBytes(estimate.quota)}`,
        value: estimate.usage,
        total: estimate.quota,
        hint: t('settings.browserStorageChartOriginHint', { percent: usagePct }),
        tone: 'primary',
      },
      {
        label: t('settings.browserStorageChartLocal'),
        subtitle: `${formatBytes(localShareValue)} / ${formatBytes(localShareTotal)}`,
        value: localShareValue,
        total: localShareTotal,
        hint: t('settings.browserStorageChartLocalHint', {
          percent: formatPercent(localShareValue, localShareTotal),
        }),
        tone: 'success',
        actionId: 'clear-local',
        actionLabel: t('settings.browserStorageClearLocalShort'),
      },
      {
        label: t('settings.browserStorageChartSession'),
        subtitle: `${formatBytes(sessionShareValue)} / ${formatBytes(sessionShareTotal)}`,
        value: sessionShareValue,
        total: sessionShareTotal,
        hint: t('settings.browserStorageChartSessionHint', {
          percent: formatPercent(sessionShareValue, sessionShareTotal),
        }),
        tone: 'success',
        actionId: 'clear-local',
        actionLabel: t('settings.browserStorageClearLocalShort'),
      },
      {
        label: t('settings.browserStorageChartIdb'),
        subtitle: `${formatBytes(idbUsage)} / ${formatBytes(estimate.usage)}`,
        value: idbUsage,
        total: estimate.usage,
        hint: estimate.hasUsageDetails
          ? t('settings.browserStorageChartIdbHint', { percent: formatPercent(idbUsage, estimate.usage) })
          : t('settings.browserStorageChartBreakdownUnavailable'),
        tone: 'warn',
        actionId: 'clear-idb',
        actionLabel: t('settings.browserStorageClearIdbShort'),
      },
      {
        label: t('settings.browserStorageChartCache'),
        subtitle: `${formatBytes(cacheUsage)} / ${formatBytes(estimate.usage)}`,
        value: cacheUsage,
        total: estimate.usage,
        hint: estimate.hasUsageDetails
          ? t('settings.browserStorageChartCacheHint', { percent: formatPercent(cacheUsage, estimate.usage) })
          : t('settings.browserStorageChartBreakdownUnavailable'),
        tone: 'warn',
        actionId: 'clear-cache',
        actionLabel: t('settings.browserStorageClearCacheShort'),
      },
    ], runInlineAction);

    summaryEl.textContent =
      `${t('settings.browserStorageUsageOrigin')}: ${formatBytes(estimate.usage)} / ${formatBytes(estimate.quota)} (${usagePct})\n` +
      `${t('settings.browserStorageUsagePersisted')}: ${persisted}\n` +
      `${t('settings.browserStorageUsageLocalAll')}: ${formatBytes(localStats.allBytes)} (${localStats.allCount})\n` +
      `${t('settings.browserStorageUsageLocalApp')}: ${formatBytes(localStats.appBytes)} (${localStats.appItems.length})\n` +
      `${t('settings.browserStorageUsageSessionAll')}: ${formatBytes(sessionStats.allBytes)} (${sessionStats.allCount})\n` +
      `${t('settings.browserStorageUsageSessionApp')}: ${formatBytes(sessionStats.appBytes)} (${sessionStats.appItems.length})\n` +
      `${t('settings.browserStorageUsageIdb')}: ${idbNames.length}\n` +
      `${t('settings.browserStorageUsageCache')}: ${cacheNames.length}\n` +
      `${t('settings.browserStorageUsageCookies')}: ${cookieStats.count} (${formatBytes(cookieStats.bytes)})`;

    const topKeys = localStats.appItems
      .slice(0, 12)
      .map((item, idx) => `${idx + 1}. ${item.key} — ${formatBytes(item.bytes)}`);
    const topSessionKeys = sessionStats.appItems
      .slice(0, 12)
      .map((item, idx) => `${idx + 1}. ${item.key} — ${formatBytes(item.bytes)}`);
    const idbLines = idbNames.length ? idbNames.map((name) => `- ${name}`) : ['- (none)'];
    const cacheLines = cacheNames.length ? cacheNames.map((name) => `- ${name}`) : ['- (none)'];
    detailsEl.textContent =
      `${t('settings.browserStorageTopLocal')}:\n${topKeys.length ? topKeys.join('\n') : '- (none)'}\n\n` +
      `${t('settings.browserStorageTopSession')}:\n${topSessionKeys.length ? topSessionKeys.join('\n') : '- (none)'}\n\n` +
      `${t('settings.browserStorageIndexedDbList')}:\n${idbLines.join('\n')}\n\n` +
      `${t('settings.browserStorageCacheList')}:\n${cacheLines.join('\n')}`;
    envEl.textContent = `${t('settings.browserStorageEnvironmentList')}:\n${getBrowserEnvironmentLines().join('\n')}`;
    setStatus('OK');
  };

  const setActionsDisabled = (disabled) => {
    refreshBtn.disabled = disabled;
    clearLocalBtn.disabled = disabled;
    clearIdbBtn.disabled = disabled;
    clearCacheBtn.disabled = disabled;
    clearAllBtn.disabled = disabled;
    const inlineDonuts = chartsEl.querySelectorAll('cr-storage-donut[data-browser-storage-inline-action]');
    for (const donut of inlineDonuts) {
      /** @type {any} */ (donut).actionDisabled = disabled;
    }
  };

  const runClearAction = async (confirmText, clearFn) => {
    if (!(await crConfirm(confirmText, { danger: true }))) return;
    setActionsDisabled(true);
    setStatus(t('common.removing'));
    try {
      await clearFn();
      setStatus(t('common.removed'));
      await renderSnapshot();
    } catch (err) {
      setStatus(`${t('settings.browserStorageErrorPrefix')}: ${err?.message || t('errors.unknown')}`, true);
    } finally {
      setActionsDisabled(false);
    }
  };

  refreshBtn.addEventListener('click', () => {
    void renderSnapshot();
  });

  clearLocalBtn.addEventListener('click', () => void clearLocalAction());

  clearIdbBtn.addEventListener('click', () => void clearIdbAction());

  clearCacheBtn.addEventListener('click', () => void clearCacheAction());

  clearAllBtn.addEventListener('click', () => void clearAllAction());

  void renderSnapshot();
}

/**
 * Short label for a policy key: the workspace file name without its
 * extension, or the folder name; the full key goes to the tooltip.
 *
 * @param {string} key
 * @returns {string}
 */
function browserPolicyWorkspaceLabel(key) {
  const parts = String(key || '').split(/[\\/]/).filter(Boolean);
  const last = parts[parts.length - 1] || String(key || '');
  return last.replace(/\.code-workspace$/i, '');
}

/**
 * Status line under the policy form: which Browser runtime the server uses and,
 * for an external Chrome, whether it is connected. Errors hide the line.
 *
 * @param {HTMLElement | null} el
 */
async function renderBrowserRuntimeStatus(el, knownRuntime = null) {
  if (!el) return;
  try {
    const runtime = knownRuntime || (await api.getBrowserRuntimeStatus())?.runtime || {};
    let text;
    if (runtime.available === false) {
      text = t('settings.browserExternalStatusUnavailable', { reason: runtime.reason || t('errors.unknown') });
    } else if (runtime.mode === 'external-cdp') {
      text = runtime.connected === true
        ? t('settings.browserExternalStatusConnected')
        : runtime.connected === false
          ? t('settings.browserExternalStatusDisconnected')
          : t('settings.browserExternalStatusUnknown');
    } else {
      text = t('settings.browserExternalStatusHeadless');
    }
    el.textContent = text;
    el.hidden = false;
  } catch {
    el.hidden = true;
  }
}

export function initBrowserSelfOriginSetting() {
  const checkbox = /** @type {HTMLInputElement | null} */ (document.getElementById('browser-policy-self-origin'));
  const privateNetwork = /** @type {HTMLInputElement | null} */ (document.getElementById('browser-policy-private-network'));
  const insecureTls = /** @type {HTMLInputElement | null} */ (document.getElementById('browser-policy-insecure-tls'));
  const externalBrowser = /** @type {HTMLInputElement | null} */ (document.getElementById('browser-policy-external-browser'));
  const claudeChrome = /** @type {HTMLInputElement | null} */ (document.getElementById('browser-policy-claude-chrome'));
  const cretliChromeExt = /** @type {HTMLInputElement | null} */ (document.getElementById('browser-policy-cretli-chrome-ext'));
  const desktopControl = /** @type {any} */ (document.getElementById('browser-policy-desktop-control'));
  const desktopApps = /** @type {any} */ (document.getElementById('browser-policy-desktop-apps'));
  const saveBtn = /** @type {HTMLButtonElement | null} */ (document.getElementById('browser-policy-self-origin-save'));
  const status = document.getElementById('browser-policy-self-origin-status');
  const workspaceHint = document.getElementById('browser-policy-workspace');
  if (!checkbox || !privateNetwork || !insecureTls || !externalBrowser || !claudeChrome || !cretliChromeExt || !saveBtn || !status) return;

  // The policy is per workspace; name the one being edited so it is never
  // mistaken for the policy of another tab or of the global selection.
  const showWorkspace = (result) => {
    if (!workspaceHint) return;
    const value = String(result?.effectiveKey || result?.workspaceKey || '').trim();
    const label = String(result?.workspaceLabel || '').trim() || browserPolicyWorkspaceLabel(value);
    workspaceHint.hidden = !value;
    workspaceHint.textContent = value ? t('settings.browserPolicyWorkspace', { key: label }) : '';
    // The tooltip never exposes an opaque registry id.
    workspaceHint.title = value.startsWith('cretli:ws:') ? label : value;
  };

  const overrides = document.getElementById('browser-policy-overrides');
  const overridesList = document.getElementById('browser-policy-overrides-list');
  const showOverrides = (folders) => {
    if (!overrides || !overridesList) return;
    const rows = Array.isArray(folders) ? folders : [];
    overridesList.textContent = '';
    overrides.hidden = rows.length === 0;
    for (const folder of rows) {
      const li = document.createElement('li');
      const name = document.createElement('span');
      name.textContent = browserPolicyWorkspaceLabel(folder);
      name.title = folder;
      const remove = /** @type {any} */ (document.createElement('cr-bar-button'));
      remove.textContent = t('settings.browserPolicyOverrideRemove');
      remove.title = t('settings.browserPolicyOverrideRemoveTitle', { folder: browserPolicyWorkspaceLabel(folder) });
      remove.addEventListener('click', async () => {
        remove.disabled = true;
        try {
          render(await api.deleteBrowserFolderOverride(folder));
        } catch (err) {
          setStatus(err?.message || t('errors.unknown'), true);
          remove.disabled = false;
        }
      });
      li.append(name, remove);
      overridesList.append(li);
    }
  };

  const setStatus = (message, isError = false) => {
    status.textContent = message;
    if (isError) status.dataset.tone = 'error';
    else delete status.dataset.tone;
  };
  const render = (result) => {
    showWorkspace(result);
    showOverrides(result?.folderOverrides);
    checkbox.checked = result?.policy?.allowSelfOrigin === true;
    privateNetwork.checked = result?.policy?.allowPrivateNetwork === true;
    insecureTls.checked = result?.policy?.allowInsecureTls === true;
    externalBrowser.checked = result?.policy?.allowExternalBrowser === true;
    claudeChrome.checked = result?.policy?.allowClaudeChrome === true;
    cretliChromeExt.checked = result?.policy?.allowCretliChromeExtension === true;
    if (desktopControl) {
      desktopControl.options = ['ask', 'allow', 'block'].map(value => ({ value, label: t('desktop.policy_' + value) }));
      desktopControl.value = result?.policy?.desktopBlocked ? 'block' : result?.policy?.allowDesktopControl ? 'allow' : 'ask';
    }
    if (desktopApps) desktopApps.value = (result?.policy?.desktopAllowedApps || []).join(', ');
    siteState.projectOrigins = result?.policy?.allowedOrigins || [];
    siteState.sharingEnabled = cretliChromeExt.checked;
    siteState.onChange();
  };
  const load = async () => {
    try {
      render(await api.getBrowserPolicy());
      setStatus('');
    } catch (err) {
      setStatus(err?.message || t('errors.unknown'), true);
    }
  };
  saveBtn.addEventListener('click', async () => {
    saveBtn.disabled = true;
    setStatus(t('common.saving'));
    try {
      const result = await api.patchBrowserPolicy({
        allowSelfOrigin: checkbox.checked,
        allowPrivateNetwork: privateNetwork.checked,
        allowInsecureTls: insecureTls.checked,
        allowExternalBrowser: externalBrowser.checked,
        allowClaudeChrome: claudeChrome.checked,
        allowCretliChromeExtension: cretliChromeExt.checked,
        ...(desktopControl?.value ? { allowDesktopControl: desktopControl.value === 'allow', desktopBlocked: desktopControl.value === 'block' } : {}),
        ...(desktopApps ? { desktopAllowedApps: String(desktopApps.value || '').split(/[,\n;]/).map((entry) => entry.trim()).filter(Boolean) } : {}),
      });
      // Show what the server actually stored (normalized, deduplicated).
      if (result?.policy) render(result);
      setStatus(t('common.saved'));
    } catch (err) {
      // An agent that controls the screen locks every change in Cretli, this form included.
      const locked = /desktop-agent-active/.test(`${/** @type {any} */ (err)?.code || ''} ${/** @type {any} */ (err)?.message || ''}`);
      setStatus(locked ? t('settings.browserDesktopLocked') : (err?.message || t('errors.unknown')), true);
    } finally {
      saveBtn.disabled = false;
    }
  });
  // Switching the tab to another workspace switches the policy being edited.
  window.addEventListener('cretli-view-context-changed', () => {
    siteState.projectOrigins = [];
    siteState.domainDraft = '';
    siteState.onChange();
    void load();
  });
  void load();
  initBrowserCdpSetting();
}

function buildBrowserDefaultModeOptions() {
  return [
    { value: '', label: t('settings.browserDefaultModeUnset') },
    { value: 'builtin', label: t('settings.browserDefaultModeBuiltin') },
    { value: 'external', label: t('settings.browserDefaultModeExternal') },
    { value: 'auto', label: t('settings.browserDefaultModeAuto') },
  ];
}

/**
 * External Chrome endpoint form: loads the stored address, then checks and
 * saves it. The server swaps the Browser driver in place, so the status line
 * reflects the new runtime right after a save.
 */
function initBrowserCdpSetting() {
  const statusLine = document.getElementById('browser-external-status');
  const urlInput = /** @type {any} */ (document.getElementById('browser-cdp-url'));
  const allowlistInput = /** @type {any} */ (document.getElementById('browser-cdp-allowlist'));
  const saveBtn = /** @type {any} */ (document.getElementById('browser-cdp-save'));
  const status = document.getElementById('browser-cdp-status');
  const envLocked = document.getElementById('browser-cdp-env-locked');
  const nativeNetwork = /** @type {any} */ (document.getElementById('browser-cdp-native-network'));
  const calmPaceMode = /** @type {any} */ (document.getElementById('browser-calm-pace-mode'));
  const maxSessions = /** @type {any} */ (document.getElementById('browser-cdp-max-sessions'));
  const defaultMode = /** @type {any} */ (document.getElementById('browser-default-mode'));
  const defaultModeLocked = document.getElementById('browser-default-mode-env-locked');
  if (defaultMode) defaultMode.options = buildBrowserDefaultModeOptions();
  if (!urlInput || !allowlistInput || !saveBtn || !status) {
    void renderBrowserRuntimeStatus(statusLine);
    return;
  }
  const setStatus = (message, tone = '') => {
    status.textContent = message;
    if (tone) status.dataset.tone = tone;
    else delete status.dataset.tone;
  };
  const render = (payload) => {
    const config = payload?.config || {};
    urlInput.value = config.cdpUrl || '';
    allowlistInput.value = config.cdpAllowlist || '';
    const locked = config.envLocked === true;
    urlInput.disabled = locked;
    allowlistInput.disabled = locked;
    if (defaultMode) {
      defaultMode.options = buildBrowserDefaultModeOptions();
      // Shows the stored Settings value; an unset one means the implicit default.
      defaultMode.value = config.defaultModeLocked ? String(config.defaultMode || '') : String(config.settingsDefaultMode || '');
      defaultMode.disabled = config.defaultModeLocked === true;
    }
    if (defaultModeLocked) defaultModeLocked.hidden = config.defaultModeLocked !== true;
    if (nativeNetwork) nativeNetwork.checked = config.nativeNetwork === true;
    if (calmPaceMode) calmPaceMode.checked = config.calmPaceMode === true;
    if (maxSessions) {
      maxSessions.value = String(config.maxSessions ?? '');
      if (config.maxSessionsLimit) maxSessions.max = String(config.maxSessionsLimit);
    }
    // The network mode is a Settings-only switch, so saving stays possible
    // even when .env pins the endpoint.
    saveBtn.disabled = locked && !nativeNetwork;
    if (envLocked) envLocked.hidden = !locked;
    void renderBrowserRuntimeStatus(statusLine, payload?.runtime || null);
  };
  const errorMessage = (payload) => {
    if (payload?.code === 'sessions-active') return t('settings.browserCdpErrorSessions');
    if (payload?.code === 'env-locked') return t('settings.browserCdpErrorEnvLocked');
    if (payload?.code === 'invalid-browser-mode') return t('settings.browserDefaultModeInvalid');
    if (payload?.code === 'cdp-unreachable') {
      return t('settings.browserCdpErrorUnreachable', { detail: payload.error || t('errors.unknown') });
    }
    return payload?.error || t('errors.unknown');
  };
  saveBtn.addEventListener('click', async () => {
    saveBtn.disabled = true;
    setStatus(t('settings.browserCdpChecking'));
    try {
      const urlVal = String(urlInput.getLiveValue?.() ?? urlInput.value ?? '').trim();
      const allowlistVal = String(allowlistInput.getLiveValue?.() ?? allowlistInput.value ?? '').trim();
      const body = urlInput.disabled ? {} : {
        cdpUrl: urlVal,
        cdpAllowlist: allowlistVal,
      };
      if (nativeNetwork) body.nativeNetwork = nativeNetwork.checked;
      if (calmPaceMode) body.calmPaceMode = calmPaceMode.checked;
      if (defaultMode && !defaultMode.disabled) body.defaultMode = defaultMode.value;
      const maxSessionsVal = maxSessions ? String(maxSessions.getLiveValue?.() ?? maxSessions.value ?? '').trim() : '';
      if (maxSessionsVal) body.maxSessions = Number(maxSessionsVal);
      const payload = await api.putBrowserRuntimeConfig(body);
      if (!payload?.ok) {
        setStatus(errorMessage(payload), 'error');
        return;
      }
      render(payload);
      setStatus(payload.config?.envLocked
        ? t('common.saved')
        : payload.config?.cdpUrl
        ? t('settings.browserCdpSavedExternal', { version: payload.runtime?.version || 'Chrome' })
        : t('settings.browserCdpSavedHeadless'), 'success');
    } catch (err) {
      setStatus(err?.message || t('errors.unknown'), 'error');
    } finally {
      saveBtn.disabled = urlInput.disabled && !nativeNetwork;
    }
  });
  void api.getBrowserRuntimeConfig()
    .then((payload) => render(payload))
    .catch(() => void renderBrowserRuntimeStatus(statusLine));
}

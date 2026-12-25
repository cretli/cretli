import { t } from '../../i18n/index.js';
import { initSettingsCategoryNavigation } from '../../features/settings/settingsCategoryNavigation.js';
import { initSettingsHarnessPicker } from '../../features/settings/settingsHarnessPicker.js';
import { initSettingsUnsavedChanges } from '../../features/settings/settingsUnsavedChanges.js';
/** Settings panel tabs: heavy-module init, tab bar state, per-tab refresh and click wiring. */
import { applySettingsFooters } from '../../features/settings/settingsFooters.js';
import {
  embeddedPanelForSettingsTab,
  mountEmbeddedSettingsPanel,
  resolveSettingsSectionTab,
  restoreEmbeddedSettingsPanel,
  syncSettingsUsageSubView,
} from '../../features/settings/settingsEmbeddedPanels.js';
import { refreshLogsPanelDom } from '../../core/logging/logger.js';
import { initLanSettings } from '../../features/settings/models/lanSettings.js';
import { initModelSettings, refreshModelSettingsPanel } from '../../features/settings/models/modelSettings.js';
import { HARNESS_MODEL_SETTINGS_PANELS, syncOptionalHarnessPanels } from '../../features/settings/models/harnessModelSettingsPanels.js';
import { showHarnessStatistics } from '../../features/harness-health/harnessHealthCard.js';
import { refreshHarnessSettingsPanel } from '../../features/settings/models/harnessSettings.js';
import { refreshHarnessVersionCardsForTab } from '../../features/settings/harnessVersionCard.js';
import {
  SPA_HARNESS_IDS,
  SPA_SETTINGS_TABS,
  isHarnessSettingsTab,
  isHarnessSubtabOf,
  isWorkspaceSettingsTab,
  isInterfaceSettingsTab,
  isChatSettingsTab,
  isDelegationSettingsTab,
  isWatcherSettingsTab,
  isUsageSettingsTab,
  isConnectionSettingsTab,
  isMaintenanceSettingsTab,
  isMcpSettingsTab,
  isMcpOperatorSettingsTab,
  remapSettingsTab,
} from '../../../lib/spa-routes.js';
import { readStorageValueWithAlias, writeStorageValueWithAlias } from '../../lib/storageKeyAlias.js';
import { isStatusParserPanelEnabled, readRequestedSettingsTab } from './panelRouter.js';
import { getSharedSpaNavigation } from './spaNavigationBridge.js';
import { callLoadedPanel, loadSettingsPanel } from './panelLoader.js';

let settingsHeavyModulesInitialized = false;

export function ensureSettingsHeavyModules() {
  if (settingsHeavyModulesInitialized) return;
  settingsHeavyModulesInitialized = true;
  initLanSettings();
  initModelSettings();
  for (const panel of HARNESS_MODEL_SETTINGS_PANELS) panel.init();
  void syncOptionalHarnessPanels();
}

/** @type {Promise<typeof import('./settingsDeferred.js')> | null} */
let deferredSettingsPromise = null;

function loadDeferredSettings() {
  deferredSettingsPromise ||= import(/* webpackChunkName: "settings-deferred" */ './settingsDeferred.js');
  return deferredSettingsPromise;
}

const SETTINGS_TAB_LS_KEY = 'cretli-settings-tab';
const SETTINGS_TABS = SPA_SETTINGS_TABS;

/**
 * Returns the harness id for third-level settings tabs such as
 * `harness-opencode-models`, or `''` for the overview/unknown tabs.
 *
 * @param {string} tabId
 * @returns {string}
 */
function getHarnessIdFromSettingsTab(tabId) {
  const raw = typeof tabId === 'string' ? tabId.trim() : '';
  if (!raw.startsWith('harness-')) return '';
  return SPA_HARNESS_IDS.find(
    (harnessId) => raw === `harness-${harnessId}` || raw.startsWith(`harness-${harnessId}-`),
  ) || '';
}

/**
 * True for a harness Keys/Models sub-tab (the model catalog is loaded there).
 * The OpenCode Approvals tab is excluded.
 *
 * @param {string} tabId
 * @param {string} harnessId
 * @returns {boolean}
 */
function isHarnessModelSubtab(tabId, harnessId) {
  if (!isHarnessSubtabOf(tabId, harnessId)) return false;
  return tabId === `harness-${harnessId}-keys` || tabId === `harness-${harnessId}-models`;
}

export function ensureSettingsTabsVisible() {
  const tabBar = document.getElementById('settings-tabs');
  if (!tabBar) return;
  tabBar.hidden = false;
  tabBar.style.display = 'flex';
  tabBar.style.visibility = 'visible';
  tabBar.style.opacity = '1';
  tabBar.querySelectorAll('.settings-tab').forEach((btn) => {
    if (!tabBar.dataset.categoriesReady) btn.hidden = false;
    btn.style.display = 'inline-flex';
    btn.style.visibility = 'visible';
    btn.style.opacity = '1';
  });
}

/**
 * Load and refresh an ops/diagnostic panel mounted inside Settings.
 *
 * @param {string} panelId
 */
function refreshEmbeddedSettingsPanel(panelId) {
  if (!panelId) return;
  mountEmbeddedSettingsPanel(panelId);
  if (panelId === 'logs') {
    refreshLogsPanelDom();
    return;
  }
  if (panelId === 'instances') {
    loadSettingsPanel('instances', () => callLoadedPanel('instances', 'refreshInstancesPanel'));
    return;
  }
  if (panelId === 'fleet') {
    loadSettingsPanel('fleet', () => {});
    return;
  }
  if (panelId === 'projects') {
    loadSettingsPanel('projects', () => {});
    return;
  }
  if (panelId === 'tests' && isStatusParserPanelEnabled()) {
    loadSettingsPanel('statusTests', () => {});
  }
}

/** Visible failure of a lazy Settings section, with a full reload as the way out. @param {string} tabId */
function showSectionLoadError(tabId) {
  const section = document.querySelector(`.settings-section[data-settings-tab="${tabId}"]`);
  if (!section || section.querySelector(':scope > .panel-load-error')) return;
  const box = document.createElement('div');
  box.className = 'panel-load-error';
  const text = document.createElement('span');
  text.textContent = t('errors.panelLoad');
  const reload = document.createElement('button');
  reload.type = 'button';
  reload.className = 'panel-load-error-retry';
  reload.textContent = t('errors.panelLoadRetry');
  reload.addEventListener('click', () => window.location.reload());
  box.append(text, reload);
  section.prepend(box);
}

/**
 * @param {string} rawTabId
 */
export function refreshSettingsTabPanels(rawTabId) {
  const settingsPanel = document.getElementById('settings-panel');
  if (!settingsPanel?.classList.contains('active')) return;
  const tabId = remapSettingsTab(rawTabId);
  const embeddedPanelId = embeddedPanelForSettingsTab(tabId);
  if (embeddedPanelId) {
    refreshEmbeddedSettingsPanel(embeddedPanelId);
    return;
  }
  const sectionTabId = resolveSettingsSectionTab(tabId);
  ensureSettingsHeavyModules();
  if (tabId === 'harness' || tabId.startsWith('harness-overview-')) refreshHarnessSettingsPanel(tabId);
  refreshHarnessVersionCardsForTab(tabId);
  if (getHarnessIdFromSettingsTab(tabId) && tabId.endsWith('-stats')) void showHarnessStatistics(getHarnessIdFromSettingsTab(tabId));
  if (isHarnessModelSubtab(tabId, 'sdk')) refreshModelSettingsPanel();
  for (const panel of HARNESS_MODEL_SETTINGS_PANELS) {
    if (isHarnessModelSubtab(tabId, panel.harness)) panel.refresh();
  }
  if (tabId.endsWith('-approvals')) {
    const section = document.querySelector(`.settings-section[data-settings-tab="${tabId}"]`);
    section?.querySelectorAll('cr-permission-grants').forEach((panel) => void panel.refresh());
  }
  if (tabId === 'workspace') {
    // Unified project model: the folder cards move to the Projects panel.
    void import('../../features/projects/workspaceSettingsNotice.js').then((mod) => mod.refreshWorkspaceSettingsMode());
  }
  if (tabId === 'workspace-docs') {
    void import('../../features/docs/docsSettings.js').then((mod) => mod.refreshDocsSettings());
  }
  if (tabId === 'workspace-rules') {
    loadSettingsPanel('agentsSettings', () => {});
  }
  if (sectionTabId === 'chat') {
    refreshModelSettingsPanel();
  }
  if (sectionTabId === 'interface-voice') {
    void import('../../features/voice/voiceDiagnosticsPanel.js').then(({ refreshVoiceDiagnostics }) => refreshVoiceDiagnostics());
  }
  if (sectionTabId === 'interface-voice-authority') {
    void import('../../features/settings/voiceAuthoritySettings.js').then(({ mountVoiceAuthority }) => {
      const host = document.getElementById('voice-authority-settings-root');
      if (host) mountVoiceAuthority(host);
    });
  }
  if (sectionTabId === 'connection') {
    void import('../../features/settings/adminSetup.js').then(
      ({ mountAdminSetup }) => mountAdminSetup(),
      () => showSectionLoadError(sectionTabId),
    );
  } else {
    document.getElementById('admin-setup-root')?.replaceChildren();
  }
  if (tabId === 'connection-certificates') {
    void import('../../features/settings/tlsSettings.js').then(({ refreshTlsSettings }) => refreshTlsSettings());
  }
  if (tabId === 'interface-browser' || tabId === 'workspace-browser') {
    void import('../../features/settings/chromeExtSettings.js').then(({ refreshChromeExtSettings }) => refreshChromeExtSettings());
  }
  if (sectionTabId === 'connection-network') {
    void import('../../features/settings/networkSettings.js').then(({ refreshNetworkSettings }) => refreshNetworkSettings());
  }
  if (sectionTabId === 'connection-autostart') {
    void import('../../features/settings/supervisorSettings.js').then(({ refreshSupervisorSettings }) => refreshSupervisorSettings());
    void import('../../features/settings/autostartSettings.js').then(({ refreshAutostartSettings }) => refreshAutostartSettings());
  }
  if (sectionTabId === 'connection-companion') {
    void import('../../features/settings/companionSettings.js').then(({ refreshCompanionSettings }) => refreshCompanionSettings());
    void import('../../features/settings/assistantSettings.js').then(({ refreshAssistantSettings }) => refreshAssistantSettings());
  }
  if (sectionTabId === 'connection-devices') {
    // A rebuild or restart can remove the chunk an open page asks for: say so instead of staying blank.
    void import('../../features/devices/androidDeviceSettings.js').then(
      ({ refreshAndroidDeviceSettings }) => refreshAndroidDeviceSettings(),
      () => showSectionLoadError(sectionTabId),
    );
  }
  if (sectionTabId === 'firebase' || sectionTabId === 'android-play' || sectionTabId === 'esp32') {
    void import('../../features/settings/developmentSettings.js').then(
      ({ mountDevelopmentSettings }) => mountDevelopmentSettings(sectionTabId),
      () => showSectionLoadError(sectionTabId),
    );
  }
  if (sectionTabId === 'device-registry') {
    void import('../../features/devices/registeredDevicesSettings.js').then(
      ({ refreshRegisteredDevicesSettings }) => refreshRegisteredDevicesSettings(),
      () => showSectionLoadError(sectionTabId),
    );
  }
  if (sectionTabId === 'diagnostics-performance') {
    void import('../../features/settings/performanceSettings.js').then(({ refreshPerformanceSettings }) => refreshPerformanceSettings());
  }
  void loadDeferredSettings().then((mod) => mod.refreshDeferredSettingsTab(tabId));
  if (tabId === 'widgets') {
    loadSettingsPanel('widget', () => callLoadedPanel('widget', 'refreshWidgetPanel'));
  }
  if (tabId === 'mcp-clients') {
    loadSettingsPanel('mcpSettings', () => callLoadedPanel('mcpSettings', 'refreshExternalMcpSettingsPanel'));
  }
  if (tabId === 'mcp') {
    loadSettingsPanel('mcpSettings', () => callLoadedPanel('mcpSettings', 'refreshMcpSettingsPanel'));
  }
  if (tabId === 'execution') {
    loadSettingsPanel('executionSettings', () => callLoadedPanel('executionSettings', 'refreshExecutionSettingsPanel'));
  }
  if (isWatcherSettingsTab(tabId)) {
    loadSettingsPanel('watcherSettings', () => {
      const root = document.getElementById('settings-watcher-root');
      if (root?.dataset.rendered === 'true') {
        callLoadedPanel('watcherSettings', 'syncWorkspaceWatcherSettingsTab');
        return;
      }
      callLoadedPanel('watcherSettings', 'refreshWorkspaceWatcherSettingsPanel');
    });
  }
}

/**
 * @param {HTMLElement} btn
 * @param {string} tabId
 * @param {boolean} inMainBar
 * @returns {boolean}
 */
function isSettingsTabButtonActive(btn, tabId, inMainBar) {
  const btnTab = btn.dataset.settingsTab || '';
  if (inMainBar && btnTab === 'workspace') return isWorkspaceSettingsTab(tabId);
  if (inMainBar && btnTab === 'harness') return isHarnessSettingsTab(tabId);
  if (inMainBar && btnTab === 'interface') return isInterfaceSettingsTab(tabId);
  if (inMainBar && btnTab === 'chat') return isChatSettingsTab(tabId);
  if (inMainBar && btnTab === 'delegations') return isDelegationSettingsTab(tabId);
  if (inMainBar && btnTab === 'watcher') return isWatcherSettingsTab(tabId);
  if (inMainBar && btnTab === 'usage') return isUsageSettingsTab(tabId);
  if (inMainBar && btnTab === 'connection') return isConnectionSettingsTab(tabId);
  if (inMainBar && btnTab === 'backups') return isMaintenanceSettingsTab(tabId);
  if (inMainBar && (btnTab === 'diagnostics' || btnTab === 'diagnostics-logs')) {
    return tabId === 'diagnostics' || tabId.startsWith('diagnostics-');
  }
  if (inMainBar && btnTab === 'mcp') return isMcpSettingsTab(tabId);
  if (!inMainBar && btnTab === 'mcp-operator' && btn.closest('#settings-mcp-tabs')) return isMcpOperatorSettingsTab(tabId);
  const harnessTab = btn.dataset.harnessTab || '';
  if (!inMainBar && btnTab === 'harness' && btn.closest('#settings-harness-tabs')) return tabId === 'harness' || tabId.startsWith('harness-overview-');
  if (harnessTab) return isHarnessSubtabOf(tabId, harnessTab);
  return btnTab === tabId;
}

/**
 * @param {HTMLElement | null} root
 * @param {string} tabId
 * @param {boolean} inMainBar
 * @returns {HTMLElement | null}
 */
export function applySettingsTabButtonState(root, tabId, inMainBar) {
  const buttons = /** @type {HTMLElement[]} */ (root ? [...root.querySelectorAll('.settings-tab')] : []);
  const directMatches = buttons.map((btn) => isSettingsTabButtonActive(btn, tabId, inMainBar));
  // Bridge/fallback tabs (e.g. maintenance-updates -> account) fall back to their target section button
  // only when no button in the bar matches the tab directly (preserving watcher/mcp-operator sub-tabs).
  const fallbackTabId = !directMatches.some(Boolean) ? resolveSettingsSectionTab(tabId) : '';
  let activeBtn = null;
  buttons.forEach((btn, idx) => {
    const isActive = directMatches[idx] || Boolean(
      fallbackTabId
      && fallbackTabId !== tabId
      && (
        isSettingsTabButtonActive(btn, fallbackTabId, inMainBar)
        || (inMainBar && (btn.dataset.settingsTab || '') === 'interface' && fallbackTabId.startsWith('interface-'))
      ),
    );
    btn.classList.toggle('active', isActive);
    if (inMainBar) {
      if (isActive) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    } else btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
    if (isActive) activeBtn = btn;
  });
  return activeBtn;
}

export function applySettingsTab(tabId) {
  let resolvedTabId = remapSettingsTab(tabId);
  if (resolvedTabId === 'diagnostics-tests' && !isStatusParserPanelEnabled()) {
    resolvedTabId = 'diagnostics-logs';
  }
  if (!SETTINGS_TABS.includes(resolvedTabId)) return;
  const settingsPanel = document.getElementById('settings-panel');
  if (settingsPanel && settingsPanel.dataset.activeSettingsTab !== resolvedTabId) {
    settingsPanel.dataset.activeSettingsTab = resolvedTabId;
    const sections = settingsPanel.querySelector('.settings-sections');
    if (sections) sections.scrollTop = 0;
  }
  // Lets tab-scoped panels (voice diagnostics) release the microphone when their tab is left.
  window.dispatchEvent(new CustomEvent('cr-settings-tab-changed', { detail: { tabId: resolvedTabId } }));
  const mainBar = document.getElementById('settings-tabs');
  const harnessBar = document.getElementById('settings-harness-tabs');
  const interfaceBar = document.getElementById('settings-interface-tabs');
  const chatBar = document.getElementById('settings-chat-tabs');
  const delegationBar = document.getElementById('settings-delegation-tabs');
  const watcherBar = document.getElementById('settings-watcher-tabs');
  const connectionBar = document.getElementById('settings-connection-tabs');
  const mcpBar = document.getElementById('settings-mcp-tabs');
  const mcpOperatorBar = document.getElementById('settings-mcp-operator-tabs');
  let activeBtn = applySettingsTabButtonState(mainBar, resolvedTabId, true);
  activeBtn = applySettingsTabButtonState(harnessBar, resolvedTabId, false) || activeBtn;
  activeBtn = applySettingsTabButtonState(interfaceBar, resolvedTabId, false) || activeBtn;
  activeBtn = applySettingsTabButtonState(chatBar, resolvedTabId, false) || activeBtn;
  activeBtn = applySettingsTabButtonState(delegationBar, resolvedTabId, false) || activeBtn;
  activeBtn = applySettingsTabButtonState(watcherBar, resolvedTabId, false) || activeBtn;
  activeBtn = applySettingsTabButtonState(connectionBar, resolvedTabId, false) || activeBtn;
  activeBtn = applySettingsTabButtonState(mcpBar, resolvedTabId, false) || activeBtn;
  activeBtn = applySettingsTabButtonState(mcpOperatorBar, resolvedTabId, false) || activeBtn;

  const activeHarnessId = resolvedTabId === 'harness' || resolvedTabId.startsWith('harness-overview-')
    ? 'overview' : getHarnessIdFromSettingsTab(resolvedTabId);
  document.querySelectorAll('.settings-harness-subtab-bar').forEach((bar) => {
    const barHarnessId = bar.dataset.harnessId || '';
    const isVisible = Boolean(activeHarnessId) && barHarnessId === activeHarnessId;
    bar.hidden = !isVisible;
    const barActiveBtn = applySettingsTabButtonState(bar, resolvedTabId, false);
    if (isVisible) activeBtn = barActiveBtn || activeBtn;
  });

  if (harnessBar) harnessBar.hidden = !isHarnessSettingsTab(resolvedTabId);
  if (interfaceBar) interfaceBar.hidden = !isInterfaceSettingsTab(resolvedTabId);
  if (chatBar) chatBar.hidden = !isChatSettingsTab(resolvedTabId);
  if (delegationBar) delegationBar.hidden = !isDelegationSettingsTab(resolvedTabId);
  if (watcherBar) watcherBar.hidden = !isWatcherSettingsTab(resolvedTabId);
  if (connectionBar) connectionBar.hidden = !isConnectionSettingsTab(resolvedTabId);
  if (mcpBar) mcpBar.hidden = !isMcpSettingsTab(resolvedTabId);
  if (mcpOperatorBar) mcpOperatorBar.hidden = !isMcpOperatorSettingsTab(resolvedTabId);

  const embeddedPanelId = embeddedPanelForSettingsTab(resolvedTabId);
  const sectionTabId = resolveSettingsSectionTab(resolvedTabId);
  if (embeddedPanelId) {
    document.querySelectorAll('.settings-section[data-settings-tab]').forEach((section) => {
      /** @type {HTMLElement} */ (section).hidden = true;
    });
    mountEmbeddedSettingsPanel(embeddedPanelId);
    applySettingsFooters(document, '');
  } else {
    restoreEmbeddedSettingsPanel();
    document.querySelectorAll('.settings-section[data-settings-tab]').forEach((section) => {
      if (
        section.id === 'settings-account-section'
        && section.dataset.accountEnabled !== 'true'
      ) {
        section.hidden = true;
        return;
      }
      const sectionTab = section.dataset.settingsTab || '';
      // Shared multi-view tabs (Watcher, MCP operator, Usage) resolve to their host section.
      section.hidden = sectionTab !== sectionTabId;
    });
    if (sectionTabId === 'usage') syncSettingsUsageSubView(resolvedTabId);
    applySettingsFooters(document, sectionTabId, resolvedTabId);
  }
  try {
    writeStorageValueWithAlias(localStorage, SETTINGS_TAB_LS_KEY, resolvedTabId);
  } catch (_) {}
  if (activeBtn && typeof activeBtn.scrollIntoView === 'function') {
    activeBtn.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
  }
  refreshSettingsTabPanels(resolvedTabId);
}

function bindSettingsTabClicks(root) {
  if (!root) return;
  root.querySelectorAll('.settings-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tabId = btn.dataset.settingsTab || 'workspace';
      void getSharedSpaNavigation()?.navigate(
        { panel: 'settings', settingsTab: tabId },
        { explicit: true },
      );
    });
  });
}

export function initSettingsTabs() {
  const tabBar = document.getElementById('settings-tabs');
  if (!tabBar) return;
  ensureSettingsTabsVisible();
  initSettingsCategoryNavigation();
  initSettingsHarnessPicker();
  initSettingsUnsavedChanges();

  let initialTab = 'workspace';
  const requestedTab = remapSettingsTab(readRequestedSettingsTab());
  if (requestedTab && SETTINGS_TABS.includes(requestedTab)) {
    initialTab = requestedTab;
  } else {
    try {
      const stored = remapSettingsTab(readStorageValueWithAlias(localStorage, SETTINGS_TAB_LS_KEY, ''));
      if (stored && SETTINGS_TABS.includes(stored)) initialTab = stored;
    } catch (_) {}
  }

  bindSettingsTabClicks(tabBar);
  bindSettingsTabClicks(document.getElementById('settings-harness-tabs'));
  bindSettingsTabClicks(document.getElementById('settings-interface-tabs'));
  bindSettingsTabClicks(document.getElementById('settings-chat-tabs'));
  bindSettingsTabClicks(document.getElementById('settings-delegation-tabs'));
  bindSettingsTabClicks(document.getElementById('settings-watcher-tabs'));
  bindSettingsTabClicks(document.getElementById('settings-connection-tabs'));
  bindSettingsTabClicks(document.getElementById('settings-mcp-tabs'));
  bindSettingsTabClicks(document.getElementById('settings-mcp-operator-tabs'));
  document.querySelectorAll('.settings-harness-subtab-bar').forEach((bar) => {
    bindSettingsTabClicks(bar);
  });
  applySettingsTab(initialTab);
}

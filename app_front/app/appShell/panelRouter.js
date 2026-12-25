import { appLogger, refreshLogsPanelDom } from '../../core/logging/logger.js';
import {
  readStorageValueWithAlias,
  writeStorageValueWithAlias,
} from '../../lib/storageKeyAlias.js';
import { parseSpaPath, parseSpaRoute, remapLegacySpaPanel } from '../../../lib/spa-routes.js';
import { navigateSpa } from './spaNavigationBridge.js';
import { resolveBootRouteIntent } from './viewRouteStorage.js';
import { t } from '../../i18n/index.js';
import { scheduleChatSendBarReserveSync } from '../../features/chat/chatSendBarLayout.js';
import { initTabIndicator } from './tabIndicator.js';
import { getLastMainPanel, getLastNonPlansMainPanel } from './panelRegistry.js';
import { createTabsMoreMenu } from './tabsMoreMenu.js';
import { restoreEmbeddedSettingsPanel } from '../../features/settings/settingsEmbeddedPanels.js';

const LAST_PANEL_STORAGE_KEY = 'cretli-last-panel';
const SETTINGS_TAB_STORAGE_KEY = 'cretli-settings-tab';
const STATUS_PARSER_PANEL_STORAGE_KEY = 'cretli-debug-status';

/**
 * The status-parser panel is a developer tool (parser fixtures, flow scenarios,
 * raw buffer playground), so it shares the flag that enables status debug logs:
 * ?debug-status or localStorage 'cretli-debug-status' = '1'.
 * @returns {boolean}
 */
export function isStatusParserPanelEnabled() {
  if (typeof window === 'undefined') return false;
  const query = (typeof window.location !== 'undefined' && window.location.search) || '';
  if (/\bdebug-status\b/.test(query)) return true;
  try {
    return readStorageValueWithAlias(localStorage, STATUS_PARSER_PANEL_STORAGE_KEY, '') === '1';
  } catch (_) {
    return false;
  }
}

/**
 * Reads a deep-link parameter (PWA shortcut, push notification).
 * @param {string} name
 * @returns {string}
 */
function readQueryParam(name) {
  if (typeof window === 'undefined') return '';
  try {
    return new URLSearchParams(window.location.search || '').get(name)?.trim() || '';
  } catch (_) {
    return '';
  }
}

/** @returns {string} */
export function readRequestedPanel() {
  return readQueryParam('panel');
}

/** @returns {string} */
export function readRequestedChatId() {
  return readQueryParam('chat');
}

/** @returns {string} */
export function readRequestedPanelFromPath() {
  if (typeof window === 'undefined') return '';
  return parseSpaPath(window.location?.pathname || '')?.panel || '';
}

/** @returns {string} */
export function readRequestedSettingsTab() {
  if (typeof window === 'undefined') return '';
  const fromPath = parseSpaPath(window.location?.pathname || '')?.settingsTab || '';
  if (fromPath) return fromPath;
  const fromQuery = readQueryParam('tab');
  if (fromQuery) return fromQuery;
  const fromPanelQuery = remapLegacySpaPanel(readQueryParam('panel'))?.settingsTab || '';
  if (fromPanelQuery) return fromPanelQuery;
  try {
    const savedPanel = readStorageValueWithAlias(localStorage, LAST_PANEL_STORAGE_KEY, '');
    return remapLegacySpaPanel(savedPanel)?.settingsTab || '';
  } catch (_) {
    return '';
  }
}

/**
 * Sub-view of the panel the URL already points at, or `''` when the URL is on a
 * different panel. The router does not own sub-view state yet (stage 3), so this
 * only keeps an allowlisted address such as `/git/worktrees` from being rewritten
 * down to `/git` on boot or F5.
 *
 * @param {string} panelId
 * @returns {string}
 */
function currentPanelSubview(panelId) {
  if (typeof window === 'undefined') return '';
  const route = parseSpaRoute({ pathname: window.location?.pathname || '', search: '' });
  if (!route || route.panel !== panelId) return '';
  return route.subview;
}

/**
 * @param {string} panelId
 * @param {string} [settingsTab]
 */
export function replaceLocationView(panelId, settingsTab = '') {
  if (typeof window === 'undefined') return;
  const intent = { panel: panelId, subview: currentPanelSubview(panelId) };
  if (settingsTab) intent.settingsTab = settingsTab;
  void navigateSpa(intent, { explicit: false, history: 'replace' });
}

/**
 * @deprecated History writes go through SPA navigation only; kept for tests that stub this name.
 * @param {string} canonicalPath
 */
export function replaceLocationCanonical(_canonicalPath) {
  // Intentionally no-op: canonicalization is owned by navigate / replaceCanonicalUrl.
}

export function createPanelRouter(deps = {}) {
  const {
    appModes = {},
    mainPanels = [],
    setLastMainPanel = () => {},
    setActivePanel = () => {},
    setSpecialCharsBarVisibility = () => {},
    ensurePanelReady = () => Promise.resolve(),
    fitTerminalPanel = () => {},
    loadChatsFromServer = () => {},
    fitAllChats = () => {},
    getActiveSendBar = () => null,
    getTerminalSendBar = () => null,
    fitTasksTerminal = () => {},
    preloadTasksDropdown = () => {},
    ensureTaskRunsReconnected = () => Promise.resolve(),
    refreshTasksList = () => {},
    ensureFilesPanelInitialized = () => {},
    refreshFilesPanel = () => {},
    refreshGitInfo = () => {},
    refreshGithubVisibility = () => {},
    applyGitSubview = () => {},
    refreshInstancesPanel = () => {},
    refreshAppsPanel = () => {},
    refreshDevicesPanel = () => {},
    refreshBrowserPanel = () => {},
    refreshDecisionsPanel = () => import('../../features/decisions/decisionsPanel.js').then((mod) => mod.refreshDecisionsPanel()),
    refreshScheduledPanel = () => import(/* webpackChunkName: "panel-misc" */ '../../features/wakeups/scheduledPanel.js').then((mod) => mod.refreshScheduledPanel()),
    refreshDocsPanel = () => import(/* webpackChunkName: "panel-docs" */ '../../features/docs/docsPanel.js').then((mod) => mod.refreshDocsPanel()),
    refreshInitiativesPanel = () => import(/* webpackChunkName: "panel-plans" */ '../../features/initiatives/initiativesPanel.js').then((mod) => mod.refreshInitiativesPanel()),
    onShowSettings = () => {},
    onMainTabSelect = null,
  } = deps;

  /** @type {ReturnType<typeof createTabsMoreMenu> | null} */
  let tabsMoreMenu = null;

  function isPanelAllowed(panelId, modeConfig) {
    if (!panelId || !modeConfig?.allowedPanels) return false;
    return modeConfig.allowedPanels.includes(panelId);
  }

  function clearPanelLoadError(panelId) {
    const panel = document.getElementById(`${panelId}-panel`);
    panel?.querySelector(':scope > .panel-load-error')?.remove();
  }

  /**
   * A lazy panel chunk can fail to load even though the server answers 200 —
   * a stale browser cache or a dist directory mixing artifacts from two builds
   * makes webpack reject with ChunkLoadError. Without this the rejection is
   * silent and the panel just stays empty, which is impossible to diagnose.
   * @param {string} panelId
   * @param {unknown} err
   * @param {() => void} retry
   */
  function showPanelLoadError(panelId, err, retry) {
    appLogger.log('panel-load', `Panel "${panelId}" failed to load: ${err?.message || err}`);
    const panel = document.getElementById(`${panelId}-panel`);
    if (!panel) return;
    let box = panel.querySelector(':scope > .panel-load-error');
    if (!box) {
      box = document.createElement('div');
      box.className = 'panel-load-error';
      panel.prepend(box);
    }
    box.innerHTML = '';
    const text = document.createElement('span');
    text.textContent = t('errors.panelLoad');
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'panel-load-error-retry';
    retryBtn.textContent = t('errors.panelLoadRetry');
    retryBtn.addEventListener('click', retry);
    box.append(text, retryBtn);
  }

  /**
   * @param {string} panelId DOM id prefix of the panel container
   * @param {() => void} [onReady]
   * @param {string} [moduleKey] lazy module key when it differs from the panel id
   */
  function runPanelReady(panelId, onReady = () => {}, moduleKey = panelId) {
    const attempt = () => {
      clearPanelLoadError(panelId);
      // Two-argument then: only the chunk load is treated as a panel failure,
      // errors thrown by onReady keep their own handling.
      void ensurePanelReady(moduleKey).then(
        () => onReady(),
        (err) => showPanelLoadError(panelId, err, attempt)
      );
    };
    attempt();
  }

  /**
   * @param {string} panelId
   * @returns {string}
   */
  function resolveLegacyPanel(panelId) {
    const remapped = remapLegacySpaPanel(panelId);
    if (!remapped) return panelId;
    if (remapped.settingsTab) {
      try {
        writeStorageValueWithAlias(localStorage, SETTINGS_TAB_STORAGE_KEY, remapped.settingsTab);
      } catch (_) {}
    }
    return remapped.panel;
  }

  function resolveInitialBoot(modeConfig) {
    let sessionStorageRef = null;
    let localStorageRef = null;
    try {
      sessionStorageRef = typeof sessionStorage !== 'undefined' ? sessionStorage : null;
      localStorageRef = typeof localStorage !== 'undefined' ? localStorage : null;
    } catch (_) {}
    const boot = resolveBootRouteIntent({
      location: {
        pathname: typeof window !== 'undefined' ? window.location.pathname || '/' : '/',
        search: typeof window !== 'undefined' ? window.location.search || '' : '',
      },
      sessionStorage: sessionStorageRef,
      localStorage: localStorageRef,
      defaultPanel: modeConfig?.defaultPanel || 'chat',
    });
    if (boot.source === 'legacy' && localStorageRef) {
      try {
        resolveLegacyPanel(readStorageValueWithAlias(localStorageRef, LAST_PANEL_STORAGE_KEY, ''));
      } catch (_) {}
    }
    const panel = boot.intent?.panel || modeConfig?.defaultPanel || 'chat';
    if (!isPanelAllowed(panel, modeConfig)) {
      return {
        ...boot,
        intent: { panel: modeConfig?.defaultPanel || 'chat' },
        canonical: '/chat',
        source: 'default',
      };
    }
    return boot;
  }

  function resolveInitialPanel(modeConfig) {
    const boot = resolveInitialBoot(modeConfig);
    return boot.intent?.panel || modeConfig?.defaultPanel || 'chat';
  }

  /** Todo routes open the sidebar while retaining a usable main panel behind it. */
  function showPanel(panelId, modeConfig = appModes.main) {
    if (panelId === 'github') {
      if (!isPanelAllowed('git', modeConfig)) return;
      showPanelImpl('git', modeConfig);
      applyGitSubview('github');
      return;
    }
    if (panelId !== 'todo') return showPanelImpl(panelId, modeConfig);
    if (!isPanelAllowed(panelId, modeConfig)) return;
    const background = document.querySelector('.panel.active');
    if (!background || background.id === 'settings-panel') showPanelImpl(getLastMainPanel(), modeConfig);
    else if (background.id === 'plans-panel') showPanelImpl(getLastNonPlansMainPanel(), modeConfig);
    // Route restoration can open a task before the sidebar's lazy controller mounts.
    document.getElementById('todo-panel')?.classList.add('active');
    window.dispatchEvent(new CustomEvent('cr-todo-browse'));
  }

  function showPanelImpl(panelId, modeConfig = appModes.main) {
    if (!isPanelAllowed(panelId, modeConfig)) return;
    if (mainPanels.includes(panelId)) {
      setLastMainPanel(panelId);
    }
    setActivePanel(panelId);
    setSpecialCharsBarVisibility(false);

    const extraBarWrap = document.getElementById('chat-extra-bar-wrap');
    if (extraBarWrap) extraBarWrap.classList.remove('is-visible');

    const wasPlansActive = document.getElementById('plans-panel')?.classList?.contains?.('active') === true;

    if (panelId !== 'settings') {
      restoreEmbeddedSettingsPanel();
    }

    document
      .querySelectorAll('.send-keys-toggle-extra-btn.is-open')
      .forEach((btn) => btn.classList.remove('is-open'));
    document.querySelectorAll('.panel').forEach((panel) => panel.classList.remove('active'));

    const panel = document.getElementById(panelId + '-panel');
    if (panel) panel.classList.add('active');

    document.querySelectorAll('.tabs button').forEach((btn) => btn.classList.remove('active'));
    const tabBtn = document.querySelector(`.tab[data-panel="${panelId}"]`);
    if (tabBtn) tabBtn.classList.add('active');
    tabsMoreMenu?.syncActivePanel(panelId);
    const decisionsBtn = document.getElementById('header-decisions-btn');
    if (decisionsBtn) {
      const isDecisions = panelId === 'decisions';
      decisionsBtn.classList.toggle('active', isDecisions);
      decisionsBtn.setAttribute('aria-pressed', isDecisions ? 'true' : 'false');
    }
    const canDispatch = typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function';
    if (canDispatch && panelId !== 'plans' && wasPlansActive) {
      window.dispatchEvent(new CustomEvent('cr-todo-subview-sync', { detail: { subview: 'tasks' } }));
    }
    if (canDispatch && (panelId === 'files' || panelId === 'docs')) {
      window.dispatchEvent(new CustomEvent('cr-sidebar-content-sync', { detail: { mode: panelId } }));
    }
    if (canDispatch && panelId === 'plans') {
      window.dispatchEvent(new CustomEvent('cr-sidebar-content-sync', { detail: { mode: 'todo', subview: 'plans' } }));
    }

    if (panelId === 'chat') {
      loadChatsFromServer({ skipIfInFlight: true });
      requestAnimationFrame(() => {
        setTimeout(() => fitAllChats(), 100);
      });
      const chatBar = getActiveSendBar();
      if (chatBar?.isMultiline?.()) chatBar.attachTextareaToWrap?.();
    }

    if (panelId === 'terminal') {
      runPanelReady('terminal', () => {
        scheduleChatSendBarReserveSync();
        fitTerminalPanel();
        const termBar = getTerminalSendBar();
        if (termBar?.isMultiline?.()) termBar.attachTextareaToWrap?.();
      });
    }

    if (panelId === 'tasks') {
      runPanelReady('tasks', () => {
        fitTasksTerminal();
        preloadTasksDropdown();
        void ensureTaskRunsReconnected().then(() => refreshTasksList({ invalidateCache: true }));
      });
    }

    if (panelId === 'apps') {
      runPanelReady('apps', () => refreshAppsPanel());
    }

    if (panelId === 'devices') {
      runPanelReady('devices', () => refreshDevicesPanel());
    }

    if (panelId === 'desktop') {
      runPanelReady('desktop', () => {});
    }

    if (panelId === 'logs') {
      refreshLogsPanelDom();
    }

    if (panelId === 'instances') {
      runPanelReady('instances', () => refreshInstancesPanel());
    }

    if (panelId === 'fleet') {
      runPanelReady('fleet', () => {});
    }

    if (panelId === 'projects') {
      runPanelReady('projects', () => {});
    }

    if (panelId === 'browser') {
      runPanelReady('browser', () => refreshBrowserPanel());
    }

    if (panelId === 'files') {
      runPanelReady('files', () => {
        ensureFilesPanelInitialized();
        refreshFilesPanel();
      });
    }

    if (panelId === 'git') {
      runPanelReady('git', () => {
        refreshGitInfo();
        void refreshGithubVisibility();
      });
    }

    if (panelId === 'decisions') {
      void refreshDecisionsPanel();
    }

    if (panelId === 'scheduled') {
      void refreshScheduledPanel();
    }

    if (panelId === 'docs') {
      void refreshDocsPanel();
    }

    if (panelId === 'plans') {
      void refreshInitiativesPanel();
    }

    if (panelId === 'tests') {
      if (!isStatusParserPanelEnabled()) {
        showPanel('chat', modeConfig);
        return;
      }
      runPanelReady('tests', () => {}, 'statusTests');
    }

    if (panelId === 'settings') {
      onShowSettings();
    }

    scheduleChatSendBarReserveSync();

    try {
      writeStorageValueWithAlias(localStorage, LAST_PANEL_STORAGE_KEY, panelId);
    } catch (_) {}
  }

  function selectMainTab(targetPanelId, modeConfig) {
    if (!isPanelAllowed(targetPanelId, modeConfig)) return;
    if (mainPanels.includes(targetPanelId)) {
      setLastMainPanel(targetPanelId);
    }
    if (typeof onMainTabSelect === 'function') {
      onMainTabSelect(targetPanelId, modeConfig);
      return;
    }
    showPanel(targetPanelId, modeConfig);
  }

  function initTabs(modeConfig = appModes.main) {
    document.querySelectorAll('.tab').forEach((btn) => {
      const panelId = btn.dataset.panel || '';
      const allowed = isPanelAllowed(panelId, modeConfig);
      if (panelId === 'tests') {
        btn.hidden = !allowed || !isStatusParserPanelEnabled();
      } else {
        btn.hidden = !allowed;
      }
      if (!allowed) return;

      btn.addEventListener('click', () => {
        selectMainTab(btn.dataset.panel || '', modeConfig);
      });
    });
    tabsMoreMenu = createTabsMoreMenu({
      isPanelAllowed,
      modeConfig,
      onSelectPanel: (targetPanelId) => selectMainTab(targetPanelId, modeConfig),
    });
    tabsMoreMenu.init();
    initTabIndicator();
  }

  return {
    isPanelAllowed,
    resolveInitialPanel,
    resolveInitialBoot,
    showPanel,
    initTabs,
  };
}

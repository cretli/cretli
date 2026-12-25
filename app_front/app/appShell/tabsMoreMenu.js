import { t } from '../../i18n/index.js';

export const PINNED_TABS_STORAGE_KEY = 'cretli-pinned-tabs';

export const TABS_MORE_ITEMS = Object.freeze([
  Object.freeze({ panel: 'tasks', i18nKey: 'tabs.tasks', icon: 'mdi-play-circle-outline' }),
  Object.freeze({ panel: 'scheduled', i18nKey: 'tabs.scheduled', icon: 'mdi-alarm' }),
  Object.freeze({ panel: 'devices', i18nKey: 'tabs.devices', icon: 'mdi-devices' }),
  Object.freeze({ panel: 'desktop', i18nKey: 'tabs.desktop', icon: 'mdi-remote-desktop' }),
]);

/** @typedef {'tasks' | 'scheduled' | 'devices' | 'desktop'} PinnablePanel */

/** @type {ReadonlyArray<PinnablePanel>} */
const PINNABLE_PANEL_IDS = Object.freeze(['tasks', 'scheduled', 'devices', 'desktop']);

/**
 * Normalizes a list of pinned tab panel ids to the allowlisted order without duplicates.
 *
 * @param {unknown} raw
 * @returns {string[]}
 */
export function normalizePinnedTabs(raw) {
  if (!Array.isArray(raw)) return [];
  const selected = new Set(
    raw
      .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
      .filter((panel) => PINNABLE_PANEL_IDS.includes(/** @type {PinnablePanel} */ (panel))),
  );
  return PINNABLE_PANEL_IDS.filter((panel) => selected.has(panel));
}

/**
 * @param {Storage | null | undefined} [storage]
 * @returns {string[]}
 */
export function readPinnedTabs(storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  if (!storage || typeof storage.getItem !== 'function') return [];
  try {
    const raw = storage.getItem(PINNED_TABS_STORAGE_KEY);
    if (!raw) return [];
    return normalizePinnedTabs(JSON.parse(raw));
  } catch {
    return [];
  }
}

/**
 * @param {string[]} panels
 * @param {Storage | null | undefined} [storage]
 * @returns {string[]}
 */
export function writePinnedTabs(panels, storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  const normalized = normalizePinnedTabs(panels);
  if (storage && typeof storage.setItem === 'function') {
    try {
      storage.setItem(PINNED_TABS_STORAGE_KEY, JSON.stringify(normalized));
    } catch {
      // Storage may be unavailable in private mode; keep in-memory state working.
    }
  }
  return normalized;
}

/**
 * Controls the "More" overflow menu in `.tabs` and optional pinning of `tasks` / `scheduled` / `devices` / `desktop`.
 *
 * @param {{
 *   isPanelAllowed?: (panelId: string, modeConfig?: object) => boolean,
 *   onSelectPanel?: (panelId: string) => void,
 *   modeConfig?: object,
 *   storage?: Storage | null,
 *   documentRef?: Document | null,
 *   windowRef?: Window | null,
 *   createMenu?: () => any,
 * }} [options]
 */
export function createTabsMoreMenu(options = {}) {
  const isPanelAllowed = typeof options.isPanelAllowed === 'function'
    ? options.isPanelAllowed
    : () => true;
  const onSelectPanel = typeof options.onSelectPanel === 'function'
    ? options.onSelectPanel
    : () => {};
  const modeConfig = options.modeConfig;
  const storage = options.storage !== undefined
    ? options.storage
    : (typeof localStorage !== 'undefined' ? localStorage : null);
  const doc = options.documentRef !== undefined
    ? options.documentRef
    : (typeof document !== 'undefined' ? document : null);
  const win = options.windowRef !== undefined
    ? options.windowRef
    : (typeof window !== 'undefined' ? window : null);
  const createMenu = typeof options.createMenu === 'function'
    ? options.createMenu
    : () => doc?.createElement?.('cr-dropdown-menu') || null;

  let pinnedPanels = readPinnedTabs(storage);
  let activePanel = '';
  let initialized = false;
  /** @type {any} */
  let menu = null;

  function allowedItems() {
    return TABS_MORE_ITEMS.filter((item) => isPanelAllowed(item.panel, modeConfig));
  }

  function isPinned(panelId) {
    return pinnedPanels.includes(panelId);
  }

  function getTabsBar() {
    return doc?.querySelector?.('.tabs') || null;
  }

  function getMoreButton() {
    return doc?.getElementById?.('tabs-more-btn') || null;
  }

  function buildMenuItems() {
    const items = allowedItems();
    if (!items.length) return [];
    return [
      { kind: 'heading', label: t('tabs.moreHeading') },
      ...items.map((item) => {
        const label = t(item.i18nKey);
        const pinned = isPinned(item.panel);
        return {
          kind: 'option',
          value: item.panel,
          icon: item.icon,
          label,
          description: t(pinned ? 'tabs.pinnedOnBar' : 'tabs.pinToBarHint'),
          selected: activePanel === item.panel,
          trailingCheckbox: {
            checked: pinned,
            ariaLabel: t(pinned ? 'tabs.unpinTabAria' : 'tabs.pinTabAria', { tab: label }),
            title: t(pinned ? 'tabs.unpinTab' : 'tabs.pinTab'),
          },
        };
      }),
    ];
  }

  function syncMenuItems() {
    if (!menu) return;
    menu.ariaLabel = t('tabs.moreMenuAria');
    menu.items = buildMenuItems();
  }

  function syncActiveButtonState() {
    const moreBtn = getMoreButton();
    const items = allowedItems();
    const activeOverflowItem = items.find((item) => item.panel === activePanel && !isPinned(item.panel)) || null;
    if (moreBtn) {
      const isActive = Boolean(activeOverflowItem);
      moreBtn.classList?.toggle('active', isActive);
      if (isActive && activeOverflowItem) {
        const activeLabel = t(activeOverflowItem.i18nKey);
        const activeSummary = t('tabs.moreActiveTitle', { tab: activeLabel });
        moreBtn.setAttribute?.('data-active-panel', activeOverflowItem.panel);
        moreBtn.setAttribute?.('title', activeSummary);
        moreBtn.setAttribute?.('aria-label', activeSummary);
      } else {
        moreBtn.removeAttribute?.('data-active-panel');
        moreBtn.setAttribute?.('title', t('tabs.moreTitle'));
        moreBtn.setAttribute?.('aria-label', t('tabs.moreAria'));
      }
    }
    const tabsBar = getTabsBar();
    if (tabsBar?.querySelectorAll) {
      tabsBar.querySelectorAll('.tab[data-pinned-tab="true"]').forEach((node) => {
        const btn = /** @type {HTMLElement} */ (node);
      const panelId = btn.dataset?.panel || btn.getAttribute?.('data-panel') || '';
        btn.classList?.toggle('active', panelId === activePanel);
      });
    }
    syncMenuItems();
  }

  function renderPinnedTabs() {
    const tabsBar = getTabsBar();
    const moreBtn = getMoreButton();
    if (!tabsBar || !moreBtn) return;

    const allowed = allowedItems();
    moreBtn.hidden = allowed.length === 0;
    const allowedSet = new Set(allowed.map((item) => item.panel));
    const wanted = pinnedPanels.filter((panelId) => allowedSet.has(/** @type {PinnablePanel} */ (panelId)));

    tabsBar.querySelectorAll?.('.tab[data-pinned-tab="true"]')?.forEach((node) => {
      /** @type {HTMLElement} */ (node).remove();
    });

    for (const panelId of wanted) {
      const spec = TABS_MORE_ITEMS.find((item) => item.panel === panelId);
      if (!spec) continue;
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'tab tab--pinned';
      btn.setAttribute('data-panel', spec.panel);
      btn.setAttribute('data-pinned-tab', 'true');
      btn.setAttribute('data-i18n', spec.i18nKey);
      btn.textContent = t(spec.i18nKey);
      btn.addEventListener('click', () => {
        if (!isPanelAllowed(spec.panel, modeConfig)) return;
        onSelectPanel(spec.panel);
      });
      tabsBar.insertBefore(btn, moreBtn);
    }

    syncActiveButtonState();
  }

  function setPinned(panelId, pinned) {
    if (!PINNABLE_PANEL_IDS.includes(panelId)) return pinnedPanels;
    const next = new Set(pinnedPanels);
    if (pinned) next.add(panelId);
    else next.delete(panelId);
    pinnedPanels = writePinnedTabs([...next], storage);
    renderPinnedTabs();
    return pinnedPanels;
  }

  function ensureMenu() {
    if (menu || !doc?.body) return menu;
    menu = createMenu();
    if (!menu) return null;
    menu.id = 'tabs-more-menu';
    menu.className = 'tabs-more-menu';
    menu.roleType = 'listbox';
    menu.placement = 'bottom-end';
    menu.minWidthPx = 230;
    menu.maxHeightPx = 320;
    menu.closeOnSelect = true;
    menu.showCheck = true;
    menu.ariaLabel = t('tabs.moreMenuAria');
    doc.body.appendChild(menu);

    menu.addEventListener('cr-menu-select', (event) => {
      const panelId = String(/** @type {CustomEvent<{ value?: string }>} */ (event).detail?.value || '');
      if (!panelId || !isPanelAllowed(panelId, modeConfig)) return;
      onSelectPanel(panelId);
    });
    menu.addEventListener('cr-menu-toggle', (event) => {
      const detail = /** @type {CustomEvent<{ value?: string, checked?: boolean }>} */ (event).detail;
      const panelId = String(detail?.value || '');
      if (!panelId) return;
      setPinned(panelId, detail?.checked === true);
    });
    menu.addEventListener('cr-menu-open', () => {
      getMoreButton()?.setAttribute?.('aria-expanded', 'true');
    });
    menu.addEventListener('cr-menu-close', () => {
      getMoreButton()?.setAttribute?.('aria-expanded', 'false');
    });
    return menu;
  }

  function syncActivePanel(panelId) {
    activePanel = typeof panelId === 'string' ? panelId : '';
    syncActiveButtonState();
  }

  function init() {
    if (initialized) {
      renderPinnedTabs();
      return;
    }
    initialized = true;
    const moreBtn = getMoreButton();
    renderPinnedTabs();
    if (!moreBtn) return;

    moreBtn.addEventListener('click', (event) => {
      event.preventDefault?.();
      event.stopPropagation?.();
      const dropdown = ensureMenu();
      if (!dropdown) return;
      if (dropdown.isOpen?.()) {
        dropdown.close?.();
        return;
      }
      syncMenuItems();
      void dropdown.show?.(moreBtn);
    });

    win?.addEventListener?.('cr-lang-changed', () => {
      const tabsBar = getTabsBar();
      tabsBar?.querySelectorAll?.('.tab[data-pinned-tab="true"]')?.forEach((btn) => {
        const key = btn.getAttribute?.('data-i18n');
        if (key) btn.textContent = t(key);
      });
      syncActiveButtonState();
    });

    win?.addEventListener?.('storage', (event) => {
      if (event?.key !== PINNED_TABS_STORAGE_KEY) return;
      pinnedPanels = readPinnedTabs(storage);
      renderPinnedTabs();
    });
  }

  return {
    init,
    getPinnedTabs: () => [...pinnedPanels],
    setPinned,
    syncActivePanel,
    buildMenuItems,
    renderPinnedTabs,
  };
}

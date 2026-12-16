import { readGroupByWorkspaceFlag, readViewMode, writeGroupByWorkspaceFlag } from './state/sidebarPersistence.js';
import { readSidebarOnlyActiveWorkspaceFlag } from './sidebarOnlyActiveFilter.js';
/**
 * Filter menu of the sidebar search row: per-browser checkboxes and sort radios
 * rendered with the shared `cr-dropdown-menu` primitive.
 */

import { CrDropdownMenu } from '../../components/ui/cr-dropdown-menu.js';
import { t } from '../../i18n/index.js';
import {
  readSidebarHideArchiveFlag,
  readSidebarOnlyLiveChatsFlag,
  readSidebarRecentUseWindowMinutes,
  writeSidebarHideArchiveFlag,
  writeSidebarRecentUseWindowMinutes,
  SIDEBAR_RECENT_USE_WINDOW_CHOICES,
  writeSidebarOnlyLiveChatsFlag,
  SIDEBAR_ONLY_LIVE_CHATS_KEY,
  SIDEBAR_HIDE_ARCHIVE_KEY,
} from './sidebarOnlyActiveFilter.js';
import {
  SIDEBAR_FAVORITES_FIRST_KEY,
  SIDEBAR_ONLY_FAVORITES_KEY,
  SIDEBAR_SORT_MODES,
  readSidebarFavoritesFirstFlag,
  readSidebarOnlyFavoritesFlag,
  readSidebarSortMode,
  writeSidebarFavoritesFirstFlag,
  writeSidebarOnlyFavoritesFlag,
  writeSidebarSortMode,
} from './sidebarListSort.js';

import {
  SIDEBAR_HIDE_WATCHER_CHATS_KEY,
  SIDEBAR_ONLY_MANUAL_CHATS_KEY,
  readSidebarHideWatcherChatsFlag,
  readSidebarOnlyManualChatsFlag,
  writeSidebarHideWatcherChatsFlag,
  writeSidebarOnlyManualChatsFlag,
} from './sidebarWatcherChat.js';
import {
  SIDEBAR_HIDE_DELEGATION_SUBCHATS_KEY,
  SIDEBAR_HIDE_SUBAGENTS_KEY,
  readSidebarHideDelegationSubchatsFlag,
  readSidebarHideSubagentsFlag,
  writeSidebarHideDelegationSubchatsFlag,
  writeSidebarHideSubagentsFlag,
} from './sidebarHideSubagents.js';

const FILTERS = [
  {
    id: 'live',
    storageKey: SIDEBAR_ONLY_LIVE_CHATS_KEY,
    labelKey: 'sidebar.filterLiveChats',
    hintKey: 'sidebar.filterLiveChatsHint',
    read: readSidebarOnlyLiveChatsFlag,
    write: writeSidebarOnlyLiveChatsFlag,
  },
  {
    id: 'favorites',
    storageKey: SIDEBAR_ONLY_FAVORITES_KEY,
    labelKey: 'sidebar.filterFavorites',
    read: readSidebarOnlyFavoritesFlag,
    write: writeSidebarOnlyFavoritesFlag,
  },
  {
    id: 'onlyManual',
    storageKey: SIDEBAR_ONLY_MANUAL_CHATS_KEY,
    labelKey: 'sidebar.filterOnlyManual',
    hintKey: 'sidebar.filterOnlyManualHint',
    read: readSidebarOnlyManualChatsFlag,
    write: writeSidebarOnlyManualChatsFlag,
  },
  {
    id: 'hideWatcher',
    storageKey: SIDEBAR_HIDE_WATCHER_CHATS_KEY,
    labelKey: 'sidebar.filterHideWatcher',
    hintKey: 'sidebar.filterHideWatcherHint',
    read: readSidebarHideWatcherChatsFlag,
    write: writeSidebarHideWatcherChatsFlag,
  },
  {
    id: 'hideSubagents',
    storageKey: SIDEBAR_HIDE_SUBAGENTS_KEY,
    labelKey: 'sidebar.filterHideSubagents',
    hintKey: 'sidebar.filterHideSubagentsHint',
    read: readSidebarHideSubagentsFlag,
    write: writeSidebarHideSubagentsFlag,
  },
  {
    id: 'hideDelegationSubchats',
    storageKey: SIDEBAR_HIDE_DELEGATION_SUBCHATS_KEY,
    labelKey: 'sidebar.filterHideDelegationSubchats',
    hintKey: 'sidebar.filterHideDelegationSubchatsHint',
    read: readSidebarHideDelegationSubchatsFlag,
    write: writeSidebarHideDelegationSubchatsFlag,
  },
  {
    id: 'hideArchive',
    storageKey: SIDEBAR_HIDE_ARCHIVE_KEY,
    labelKey: 'sidebar.filterHideArchive',
    hintKey: 'sidebar.filterHideArchiveHint',
    read: readSidebarHideArchiveFlag,
    write: writeSidebarHideArchiveFlag,
  },
];

/** Menu value of the "group by workspace" layout checkbox. */
const GROUP_BY_WORKSPACE_VALUE = 'groupByWorkspace';

const FAVORITES_FIRST = {
  id: 'favoritesFirst',
  storageKey: SIDEBAR_FAVORITES_FIRST_KEY,
  labelKey: 'sidebar.sortFavoritesFirst',
  read: readSidebarFavoritesFirstFlag,
  write: writeSidebarFavoritesFirstFlag,
};

/** Radio values of the recent-use window group; prefixed so they never collide with sort modes. */
const WINDOW_VALUE_PREFIX = 'window:';

const SORT_LABEL_KEYS = {
  opened: 'sidebar.sortOpened',
  created: 'sidebar.sortCreated',
  updated: 'sidebar.sortUpdated',
  title: 'sidebar.sortTitle',
};

/**
 * @param {{ onFilterChanged?: () => void }} [deps]
 * @returns {void}
 */
export function initSidebarFilterMenu(deps = {}) {
  const trigger = document.getElementById('sidebar-filter-btn');
  if (!trigger) return;

  const menu = new CrDropdownMenu();
  menu.className = 'sidebar-filter-panel';
  menu.placement = 'bottom-end';
  menu.minWidthPx = 220;
  menu.maxHeightPx = 420;
  menu.closeOnSelect = false;
  document.body.appendChild(menu);

  /** @returns {import('../../components/ui/cr-dropdown-menu.js').CrDropdownMenuItem} */
  function toCheckboxItem(filter) {
    return {
      kind: 'checkbox',
      value: filter.id,
      label: t(filter.labelKey),
      title: filter.hintKey ? t(filter.hintKey) : undefined,
      checked: filter.read(),
    };
  }

  function syncTriggerActive() {
    const anyFilterActive = FILTERS.some((filter) => filter.read());
    trigger.classList.toggle('is-active', anyFilterActive);
  }

  /**
   * Recent-use window choices, shown only while the live-chats filter is on
   * (they have no effect otherwise).
   * @returns {import('../../components/ui/cr-dropdown-menu.js').CrDropdownMenuItem[]}
   */
  function renderWindowRows() {
    if (!readSidebarOnlyLiveChatsFlag()) return [];
    const current = readSidebarRecentUseWindowMinutes();
    return [
      { kind: 'heading', label: t('sidebar.recentUseWindowHeading') },
      ...SIDEBAR_RECENT_USE_WINDOW_CHOICES.map((minutes) => ({
        kind: /** @type {const} */ ('radio'),
        value: WINDOW_VALUE_PREFIX + minutes,
        label: minutes < 60
          ? t('sidebar.recentUseWindowMinutes', { count: minutes })
          : t('sidebar.recentUseWindowHours', { count: minutes / 60 }),
        checked: minutes === current,
      })),
    ];
  }

  function renderRows() {
    const current = readSidebarSortMode(readViewMode());
    menu.value = current;
    menu.items = [
      ...renderLayoutRows(),
      ...FILTERS.map(toCheckboxItem),
      ...renderWindowRows(),
      { kind: 'heading', label: t('sidebar.sortHeading') },
      ...SIDEBAR_SORT_MODES.map((mode) => ({
        kind: /** @type {const} */ ('radio'),
        value: mode,
        label: t(SORT_LABEL_KEYS[mode]),
        checked: mode === current,
      })),
      toCheckboxItem(FAVORITES_FIRST),
    ];
    syncTriggerActive();
  }

  /**
   * Layout of the chats tab. Hidden on the Agents tab; a list scoped to one
   * workspace has a single group, so grouping is moot there.
   * @returns {import('../../components/ui/cr-dropdown-menu.js').CrDropdownMenuItem[]}
   */
  function renderLayoutRows() {
    if (readViewMode() === 'agents') return [];
    const scoped = readSidebarOnlyActiveWorkspaceFlag();
    return [
      {
        kind: 'checkbox',
        value: GROUP_BY_WORKSPACE_VALUE,
        label: t('sidebar.groupByWorkspace'),
        title: t(scoped ? 'sidebar.groupByWorkspaceScopedHint' : 'sidebar.groupByWorkspaceHint'),
        checked: readGroupByWorkspaceFlag(),
        disabled: scoped,
      },
      { kind: 'divider' },
    ];
  }

  menu.addEventListener('cr-menu-toggle', (event) => {
    const { value, checked } = /** @type {CustomEvent<{ value: string, checked: boolean }>} */ (event).detail;
    if (value === GROUP_BY_WORKSPACE_VALUE) {
      writeGroupByWorkspaceFlag(checked === true);
      renderRows();
      deps.onFilterChanged?.();
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('cretli:sidebar-scope-changed', { detail: { source: 'chats' } }));
      }
      return;
    }
    const filter = [...FILTERS, FAVORITES_FIRST].find((entry) => entry.id === value);
    if (!filter) return;
    filter.write(checked === true);
    renderRows();
    deps.onFilterChanged?.();
  });

  menu.addEventListener('cr-menu-select', (event) => {
    const { value } = /** @type {CustomEvent<{ value: string }>} */ (event).detail;
    if (String(value || '').startsWith(WINDOW_VALUE_PREFIX)) {
      writeSidebarRecentUseWindowMinutes(Number(String(value).slice(WINDOW_VALUE_PREFIX.length)));
    } else {
      writeSidebarSortMode(value || '', readViewMode());
    }
    renderRows();
    deps.onFilterChanged?.();
  });

  if (typeof window !== 'undefined') {
    window.addEventListener('storage', (event) => {
      if (FILTERS.some((filter) => filter.storageKey === event?.key)) syncTriggerActive();
    });
  }
  syncTriggerActive();

  trigger.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (menu.isOpen()) {
      menu.close();
      return;
    }
    renderRows();
    void menu.show(trigger);
  });
}

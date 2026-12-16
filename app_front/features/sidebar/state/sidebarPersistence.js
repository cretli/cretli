import { readStorageValueWithAlias, writeStorageValueWithAlias } from '../../../lib/storageKeyAlias.js';
import { publishSidebarPref } from '../sidebarPrefsSync.js';

export const SIDEBAR_OPEN_KEY = 'cretli-sidebar-open';
export const SIDEBAR_COLLAPSE_KEY = 'cretli-sidebar-collapsed';
export const SIDEBAR_ARCHIVE_OPEN_KEY = 'cretli-sidebar-archive-open';
export const SIDEBAR_SUBCHAT_EXPANDED_KEY = 'cretli-sidebar-subchat-expanded';
export const SIDEBAR_PIN_KEY = 'cretli-sidebar-pinned';
export const SIDEBAR_WIDTH_KEY = 'cretli-sidebar-width';
export const SIDEBAR_PIN_ACTIVE_WORKSPACE_KEY = 'cretli-sidebar-pin-active-workspace';
export const SIDEBAR_WATCHER_SHOW_ALL_KEY = 'cretli-sidebar-watcher-show-all';
export const SIDEBAR_VIEW_MODE_KEY = 'cretli-sidebar-view-mode';
export const SIDEBAR_HIDDEN_WORKSPACES_KEY = 'cretli-sidebar-hidden-workspaces';
/** "Group by workspace" of the chats view; kept while the Agents tab is open. */
export const SIDEBAR_GROUP_BY_WORKSPACE_KEY = 'cretli-sidebar-group-by-workspace';
/** Pre-modes flag of the recent-chats flat view; read once to migrate. */
const LEGACY_RECENT_FLAT_KEY = 'cretli-sidebar-recent-flat';
const LEGACY_RECENT_COLLAPSED_KEY = 'cretli-sidebar-recent-collapsed';

export const SIDEBAR_VIEW_MODES = ['workspaces', 'all', 'agents'];

function readFlag(key) {
  if (typeof localStorage === 'undefined') return false;
  try {
    return readStorageValueWithAlias(localStorage, key, '') === '1';
  } catch (_) {
    return false;
  }
}

function writeFlag(key, value) {
  if (typeof localStorage === 'undefined') return;
  try {
    writeStorageValueWithAlias(localStorage, key, value ? '1' : '0');
  } catch (_) {}
}

export const readOpenFlag = () => readFlag(SIDEBAR_OPEN_KEY);
export const writeOpenFlag = (value) => writeFlag(SIDEBAR_OPEN_KEY, value);
export const readPinFlag = () => readFlag(SIDEBAR_PIN_KEY);
export const writePinFlag = (value) => writeFlag(SIDEBAR_PIN_KEY, value);
export const readPinActiveWorkspaceFlag = () => readFlag(SIDEBAR_PIN_ACTIVE_WORKSPACE_KEY);
export const writePinActiveWorkspaceFlag = (value) => {
  writeFlag(SIDEBAR_PIN_ACTIVE_WORKSPACE_KEY, value);
  publishSidebarPref('pinActiveWorkspace');
};
export const readWatcherShowAllFlag = () => readFlag(SIDEBAR_WATCHER_SHOW_ALL_KEY);
export const writeWatcherShowAllFlag = (value) => {
  writeFlag(SIDEBAR_WATCHER_SHOW_ALL_KEY, value);
  publishSidebarPref('watcherShowAll');
};
/**
 * Sidebar view mode: `workspaces` (grouped, default), `all` (one flat recent list) or
 * `agents` (workspace watchers). A missing key migrates from the old flat flag once.
 *
 * @returns {'workspaces' | 'all' | 'agents'}
 */
let cachedViewMode = null;

/** Drop the cached mode (another tab changed it). */
export function invalidateViewModeCache() {
  cachedViewMode = null;
}

export function readViewMode() {
  if (cachedViewMode) return cachedViewMode;
  if (typeof localStorage === 'undefined') return 'workspaces';
  try {
    const stored = readStorageValueWithAlias(localStorage, SIDEBAR_VIEW_MODE_KEY, '');
    if (SIDEBAR_VIEW_MODES.includes(stored)) return (cachedViewMode = /** @type {any} */ (stored));
    const migrated = readFlag(LEGACY_RECENT_FLAT_KEY) ? 'all' : 'workspaces';
    writeStorageValueWithAlias(localStorage, SIDEBAR_VIEW_MODE_KEY, migrated);
    localStorage.removeItem(LEGACY_RECENT_FLAT_KEY);
    localStorage.removeItem(LEGACY_RECENT_COLLAPSED_KEY);
    return (cachedViewMode = /** @type {any} */ (migrated));
  } catch (_) {
    return 'workspaces';
  }
}

/**
 * Store the view mode. `chats` is the tab of the UI: it resolves to the grouped
 * (`workspaces`) or flat (`all`) list by the "group by workspace" preference, so
 * every reader keeps seeing one of the three concrete modes.
 *
 * @param {string} mode `workspaces` | `all` | `agents` | `chats`
 */
export function writeViewMode(mode) {
  const concrete = mode === 'chats' ? (readGroupByWorkspaceFlag() ? 'workspaces' : 'all') : mode;
  if (typeof localStorage === 'undefined' || !SIDEBAR_VIEW_MODES.includes(concrete)) return;
  try {
    writeStorageValueWithAlias(localStorage, SIDEBAR_VIEW_MODE_KEY, concrete);
    cachedViewMode = /** @type {any} */ (concrete);
    if (concrete === 'agents') return;
    // The view mode itself stays per device (the Agents tab); only the group
    // flag it implies is synced, and only when it actually flips.
    const grouped = concrete === 'workspaces';
    const before = readStorageValueWithAlias(localStorage, SIDEBAR_GROUP_BY_WORKSPACE_KEY, '');
    writeFlag(SIDEBAR_GROUP_BY_WORKSPACE_KEY, grouped);
    if (before !== (grouped ? '1' : '0')) publishSidebarPref('groupByWorkspace');
  } catch (_) {}
}

/**
 * Whether the chats tab groups chats by workspace. Without a stored preference it
 * follows the last chats mode (the former "All" tab meant ungrouped).
 *
 * @returns {boolean}
 */
export function readGroupByWorkspaceFlag() {
  if (typeof localStorage === 'undefined') return true;
  try {
    const stored = readStorageValueWithAlias(localStorage, SIDEBAR_GROUP_BY_WORKSPACE_KEY, '');
    if (stored === '1' || stored === '0') return stored === '1';
  } catch (_) {
    return true;
  }
  return readViewMode() !== 'all';
}

/** @param {boolean} value */
export function writeGroupByWorkspaceFlag(value) {
  writeFlag(SIDEBAR_GROUP_BY_WORKSPACE_KEY, value);
  if (readViewMode() !== 'agents') writeViewMode(value ? 'workspaces' : 'all');
  publishSidebarPref('groupByWorkspace');
}

/** Tab of the view switch: `agents`, or `chats` for both chat layouts. */
export function readViewTab() {
  return readViewMode() === 'agents' ? 'agents' : 'chats';
}

function readSet(key, normalize = (value) => String(value || '').trim()) {
  if (typeof localStorage === 'undefined') return new Set();
  try {
    const raw = readStorageValueWithAlias(localStorage, key, '');
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.map(normalize).filter(Boolean));
  } catch (_) {
    return new Set();
  }
}

function writeSet(key, values, normalize = (value) => String(value || '').trim()) {
  if (typeof localStorage === 'undefined') return;
  try {
    writeStorageValueWithAlias(localStorage, key, JSON.stringify([...values].map(normalize).filter(Boolean)));
  } catch (_) {}
}

export const normalizePath = (value) =>
  typeof value === 'string' ? value.replace(/\\/g, '/').replace(/\/$/, '').trim() : '';

export const readCollapsedSet = () => readSet(SIDEBAR_COLLAPSE_KEY, normalizePath);
export const writeCollapsedSet = (values) => writeSet(SIDEBAR_COLLAPSE_KEY, values, normalizePath);
export const readArchiveOpenSet = () => readSet(SIDEBAR_ARCHIVE_OPEN_KEY);
export const writeArchiveOpenSet = (values) => writeSet(SIDEBAR_ARCHIVE_OPEN_KEY, values);
export const readSubchatExpandedSet = () => readSet(SIDEBAR_SUBCHAT_EXPANDED_KEY);
export const writeSubchatExpandedSet = (values) => writeSet(SIDEBAR_SUBCHAT_EXPANDED_KEY, values);
export const readHiddenWorkspacesSet = () => readSet(SIDEBAR_HIDDEN_WORKSPACES_KEY, normalizePath);
export const writeHiddenWorkspacesSet = (values) => {
  writeSet(SIDEBAR_HIDDEN_WORKSPACES_KEY, values, normalizePath);
  publishSidebarPref('hiddenWorkspaces');
};

export function readSidebarWidth() {
  if (typeof localStorage === 'undefined') return 0;
  try {
    const value = parseFloat(readStorageValueWithAlias(localStorage, SIDEBAR_WIDTH_KEY, ''));
    return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
  } catch (_) {
    return 0;
  }
}

export function writeSidebarWidth(value, clamp) {
  if (typeof localStorage === 'undefined') return;
  try {
    writeStorageValueWithAlias(localStorage, SIDEBAR_WIDTH_KEY, String(clamp(value)));
  } catch (_) {}
}

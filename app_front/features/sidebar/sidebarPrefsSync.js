/**
 * Server-synced sort / filter preferences of the sidebar and its panels.
 *
 * Each entry maps a server `prefs` key to the localStorage key its getter reads,
 * plus a codec between the stored string and the typed server value. Setters
 * keep writing localStorage first (it is the first-render cache) and then call
 * `publishSidebarPref`, which queues the value on the shared sidebar layout
 * PATCH queue. Remote values (GET at startup, `sidebarLayout` WS frames) are
 * written back into localStorage and announced as storage-like events so the
 * existing cross-tab listeners repaint.
 *
 * Screen-dependent settings (sidebar width, open / collapsed / pinned state,
 * Files preview height and font scale) are deliberately not registered here:
 * they stay per device.
 *
 * This module must not import the setter modules (they import it).
 */

import {
  readStorageValueWithAlias,
  writeStorageValueWithAlias,
} from '../../lib/storageKeyAlias.js';
import { publishSidebarLayout, setSidebarPrefsBridge } from './sidebarLayoutSync.js';

export const SIDEBAR_PREFS_MIGRATED_KEY = 'cretli-sidebar-prefs-migrated';
/** Window event fired after remote prefs were written to localStorage. */
export const SIDEBAR_PREFS_APPLIED_EVENT = 'cretli-sidebar-prefs-applied';

const VIEW_MODE_STORAGE_KEY = 'cretli-sidebar-view-mode';
const LIST_LIMIT = 500;
const MAX_ITEM_LENGTH = 1024;

/**
 * @typedef {{
 *   key: string,
 *   storageKey: string,
 *   type: 'bool' | 'enum' | 'int' | 'list',
 *   values?: readonly string[],
 *   min?: number,
 *   max?: number,
 * }} SidebarPrefEntry
 */

/** @type {readonly SidebarPrefEntry[]} */
export const SIDEBAR_PREFS_REGISTRY = Object.freeze(/** @type {SidebarPrefEntry[]} */ ([
  { key: 'sortMode', storageKey: 'cretli-sidebar-sort-mode', type: 'enum', values: Object.freeze(['opened', 'created', 'updated', 'title']) },
  { key: 'favoritesFirst', storageKey: 'cretli-sidebar-favorites-first', type: 'bool' },
  { key: 'groupByWorkspace', storageKey: 'cretli-sidebar-group-by-workspace', type: 'bool' },
  // Legacy flags of the pre-modes flat view; read once by readViewMode() to migrate.
  { key: 'recentFlat', storageKey: 'cretli-sidebar-recent-flat', type: 'bool' },
  { key: 'recentCollapsed', storageKey: 'cretli-sidebar-recent-collapsed', type: 'bool' },
  { key: 'recentUseWindowMin', storageKey: 'cretli-sidebar-recent-use-window-min', type: 'int', min: 1, max: 10080 },
  { key: 'onlyFavorites', storageKey: 'cretli-sidebar-only-favorites', type: 'bool' },
  { key: 'onlyLiveChats', storageKey: 'cretli-sidebar-only-live-chats', type: 'bool' },
  { key: 'onlyManualChats', storageKey: 'cretli-sidebar-only-manual-chats', type: 'bool' },
  { key: 'onlyWorktree', storageKey: 'cretli-sidebar-only-worktree', type: 'bool' },
  { key: 'onlyActiveWorkspace', storageKey: 'cretli-sidebar-only-active-workspace', type: 'bool' },
  { key: 'pinActiveWorkspace', storageKey: 'cretli-sidebar-pin-active-workspace', type: 'bool' },
  { key: 'hideSubagents', storageKey: 'cretli-sidebar-hide-subagents', type: 'bool' },
  { key: 'hideDelegationSubchats', storageKey: 'cretli-sidebar-hide-delegation-subchats', type: 'bool' },
  { key: 'hideWatcherChats', storageKey: 'cretli-sidebar-hide-watcher-chats', type: 'bool' },
  { key: 'watcherShowAll', storageKey: 'cretli-sidebar-watcher-show-all', type: 'bool' },
  { key: 'hideArchive', storageKey: 'cretli-sidebar-hide-archive', type: 'bool' },
  { key: 'hiddenWorkspaces', storageKey: 'cretli-sidebar-hidden-workspaces', type: 'list' },
  { key: 'sidebarContent', storageKey: 'cretli-sidebar-content', type: 'enum', values: Object.freeze(['chats', 'todo', 'files', 'docs']) },
  { key: 'decisionsSortMode', storageKey: 'cretli-decisions-sort-mode', type: 'enum', values: Object.freeze(['priority', 'newest', 'oldest']) },
  { key: 'decisionsViewMode', storageKey: 'cretli-decisions-view-mode', type: 'enum', values: Object.freeze(['list', 'deck']) },
  { key: 'filesShowHidden', storageKey: 'cretli-files-show-hidden', type: 'bool' },
  { key: 'pickerSplitAccounts', storageKey: 'cretli-picker-split-accounts', type: 'bool' },
  { key: 'pickerBalanceAccounts', storageKey: 'cretli-picker-balance-accounts', type: 'bool' },
  { key: 'todoWsCollapsed', storageKey: 'cretli-todo-ws-collapsed', type: 'list' },
  { key: 'docsWsCollapsed', storageKey: 'cretli-docs-ws-collapsed', type: 'list' },
]).map((entry) => Object.freeze(entry)));

/** @type {Map<string, SidebarPrefEntry>} */
const BY_KEY = new Map(SIDEBAR_PREFS_REGISTRY.map((entry) => [entry.key, entry]));

let armed = false;
/** @type {Storage | null} */
let storageImpl = null;
/** @type {(changes: { key: string, storageKey: string, oldValue: string | null, newValue: string }[]) => void} */
let notifyImpl = defaultNotify;

/**
 * @param {unknown} value
 * @returns {string}
 */
function normalizeListItem(value) {
  if (typeof value !== 'string') return '';
  const raw = value.trim();
  if (!raw || raw.length > MAX_ITEM_LENGTH) return '';
  return raw.replace(/\\/g, '/').replace(/\/$/, '');
}

/**
 * Validate a typed (server-side) value for one entry.
 *
 * @param {SidebarPrefEntry} entry
 * @param {unknown} value
 * @returns {boolean | string | number | string[] | undefined}
 */
export function normalizeSidebarPrefValue(entry, value) {
  if (entry.type === 'bool') return typeof value === 'boolean' ? value : undefined;
  if (entry.type === 'enum') {
    return typeof value === 'string' && entry.values?.includes(value) ? value : undefined;
  }
  if (entry.type === 'int') {
    if (typeof value !== 'number' || !Number.isInteger(value)) return undefined;
    return value >= Number(entry.min) && value <= Number(entry.max) ? value : undefined;
  }
  if (!Array.isArray(value)) return undefined;
  const seen = new Set();
  /** @type {string[]} */
  const next = [];
  for (const item of value) {
    if (next.length >= LIST_LIMIT) break;
    const normalized = normalizeListItem(item);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    next.push(normalized);
  }
  return next;
}

/**
 * Decode the stored localStorage string. `undefined` means "not set" or invalid.
 *
 * @param {SidebarPrefEntry} entry
 * @param {string | null | undefined} raw
 * @returns {boolean | string | number | string[] | undefined}
 */
export function decodeSidebarPrefFromStorage(entry, raw) {
  if (raw == null || raw === '') return undefined;
  if (entry.type === 'bool') return raw === '1' ? true : raw === '0' ? false : undefined;
  if (entry.type === 'enum') return normalizeSidebarPrefValue(entry, raw);
  if (entry.type === 'int') return normalizeSidebarPrefValue(entry, Number(raw));
  try {
    return normalizeSidebarPrefValue(entry, JSON.parse(raw));
  } catch (_) {
    return undefined;
  }
}

/**
 * Encode a valid typed value to the string the getters expect.
 *
 * @param {SidebarPrefEntry} entry
 * @param {boolean | string | number | string[]} value
 * @returns {string}
 */
export function encodeSidebarPrefForStorage(entry, value) {
  if (entry.type === 'bool') return value ? '1' : '0';
  if (entry.type === 'list') return JSON.stringify(value);
  return String(value);
}

/**
 * @returns {Storage | null}
 */
function getStorage() {
  if (storageImpl) return storageImpl;
  return typeof localStorage !== 'undefined' ? localStorage : null;
}

/**
 * @param {Storage} storage
 * @param {string} key
 * @returns {string | null}
 */
function readRaw(storage, key) {
  try {
    const value = readStorageValueWithAlias(storage, key, '');
    return value === '' ? storage.getItem(key) : value;
  } catch (_) {
    return null;
  }
}

/**
 * Every registered pref with a valid local value.
 *
 * @param {Storage | null} [storage]
 * @returns {Record<string, boolean | string | number | string[]>}
 */
export function readLocalSidebarPrefs(storage = getStorage()) {
  /** @type {Record<string, boolean | string | number | string[]>} */
  const prefs = {};
  if (!storage) return prefs;
  for (const entry of SIDEBAR_PREFS_REGISTRY) {
    const value = decodeSidebarPrefFromStorage(entry, readRaw(storage, entry.storageKey));
    if (value !== undefined) prefs[entry.key] = value;
  }
  return prefs;
}

/**
 * Queue the current local value of one pref for the server. Call it right after
 * a setter wrote localStorage. No-op until sync is armed (boot) and during a
 * remote apply, so a remote frame never echoes back.
 *
 * @param {string} key server pref key (e.g. `hideArchive`)
 * @returns {boolean} true when queued
 */
export function publishSidebarPref(key) {
  if (!armed) return false;
  const entry = BY_KEY.get(key);
  const storage = getStorage();
  if (!entry || !storage) return false;
  const value = decodeSidebarPrefFromStorage(entry, readRaw(storage, entry.storageKey));
  if (value === undefined) return false;
  return publishSidebarLayout({ prefs: { [key]: value } });
}

/**
 * Write remote prefs into localStorage and announce what changed.
 *
 * @param {Record<string, unknown>} prefs
 * @returns {string[]} keys whose stored value changed
 */
export function applySidebarPrefs(prefs) {
  const storage = getStorage();
  if (!storage || !prefs || typeof prefs !== 'object') return [];
  /** @type {{ key: string, storageKey: string, oldValue: string | null, newValue: string }[]} */
  const changes = [];
  for (const entry of SIDEBAR_PREFS_REGISTRY) {
    if (!Object.prototype.hasOwnProperty.call(prefs, entry.key)) continue;
    const value = normalizeSidebarPrefValue(entry, prefs[entry.key]);
    if (value === undefined) continue;
    const oldValue = readRaw(storage, entry.storageKey);
    const current = decodeSidebarPrefFromStorage(entry, oldValue);
    if (current !== undefined && JSON.stringify(current) === JSON.stringify(value)) continue;
    const newValue = encodeSidebarPrefForStorage(entry, value);
    try {
      writeStorageValueWithAlias(storage, entry.storageKey, newValue);
    } catch (_) {
      continue;
    }
    changes.push({ key: entry.key, storageKey: entry.storageKey, oldValue, newValue });
    if (entry.key === 'groupByWorkspace') syncViewModeWithGroupFlag(storage, value === true, changes);
  }
  if (changes.length) {
    try {
      notifyImpl(changes);
    } catch (_) {}
  }
  return changes.map((change) => change.key);
}

/**
 * The chats layout mirrors the group flag in the view mode key (see
 * writeGroupByWorkspaceFlag); keep the Agents tab untouched.
 *
 * @param {Storage} storage
 * @param {boolean} grouped
 * @param {{ key: string, storageKey: string, oldValue: string | null, newValue: string }[]} changes
 */
function syncViewModeWithGroupFlag(storage, grouped, changes) {
  const oldValue = readRaw(storage, VIEW_MODE_STORAGE_KEY);
  if (oldValue === 'agents') return;
  const newValue = grouped ? 'workspaces' : 'all';
  if (oldValue === newValue) return;
  try {
    writeStorageValueWithAlias(storage, VIEW_MODE_STORAGE_KEY, newValue);
    changes.push({ key: 'viewMode', storageKey: VIEW_MODE_STORAGE_KEY, oldValue, newValue });
  } catch (_) {}
}

/**
 * Open `cr-decision-stack` elements read their sort / view mode only in the
 * constructor, so push remote changes into them directly. The values come from
 * the already-validated change list; importing decisionLogic.js /
 * decisionDeckModel.js here would create an import cycle (they import this
 * module to publish their setters).
 *
 * @param {{ key: string, newValue: string }[]} changes
 * @param {{ querySelectorAll?: (selector: string) => Iterable<any> } | null | undefined} [root]
 * @returns {number} number of updated elements
 */
export function refreshOpenDecisionStacks(changes, root = typeof document !== 'undefined' ? document : null) {
  if (!root || typeof root.querySelectorAll !== 'function' || !Array.isArray(changes)) return 0;
  const sort = changes.find((change) => change.key === 'decisionsSortMode');
  const view = changes.find((change) => change.key === 'decisionsViewMode');
  if (!sort && !view) return 0;
  let updated = 0;
  for (const el of root.querySelectorAll('cr-decision-stack')) {
    if (!el) continue;
    if (sort) el.sortMode = sort.newValue;
    if (view) el.viewMode = view.newValue;
    updated += 1;
  }
  return updated;
}

/**
 * Reuse the cross-tab `storage` listeners, then fire one summary event for
 * panels without such a listener.
 *
 * @param {{ key: string, storageKey: string, oldValue: string | null, newValue: string }[]} changes
 */
function defaultNotify(changes) {
  try {
    refreshOpenDecisionStacks(changes);
  } catch (_) {}
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  if (typeof StorageEvent === 'function') {
    for (const change of changes) {
      window.dispatchEvent(new StorageEvent('storage', {
        key: change.storageKey,
        oldValue: change.oldValue,
        newValue: change.newValue,
      }));
    }
  }
  if (typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent(SIDEBAR_PREFS_APPLIED_EVENT, {
      detail: { keys: changes.map((change) => change.key), storageKeys: changes.map((change) => change.storageKey) },
    }));
  }
}

/**
 * @param {Storage} storage
 * @returns {boolean}
 */
function readMigrated(storage) {
  try {
    return storage.getItem(SIDEBAR_PREFS_MIGRATED_KEY) === '1';
  } catch (_) {
    return false;
  }
}

/**
 * Arm publishing and plug the codec into the layout sync queue. Call once at
 * boot, before hydrateSidebarLayout().
 *
 * @param {{
 *   storage?: Storage,
 *   notify?: (changes: { key: string, storageKey: string, oldValue: string | null, newValue: string }[]) => void,
 * }} [deps]
 * @returns {void}
 */
export function initSidebarPrefsSync(deps = {}) {
  storageImpl = deps.storage || null;
  notifyImpl = typeof deps.notify === 'function' ? deps.notify : defaultNotify;
  armed = true;
  setSidebarPrefsBridge({
    applyRemote: (prefs) => {
      applySidebarPrefs(prefs);
    },
    readLocal: () => readLocalSidebarPrefs(),
    isMigrated: () => {
      const storage = getStorage();
      return storage ? readMigrated(storage) : true;
    },
    markMigrated: () => {
      const storage = getStorage();
      if (!storage) return;
      try {
        storage.setItem(SIDEBAR_PREFS_MIGRATED_KEY, '1');
      } catch (_) {}
    },
  });
}

/**
 * @returns {void}
 */
export function __resetSidebarPrefsSyncForTest() {
  armed = false;
  storageImpl = null;
  notifyImpl = defaultNotify;
  setSidebarPrefsBridge(null);
}

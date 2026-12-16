/**
 * Per-browser sort mode and "favorites only" filter of the sidebar chat list.
 *
 * Sorting is a pure function so the render pass and the unit tests share it.
 * Favorites lead unless the user turned that off; the mode orders the rest. The default `created` mode
 * keeps the historical behaviour (newest first, stable, honours the manual
 * drag order); other modes ignore the manual order because it would fight them.
 */

import { readStorageValueWithAlias, writeStorageValueWithAlias } from '../../lib/storageKeyAlias.js';
import { isChatArchived, readForkParentChatId } from '../../../lib/chat-tree.js';
import { sortChatsByOpened } from './sidebarOpenedOrder.js';
import { filterChatsToLive } from './sidebarOnlyActiveFilter.js';
import { publishSidebarPref } from './sidebarPrefsSync.js';

export const SIDEBAR_SORT_MODE_ALL_KEY = 'cretli-sidebar-sort-mode-all';
export const SIDEBAR_SORT_MODE_KEY = 'cretli-sidebar-sort-mode';
export const SIDEBAR_FAVORITES_FIRST_KEY = 'cretli-sidebar-favorites-first';
export const SIDEBAR_ONLY_FAVORITES_KEY = 'cretli-sidebar-only-favorites';

/** @typedef {'opened' | 'created' | 'updated' | 'title'} SidebarSortMode */
export const SIDEBAR_SORT_MODES = /** @type {const} */ (['opened', 'created', 'updated', 'title']);
export const DEFAULT_SIDEBAR_SORT_MODE = 'created';

/**
 * @param {unknown} value
 * @param {SidebarSortMode} [fallback]
 * @returns {SidebarSortMode}
 */
export function normalizeSidebarSortMode(value, fallback = DEFAULT_SIDEBAR_SORT_MODE) {
  return SIDEBAR_SORT_MODES.includes(/** @type {any} */ (value))
    ? /** @type {SidebarSortMode} */ (value)
    : fallback;
}

/**
 * Both chat layouts (grouped and flat) share one sort order. The former flat
 * view kept its own key; a user last on that view keeps its order once.
 * @param {string} [_viewMode] kept for callers; the order no longer depends on it
 */
export function defaultSidebarSortModeForView(_viewMode) {
  return DEFAULT_SIDEBAR_SORT_MODE;
}

const SIDEBAR_SORT_MERGED_KEY = 'cretli-sidebar-sort-merged';

function migrateFlatViewSortOnce() {
  if (typeof localStorage === 'undefined') return;
  try {
    if (localStorage.getItem(SIDEBAR_SORT_MERGED_KEY) === '1') return;
    localStorage.setItem(SIDEBAR_SORT_MERGED_KEY, '1');
    if (localStorage.getItem('cretli-sidebar-view-mode') !== 'all') return;
    const flat = readStorageValueWithAlias(localStorage, SIDEBAR_SORT_MODE_ALL_KEY, '') || 'opened';
    writeStorageValueWithAlias(localStorage, SIDEBAR_SORT_MODE_KEY, normalizeSidebarSortMode(flat));
  } catch (_) {}
}

/** @param {string} [_viewMode] */
export function readSidebarSortMode(_viewMode) {
  migrateFlatViewSortOnce();
  try {
    return normalizeSidebarSortMode(readStorageValueWithAlias(localStorage, SIDEBAR_SORT_MODE_KEY, ''));
  } catch (_) { return DEFAULT_SIDEBAR_SORT_MODE; }
}

/**
 * @param {string} mode
 * @param {string} [_viewMode] kept for callers; one order serves both layouts
 */
export function writeSidebarSortMode(mode, _viewMode) {
  try {
    writeStorageValueWithAlias(localStorage, SIDEBAR_SORT_MODE_KEY, normalizeSidebarSortMode(mode));
  } catch (_) {}
  publishSidebarPref('sortMode');
}

/** @returns {boolean} on unless the user switched it off */
export function readSidebarFavoritesFirstFlag() {
  if (typeof localStorage === 'undefined') return true;
  try {
    return readStorageValueWithAlias(localStorage, SIDEBAR_FAVORITES_FIRST_KEY, '') !== '0';
  } catch (_) {
    return true;
  }
}

/** @param {boolean} value */
export function writeSidebarFavoritesFirstFlag(value) {
  if (typeof localStorage === 'undefined') return;
  try {
    writeStorageValueWithAlias(localStorage, SIDEBAR_FAVORITES_FIRST_KEY, value ? '1' : '0');
  } catch (_) {}
  publishSidebarPref('favoritesFirst');
}

/** @returns {boolean} */
export function readSidebarOnlyFavoritesFlag() {
  if (typeof localStorage === 'undefined') return false;
  try {
    return readStorageValueWithAlias(localStorage, SIDEBAR_ONLY_FAVORITES_KEY, '') === '1';
  } catch (_) {
    return false;
  }
}

/** @param {boolean} value */
export function writeSidebarOnlyFavoritesFlag(value) {
  if (typeof localStorage === 'undefined') return;
  try {
    writeStorageValueWithAlias(localStorage, SIDEBAR_ONLY_FAVORITES_KEY, value ? '1' : '0');
  } catch (_) {}
  publishSidebarPref('onlyFavorites');
}

/** Sorting reads the same few timestamps of every chat on each pass. */
const parsedMsCache = new Map();
const PARSED_MS_CACHE_LIMIT = 50_000;

function parseMs(value) {
  if (typeof value !== 'string' || !value) return 0;
  const hit = parsedMsCache.get(value);
  if (hit !== undefined) return hit;
  const parsed = new Date(value).getTime();
  const ms = Number.isFinite(parsed) ? parsed : 0;
  if (parsedMsCache.size >= PARSED_MS_CACHE_LIMIT) parsedMsCache.clear();
  parsedMsCache.set(value, ms);
  return ms;
}

/**
 * Server-side change time (metadata edit, user prompt, or finished reply — not
 * `lastSeenAt` / local clicks), so opening a chat never moves it.
 * @param {any} chat
 * @returns {number}
 */
export function chatChangedMs(chat) {
  return Math.max(
    parseMs(chat?.updatedAt),
    parseMs(chat?.lastPromptAt),
    parseMs(chat?.lastFinishedAt),
    parseMs(chat?.createdAt),
  );
}

/** Propagate live descendants to every ancestor; visited ids also guard malformed cycles. */
export function computeEffectiveUpdatedMsById(chats) {
  const live = chats.filter((chat) => !isChatArchived(chat));
  const byId = new Map(live.map((chat) => [chat.id, chat]));
  const result = new Map(live.map((chat) => [chat.id, chatChangedMs(chat)]));
  for (const chat of live) {
    const value = chatChangedMs(chat);
    const visited = new Set([chat.id]);
    let parent = byId.get(readForkParentChatId(chat));
    while (parent && !visited.has(parent.id)) {
      visited.add(parent.id);
      // A previously propagated maximum already covers the remaining chain.
      if ((result.get(parent.id) || 0) >= value) break;
      result.set(parent.id, value);
      parent = byId.get(readForkParentChatId(parent));
    }
  }
  return result;
}

/**
 * Favorites first, then the chosen mode; ties keep the input order.
 *
 * @param {any[]} chats
 * @param {SidebarSortMode} mode
 * @param {(chat: any) => boolean} [isFavorite]
 * @returns {any[]}
 */
export function sortChatsForSidebar(chats, mode, isFavorite = () => false) {
  if (!Array.isArray(chats) || !chats.length) return [];
  if (mode === 'opened') return sortChatsByOpened(chats, isFavorite);
  const effective = mode === 'updated' ? computeEffectiveUpdatedMsById(chats) : new Map();
  /** @type {(chat: any) => any} */
  const key = (chat) => {
    if (mode === 'updated') return effective.get(chat.id) ?? chatChangedMs(chat);
    if (mode === 'title') return String(chat?.title || '');
    return parseMs(chat?.createdAt);
  };
  return chats
    .map((chat, idx) => ({ chat, idx, fav: isFavorite(chat) ? 1 : 0, k: key(chat) }))
    .sort((a, b) => {
      if (a.fav !== b.fav) return b.fav - a.fav;
      if (mode === 'title') {
        const byTitle = a.k.localeCompare(b.k, undefined, { numeric: true, sensitivity: 'base' });
        if (byTitle !== 0) return byTitle;
      } else if (a.k !== b.k) {
        return b.k - a.k;
      }
      return a.idx - b.idx;
    })
    .map((entry) => entry.chat);
}

/**
 * Keep favorite chats, the open chat and their fork ancestors (same rule as the
 * live-chats filter, so nested subchats stay attached).
 *
 * @param {any[]} chats
 * @param {{ isFavorite: (chat: any) => boolean, activeChatId?: string, keepIds?: Set<string> }} params
 * @returns {any[]}
 */
export function filterChatsToFavorites(chats, params) {
  return filterChatsToLive(chats, { isLive: params.isFavorite, activeChatId: params.activeChatId, keepIds: params.keepIds });
}

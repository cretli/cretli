/**
 * Shared state of the sidebar chat search modes (no DOM): the active mode ('titles' | 'content') and the
 * content query. The shared `#sidebar-search` input is routed in chats mode by `views/sidebarGestures.js`
 * (which calls `noteChatSearchInput` in content mode before `sidebarContentMode.js` runs `syncTools()`),
 * and `sidebarView.js` returns `readChatSearchInputValue(state.searchQuery)` from `getSearchQuery()` so
 * mode switches restore the active mode's query without touching `sidebarContentMode.js`.
 */
import { readStorageValueWithAlias, writeStorageValueWithAlias } from '../../lib/storageKeyAlias.js';
import { chatSearchInputValue, normalizeChatSearchMode, normalizeContentQuery } from './sidebarContentSearchModel.js';

export const SIDEBAR_CHAT_SEARCH_MODE_KEY = 'cretli-sidebar-search-mode';

let chatSearchMode = 'titles';
let modeLoaded = false;
/** Raw text typed in content mode (kept as typed, so spaces survive a resync of the input). */
let contentQuery = '';
/** @type {((query: string) => void) | null} */
let contentQueryListener = null;

/** Current chat search mode ('titles' | 'content'), read lazily from storage. */
export function readChatSearchMode() {
  if (!modeLoaded) {
    modeLoaded = true;
    try {
      chatSearchMode = normalizeChatSearchMode(readStorageValueWithAlias(localStorage, SIDEBAR_CHAT_SEARCH_MODE_KEY, ''));
    } catch { /* Storage is optional. */ }
  }
  return chatSearchMode;
}

/** @param {string} mode */
export function writeChatSearchMode(mode) {
  modeLoaded = true;
  chatSearchMode = normalizeChatSearchMode(mode);
  try { writeStorageValueWithAlias(localStorage, SIDEBAR_CHAT_SEARCH_MODE_KEY, chatSearchMode); } catch { /* Storage is optional. */ }
  return chatSearchMode;
}

/** Raw content query as typed. */
export function readContentQuery() {
  return contentQuery;
}

/**
 * Value the chats search input must show for the current mode.
 * @param {string} titleQuery the title filter query (sidebar.getSearchQuery())
 */
export function readChatSearchInputValue(titleQuery) {
  return chatSearchInputValue({ mode: readChatSearchMode(), titleQuery, contentQuery });
}

/**
 * Route a value typed into the chats search input. Content mode stores it as the content query; title mode
 * is handled by the title listener, which owns the list filter.
 * @param {string} value
 */
export function noteChatSearchInput(value) {
  if (readChatSearchMode() !== 'content') return;
  contentQuery = typeof value === 'string' ? value : '';
  contentQueryListener?.(normalizeContentQuery(contentQuery));
}

/** @param {((query: string) => void) | null} listener */
export function setContentQueryListener(listener) {
  contentQueryListener = listener;
}

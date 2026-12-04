/**
 * Watcher / Scout chat classification, title cleanup, and sidebar exclusion filter.
 *
 * New Watcher cycle chats carry `pickPurpose: 'watcher-orchestrator'` without a
 * `[Watcher]` title prefix; legacy chats and their delegated children may still
 * carry `[Watcher]` / `[Scout]` prefixes, which are stripped for display while
 * preserving detection.
 */

import { readStorageValueWithAlias, writeStorageValueWithAlias } from '../../lib/storageKeyAlias.js';
import { isChatArchived } from '../../../lib/chat-tree.js';

export const SIDEBAR_HIDE_WATCHER_CHATS_KEY = 'cretli-sidebar-hide-watcher-chats';

const WATCHER_PREFIX_RE = /^\s*\[Watcher\]\s*/i;
const SCOUT_PREFIX_RE = /^\s*\[Scout\]\s*/i;

/** @typedef {'watcher' | 'scout' | ''} WatcherChatKind */

/**
 * Identify whether a chat was started by Workspace Watcher (cycle or Scout).
 *
 * @param {Record<string, any> | null | undefined} chat
 * @returns {WatcherChatKind}
 */
export function getWatcherChatKind(chat) {
  if (!chat || typeof chat !== 'object') return '';
  const purpose = String(chat.pickPurpose || '').trim();
  if (purpose === 'watcher-orchestrator') return 'watcher';
  if (purpose === 'scout') return 'scout';
  const title = String(chat.title || '');
  if (WATCHER_PREFIX_RE.test(title)) return 'watcher';
  if (SCOUT_PREFIX_RE.test(title)) return 'scout';
  return '';
}

/**
 * @param {Record<string, any> | null | undefined} chat
 * @returns {boolean}
 */
export function isWatcherOriginChat(chat) {
  return getWatcherChatKind(chat) !== '';
}

/**
 * Display title for a sidebar chat row: strips legacy `[Watcher]` / `[Scout]`
 * prefixes when non-empty text follows, because the row marks origin visually.
 *
 * @param {Record<string, any> | null | undefined} chat
 * @returns {string}
 */
export function formatSidebarChatTitle(chat) {
  const raw = String(chat?.title ?? '');
  const kind = getWatcherChatKind(chat);
  if (kind === 'watcher') {
    const stripped = raw.replace(WATCHER_PREFIX_RE, '').trim();
    return stripped || raw;
  }
  if (kind === 'scout') {
    const stripped = raw.replace(SCOUT_PREFIX_RE, '').trim();
    return stripped || raw;
  }
  return raw;
}

/** @returns {boolean} */
export function readSidebarHideWatcherChatsFlag() {
  if (typeof localStorage === 'undefined') return false;
  try {
    return readStorageValueWithAlias(localStorage, SIDEBAR_HIDE_WATCHER_CHATS_KEY, '') === '1';
  } catch (_) {
    return false;
  }
}

/** @param {boolean} value */
export function writeSidebarHideWatcherChatsFlag(value) {
  if (typeof localStorage === 'undefined') return;
  try {
    writeStorageValueWithAlias(localStorage, SIDEBAR_HIDE_WATCHER_CHATS_KEY, value ? '1' : '0');
  } catch (_) {}
}

const TODO_PLAN_PREFIX_RE = /^\s*\[Todo plan\]\s*/i;

/**
 * Todo plan / plan-review coordinator chats are machine-driven like Watcher
 * cycles, so the "hide Watcher chats" filter treats them the same way. Rows
 * created before the flag reached the list DTO are matched by title prefix.
 *
 * @param {Record<string, any> | null | undefined} chat
 * @returns {boolean}
 */
export function isTodoPlanCoordinatorChat(chat) {
  if (!chat || typeof chat !== 'object') return false;
  if (chat.todoPlanCoordinator === true) return true;
  return TODO_PLAN_PREFIX_RE.test(String(chat.title || ''));
}

/**
 * @param {Record<string, any> | null | undefined} chat
 * @returns {boolean}
 */
function isAutomaticRootChat(chat) {
  return isWatcherOriginChat(chat) || isTodoPlanCoordinatorChat(chat);
}

/**
 * Check whether a chat is an automatic root (Watcher, Scout, todo plan
 * coordinator) or a delegated descendant of one.
 *
 * @param {Record<string, any> | null | undefined} chat
 * @param {Map<string, any>} byId
 * @returns {boolean}
 */
function isWatcherOrDelegatedDescendant(chat, byId) {
  if (!chat || typeof chat !== 'object') return false;
  if (isAutomaticRootChat(chat)) return true;
  const rootId = String(chat.delegationRootChatId || '').trim();
  if (rootId && isAutomaticRootChat(byId.get(rootId))) return true;
  let cursor = chat;
  const seen = new Set();
  while (cursor && cursor.id && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    const isDelegation = cursor.forkKind === 'delegation'
      || Boolean(cursor.delegationId)
      || Boolean(cursor.delegationParentChatId);
    const parentId = String(cursor.delegationParentChatId || (isDelegation ? cursor.forkParentChatId : '') || '').trim();
    if (!parentId) break;
    const parent = byId.get(parentId);
    if (!parent) break;
    if (isAutomaticRootChat(parent)) return true;
    cursor = parent;
  }
  return false;
}

/**
 * Hide Watcher / Scout / todo plan chats (and their delegated subchats) so only manual chats
 * remain. The active chat, its fork ancestors (`keepIds`), and archived rows
 * always pass through, matching `filterChatsToLive` / `filterChatsToFavorites`.
 *
 * @param {any[]} chats
 * @param {{ activeChatId?: string, keepIds?: Set<string>, allChats?: any[] }} [params]
 * @returns {any[]}
 */
export function filterChatsExcludingWatcher(chats, params = {}) {
  const rows = Array.isArray(chats) ? chats : [];
  if (!rows.length) return [];
  const lookupSource = Array.isArray(params.allChats) && params.allChats.length ? params.allChats : rows;
  const byId = new Map(lookupSource.map((chat) => [chat?.id, chat]));
  const pinned = params.keepIds instanceof Set ? params.keepIds : null;
  const activeId = typeof params.activeChatId === 'string' ? params.activeChatId : '';
  return rows.filter((chat) => {
    if (!chat) return false;
    if (isChatArchived(chat)) return true;
    if (activeId && chat.id === activeId) return true;
    if (pinned?.has(chat.id)) return true;
    return !isWatcherOrDelegatedDescendant(chat, byId);
  });
}

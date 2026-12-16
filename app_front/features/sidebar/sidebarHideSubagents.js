/**
 * Per-browser sidebar flags that hide native harness subagent rows (for example
 * Claude Code `Agent` tool runs) and delegated child chats under their parent.
 */

import { readStorageValueWithAlias, writeStorageValueWithAlias } from '../../lib/storageKeyAlias.js';
import { isChatArchived } from '../../../lib/chat-tree.js';
import { publishSidebarPref } from './sidebarPrefsSync.js';

export const SIDEBAR_HIDE_SUBAGENTS_KEY = 'cretli-sidebar-hide-subagents';

/** @returns {boolean} */
export function readSidebarHideSubagentsFlag() {
  if (typeof localStorage === 'undefined') return false;
  try {
    return readStorageValueWithAlias(localStorage, SIDEBAR_HIDE_SUBAGENTS_KEY, '') === '1';
  } catch (_) {
    return false;
  }
}

/** @param {boolean} value */
export function writeSidebarHideSubagentsFlag(value) {
  if (typeof localStorage === 'undefined') return;
  try {
    writeStorageValueWithAlias(localStorage, SIDEBAR_HIDE_SUBAGENTS_KEY, value ? '1' : '0');
  } catch (_) {}
  publishSidebarPref('hideSubagents');
}

export const SIDEBAR_HIDE_DELEGATION_SUBCHATS_KEY = 'cretli-sidebar-hide-delegation-subchats';

/** @returns {boolean} */
export function readSidebarHideDelegationSubchatsFlag() {
  if (typeof localStorage === 'undefined') return false;
  try {
    return readStorageValueWithAlias(localStorage, SIDEBAR_HIDE_DELEGATION_SUBCHATS_KEY, '') === '1';
  } catch (_) {
    return false;
  }
}

/** @param {boolean} value */
export function writeSidebarHideDelegationSubchatsFlag(value) {
  if (typeof localStorage === 'undefined') return;
  try {
    writeStorageValueWithAlias(localStorage, SIDEBAR_HIDE_DELEGATION_SUBCHATS_KEY, value ? '1' : '0');
  } catch (_) {}
  publishSidebarPref('hideDelegationSubchats');
}

/**
 * @param {Record<string, any> | null | undefined} chat
 * @returns {boolean}
 */
export function isDelegationSubchat(chat) {
  if (!chat || typeof chat !== 'object') return false;
  return chat.forkKind === 'delegation'
    || Boolean(chat.delegationId)
    || Boolean(chat.delegationParentChatId);
}

/**
 * Hide delegated child chats (implement / review / fix children started through
 * delegation_start). The active chat, its fork ancestors (`keepIds`) and archived
 * rows always pass through, matching the other sidebar list filters.
 *
 * @param {any[]} chats
 * @param {{ activeChatId?: string, keepIds?: Set<string> }} [params]
 * @returns {any[]}
 */
export function filterChatsExcludingDelegationSubchats(chats, params = {}) {
  const rows = Array.isArray(chats) ? chats : [];
  const pinned = params.keepIds instanceof Set ? params.keepIds : null;
  const activeId = typeof params.activeChatId === 'string' ? params.activeChatId : '';
  return rows.filter((chat) => {
    if (!chat) return false;
    if (isChatArchived(chat)) return true;
    if (activeId && chat.id === activeId) return true;
    if (pinned?.has(chat.id)) return true;
    return !isDelegationSubchat(chat);
  });
}

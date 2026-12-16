/**
 * "Active workspace only" sidebar filter.
 *
 * The flag is per browser (localStorage with the legacy-key alias reader), the
 * filter itself is a pure function so the two `visibleWorkspaces` call sites
 * in sidebarView and the unit tests share one implementation. While a search
 * is active the filter is suspended: search spans every workspace and an AND
 * combination would silently drop results.
 */

import { readStorageValueWithAlias, writeStorageValueWithAlias } from '../../lib/storageKeyAlias.js';
import { isChatArchived } from '../../../lib/chat-tree.js';
import { normalizeWorkspacePath } from './workspaceChatMatch.js';
import { publishSidebarPref } from './sidebarPrefsSync.js';

export const SIDEBAR_ONLY_ACTIVE_WORKSPACE_KEY = 'cretli-sidebar-only-active-workspace';

/**
 * @returns {boolean}
 */
export function readSidebarOnlyActiveWorkspaceFlag() {
  if (typeof localStorage === 'undefined') return false;
  try {
    return readStorageValueWithAlias(localStorage, SIDEBAR_ONLY_ACTIVE_WORKSPACE_KEY, '') === '1';
  } catch (_) {
    return false;
  }
}

/**
 * @param {boolean} value
 * @returns {void}
 */
export function writeSidebarOnlyActiveWorkspaceFlag(value) {
  if (typeof localStorage === 'undefined') return;
  try {
    writeStorageValueWithAlias(localStorage, SIDEBAR_ONLY_ACTIVE_WORKSPACE_KEY, value ? '1' : '0');
  } catch (_) {}
  publishSidebarPref('onlyActiveWorkspace');
}

/**
 * @param {object | null | undefined} workspace
 * @param {(sidebarKey: string) => string} getPreferredWorkspaceFolder
 * @returns {string} folder the workspace group resolves to (preferred wins)
 */
export function workspaceGroupFolder(workspace, getPreferredWorkspaceFolder) {
  const sidebarKey = workspace?.sidebarKey || workspace?.workspaceFile || '';
  const preferred =
    typeof getPreferredWorkspaceFolder === 'function'
      ? getPreferredWorkspaceFolder(sidebarKey)
      : '';
  return normalizeWorkspacePath(preferred || workspace?.workspaceFolder || workspace?.workspaceDir || '');
}

/**
 * Drop workspace groups that the user explicitly hid in the workspace menu.
 * Suspended while searching or when `enabled` is false (e.g. flat "all chats"
 * view). Virtual `isAllChats` groups are never hidden.
 *
 * @param {any[]} workspaces ordered workspace rows
 * @param {{
 *   hiddenKeys?: Set<string> | Iterable<string>,
 *   enabled?: boolean,
 * }} [params]
 * @returns {{ workspaces: any[], hiddenCount: number }}
 */
export function filterHiddenWorkspaces(workspaces, params = {}) {
  const rows = Array.isArray(workspaces) ? workspaces : [];
  if (params.enabled === false) {
    return { workspaces: rows, hiddenCount: 0 };
  }
  const rawKeys = params.hiddenKeys;
  const hidden = rawKeys instanceof Set
    ? rawKeys
    : new Set(Array.isArray(rawKeys) || rawKeys ? [...rawKeys] : []);
  if (!hidden.size) {
    return { workspaces: rows, hiddenCount: 0 };
  }
  const normalizedHidden = new Set();
  for (const key of hidden) {
    const norm = normalizeWorkspacePath(key);
    if (norm) normalizedHidden.add(norm);
  }
  if (!normalizedHidden.size) {
    return { workspaces: rows, hiddenCount: 0 };
  }
  const kept = [];
  let hiddenCount = 0;
  for (const workspace of rows) {
    if (workspace?.isAllChats) {
      kept.push(workspace);
      continue;
    }
    const key = normalizeWorkspacePath(workspace?.sidebarKey || workspace?.workspaceFile || '');
    if (key && normalizedHidden.has(key)) {
      hiddenCount += 1;
      continue;
    }
    kept.push(workspace);
  }
  return { workspaces: kept, hiddenCount };
}

/**
 * Keep only workspace groups whose resolved folder is the active one.
 *
 * @param {object[]} workspaces ordered workspace rows
 * @param {{
 *   activeWorkspaceFolder: string,
 *   searching: boolean,
 *   enabled: boolean,
 *   getPreferredWorkspaceFolder: (sidebarKey: string) => string,
 *   keepWorkspace?: (workspace: any) => boolean,
 * }} params
 * @returns {{ workspaces: object[], applied: boolean, fallback: boolean }}
 *   `applied` is false when the filter is off or suspended by a search;
 *   `fallback` is true when the filter was on but matched no group, so the
 *   caller shows every workspace instead of an empty sidebar.
 */
export function filterWorkspacesByActiveWorkspace(workspaces, params = {}) {
  const rows = Array.isArray(workspaces) ? workspaces : [];
  const activeFolder = normalizeWorkspacePath(params.activeWorkspaceFolder || '');
  if (!params.enabled || params.searching || !activeFolder) {
    return { workspaces: rows, applied: false, fallback: false };
  }
  const wanted = typeof params.getPreferredWorkspaceFolder === 'function'
    ? params.getPreferredWorkspaceFolder
    : () => '';
  const keep = typeof params.keepWorkspace === 'function' ? params.keepWorkspace : () => false;
  const matched = rows.filter((workspace) => workspaceGroupFolder(workspace, wanted) === activeFolder
    || keep(workspace));
  if (matched.length > 0) {
    return { workspaces: matched, applied: true, fallback: false };
  }
  // The active workspace is not a group in the catalog (stale folder, disabled
  // clone): showing nothing would look like data loss, so show everything.
  return { workspaces: rows, applied: false, fallback: true };
}

export const SIDEBAR_ONLY_WORKTREE_KEY = 'cretli-sidebar-only-worktree';

/**
 * @returns {boolean}
 */
export function readSidebarOnlyWorktreeFlag() {
  if (typeof localStorage === 'undefined') return false;
  try {
    return readStorageValueWithAlias(localStorage, SIDEBAR_ONLY_WORKTREE_KEY, '') === '1';
  } catch (_) {
    return false;
  }
}

/**
 * @param {boolean} value
 * @returns {void}
 */
export function writeSidebarOnlyWorktreeFlag(value) {
  if (typeof localStorage === 'undefined') return;
  try {
    writeStorageValueWithAlias(localStorage, SIDEBAR_ONLY_WORKTREE_KEY, value ? '1' : '0');
  } catch (_) {}
  publishSidebarPref('onlyWorktree');
}

/**
 * Root todo id of the worktree the chat runs in (`onWorktree` is set by the
 * server only for live worktrees), or '' when the chat is not on a worktree.
 *
 * @param {object | null | undefined} chat
 * @returns {string}
 */
export function chatWorktreeTodoId(chat) {
  if (!chat || chat.onWorktree !== true) return '';
  return String(chat.todoId || '').trim();
}

/**
 * Keep only chats that belong to the given worktree (same root todo id, which
 * delegated children inherit). An empty id leaves the list untouched.
 *
 * @param {object[]} chats
 * @param {string} worktreeTodoId
 * @returns {object[]}
 */
export function filterChatsByWorktree(chats, worktreeTodoId) {
  const rows = Array.isArray(chats) ? chats : [];
  const wanted = String(worktreeTodoId || '').trim();
  if (!wanted) return rows;
  return rows.filter((chat) => String(chat?.todoId || '').trim() === wanted);
}

export const SIDEBAR_ONLY_LIVE_CHATS_KEY = 'cretli-sidebar-only-live-chats';

/**
 * @returns {boolean}
 */
export function readSidebarOnlyLiveChatsFlag() {
  if (typeof localStorage === 'undefined') return false;
  try {
    return readStorageValueWithAlias(localStorage, SIDEBAR_ONLY_LIVE_CHATS_KEY, '') === '1';
  } catch (_) {
    return false;
  }
}

/**
 * @param {boolean} value
 * @returns {void}
 */
export function writeSidebarOnlyLiveChatsFlag(value) {
  if (typeof localStorage === 'undefined') return;
  try {
    writeStorageValueWithAlias(localStorage, SIDEBAR_ONLY_LIVE_CHATS_KEY, value ? '1' : '0');
  } catch (_) {}
  publishSidebarPref('onlyLiveChats');
}

/**
 * Keep chats with live harness work, the open chat and their fork ancestors, so
 * a running subchat stays nested and the chat in use never disappears under the
 * user. Archived rows pass through: the archive section has its own list.
 *
 * @param {any[]} chats
 * @param {{ isLive: (chat: any) => boolean, activeChatId?: string, keepIds?: Set<string> }} params
 * @returns {any[]}
 */
export function filterChatsToLive(chats, params) {
  const rows = Array.isArray(chats) ? chats : [];
  const pinned = params.keepIds instanceof Set ? params.keepIds : null;
  const byId = new Map(rows.map((chat) => [chat?.id, chat]));
  const keep = new Set();
  for (const chat of rows) {
    if (!params.isLive(chat) && chat?.id !== params.activeChatId && !pinned?.has(chat?.id)) continue;
    let cursor = chat;
    while (cursor && !keep.has(cursor.id)) {
      keep.add(cursor.id);
      cursor = byId.get(cursor.forkParentChatId);
    }
  }
  return rows.filter((chat) => keep.has(chat?.id) || isChatArchived(chat));
}

/**
 * Drop workspace groups with nothing left to show under the live-chats filter.
 * The active workspace stays so its new-chat action remains reachable, and a
 * result with no groups falls back to all of them.
 *
 * @param {any[]} workspaces
 * @param {{
 *   enabled: boolean,
 *   hasChats: (workspace: any) => boolean,
 *   keepWorkspace?: (workspace: any) => boolean,
 *   activeWorkspaceFolder: string,
 *   getPreferredWorkspaceFolder: (sidebarKey: string) => string,
 * }} params
 * @returns {any[]}
 */
export function dropWorkspacesWithoutLiveChats(workspaces, params) {
  const rows = Array.isArray(workspaces) ? workspaces : [];
  if (!params.enabled) return rows;
  const activeFolder = normalizeWorkspacePath(params.activeWorkspaceFolder || '');
  const kept = rows.filter((workspace) => params.hasChats(workspace)
    || (typeof params.keepWorkspace === 'function' && params.keepWorkspace(workspace))
    || workspaceGroupFolder(workspace, params.getPreferredWorkspaceFolder) === activeFolder);
  return kept.length ? kept : rows;
}

/** Default for how long after the last open/send/output a chat still counts as "in use". */
export const SIDEBAR_RECENT_USE_WINDOW_MS = 30 * 60 * 1000;

export const SIDEBAR_RECENT_USE_WINDOW_KEY = 'cretli-sidebar-recent-use-window-min';

/** Recent-use window choices offered in the filter menu, in minutes. */
export const SIDEBAR_RECENT_USE_WINDOW_CHOICES = [15, 30, 60, 120];

/**
 * @returns {number} recent-use window in minutes (one of the choices; default 30)
 */
export function readSidebarRecentUseWindowMinutes() {
  const fallback = SIDEBAR_RECENT_USE_WINDOW_MS / 60_000;
  if (typeof localStorage === 'undefined') return fallback;
  try {
    const value = Number(readStorageValueWithAlias(localStorage, SIDEBAR_RECENT_USE_WINDOW_KEY, ''));
    return SIDEBAR_RECENT_USE_WINDOW_CHOICES.includes(value) ? value : fallback;
  } catch (_) {
    return fallback;
  }
}

/**
 * @param {number} minutes
 * @returns {void}
 */
export function writeSidebarRecentUseWindowMinutes(minutes) {
  if (typeof localStorage === 'undefined') return;
  if (!SIDEBAR_RECENT_USE_WINDOW_CHOICES.includes(Number(minutes))) return;
  try {
    writeStorageValueWithAlias(localStorage, SIDEBAR_RECENT_USE_WINDOW_KEY, String(Number(minutes)));
  } catch (_) {}
  publishSidebarPref('recentUseWindowMin');
}

/**
 * Chat the user is working with right now: live harness work, a finished result
 * not opened yet (kept with no time limit, so a chat that finished while the user
 * was away never drops off before they read it), or opened / written to /
 * producing output within the recent-use window.
 *
 * @param {any} chat
 * @param {{
 *   isLive: (chat: any) => boolean,
 *   getActivityAt: (chat: any) => number,
 *   isUnread?: (chat: any) => boolean,
 *   windowMs?: number,
 *   now?: number,
 * }} deps
 * @returns {boolean}
 */
export function isChatInActiveUse(chat, deps) {
  if (deps.isLive(chat)) return true;
  if (typeof deps.isUnread === 'function' && deps.isUnread(chat)) return true;
  const at = deps.getActivityAt(chat);
  const now = Number.isFinite(deps.now) ? /** @type {number} */ (deps.now) : Date.now();
  const windowMs = Number.isFinite(deps.windowMs) && /** @type {number} */ (deps.windowMs) > 0
    ? /** @type {number} */ (deps.windowMs)
    : SIDEBAR_RECENT_USE_WINDOW_MS;
  return at > 0 && now - at <= windowMs;
}

/**
 * The open chat plus every fork ancestor (across workspaces): these rows, and
 * the workspace groups holding them, must survive every sidebar filter.
 *
 * @param {any[]} chats
 * @param {string} activeChatId
 * @returns {Set<string>}
 */
export function collectActiveChatChain(chats, activeChatId) {
  const chain = new Set();
  const byId = new Map((Array.isArray(chats) ? chats : []).map((chat) => [chat?.id, chat]));
  let cursor = activeChatId ? byId.get(activeChatId) : null;
  while (cursor && !chain.has(cursor.id)) {
    chain.add(cursor.id);
    cursor = cursor.forkParentChatId ? byId.get(cursor.forkParentChatId) : null;
  }
  return chain;
}

export const SIDEBAR_HIDE_ARCHIVE_KEY = 'cretli-sidebar-hide-archive';

/**
 * @returns {boolean}
 */
export function readSidebarHideArchiveFlag() {
  if (typeof localStorage === 'undefined') return false;
  try {
    return readStorageValueWithAlias(localStorage, SIDEBAR_HIDE_ARCHIVE_KEY, '') === '1';
  } catch (_) {
    return false;
  }
}

/**
 * @param {boolean} value
 * @returns {void}
 */
export function writeSidebarHideArchiveFlag(value) {
  if (typeof localStorage === 'undefined') return;
  try {
    writeStorageValueWithAlias(localStorage, SIDEBAR_HIDE_ARCHIVE_KEY, value ? '1' : '0');
  } catch (_) {}
  publishSidebarPref('hideArchive');
}

/**
 * Whether a workspace's archive section is rendered. The "hide archive" filter
 * is suspended while searching (search must still reach archived chats) and
 * when the open chat lives in the archive, so the chat in use never vanishes.
 *
 * @param {{ hidden: boolean, searching: boolean, archivedChats?: any[], activeChatId?: string }} params
 * @returns {boolean}
 */
export function shouldShowArchiveSection(params) {
  if (!params.hidden || params.searching) return true;
  const activeId = params.activeChatId || '';
  if (!activeId) return false;
  return (Array.isArray(params.archivedChats) ? params.archivedChats : []).some((chat) => chat?.id === activeId);
}

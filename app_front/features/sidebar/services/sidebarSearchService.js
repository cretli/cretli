import {
  findMatchedSidebarTitleHistory,
  matchesSidebarSearch,
  normalizeSidebarSearchNeedle,
} from '../sidebarSearch.js';
import {
  getSidebarTitleHistoryEntry,
  getSidebarTitleHistoryRevision,
} from '../sidebarTitleHistoryIndex.js';
import { collectActiveChatChain, filterChatsByWorktree, filterChatsToLive, chatWorktreeTodoId } from '../sidebarOnlyActiveFilter.js';
import { readSidebarFavoritesFirstFlag, readSidebarOnlyFavoritesFlag, readSidebarSortMode, filterChatsToFavorites } from '../sidebarListSort.js';
import {
  readSidebarHideWatcherChatsFlag,
  readSidebarOnlyManualChatsFlag,
  filterChatsExcludingWatcher,
  filterChatsToManual,
} from '../sidebarWatcherChat.js';
import { readSidebarHideDelegationSubchatsFlag, filterChatsExcludingDelegationSubchats } from '../sidebarHideSubagents.js';
import { listCloneFoldersForWorkspaceFile, chatBelongsToWorkspaceGroup, findWorkspaceForFolder, buildFolderOwnerIndex } from '../workspaceChatMatch.js';
import { readViewMode } from '../state/sidebarPersistence.js';

/** Search and workspace scoping for the sidebar list. */
export function createSidebarSearchService({
  getChats,
  getWorkspaces,
  getActiveChatId,
  getPreferredWorkspaceFolder,
  expandWorkspaceChatsForSearch,
  notifySidebarSearchActive,
  readSidebarOnlyWorktreeFlag,
  readSidebarOnlyLiveChatsFlag = () => false,
  isChatLive = (/** @type {object} */ _chat) => false,
  orderedChats,
  getArchivedCounts,
  normalizePath,
  isFavorite = (/** @type {string} */ _id) => false,
  readChatOrder = () => /** @type {string[]} */ ([]),
  getActiveWorkspaceFolder = () => '',
  readSidebarOnlyActiveWorkspaceFlag = () => false,
}) {
  let query = '';
  /** Filter/sort runs, exposed for memo tests. */
  const stats = { chatsForWorkspace: 0, visibleChatsForWorkspace: 0, archivedParse: 0 };
  /** @type {Map<string, { key: string, value: any[] }>} */
  const chatsMemo = new Map();
  /** @type {Map<string, { key: string, value: any[] }>} */
  const visibleMemo = new Map();
  /** @type {{ counts: any, entries: any[] } | null} */
  let archivedParsed = null;

  const getInput = () => typeof document === 'undefined'
    ? null
    : /** @type {HTMLInputElement | null} */ (document.getElementById('sidebar-search'));
  const isActive = () => String(query || '').trim() !== '';
  const isFocused = () => {
    const input = getInput();
    return Boolean(input && typeof document !== 'undefined' &&
      (document.activeElement === input || input.contains(document.activeElement)));
  };

  function setQuery(value) {
    const wasActive = isActive();
    query = typeof value === 'string' ? value : '';
    const input = getInput();
    if (input && input.value !== query) input.value = query;
    if (!wasActive && isActive() && typeof notifySidebarSearchActive === 'function') {
      try { notifySidebarSearchActive(); } catch (_) {}
    }
  }

  function activeWorktreeFilterId() {
    if (!readSidebarOnlyWorktreeFlag() || isActive()) return '';
    const activeId = getActiveChatId();
    if (!activeId) return '';
    return chatWorktreeTodoId(getChats().find((chat) => chat?.id === activeId));
  }

  /**
   * Live chat ids plus the open chat while the live-chats filter applies, else
   * ''. Status stays out of chatsFingerprint, so this key is what lets the memo,
   * and the sidebar's patch paths, notice that the filter's membership moved.
   */
  function liveFilterKey() {
    if (!readSidebarOnlyLiveChatsFlag() || isActive()) return '';
    const ids = getChats().filter((chat) => isChatLive(chat)).map((chat) => chat.id);
    return ['live', getActiveChatId() || '', ...ids].join('\u0001');
  }

  /** Sort mode + favorites-only + hide-watcher flags; part of every memo key the order or membership depends on. */
  function listPrefsKey() {
    return readSidebarSortMode(readViewMode())
      + (readSidebarFavoritesFirstFlag() ? '' : '-nofav')
      + (readSidebarOnlyFavoritesFlag() && !isActive() ? '+fav@' + (getActiveChatId() || '') : '')
      + (readSidebarHideWatcherChatsFlag() && !isActive() ? '+nowatcher@' + (getActiveChatId() || '') : '')
      + (readSidebarOnlyManualChatsFlag() && !isActive() ? '+manual@' + (getActiveChatId() || '') : '')
      + (readSidebarHideDelegationSubchatsFlag() && !isActive() ? '+nodeleg@' + (getActiveChatId() || '') : '');
  }

  /** The flat view's pool follows the workspace picker and the open chat's chain. */
  function flatScopeKey() {
    if (!readSidebarOnlyActiveWorkspaceFlag() || isActive()) return '';
    return 'scope@' + (getActiveWorkspaceFolder() || '') + '@' + (getActiveChatId() || '');
  }

  /** Open chat + fork ancestors (across workspaces), kept by every list filter. */
  function activeChainIds() {
    return collectActiveChatChain(getChats(), getActiveChatId() || '');
  }

  const wsKey = (workspace) => workspace.sidebarKey || workspace.workspaceFile || '';

  /**
   * Fingerprint of every chat field the scoping, filter and sort read. Status is
   * deliberately absent. Recomputed on every call (a cheap O(n) string build, no
   * sort/filter) so an in-place mutation is never missed, even within one pass.
   */
  function chatsFingerprint() {
    const chats = getChats();
    const sortByUpdated = readSidebarSortMode(readViewMode()) === 'updated';
    const parts = new Array(chats.length);
    for (let i = 0; i < chats.length; i += 1) {
      const c = chats[i] || {};
      parts[i] = [
        c.id, c.workspaceFile, c.workspaceFolder, c.forkParentChatId, c.archived ? 1 : 0, c.archivedAt,
        isFavorite(c.id) ? 1 : 0, c.createdAt, c.title, c.watcherPinned === true ? 1 : 0,
        // Read by activeWorktreeFilterId / filterChatsByWorktree and hide-watcher filter.
        c.todoId, c.onWorktree === true ? 1 : 0, c.pickPurpose || '',
        c.delegationParentChatId || '', c.delegationRootChatId || '', c.forkKind || '', c.delegationId || '', c.todoPlanCoordinator === true ? 1 : 0,
        // Read by the "updated" sort mode only.
        sortByUpdated ? c.updatedAt : '',
        sortByUpdated ? c.lastPromptAt : '',
        sortByUpdated ? c.lastFinishedAt : '',
      ].join('\u0001');
    }
    return parts.join('\u0002') + '\u0003' + readChatOrder().join(',');
  }

  function workspacesFingerprint(workspace) {
    const rows = getWorkspaces() || [];
    const key = wsKey(workspace);
    const parts = rows.map((w) => [
      w.sidebarKey, w.workspaceFile, w.isClone ? 1 : 0, w.name,
      getPreferredWorkspaceFolder(w.sidebarKey || w.workspaceFile || ''),
    ].join('\u0001'));
    return key + '\u0003' + getPreferredWorkspaceFolder(key) + '\u0003' + parts.join('\u0002');
  }

  function folderOwnersNow() {
    return buildFolderOwnerIndex(getWorkspaces(), getPreferredWorkspaceFolder);
  }

  function cloneFoldersFor(workspaceFile) {
    return listCloneFoldersForWorkspaceFile(
      getWorkspaces(), workspaceFile, getPreferredWorkspaceFolder,
    );
  }

  /**
   * Flat-view chats of the active workspace group while the workspace picker is
   * scoped to one workspace, plus the open chat's fork chain so the chat in use
   * never disappears. Returns null when the scope is "all workspaces", suspended
   * by a search, or the active folder is not a workspace group.
   * @returns {any[] | null}
   */
  function activeWorkspaceFlatChats() {
    if (!readSidebarOnlyActiveWorkspaceFlag() || isActive()) return null;
    const activeFolder = normalizePath(getActiveWorkspaceFolder() || '');
    if (!activeFolder) return null;
    const workspace = findWorkspaceForFolder(getWorkspaces(), activeFolder, getPreferredWorkspaceFolder);
    if (!workspace) return null;
    const chain = activeChainIds();
    const own = new Set(chatsForWorkspace(workspace).map((chat) => chat?.id));
    return getChats().filter((chat) => own.has(chat?.id) || chain.has(chat?.id));
  }

  function chatsForWorkspace(workspace) {
    // The virtual flat view owns every chat, or only the active group's chats
    // when the workspace picker is scoped to one workspace.
    if (workspace.isAllChats === true) return activeWorkspaceFlatChats() || getChats();
    const workspaceFile = normalizePath(workspace.workspaceFile);
    if (!workspaceFile) return [];
    const memoKey = chatsFingerprint() + '\u0004' + workspacesFingerprint(workspace);
    const hit = chatsMemo.get(wsKey(workspace));
    if (hit && hit.key === memoKey) return hit.value;
    stats.chatsForWorkspace += 1;
    const cloneFolders = cloneFoldersFor(workspaceFile);
    const groupFolder = normalizePath(
      getPreferredWorkspaceFolder(workspace.sidebarKey || workspace.workspaceFile),
    );
    const folderOwners = folderOwnersNow();
    const value = getChats().filter((chat) => chatBelongsToWorkspaceGroup(chat, {
      workspaceFile,
      groupFolder,
      isClone: workspace.isClone === true,
      cloneFolders,
      folderOwners,
    }));
    chatsMemo.set(wsKey(workspace), { key: memoKey, value });
    return value;
  }

  function visibleChatsForWorkspace(workspace) {
    // Last-opened time is not in the fingerprint, so that sort mode is never memoised.
    // The search pool expansion depends on external hydration state, so a searched
    // workspace is not memoised either; the flat view owns every chat and skips it.
    const memoable = readSidebarSortMode(readViewMode()) !== 'opened'
      && (workspace.isAllChats === true || typeof expandWorkspaceChatsForSearch !== 'function' || !isActive());
    const worktreeId = activeWorktreeFilterId();
    const liveKey = liveFilterKey();
    const memoKey = memoable
      ? [
        chatsFingerprint(),
        workspacesFingerprint(workspace),
        query,
        worktreeId,
        liveKey,
        listPrefsKey(),
        workspace.isAllChats === true ? flatScopeKey() : '',
        workspace.name || '',
        String(getSidebarTitleHistoryRevision()),
      ].join('\u0004')
      : '';
    if (memoable) {
      const hit = visibleMemo.get(wsKey(workspace));
      if (hit && hit.key === memoKey) return hit.value;
    }
    stats.visibleChatsForWorkspace += 1;
    const workspaceName = workspace.name || workspace.workspaceFile || '';
    const scoped = filterChatsByWorktree(
      orderedChats(chatsForWorkspace(workspace), workspace.isAllChats === true ? 'all' : 'workspaces'),
      worktreeId,
    );
    const chain = activeChainIds();
    const live = liveKey
      ? filterChatsToLive(scoped, { isLive: isChatLive, activeChatId: getActiveChatId(), keepIds: chain })
      : scoped;
    const favFiltered = readSidebarOnlyFavoritesFlag() && !isActive()
      ? filterChatsToFavorites(live, { isFavorite: (chat) => isFavorite(chat.id), activeChatId: getActiveChatId(), keepIds: chain })
      : live;
    const originParams = { activeChatId: getActiveChatId(), keepIds: chain, allChats: getChats() };
    const filtered = readSidebarOnlyManualChatsFlag() && !isActive()
      ? filterChatsToManual(favFiltered, originParams)
      : readSidebarHideWatcherChatsFlag() && !isActive()
        ? filterChatsExcludingWatcher(favFiltered, originParams)
        : favFiltered;
    const delegationFiltered = readSidebarHideDelegationSubchatsFlag() && !isActive()
      ? filterChatsExcludingDelegationSubchats(filtered, { activeChatId: getActiveChatId(), keepIds: chain })
      : filtered;
    const pool = typeof expandWorkspaceChatsForSearch === 'function' && workspace.isAllChats !== true
      ? expandWorkspaceChatsForSearch(workspace, delegationFiltered)
      : delegationFiltered;
    const needle = normalizeSidebarSearchNeedle(query);
    const nonPinned = pool.filter((chat) => chat?.watcherPinned !== true && chat?.operatorChat !== true);
    let value;
    if (!needle) {
      value = nonPinned;
    } else if (workspace.isAllChats === true) {
      // Cache folder -> workspace name once per pass so flat-view search does not
      // walk the workspace registry for every single chat.
      const workspaces = getWorkspaces();
      /** @type {Map<string, string>} */
      const folderNameCache = new Map();
      const resolveFlatWorkspaceName = (folder) => {
        const key = typeof folder === 'string' ? folder : '';
        if (!key) return '';
        let cached = folderNameCache.get(key);
        if (cached === undefined) {
          cached = findWorkspaceForFolder(workspaces, key, getPreferredWorkspaceFolder)?.name || '';
          folderNameCache.set(key, cached);
        }
        return cached;
      };
      value = nonPinned.filter((chat) => {
        const historyEntry = getSidebarTitleHistoryEntry(chat.id);
        return matchesSidebarSearch(query, {
          title: chat.title,
          workspaceName: resolveFlatWorkspaceName(chat.workspaceFolder || ''),
          titleHistoryLower: historyEntry?.lower,
        }, needle);
      });
    } else {
      value = nonPinned.filter((chat) => {
        const historyEntry = getSidebarTitleHistoryEntry(chat.id);
        return matchesSidebarSearch(query, {
          title: chat.title,
          workspaceName,
          titleHistoryLower: historyEntry?.lower,
        }, needle);
      });
    }
    if (memoable) visibleMemo.set(wsKey(workspace), { key: memoKey, value });
    return value;
  }

  /**
   * When a chat matched the active title filter only through a former title,
   * return that former title so the row can show why it matched.
   *
   * @param {any} chat
   * @param {string} [workspaceName]
   * @returns {string}
   */
  function matchedFormerTitleForChat(chat, workspaceName = '') {
    const needle = normalizeSidebarSearchNeedle(query);
    if (!needle || !chat?.id) return '';
    const historyEntry = getSidebarTitleHistoryEntry(chat.id);
    if (!historyEntry || !historyEntry.raw.length) return '';
    const resolvedWsName = workspaceName
      || (chat.workspaceFolder ? findWorkspaceForFolder(getWorkspaces(), chat.workspaceFolder, getPreferredWorkspaceFolder)?.name || '' : '');
    return findMatchedSidebarTitleHistory(query, {
      title: chat.title,
      workspaceName: resolvedWsName,
      titleHistory: historyEntry.raw,
      titleHistoryLower: historyEntry.lower,
    }, needle);
  }

  function archivedCountForWorkspace(workspace) {
    const counts = getArchivedCounts() || {};
    // The flat view lists live chats only; there is no archive section for it.
    if (workspace.isAllChats === true) return 0;
    const workspaceFile = normalizePath(workspace.workspaceFile);
    if (!workspaceFile) return 0;
    // Parse the key strings once per counts object (a new object means new counts).
    if (!archivedParsed || archivedParsed.counts !== counts) {
      stats.archivedParse += 1;
      const entries = Object.entries(counts).map(([key, value]) => {
        const [file = '', folder = ''] = String(key).split('\n');
        return { file, folder, n: Number(value) || 0 };
      });
      archivedParsed = { counts, entries };
    }
    const cloneFolders = cloneFoldersFor(workspaceFile);
    const groupFolder = normalizePath(
      getPreferredWorkspaceFolder(workspace.sidebarKey || workspace.workspaceFile || ''),
    );
    const folderOwners = folderOwnersNow();
    return archivedParsed.entries.reduce((total, { file, folder, n }) => {
      const belongs = chatBelongsToWorkspaceGroup({ workspaceFile: file, workspaceFolder: folder }, {
        workspaceFile, groupFolder, isClone: workspace.isClone === true, cloneFolders, folderOwners,
      });
      return belongs ? total + n : total;
    }, 0);
  }

  return {
    getInput,
    isActive,
    isFocused,
    setQuery,
    activeWorktreeFilterId,
    liveFilterKey,
    activeChainIds,
    visibleChatsForWorkspace,
    matchedFormerTitleForChat,
    archivedCountForWorkspace,
    chatsForWorkspace,
    stats,
    get query() { return query; },
  };
}

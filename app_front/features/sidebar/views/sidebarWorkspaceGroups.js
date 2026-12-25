/** Archive group and workspace group payload registration for a render pass. */

import { getCurrentLang, t } from '../../../i18n/index.js';
import { readSidebarFavoritesFirstFlag, readSidebarSortMode } from '../sidebarListSort.js';
import { createSortTimeReader, formatDateSeparatorLabel, planDateSeparators, sortModeHasDateSeparators } from '../sidebarDateSeparators.js';
import { flattenChatsTree, isChatArchived } from '../../../../lib/chat-tree.js';
import { capSidebarVisibleTreeChats, SIDEBAR_VISIBLE_CHAT_LIMIT, shouldSerializeWorkspaceChatList } from '../sidebarVisibleChats.js';
import { formatSubchatParentBadge, getAncestorContinuationLevels } from '../sidebarSubchatGroups.js';
import { getWorkspaceAutopilotBadge } from '../workspaceAutopilotBadge.js';
import { normalizePath, readViewMode } from '../state/sidebarPersistence.js';
import { measureFreezeSpan } from '../../../lib/uiFreezeCounters.js';
import { readSidebarHideArchiveFlag, shouldShowArchiveSection } from '../sidebarOnlyActiveFilter.js';
import { readSidebarHideSubagentsFlag } from '../sidebarHideSubagents.js';
import { registerSidebarArchiveGroup, resolveArchiveSectionOpen } from '../sidebarArchiveGroupPass.js';
import { mergeArchiveDayEntries } from '../sidebarArchiveDays.js';
import { registerArchiveChatRowSlice } from '../sidebarArchiveChatRows.js';
import { archiveWindowChatIds, computeSidebarArchiveMountedRowLimit, selectArchiveVisibleWindow, SIDEBAR_ARCHIVE_TEST_VIEWPORT_HEIGHT_PX } from '../sidebarArchiveVirtualizer.js';
import { getSidebarArchiveVirtualWindow } from '../sidebarArchiveVirtualState.js';
import { registerSidebarWorkspace } from '../sidebarWorkspacePass.js';
import { sidebarArchiveRepeatKey, sidebarChatRepeatKey, sidebarEmptyRepeatKey, sidebarShowMoreRepeatKey, sidebarSubchatGroupRepeatKey } from '../sidebarWorkspaceModel.js';

/**
 * @param {Record<string, any>} ctx shared sidebar closure: deps, state and sibling modules
 */
export function createSidebarWorkspaceGroups(ctx) {
  const { getPreferredWorkspaceFolder, escapeHtml, state, showAllChatsBySidebarKey, chatFavorites } = ctx;
  const isWorkspaceCollapsed = (...args) => ctx.isWorkspaceCollapsed(...args);
  const isArchiveSectionOpen = (...args) => ctx.isArchiveSectionOpen(...args);
  const archiveCollapsedForChatId = (...args) => ctx.archiveCollapsedForChatId(...args);
  const workspaceModel = (...args) => ctx.workspaceModel(...args);
  const sidebarChatRowDeps = (...args) => ctx.sidebarChatRowDeps(...args);
  const registerSubchatGroupEntry = (...args) => ctx.registerSubchatGroupEntry(...args);
  const registerChatRowEntry = (...args) => ctx.registerChatRowEntry(...args);
  const isSearchActive = (...args) => ctx.isSearchActive(...args);
  const archivedCountForWorkspace = (...args) => ctx.archivedCountForWorkspace(...args);

  function resolveArchiveVirtualWindowForPass(sidebarKey, archiveTree) {
    const total = archiveTree.length;
    if (!total) {
      return { startIndex: 0, endIndex: 0, topSpacerPx: 0, bottomSpacerPx: 0 };
    }
    const stored = getSidebarArchiveVirtualWindow(sidebarKey);
    if (stored && stored.endIndex > stored.startIndex && stored.endIndex <= total) {
      return stored;
    }
    const maxMounted = computeSidebarArchiveMountedRowLimit(SIDEBAR_ARCHIVE_TEST_VIEWPORT_HEIGHT_PX);
    return selectArchiveVisibleWindow(
      total,
      0,
      SIDEBAR_ARCHIVE_TEST_VIEWPORT_HEIGHT_PX,
      null,
      { maxMounted },
    );
  }

  /**
   * What the archive pager reads for one group.
   *
   * @param {string} sidebarKey
   * @param {any} [workspace]
   */
  function archivePageScope(sidebarKey, workspace) {
    return {
      file: workspace?.workspaceFile || sidebarKey,
      folder: getPreferredWorkspaceFolder(sidebarKey),
      folderOnly: workspace?.isClone === true,
    };
  }

  function registerArchiveGroupEntry(sidebarKey, archivedChats, activeChatId, searching, hintCount = 0, workspace = null) {
    // Search reads the whole catalog and the flat view has day rows, so neither pages.
    const pager = !searching && workspace && workspace.isAllChats !== true ? ctx.archivePaging : null;
    let count = archivedChats.length || Number(hintCount) || 0;
    if (!count) return false;
    if (!shouldShowArchiveSection({ hidden: readSidebarHideArchiveFlag(), searching, archivedChats, activeChatId })) return false;
    const openSection = resolveArchiveSectionOpen({
      searching,
      userOpen: isArchiveSectionOpen(sidebarKey),
      archivedChats,
      activeChatId,
      collapsedForChatId: archiveCollapsedForChatId(sidebarKey),
    });
    const page = pager?.view(sidebarKey, archivePageScope(sidebarKey, workspace), openSection);
    // Until the last page arrives, the server count is larger than the loaded rows.
    if (page && !page.done) count = Math.max(archivedChats.length, Number(hintCount) || 0);
    const archiveTree = flattenChatsTree(archivedChats);
    if (openSection) {
      const virtualWindow = resolveArchiveVirtualWindowForPass(sidebarKey, archiveTree);
      measureFreezeSpan(
        'sidebar.archive.render',
        { sidebarKey, rows: virtualWindow.endIndex - virtualWindow.startIndex },
        () => {
          registerArchiveChatRowSlice(
            archiveTree,
            virtualWindow.startIndex,
            virtualWindow.endIndex,
            activeChatId,
            sidebarChatRowDeps(),
          );
          return '';
        },
      );
    }
    registerSidebarArchiveGroup(sidebarKey, {
      sidebarKey,
      openSection,
      count,
      activeChatId,
      paging: page ? {
        ...page,
        loadMore: () => pager.loadMore(sidebarKey),
        retry: () => pager.retry(sidebarKey),
      } : null,
      archiveTree: openSection ? /** @type {any[]} */ (archiveTree) : [],
      // The archive virtualiser re-registers its mounted slice with these deps
      // (`registerArchiveChatRowSliceDirect`), so they must be the full chat-row
      // deps — otherwise expanded archive rows lose their harness icon and actions.
      deps: sidebarChatRowDeps(),
    });
    return true;
  }

  /**
   * Day separators for a chronologically sorted list (see sidebarDateSeparators.js).
   *
   * @param {any} workspace
   * @param {any[]} items capped list items
   * @param {any[]} live every live chat of the workspace
   * @returns {Map<number, string>}
   */
  function planWorkspaceDateSeparators(workspace, items, live) {
    const mode = readSidebarSortMode(workspace.isAllChats === true ? 'all' : readViewMode());
    if (!sortModeHasDateSeparators(mode)) return new Map();
    const favoritesFirst = readSidebarFavoritesFirstFlag();
    // The sort runs on the unfiltered workspace chats, so in "updated" mode a root
    // is bumped by subchats the filters hide (delegation children, watcher chats).
    // Read the separator time from the same set, or the label contradicts the order.
    const sortedPool = typeof ctx.chatsForWorkspace === 'function' ? ctx.chatsForWorkspace(workspace) : null;
    return planDateSeparators(items, {
      readTime: createSortTimeReader(mode, Array.isArray(sortedPool) && sortedPool.length ? sortedPool : live),
      isFavoriteFirst: (chat) => favoritesFirst && Boolean(chatFavorites?.isFavorite?.(chat.id)),
    });
  }

  /**
   * The "Archived (n)" row of one day and, when unfolded, its chat rows.
   *
   * @returns {any[]}
   */
  function buildArchiveDayEntries(store, day, sidebarKey, activeChatId, liveItems, dayRowIds) {
    const open = store.isOpen(day);
    const loaded = open ? store.getLoaded(day) : null;
    /** @type {any[]} */
    const out = [{
      kind: 'archive-day',
      key: 'archive-day:' + sidebarKey + ':' + day,
      day,
      open,
      loading: open && !loaded,
      count: store.getDays()[day],
    }];
    if (!loaded) return out;
    const shownLive = new Set(liveItems.map((item) => item?.chat?.id));
    const byId = new Map(ctx.getChats().map((chat) => [chat.id, chat]));
    for (const id of loaded.ids) {
      const chat = byId.get(id);
      // A restored chat returns to the live part of the list on its own.
      if (!chat || !isChatArchived(chat) || shownLive.has(id)) continue;
      registerChatRowEntry(chat, activeChatId, { level: 0, archived: true });
      dayRowIds.add(id);
      out.push({ kind: 'chat', key: sidebarChatRepeatKey(id), chatId: id });
    }
    if (loaded.total > loaded.ids.length) {
      out.push({
        kind: 'archive-day-limit',
        key: 'archive-day-limit:' + sidebarKey + ':' + day,
        shown: loaded.ids.length,
        count: loaded.total,
      });
    }
    return out;
  }

  function registerWorkspaceGroupEntry(workspace, activeWorkspaceFile, activeWorkspaceFolder, activeChatId, chats, renderedIds) {
    const sidebarKey = workspace.sidebarKey || workspace.workspaceFile || '';
    const preferredFolder = getPreferredWorkspaceFolder(sidebarKey);
    const isActive =
      normalizePath(workspace.workspaceFile) === normalizePath(activeWorkspaceFile) &&
      normalizePath(preferredFolder) === normalizePath(activeWorkspaceFolder);
    const isCollapsed = !isSearchActive() && isWorkspaceCollapsed(sidebarKey);
    const searching = isSearchActive();
    const { live, archived, grouped, tree } = workspaceModel(workspace);
    const count = live.length;
    const serializeList = shouldSerializeWorkspaceChatList(isCollapsed, searching);
    const capped = capSidebarVisibleTreeChats(grouped.items, {
      limit: SIDEBAR_VISIBLE_CHAT_LIMIT,
      activeChatId,
      showAll: showAllChatsBySidebarKey.has(sidebarKey),
    });
    if (serializeList) {
      for (const group of grouped.groups) {
        state.settledGroupsByParent.set(group.parentId, group);
      }
      for (const item of capped.items) {
        if (item?.chat?.id) renderedIds.add(item.chat.id);
      }
      if (isArchiveSectionOpen(sidebarKey) || searching) {
        const archiveTree = flattenChatsTree(archived);
        const virtualWindow = resolveArchiveVirtualWindowForPass(sidebarKey, archiveTree);
        for (const id of archiveWindowChatIds(virtualWindow, archiveTree)) {
          renderedIds.add(id);
        }
      }
    }
    // Parent-row summary: only folded (collapsed) groups hide their children,
    // so only they need a badge telling the user where the subchats went.
    const collapsedSummariesByParent = new Map();
    for (const group of grouped.groups) {
      if (group.expanded === true) continue;
      collapsedSummariesByParent.set(
        group.parentId,
        formatSubchatParentBadge(group.summary, t),
      );
    }
    const parentTitleById = new Map(chats.map((chat) => [chat.id, chat.title]));
    // Build O(1) lookup maps once per workspace instead of O(N) scans per row.
    const treeById = new Map();
    const parentIdsWithSubchats = new Set();
    for (let i = 0; i < tree.length; i += 1) {
      const node = tree[i];
      const id = typeof node?.chat?.id === 'string' ? node.chat.id.trim() : '';
      if (id) treeById.set(id, node);
      if (node?.parentId) parentIdsWithSubchats.add(node.parentId);
    }
    const continuationLevelsFor = (item) => getAncestorContinuationLevels(item, tree, treeById);
    const workspaceMatchName = workspace.isAllChats === true ? '' : (workspace.name || workspace.workspaceFile || '');
    const activeSearchQuery = searching ? String(state.searchQuery || '') : '';
    /** @type {import('../sidebarWorkspaceModel.js').SidebarListEntry[]} */
    const listEntries = [];
    const hideSubagents = readSidebarHideSubagentsFlag();
    const dateSeparators = serializeList && count
      ? planWorkspaceDateSeparators(workspace, capped.items, live)
      : new Map();
    /** @type {Map<string, number>} */
    const separatorSeen = new Map();
    if (serializeList && count) {
      for (const [index, item] of /** @type {any[]} */ (capped.items).entries()) {
        if (dateSeparators.has(index)) {
          const bucket = dateSeparators.get(index) || '';
          // A manual drag order can repeat a day; keep repeat keys unique.
          const seen = separatorSeen.get(bucket) || 0;
          separatorSeen.set(bucket, seen + 1);
          listEntries.push({
            kind: 'date-separator',
            key: 'date:' + sidebarKey + ':' + (bucket || 'none') + (seen ? ':' + seen : ''),
            bucket,
            label: formatDateSeparatorLabel(bucket, { lang: getCurrentLang(), t }),
          });
        }
        if (item?.isGroup) {
          registerSubchatGroupEntry(
            item,
            sidebarKey,
            parentTitleById.get(item.parentId) || '',
            continuationLevelsFor(item),
          );
          listEntries.push({
            kind: 'subchat-group',
            key: sidebarSubchatGroupRepeatKey(item.parentId),
            parentId: item.parentId,
          });
          continue;
        }
        if (!item?.chat?.id) continue;
        const matchedFormerTitle = searching && typeof ctx.matchedFormerTitleForChat === 'function'
          ? ctx.matchedFormerTitleForChat(item.chat, workspaceMatchName)
          : '';
        registerChatRowEntry(item.chat, activeChatId, {
          level: item.level,
          isLastChild: item.isLastChild,
          parentId: item.parentId,
          archived: isChatArchived(item.chat),
          subchatSummary: collapsedSummariesByParent.get(item.chat.id) || null,
          continuationLevels: continuationLevelsFor(item),
          matchedFormerTitle,
          searchQuery: activeSearchQuery,
        });
        listEntries.push({
          kind: 'chat',
          key: sidebarChatRepeatKey(item.chat.id),
          chatId: item.chat.id,
        });
        if (!hideSubagents && !isChatArchived(item.chat)) {
          listEntries.push({ kind: 'native-subagents', key: `native:${item.chat.id}`, parentId: item.chat.id, level: item.level || 0,
            hasSubchats: parentIdsWithSubchats.has(item.chat.id) });
        }
      }
      if (capped.hidden > 0) {
        listEntries.push({
          kind: 'more',
          key: sidebarShowMoreRepeatKey(sidebarKey),
          sidebarKey,
          hiddenCount: capped.hidden,
        });
      }
    } else if (serializeList && !count && !(
      (archived.length || archivedCountForWorkspace(workspace))
      && shouldShowArchiveSection({ hidden: readSidebarHideArchiveFlag(), searching, archivedChats: archived, activeChatId })
    )) {
      listEntries.push({
        kind: 'empty',
        key: sidebarEmptyRepeatKey(sidebarKey),
      });
    }
    const archiveDays = serializeList && dateSeparators.size ? ctx.syncArchiveDays?.(workspace) : null;
    const dayRowIds = new Set();
    const mergedEntries = archiveDays
      ? mergeArchiveDayEntries(listEntries, Object.keys(archiveDays.getDays()), {
        buildSeparator: (day) => ({
          kind: 'date-separator',
          key: 'date:' + sidebarKey + ':' + day,
          bucket: day,
          label: formatDateSeparatorLabel(day, { lang: getCurrentLang(), t }),
        }),
        buildDay: (day) => buildArchiveDayEntries(archiveDays, day, sidebarKey, activeChatId, capped.items, dayRowIds),
      })
      : listEntries;
    for (const id of dayRowIds) renderedIds.add(id);
    const keptArchivedInLive = live.filter((chat) => isChatArchived(chat)).length;
    const archiveHint = Math.max(0, archivedCountForWorkspace(workspace) - keptArchivedInLive);
    // Day rows replace the bottom section, which stays only for an open archived
    // chat that none of the unfolded days shows.
    const coveredByDays = archiveDays
      && (dayRowIds.has(activeChatId) || !archived.some((chat) => chat?.id === activeChatId));
    if (serializeList && !coveredByDays && registerArchiveGroupEntry(
      sidebarKey,
      archived,
      activeChatId,
      searching,
      archiveHint,
      workspace,
    )) {
      mergedEntries.push({
        kind: 'archive',
        key: sidebarArchiveRepeatKey(sidebarKey),
        sidebarKey,
      });
    } else {
      // No section on screen: the pager stops refreshing this group.
      ctx.archivePaging?.hide(sidebarKey);
    }
    registerSidebarWorkspace(sidebarKey, {
      sidebarKey,
      workspace,
      isActive,
      isCollapsed,
      searching,
      serializeList,
      count,
      preferredFolder,
      autopilotBadge: getWorkspaceAutopilotBadge(workspace, preferredFolder),
      listEntries: mergedEntries,
      deps: { t, escapeHtml },
    });
    return !!sidebarKey;
  }

  return { resolveArchiveVirtualWindowForPass, archivePageScope, registerArchiveGroupEntry, registerWorkspaceGroupEntry, planWorkspaceDateSeparators };
}

/** Sidebar view construction: chat list actions, fork-parent edits and layout sync. */
import * as api from '../../core/api/index.js';
import {
  canPinChatToUrl,
  escapeHtml,
  expandSidebarWorkspaceSearchPool,
  getArchivedCounts,
  getActiveChatIdValue,
  getChatFavoritesStore,
  getChatListAgentStatePublic,
  getChatsList,
  getTerminalStateMetaPublic,
  notifySidebarSearchHydration,
  openNewChatModal,
  refreshRelatedChatHistoryLinks,
  refreshSidebarChatStates,
  requestArchiveChatConfirmed,
  requestArchiveSettledChats,
  requestDeleteChat,
  requestRestoreChat,
  selectChat,
  toggleChatUrlPinById,
  adoptArchiveCatalogChat,
  adoptArchiveDayRows,
  switchWorkspaceKeepingActiveChat,
} from '../../features/chat/index.js';
import { chatArchivePaging } from '../../features/chat/services/chatArchivePaging.js';
import { deriveWorkspaceKey } from '../../features/chat/chatMetadataIdbSchema.js';
import { createSidebarView } from '../../features/sidebar/sidebarView.js';
import { initSidebarContentMode } from '../../features/sidebar/sidebarContentMode.js';
import { initSidebarContentSearch } from '../../features/sidebar/sidebarContentSearch.js';
import { setSavedMessageOpener } from '../../features/bookmarks/bookmarkStore.js';
import { ensureSidebarTitleHistoryIndex } from '../../features/sidebar/sidebarTitleHistoryIndex.js';
import {
  configureSidebarLayoutSync,
  publishSidebarLayout,
} from '../../features/sidebar/sidebarLayoutSync.js';
import { initSidebarPrefsSync } from '../../features/sidebar/sidebarPrefsSync.js';
import { t } from '../../i18n/index.js';
import { wouldCreateChatParentCycle } from '../../../lib/chat-tree.js';
import { getActiveWorkspaceFileFromHeader, getActiveWorkspaceFolderFromHeader } from './headerLookups.js';
import { getSharedSpaNavigation } from './spaNavigationBridge.js';
import { crAlert, crConfirm } from '../../lib/crDialogs.js';

/**
 * @param {{
 *   getWorkspacesList: any,
 *   switchWorkspace: (workspaceFile: string, folder?: string) => unknown,
 *   getSidebarWorkspaceFolder: (sidebarKey: string) => string,
 * }} deps
 */
export function createSidebarWiring({ getWorkspacesList, switchWorkspace, getSidebarWorkspaceFolder }) {
  async function setChatForkParent(chatId, parentChatId) {
    const id = String(chatId || '').trim();
    if (!id) return;
    const chats = getChatsList();
    const chat = chats.find((entry) => entry.id === id);
    if (!chat) return;
    const nextParent = String(parentChatId || '').trim();
    if (nextParent && wouldCreateChatParentCycle(chats, id, nextParent)) return;
    const previousParent = typeof chat.forkParentChatId === 'string' ? chat.forkParentChatId.trim() : '';
    if (nextParent) chat.forkParentChatId = nextParent;
    else delete chat.forkParentChatId;
    sidebarView.forceRerender();
    try {
      const data = await api.patchChat(id, { forkParentChatId: nextParent || null });
      if (!data?.ok || !data.chat) {
        if (previousParent) chat.forkParentChatId = previousParent;
        else delete chat.forkParentChatId;
        sidebarView.forceRerender();
        return;
      }
      if (typeof data.chat.forkParentChatId === 'string' && data.chat.forkParentChatId.trim()) {
        chat.forkParentChatId = data.chat.forkParentChatId.trim();
      } else {
        delete chat.forkParentChatId;
      }
      sidebarView.forceRerender();
      refreshRelatedChatHistoryLinks(chat);
      if (chat.forkParentChatId) {
        refreshRelatedChatHistoryLinks(chats.find((entry) => entry.id === chat.forkParentChatId));
      }
    } catch (_) {
      if (previousParent) chat.forkParentChatId = previousParent;
      else delete chat.forkParentChatId;
      sidebarView.forceRerender();
    }
  }

  const sidebarView = createSidebarView({
    getWorkspaces: getWorkspacesList,
    getChats: getChatsList,
    getArchivedCounts,
    getActiveWorkspaceFile: getActiveWorkspaceFileFromHeader,
    getActiveWorkspaceFolder: getActiveWorkspaceFolderFromHeader,
    getActiveChatId: getActiveChatIdValue,
    selectChat,
    switchWorkspace: (workspaceFile, folder) => switchWorkspace(workspaceFile, folder),
    getPreferredWorkspaceFolder: (sidebarKey) => getSidebarWorkspaceFolder(sidebarKey),
    chatFavorites: getChatFavoritesStore(),
    resolveChatState: getChatListAgentStatePublic,
    getTerminalStateMeta: getTerminalStateMetaPublic,
    requestArchiveChat: requestArchiveChatConfirmed,
    requestRestoreChat,
    requestDeleteChat,
    onArchiveSettled: async (chatIds, { parentId } = {}) => {
      const count = Array.isArray(chatIds) ? chatIds.length : 0;
      if (!count) return false;
      const message = t('sidebar.archiveSettledConfirm', { count: String(count) });
      if (!(await crConfirm(message))) return false;
      let result = null;
      try {
        result = await requestArchiveSettledChats(chatIds);
      } catch (_) {
        result = null;
      }
      if (!result?.ok) {
        void crAlert(t('sidebar.archiveSettledFailed'));
        // Returning false keeps the group expanded so the user can retry instead of
        // the sidebar pretending the archive succeeded.
        return false;
      }
      // The sidebar clears its per-parent expansion after a confirmed archive.
      void parentId;
      return true;
    },
    requestNewChat: (workspaceContext) => openNewChatModal(workspaceContext),
    switchWorkspaceForChat: (workspaceFile, folder) => switchWorkspaceKeepingActiveChat(
      () => switchWorkspace(workspaceFile, folder),
    ),
    adoptSearchHit: adoptArchiveCatalogChat,
    requestArchiveDays: (params) => api.getChatArchiveDays(params),
    adoptArchiveRows: (rows) => {
      adoptArchiveDayRows(rows);
      chatArchivePaging.hold(rows.map((row) => row?.id));
    },
    archivePaging: chatArchivePaging,
    expandWorkspaceChatsForSearch: (workspace, list) => {
      const sidebarKey = workspace.sidebarKey || workspace.workspaceFile || '';
      const groupFolder = getSidebarWorkspaceFolder(sidebarKey);
      const workspaceKey = deriveWorkspaceKey({
        workspaceFile: workspace.workspaceFile || '',
        workspaceFolder: groupFolder || '',
      });
      return expandSidebarWorkspaceSearchPool(list, workspaceKey);
    },
    notifySidebarSearchActive: () => {
      notifySidebarSearchHydration();
      void ensureSidebarTitleHistoryIndex(() => api.getChatTitleHistoryIndex());
    },
    canPinChatToUrl,
    toggleChatUrlPinById,
    escapeHtml,
    openWorkspaceSettings: () => {
      sidebarView.close();
      void getSharedSpaNavigation()?.navigate(
        { panel: 'settings', settingsTab: 'workspace' },
        { explicit: true },
      );
    },
    refreshStates: refreshSidebarChatStates,
    setChatForkParent,
  });

  configureSidebarLayoutSync({
    readLocal: () => ({
      ...sidebarView.readLayoutSnapshot(),
      favoriteChatIds: getChatFavoritesStore().listFavorites(),
    }),
    apply: (layout) => {
      let needsRender = sidebarView.applyLayoutSnapshot(layout);
      if (Array.isArray(layout.favoriteChatIds)) {
        const before = getChatFavoritesStore().listFavorites().join('\0');
        getChatFavoritesStore().replaceFavorites(layout.favoriteChatIds);
        const after = getChatFavoritesStore().listFavorites().join('\0');
        if (before !== after) needsRender = true;
      }
      if (needsRender) sidebarView.scheduleUpdate();
    },
  });
  // Sort / filter prefs ride the same queue; arm them before hydrateSidebarLayout().
  initSidebarPrefsSync();
  getChatFavoritesStore().setChangeListener((ids) => {
    publishSidebarLayout({ favoriteChatIds: ids });
  });

  // Fractional display scaling can snap a 1px border to less than one CSS
  // pixel. Read the strip even when the sidebar is closed on mobile.
  function syncControlBorder() {
    const strip = document.getElementById('sidebar-content-modes')?.shadowRoot?.querySelector('.strip');
    if (!strip) return;
    const width = getComputedStyle(strip).borderTopWidth;
    if (parseFloat(width) > 0) document.documentElement.style.setProperty('--cr-rendered-border-width', width);
  }

  return {
    ...sidebarView,
    init() {
      sidebarView.init();
      initSidebarContentMode(sidebarView);
      customElements.whenDefined('cr-segmented-control').then(syncControlBorder);
      window.addEventListener('resize', syncControlBorder);
      setSavedMessageOpener((chatId, seq) => sidebarView.openChatAtSeq(chatId, seq));
      initSidebarContentSearch(sidebarView, {
        search: (queryString) => api.searchChatsIndex(queryString),
        status: () => api.getChatSearchIndexStatus(),
        rebuild: () => api.rebuildChatSearchIndex(),
        getWorkspace: () => ({
          workspaceFolder: getActiveWorkspaceFolderFromHeader() || '',
          workspaceFile: getActiveWorkspaceFileFromHeader() || '',
        }),
      });
    },
  };
}

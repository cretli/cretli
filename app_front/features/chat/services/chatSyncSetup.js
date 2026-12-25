/**
 * Chat list/history sync services started once at chat module load.
 */
import { isUiFreezeTraceActive } from '../../../lib/uiFreezeTrace.js';
import { appLogger } from '../../../core/logging/logger.js';
import { sharedState } from '../../../state/index.js';
import { initPushInboxResumeConsumer } from '../../pwa/pushInbox.js';
import { readSidebarSortMode } from '../../sidebar/sidebarListSort.js';
import { getUiFreezeMetrics } from '../../sidebar/sidebarRenderMetrics.js';
import { isSidebarArchiveSectionOpen } from '../../sidebar/sidebarVisibleChats.js';
import { initChatHistorySyncPoll } from '../chatHistorySyncPoll.js';
import { createChatListLiveSync } from '../chatListLiveSync.js';
import { initChatListResumeSync } from '../chatListResumeSync.js';
import { getChatBootListHydrationController } from '../chatLocalBootAsyncHydrate.js';
import { chatRuntime, chats } from '../state/chatRuntimeState.js';
import { chatShell } from '../state/chatShellState.js';
import { chatArchivePaging } from './chatArchivePaging.js';
import { handleServerTitleChanged } from '../views/chatSettingsModal.js';
import {
  chatListExplicitReloadGuard,
  consumePushInboxFromStore,
  syncSdkHistoryOnResume,
} from './chatHistorySync.js';
import { loadChatsFromServer, markChatSeenIfUnread } from './chatSelection.js';
import { renderChatList, scheduleChatListStateRefresh } from './chatSidebarState.js';

/**
 * Start the history poll, resume sync, push-inbox consumer and live list sync.
 * @param {{ chatView: any, getChatController: () => any }} deps
 */
export function initChatSyncServices({ chatView, getChatController }) {
  // The controller is created after this runs, so its methods are resolved on call.
  const chatController = {
    patchChatTitle: (...args) => getChatController().patchChatTitle(...args),
    patchChatReadState: (...args) => getChatController().patchChatReadState(...args),
  };
  initChatHistorySyncPoll({
    getChats: () => chats,
    getActiveChatId: () => chatRuntime.activeChatId,
    syncSdkHistoryOnResume,
    appLogger,
    getSdkRoomBusMode: () => chatShell.sdkRoomBusMode,
    hasOpenHarnessWs: () => chats.some((chat) => chat?.ws && chat.ws.readyState === 1),
    onPendingHistoryChange: (changedChats, meta) => {
      // Task 1.2: patch the open modal's pending badges in place. No renderChatList,
      // so a pending batch builds/writes no boot cache and refreshes no model labels,
      // and untouched rows keep their DOM identity. A closed modal is a no-op here.
      chatView.applyChatListPendingBadges(changedChats, meta);
    },
    onAgentStatesChange: (dirtyIds) => {
      scheduleChatListStateRefresh(dirtyIds);
    },
  });

  initChatListResumeSync({
    refresh: (query) => loadChatsFromServer(query),
  });

  initPushInboxResumeConsumer({ consume: consumePushInboxFromStore });

  chatShell.chatListLiveSyncApi = createChatListLiveSync({
    // Never re-download an archive: loaded archived rows survive a live load, and
    // each open section re-reads only its first page.
    refresh: (query) => {
      const loaded = loadChatsFromServer({ ...query, includeArchived: false });
      if (!query.includeArchived) return loaded;
      return Promise.resolve(loaded).then(() => chatArchivePaging.refreshOpen());
    },
    shouldIncludeArchived: () => isSidebarArchiveSectionOpen(),
    onTitleChanged: (chatId) => handleServerTitleChanged(chatId),
    // The title frame carries the new row content, so one chat is patched in place and the
    // list keeps its `GET /api/chats` for structural changes only.
    onTitlePatched: (chatId, title, titleSource) => (
      chatController.patchChatTitle(chatId, title, titleSource) === true
    ),
    // Read markers: one row is patched, then only its sidebar chip is repainted — except
    // in "updated" sort mode when a prompt or finished reply changed the chat's sort time.
    onReadPatched: (chatId, lastFinishedAt, lastSeenAt, autoArchivePostponedAt, lastPromptAt) => {
      const existing = chats.find((entry) => entry?.id === chatId);
      const prevChangedKey = existing ? `${existing.lastPromptAt || ''}\0${existing.lastFinishedAt || ''}` : '';
      if (chatController.patchChatReadState(chatId, lastFinishedAt, lastSeenAt, autoArchivePostponedAt, lastPromptAt) !== true) return false;
      const nextChangedKey = existing ? `${existing.lastPromptAt || ''}\0${existing.lastFinishedAt || ''}` : '';
      if (readSidebarSortMode() === 'updated' && prevChangedKey !== nextChangedKey) {
        renderChatList();
      } else {
        scheduleChatListStateRefresh([chatId]);
      }
      if (chatId === chatRuntime.activeChatId) markChatSeenIfUnread(chatId);
      return true;
    },
    onChatDeleted: (chatId) => chatArchivePaging.forget(chatId),
    onWatcherChanged: () => {
      sharedState.bumpWatcher();
    },
    // Requirement 4b: chatsChanged frames/sec split by reason. Guarded here at the
    // callsite; the seam defaults to a no-op so chatListLiveSync stays DOM-free.
    onChatsChangedFrame: (msg) => {
      if (isUiFreezeTraceActive()) {
        getUiFreezeMetrics()?.recordChatsChangedFrame({ reason: msg?.reason });
      }
    },
    shouldSuppressChatsChanged: (frame) => chatListExplicitReloadGuard.shouldSuppressChatsChanged(frame),
    onBeforeListReload: () => getChatBootListHydrationController().bumpListRevision(),
  });
}

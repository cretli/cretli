/** Chat selection and switching: select/switch, widget host selection, embed selection. */
import { isNativePreviewChat } from '../../native-subagents/nativeSubagentModel.js';
import { releaseViewContextRouteTarget, reportViewContextResourceConflict } from '../../../app/appShell/viewContextBridge.js';
import { isEmbedWidgetMode } from './newChatHarnessState.js';
import { isWidgetHostNavigationAvailable, requestWidgetHostUrl, consumePendingWidgetChatSelection, isSamePageUrl } from '../../../embed/widgetHostNavigation.js';
import { appLogger } from '../../../core/logging/logger.js';
import { chats, chatRuntime, removedChatIds } from '../state/chatRuntimeState.js';
import { resolveWorkspaceTargetForChat } from '../../sidebar/workspaceChatMatch.js';
import { applyVoiceWorkspaceSwitch } from './voiceWorkspaces.js';
import * as api from '../../../core/api/index.js';
import { afterChatFrame, probeStart } from '../chatPaint.js';
import { probeSync } from '../../../lib/perfProbe.js';
import { scheduleChatSendBarReserveSync } from '../chatSendBarLayout.js';
import { isSdkOpenTerminalHydrating } from '../sdkEventReplayGuard.js';
import { newChatModalState } from '../state/newChatModalState.js';
import { getChatWidgetPinnedUrl } from '../chatWidgetPin.js';
import { createEmbedChatRecordOnly, requestWidgetChatBinding, resolveChatSelectionForCurrentHostPage, syncWidgetPinUrlUi } from './chatWidgetPin.js';
import { retainMountedChatPanes, waitForEmbedBootReady } from './chatLifecycle.js';
import { getChatsList, notifySidebarSelectionOnly } from './chatSidebarHooks.js';
import { getChatsForCurrentWorkspace, getWorkspaceContextForChat } from './chatWorkspaceContext.js';
import { renderChatList, renderChatTerminalState, scheduleChatListStateRefresh } from './chatSidebarState.js';
import { applyPinnedChatModeUi, syncChatTodoChip } from './chatComposer.js';
import { checkChatResumeAdvice } from './chatResumeAdvice.js';
import { syncArchiveMenuUi, syncArchivedChatSendUi } from './chatDeleteArchive.js';
import { syncChatSdkModeUi } from './chatSdkMode.js';
import { syncSdkHistoryOnResume } from './chatHistorySync.js';
import { chatShell } from '../state/chatShellState.js';
import { chatHost } from './chatHost.js';
import { createChatByIdOpener, createRouteChatOpener, createWidgetHostChatOpener } from '../openChatById.js';
import { loadArchivedChatById } from './chatArchiveRead.js';
import { crAlert } from '../../../lib/crDialogs.js';
import { t } from '../../../i18n/index.js';
import { rememberSelectedLocalChat, startLocalChatSync } from './chatLocalCreate.js';
import { readEmbedChatMode, setEmbedNoChatState } from '../views/embedNoChatState.js';

/**
 * @param {string} id
 * @param {{ byUser?: boolean }} [options] byUser marks an explicit operator
 *   choice (sidebar, chat list, notification, voice). It retires a deep-link
 *   ws/folder target first, so a chat from another workspace opens and switches
 *   the tab instead of being silently refused as a link conflict. Route
 *   restores and list refreshes leave it unset and keep the ownership check.
 */
export function selectChat(id, options = {}) {
  if (options.byUser !== true && isNativePreviewChat({ id })) { void selectNativeSubagentParent(id); return; }
  if (options?.byUser === true) {
    chatRuntime.userSelectionCount += 1;
    releaseViewContextRouteTarget();
    const url = new URL(window.location.href);
    if (url.searchParams.has('subagent')) { url.searchParams.delete('subagent'); window.history.replaceState(window.history.state, '', url); }
  }
  if (chatShell.pinnedChatSelectionGuard) {
    performSelectChat(id);
    return;
  }

  if (!isEmbedWidgetMode() || !isWidgetHostNavigationAvailable()) {
    performSelectChat(id);
    return;
  }

  chatShell.pinnedChatSelectionGuard = true;
  void resolveChatSelectionForCurrentHostPage(id)
    .then((resolvedId) => {
      chatShell.pinnedChatSelectionGuard = false;
      if (!resolvedId) return;
      performSelectChat(resolvedId);
    })
    .catch((error) => {
      chatShell.pinnedChatSelectionGuard = false;
      appLogger.log('widget-pin-url', 'resolve selection failed', String(error));
      performSelectChat(id);
    });
}

/** Widget host → iframe selection without host-page navigation side effects. */
export async function selectChatFromWidgetHost(chatId) {
  const normalizedId = String(chatId || '').trim();
  if (!normalizedId) return;
  setForcedEmbedChatId(normalizedId);
  await widgetHostChatOpener.open(normalizedId);
}

/** An open link must not count a list loaded a moment ago as fresh: the chat may be newer. */
const loadNewestLiveChats = () => loadChatsFromServer({ skipAutoSelect: true, forceRefresh: true });

const widgetHostChatOpener = createWidgetHostChatOpener({
  isListed: (chatId) => getChatsList().some((chat) => chat.id === chatId),
  getActiveChatId: () => chatRuntime.activeChatId,
  getSelectionCount: () => chatRuntime.selectionCount,
  loadHostPageChats: async () => {
    await waitForEmbedBootReady();
    let pinnedTo = '';
    if (isWidgetHostNavigationAvailable()) {
      try {
        const current = await requestWidgetHostUrl();
        pinnedTo = typeof current?.url === 'string' ? current.url.trim() : '';
      } catch {
        // Host URL unavailable — load the default chat list.
      }
    }
    await loadChatsFromServer({ pinnedTo: pinnedTo || undefined, skipAutoSelect: true });
  },
  loadById: loadArchivedChatById,
  loadLiveChats: loadNewestLiveChats,
  select: (chatId) => performSelectChat(chatId),
  getRequested: () => chatShell.forcedEmbedChatId,
  clearRequested: () => { chatShell.forcedEmbedChatId = null; },
});

const chatByIdOpener = createChatByIdOpener({
  getChats: () => chats,
  getActiveChatId: () => chatRuntime.activeChatId,
  adoptArchived: (chatId) => adoptArchiveCatalogChat(chatId),
  loadById: loadArchivedChatById,
  loadLiveChats: loadNewestLiveChats,
  onMissing: () => { void crAlert(t('chat.openChatMissing')); },
});

/**
 * Open a chat that a link names only by id, archived ones included.
 *
 * @param {string} chatId
 * @param {() => void} [select] replaces the plain user selection
 * @returns {boolean | Promise<boolean>}
 */
export function openChatById(chatId, select) {
  return chatByIdOpener(chatId, select || (() => selectChat(chatId, { byUser: true })));
}

/** Open the chat named in the page address, archived ones included. */
export const openChatFromRoute = createRouteChatOpener({
  isListed: (chatId) => chats.some((chat) => chat.id === chatId),
  isUnconfirmed: (chatId) => chats.some((chat) => chat.id === chatId && chat._fromBootCache === true && !chat._localCreate),
  getActiveChatId: () => chatRuntime.activeChatId,
  getUserSelectionCount: () => chatRuntime.userSelectionCount,
  loadList: () => loadChatsFromServer({ skipAutoSelect: true }),
  loadById: loadArchivedChatById,
  loadLiveChats: loadNewestLiveChats,
  select: (chatId) => selectChat(chatId),
});

/**
 * Switch to the chat from a PWA notification click without reloading the SPA.
 * The service worker posts this after focusing the existing window.
 *
 * @param {{ chatId?: string, url?: string }} message
 */
export function openChatFromNotification(message) {
  const chatId = String(message?.chatId || '').trim();
  if (!chatId) return;
  void openChatById(chatId, () => {
    selectChat(chatId, { byUser: true });
    chatHost.chatTransport.scheduleResumeActiveChat('notification', false);
  });
}

/**
 * The workspace a chat effectively opens in, for the link ownership check.
 * Uses the same mapping as `alignActiveWorkspaceWithChat`: a folder-only chat
 * resolves its `.code-workspace` from the catalog, and a legacy chat that saved
 * the directory holding the workspace files maps to the configured project
 * folder. Comparing the raw record instead reported a false conflict as soon as
 * a route restore re-selected a chat the view had already been aligned to.
 *
 * @param {object} chat
 * @returns {object} row for `reportViewContextResourceConflict`
 */
function chatOwnershipRow(chat) {
  const target = resolveWorkspaceTargetForChat(
    chat,
    null,
    chatShell.listWorkspaceContextsForChat(),
    chatShell.getPreferredWorkspaceFolderForChat,
  );
  if (!target) return chat;
  return { id: chat.id, workspaceFile: target.workspaceFile, workspaceFolder: target.workspaceFolder };
}

/**
 * Active workspace follows the chat being opened. A chat that only stores
 * `workspaceFolder` (pinned watcher chats) is matched against the loaded catalog.
 * The following list refresh must not replace this selection.
 *
 * @param {object | null | undefined} chat
 */
export function alignActiveWorkspaceWithChat(chat) {
  if (!chat || isEmbedWidgetMode()) return;
  const target = resolveWorkspaceTargetForChat(
    chat,
    getWorkspaceContextForChat(),
    chatShell.listWorkspaceContextsForChat(),
    chatShell.getPreferredWorkspaceFolderForChat,
  );
  if (!target) return;
  // A chat opened while the link pins ws/folder must belong to that scope;
  // report a conflict and keep the linked context — no local or global switch.
  const ownership = reportViewContextResourceConflict('chat', chatOwnershipRow(chat));
  if (!ownership.ok) return;
  chatShell.workspaceRefreshPreserveDepth += 1;
  Promise.resolve(applyVoiceWorkspaceSwitch(target.workspaceFile, target.workspaceFolder))
    .finally(() => {
      chatShell.workspaceRefreshPreserveDepth = Math.max(0, chatShell.workspaceRefreshPreserveDepth - 1);
    });
}

/**
 * The user is looking at this chat: its latest finished run counts as read. The local row is
 * stamped first so the green check turns grey without waiting for the server round trip; the
 * server frame then confirms it (and carries it to the user's other devices).
 *
 * @param {string} chatId
 */
export function markChatSeenIfUnread(chatId) {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  const chat = chats.find((entry) => entry.id === chatId);
  if (!chat || chat._localCreate || !chat.lastFinishedAt) return;
  if (chat.lastSeenAt && chat.lastSeenAt >= chat.lastFinishedAt) return;
  chat.lastSeenAt = new Date().toISOString();
  scheduleChatListStateRefresh([chatId]);
  void api.postChatSeen(chatId).catch(() => {});
}

/** Keep in sync with `CHAT_OPEN_STAMP_MIN_MS` in lib/routes/chats-routes.js. */
const CHAT_OPEN_STAMP_MIN_MS = 60_000;

/**
 * The user entered this chat: read its result and restart the auto-archive idle window, even
 * when nothing was unread. Quick switching between chats is limited to one stamp a minute.
 *
 * @param {string} chatId
 */
export function markChatOpened(chatId) {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  const chat = /** @type {Record<string, any> | undefined} */ (chats.find((entry) => entry.id === chatId));
  if (!chat || chat._localCreate) return;
  const unread = Boolean(chat.lastFinishedAt) && !(chat.lastSeenAt && chat.lastSeenAt >= chat.lastFinishedAt);
  if (!unread && Date.now() - Date.parse(chat.lastSeenAt || '') < CHAT_OPEN_STAMP_MIN_MS) return;
  chat.lastSeenAt = new Date().toISOString();
  scheduleChatListStateRefresh([chatId]);
  void api.postChatSeen(chatId, { opened: true }).catch(() => {});
}

export function performSelectChat(id) {
  probeSync('chat.switch', () => performSelectChatBody(id));
}

export function performSelectChatBody(id) {
  const chat = chats.find((c) => c.id === id);
  if (chat?._nativePreviewOnly) {
    chat._nativePreviewOnly = false;
    if (chat.pane?.dataset.nativePreview === 'true') { chat.pane.remove(); chat.pane = null; }
  }
  if (chat) {
    const ownership = reportViewContextResourceConflict('chat', chatOwnershipRow(chat));
    if (!ownership.ok) return;
  }
  chatRuntime.selectionCount += 1;
  if (chat) setEmbedNoChatState(false);
  const reselectingActive = chatRuntime.activeChatId === id;
  const mountedStream = !reselectingActive && chat?.pane?.isConnected
    ? chat.pane.querySelector?.('.sdk-rich-stream') : null;
  if (mountedStream?.firstElementChild) {
    afterChatFrame(mountedStream, probeStart('chat.history.returnFrame'));
  }
  const prevActiveChatId = chatRuntime.activeChatId;
  const previousChat = chats.find((entry) => entry.id === prevActiveChatId);
  if (previousChat?._sdkRichView) {
    previousChat._chatViewportSnapshot = previousChat._sdkRichView.getViewportSnapshot?.();
  }
  retainMountedChatPanes(id);
  chats.forEach((c) => {
    c.pane?._sendBar?.closeSendMenu?.();
    if (c.id === id) return;
    chatRuntime.chatDiagnosticsApi.stopChatContextUsageSync(c);
  });
  chatHost.recordChatLastUsed(id);
  chatHost.recordChatActivity(id);
  notifySidebarSelectionOnly();
  chatHost.chatController.selectChat(id);
  // `activeChatId` just moved, so `chatExpectsLiveSocket` changed for BOTH the previous
  // and the newly active row. With the full `*` gone, neither repaints itself.
  scheduleChatListStateRefresh([prevActiveChatId, id]);
  markChatOpened(id);
  scheduleChatSendBarReserveSync();
  if (chat?._serverRunState?.state === 'waiting' && chat._serverRunState.delegationId) {
    void api.postDelegationAck(chat._serverRunState.delegationId, { reason: 'open_child' }).then((res) => {
      if (!res?.ok || !res.delegation) return;
      chat._serverRunState = {
        ...chat._serverRunState,
        attention: false,
        state: chat._serverRunState.state === 'waiting' ? 'idle' : chat._serverRunState.state,
      };
      scheduleChatListStateRefresh([chat.id]);
    }).catch(() => {});
  }
  rememberSelectedLocalChat(chat);
  if (chat) chatHost.openTerminal(chat);
  // A chat that is still being created has nothing on the server to read or sync.
  if (chat?._localCreate) {
    alignActiveWorkspaceWithChat(chat);
    notifySidebarSelectionOnly();
    return;
  }
  if (chat) alignActiveWorkspaceWithChat(chat);
  if (chat) syncChatTodoChip(chat);
  if (chat) void checkChatResumeAdvice(chat);
  if (chat) {
    requestWidgetChatBinding(chat);
    syncWidgetPinUrlUi(chat);
    syncArchiveMenuUi(chat);
    syncChatSdkModeUi(chat);
    renderChatTerminalState(chat);
    applyPinnedChatModeUi(chat);
    syncArchivedChatSendUi(chat);
    chatRuntime.chatDiagnosticsApi.startChatContextUsageSync(chat);
    if (chat._sdkRichView && !reselectingActive) {
      setTimeout(() => {
        if (chatRuntime.activeChatId !== id) return;
        const view = chat._sdkRichView;
        if (chat._chatViewportSnapshot && view?.restoreViewportSnapshot) {
          view.restoreViewportSnapshot(chat._chatViewportSnapshot);
          return;
        }
        if (typeof view?.restoreViewportAfterShow === 'function') view.restoreViewportAfterShow();
        else view?.scrollToBottom();
      }, 50);
      if (!chat._sdkHistoryHydrating && !isSdkOpenTerminalHydrating(chat)) {
        void syncSdkHistoryOnResume(chat, { reason: 'selectChat' }).catch((err) => {
          appLogger.log('chat-sync', 'selectChat catch-up failed', {
            chatId: chat.id,
            error: String(err?.message || err),
          });
        });
      }
    }
  }
  notifySidebarSelectionOnly();
}

export function loadWorkspaces() {
  return chatHost.chatController.loadWorkspaces().then(() => {
    newChatModalState.chatNewModelDropdownApi?.refresh?.();
  });
}

export function loadChatsFromServer(query = {}) {
  // Before the request, so queued chats show up even while the list is slow.
  startLocalChatSync();
  return chatHost.chatController.loadChatsFromServer(query).then(() => {
    startLocalChatSync();
    if (removedChatIds.size === 0) return;
    let didRemove = false;
    for (let i = chats.length - 1; i >= 0; i -= 1) {
      if (!removedChatIds.has(chats[i].id)) continue;
      chats.splice(i, 1);
      didRemove = true;
    }
    if (didRemove) renderChatList();
  });
}

export function getArchivedCounts() {
  return chatHost.chatController.getArchivedCounts();
}

/**
 * Sidebar search: read archived rows into the search catalog, not the runtime list.
 */
export function notifySidebarSearchHydration() {
  void chatHost.chatArchiveCatalog.ensureIdbArchivedRows();
  void chatHost.chatArchiveCatalog.refreshSearchCatalog();
}

/**
 * @param {string} chatId
 * @returns {object | null}
 */
export function adoptArchiveCatalogChat(chatId) {
  return chatHost.chatArchiveCatalog.adoptCatalogRow(chatId);
}

/**
 * Archived rows of an unfolded sidebar day join the runtime list, so opening,
 * restoring and deleting them works like on any other row.
 *
 * @param {any[]} rows
 */
export function adoptArchiveDayRows(rows) {
  const chats = getChatsList();
  const known = new Set(chats.map((chat) => chat.id));
  for (const row of rows) {
    if (row?.id && !known.has(row.id)) chats.push({ ...row, _fromArchiveCatalog: true });
  }
}

/**
 * Sidebar row click: the workspace moves first, and the refresh it triggers must not
 * auto-select another chat there before the clicked one opens.
 *
 * @template T
 * @param {() => T | Promise<T>} switchWorkspace
 * @returns {Promise<T>}
 */
export function switchWorkspaceKeepingActiveChat(switchWorkspace) {
  chatShell.workspaceRefreshPreserveDepth += 1;
  return new Promise((resolve) => resolve(switchWorkspace())).finally(() => {
    chatShell.workspaceRefreshPreserveDepth = Math.max(0, chatShell.workspaceRefreshPreserveDepth - 1);
  });
}

/**
 * @param {object[]} workspaceChats
 * @param {string} workspaceKey
 * @returns {object[]}
 */
export function expandSidebarWorkspaceSearchPool(workspaceChats, workspaceKey) {
  return chatHost.chatArchiveCatalog.buildSearchPoolForWorkspace(workspaceChats, workspaceKey);
}

/**
 * @param {string | null | undefined} chatId
 */
export function setForcedEmbedChatId(chatId) {
  const normalized = String(chatId || '').trim();
  chatShell.forcedEmbedChatId = normalized || null;
}

export function findFirstUnpinnedChat(chatList) {
  if (!Array.isArray(chatList)) return null;
  return chatList.find((chat) => !getChatWidgetPinnedUrl(chat)) || null;
}

/**
 * @param {Array<object>} existing
 * @returns {Promise<{ chatId: string|null, skipPinnedNavigation: boolean, shouldCreate: boolean, pinnedTo?: string, noPinnedForPage?: boolean }>}
 */
export async function resolveEmbedChatSelectionId(existing) {
  const pendingChatId = consumePendingWidgetChatSelection();
  if (pendingChatId && existing.some((chat) => chat.id === pendingChatId)) {
    return { chatId: pendingChatId, skipPinnedNavigation: true, shouldCreate: false };
  }

  let currentUrl = '';
  if (isWidgetHostNavigationAvailable()) {
    try {
      const current = await requestWidgetHostUrl();
      currentUrl = typeof current?.url === 'string' ? current.url.trim() : '';
    } catch {
      // Host URL unavailable — fall back below.
    }
  }

  if (currentUrl) {
    const lookup = await api.getChats({ pinnedTo: currentUrl });
    const urlMatched = lookup?.linkedChat?.id
      ? lookup.linkedChat
      : existing.find((chat) => {
        const pinnedUrl = getChatWidgetPinnedUrl(chat);
        return pinnedUrl && isSamePageUrl(pinnedUrl, currentUrl);
      });
    if (urlMatched?.id) {
      appLogger.log('widget-plus', 'embed resolve: pinned match', {
        chatId: urlMatched.id.slice(0, 8),
        currentUrl,
      });
      return {
        chatId: urlMatched.id,
        skipPinnedNavigation: true,
        shouldCreate: false,
        pinnedTo: currentUrl,
      };
    }
    // Host page has no pinned chat yet — use "+" to create one; do not reuse unpinned chats.
    appLogger.log('widget-plus', 'embed resolve: no pin for page — waiting for +', { currentUrl });
    return {
      chatId: null,
      skipPinnedNavigation: true,
      shouldCreate: false,
      pinnedTo: currentUrl,
      noPinnedForPage: true,
    };
  }

  if (isWidgetHostNavigationAvailable()) {
    return { chatId: null, skipPinnedNavigation: true, shouldCreate: false };
  }

  const unpinned = findFirstUnpinnedChat(existing);
  if (unpinned?.id) {
    return { chatId: unpinned.id, skipPinnedNavigation: true, shouldCreate: false };
  }

  if (existing.length === 0) {
    return { chatId: null, skipPinnedNavigation: true, shouldCreate: true };
  }

  return { chatId: null, skipPinnedNavigation: true, shouldCreate: true };
}

const activeChat = () => getChatsList().find((chat) => chat.id === chatRuntime.activeChatId) || null;

/**
 * A chat picked before an await may be gone by now; selecting an unknown id would close the
 * current panel and open nothing.
 *
 * @param {string} chatId
 */
function selectListedChat(chatId) {
  const chat = getChatsList().find((entry) => entry.id === chatId) || null;
  if (chat) performSelectChat(chatId);
  return chat;
}

/**
 * @param {Array<object>} existing
 * @param {number} since host decisions known when the caller started; a later one wins
 */
export async function applyEmbedChatSelection(existing, since) {
  if (await widgetHostChatOpener.settleRequested(since)) {
    // The chat remembered for this page load is outdated now; the next sync must not open it.
    consumePendingWidgetChatSelection();
    return activeChat();
  }
  const resolved = await resolveEmbedChatSelectionId(existing);
  // Host plus/select may win while this async resolution was in flight.
  if (await widgetHostChatOpener.settleRequested(since)) return activeChat();
  if (resolved?.noPinnedForPage) {
    // The user chose the general workspace chat before: open it on every page
    // that has no chat of its own.
    if (readEmbedChatMode() === 'general') return openEmbedGeneralChat(since);
    // Otherwise there is nothing to connect to until the user picks a mode.
    setEmbedNoChatState(true);
    return null;
  }
  // These loads name no preferred chat: that would move the active id without opening the chat.
  if (resolved?.pinnedTo) {
    await loadChatsFromServer({
      pinnedTo: resolved.pinnedTo,
      skipAutoSelect: true,
    });
  }
  if (await widgetHostChatOpener.settleRequested(since)) return activeChat();
  if (resolved?.shouldCreate) {
    const chat = await createEmbedChatRecordOnly();
    if (await widgetHostChatOpener.settleRequested(since)) return activeChat();
    return chat ? selectListedChat(chat.id) : null;
  }
  const preferredId = resolved?.chatId || null;
  if (!preferredId) return null;
  if (!getChatsList().some((chat) => chat.id === preferredId)) {
    await loadChatsFromServer({
      skipAutoSelect: true,
      pinnedTo: resolved.pinnedTo || undefined,
    });
  }
  if (await widgetHostChatOpener.settleRequested(since)) return activeChat();
  return selectListedChat(preferredId);
}

/**
 * General widget chat: one unpinned chat shared by the whole workspace, used on
 * pages without a chat pinned to their URL. Reuses the first unpinned chat or
 * creates one.
 *
 * @param {number} [since] set when a page sync opens it: a host decision made after that wins.
 *   Without it the user asked for this chat.
 */
export async function openEmbedGeneralChat(since) {
  await loadChatsFromServer({ skipAutoSelect: true });
  let chat = findFirstUnpinnedChat(getChatsForCurrentWorkspace());
  if (!chat) chat = await createEmbedChatRecordOnly();
  if (since !== undefined && await widgetHostChatOpener.settleRequested(since)) return activeChat();
  if (!chat?.id) {
    setEmbedNoChatState(true);
    return null;
  }
  return selectListedChat(chat.id);
}

export function ensureEmbedChat() {
  const existing = getChatsForCurrentWorkspace();
  // Runs once at boot: a chat the host opened before this point stays.
  return applyEmbedChatSelection(existing, 0);
}

/**
 * Re-selects embed chat for the current host page URL (after in-app navigation).
 */
export function syncEmbedChatToHostPage() {
  const since = widgetHostChatOpener.decisionCount();
  let pinnedTo = '';
  if (isWidgetHostNavigationAvailable()) {
    return requestWidgetHostUrl()
      .then((current) => {
        pinnedTo = typeof current?.url === 'string' ? current.url.trim() : '';
        return loadChatsFromServer(pinnedTo ? { pinnedTo } : {});
      })
      .catch(() => loadChatsFromServer())
      .then(() => applyEmbedChatSelection(getChatsForCurrentWorkspace(), since));
  }
  return loadChatsFromServer().then(() => applyEmbedChatSelection(getChatsForCurrentWorkspace(), since));
}

/** Select/load the real parent for a native preview without opening a harness connection. */
export async function selectNativeSubagentParent(id) {
  if (!chats.some((chat) => chat.id === id)) await loadChatsFromServer({ preferChatId: id, skipAutoSelect: true });
  if (!isNativePreviewChat({ id })) return;
  const chat = chats.find((candidate) => candidate.id === id);
  if (!chat || !reportViewContextResourceConflict('chat', chatOwnershipRow(chat)).ok) return;
  chat._nativePreviewOnly = true;
  chatHost.chatController.selectChat(id);
  alignActiveWorkspaceWithChat(chat);
  notifySidebarSelectionOnly();
}

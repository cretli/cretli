/**
 * Sidebar listing workspaces and chats. It replaces the chat switcher dropdown as
 * the primary UI, while the dropdown stays available as a fallback.
 * The drawer slides in from the left via the header menu icon.
 *
 * The closure is a thin composition root: state lives in `state/`, rendering,
 * patching, events and gestures live in `views/` as factories sharing one `ctx`.
 */

import { createArchiveDaysStore } from './sidebarArchiveDays.js';
import { installPerfProbe } from '../../lib/perfProbe.js';
import { sharedState } from '../../state/index.js';
import { readChatOrder } from './sidebarChatOrder.js';
import { readSidebarSortMode, readSidebarOnlyFavoritesFlag, SIDEBAR_FAVORITES_FIRST_KEY, SIDEBAR_ONLY_FAVORITES_KEY, SIDEBAR_SORT_MODE_KEY, SIDEBAR_SORT_MODE_ALL_KEY } from './sidebarListSort.js';
import { isChatInActiveUse, readSidebarHideArchiveFlag, readSidebarOnlyActiveWorkspaceFlag, readSidebarOnlyLiveChatsFlag, readSidebarOnlyWorktreeFlag, readSidebarRecentUseWindowMinutes, SIDEBAR_ONLY_ACTIVE_WORKSPACE_KEY, SIDEBAR_ONLY_LIVE_CHATS_KEY, SIDEBAR_RECENT_USE_WINDOW_KEY, SIDEBAR_HIDE_ARCHIVE_KEY } from './sidebarOnlyActiveFilter.js';
import { readSidebarHideWatcherChatsFlag, readSidebarOnlyManualChatsFlag, SIDEBAR_HIDE_WATCHER_CHATS_KEY } from './sidebarWatcherChat.js';
import { SIDEBAR_HIDE_DELEGATION_SUBCHATS_KEY, SIDEBAR_HIDE_SUBAGENTS_KEY } from './sidebarHideSubagents.js';
import {
  refreshWorkspaceWatcherRuntimeControl,
} from './workspaceWatcherToggle.js';
import { createRafDebouncer } from '../chat/chatListStateRefresh.js';
import { hasLiveHarnessWork, resolveFinishedReadMeta } from '../chat/chatStatusMeta.js';
import { getChatActivityAt } from '../chat/chatStore.js';
import { t } from '../../i18n/index.js';
import { ALL_CHATS_KEY } from './sidebarWorkspaceMarker.js';
import '../../components/ui/cr-segmented-control.js';
import { getUiFreezeCounters } from '../../lib/uiFreezeCounters.js';
import { createSidebarSearchService } from './services/sidebarSearchService.js';
import { subscribeSidebarTitleHistoryIndex } from './sidebarTitleHistoryIndex.js';
import { readChatSearchInputValue } from './sidebarChatSearchState.js';
import { revealChatHistorySeq } from '../chat/history/revealHistorySeq.js';
import {
  SIDEBAR_HIDDEN_WORKSPACES_KEY,
  readOpenFlag,
  readViewMode,
  writeViewMode,
  readViewTab,
  invalidateViewModeCache,
  readPinFlag,
  normalizePath,
} from './state/sidebarPersistence.js';
import { createSidebarLayoutState } from './state/sidebarLayoutState.js';
import { isSidebarLayoutApplyingRemote } from './sidebarLayoutSync.js';
import { SIDEBAR_PREFS_APPLIED_EVENT } from './sidebarPrefsSync.js';
import { createSidebarRenderPass } from './state/sidebarRenderPass.js';
import { createSidebarChrome } from './views/sidebarChrome.js';
import { createSidebarChatRows } from './views/sidebarChatRows.js';
import { createSidebarWorkspaceGroups } from './views/sidebarWorkspaceGroups.js';
import { createSidebarPinnedSection } from './views/sidebarPinnedSection.js';
import { createSidebarSignature } from './views/sidebarSignature.js';
import { createSidebarPatch } from './views/sidebarPatch.js';
import { createSidebarRender } from './views/sidebarRender.js';
import { createSidebarBodyEvents } from './views/sidebarBodyEvents.js';
import { createSidebarGestures } from './views/sidebarGestures.js';
import './cr-sidebar-chat-row.js';
import './cr-sidebar-workspace.js';

export { resolveSidebarHarnessIcon } from './views/sidebarHarnessIcon.js';
export { planWorkspaceRebuild } from './views/sidebarRebuildPlan.js';

/** Chats expanded with the sidebar's show-more control. */
const showAllChatsBySidebarKey = new Set();

/**
 * Parse one trusted sidebar markup string (the pinned watcher section; every
 * dynamic value in it is escaped by the caller) into an element. This is the
 * only markup sink left in the sidebar and stays here, in a file whose
 * innerHTML baseline is tracked by the size ratchet.
 * @param {string} html
 * @returns {Element|null}
 */
function parseSidebarMarkup(html) {
  const template = document.createElement('template');
  template.innerHTML = String(html || '').trim();
  return template.content.firstElementChild;
}

export function createSidebarView(deps) {
  installPerfProbe();
  const {
    getWorkspaces,
    getChats,
    getArchivedCounts = () => ({}),
    getActiveWorkspaceFile,
    getActiveWorkspaceFolder = () => '',
    getActiveChatId,
    selectChat,
    switchWorkspace,
    getPreferredWorkspaceFolder = () => '',
    chatFavorites,
    resolveChatState,
    getTerminalStateMeta,
    requestArchiveChat,
    requestRestoreChat,
    requestDeleteChat = () => {},
    requestNewChat = () => {},
    archivePaging = null,
    requestArchiveDays = null,
    adoptArchiveRows = () => {},
    switchWorkspaceForChat = null,
    adoptSearchHit = null,
    expandWorkspaceChatsForSearch = null,
    notifySidebarSearchActive = null,
    canPinChatToUrl = () => false,
    toggleChatUrlPinById = async () => {},
    escapeHtml,
    openWorkspaceSettings = () => {},
    refreshStates = () => {},
    setChatForkParent = async () => {},
    onArchiveSettled = null,
    isMobileViewport = () =>
      typeof window !== 'undefined' && window.matchMedia
        ? window.matchMedia('(max-width: 768px)').matches
        : false,
  } = deps;

  /**
   * Mutable closure state shared by the view modules (they read and write it
   * through this object so a module never captures a stale copy).
   */
  const state = {
    open: readOpenFlag(),
    pinned: readPinFlag(),
    lastRenderSignature: '',
    /** Active chat id the mounted rows were last painted for; null until the first full pass. */
    lastPatchedActiveChatId: null,
    /** Live-chats filter key of the last full pass; a difference means rows must change. */
    lastLiveFilterKey: '',
    /** Workspaces whose chat list hit the visible-row cap in the last membership scan. */
    lastPassCappedWorkspaces: 0,
    /** Chats inside the first `limit` rows of every workspace (visible without active-chat protection). */
    lastNaturalVisibleIds: new Set(),
    /** Skeleton signature (row-only fields blanked) that produced lastRenderSignature. */
    lastSkeletonSignature: null,
    /** Previous NAMED signature segments, held only while the trace flag is on. */
    lastRenderSigParts: null,
    /**
     * Per-pass workspace-tree cache. A single render/update pass computes each
     * workspace's archive-split + flat tree + settled-subchat grouping EXACTLY once
     * and shares the result across the signature, the rendered-id set and the HTML
     * build. Reset at the start of every pass.
     * @type {{ activeChatId: string, searching: boolean, map: Map<string, object> } | null}
     */
    renderPass: null,
    /** HTML of the last pinned watcher section, so it is only reshuffled on change. */
    lastPinnedSectionHtml: '',
    searchQuery: '',
    /** Ordered filtered chat ids, independent of row caps and the drawer's visibility. */
    chatNavigationIds: [],
    workspaceDrag: { isDragging: () => false },
    chatDrag: { isDragging: () => false },
    swipe: { isSwiping: () => false, abort() {} },
    /** @type {Map<string, { allChildIds: string[] }>} */
    settledGroupsByParent: new Map(),
  };
  /**
   * Per-workspace `<li class="sidebar-workspace">` nodes kept across renders so a
   * structure change in one workspace only recreates that node. Keyed by
   * sidebar key, with the per-workspace structure signature that produced it.
   * Cleared by `forceRerender()` (language/order changes need fresh text).
   * @type {Map<string, { sig: string, node: Element }>}
   */
  const renderedWorkspaceNodes = new Map();
  /**
   * Coalesced sidebar update: many callers (`notifySidebar`) fire per frame
   * (presence / title / chatsChanged). One `render()` per animation frame bounds
   * the cost; `forceRerender()` stays synchronous for callers that need the DOM
   * immediately.
   */
  const updateScheduler = createRafDebouncer(() => {
    ctx.render();
  });
  /** @type {Set<string>} parent ids with an archive request in flight */
  const archivingGroupParents = new Set();

  /** @type {Record<string, any>} */
  const ctx = {
    getWorkspaces, getChats, getArchivedCounts, getActiveWorkspaceFile, getActiveWorkspaceFolder,
    getActiveChatId, selectChat, switchWorkspace, getPreferredWorkspaceFolder, chatFavorites,
    resolveChatState, getTerminalStateMeta, requestArchiveChat, requestRestoreChat, requestDeleteChat,
    requestNewChat, archivePaging, switchWorkspaceForChat, adoptSearchHit,
    expandWorkspaceChatsForSearch, notifySidebarSearchActive,
    canPinChatToUrl, toggleChatUrlPinById, escapeHtml, openWorkspaceSettings, refreshStates,
    setChatForkParent, onArchiveSettled, isMobileViewport,
    parseSidebarMarkup, state, showAllChatsBySidebarKey, renderedWorkspaceNodes, archivingGroupParents, updateScheduler,
  };

  const searchService = createSidebarSearchService({
    getChats,
    getWorkspaces,
    getActiveChatId,
    getPreferredWorkspaceFolder,
    expandWorkspaceChatsForSearch,
    notifySidebarSearchActive,
    readSidebarOnlyWorktreeFlag,
    readSidebarOnlyLiveChatsFlag,
    isChatLive: (chat) => isChatInActiveUse(chat, {
      isLive: hasLiveHarnessWork,
      getActivityAt: getChatActivityAt,
      // Delegation children are rarely opened by hand: their unread results would
      // pin every finished subchat forever. Their parent chain keeps them nested.
      isUnread: (row) => !row?.delegationParentChatId && !row?.delegationRootChatId
        && resolveFinishedReadMeta(row)?.tone === 'finished',
      windowMs: readSidebarRecentUseWindowMinutes() * 60_000,
    }),
    orderedChats: (list, viewMode) => ctx.orderedChats(list, viewMode),
    getArchivedCounts,
    normalizePath,
    isFavorite: (id) => chatFavorites.isFavorite(id),
    readChatOrder,
    getActiveWorkspaceFolder,
    readSidebarOnlyActiveWorkspaceFlag,
  });
  ctx.searchService = searchService;

  Object.assign(ctx, {
    getSearchInput: () => searchService.getInput(),
    isSearchActive: () => searchService.isActive(),
    isSearchFocused: () => searchService.isFocused(),
    activeWorktreeFilterId: () => searchService.activeWorktreeFilterId(),
    liveFilterKey: () => searchService.liveFilterKey(),
    activeChainIds: () => searchService.activeChainIds(),
    setSearchQuery: (value) => {
      searchService.setQuery(value);
      state.searchQuery = searchService.query;
    },
    visibleChatsForWorkspace: (workspace) => searchService.visibleChatsForWorkspace(workspace),
    matchedFormerTitleForChat: (chat, workspaceName) => searchService.matchedFormerTitleForChat(chat, workspaceName),
    archivedCountForWorkspace: (workspace) => searchService.archivedCountForWorkspace(workspace),
    chatsForWorkspace: (workspace) => searchService.chatsForWorkspace(workspace),
  });

  ctx.forceRerender = forceRerender;
  archivePaging?.subscribe(() => updateScheduler.schedule());

  /**
   * Workspaces the list renders. In the flat view mode that is the one virtual
   * "all chats" workspace, so rows, signature, search and caps keep using the
   * regular workspace pipeline; other modes use the real registry.
   * @returns {any[]}
   */
  let allChatsWorkspace = null;
  ctx.getListWorkspaces = () => {
    if (readViewMode() !== 'all') return getWorkspaces();
    const name = t('sidebar.viewAllTitle');
    if (!allChatsWorkspace || allChatsWorkspace.name !== name) {
      allChatsWorkspace = { sidebarKey: ALL_CHATS_KEY, workspaceFile: ALL_CHATS_KEY, name, isAllChats: true, folders: [] };
    }
    return [allChatsWorkspace];
  };

  const archiveDaysStore = requestArchiveDays
    ? createArchiveDaysStore({
      fetchDays: requestArchiveDays,
      adoptRows: adoptArchiveRows,
      onChange: () => updateScheduler.schedule(),
    })
    : null;
  /**
   * Day rows exist only where the whole flat list is date-ordered and unfiltered;
   * elsewhere returns null.
   */
  ctx.syncArchiveDays = (workspace) => {
    const mode = readSidebarSortMode(readViewMode());
    if (!archiveDaysStore || workspace?.isAllChats !== true || (mode !== 'updated' && mode !== 'created')
      || ctx.isSearchActive() || readSidebarHideArchiveFlag() || readSidebarOnlyLiveChatsFlag()
      || readSidebarOnlyFavoritesFlag() || readSidebarOnlyActiveWorkspaceFlag() || ctx.activeWorktreeFilterId()) {
      return null;
    }
    const params = {
      field: mode,
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone || '',
      hideAutomatic: readSidebarHideWatcherChatsFlag() ? '1' : '',
      onlyManual: readSidebarOnlyManualChatsFlag() ? '1' : '',
    };
    const total = Object.values(getArchivedCounts() || {}).reduce((sum, n) => sum + (Number(n) || 0), 0);
    archiveDaysStore.sync(params, String(total));
    return archiveDaysStore;
  };
  ctx.toggleArchiveDay = (day) => {
    if (day) archiveDaysStore?.toggle(day);
  };

  // Layout state first: it owns the persisted sets the other modules destructure.
  Object.assign(ctx, createSidebarLayoutState(ctx));
  Object.assign(ctx, createSidebarRenderPass(ctx));
  Object.assign(ctx, createSidebarChrome(ctx));
  Object.assign(ctx, createSidebarChatRows(ctx));
  Object.assign(ctx, createSidebarWorkspaceGroups(ctx));
  Object.assign(ctx, createSidebarPinnedSection(ctx));
  Object.assign(ctx, createSidebarSignature(ctx));
  Object.assign(ctx, createSidebarPatch(ctx));
  Object.assign(ctx, createSidebarRender(ctx));
  Object.assign(ctx, createSidebarBodyEvents(ctx));
  Object.assign(ctx, createSidebarGestures(ctx));

  const {
    render,
    patchTransientVisualStates,
    applyActiveChatOnly,
    readLayoutSnapshot,
    applyLayoutSnapshot,
    renderSignature,
    openSidebar,
    closeSidebar,
    toggleSidebar,
    applyPinButton,
    applyVisibility,
    applySidebarWidth,
    initMenuButton,
    initResizer,
    initSearchInput,
    initPinActiveWorkspaceSetting,
    initWorkspaceDrag,
    initChatDrag,
    initChatSwipeArchive,
    initArchiveVirtualGestureGuard,
    initSwipe,
  } = ctx;

  function init() {
    initMenuButton();
    initSearchInput();
    initPinActiveWorkspaceSetting();
    initViewModeSwitch();
    initWorkspaceDrag();
    initChatDrag();
    initChatSwipeArchive();
    initArchiveVirtualGestureGuard();
    applySidebarWidth();
    initResizer();
    initSwipe();
    applyVisibility();
    // The render signature tracks data, not language, so a language switch
    // needs an explicit rerender to pick up new labels.
    window.addEventListener('cr-lang-changed', () => {
      applyPinButton();
      forceRerender();
    });
    window.addEventListener('resize', () => {
      applySidebarWidth();
      if (state.swipe.isSwiping()) return;
      applyVisibility();
    });
    // The master switch reads a server-wide gate that the presence frame does not
    // carry: fetch it once, then refresh whenever the watcher reports a change.
    sharedState.onWatcherChanged(() => {
      void refreshWorkspaceWatcherRuntimeControl().then(() => updateScheduler.schedule());
    });
    // The list filters are per browser: another tab flipping one must repaint
    // here too (best-effort; fires only for cross-tab writes).
    window.addEventListener('storage', (event) => {
      const listKeys = [SIDEBAR_HIDE_ARCHIVE_KEY, SIDEBAR_SORT_MODE_ALL_KEY, SIDEBAR_ONLY_ACTIVE_WORKSPACE_KEY, SIDEBAR_ONLY_LIVE_CHATS_KEY, SIDEBAR_RECENT_USE_WINDOW_KEY, SIDEBAR_ONLY_FAVORITES_KEY, SIDEBAR_HIDE_WATCHER_CHATS_KEY, SIDEBAR_HIDE_SUBAGENTS_KEY, SIDEBAR_HIDE_DELEGATION_SUBCHATS_KEY, SIDEBAR_SORT_MODE_KEY, SIDEBAR_FAVORITES_FIRST_KEY, SIDEBAR_HIDDEN_WORKSPACES_KEY];
      if (!listKeys.includes(event?.key)) return;
      if (isSidebarLayoutApplyingRemote()) return;
      forceRerender();
    });
    // Sort / filter prefs changed on another device: one repaint for the batch.
    window.addEventListener(SIDEBAR_PREFS_APPLIED_EVENT, () => {
      invalidateViewModeCache();
      ctx.paintViewModeSwitch?.();
      forceRerender();
    });
    // When the lazy title-history index arrives or updates, re-run the filter
    // smoothly on the next frame if a title search is active.
    subscribeSidebarTitleHistoryIndex(() => {
      if (ctx.isSearchActive()) updateScheduler.schedule();
    });
    void refreshWorkspaceWatcherRuntimeControl().then((ok) => {
      if (ok) updateScheduler.schedule();
    });
    render();
  }

  /** Workspace filtering uses the shared segmented control. */
  function initViewModeSwitch() {
    const group = /** @type {import('../../components/ui/cr-segmented-control.js').CrSegmentedControl | null} */ (document.getElementById('sidebar-view-modes'));
    if (!group) return;
    const paint = () => {
      group.value = readViewTab();
      document.getElementById('app-sidebar')?.setAttribute('data-view-mode', readViewMode());
    };
    ctx.paintViewModeSwitch = paint;
    paint();
    group.addEventListener('cr-segmented-change', (event) => {
      const next = /** @type {CustomEvent} */ (event).detail.value;
      if (next === readViewTab()) return;
      writeViewMode(next);
      paint();
      forceRerender();
    });
    window.addEventListener('storage', (event) => {
      // A server-synced prefs apply repaints once on SIDEBAR_PREFS_APPLIED_EVENT.
      if (isSidebarLayoutApplyingRemote()) return;
      if (event.key && (event.key.includes('sidebar-view-mode') || event.key.includes('sidebar-group-by-workspace'))) {
        invalidateViewModeCache();
        paint();
        forceRerender();
      }
    });
  }

  function forceRerender() {
    getUiFreezeCounters()?.bump('sidebar.forceRenders');
    state.lastRenderSignature = '';
    state.lastPatchedActiveChatId = null;
    state.lastSkeletonSignature = null;
    // Language / explicit force: text must be regenerated, so drop the reuse map.
    renderedWorkspaceNodes.clear();
    state.lastPinnedSectionHtml = '';
    render();
  }

  return {
    init,
    open: openSidebar,
    close: closeSidebar,
    toggle: toggleSidebar,
    isOpen: () => state.open,
    isPinned: () => state.pinned,
    refreshLayout: ctx.applyDockLayout,
    // Mode-aware: each chat search mode (titles / content) owns its own query (sidebarContentSearch.js).
    getSearchQuery: () => readChatSearchInputValue(state.searchQuery),
    /**
     * Open a chat from a content-search hit through the same path as a row click (archived catalog rows
     * are adopted first; a chat in another workspace switches the workspace and awaits it), and only then
     * scroll its history to `seq`. Never rejects: the result tells the caller what failed.
     * @param {string} chatId
     * @param {number | null} [seq]
     * @returns {Promise<{ opened: boolean, revealed: boolean }>}
     */
    openChatAtSeq: async (chatId, seq = null) => {
      const id = String(chatId || '');
      if (!id) return { opened: false, revealed: false };
      let opened = false;
      try {
        ctx.adoptSearchHit?.(id);
        if (getChats().some((chat) => chat?.id === id)) {
          opened = await ctx.selectChatRow({ dataset: { chatId: id } });
        } else {
          // Not in the runtime list (e.g. an archived chat outside the loaded catalog): the chat route loads it.
          const navigated = ctx.activateChatPanelTab(id);
          if (isMobileViewport()) closeSidebar();
          await navigated;
          opened = true;
        }
      } catch {
        opened = false;
      }
      if (!opened) return { opened: false, revealed: false };
      if (seq == null) return { opened: true, revealed: true };
      return { opened: true, revealed: await revealChatHistorySeq(id, Number(seq)) };
    },
    getChatNavigationIds: () => {
      render();
      return [...state.chatNavigationIds];
    },
    render,
    forceRerender,
    // Coalesced "something changed" entry point — at most one render per frame.
    scheduleUpdate: () => updateScheduler.schedule(),
    // In-place repaint of the visuals kept out of the structural signature
    // (active chat, group summaries, parent badges). Safe to call any time.
    patchTransientVisualStates,
    applyActiveChatOnly,
    readLayoutSnapshot,
    applyLayoutSnapshot,
    /** Test seam: mounted workspace `<li>` node for reuse checks (leaf 6.1). */
    getWorkspaceRenderNode: (sidebarKey) =>
      renderedWorkspaceNodes.get(String(sidebarKey || '').trim())?.node ?? null,
    // Test seams: the structural render signature is pure data → a string, so the
    // "status/active must not rebuild" contract is unit-checkable without a DOM.
    renderSignature,
  };
}

/** Delegated click / pointer handlers for the static sidebar body. */

import { applyWorkspaceWatcherModeLocal, listWorkspaceWatcherPinnedChats } from '../workspaceAutopilotBadge.js';
import { setWorkspaceWatcherEnabled, setWorkspaceWatcherStartsEnabled } from '../workspaceWatcherToggle.js';
import { buildFolderOwnerIndex, chatBelongsToWorkspaceGroup, listCloneFoldersForWorkspaceFile, resolveWorkspaceTargetForChat } from '../workspaceChatMatch.js';
import { normalizePath } from '../state/sidebarPersistence.js';
import { wireArchiveVirtualFocusTracking } from '../sidebarArchiveSidebarFocus.js';
import { onSidebarBodyKeydown } from './sidebarBodyKeyboard.js';
import { ALL_CHATS_KEY } from '../sidebarWorkspaceMarker.js';
import { haptic } from '../../../lib/haptics.js';
import { getSharedSpaNavigation } from '../../../app/appShell/spaNavigationBridge.js';

/**
 * @param {Record<string, any>} ctx shared sidebar closure: deps, state and sibling modules
 */
export function createSidebarBodyEvents(ctx) {
  const { getWorkspaces, getChats, getActiveWorkspaceFile, getActiveWorkspaceFolder, selectChat, switchWorkspace, getPreferredWorkspaceFolder, chatFavorites, requestArchiveChat, requestRestoreChat, requestDeleteChat, requestNewChat, requestLoadArchivedChats, switchWorkspaceForChat, toggleChatUrlPinById, isMobileViewport, escapeHtml, state, showAllChatsBySidebarKey, updateScheduler } = ctx;
  const getContainer = (...args) => ctx.getContainer(...args);
  const closeSidebar = (...args) => ctx.closeSidebar(...args);
  const setWorkspaceCollapsed = (...args) => ctx.setWorkspaceCollapsed(...args);
  const toggleWorkspaceCollapsed = (...args) => ctx.toggleWorkspaceCollapsed(...args);
  const getActiveChatId = (...args) => ctx.getActiveChatId(...args);
  const setArchiveSectionOpen = (...args) => ctx.setArchiveSectionOpen(...args);
  const isSubchatGroupExpanded = (...args) => ctx.isSubchatGroupExpanded(...args);
  const setSubchatGroupExpanded = (...args) => ctx.setSubchatGroupExpanded(...args);
  const isChatForkArchiveBlocked = (...args) => ctx.isChatForkArchiveBlocked(...args);
  const archiveSettledGroup = (...args) => ctx.archiveSettledGroup(...args);
  const render = (...args) => ctx.render(...args);
  const forceRerender = (...args) => ctx.forceRerender(...args);

  /**
   * Show the chat panel for `chatId`. Resolves when the SPA navigation settled (callers that do not care
   * ignore the promise; a navigation error resolves, it never rejects).
   * @returns {Promise<void>}
   */
  function activateChatPanelTab(chatId = '') {
    /** @type {any} */
    const navigation = getSharedSpaNavigation();
    if (chatId && navigation) {
      // Commit the clicked chat together with the panel: a panel-only navigation
      // can asynchronously restore the previous chat from the address.
      return Promise.resolve(navigation.navigate({ panel: 'chat', resource: { type: 'chat', id: chatId } }, { explicit: true }))
        .then(() => {}, () => {});
    }
    const chatTabButton = document.querySelector('.tab[data-panel="chat"]');
    if (chatTabButton instanceof HTMLButtonElement) chatTabButton.click();
    return Promise.resolve();
  }

  /**
   * Delegated `pointerdown` (capture) for the chat-row action buttons. The
   * capture phase runs before the drag layer's bubble listener on `.sidebar-body`,
   * so stopping propagation keeps a press on an action button from arming a drag
   * (the old code attached this per button).
   */
  function onSidebarBodyPointerDown(ev) {
    const target = ev.target instanceof Element ? ev.target : null;
    if (!target) return;
    if (target.closest('.sidebar-chat-action')) ev.stopPropagation();
  }

  function closeSidebarAfterMobileAction() {
    if (!state.pinned || isMobileViewport()) closeSidebar();
  }

  function openPinnedChatRow(el) {
    const chatId = el?.dataset?.pinnedChatId || '';
    if (!chatId) return;
    const chat = getChats().find((item) => item.id === chatId);
    const entry = listWorkspaceWatcherPinnedChats().find((row) => row.pinnedChatId === chatId);
    const folder = chat?.workspaceFolder || entry?.workspaceFolder || '';
    const target = resolveWorkspaceTargetForChat(
      { workspaceFile: chat?.workspaceFile || '', workspaceFolder: folder },
      { workspaceFile: getActiveWorkspaceFile(), workspaceFolder: getActiveWorkspaceFolder() },
      getWorkspaces(),
      getPreferredWorkspaceFolder,

    );
    const finish = () => {
      selectChat(chatId, { byUser: true });
      activateChatPanelTab(chatId);
      closeSidebarAfterMobileAction();
    };
    if (!target) {
      finish();
      return;
    }
    switchWorkspace(target.workspaceFile, target.workspaceFolder).then((ok) => {
      if (!ok) return;
      render();
      finish();
    });
  }

  function openNewChatForWorkspace(newBtn, ev) {
    ev.preventDefault();
    ev.stopPropagation();
    const workspaceFile = newBtn.getAttribute('data-workspace-file') || '';
    const sidebarKey = newBtn.getAttribute('data-sidebar-key') || workspaceFile;
    if (sidebarKey === ALL_CHATS_KEY) {
      openNewChatDefault();
      return;
    }
    openNewChatIn(workspaceFile, sidebarKey);
  }

  /**
   * The flat view has no workspace of its own: open the new-chat dialog on the current
   * workspace, where the workspace chooser at the top of the dialog switches it.
   */
  function openNewChatDefault() {
    activateChatPanelTab();
    requestNewChat({});
    closeSidebarAfterMobileAction();
  }

  function openNewChatIn(workspaceFile, sidebarKey) {
    const preferredFolder = getPreferredWorkspaceFolder(sidebarKey);

    const openNewChat = () => {
      activateChatPanelTab();
      requestNewChat({ workspaceFile, workspaceFolder: preferredFolder });
      // A pinned sidebar is docked on desktop, so opening the new-chat modal must
      // not undo the user's layout choice. Mobile remains an overlay, therefore it
      // should still close behind the modal.
      closeSidebarAfterMobileAction();
    };
    const activeWorkspace = normalizePath(getActiveWorkspaceFile());
    const activeFolder = normalizePath(getActiveWorkspaceFolder());
    if (
      normalizePath(workspaceFile) === activeWorkspace &&
      normalizePath(preferredFolder) === activeFolder
    ) {
      openNewChat();
      return;
    }

    switchWorkspace(workspaceFile, preferredFolder).then((ok) => {
      if (!ok) return;
      setWorkspaceCollapsed(sidebarKey, false);
      render();
      openNewChat();
    });
  }

  function handleWorkspaceHeaderClick(header, ev) {
    ev.stopPropagation();
    const li = header.closest('.sidebar-workspace');
    const workspaceFile = li?.dataset.workspaceFile || '';
    const sidebarKey = li?.dataset.sidebarKey || workspaceFile;
    // The flat view's header is only a label: it is not a real workspace to switch to or fold.
    if (sidebarKey === ALL_CHATS_KEY) return;
    if (ev.target instanceof Element && ev.target.closest('.sidebar-workspace-chevron')) {
      toggleWorkspaceCollapsed(sidebarKey);
      return;
    }
    const preferredFolder = getPreferredWorkspaceFolder(sidebarKey);
    const isActive =
      normalizePath(workspaceFile) === normalizePath(getActiveWorkspaceFile()) &&
      normalizePath(preferredFolder) === normalizePath(getActiveWorkspaceFolder());
    if (isActive) {
      toggleWorkspaceCollapsed(sidebarKey);
      return;
    }
    switchWorkspace(workspaceFile, preferredFolder).then((ok) => {
      if (ok) {
        setWorkspaceCollapsed(sidebarKey, false);
        render();
      }
    });
  }

  function toggleArchiveSection(header, ev) {
    ev.preventDefault();
    ev.stopPropagation();
    const group = header.closest('.sidebar-archive-group');
    const key = group?.getAttribute('data-sidebar-key') || '';
    if (!key) return;
    // Read the rendered state: the section can be open only for an archived
    // active chat, with no persisted open flag for the toggle to flip.
    const nextOpen = header.getAttribute('aria-expanded') !== 'true';
    setArchiveSectionOpen(key, nextOpen);
    ctx.setArchiveCollapsedForChatId(key, nextOpen ? '' : getActiveChatId());
    if (nextOpen) {
      // Load this file's archive plus chats assigned only to the group's folder.
      // Clones share a file, so resolve it from the sidebar key.
      const scopeWorkspaceFile = getWorkspaces().find(
        (workspace) => (workspace.sidebarKey || workspace.workspaceFile || '') === key,
      )?.workspaceFile || key;
      Promise.resolve(requestLoadArchivedChats(scopeWorkspaceFile, getPreferredWorkspaceFolder(key))).catch(() => {});
    }
    render();
  }

  function toggleSubchatGroup(toggle, ev) {
    ev.preventDefault();
    ev.stopPropagation();
    const parentId = toggle.getAttribute('data-parent-id') || '';
    if (!parentId) return;
    setSubchatGroupExpanded(parentId, !isSubchatGroupExpanded(parentId));
    render();
  }

  function archiveSubchatGroup(archiveBtn, ev) {
    ev.preventDefault();
    ev.stopPropagation();
    const parentId = archiveBtn.getAttribute('data-parent-id') || '';
    const group = state.settledGroupsByParent.get(parentId);
    if (!group) return;
    void archiveSettledGroup(parentId, group.allChildIds);
  }

  function expandAllChats(moreEl, ev) {
    ev.preventDefault();
    ev.stopPropagation();
    const key = moreEl.getAttribute('data-sidebar-key') || '';
    if (!key) return;
    showAllChatsBySidebarKey.add(key);
    render();
  }

  function handleChatRowAction(btn, ev) {
    ev.preventDefault();
    ev.stopPropagation();
    const row = btn.closest('.sidebar-chat-item');
    const chatId = row?.dataset?.chatId || '';
    if (!chatId) return;
    if (btn.classList.contains('sidebar-chat-pin-btn')) {
      void toggleChatUrlPinById(chatId);
      return;
    }
    if (btn.classList.contains('sidebar-chat-fav-btn')) {
      haptic('tick');
      chatFavorites.toggleFavorite(chatId);
      render();
      return;
    }
    if (btn.classList.contains('sidebar-chat-restore-btn')) {
      if (typeof requestRestoreChat !== 'function') return;
      void requestRestoreChat(chatId);
      return;
    }
    if (btn.classList.contains('sidebar-chat-archive-btn')) {
      const chat = getChats().find((item) => item.id === chatId);
      const isArchived = row?.dataset?.archived === '1' || Boolean(chat?.archivedAt);
      if (isArchived) {
        if (typeof requestRestoreChat !== 'function') return;
        void requestRestoreChat(chatId);
        return;
      }
      if (isChatForkArchiveBlocked(chatId)) {
        haptic('warn');
        return;
      }
      if (typeof requestArchiveChat !== 'function') return;
      haptic('select');
      void requestArchiveChat(chatId, { preserveListOpen: true });
      return;
    }
    if (btn.classList.contains('sidebar-chat-delete-btn')) {
      const chat = getChats().find((item) => item.id === chatId);
      const isArchived = row?.dataset?.archived === '1' || Boolean(chat?.archivedAt);
      if (!isArchived) return;
      if (typeof requestDeleteChat !== 'function') return;
      requestDeleteChat(chatId, { preserveListOpen: true });
    }
  }

  /**
   * Open a chat row: switch to the chat's workspace first when it lives elsewhere, then select it.
   * Resolves true once the chat is selected and its panel route committed, false when the chat is unknown
   * or the workspace switch failed (row clicks ignore the result; content-search hits await it).
   * @param {{ dataset?: { chatId?: string } } | null | undefined} el
   * @returns {Promise<boolean>}
   */
  async function selectChatRow(el) {
    const chatId = el?.dataset?.chatId || '';
    if (!chatId) return false;
    const chat = getChats().find((item) => item.id === chatId);
    if (!chat) return false;

    const finishSelect = async () => {
      selectChat(chatId, { byUser: true });
      const navigated = activateChatPanelTab(chatId);
      if (isMobileViewport()) closeSidebar();
      await navigated;
      return true;
    };

    const target = resolveWorkspaceTargetForChat(
      chat,
      { workspaceFile: getActiveWorkspaceFile(), workspaceFolder: getActiveWorkspaceFolder() },
      getWorkspaces(),
      getPreferredWorkspaceFolder,
    );
    if (!target) return finishSelect();

    // Wait for the workspace and its URL before navigating to the clicked chat.
    let ok = false;
    try {
      ok = Boolean(await (switchWorkspaceForChat
        ? switchWorkspaceForChat(target.workspaceFile, target.workspaceFolder)
        : switchWorkspace(target.workspaceFile, target.workspaceFolder)));
    } catch {
      ok = false;
    }
    if (!ok) return false;
    const cloneFolders = listCloneFoldersForWorkspaceFile(
      getWorkspaces(),
      target.workspaceFile,
      getPreferredWorkspaceFolder,
    );
    const folderOwners = buildFolderOwnerIndex(getWorkspaces(), getPreferredWorkspaceFolder);
    const chatSidebarKey = getWorkspaces().find((workspace) =>
      chatBelongsToWorkspaceGroup(chat, {
        workspaceFile: workspace.workspaceFile,
        groupFolder: getPreferredWorkspaceFolder(workspace.sidebarKey || workspace.workspaceFile),
        isClone: workspace.isClone === true,
        cloneFolders,
        folderOwners,
      }),
    )?.sidebarKey;
    setWorkspaceCollapsed(chatSidebarKey || chat.workspaceFile || '', false);
    render();
    return finishSelect();
  }

  /**
   * Flip the server-wide start gate or one workspace's watcher mode. The REST
   * write is authoritative; on success the local stores are updated so the
   * switch repaints before the next presence frame reconciles it.
   *
   * @param {HTMLButtonElement} btn
   * @returns {Promise<void>}
   */
  async function handleWatcherToggle(btn) {
    if (!btn || btn.disabled) return;
    const scope = btn.dataset?.watcherScope === 'all' ? 'all' : 'workspace';
    const folder = String(btn.dataset?.workspaceFolder || '');
    const next = btn.getAttribute('aria-checked') !== 'true';
    haptic('tick');
    btn.disabled = true;
    const result = scope === 'all'
      ? await setWorkspaceWatcherStartsEnabled(next)
      : await setWorkspaceWatcherEnabled(folder, next);
    btn.disabled = false;
    if (!result.ok) return;
    if (scope === 'workspace') {
      applyWorkspaceWatcherModeLocal(folder, next ? 'autopilot' : 'off');
    }
    updateScheduler.schedule();
  }

  /**
   * One click listener on the static `.sidebar-body`: every row, header and
   * action button is dispatched through `closest()`. The body element itself is
   * never replaced, so the listener set survives every rebuild.
   */
  function onSidebarBodyClick(ev) {
    const target = ev.target instanceof Element ? ev.target : null;
    if (!target) return;

    const watcherToggle = target.closest('.sidebar-watcher-toggle');
    if (watcherToggle) {
      void handleWatcherToggle(watcherToggle);
      return;
    }
    const pinnedRow = target.closest('.sidebar-pinned-chat');
    if (pinnedRow) {
      openPinnedChatRow(pinnedRow);
      return;
    }
    if (target.closest('.native-subagent-row')) {
      closeSidebarAfterMobileAction();
      return;
    }
    const subchatArchive = target.closest('.sidebar-subchat-group-archive');
    if (subchatArchive) {
      archiveSubchatGroup(subchatArchive, ev);
      return;
    }
    // Search hits from the archive catalog are not in the runtime list yet.
    const hitChatId = target.closest('.sidebar-chat-item')?.dataset?.chatId || '';
    if (hitChatId) ctx.adoptSearchHit?.(hitChatId);
    const actionBtn = target.closest('.sidebar-chat-action');
    if (actionBtn) {
      handleChatRowAction(actionBtn, ev);
      return;
    }
    const newBtn = target.closest('.sidebar-workspace-new-btn');
    if (newBtn) {
      openNewChatForWorkspace(newBtn, ev);
      return;
    }
    const archiveDay = target.closest('.sidebar-archive-day-toggle');
    if (archiveDay) {
      ev.preventDefault();
      ctx.toggleArchiveDay?.(archiveDay.getAttribute('data-day') || '');
      return;
    }
    const archiveHeader = target.closest('.sidebar-archive-header');
    if (archiveHeader) {
      toggleArchiveSection(archiveHeader, ev);
      return;
    }
    // The whole group row toggles, not just the button: the wide (grid) layout
    // reserves dead columns for the count/summary/actions, and clicking any of
    // them used to do nothing. The archive button is handled before this branch.
    const subchatHeader = target.closest('.sidebar-subchat-group-header');
    if (subchatHeader) {
      const subchatToggle = subchatHeader.querySelector('.sidebar-subchat-group-toggle');
      if (subchatToggle) toggleSubchatGroup(subchatToggle, ev);
      return;
    }
    const moreEl = target.closest('.sidebar-chat-more');
    if (moreEl) {
      expandAllChats(moreEl, ev);
      return;
    }
    const header = target.closest('.sidebar-workspace-header');
    if (header) {
      handleWorkspaceHeaderClick(header, ev);
      return;
    }
    const chatRow = target.closest('.sidebar-chat-item');
    if (chatRow) selectChatRow(chatRow);
  }

  // `.sidebar-body` is static, but guard against a shell re-render replacing it.
  const wiredBodyEvents = new WeakSet();

  function wireBodyEvents() {
    const body = getContainer()?.querySelector('.sidebar-body');
    if (!body || wiredBodyEvents.has(body)) return;
    wiredBodyEvents.add(body);
    body.addEventListener('click', onSidebarBodyClick);
    body.addEventListener('keydown', onSidebarBodyKeydown);
    body.addEventListener('pointerdown', onSidebarBodyPointerDown, true);
    wireArchiveVirtualFocusTracking(body);
  }

  return { activateChatPanelTab, onSidebarBodyPointerDown, closeSidebarAfterMobileAction, openPinnedChatRow, openNewChatForWorkspace, handleWorkspaceHeaderClick, toggleArchiveSection, toggleSubchatGroup, archiveSubchatGroup, expandAllChats, handleChatRowAction, selectChatRow, handleWatcherToggle, onSidebarBodyClick, wireBodyEvents, wiredBodyEvents };
}

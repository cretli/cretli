/** Incremental in-place patches: active-row markers, transient visuals, changed rows. */

import { probeSync } from '../../../lib/perfProbe.js';
import { getCurrentLang, t } from '../../../i18n/index.js';
import { setRenderedSidebarChatIds, getRenderedSidebarChatIds } from '../sidebarVisibleChats.js';
import { formatSubchatParentBadge, formatSubchatSummary, formatSubchatSummaryText } from '../sidebarSubchatGroups.js';
import { dropWorkspacesWithoutLiveChats, filterHiddenWorkspaces, filterWorkspacesByActiveWorkspace, readSidebarOnlyActiveWorkspaceFlag } from '../sidebarOnlyActiveFilter.js';
import { readWorkspaceOrder } from '../sidebarWorkspaceOrder.js';
import { sortSidebarWorkspaces } from '../sidebarWorkspaceSort.js';
import { readHiddenWorkspacesSet, readPinActiveWorkspaceFlag, readViewMode } from '../state/sidebarPersistence.js';
import { setSidebarChatRowsActiveChatId } from '../sidebarChatRowPass.js';
import { setSingleBindingText } from './sidebarLitText.js';
import { readForkParentChatId } from '../../../../lib/chat-tree.js';

/**
 * @param {Record<string, any>} ctx shared sidebar closure: deps, state and sibling modules
 */
export function createSidebarPatch(ctx) {
  const { getWorkspaces, getActiveWorkspaceFile, getActiveWorkspaceFolder, getActiveChatId, getPreferredWorkspaceFolder, state, updateScheduler } = ctx;
  // Mode-aware list (the flat view swaps in one virtual workspace); plain registry otherwise.
  const listWorkspaces = () => (typeof ctx.getListWorkspaces === 'function' ? ctx.getListWorkspaces() : getWorkspaces());
  const getContainer = (...args) => ctx.getContainer(...args);
  const workspaceModel = (...args) => ctx.workspaceModel(...args);
  const cssEscape = (...args) => ctx.cssEscape(...args);
  const registerWorkspaceGroupEntry = (...args) => ctx.registerWorkspaceGroupEntry(...args);
  const collectRenderableChatIds = (...args) => ctx.collectRenderableChatIds(...args);
  const isSearchActive = (...args) => ctx.isSearchActive(...args);
  const visibleChatsForWorkspace = (...args) => ctx.visibleChatsForWorkspace(...args);
  const liveFilterKey = (...args) => ctx.liveFilterKey(...args);
  const activeChainIds = (...args) => ctx.activeChainIds(...args);

  /**
   * When the top-level structural signature is unchanged, reconcile skips DOM
   * rebuild but Lit workspace/row hosts still need fresh pass registrations.
   * @param {Element} body
   */
  function refreshLitWorkspaceHostsOnSignatureMatch(body) {
    const ul = body.querySelector('.sidebar-workspaces');
    if (!ul) return;
    const wsList = listWorkspaces();
    if (!wsList.length) return;
    const activeWorkspaceFile = getActiveWorkspaceFile();
    const activeWorkspaceFolder = getActiveWorkspaceFolder();
    const activeChatId = getActiveChatId();
    const ordered = sortSidebarWorkspaces(wsList, {
      pinActiveOnTop: readPinActiveWorkspaceFlag(),
      activeWorkspaceFile,
      activeWorkspaceFolder,
      getPreferredWorkspaceFolder,
      locale: getCurrentLang(),
      order: readWorkspaceOrder(),
    });
    const searching = isSearchActive();
    setRenderedSidebarChatIds(collectRenderableChatIds());
    state.settledGroupsByParent = new Map();
    const chatsByKey = new Map();
    for (const workspace of /** @type {any[]} */ (ordered)) {
      const sidebarKey = workspace.sidebarKey || workspace.workspaceFile || '';
      chatsByKey.set(sidebarKey, visibleChatsForWorkspace(workspace));
      const { grouped } = workspaceModel(workspace);
      for (const group of grouped.groups) state.settledGroupsByParent.set(group.parentId, group);
    }
    const chain = activeChainIds();
    const liveFilterOn = liveFilterKey() !== '';
    // Kept regardless of the workspace filter: the open chat's chain, and (with the
    // live-chats filter on) any workspace that still has chats in use.
    const holdsActiveChain = (workspace) => (chain.size > 0
      && (chatsByKey.get(workspace.sidebarKey || workspace.workspaceFile || '') || [])
        .some((chat) => chain.has(chat?.id)))
      || (liveFilterOn && workspaceModel(workspace).live.length > 0);
    const hiddenFilterEarly = filterHiddenWorkspaces(ordered, {
      hiddenKeys: readHiddenWorkspacesSet(),
      enabled: !searching && readViewMode() !== 'all',
    });
    const activeFilterEarly = filterWorkspacesByActiveWorkspace(hiddenFilterEarly.workspaces, {
      activeWorkspaceFolder,
      searching,
      enabled: readSidebarOnlyActiveWorkspaceFlag() && readViewMode() !== 'all',
      getPreferredWorkspaceFolder,
      keepWorkspace: (workspace) => holdsActiveChain(workspace),
    });
    const visibleWorkspaces = dropWorkspacesWithoutLiveChats(
      /** @type {any[]} */ (activeFilterEarly.workspaces).filter((workspace) => {
        const sidebarKey = workspace.sidebarKey || workspace.workspaceFile || '';
        return !(searching && (chatsByKey.get(sidebarKey) || []).length === 0);
      }),
      {
        enabled: liveFilterKey() !== '',
        hasChats: (workspace) => workspaceModel(workspace).live.length > 0,
        activeWorkspaceFolder,
        getPreferredWorkspaceFolder,
        keepWorkspace: (workspace) => holdsActiveChain(workspace),
      },
    );
    const renderedIds = new Set();
    for (const workspace of /** @type {any[]} */ (visibleWorkspaces)) {
      const sidebarKey = workspace.sidebarKey || workspace.workspaceFile || '';
      registerWorkspaceGroupEntry(
        workspace,
        activeWorkspaceFile,
        activeWorkspaceFolder,
        activeChatId,
        chatsByKey.get(sidebarKey) || [],
        renderedIds,
      );
    }
    // Registrations refreshed above; row status is patched via the status bus, not
    // by re-rendering Lit hosts (unsafeHTML would replace `<li>` nodes).
  }

  /**
   * Writes the active marker only on rows whose state differs, so a chat switch
   * touches the old and the new row instead of every mounted row.
   * @param {Element} body
   * @param {string} activeChatId
   */
  function patchActiveRowMarkers(body, activeChatId) {
    const setRowActive = (el, active) => {
      if (el.classList?.contains('is-active') !== active) el.classList?.toggle('is-active', active);
      const aria = active ? 'true' : 'false';
      if (el.getAttribute?.('aria-selected') !== aria) el.setAttribute?.('aria-selected', aria);
    };
    body.querySelectorAll('.sidebar-chat-item, .sidebar-pinned-chat').forEach((/** @type {any} */ el) => {
      const id = el.dataset?.chatId || el.dataset?.pinnedChatId || '';
      setRowActive(el, !!id && id === activeChatId);
    });
    state.lastPatchedActiveChatId = activeChatId;
  }

  /**
   * Selection-only update: when the active chat changes and nothing else does, flip
   * the active marker on the mounted rows instead of running a full render pass
   * (signature + registration refresh). Returns false whenever it cannot prove the
   * structure is unchanged; the caller then runs the normal `render()`.
   *
   * The structure depends on the active chat only through (a) the per-workspace
   * visible-row cap that always keeps the active chat and (b) settled subchat
   * groups that stay expanded around the active chat. Both are checked here.
   * @returns {boolean}
   */
  function applyActiveChatOnly() {
    if (state.lastRenderSignature === '' || isSearchActive()) return false;
    // The live-chats filter keeps the open chat, so a selection can change its rows.
    if (liveFilterKey() !== state.lastLiveFilterKey) return false;
    if (state.workspaceDrag.isDragging() || state.chatDrag.isDragging() || state.swipe.isSwiping()) return false;
    const aside = getContainer();
    const body = aside?.querySelector('.sidebar-body');
    if (!aside || !body || !body.querySelector('.sidebar-workspaces')) return false;
    const nextActive = getActiveChatId() || '';
    const prevActive = state.lastPatchedActiveChatId;
    if (prevActive === null) return false;
    if (nextActive === prevActive) return true;
    const rendered = getRenderedSidebarChatIds();
    // A new active chat that is not already a mounted row would change the structure.
    if (nextActive && !rendered.has(nextActive)) return false;
    if (prevActive && rendered.has(prevActive)) {
      // The previous active chat may only be mounted because the cap / a group kept it.
      if (state.lastPassCappedWorkspaces > 0 && !state.lastNaturalVisibleIds.has(prevActive)) return false;
      for (const group of state.settledGroupsByParent.values()) {
        if (group.allChildIds?.includes(prevActive)) return false;
      }
    }
    probeSync('sidebar.activeOnly', () => {
      patchActiveRowMarkers(body, nextActive);
      setSidebarChatRowsActiveChatId(nextActive);
    });
    state.lastPatchedActiveChatId = nextActive;
    return true;
  }

  /**
   * In-place repaint of the visuals that deliberately live OUTSIDE the structural
   * signature: the active-chat class/ARIA, the settled-subchat group summary, and
   * the collapsed parent badge. Reads the memoised per-pass tree, so calling this
   * on a signature-skip costs one bounded DOM walk — no markup rebuild.
   * Runs inside a render pass (`renderPass` is set).
   *
   * @param {{ dirtyIds: Set<string>, chatById: Map<string, any> } | null} [change]
   *   chats whose status moved; the group summaries are only recomputed when one
   *   of them can belong to a group on screen. Omit to repaint everything.
   */
  function patchTransientVisualStates(change = null) {
    const aside = getContainer();
    if (!aside || aside.hidden) return;
    const body = aside.querySelector('.sidebar-body');
    if (!body) return;
    // Status frames only patch in place, but under the live-chats filter a status
    // change adds or removes rows. The key comparison keeps this from looping,
    // since a render with an unchanged signature patches again.
    if (liveFilterKey() !== state.lastLiveFilterKey) updateScheduler?.schedule();
    const activeChatId = state.renderPass ? state.renderPass.activeChatId : getActiveChatId();

    patchActiveRowMarkers(body, activeChatId);

    // Settled-group summaries only repaint when a group is actually on screen.
    const groupEls = body.querySelectorAll('.sidebar-subchat-group');
    if (!groupEls || !groupEls.length) return;
    if (change && !touchesGroups(change, groupEls)) return;
    const groupByKey = new Map();
    const badgeByKey = new Map();
    // Only workspaces that have a group on screen need a model.
    const onScreenKeys = new Set();
    groupEls.forEach((el) => onScreenKeys.add(el.getAttribute('data-sidebar-key') || ''));
    for (const workspace of listWorkspaces()) {
      const sidebarKey = workspace.sidebarKey || workspace.workspaceFile || '';
      if (!onScreenKeys.has(sidebarKey)) continue;
      const { grouped } = workspaceModel(workspace);
      for (const group of grouped.groups) {
        const key = sidebarKey + '\u0000' + group.parentId;
        groupByKey.set(key, group);
        if (group.expanded !== true) {
          badgeByKey.set(sidebarKey + '\u0000' + group.parentId, formatSubchatParentBadge(group.summary, t));
        }
      }
    }

    groupEls.forEach((el) => {
      const sidebarKey = el.getAttribute('data-sidebar-key') || '';
      const parentId = el.getAttribute('data-parent-id') || '';
      const group = groupByKey.get(sidebarKey + '\u0000' + parentId);
      if (!group) return;
      const summaryLabel = formatSubchatSummary(group.summary);
      if ((el.getAttribute('data-group-summary') || '') === summaryLabel) return;
      el.setAttribute('data-group-summary', summaryLabel);
      const summaryEl = el.querySelector('.sidebar-subchat-group-summary');
      const summaryTitle = summaryLabel ? t('sidebar.subchatSummary', { summary: formatSubchatSummaryText(group.summary, t) }) : '';
      if (summaryEl) {
        // Lit owns this span's text binding; textContent= would drop its part markers.
        setSingleBindingText(summaryEl, summaryLabel);
        if (summaryTitle) summaryEl.setAttribute('title', summaryTitle);
        summaryEl.toggleAttribute?.('hidden', !summaryLabel);
      }
      const toggleEl = el.querySelector('.sidebar-subchat-group-toggle');
      if (toggleEl && summaryTitle) toggleEl.setAttribute('aria-description', summaryTitle);
    });

    badgeByKey.forEach((badge, key) => {
      if (!badge) return;
      const parentId = key.split('\u0000')[1];
      const row = body.querySelector(`.sidebar-chat-item[data-chat-id="${cssEscape(parentId)}"]`);
      if (!row) return;
      const badgeEl = row.querySelector('.sidebar-chat-item-subchat-summary');
      if (!badgeEl) return;
      if ((badgeEl.getAttribute('data-summary-label') || '') === badge.label) return;
      badgeEl.setAttribute('data-summary-label', badge.label);
      badgeEl.textContent = badge.label;
      badgeEl.setAttribute('title', badge.title);
      badgeEl.setAttribute('aria-label', badge.title);
    });
  }

  /**
   * True when a changed chat is a parent of a group on screen or descends from one.
   * @param {{ dirtyIds: Set<string>, chatById: Map<string, any> }} change
   * @param {NodeListOf<Element> | Element[]} groupEls
   */
  function touchesGroups({ dirtyIds, chatById }, groupEls) {
    if (dirtyIds.has('*')) return true;
    const parentIds = new Set();
    groupEls.forEach((el) => parentIds.add(el.getAttribute('data-parent-id') || ''));
    for (const dirtyId of dirtyIds) {
      const seen = new Set();
      let id = dirtyId;
      while (id && !seen.has(id)) {
        if (parentIds.has(id)) return true;
        seen.add(id);
        id = readForkParentChatId(chatById.get(id));
      }
    }
    return false;
  }

  /**
   * Repaints only the rows whose field signature changed. Returns false (caller does
   * the full rebuild) when it cannot prove the patch is complete: nothing changed in
   * the store, searching, a changed row heads a settled group, or its host is not mounted.
   * @param {HTMLElement} body
   * @param {string[]} changedIds
   */
  function tryPatchChangedRows(body, changedIds) {
    if (!changedIds.length || isSearchActive() || !body.querySelector('.sidebar-workspaces')) return false;
    const hosts = [];
    for (const id of changedIds) {
      // Only rows currently shown matter; other chats (hidden/archived) are not in the DOM.
      if (!getRenderedSidebarChatIds().has(id)) continue;
      if (state.settledGroupsByParent.has(id)) return false;
      const host = [...body.querySelectorAll('cr-sidebar-chat-row')].find((el) => /** @type {any} */ (el).chatId === id);
      if (!host) return false;
      hosts.push(host);
    }
    refreshLitWorkspaceHostsOnSignatureMatch(body);
    for (const host of hosts) host.requestUpdate();
    return true;
  }

  return { refreshLitWorkspaceHostsOnSignatureMatch, patchActiveRowMarkers, applyActiveChatOnly, patchTransientVisualStates, tryPatchChangedRows };
}

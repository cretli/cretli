import { getChatsList, getTerminalStateMetaPublic } from '../../chat/index.js';
import { probeSync } from '../../../lib/perfProbe.js';
import { getCurrentLang, t } from '../../../i18n/index.js';
import {
  getTodoWorkspaceFolder,
  isTodoAllWorkspacesScope,
  isTodoGroupedByWorkspace,
  mergeScopedTodoPayload,
  todoWorkspaceMatches,
} from '../todoWorkspaceScope.js';
import {
  filterTodosByHiddenWorkspaces,
  groupTodoItemsByWorkspace,
  readTodoCollapsedWorkspacesSet,
  writeTodoCollapsedWorkspacesSet,
} from '../todoWorkspaceGroups.js';
import { createWorkspaceMarkerElement } from '../../sidebar/sidebarWorkspaceMarker.js';
import { readHiddenWorkspacesSet } from '../../sidebar/state/sidebarPersistence.js';
import { splitDeferredTodoRows, splitFeedbackTodoRows } from '../todoTreeView.js';
import { countDeferredRoots, countOpenFeedback, isFeedbackRootTodo, isFeedbackReportTodo } from '../todoTabCounts.js';
import { pruneBatchSelection } from '../todoBatchSelection.js';
import { isWatcherAutopilot } from '../../watcher/watcherPanel.js';
import { onRowMainPointerDown, onRowMainPointerMove, onRowMainPointerUp } from '../services/todoBatchFlow.js';
import { disposeAllRowMenus, disposeRowMenu } from '../services/todoCardActions.js';
import { applyCachedDetail, rememberDetail, syncEditorItem } from '../services/todoDetail.js';
import {
  applyCollapseDefaults,
  buildTodoTreeRows,
  getVisibleTodoItems,
  scheduleTodoViewMemoryCapture,
  todoScrollContainer,
  tryApplyPendingTodoViewMemory,
} from '../services/todoPanelContext.js';
import {
  onAddChildClick,
  onCloseReviewedClick,
  onGripPointerDown,
  onGripPointerMove,
  onGripPointerUp,
  onRowOpen,
  onToggleClick,
} from '../services/todoRowInteractions.js';
import { S, TODO_PAINT_CHUNK, paintedRowDescriptors, todoList } from '../state/todoPanelState.js';
import { currentTodoPaintCache, runTodoPaintPass } from '../todoPassCache.js';
import { currentBatchSelection, paintBatchActionBar } from './todoBatchView.js';
import { onRowMenuClick } from './todoRowMenu.js';
import { paintTodoRowIfChanged } from './todoRowRender.js';
import { createEmptyState, createSpan } from './todoDomBuild.js';
import { paintTodoDaySeparators, resetTodoDecorCache } from '../todoListDecor.js';

export function renderList(data) {
  return probeSync('todo.renderList', () => runTodoPaintPass(() => renderListImpl(data)));
}

/**
 * Repaint rows whose watcher or batch state changed, without rebuilding the
 * list. Unchanged rows are skipped by signature; an off-screen list waits until
 * it is shown.
 */
export function repaintTodoRowBadges() {
  if (!S.listEl || !S.latestItems.length) return;
  if (isTodoListOffscreen()) {
    S.lastPaintSkipKey = '';
    deferTodoListPaintUntilShown();
    return;
  }
  probeSync('todo.repaintBadges', () => runTodoPaintPass(() => {
    const byId = new Map(S.latestItems.map((item) => [String(item.id), item]));
    S.listEl.querySelectorAll('.todo-row').forEach((el) => {
      const painted = paintedRowDescriptors.get(el);
      const item = byId.get(String(el.dataset.id || ''));
      if (painted && item) paintTodoRowIfChanged(el, { ...painted, item });
    });
  }));
}

/** Initial DOM mount cap for huge lists; scrolling near the end expands it seamlessly. */
const TODO_INITIAL_RENDER_LIMIT = 100;
const TODO_LOAD_MORE_STEP = 100;
const TODO_LOAD_MORE_THRESHOLD_PX = 900;

/** @type {Element | null} */
let boundScrollMoreEl = null;
let pendingHasMoreRows = false;
let scrollMoreRaf = 0;

function resolveRenderRowLimit() {
  const key = [
    S.latestScope,
    S.latestScope === 'all' ? '' : S.latestWorkspaceFolder,
    S.todoTab,
    S.todoSort,
    S.todoSearchQuery.trim(),
    isTodoGroupedByWorkspace() ? 'g' : 'f',
  ].join('|');
  if (S.renderedRowLimitKey !== key) {
    S.renderedRowLimitKey = key;
    S.renderedRowLimit = TODO_INITIAL_RENDER_LIMIT;
  }
  return Math.max(TODO_INITIAL_RENDER_LIMIT, Number(S.renderedRowLimit) || TODO_INITIAL_RENDER_LIMIT);
}

function currentServerPageQueryKey() {
  const statusSet = todoList.rootStatus.get();
  const integrationSet = todoList.integration.get();
  const hiddenSet = readHiddenWorkspacesSet();
  return JSON.stringify([
    S.todoSort || 'manual',
    S.todoTab || 'list',
    statusSet && statusSet.size ? [...statusSet].sort().join(',') : '',
    integrationSet && integrationSet.size ? [...integrationSet].sort().join(',') : '',
    todoList.review.get() || '',
    S.todoSearchQuery.trim(),
    S.todoSearchUseFilters ? '1' : '',
    S.deferredSectionOpen ? '1' : '',
    hiddenSet && hiddenSet.size ? [...hiddenSet].sort().join(',') : '',
  ]);
}

function maybeLoadMoreOnScroll() {
  if (S.todoPaintContinuation || !S.latestItems.length || isTodoListOffscreen()) return;
  const wantsServerMore = Boolean(S.serverPage?.enabled && S.serverPage.hasMore && !S.serverPage.loading);
  if (!pendingHasMoreRows && !wantsServerMore) return;
  const scrollEl = todoScrollContainer();
  if (!scrollEl) return;
  const remainingPx = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight;
  if (remainingPx > TODO_LOAD_MORE_THRESHOLD_PX) return;
  if (pendingHasMoreRows) {
    pendingHasMoreRows = false;
    S.renderedRowLimit = resolveRenderRowLimit() + TODO_LOAD_MORE_STEP;
    renderList({
      items: S.latestItems,
      rev: S.latestListRev,
      scope: S.latestScope,
      ...(S.latestScope !== 'all' ? { cwd: S.latestWorkspaceFolder, requestedFolder: S.latestWorkspaceFolder } : {}),
    });
    return;
  }
  if (wantsServerMore) {
    void S.loadNextServerPage?.();
  }
}

function onTodoScrollForMore() {
  const wantsMore = pendingHasMoreRows || Boolean(S.serverPage?.enabled && S.serverPage.hasMore);
  if (!wantsMore || scrollMoreRaf) return;
  scrollMoreRaf = requestAnimationFrame(() => {
    scrollMoreRaf = 0;
    maybeLoadMoreOnScroll();
  });
}

function syncScrollMoreListener(hasMore) {
  pendingHasMoreRows = Boolean(hasMore);
  const scrollEl = todoScrollContainer();
  if (scrollEl && boundScrollMoreEl !== scrollEl) {
    boundScrollMoreEl?.removeEventListener('scroll', onTodoScrollForMore);
    boundScrollMoreEl = scrollEl;
    scrollEl.addEventListener('scroll', onTodoScrollForMore, { passive: true });
  }
}

/** True when a `[hidden]` ancestor keeps the list off screen (read without a style recalc). */
function isTodoListOffscreen() {
  return Boolean(S.listEl?.isConnected && S.listEl.closest('[hidden]'));
}

/** @type {MutationObserver | null} */
let shownObserver = null;

/** Repaints the latest list once every `[hidden]` ancestor of the list is gone. */
function deferTodoListPaintUntilShown() {
  if (typeof MutationObserver === 'undefined' || !S.listEl) return;
  shownObserver?.disconnect();
  shownObserver = new MutationObserver(() => {
    if (!S.listEl || isTodoListOffscreen()) return;
    shownObserver?.disconnect();
    shownObserver = null;
    renderList({
      items: S.latestItems,
      rev: S.latestListRev,
      scope: S.latestScope,
      ...(S.latestScope !== 'all' ? { cwd: S.latestWorkspaceFolder, requestedFolder: S.latestWorkspaceFolder } : {}),
    });
  });
  for (let el = S.listEl.parentElement; el; el = el.parentElement) {
    shownObserver.observe(el, { attributes: true, attributeFilter: ['hidden'] });
  }
}

/**
 * Key of everything a no-op repaint would read besides the row signatures: the
 * server list revision, the visible row structure, the merged-detail rows and the
 * chat states behind the status icons. Empty when the payload carries no
 * revision, which always means "paint".
 *
 * @param {string} rev
 * @param {Array<{ item: any, level: number, hasChildren?: boolean, collapsed?: boolean }>} rows
 * @returns {string}
 */
export function computePaintSkipKey(rev, rows) {
  if (!rev) return '';
  const allScope = isTodoAllWorkspacesScope();
  const grouped = isTodoGroupedByWorkspace();
  // Only chats referenced by visible rows can change a row's status icon;
  // scanning every chat in the workspace scales poorly on large histories.
  const referencedChatIds = new Set();
  for (const row of rows) {
    const it = row.item;
    if (!it) continue;
    if (it.claimedByChatId) referencedChatIds.add(String(it.claimedByChatId));
    if (it.chatId) referencedChatIds.add(String(it.chatId));
    if (it.activeStart?.chatId) referencedChatIds.add(String(it.activeStart.chatId));
    if (Array.isArray(it.agentChatIds)) {
      for (const cid of it.agentChatIds) if (cid) referencedChatIds.add(String(cid));
    }
    if (Array.isArray(it.chats)) {
      for (const c of it.chats) if (c?.id && !c.deleted) referencedChatIds.add(String(c.id));
    }
  }
  const chatStates = referencedChatIds.size
    ? getChatsList()
        .filter((chat) => referencedChatIds.has(String(chat.id)))
        .map((chat) => `${chat.id}:${getTerminalStateMetaPublic(chat)?.tone || ''}`)
        .join(',')
    : '';
  return JSON.stringify([
    rev,
    allScope ? 'all' : 'ws',
    grouped ? 'grouped' : 'flat',
    allScope ? [...readHiddenWorkspacesSet()].sort().join(',') : '',
    grouped ? [...readTodoCollapsedWorkspacesSet()].sort().join(',') : '',
    rows.map((row) => `${row.item.id}:${row.level}:${row.hasChildren ? 1 : 0}:${row.collapsed ? 1 : 0}`).join(','),
    // Rows merged from the detail cache lose `listSlim`; their content is not covered by `rev`.
    S.latestItems.filter((item) => item.listSlim !== true).map((item) => `${item.id}@${item.updatedAt || ''}`).join(','),
    chatStates,
    getCurrentLang(),
    typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 640px)').matches,
    S.batchSelectionMode,
    S.batchSelectionMode ? [...todoList.batchSelected.get()].join(',') : '',
    S.activeBatch ? JSON.stringify(S.activeBatch) : '',
    isWatcherAutopilot(),
    S.deferredSectionOpen,
    S.todoSort,
    // formatTodoMetaText embeds relative times.
    Math.floor(Date.now() / 60000),
  ]);
}

export function renderListImpl(data) {
  resetTodoDecorCache();
  const allScope = isTodoAllWorkspacesScope();
  const grouped = isTodoGroupedByWorkspace();
  const folder = getTodoWorkspaceFolder();
  if (!allScope && data?.cwd && folder && !todoWorkspaceMatches(data.requestedFolder || data.cwd, folder)) return;
  S.latestWorkspaceFolder = folder;
  S.latestScope = allScope ? 'all' : 'workspace';
  if (!S.listEl) return;
  // When showing a server-paginated slice, any filter/sort/search/tab change
  // must re-query the server so rows outside the loaded page are not missed.
  if (S.serverPage?.enabled && data?.paged !== true) {
    const nextQueryKey = currentServerPageQueryKey();
    if (grouped || !allScope || nextQueryKey !== S.serverPage.queryKey) {
      const prevParts = (() => { try { return JSON.parse(S.serverPage.queryKey); } catch { return []; } })();
      const searchChanged = prevParts[5] !== S.todoSearchQuery.trim();
      S.serverPage.queryKey = nextQueryKey;
      S.refreshForServerPageQuery?.(searchChanged);
    }
  }
  if (S.todoPaintContinuation) {
    cancelAnimationFrame(S.todoPaintContinuation);
    S.todoPaintContinuation = 0;
  }
  // A single-workspace mutation response while in All Workspaces mode updates
  // only that workspace's slice instead of dropping every other workspace.
  const isSingleWorkspacePatchInAllMode = allScope
    && data?.scope !== 'all'
    && Boolean(data?.cwd || data?.requestedFolder);
  const incoming = isSingleWorkspacePatchInAllMode
    ? mergeScopedTodoPayload(S.latestItems, data)
    : (Array.isArray(data?.items) ? data.items : []);
  S.latestListRev = typeof data?.rev === 'string' && !isSingleWorkspacePatchInAllMode ? data.rev : '';
  // A mutation response carries the complete patched item next to a lean list.
  if (data?.item) rememberDetail(data.item);
  incoming.forEach(rememberDetail);
  S.latestItems = incoming.map(applyCachedDetail);
  const serverCounts = data?.counts || (S.serverPage?.enabled ? S.serverPage.counts : null);
  const deferredCount = typeof serverCounts?.deferred === 'number'
    ? serverCounts.deferred
    : countDeferredRoots(S.latestItems);
  window.dispatchEvent(new CustomEvent('cretli:todo-deferred-count-changed', {
    detail: { count: deferredCount },
  }));
  const feedbackCount = typeof serverCounts?.feedback === 'number'
    ? serverCounts.feedback
    : countOpenFeedback(S.latestItems);
  window.dispatchEvent(new CustomEvent('cretli:todo-feedback-count-changed', {
    detail: { count: feedbackCount },
  }));
  const searching = !!S.todoSearchQuery.trim();
  const rawVisibleItems = getVisibleTodoItems();
  const visibleItems = allScope
    ? filterTodosByHiddenWorkspaces(rawVisibleItems, { searching })
    : rawVisibleItems;
  if (!S.latestItems.length || !visibleItems.length) S.lastPaintSkipKey = '';
  if (!S.latestItems.length) {
    disposeAllRowMenus();
    S.listEl.replaceChildren(createEmptyState('mdi-checkbox-marked-circle-outline', t('todo.none')));
    syncEditorItem();
    afterTodoRowsPainted();
    return;
  }
  if (!visibleItems.length) {
    disposeAllRowMenus();
    S.listEl.replaceChildren(createEmptyState('mdi-filter-outline', t('todo.noneFiltered')));
    syncEditorItem();
    afterTodoRowsPainted();
    return;
  }
  // The list lives in the sidebar drawer: while it is not on screen (closed drawer,
  // another sidebar tab) keep the state above current but skip the row paint. A big
  // workspace tree is thousands of nodes; painting it on every chat switch or
  // workspace change was a long task for a list nobody saw. It paints on show.
  if (isTodoListOffscreen()) {
    // The editor can be open without the list, for example from a chat.
    syncEditorItem();
    deferTodoListPaintUntilShown();
    return;
  }
  applyCollapseDefaults(S.latestItems);
  if (grouped) {
    renderGroupedByWorkspace(visibleItems, feedbackCount, searching);
    return;
  }
  // Keep the legacy container's history in storage without showing it as a task.
  const allRows = buildTodoTreeRows(visibleItems.filter((item) => !isFeedbackRootTodo(item)));
  const feedbackSplit = feedbackCount
    ? splitFeedbackTodoRows(allRows, (/** @type {any} */ item) => isFeedbackReportTodo(item) && item?.status !== 'deferred')
    : { main: allRows, feedback: [] };
  // Deferred roots live in their own collapsible section after the main tree.
  const split = splitDeferredTodoRows(feedbackSplit.main);
  const sectionOpen = S.deferredSectionOpen || searching;
  const listRows = sectionOpen ? [...split.main, ...split.deferred] : split.main;
  const rows = S.todoTab === 'feedback'
    ? feedbackSplit.feedback
    : (S.todoTab === 'deferred' ? split.deferred : listRows);
  const rowLimit = resolveRenderRowLimit();
  const visibleRows = rows.length > rowLimit ? rows.slice(0, rowLimit) : rows;
  const hasMoreRows = rows.length > visibleRows.length;
  let wrapEl = S.listEl.querySelector(':scope > .todo-rows');
  if (!wrapEl) {
    disposeAllRowMenus();
    S.listEl.replaceChildren();
    wrapEl = document.createElement('div');
    wrapEl.className = 'todo-rows';
    wrapEl.setAttribute('role', 'tree');
    wrapEl.setAttribute('aria-label', t('todo.treeAria'));
    S.listEl.appendChild(wrapEl);
  }
  wrapEl.setAttribute('aria-label', t('todo.treeAria'));
  // Same revision, structure and chat states as the last complete paint (e.g. a
  // chat switch re-resolving the list): nothing on screen can differ.
  const paintKey = computePaintSkipKey(S.latestListRev, visibleRows);
  if (paintKey && paintKey === S.lastPaintSkipKey && !S.todoPaintContinuation
    && wrapEl.querySelectorAll('.todo-row').length === visibleRows.length) {
    probeSync('todo.renderList.skipped', () => {});
    syncScrollMoreListener(hasMoreRows);
    syncEditorItem();
    afterTodoRowsPainted();
    return;
  }
  S.lastPaintSkipKey = '';
  const existing = new Map(
    [...wrapEl.querySelectorAll('.todo-row')].map((row) => [String(row.dataset.id || ''), row])
  );
  const nextIds = new Set(visibleRows.map((row) => String(row.item.id)));
  for (const [id, row] of existing) {
    if (nextIds.has(id)) continue;
    disposeRowMenu(row);
    row.remove();
    existing.delete(id);
  }
  // The section header sits between the main rows and the deferred rows, so it
  // takes a slot in the child order once the painted window reaches it.
  const headIndex = S.todoTab !== 'feedback' && split.deferredRoots > 0 && split.main.length <= visibleRows.length
    ? split.main.length
    : -1;
  paintRowGroups([{ wrapEl, rows: visibleRows, headIndex, count: split.deferredRoots }], existing, sectionOpen, paintKey, hasMoreRows);
}

/**
 * Share a frame budget across all workspaces. Keep mounted rows in place
 * and resume with the same indexes until a new list supersedes this paint.
 * @param {Array<{wrapEl: HTMLElement, rows: any[], headIndex: number, count: number}>} groups
 * @param {Map<string, HTMLElement>} existing
 * @param {boolean} sectionOpen
 * @param {string} paintKey
 * @param {boolean} [hasMoreRows]
 */
function paintRowGroups(groups, existing, sectionOpen, paintKey, hasMoreRows = false) {
  const items = S.latestItems;
  const cache = currentTodoPaintCache();
  let groupIndex = 0;
  let rowIndex = 0;
  let head = null;
  const paintSlice = () => {
    const deadline = performance.now() + 10;
    let created = 0;
    while (groupIndex < groups.length) {
      const { wrapEl, rows, headIndex, count } = groups[groupIndex];
      if (!rowIndex) {
        head = headIndex < 0 ? null : paintDeferredSectionHead(wrapEl, count, sectionOpen);
        if (!head) wrapEl.querySelector('.todo-deferred-head')?.remove();
      }
      while (rowIndex < rows.length) {
        if (head && rowIndex === headIndex && wrapEl.children[rowIndex] !== head) {
          wrapEl.insertBefore(head, wrapEl.children[rowIndex] || null);
        }
        const row = rows[rowIndex];
        const index = headIndex >= 0 && rowIndex >= headIndex ? rowIndex + 1 : rowIndex;
        let el = existing.get(String(row.item.id));
        if (!el) {
          el = createTodoRow();
          created += 1;
        }
        if (wrapEl.children[index] !== el) wrapEl.insertBefore(el, wrapEl.children[index] || null);
        probeSync('todo.paintRow', () => paintTodoRowIfChanged(el, row));
        rowIndex += 1;
        if (created >= TODO_PAINT_CHUNK || performance.now() >= deadline) {
          S.todoPaintContinuation = requestAnimationFrame(() => {
            S.todoPaintContinuation = 0;
            if (S.latestItems !== items) {
              renderList({ items: S.latestItems, scope: S.latestScope });
              return;
            }
            if (isTodoListOffscreen()) {
              deferTodoListPaintUntilShown();
              return;
            }
            runTodoPaintPass(paintSlice, cache);
          });
          return;
        }
      }
      if (head && headIndex >= rows.length && wrapEl.lastElementChild !== head) wrapEl.appendChild(head);
      paintTodoDaySeparators(wrapEl, rows, items, S.todoSort);
      groupIndex += 1;
      rowIndex = 0;
    }
    S.lastPaintSkipKey = paintKey;
    syncScrollMoreListener(hasMoreRows);
    // Do not save a clamped scroll position while the list is incomplete.
    tryApplyPendingTodoViewMemory();
    scheduleTodoViewMemoryCapture();
    afterTodoRowsPainted();
  };
  syncEditorItem();
  paintSlice();
}

/**
 * Render todos grouped by workspace (collapsible headers matching the Chat
 * sidebar's `.sidebar-workspace-header`, reusing existing row nodes).
 *
 * @param {Array<Record<string, any>>} visibleItems
 * @param {number} feedbackCount
 * @param {boolean} searching
 */
function renderGroupedByWorkspace(visibleItems, feedbackCount, searching) {
  const filtered = visibleItems.filter((item) => !isFeedbackRootTodo(item));
  const groups = groupTodoItemsByWorkspace(filtered);
  const collapsedSet = readTodoCollapsedWorkspacesSet();
  const sectionOpen = S.deferredSectionOpen || searching;

  /** @type {Array<{ group: any, rows: any[], split: any, collapsed: boolean, count: number }>} */
  const prepared = [];
  for (const group of groups) {
    const groupAllRows = buildTodoTreeRows(group.items);
    const feedbackSplit = feedbackCount
      ? splitFeedbackTodoRows(groupAllRows, (/** @type {any} */ item) => isFeedbackReportTodo(item) && item?.status !== 'deferred')
      : { main: groupAllRows, feedback: [] };
    const split = splitDeferredTodoRows(feedbackSplit.main);
    const listRows = sectionOpen ? [...split.main, ...split.deferred] : split.main;
    const rows = S.todoTab === 'feedback'
      ? feedbackSplit.feedback
      : (S.todoTab === 'deferred' ? split.deferred : listRows);
    const totalCount = S.todoTab === 'feedback'
      ? feedbackSplit.feedback.length
      : (S.todoTab === 'deferred' ? split.deferred.length : split.main.length + split.deferred.length);
    if (!totalCount) continue;
    const collapsed = !searching && collapsedSet.has(group.key);
    prepared.push({ group, rows, split, collapsed, count: totalCount });
  }

  if (!prepared.length) {
    disposeAllRowMenus();
    S.lastPaintSkipKey = '';
    S.listEl.replaceChildren(createEmptyState('mdi-filter-outline', t('todo.noneFiltered')));
    syncEditorItem();
    afterTodoRowsPainted();
    return;
  }

  const rowLimit = resolveRenderRowLimit();
  let remaining = rowLimit;
  let hasMoreRows = false;
  const limitedPrepared = prepared.map((entry) => {
    if (entry.collapsed) return { ...entry, visibleRows: [] };
    if (remaining <= 0) {
      if (entry.rows.length > 0) hasMoreRows = true;
      return { ...entry, visibleRows: [] };
    }
    if (entry.rows.length > remaining) {
      hasMoreRows = true;
      const slice = entry.rows.slice(0, remaining);
      remaining = 0;
      return { ...entry, visibleRows: slice };
    }
    remaining -= entry.rows.length;
    return { ...entry, visibleRows: entry.rows };
  });

  const flatRows = limitedPrepared.flatMap((entry) => entry.visibleRows);
  const paintKey = computePaintSkipKey(S.latestListRev, flatRows);
  const existingRoot = S.listEl.querySelector(':scope > .todo-ws-groups');
  if (paintKey && paintKey === S.lastPaintSkipKey && existingRoot
    && existingRoot.querySelectorAll('.todo-row').length === flatRows.length) {
    probeSync('todo.renderList.skipped', () => {});
    syncScrollMoreListener(hasMoreRows);
    syncEditorItem();
    afterTodoRowsPainted();
    return;
  }
  S.lastPaintSkipKey = '';

  const existingRows = new Map(
    [...S.listEl.querySelectorAll('.todo-row')].map((row) => [String(row.dataset.id || ''), row]),
  );
  const nextIds = new Set(flatRows.map((row) => String(row.item.id)));
  for (const [id, row] of existingRows) {
    if (nextIds.has(id)) continue;
    disposeRowMenu(row);
    row.remove();
    existingRows.delete(id);
  }

  let groupsEl = existingRoot;
  if (!groupsEl) {
    S.listEl.replaceChildren();
    groupsEl = document.createElement('div');
    groupsEl.className = 'todo-ws-groups';
    S.listEl.appendChild(groupsEl);
  }

  const sections = new Map([...groupsEl.children].map((el) => [el.dataset.workspaceKey, el]));
  const paints = [];
  let sectionIndex = 0;
  for (const { group, visibleRows, split, collapsed, count } of limitedPrepared) {
    const section = sections.get(group.key) || document.createElement('section');
    sections.delete(group.key);
    if (groupsEl.children[sectionIndex] !== section) {
      groupsEl.insertBefore(section, groupsEl.children[sectionIndex] || null);
    }
    sectionIndex += 1;
    section.className = `todo-ws-group${group.isActive ? ' is-active' : ''}${collapsed ? ' is-collapsed' : ''}`;
    section.dataset.workspaceKey = group.key;

    const header = document.createElement('div');
    header.className = 'sidebar-workspace-header todo-ws-header';
    header.setAttribute('role', 'button');
    header.setAttribute('tabindex', '0');
    header.setAttribute('aria-expanded', collapsed ? 'false' : 'true');

    const chevron = document.createElement('span');
    chevron.className = `sidebar-workspace-chevron mdi mdi-chevron-${collapsed ? 'right' : 'down'}`;
    chevron.setAttribute('aria-hidden', 'true');
    header.appendChild(chevron);

    if (group.color || group.icon) {
      header.appendChild(createWorkspaceMarkerElement(group));
    }

    const title = document.createElement('span');
    title.className = 'sidebar-workspace-title';
    title.textContent = group.name;
    header.appendChild(title);

    const countEl = document.createElement('span');
    countEl.className = 'sidebar-workspace-count';
    countEl.textContent = String(count);
    header.appendChild(countEl);

    const newBtn = document.createElement('button');
    newBtn.type = 'button';
    newBtn.className = 'sidebar-workspace-new-btn';
    newBtn.title = t('todo.newTask');
    newBtn.setAttribute('aria-label', t('todo.newTask'));
    const plus = document.createElement('span');
    plus.className = 'mdi mdi-plus';
    plus.setAttribute('aria-hidden', 'true');
    newBtn.appendChild(plus);
    newBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      S.pendingParentId = '';
      S.pendingWorkspaceContext = {
        workspaceFolder: group.workspaceFolder,
        workspaceFile: group.workspaceFile,
        workspaceId: group.workspaceId,
      };
      S.openNewTodoModal?.();
    });
    header.appendChild(newBtn);

    const toggleGroup = () => {
      const nextCollapsed = readTodoCollapsedWorkspacesSet();
      if (nextCollapsed.has(group.key)) nextCollapsed.delete(group.key);
      else nextCollapsed.add(group.key);
      writeTodoCollapsedWorkspacesSet(nextCollapsed);
      renderList({ items: S.latestItems, scope: S.latestScope });
    };
    header.addEventListener('click', toggleGroup);
    header.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      toggleGroup();
    });

    if (section.firstElementChild) section.firstElementChild.replaceWith(header);
    else section.appendChild(header);
    const previous = section.querySelector('.todo-rows');
    if (collapsed) {
      previous?.remove();
      continue;
    }
    const wrapEl = previous || document.createElement('div');
    wrapEl.className = 'todo-rows';
    wrapEl.setAttribute('role', 'tree');
    wrapEl.setAttribute('aria-label', `${group.name} — ${t('todo.treeAria')}`);
    if (!previous) section.appendChild(wrapEl);
    const headIndex = S.todoTab !== 'feedback' && split.deferredRoots > 0 && split.main.length <= visibleRows.length
      ? split.main.length
      : -1;
    paints.push({ wrapEl, rows: visibleRows, headIndex, count: split.deferredRoots });
  }
  for (const section of sections.values()) section.remove();
  paintRowGroups(paints, existingRows, sectionOpen, paintKey, hasMoreRows);
}

/**
 * A list render may remove or filter out selected rows; drop them before the
 * bar computes its count so the request can never include a hidden id.
 */
export function afterTodoRowsPainted() {
  document.dispatchEvent(new CustomEvent('cr-todo-state-changed'));
  if (S.batchSelectionMode) {
    const { eligibleIds } = currentBatchSelection();
    todoList.setBatchSelected(pruneBatchSelection(todoList.batchSelected.get(), eligibleIds));
  }
  paintBatchActionBar();
}

/**
 * Creates or updates the "Later" section header. The caller positions it.
 *
 * @param {Element} wrapEl
 * @param {number} count Deferred root todos.
 * @param {boolean} open
 * @returns {HTMLElement}
 */
export function paintDeferredSectionHead(wrapEl, count, open) {
  let head = /** @type {HTMLElement | null} */ (wrapEl.querySelector('.todo-deferred-head'));
  if (!(head instanceof HTMLElement)) {
    const button = document.createElement('button');
    button.type = 'button';
    head = button;
    head.className = 'todo-deferred-head';
    head.append(
      createSpan('todo-deferred-head-chevron mdi', true),
      createSpan('todo-deferred-head-label'),
      createSpan('todo-deferred-head-count'),
    );
    head.addEventListener('click', () => {
      S.deferredSectionOpen = !S.deferredSectionOpen;
      renderList({
        items: S.latestItems,
        scope: S.latestScope,
        ...(S.latestScope !== 'all' ? { cwd: S.latestWorkspaceFolder, requestedFolder: S.latestWorkspaceFolder } : {}),
      });
    });
  }
  head.setAttribute('aria-expanded', String(open));
  head.setAttribute('aria-label', `${t('todo.deferredSectionAria')} (${count})`);
  const chevron = head.querySelector('.todo-deferred-head-chevron');
  if (chevron) chevron.className = `todo-deferred-head-chevron mdi ${open ? 'mdi-chevron-down' : 'mdi-chevron-right'}`;
  const label = head.querySelector('.todo-deferred-head-label');
  if (label) label.textContent = t('todo.deferredSection');
  const countEl = head.querySelector('.todo-deferred-head-count');
  if (countEl) countEl.textContent = String(count);
  return head;
}

export function createTodoRow() {
  const row = document.createElement('cr-todo-row');
  row.ensureSkeleton();
  const grip = row.querySelector('.todo-row-grip');
  const toggle = row.querySelector('.todo-row-toggle');
  const main = row.querySelector('.todo-row-main');
  const add = row.querySelector('.todo-row-add');
  const menu = row.querySelector('.todo-row-menu');
  const close = row.querySelector('.todo-row-close');
  grip?.addEventListener('pointerdown', onGripPointerDown);
  grip?.addEventListener('pointermove', onGripPointerMove);
  grip?.addEventListener('pointerup', onGripPointerUp);
  grip?.addEventListener('pointercancel', onGripPointerUp);
  toggle?.addEventListener('click', onToggleClick);
  main?.addEventListener('click', onRowOpen);
  // Touch long-press enters bulk selection on an eligible row; a short tap still
  // opens the editor. Pointer events also cover the underlying mouse click.
  main?.addEventListener('pointerdown', onRowMainPointerDown);
  main?.addEventListener('pointermove', onRowMainPointerMove);
  main?.addEventListener('pointerup', onRowMainPointerUp);
  main?.addEventListener('pointercancel', onRowMainPointerUp);
  add?.addEventListener('click', onAddChildClick);
  close?.addEventListener('click', onCloseReviewedClick);
  menu?.addEventListener('click', onRowMenuClick);
  return row;
}

import { todoSubtreeProgress } from '../todoListDecor.js';
import { isTodoAllWorkspacesScope, isTodoGroupedByWorkspace } from '../todoWorkspaceScope.js';
import { buildTodoWorkspaceIndex, resolveTodoWorkspaceMeta } from '../todoWorkspaceGroups.js';
import { createWorkspaceMarkerElement } from '../../sidebar/sidebarWorkspaceMarker.js';
import { getChatsList, getTerminalStateMetaPublic } from '../../chat/index.js';
import { resolveTodoStatusIcon, isTodoReviewedButOpen } from '../todoStatusIcon.js';
import { hasApprovedAncestorPlan } from '../state/todoStage.js';
import {
  isTodoAwaitingIntegration,
  isTodoIntegrationBlockedByReview,
} from '../../../../lib/todo-integration-state.js';
import { getCurrentLang, t } from '../../../i18n/index.js';
import {
  canAddTodoChild,
  formatTodoAssigneeBadge,
  isBatchSelectableItem,
  readTodoRowPaintMark,
  readTodoRowBlockKind,
  isTodoDeferredOverdue,
} from '../todoTreeView.js';
import { findBatchEntryForTodo } from '../todoBatchSelection.js';
import {
  paintTodoStatusIcon,
  paintTodoReviewBadge,
  paintTodoStageStepper,
  paintTodoRowClose,
  setTextIfChanged,
  setIfChanged,
} from './todoRowPaint.js';
import { getWatcherView, isWatcherAutopilot } from '../../watcher/watcherPanel.js';
import { formatTodoMetaText } from '../services/todoCardActions.js';
import { S, paintedRowDescriptors, paintedRowSignatures, todoList } from '../state/todoPanelState.js';
import { passMemo } from '../todoPassCache.js';
import { batchReasonText, setBatchControlVisible } from './todoBatchView.js';

/**
 * Row checkbox: visible only in selection mode and only on eligible rows. The
 * server's `batchEligibility.mode` decides eligibility, never the client.
 *
 * @param {HTMLElement} el
 * @param {Record<string, any>} item
 */
export function paintTodoRowSelection(el, item) {
  const selectable = isBatchSelectableItem(item);
  const visible = S.batchSelectionMode && selectable;
  el.dataset.batchSelectable = selectable ? 'true' : 'false';
  const selected = visible && todoList.batchSelected.get().has(String(item.id || ''));
  el.dataset.batchSelected = selected ? 'true' : 'false';
  let box = el.querySelector('.todo-row-select');
  if (!visible) {
    if (box instanceof HTMLElement) setBatchControlVisible(box, false);
    return;
  }
  if (!(box instanceof HTMLElement)) {
    box = document.createElement('cr-checkbox');
    box.className = 'todo-row-select';
    el.prepend(box);
  }
  // cr-checkbox `:host { display: inline-flex }` beats the UA `[hidden]` rule.
  setBatchControlVisible(box, true);
  if ('checked' in box && box.checked !== selected) box.checked = selected;
  const label = t('todo.batchSelectRow', { title: String(item.title || '') });
  box.setAttribute('aria-label', label);
  box.title = label;
}

/**
 * Per-row badge mirroring the batch entry state (`queued`, `running`,
 * `awaiting_confirmation`, `merged`, `verified`, `failed`, `skipped`, `cancelled`).
 * The banner stays the place for reasons and actions.
 *
 * @param {HTMLElement} el
 * @param {Record<string, any>} item
 */
export function paintTodoRowBatchBadge(el, item) {
  const badge = el.querySelector('.todo-row-batch-badge');
  if (!(badge instanceof HTMLElement)) return;
  const entry = S.activeBatch ? findBatchEntryForTodo(S.activeBatch, item?.id) : null;
  if (!entry) {
    badge.hidden = true;
    badge.textContent = '';
    badge.removeAttribute('data-batch-state');
    badge.removeAttribute('title');
    return;
  }
  const label = t(`todo.batchEntryState_${entry.state}`);
  badge.hidden = false;
  badge.textContent = label;
  badge.dataset.batchState = String(entry.state || '');
  const reason = entry.reason ? batchReasonText(entry.reason, 'entry') : '';
  const detail = reason ? `${label} · ${reason}` : label;
  badge.title = detail;
  badge.setAttribute('aria-label', detail);
}

/** Memoized per paint pass so rows never call matchMedia() 300+ times per render. */
function isNarrowViewport() {
  return passMemo(S.latestItems, 'isNarrowViewport', () => (
    typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(max-width: 640px)').matches
  ));
}

/**
 * Signature of everything `paintTodoRow` reads for one row: the item itself, the
 * tree position and the values it derives from other rows or global state
 * (marks, status icon, selection, batch entry, language, viewport). Equal
 * signatures mean a repaint would write identical DOM, so it is skipped.
 *
 * @param {{ item: Record<string, any>, level: number, hasChildren?: boolean, collapsed?: boolean }} row
 * @returns {string}
 */
export function computeTodoRowSignature(row) {
  const item = row.item;
  const status = String(item.status || 'idea');
  const icon = resolveTodoStatusIcon(item, S.latestItems, getChatsList(), getTerminalStateMetaPublic);
  const reviewedOpen = !row.hasChildren && isTodoReviewedButOpen(item, S.latestItems);
  const markKind = readTodoRowPaintMark(S.latestItems, item, { reviewedOpen, policy: getWatcherView()?.watcher?.policy });
  const blockKind = markKind === 'blocked' ? readTodoRowBlockKind(S.latestItems, item) : '';
  const batchEntry = S.activeBatch ? findBatchEntryForTodo(S.activeBatch, item.id) : null;
  const narrow = isNarrowViewport();
  const showWorkspaceBadge = row.level === 0 && isTodoAllWorkspacesScope() && !isTodoGroupedByWorkspace();
  const wsMeta = showWorkspaceBadge ? readRowWorkspaceMeta(item) : null;
  const selected = S.batchSelectionMode && isBatchSelectableItem(item) && todoList.batchSelected.get().has(String(item.id || ''));
  return JSON.stringify([
    item,
    row.level, !!row.hasChildren, !!row.collapsed, !!row.isLastChild, (row.continuationLevels || []).join(','),
    icon.icon, icon.spinning, icon.labelKey, icon.title,
    reviewedOpen, markKind, blockKind,
    status === 'deferred' && isTodoDeferredOverdue(item),
    canAddTodoChild(S.latestItems, String(item.id || '')),
    hasApprovedAncestorPlan(S.latestItems, item),
    formatTodoMetaText(item),
    wsMeta ? `${wsMeta.name}|${wsMeta.icon}|${wsMeta.color}` : '',
    row.hasChildren ? JSON.stringify(todoSubtreeProgress(S.latestItems, String(item.id || ''))) : '',
    isWatcherAutopilot(),
    S.batchSelectionMode, isBatchSelectableItem(item), selected,
    batchEntry ? [batchEntry.state, batchEntry.reason] : null,
    getCurrentLang(), narrow,
  ]);
}

/** @param {Record<string, any>} item */
function readRowWorkspaceMeta(item) {
  return resolveTodoWorkspaceMeta(item, passMemo(S.latestItems, 'workspaceIndex', () => buildTodoWorkspaceIndex()));
}

/** Repaint a row only when its signature changed. */
export function paintTodoRowIfChanged(el, row) {
  paintedRowDescriptors.set(el, row);
  const signature = computeTodoRowSignature(row);
  if (paintedRowSignatures.get(el) === signature) return false;
  paintTodoRow(el, row);
  paintedRowSignatures.set(el, signature);
  return true;
}

export function paintTodoRow(el, row) {
  const id = String(row.item.id || '');
  const status = String(row.item.status || 'idea');
  // Every write below is skipped when the value is unchanged: a full-list repaint
  // otherwise restyles and re-lays-out hundreds of rows for no visible change.
  setIfChanged(el, 'id', id);
  setIfChanged(el, 'status', status);
  const className = `todo-row todo-row--${status}`;
  if (el.className !== className) el.className = className;
  const levelText = String(row.level);
  if (el.style.getPropertyValue('--todo-level') !== levelText) el.style.setProperty('--todo-level', levelText);
  setIfChanged(el, 'level', levelText);
  setIfChanged(el, 'lastChild', row.isLastChild ? '1' : '0');
  // Ancestor tree lines that pass this row, as background stripes (see _sidebar.scss).
  const treeLines = (row.continuationLevels || [])
    .map((lvl) => `linear-gradient(var(--cr-border), var(--cr-border)) calc(0.72rem + ${lvl - 1} * 1.05rem) 0 / 1px 100% no-repeat`)
    .join(', ');
  if (el.style.getPropertyValue('--todo-tree-lines') !== treeLines) {
    if (treeLines) el.style.setProperty('--todo-tree-lines', treeLines);
    else el.style.removeProperty('--todo-tree-lines');
  }
  if (el.getAttribute('aria-level') !== String(row.level + 1)) el.setAttribute('aria-level', String(row.level + 1));
  const toggle = el.querySelector('.todo-row-toggle');
  const title = el.querySelector('.todo-row-title');
  const worktreeBadge = el.querySelector('.todo-row-worktree-badge');
  const meta = el.querySelector('.todo-row-meta');
  const badge = el.querySelector('.todo-row-badge');
  const mark = el.querySelector('.todo-row-mark');
  const grip = el.querySelector('.todo-row-grip');
  const add = el.querySelector('.todo-row-add');
  const menu = el.querySelector('.todo-row-menu');
  const main = el.querySelector('.todo-row-main');
  paintTodoStatusIcon(el, row.item, S.latestItems);
  paintTodoReviewBadge(el, row, S.latestItems);
  paintTodoRowSelection(el, row.item);
  paintTodoRowBatchBadge(el, row.item);
  if (worktreeBadge instanceof HTMLElement) {
    const usesWorktree = row.item?.executionMode === 'worktree' || row.item?.worktree?.live === true;
    worktreeBadge.hidden = !usesWorktree;
    worktreeBadge.title = t('sidebar.worktreeTitle');
    worktreeBadge.setAttribute('aria-label', t('sidebar.worktreeTitle'));
  }
  if (title) setTextIfChanged(title, String(row.item.title || ''));
  if (grip instanceof HTMLElement) grip.setAttribute('aria-label', t('todo.dragHandle'));
  if (main instanceof HTMLElement) main.setAttribute('aria-label', t('todo.editTask'));
  if (menu instanceof HTMLElement) {
    menu.setAttribute('aria-label', t('todo.rowMenu'));
    menu.title = t('todo.rowMenu');
  }
  paintTodoStageStepper(el, row.item, S.latestItems);
  const metaText = formatTodoMetaText(row.item);
  const progress = row.hasChildren ? todoSubtreeProgress(S.latestItems, id) : null;
  const showWorkspaceBadge = row.level === 0 && isTodoAllWorkspacesScope() && !isTodoGroupedByWorkspace();
  const wsMeta = showWorkspaceBadge ? readRowWorkspaceMeta(row.item) : null;
  if (meta instanceof HTMLElement) {
    meta.hidden = !metaText && !progress && !wsMeta;
    // A parent leads its meta line with "done/total" leaves, like the chat list counters.
    // Flat all-workspaces root rows lead with the workspace marker and name, like flat Chats.
    const progressText = progress ? `${progress.done}/${progress.total}` : '';
    const wsKey = wsMeta ? `${wsMeta.name}|${wsMeta.icon}|${wsMeta.color}` : '';
    const metaKey = wsKey + '\u0001' + progressText + '\u0001' + metaText;
    if (meta.dataset.paintKey !== metaKey) {
      meta.dataset.paintKey = metaKey;
      const nodes = [];
      if (wsMeta) {
        const wsEl = document.createElement('span');
        wsEl.className = 'todo-row-workspace';
        if (wsMeta.icon || wsMeta.color) wsEl.appendChild(createWorkspaceMarkerElement(wsMeta));
        const wsName = document.createElement('span');
        wsName.className = 'todo-row-workspace-name';
        wsName.textContent = wsMeta.name;
        wsEl.appendChild(wsName);
        nodes.push(wsEl);
      }
      if (progress) {
        const chip = document.createElement('span');
        chip.className = 'todo-row-progress';
        chip.textContent = progressText;
        chip.title = t('todo.subtreeProgress', { done: progress.done, total: progress.total });
        nodes.push(chip);
      }
      if (metaText) nodes.push(document.createTextNode(metaText));
      if (nodes.length) meta.replaceChildren(...nodes);
      else meta.textContent = '';
    }
  }
  if (toggle instanceof HTMLButtonElement) {
    toggle.hidden = !row.hasChildren;
    toggle.textContent = '';
    const icon = document.createElement('span');
    icon.className = `mdi ${row.collapsed ? 'mdi-chevron-right' : 'mdi-chevron-down'}`;
    icon.setAttribute('aria-hidden', 'true');
    toggle.appendChild(icon);
    toggle.setAttribute('aria-label', row.collapsed ? t('todo.expand') : t('todo.collapse'));
    if (row.hasChildren) el.setAttribute('aria-expanded', row.collapsed ? 'false' : 'true');
    else el.removeAttribute('aria-expanded');
  }
  const claimedBy = String(row.item?.claimedByChatId || '').trim();
  const isClaimed = !!claimedBy;
  const isQueued = !isClaimed && status === 'ready' && isWatcherAutopilot();
  const isIntegrationReady = isTodoAwaitingIntegration(row.item);
  const isIntegrationReviewBlocked = isTodoIntegrationBlockedByReview(row.item);
  // Applied to the working directory; target-branch proof is still required.
  const isIntegrationApplied = isIntegrationReady && !!String(row.item?.integration?.appliedAt || '').trim();
  const isSmartMerging = isIntegrationReady && String(row.item?.integration?.reason || '') === 'smart_merge_running';
  const integrationLabel = isSmartMerging
    ? t('todo.smartMergeRunningBadge')
    : isIntegrationApplied
      ? t('todo.integrationAppliedBadge')
      : isIntegrationReviewBlocked ? t('todo.integrationReviewFailed') : t('todo.integrationReady');
  const showIntegrationReviewFailed = isIntegrationReviewBlocked && !isSmartMerging && !isIntegrationApplied;
  const assigneeBadge = formatTodoAssigneeBadge(row.item);
  let badgeFull = '';
  let badgeKind = '';
  if (isIntegrationReady) {
    badgeFull = integrationLabel;
    badgeKind = 'integration';
  } else if (isClaimed) {
    badgeFull = t('todo.claimedBy', { chat: claimedBy.slice(0, 8) });
    badgeKind = 'claimed';
  } else if (isQueued) {
    badgeFull = t('todo.queued');
    badgeKind = 'queued';
  } else if (row.item?.reservedBy?.kind === 'operator' && Date.parse(String(row.item.reservedBy.until || '')) > Date.now()) {
    badgeFull = t('todo.operatorReserved');
    badgeKind = 'operator-reserved';
  } else {
    badgeFull = assigneeBadge || (row.item?.priority && row.item.priority !== 'normal' ? t(`todo.priority${String(row.item.priority).replace(/^./, (c) => c.toUpperCase())}`) : '');
  }
  if (badge instanceof HTMLElement) {
    const narrow = isNarrowViewport();
    const badgeText = narrow && !isClaimed && !isQueued && !isIntegrationReady
      ? String(row.item?.assignee?.harness || '').trim()
      : badgeFull;
    // The integration label is already shown by the row mark; do not repeat it.
    badge.hidden = !badgeText || isIntegrationReady;
    badge.textContent = badgeText;
    badge.dataset.kind = badgeKind;
    if (isClaimed) badge.title = t('todo.claimedBy', { chat: claimedBy });
    else if (badgeFull) badge.title = badgeFull;
    else badge.removeAttribute('title');
  }
  const isReviewedOpen = !row.hasChildren && isTodoReviewedButOpen(row.item, S.latestItems);
  paintTodoRowClose(el, row.item, isReviewedOpen);
  // Finished work is not "ready to start" nor "waiting on a dependency".
  // Deferred work is neither ready nor blocked; it only flags a passed revisit date.
  /** @type {string} */
  let markKind = readTodoRowPaintMark(S.latestItems, row.item, { reviewedOpen: isReviewedOpen, policy: getWatcherView()?.watcher?.policy });
  if (status === 'deferred' && isTodoDeferredOverdue(row.item)) markKind = 'overdue';
  if (isIntegrationReady) markKind = 'integration';
  if (mark instanceof HTMLElement) {
    mark.hidden = !markKind;
    const blockKind = markKind === 'blocked' ? readTodoRowBlockKind(S.latestItems, row.item) : '';
    mark.textContent = markKind === 'integration'
      ? integrationLabel
      : markKind === 'overdue'
        ? t('todo.deferredOverdue')
        : blockKind === 'action'
        ? t('todo.blockedAction')
        : blockKind === 'dependency'
          ? t('todo.blockedDependency')
          : markKind === 'blocked' ? t('todo.blocked') : markKind === 'waiting_plan' ? t('todo.waitingPlan') : t('todo.ready');
    mark.dataset.mark = markKind === 'integration'
      ? (showIntegrationReviewFailed ? 'review-failed' : 'integration')
      : (blockKind ? `blocked-${blockKind}` : markKind);
    // Narrow rows show blocked marks as an icon; the text stays in aria-label/title.
    const iconOnly = (markKind === 'blocked' || markKind === 'integration') && isNarrowViewport();
    mark.dataset.label = mark.textContent;
    if (iconOnly) {
      mark.setAttribute('data-icon-only', '');
      mark.textContent = '';
      const markIcon = document.createElement('span');
      markIcon.className = `mdi ${markKind === 'integration' && !showIntegrationReviewFailed ? 'mdi-source-merge' : blockKind === 'dependency' ? 'mdi-timer-sand' : 'mdi-alert-circle-outline'}`;
      markIcon.setAttribute('aria-hidden', 'true');
      mark.appendChild(markIcon);
    } else {
      mark.removeAttribute('data-icon-only');
    }
    const blockedReason = String(row.item?.blockedReason || '').trim();
    const blockDetail = markKind === 'integration'
      ? (isSmartMerging
        ? t('todo.smartMergeRunningHint')
        : isIntegrationApplied
          ? t('todo.integrationWorkingDirectoryHint')
          : isIntegrationReviewBlocked ? t('todo.integrationReviewFailedHint') : t('todo.integrationReadyHint'))
      : blockKind === 'action'
        ? blockedReason
        : blockKind === 'dependency' ? t('todo.blockedDependencyHint') : '';
    if (blockDetail) {
      mark.title = blockDetail;
      mark.setAttribute('aria-label', `${mark.dataset.label}: ${blockDetail}`);
    } else if (iconOnly) {
      mark.title = String(mark.dataset.label || '');
      mark.setAttribute('aria-label', String(mark.dataset.label || ''));
    } else {
      mark.removeAttribute('title');
      mark.removeAttribute('aria-label');
    }
  }
  if (add instanceof HTMLButtonElement) {
    const allowed = canAddTodoChild(S.latestItems, id);
    add.disabled = !allowed;
    add.setAttribute('aria-label', t('todo.addChild'));
    add.title = allowed ? t('todo.addChild') : t('todo.depthLimit');
  }
}

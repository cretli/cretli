import * as api from '../../../core/api/index.js';
import { createTodoFieldSaver } from '../todoFieldSaver.js';
import { createTodoReviewRefresher } from '../todoReviewRefresh.js';
import { t } from '../../../i18n/index.js';
import {
  getTodoWorkspaceFolder,
  isTodoAllWorkspacesScope,
  resolveTodoItemWorkspace,
  todoWorkspaceMatches,
} from '../todoWorkspaceScope.js';
import { deferTodoItem, restoreTodoItem } from './todoAgentStart.js';
import { resetBatchWorkspaceView } from './todoBatchFlow.js';
import { disposeAllRowMenus } from './todoCardActions.js';
import { findItem, syncEditorItem } from './todoDetail.js';
import {
  buildAllScopePageParams,
  buildServerPageQueryKey,
  refreshTodoList,
  shouldUseAllScopeServerPaging,
} from './todoListRefresh.js';
import { setEditorSaveState, setStatus } from './todoPanelContext.js';
import { REVIEW_REFRESH_DEBOUNCE_MS, S, SAVE_SLOW_MS, detailCache } from '../state/todoPanelState.js';
import { closeEditor } from '../views/todoEditor.js';
import { renderList } from '../views/todoListRender.js';
import { deleteTodoWithConfirm, openWatcherChat } from '../views/todoRowMenu.js';

export function clearSaveSlowTimer() {
  if (S.saveSlowTimer) clearTimeout(S.saveSlowTimer);
  S.saveSlowTimer = 0;
}

/**
 * Optimistic single-field saves: the UI changes first, one PATCH follows, and a
 * failed request restores the previous value without reloading the tree.
 */
export const todoFieldSaver = createTodoFieldSaver({
  patch: (id, payload) => {
    const ws = resolveTodoItemWorkspace(findItem(id));
    if (ws.explicitWorkspace) {
      return api.patchTodo(id, {
        ...payload,
        workspaceFolder: ws.workspaceFolder,
        ...(ws.workspaceId ? { workspaceId: ws.workspaceId } : {}),
      }, { explicitWorkspace: true });
    }
    return api.patchTodo(id, payload);
  },
  read: (id, field) => findItem(id)?.[field],
  applyOptimistic: (id, field, value) => {
    S.latestItems = S.latestItems.map((row) => (String(/** @type {{ id?: string }} */ (row)?.id || '') === id ? { ...row, [field]: value } : row));
    renderList({ items: S.latestItems });
  },
  onSaving: () => {
    clearSaveSlowTimer();
    setEditorSaveState('saving', t('todo.saving'));
    S.saveSlowTimer = setTimeout(() => setEditorSaveState('saving', t('todo.savingSlow')), SAVE_SLOW_MS);
  },
  onSaved: (_id, _field, data) => {
    clearSaveSlowTimer();
    setStatus(t('todo.saved'), false);
    renderList(data);
  },
  rollback: (id, field, previous, error) => {
    clearSaveSlowTimer();
    S.latestItems = S.latestItems.map((row) => (String(/** @type {{ id?: string }} */ (row)?.id || '') === id ? { ...row, [field]: previous } : row));
    renderList({ items: S.latestItems });
    setStatus(error.kind === 'network' ? t('todo.networkError') : error.message || t('todo.saveError'), true);
  },
});

/** @param {Event} e */
export async function onStatusChange(e) {
  const id = e?.detail?.id;
  if (!id) return;
  const status = e.detail?.status || e.detail?.value;
  if (!status) return;
  if (status === 'deferred') {
    const item = findItem(id);
    if (item && item.status !== 'deferred') void deferTodoItem(item);
    return;
  }
  if (status === 'idea' && findItem(id)?.status === 'deferred') {
    void restoreTodoItem(findItem(id));
    return;
  }
  await todoFieldSaver.save(String(id), 'status', status);
}

/** @param {Event} e */
export async function onTitleBlur(e) {
  const id = e?.detail?.id;
  if (!id) return;
  const title = String(e?.detail?.title || '').trim();
  if (!title) {
    setStatus(t('todo.titleRequired'), true);
    syncEditorItem();
    S.editorCard?.requestUpdate();
    return;
  }
  await todoFieldSaver.save(String(id), 'title', title);
}

/** @param {Event} e */
export async function onBodyBlur(e) {
  const id = e?.detail?.id;
  if (!id) return;
  await todoFieldSaver.save(String(id), 'body', String(e?.detail?.body || ''));
}

/** @param {Event} e */
export async function onPlanApprove(e) {
  const id = String(e?.detail?.id || '').trim();
  const updatedAt = String(e?.detail?.updatedAt || '').trim();
  if (!id) return;
  try {
    const ws = resolveTodoItemWorkspace(findItem(id));
    const payload = {
      plan: { approvedAt: new Date().toISOString() },
      expectedUpdatedAt: updatedAt || undefined,
      ...(ws.explicitWorkspace ? {
        workspaceFolder: ws.workspaceFolder,
        ...(ws.workspaceId ? { workspaceId: ws.workspaceId } : {}),
      } : {}),
    };
    const data = await api.patchTodo(id, payload, ws.explicitWorkspace ? { explicitWorkspace: true } : undefined);
    if (!data?.ok) {
      setStatus(data?.error || t('todo.planApproveError'), true);
      refreshTodoList();
      return;
    }
    setStatus(t('todo.planApproved'));
    renderList(data);
  } catch {
    setStatus(t('todo.planApproveError'), true);
    refreshTodoList();
  }
}

/** @param {Event} e */
export async function onDelete(e) {
  const id = e?.detail?.id;
  if (!id) return;
  await deleteTodoWithConfirm(String(id));
}

export function resetTodoWorkspaceView() {
  const nextScope = isTodoAllWorkspacesScope() ? 'all' : 'workspace';
  const scopeUnchanged = S.latestScope === nextScope
    && (nextScope === 'all' || todoWorkspaceMatches(S.latestWorkspaceFolder));
  if (scopeUnchanged) return;
  closeEditor();
  S.pendingParentId = '';
  S.pendingWorkspaceContext = null;
  document.getElementById('todo-new-modal')?.setAttribute('hidden', '');
  disposeAllRowMenus();
  S.latestItems = [];
  S.latestListRev = '';
  S.lastPaintSkipKey = '';
  detailCache.clear();
  S.latestScope = nextScope;
  S.latestWorkspaceFolder = getTodoWorkspaceFolder();
  if (S.listEl) S.listEl.textContent = '';
  if (S.hintEl) {
    S.hintEl.textContent = '';
    S.hintEl.hidden = true;
  }
  resetBatchWorkspaceView();
  setStatus('');
}

export function onTodoWorkspaceChange() {
  resetTodoWorkspaceView();
  if (document.getElementById('todo-panel')?.classList.contains('active')) {
    return refreshTodoList();
  }
}

export function getReviewRefresher() {
  if (S.reviewRefresher) return S.reviewRefresher;
  S.reviewRefresher = createTodoReviewRefresher({
    debounceMs: REVIEW_REFRESH_DEBOUNCE_MS,
    isActive: () => {
      const sidebarTree = document.getElementById('sidebar-todo-body');
      return !!S.editorTodoId
        || !!document.getElementById('todo-panel')?.classList.contains('active')
        || (!!sidebarTree && !sidebarTree.hidden && !document.getElementById('app-sidebar')?.hidden);
    },
    load: async () => {
      const allScope = isTodoAllWorkspacesScope();
      const folder = getTodoWorkspaceFolder();
      const generation = S.refreshGeneration;
      const useServerPage = shouldUseAllScopeServerPaging();
      const loadedLimit = Math.min(500, Math.max(80, S.serverPage?.enabled ? S.serverPage.offset + S.serverPage.limit : 80));
      const page = useServerPage ? { ...buildAllScopePageParams(0), limit: loadedLimit } : null;
      const data = await api.getTodos(folder, {
        slim: true,
        scope: allScope ? 'all' : 'workspace',
        ...(page ? { page } : {}),
      });
      // A newer full refresh or a workspace/scope switch owns the list now.
      if (generation !== S.refreshGeneration || isTodoAllWorkspacesScope() !== allScope) return null;
      if (!allScope && !todoWorkspaceMatches(folder)) return null;
      if (!data?.ok || !Array.isArray(data.items)) return null;
      if (!allScope && data.cwd && folder && !todoWorkspaceMatches(data.requestedFolder || data.cwd, folder)) return null;
      if (useServerPage && data.paged === true && page) {
        S.serverPage = {
          enabled: true,
          offset: Number(data.offset || 0),
          limit: Number(data.limit || loadedLimit),
          hasMore: Boolean(data.hasMore),
          loading: false,
          queryKey: buildServerPageQueryKey(page),
          counts: data.counts || null,
        };
      }
      return data;
    },
    apply: (data) => renderList(data),
  });
  return S.reviewRefresher;
}

/**
 * Server pushed a `todo.review` refresh frame (or the socket reconnected, in
 * which case the frame has no todo id and may have been missed). A frame for
 * another selected workspace is ignored in single-workspace mode.
 *
 * @param {CustomEvent<{ workspaceFolder?: string, todoId?: string }>} [event]
 */
export function onTodoReviewChanged(event) {
  const folder = String(event?.detail?.workspaceFolder || '').trim();
  if (!isTodoAllWorkspacesScope() && folder && !todoWorkspaceMatches(folder)) return;
  getReviewRefresher().schedule();
}

/**
 * Open a reviewer's delegation report from the details panel. The persisted
 * snapshot carries no chat id and the list read never computes the link state,
 * so it is resolved lazily here (one cheap request per click, §11.3). The
 * resolved state is handed back to the badge so the row shows `trimmed`,
 * `chat deleted`, etc., and the outcome is also reported in the panel status.
 *
 * @param {CustomEvent<{ delegationId?: string, setLinkState?: (state: string) => void }>} event
 */
export async function onReviewOpenReport(event) {
  const delegationId = String(event?.detail?.delegationId || '').trim();
  if (!delegationId) return;
  const setLinkState = typeof event?.detail?.setLinkState === 'function' ? event.detail.setLinkState : null;
  try {
    const link = await api.getDelegationReportLink(delegationId);
    if (!link?.ok) {
      // 404 means the record is gone (or not visible in this workspace).
      const gone = link?.status === 404 || /not found/i.test(String(link?.error || ''));
      if (gone) {
        setLinkState?.('delegation_missing');
        setStatus(t('todo.reviewReport.delegation_missing'), true);
        return;
      }
      setStatus(t('todo.reviewOpenFailed'), true);
      return;
    }
    const state = String(link.reportLinkState || '').trim();
    if (state) setLinkState?.(state);
    if (state === 'report_missing' || state === 'chat_deleted' || state === 'delegation_missing') {
      setStatus(t(`todo.reviewReport.${state}`), true);
      return;
    }
    const chatId = String(link.chatId || '').trim();
    if (!chatId) {
      setStatus(t('todo.reviewReport.chat_deleted'), true);
      return;
    }
    if (state === 'report_trimmed') setStatus(t('todo.reviewReport.trimmedNotice'), false);
    openWatcherChat(chatId);
  } catch {
    setStatus(t('todo.reviewOpenFailed'), true);
  }
}

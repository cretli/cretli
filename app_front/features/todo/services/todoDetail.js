import { t } from '../../../i18n/index.js';
import { buildTodoProgress } from '../todoProgress.js';
import * as api from '../../../core/api/index.js';
import { mergeCachedDetail } from '../todoDetailCache.js';
import { getChatsList, getTerminalStateMetaPublic } from '../../chat/index.js';
import { resolveTodoStatusIcon } from '../todoStatusIcon.js';
import { hasApprovedAncestorPlan } from '../state/todoStage.js';
import {
  getTodoWorkspaceFolder,
  resolveTodoItemWorkspace,
  todoWorkspaceMatches,
  isTodoAllWorkspacesScope,
} from '../todoWorkspaceScope.js';
import { S, detailCache, detailInFlight } from '../state/todoPanelState.js';
import { closeEditor, openEditor } from '../views/todoEditor.js';
import { renderList } from '../views/todoListRender.js';
import { openLatestTodoChat } from '../views/todoRowMenu.js';

/** @param {Record<string, any>} row */
function readLeafActivity(row) {
  const { tone } = resolveTodoStatusIcon(row, S.latestItems, getChatsList(), getTerminalStateMetaPublic);
  return tone === 'active' || tone === 'waiting' ? tone : '';
}

/** A subtask shows the way back to its parent instead of a generic heading. */
function syncEditorHeading(item) {
  const parent = item.parentId ? findItem(String(item.parentId)) : null;
  const title = String(parent?.title || '').trim() || t('todo.progressHeading');
  S.editorDialog.heading = parent ? '' : title;
  if (!S.editorBack) return;
  S.editorBack.hidden = !parent;
  S.editorBack.dataset.id = String(parent?.id || '');
  S.editorBack.title = t('todo.progressBack', { title });
  S.editorBack.querySelector('.todo-editor-back-title').textContent = title;
}

/** Feeds the editor card with the origin todo and the follow-ups created from this one. */
export function applyEditorRelatedTodos(item) {
  S.editorCard.progress = S.editorCard.hasChildren ? buildTodoProgress(S.latestItems, item.id, readLeafActivity) : null;
  syncEditorHeading(item);
  const sourceId = String(item?.sourceTodoId || '');
  const source = sourceId ? S.latestItems.find((row) => String(row?.id || '') === sourceId) : null;
  S.editorCard.sourceTodo = sourceId ? { id: sourceId, title: source?.title || '' } : null;
  S.editorCard.followUps = S.latestItems
    .filter((row) => String(row?.sourceTodoId || '') === String(item.id))
    .map((row) => ({ id: row.id, title: row.title }));
}

/**
 * @param {Record<string, any>} item
 * @returns {Record<string, any>}
 */
export function applyCachedDetail(item) {
  return mergeCachedDetail(item, detailCache.get(String(item?.id || '')));
}

/**
 * Remember the heavy fields of a full (non-lean) item, e.g. a PATCH response.
 *
 * @param {Record<string, any>} item
 */
export function rememberDetail(item) {
  if (!item?.id || item.listSlim === true) return;
  detailCache.set(String(item.id), {
    updatedAt: String(item.updatedAt || ''),
    body: item.body,
    plan: item.plan,
    changelog: item.changelog,
    review: item.review,
    execution: item.execution,
    integrationSummary: item.integrationSummary,
    worktree: item.worktree,
    integration: item.integration,
    leafMaterial: item.leafMaterial,
    chats: Array.isArray(item.chats) ? item.chats : undefined,
    chatTitles: new Map((Array.isArray(item.chats) ? item.chats : []).map((chat) => [String(chat?.id || ''), String(chat?.title || '')])),
  });
}

/**
 * Fetch the complete todo and fold it into the in-memory list.
 *
 * @param {string} id
 * @returns {Promise<boolean>} true when the item now carries full detail
 */
export function loadTodoDetail(id) {
  const todoId = String(id || '');
  const pending = detailInFlight.get(todoId);
  if (pending) return pending;
  const existingItem = findItem(todoId);
  const ws = resolveTodoItemWorkspace(existingItem);
  const folder = ws.workspaceFolder;
  const scopeAtStart = S.latestScope;
  const promise = api.getTodo(
    todoId,
    folder,
    ws.explicitWorkspace ? { explicitWorkspace: true, workspaceId: ws.workspaceId } : undefined,
  ).then((data) => {
    if (!data?.ok || !data.item) return false;
    if (S.latestScope !== scopeAtStart) return false;
    if (scopeAtStart !== 'all' && !todoWorkspaceMatches(folder)) return false;
    const enrichedItem = ws.explicitWorkspace
      ? {
        ...data.item,
        workspaceFolder: data.item.workspaceFolder || ws.workspaceFolder,
        ...(ws.workspaceId && !data.item.workspaceId ? { workspaceId: ws.workspaceId } : {}),
        ...(ws.workspaceFile && !data.item.workspaceFile ? { workspaceFile: ws.workspaceFile } : {}),
      }
      : data.item;
    rememberDetail(enrichedItem);
    const index = S.latestItems.findIndex((row) => String(row?.id || '') === todoId);
    if (index >= 0 && S.latestItems[index].listSlim === true) {
      // The fetched detail is newer than the lean row, so adopt it as is; going
      // through applyCachedDetail would reject it when chats moved since the list.
      S.latestItems[index] = enrichedItem;
    }
    return findItem(todoId)?.listSlim !== true;
  }).catch(() => false).finally(() => {
    detailInFlight.delete(todoId);
  });
  detailInFlight.set(todoId, promise);
  return promise;
}

/**
 * Item with complete detail, loading it when the list row is lean.
 *
 * @param {string} id
 * @returns {Promise<Record<string, any> | null>}
 */
export async function findItemWithDetail(id) {
  const item = findItem(id);
  if (!item || item.listSlim !== true) return item || null;
  await loadTodoDetail(id);
  return findItem(id);
}

/**
 * @param {string} id
 * @returns {Record<string, any> | undefined}
 */
export function findItem(id) {
  if (S.latestScope !== 'all' && !todoWorkspaceMatches(S.latestWorkspaceFolder)) return null;
  return S.latestItems.find((item) => String(item?.id || '') === id) || null;
}

/**
 * @param {object | null} item
 * @returns {{ id: string, title: string, status: string } | null}
 */
export function summarizeTodo(item) {
  if (!item?.id) return null;
  return {
    id: String(item.id),
    title: String(item.title || ''),
    status: String(item.status || ''),
  };
}

/**
 * Load one todo into the in-memory list when the panel has not fetched it yet.
 *
 * @param {string} id
 * @returns {Promise<object | null>}
 */
export async function ensureTodoLoaded(id) {
  const todoId = String(id || '').trim();
  if (!todoId) return null;
  const cached = findItem(todoId);
  if (cached) return cached;
  const folder = getTodoWorkspaceFolder();
  // Load the same scope the list shows: a single-workspace payload must not stand
  // in for the combined list. In server-paginated all-workspaces mode, try a
  // lightweight point read first to avoid downloading every workspace's list.
  const allScope = isTodoAllWorkspacesScope();
  if (allScope && S.serverPage?.enabled) {
    try {
      const single = await api.getTodo(todoId, folder);
      if (single?.ok && single.item) {
        rememberDetail(single.item);
        // The editor reads the in-memory list, and this todo may be on a page not loaded yet.
        if (!S.latestItems.some((row) => String(row?.id || '') === todoId)) S.latestItems = [...S.latestItems, single.item];
        return single.item;
      }
    } catch { /* fall through to list fetch when item belongs to another workspace */ }
  }
  const data = await api.getTodos(folder, { slim: true, scope: allScope ? 'all' : 'workspace' });
  if (!todoWorkspaceMatches(folder) || !data?.ok || !Array.isArray(data.items)) return null;
  if (isTodoAllWorkspacesScope() !== allScope) return null;
  if (!allScope && data.cwd && folder && !todoWorkspaceMatches(data.requestedFolder || data.cwd, folder)) return null;
  if (S.listEl) {
    renderList(data);
  } else {
    S.latestWorkspaceFolder = folder;
    S.latestScope = allScope ? 'all' : 'workspace';
    S.latestItems = data.items.map(applyCachedDetail);
  }
  return findItem(todoId);
}

/**
 * Open one task in the editor dialog, over whatever is on screen. It never
 * opens the sidebar: on a phone the drawer would cover the chat behind the
 * dialog. A `/todo` route shows the sidebar list on its own.
 *
 * @param {string} id
 * @returns {Promise<boolean>}
 */
export async function openTodo(id) {
  const item = await ensureTodoLoaded(id);
  if (!item) return false;
  openEditor(String(item.id));
  return true;
}

/**
 * Open the newest chat for a todo, or start an agent when none exists.
 *
 * @param {string} id
 * @returns {Promise<boolean>}
 */
export async function continueTodo(id) {
  const item = await ensureTodoLoaded(id);
  if (!item) return false;
  openLatestTodoChat(item);
  return true;
}

/**
 * @param {string} id
 * @returns {Promise<{ id: string, title: string, status: string } | null>}
 */
export async function loadTodoSummary(id) {
  const item = await ensureTodoLoaded(id);
  return summarizeTodo(item);
}

export function syncEditorItem() {
  if (!S.editorCard || !S.editorTodoId) return;
  const shown = S.editorCard.item;
  if (S.serverPage?.enabled && String(shown?.id || '') === S.editorTodoId && !findItem(S.editorTodoId)) {
    // A server page holds only part of the list, so a missing row does not mean a deleted todo.
    S.latestItems = [...S.latestItems, shown];
  }
  const item = findItem(S.editorTodoId);
  if (!item) {
    closeEditor();
    return;
  }
  if (item.listSlim === true) {
    // A refresh replaced the full item with a lean row; keep the card on its
    // current item until the detail for the new revision arrives.
    void loadTodoDetail(S.editorTodoId).then((ok) => { if (ok) syncEditorItem(); });
    return;
  }
  S.editorCard.item = item;
  if (S.editorAttachments) S.editorAttachments.item = item;
  S.editorCard.statusIcon = resolveTodoStatusIcon(item, S.latestItems, getChatsList(), getTerminalStateMetaPublic);
  S.editorCard.planInherited = hasApprovedAncestorPlan(S.latestItems, item);
  S.editorCard.hasChildren = S.latestItems.some((row) => row.parentId === item.id);
  applyEditorRelatedTodos(item);
}

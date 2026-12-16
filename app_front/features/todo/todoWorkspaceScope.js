import {
  getViewContextRuntimeScope,
  getViewContextState,
} from '../../app/appShell/viewContextBridge.js';
import { readSidebarOnlyActiveWorkspaceFlag } from '../sidebar/sidebarOnlyActiveFilter.js';
import { readGroupByWorkspaceFlag } from '../sidebar/state/sidebarPersistence.js';

/** @type {() => any[]} */
let workspacesListLookup = () => [];
/** @type {(sidebarKey: string) => string} */
let preferredWorkspaceFolderLookup = () => '';

/**
 * Connect the Todo panel to the app shell's workspace catalog so all-workspaces
 * mode uses the exact same workspace names, icons, colors, and folders as Chats.
 *
 * @param {() => any[]} getWorkspaces
 * @param {(sidebarKey: string) => string} getPreferredFolder
 */
export function setTodoWorkspacesLookup(getWorkspaces, getPreferredFolder) {
  workspacesListLookup = typeof getWorkspaces === 'function' ? getWorkspaces : () => [];
  preferredWorkspaceFolderLookup = typeof getPreferredFolder === 'function' ? getPreferredFolder : () => '';
}

/** @returns {any[]} */
export function getTodoWorkspacesList() {
  const list = workspacesListLookup();
  return Array.isArray(list) ? list : [];
}

/**
 * @param {string} sidebarKey
 * @returns {string}
 */
export function getTodoPreferredWorkspaceFolder(sidebarKey) {
  return String(preferredWorkspaceFolderLookup(sidebarKey) || '').trim();
}

/** True when the sidebar workspace picker is on "All workspaces". */
export function isTodoAllWorkspacesScope() {
  return !readSidebarOnlyActiveWorkspaceFlag();
}

/** True when all workspaces are shown and "Group by workspace" is enabled. */
export function isTodoGroupedByWorkspace() {
  return isTodoAllWorkspacesScope() && readGroupByWorkspaceFlag();
}

/** TODO requests must follow the client workspace, not the server's shared cwd. */
export function getTodoWorkspaceFolder() {
  const fromStore = String(/** @type {any} */ (getViewContextState())?.runtime?.workspaceFolder || '').trim();
  if (fromStore) return fromStore;
  return getViewContextRuntimeScope().workspaceFolder || '';
}

/** The registered workspace (its `.code-workspace` id) the list belongs to; empty for a bare folder. */
export function getTodoWorkspaceFile() {
  const fromStore = String(/** @type {any} */ (getViewContextState())?.runtime?.workspaceFile || '').trim();
  if (fromStore) return fromStore;
  return getViewContextRuntimeScope().workspaceFile || '';
}

/**
 * Storage key suffix for per-list UI state: the workspace, falling back to the
 * folder only outside a registered workspace.
 */
export function todoListScopeKey() {
  return getTodoWorkspaceFile() || getTodoWorkspaceFolder() || 'default';
}

export function normalizeTodoWorkspaceFolder(folder) {
  const value = String(folder || '').trim().replace(/\\/g, '/');
  return value.replace(/\/+$/, '') || (value ? '/' : '');
}

export function todoWorkspaceMatches(folder, activeFolder = getTodoWorkspaceFolder()) {
  return normalizeTodoWorkspaceFolder(folder) === normalizeTodoWorkspaceFolder(activeFolder);
}

/**
 * Resolve the owning workspace of a todo item (falling back to the active
 * workspace when the item carries no workspace metadata).
 *
 * @param {Record<string, any> | null | undefined} item
 * @returns {{ workspaceFolder: string, workspaceFile: string, workspaceId: string, explicitWorkspace: boolean }}
 */
export function resolveTodoItemWorkspace(item) {
  const itemFolder = String(item?.workspaceFolder || '').trim();
  if (itemFolder) {
    return {
      workspaceFolder: itemFolder,
      workspaceFile: String(item?.workspaceFile || '').trim(),
      workspaceId: String(item?.workspaceId || '').trim(),
      explicitWorkspace: true,
    };
  }
  return {
    workspaceFolder: getTodoWorkspaceFolder(),
    workspaceFile: getTodoWorkspaceFile(),
    workspaceId: '',
    explicitWorkspace: false,
  };
}

/**
 * True when two todo items belong to the same workspace (used to prevent
 * cross-workspace drag-and-drop nesting/reordering in all-workspaces view).
 *
 * @param {Record<string, any> | null | undefined} a
 * @param {Record<string, any> | null | undefined} b
 */
export function sameTodoItemWorkspace(a, b) {
  const fa = normalizeTodoWorkspaceFolder(a?.workspaceFolder || '');
  const fb = normalizeTodoWorkspaceFolder(b?.workspaceFolder || '');
  if (!fa && !fb) return true;
  return fa === fb;
}

/**
 * Merge a single-workspace mutation response (`{ items, cwd, workspaceId }`)
 * into the combined all-workspaces list without dropping other workspaces.
 *
 * @param {Array<Record<string, any>>} currentItems
 * @param {{ items?: Array<Record<string, any>>, cwd?: string, requestedFolder?: string, workspaceId?: string, scope?: string } | null | undefined} data
 * @param {{ workspaceFolder?: string, workspaceFile?: string, workspaceId?: string }} [fallbackScope]
 * @returns {Array<Record<string, any>>}
 */
export function mergeScopedTodoPayload(currentItems, data, fallbackScope = {}) {
  const incoming = Array.isArray(data?.items) ? data.items : [];
  if (data?.scope === 'all') return incoming;
  const targetFolder = String(data?.cwd || data?.requestedFolder || fallbackScope.workspaceFolder || '').trim();
  const targetNorm = normalizeTodoWorkspaceFolder(targetFolder);
  if (!targetNorm) return incoming;
  const existing = Array.isArray(currentItems) ? currentItems : [];
  const sample = existing.find((row) => normalizeTodoWorkspaceFolder(row?.workspaceFolder || '') === targetNorm);
  const workspaceId = String(data?.workspaceId || fallbackScope.workspaceId || sample?.workspaceId || '').trim();
  const workspaceFile = String(fallbackScope.workspaceFile || sample?.workspaceFile || workspaceId || '').trim();
  const stamped = incoming.map((row) => ({
    ...row,
    workspaceFolder: row?.workspaceFolder || targetFolder,
    ...(workspaceId && !row?.workspaceId ? { workspaceId } : {}),
    ...(workspaceFile && !row?.workspaceFile ? { workspaceFile } : {}),
  }));
  // The same todo may still be listed without a workspace stamp: never keep two copies.
  const incomingIds = new Set(stamped.map((row) => String(row?.id || '')));
  const kept = existing.filter((row) => normalizeTodoWorkspaceFolder(row?.workspaceFolder || '') !== targetNorm
    && !incomingIds.has(String(row?.id || '')));
  return [...kept, ...stamped];
}

export function todoWorkspaceQuery(folder = getTodoWorkspaceFolder()) {
  const file = getTodoWorkspaceFile();
  const parts = [];
  if (folder) parts.push(`workspaceFolder=${encodeURIComponent(folder)}`);
  if (file) parts.push(`workspaceFile=${encodeURIComponent(file)}`);
  return parts.length ? `?${parts.join('&')}` : '';
}

export function scopeTodoPayload(payload = {}) {
  const workspaceFolder = String(payload?.workspaceFolder || getTodoWorkspaceFolder()).trim();
  const workspaceFile = String(payload?.workspaceFile || getTodoWorkspaceFile()).trim();
  const scoped = workspaceFolder ? { ...payload, workspaceFolder } : { ...payload };
  if (workspaceFile) /** @type {any} */ (scoped).workspaceFile = workspaceFile;
  return scoped;
}

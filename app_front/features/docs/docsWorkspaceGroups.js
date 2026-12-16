/**
 * Multi-workspace grouping, hidden-workspace filtering, and collapse state for
 * the Docs sidebar, mirroring the Chat and Todo sidebars.
 */
import { readStorageValueWithAlias, writeStorageValueWithAlias } from '../../lib/storageKeyAlias.js';
import {
  buildTodoWorkspaceIndex,
  filterTodosByHiddenWorkspaces,
  groupTodoItemsByWorkspace,
  resolveTodoWorkspaceMeta,
} from '../todo/todoWorkspaceGroups.js';
import {
  isTodoAllWorkspacesScope,
  isTodoGroupedByWorkspace,
  normalizeTodoWorkspaceFolder,
} from '../todo/todoWorkspaceScope.js';

export const DOCS_WORKSPACE_COLLAPSE_KEY = 'cretli-docs-ws-collapsed';

export function isDocsAllWorkspacesScope() {
  return isTodoAllWorkspacesScope();
}

export function isDocsGroupedByWorkspace() {
  return isTodoGroupedByWorkspace();
}

/** @returns {Set<string>} */
export function readDocsCollapsedWorkspacesSet() {
  if (typeof localStorage === 'undefined') return new Set();
  try {
    const raw = readStorageValueWithAlias(localStorage, DOCS_WORKSPACE_COLLAPSE_KEY, '');
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.map((v) => normalizeTodoWorkspaceFolder(v)).filter(Boolean));
  } catch {
    return new Set();
  }
}

/** @param {Set<string>} values */
export function writeDocsCollapsedWorkspacesSet(values) {
  if (typeof localStorage === 'undefined') return;
  try {
    const list = [...values].map((v) => normalizeTodoWorkspaceFolder(v)).filter(Boolean);
    writeStorageValueWithAlias(localStorage, DOCS_WORKSPACE_COLLAPSE_KEY, JSON.stringify(list));
  } catch {
    // Storage is optional.
  }
}

export const buildDocsWorkspaceIndex = buildTodoWorkspaceIndex;
export const resolveDocsWorkspaceMeta = resolveTodoWorkspaceMeta;
export const filterDocsByHiddenWorkspaces = filterTodosByHiddenWorkspaces;
export const groupDocsByWorkspace = groupTodoItemsByWorkspace;

/**
 * Scope object passed to `createDocsApi` / `cr-docs-panel.setScope` for a note
 * or workspace group.
 *
 * @param {{ workspaceFolder?: string, workspaceFile?: string, workspaceId?: string }} entry
 * @returns {{ workspaceFolder?: string, workspaceFile?: string }}
 */
export function docsScopeForEntry(entry) {
  const scope = {};
  const folder = String(entry?.workspaceFolder || '').trim();
  const file = String(entry?.workspaceFile || entry?.workspaceId || '').trim();
  if (folder) scope.workspaceFolder = folder;
  if (file) scope.workspaceFile = file;
  return scope;
}

/**
 * Relative parent directory of a note path (empty for top-level notes).
 *
 * @param {string} notePath
 */
export function docsNoteParentDir(notePath) {
  const parts = String(notePath || '').split('/');
  return parts.length > 1 ? parts.slice(0, -1).join('/') : '';
}

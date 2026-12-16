/**
 * Multi-workspace grouping and metadata for the Todo sidebar, mirroring the
 * Chat sidebar's workspace order, hidden-workspace filter and markers.
 */
import { getCurrentLang } from '../../i18n/index.js';
import { readStorageValueWithAlias, writeStorageValueWithAlias } from '../../lib/storageKeyAlias.js';
import { sortSidebarWorkspaces } from '../sidebar/sidebarWorkspaceSort.js';
import { readWorkspaceOrder } from '../sidebar/sidebarWorkspaceOrder.js';
import { readHiddenWorkspacesSet, readPinActiveWorkspaceFlag } from '../sidebar/state/sidebarPersistence.js';
import {
  getTodoPreferredWorkspaceFolder,
  getTodoWorkspaceFile,
  getTodoWorkspaceFolder,
  getTodoWorkspacesList,
  normalizeTodoWorkspaceFolder,
} from './todoWorkspaceScope.js';

export const TODO_WORKSPACE_COLLAPSE_KEY = 'cretli-todo-ws-collapsed';

/** @returns {Set<string>} */
export function readTodoCollapsedWorkspacesSet() {
  if (typeof localStorage === 'undefined') return new Set();
  try {
    const raw = readStorageValueWithAlias(localStorage, TODO_WORKSPACE_COLLAPSE_KEY, '');
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.map((v) => normalizeTodoWorkspaceFolder(v)).filter(Boolean));
  } catch {
    return new Set();
  }
}

/** @param {Set<string>} values */
export function writeTodoCollapsedWorkspacesSet(values) {
  if (typeof localStorage === 'undefined') return;
  try {
    const list = [...values].map((v) => normalizeTodoWorkspaceFolder(v)).filter(Boolean);
    writeStorageValueWithAlias(localStorage, TODO_WORKSPACE_COLLAPSE_KEY, JSON.stringify(list));
  } catch {
    // Storage is optional.
  }
}

/**
 * Fallback display name from a folder or workspace file path.
 *
 * @param {string} folder
 * @param {string} [workspaceFile]
 */
function fallbackWorkspaceName(folder, workspaceFile = '') {
  const file = String(workspaceFile || '').trim();
  if (file && !file.startsWith('cretli:ws:')) {
    const base = file.replace(/.*[/\\]/, '').replace(/\.code-workspace$/, '');
    if (base) return base;
  }
  const norm = normalizeTodoWorkspaceFolder(folder);
  return norm.replace(/.*[/\\]/, '') || norm || '—';
}

/**
 * Build a lookup from normalized folder / workspaceFile / id to the sidebar
 * workspace entry so every todo item resolves to the exact name/icon/color
 * shown in the Chat sidebar.
 *
 * @param {any[]} [workspaces]
 * @param {(sidebarKey: string) => string} [getPreferredFolder]
 */
export function buildTodoWorkspaceIndex(
  workspaces = getTodoWorkspacesList(),
  getPreferredFolder = getTodoPreferredWorkspaceFolder,
) {
  const byFolder = new Map();
  const byFile = new Map();
  const byId = new Map();
  for (const ws of Array.isArray(workspaces) ? workspaces : []) {
    if (!ws || ws.isClone) continue;
    const sidebarKey = String(ws.sidebarKey || ws.workspaceFile || ws.id || '').trim();
    const folder = normalizeTodoWorkspaceFolder(
      getPreferredFolder(sidebarKey) || ws.workspaceFolder || ws.workspaceDir || '',
    );
    const file = normalizeTodoWorkspaceFolder(ws.workspaceFile || '');
    const id = String(ws.id || '').trim();
    if (folder && !byFolder.has(folder)) byFolder.set(folder, ws);
    if (file && !byFile.has(file)) byFile.set(file, ws);
    if (id && !byId.has(id)) byId.set(id, ws);
    for (const f of Array.isArray(ws.folders) ? ws.folders : []) {
      const fNorm = normalizeTodoWorkspaceFolder(f?.resolvedPath || '');
      if (fNorm && !byFolder.has(fNorm)) byFolder.set(fNorm, ws);
    }
  }
  return { byFolder, byFile, byId };
}

/**
 * Resolve display metadata for a todo item's workspace.
 *
 * @param {Record<string, any> | null | undefined} item
 * @param {ReturnType<typeof buildTodoWorkspaceIndex>} [index]
 * @returns {{
 *   key: string,
 *   sidebarKey: string,
 *   workspaceFolder: string,
 *   workspaceFile: string,
 *   workspaceId: string,
 *   name: string,
 *   icon: string,
 *   color: string,
 *   workspace: any | null,
 * }}
 */
export function resolveTodoWorkspaceMeta(item, index = buildTodoWorkspaceIndex()) {
  const folder = String(item?.workspaceFolder || '').trim();
  const folderNorm = normalizeTodoWorkspaceFolder(folder);
  const file = String(item?.workspaceFile || '').trim();
  const fileNorm = normalizeTodoWorkspaceFolder(file);
  const id = String(item?.workspaceId || '').trim();
  const ws = (id && index.byId.get(id))
    || (fileNorm && index.byFile.get(fileNorm))
    || (folderNorm && index.byFolder.get(folderNorm))
    || null;
  const sidebarKey = String(ws?.sidebarKey || ws?.workspaceFile || file || id || folderNorm || '').trim();
  const workspaceFile = String(ws?.workspaceFile || file || id || '').trim();
  const workspaceId = String(ws?.id || id || '').trim();
  const name = String(ws?.name || '').trim() || fallbackWorkspaceName(folder, workspaceFile);
  return {
    key: folderNorm || normalizeTodoWorkspaceFolder(sidebarKey) || 'default',
    sidebarKey,
    workspaceFolder: folder,
    workspaceFile,
    workspaceId,
    name,
    icon: String(ws?.icon || '').trim(),
    color: String(ws?.color || '').trim(),
    workspace: ws,
  };
}

/**
 * Drop todo items belonging to workspaces hidden via the workspace menu's eye
 * toggle. Suspended while searching, matching the Chat sidebar's rule.
 *
 * @param {Array<Record<string, any>>} items
 * @param {{
 *   searching?: boolean,
 *   hiddenKeys?: Set<string>,
 *   workspaces?: any[],
 *   getPreferredFolder?: (sidebarKey: string) => string,
 * }} [options]
 */
export function filterTodosByHiddenWorkspaces(items, options = {}) {
  const list = Array.isArray(items) ? items : [];
  if (options.searching) return list;
  const rawHidden = options.hiddenKeys instanceof Set ? options.hiddenKeys : readHiddenWorkspacesSet();
  if (!rawHidden.size) return list;
  const hidden = new Set([...rawHidden].map((k) => normalizeTodoWorkspaceFolder(k)).filter(Boolean));
  if (!hidden.size) return list;
  const index = buildTodoWorkspaceIndex(options.workspaces, options.getPreferredFolder);
  return list.filter((item) => {
    const meta = resolveTodoWorkspaceMeta(item, index);
    const candidates = [
      normalizeTodoWorkspaceFolder(meta.sidebarKey),
      normalizeTodoWorkspaceFolder(meta.workspaceFile),
      normalizeTodoWorkspaceFolder(meta.workspaceFolder),
    ].filter(Boolean);
    return !candidates.some((key) => hidden.has(key));
  });
}

/**
 * Partition visible todo items into ordered workspace groups matching the Chat
 * sidebar's workspace order (drag order, optional pin-active-on-top, locale).
 *
 * @param {Array<Record<string, any>>} items
 * @param {{
 *   workspaces?: any[],
 *   getPreferredFolder?: (sidebarKey: string) => string,
 *   activeWorkspaceFile?: string,
 *   activeWorkspaceFolder?: string,
 *   pinActiveOnTop?: boolean,
 *   order?: string[],
 *   locale?: string,
 * }} [options]
 * @returns {Array<{
 *   key: string,
 *   sidebarKey: string,
 *   workspaceFolder: string,
 *   workspaceFile: string,
 *   workspaceId: string,
 *   name: string,
 *   icon: string,
 *   color: string,
 *   isActive: boolean,
 *   items: Array<Record<string, any>>,
 * }>}
 */
export function groupTodoItemsByWorkspace(items, options = {}) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return [];
  const workspaces = Array.isArray(options.workspaces) ? options.workspaces : getTodoWorkspacesList();
  const getPreferredFolder = typeof options.getPreferredFolder === 'function'
    ? options.getPreferredFolder
    : getTodoPreferredWorkspaceFolder;
  const activeFile = normalizeTodoWorkspaceFolder(options.activeWorkspaceFile ?? getTodoWorkspaceFile());
  const activeFolder = normalizeTodoWorkspaceFolder(options.activeWorkspaceFolder ?? getTodoWorkspaceFolder());
  const index = buildTodoWorkspaceIndex(workspaces, getPreferredFolder);

  /** @type {Map<string, { meta: ReturnType<typeof resolveTodoWorkspaceMeta>, items: any[] }>} */
  const buckets = new Map();
  for (const item of list) {
    const meta = resolveTodoWorkspaceMeta(item, index);
    let bucket = buckets.get(meta.key);
    if (!bucket) {
      bucket = { meta, items: [] };
      buckets.set(meta.key, bucket);
    }
    bucket.items.push(item);
  }

  const pseudoWorkspaces = [...buckets.values()].map(({ meta }) => ({
    ...(meta.workspace || {}),
    sidebarKey: meta.sidebarKey || meta.key,
    workspaceFile: meta.workspaceFile || meta.sidebarKey || meta.key,
    workspaceFolder: meta.workspaceFolder,
    name: meta.name,
    _todoGroupKey: meta.key,
  }));

  const sorted = sortSidebarWorkspaces(pseudoWorkspaces, {
    pinActiveOnTop: options.pinActiveOnTop ?? readPinActiveWorkspaceFlag(),
    activeWorkspaceFile: activeFile,
    activeWorkspaceFolder: activeFolder,
    getPreferredWorkspaceFolder: (key) => getPreferredFolder(key)
      || pseudoWorkspaces.find((w) => w.sidebarKey === key)?.workspaceFolder || '',
    locale: options.locale || getCurrentLang(),
    order: options.order ?? readWorkspaceOrder(),
  });

  return sorted.map((ws) => {
    const bucket = buckets.get(/** @type {any} */ (ws)._todoGroupKey);
    const meta = bucket.meta;
    const isActive = (activeFolder && normalizeTodoWorkspaceFolder(meta.workspaceFolder) === activeFolder)
      || (activeFile && normalizeTodoWorkspaceFolder(meta.workspaceFile) === activeFile);
    return {
      key: meta.key,
      sidebarKey: meta.sidebarKey,
      workspaceFolder: meta.workspaceFolder,
      workspaceFile: meta.workspaceFile,
      workspaceId: meta.workspaceId,
      name: meta.name,
      icon: meta.icon,
      color: meta.color,
      isActive: Boolean(isActive),
      items: bucket.items,
    };
  });
}

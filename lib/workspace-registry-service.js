/**
 * Workspace registry service shared by the settings routes and the builtin MCP
 * registry tools: the client list with durable route keys, the in-memory
 * GET /api/workspaces cache, and a path lookup used for idempotent adds.
 *
 * Kept free of route/harness imports so the MCP catalog can load it cheaply.
 */

import fs from 'node:fs';

import { buildWorkspacesList } from './workspace-list.js';
import { applyWorkspaceRouteKeys } from './workspace-route-context.js';
import { sanitizeWorkspaces, toPosixPath } from './persist/workspace-registry.js';
import { folderRole, sanitizeWorkspaceSidebarConfig } from './persist/settings-sidebar.js';

/** @type {{ at: number, key: string, payload: Record<string, any>|null }} */
let workspacesCache = { at: 0, key: '', payload: null };

/**
 * @returns {{ at: number, key: string, payload: Record<string, any>|null }}
 */
export function readWorkspacesCache() {
  return workspacesCache;
}

/**
 * @param {{ at: number, key: string, payload: Record<string, any>|null }} next
 */
export function storeWorkspacesCache(next) {
  workspacesCache = next;
}

/** Writes that land together (an icon set for many projects) are announced once. */
const WORKSPACES_CHANGED_COALESCE_MS = 200;
/** @type {(() => void) | null} */
let workspacesChangedHook = null;
/** @type {ReturnType<typeof setTimeout> | null} */
let workspacesChangedTimer = null;

/**
 * Called shortly after a registry write, so open windows can re-read the projects.
 * A hook keeps this module free of transport imports.
 *
 * @param {(() => void) | null} hook
 */
export function setWorkspacesChangedHook(hook) {
  workspacesChangedHook = typeof hook === 'function' ? hook : null;
}

/**
 * Drop the in-memory GET /api/workspaces cache and announce the change.
 * Every registry write path calls this after saving.
 */
export function invalidateWorkspacesCache() {
  workspacesCache = { at: 0, key: '', payload: null };
  if (!workspacesChangedHook || workspacesChangedTimer) return;
  workspacesChangedTimer = setTimeout(() => {
    workspacesChangedTimer = null;
    workspacesChangedHook?.();
  }, WORKSPACES_CHANGED_COALESCE_MS);
  workspacesChangedTimer.unref?.();
}

/**
 * Build the client workspace list and attach the durable view ids
 * (`workspaceKey` / `folderKey`) beside the legacy fields. Minting new ids
 * mutates `settings`, so the caller persists it when `changed` is true.
 *
 * @param {Record<string, any>} settings
 * @returns {{ list: Array<Record<string, any>>, changed: boolean }}
 */
export function buildWorkspacesListWithRouteKeys(settings) {
  const list = buildWorkspacesList({
    registry: settings.workspaces,
    sidebarConfig: settings.workspaceSidebarConfig,
  });
  const result = applyWorkspaceRouteKeys(settings, list);
  return { list: result.workspaces, changed: result.changed };
}

/**
 * Find a registry row that already covers a path: a file workspace with the
 * same `.code-workspace` file, or any folder workspace whose sidebar overlay
 * lists the folder as enabled.
 *
 * @param {Record<string, any>} settings
 * @param {{ kind: 'file' | 'folders', workspaceFile?: string, folder?: string }} target
 * @returns {import('./persist/workspace-registry.js').WorkspaceRegistryEntry | null}
 */
export function findRegisteredWorkspaceForPath(settings, target) {
  const registry = sanitizeWorkspaces(settings?.workspaces);
  if (target?.kind === 'file') {
    const file = toPosixPath(target.workspaceFile || '');
    if (!file) return null;
    return registry.find((entry) => entry.importedFrom === file || (entry.kind === 'file' && entry.id === file)) || null;
  }
  const folder = toPosixPath(target?.folder || '');
  if (!folder) return null;
  const sidebar = sanitizeWorkspaceSidebarConfig(settings?.workspaceSidebarConfig);
  return registry.find((entry) => {
    if (entry.kind !== 'folders') return false;
    const folders = sidebar[entry.id]?.folders || {};
    return Object.entries(folders).some(
      ([folderPath, meta]) => toPosixPath(folderPath) === folder && meta?.enabled !== false,
    );
  }) || null;
}

/**
 * Registry rows whose sidebar folder list holds `folder` (enabled), any kind.
 * `skipContext` (unified project model only) ignores rows where the folder is a
 * `context` folder (no role counts as `context`); membership checks leave it off.
 *
 * @param {Record<string, any>} settings
 * @param {string} folder
 * @param {{ skipContext?: boolean }} [options]
 * @returns {import('./persist/workspace-registry.js').WorkspaceRegistryEntry[]}
 */
export function listRegisteredWorkspacesForFolder(settings, folder, options = {}) {
  const wanted = toPosixPath(folder || '');
  if (!wanted) return [];
  const sidebar = sanitizeWorkspaceSidebarConfig(settings?.workspaceSidebarConfig);
  return sanitizeWorkspaces(settings?.workspaces).filter((entry) => {
    const folders = sidebar[entry.id]?.folders || {};
    return Object.entries(folders).some(
      ([folderPath, meta]) => toPosixPath(folderPath) === wanted && meta?.enabled !== false
        && (!options.skipContext || folderRole(meta) === 'repo'),
    );
  });
}

/**
 * Folders of every enabled registry project, for work that must not depend on the header
 * selection. Disabled projects, disabled folders and folders outside the registry are left out.
 * The current project comes first (its selected folder before the others), then registry order.
 * A folder listed more than once (same real path) is returned once, for its first row.
 *
 * @param {Record<string, any>} settings
 * @returns {Array<{ dir: string, workspaceFile: string }>} `workspaceFile` is the registry id of the project
 */
export function listEnabledWorkspaceFolders(settings) {
  const sidebar = sanitizeWorkspaceSidebarConfig(settings?.workspaceSidebarConfig);
  const currentId = toPosixPath(settings?.workspaceFile || '');
  const currentFolder = toPosixPath(settings?.workspaceFolder || '');
  const rows = [];
  for (const entry of sanitizeWorkspaces(settings?.workspaces)) {
    if (sidebar[entry.id]?.enabled === false) continue;
    for (const [folderPath, meta] of Object.entries(sidebar[entry.id]?.folders || {})) {
      const dir = toPosixPath(folderPath);
      if (!dir || meta?.enabled === false) continue;
      const rank = entry.id !== currentId ? 2 : (dir === currentFolder ? 0 : 1);
      rows.push({ dir, workspaceFile: entry.id, rank });
    }
  }
  const seen = new Set();
  return rows.sort((a, b) => a.rank - b.rank).flatMap(({ dir, workspaceFile }) => {
    let real = dir;
    try { real = fs.realpathSync(dir); } catch { /* A missing folder is kept, so the caller can report it. */ }
    if (seen.has(real)) return [];
    seen.add(real);
    return [{ dir, workspaceFile }];
  });
}

/**
 * The single registry workspace a folder belongs to, or null when it is in none
 * or in several (ambiguous folders are never guessed).
 *
 * @param {Record<string, any>} settings
 * @param {string} folder
 * @param {{ skipContext?: boolean }} [options] see listRegisteredWorkspacesForFolder
 * @returns {import('./persist/workspace-registry.js').WorkspaceRegistryEntry | null}
 */
export function resolveWorkspaceForFolder(settings, folder, options = {}) {
  const rows = listRegisteredWorkspacesForFolder(settings, folder, options);
  return rows.length === 1 ? rows[0] : null;
}

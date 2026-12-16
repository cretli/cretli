/**
 * Unified project model: one shared resolver between projects and workspace folders.
 *
 * Two modes, chosen by the `meta.workspaceModel` marker in `data/projects.json`:
 *
 * - legacy (no marker): a folder sees the projects whose `workspaceFolders` list it.
 *   Every consumer keeps exactly its behaviour from before this module existed, and
 *   the invariants below only produce warnings.
 * - v2 (marker `v2`): a project is paired with one registry row (`workspaceId`) and
 *   a folder sees that project only when it is a `repo` folder of the row, enabled
 *   or disabled. `context` folders (and folders without a role) grant nothing.
 *
 * Invariants of v2 (enforced at the registry write point in a later stage):
 * - I1: every registry row has exactly one project and every project one row.
 * - I2: a `repo` path (enabled or not) belongs to at most one registry row.
 * - I3: the default folder of a row (pinned folder, else its first enabled folder,
 *   as `lib/todo-home.js` derives it) has the `repo` role.
 *
 * The pure functions take the mode and the workspace settings explicitly; the
 * `*FromStore` helpers read both for a data directory.
 */

import fs from 'node:fs';
import path from 'node:path';
import { samePath } from '../same-path.js';
import { resolveDataPath } from '../runtime-paths.js';
import { sanitizeWorkspaces, toPosixPath } from '../persist/workspace-registry.js';
import { folderRole, sanitizeWorkspaceSidebarConfig } from '../persist/settings-sidebar.js';
import { listRegisteredWorkspacesForFolder } from '../workspace-registry-service.js';
import { readWorkspaceSettingsView, resolveWorkspaceRef } from '../persist/workspaces-store.js';
import { PROJECTS_FILE_NAME, WORKSPACE_MODEL_V2 } from './store.js';
import { ProjectStoreError } from './validate.js';

export { WORKSPACE_MODEL_V2 } from './store.js';

/**
 * @typedef {{
 *   v2?: boolean,
 *   settings?: Record<string, any> | null,
 *   resolveAlias?: (ref: string) => string,
 * }} WorkspaceModelContext
 */

/** @type {Map<string, { stamp: string, v2: boolean }>} */
const modeCache = new Map();

/**
 * Is the unified project model active for this data directory? Reads only the
 * `meta.workspaceModel` marker, cached per file stamp (the hot paths ask on every
 * scope resolution). Any read problem (missing, corrupt or unreadable file, or a
 * test without an isolated data dir) means legacy: legacy never widens access.
 *
 * @param {string} [dataDir]
 * @returns {boolean}
 */
export function isWorkspaceModelV2(dataDir) {
  let file;
  try {
    file = path.join(String(dataDir || '').trim() || resolveDataPath(), PROJECTS_FILE_NAME);
  } catch {
    return false;
  }
  let stamp;
  try {
    const stat = fs.statSync(file);
    stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    modeCache.delete(file);
    return false;
  }
  const cached = modeCache.get(file);
  if (cached && cached.stamp === stamp) return cached.v2;
  let v2 = false;
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    v2 = doc?.meta?.workspaceModel === WORKSPACE_MODEL_V2;
  } catch {
    v2 = false;
  }
  modeCache.set(file, { stamp, v2 });
  return v2;
}

/**
 * Mode plus (only in v2) the workspace settings and alias resolver of a data dir.
 * Legacy mode never opens the workspaces store.
 *
 * @param {string} [dataDir]
 * @returns {WorkspaceModelContext}
 */
export function loadWorkspaceModelContext(dataDir) {
  const dir = String(dataDir || '').trim();
  if (!isWorkspaceModelV2(dir)) return { v2: false, settings: null };
  const base = dir || resolveDataPath();
  return {
    v2: true,
    settings: readWorkspaceSettingsView(base),
    resolveAlias: (ref) => resolveWorkspaceRef(base, ref)?.id || '',
  };
}

/**
 * Registry rows listing `folder` with the `repo` role, enabled or disabled.
 *
 * @param {Record<string, any> | null | undefined} settings
 * @param {string} folder
 * @returns {import('../persist/workspace-registry.js').WorkspaceRegistryEntry[]}
 */
export function listRepoWorkspacesForFolder(settings, folder) {
  const wanted = String(folder || '').trim();
  if (!wanted) return [];
  const sidebar = sanitizeWorkspaceSidebarConfig(settings?.workspaceSidebarConfig);
  return sanitizeWorkspaces(settings?.workspaces).filter((entry) => Object.entries(sidebar[entry.id]?.folders || {})
    .some(([folderPath, meta]) => folderRole(meta) === 'repo' && samePath(folderPath, wanted)));
}

/**
 * The registry row a project is paired with (by `workspaceId`, also through a
 * former id or the row UUID when `resolveAlias` is given).
 *
 * @param {any} project
 * @param {WorkspaceModelContext} ctx
 * @returns {import('../persist/workspace-registry.js').WorkspaceRegistryEntry | null}
 */
export function projectWorkspaceEntry(project, ctx) {
  const ref = String(project?.workspaceId || '').trim();
  if (!ref) return null;
  const registry = sanitizeWorkspaces(ctx?.settings?.workspaces);
  const direct = registry.find((entry) => entry.id === ref || entry.id === toPosixPath(ref));
  if (direct) return direct;
  const resolved = typeof ctx?.resolveAlias === 'function' ? String(ctx.resolveAlias(ref) || '') : '';
  return resolved ? registry.find((entry) => entry.id === resolved) || null : null;
}

/**
 * Legacy visibility rule: the folder is listed in `project.workspaceFolders`.
 *
 * @param {any} project
 * @param {string} folder
 * @returns {boolean}
 */
export function legacyProjectHasFolder(project, folder) {
  const wanted = String(folder || '').trim();
  if (!wanted) return false;
  return (Array.isArray(project?.workspaceFolders) ? project.workspaceFolders : [])
    .some((entry) => samePath(String(entry || ''), wanted));
}

/**
 * Projects visible from `folder`. v2: projects paired with a registry row that
 * holds the folder as `repo` (enabled or not). Legacy: `project.workspaceFolders`.
 *
 * @param {any[]} projects
 * @param {string} folder
 * @param {WorkspaceModelContext} [ctx]
 * @returns {any[]}
 */
export function listProjectsForFolder(projects, folder, ctx = {}) {
  const list = Array.isArray(projects) ? projects : [];
  if (!ctx.v2) return list.filter((project) => legacyProjectHasFolder(project, folder));
  const rows = new Set(listRepoWorkspacesForFolder(ctx.settings, folder).map((entry) => entry.id));
  if (rows.size === 0) return [];
  return list.filter((project) => {
    const entry = projectWorkspaceEntry(project, ctx);
    return Boolean(entry && rows.has(entry.id));
  });
}

/**
 * The single project a folder belongs to, or null when none or several (legacy
 * data can link one folder to several projects; that is never guessed).
 *
 * @param {any[]} projects
 * @param {string} folder
 * @param {WorkspaceModelContext} [ctx]
 * @returns {any | null}
 */
export function resolveProjectForFolder(projects, folder, ctx = {}) {
  const matches = listProjectsForFolder(projects, folder, ctx);
  return matches.length === 1 ? matches[0] : null;
}

/**
 * Does `folder` see `project`? Same rule as `listProjectsForFolder`.
 *
 * @param {any} project
 * @param {string} folder
 * @param {WorkspaceModelContext} [ctx]
 * @returns {boolean}
 */
export function projectVisibleFromFolder(project, folder, ctx = {}) {
  return listProjectsForFolder([project], folder, ctx).length === 1;
}

/**
 * Default folder of a registry row as `lib/todo-home.js` derives it, without the
 * disk check: the pinned folder, else the first enabled folder of the overlay.
 *
 * @param {Record<string, any> | undefined} overlayEntry sidebar entry of the row
 * @returns {string}
 */
export function defaultFolderOfOverlay(overlayEntry) {
  const pinned = toPosixPath(String(overlayEntry?.folder || ''));
  if (pinned) return pinned;
  const first = Object.entries(overlayEntry?.folders || {}).find(([, meta]) => meta?.enabled !== false);
  return first ? toPosixPath(first[0]) : '';
}

/**
 * Folders of a project. v2: the `repo` folders of its registry row (enabled or
 * not), the default folder first. Legacy: `project.workspaceFolders` as stored.
 *
 * @param {any} project
 * @param {WorkspaceModelContext} [ctx]
 * @returns {string[]}
 */
export function projectRepoFolders(project, ctx = {}) {
  if (!ctx.v2) return Array.isArray(project?.workspaceFolders) ? project.workspaceFolders.filter(Boolean) : [];
  const entry = projectWorkspaceEntry(project, ctx);
  if (!entry) return [];
  const overlay = sanitizeWorkspaceSidebarConfig(ctx.settings?.workspaceSidebarConfig)[entry.id] || {};
  const repo = Object.entries(overlay.folders || {})
    .filter(([, meta]) => folderRole(meta) === 'repo')
    .map(([folderPath]) => folderPath);
  const home = defaultFolderOfOverlay(overlay);
  const first = repo.find((folderPath) => samePath(folderPath, home));
  return first ? [first, ...repo.filter((folderPath) => folderPath !== first)] : repo;
}

/**
 * Registry workspace of a project for routing (companion reports). v2: its paired
 * row and the first `repo` folder. Legacy: the first `workspaceFolders` entry that
 * belongs to exactly one registered workspace (enabled overlay folder).
 *
 * @param {any} project
 * @param {Record<string, any>} settings
 * @param {WorkspaceModelContext} [ctx]
 * @returns {{ workspaceId: string, workspaceFolder: string }}
 */
export function resolveProjectWorkspace(project, settings, ctx = {}) {
  if (ctx.v2) {
    const v2ctx = { ...ctx, settings: ctx.settings || settings };
    const entry = projectWorkspaceEntry(project, v2ctx);
    if (!entry) return { workspaceId: '', workspaceFolder: '' };
    return { workspaceId: entry.id, workspaceFolder: projectRepoFolders(project, v2ctx)[0] || '' };
  }
  for (const folder of project?.workspaceFolders || []) {
    const matches = listRegisteredWorkspacesForFolder(settings, folder);
    if (matches.length === 1) return { workspaceId: matches[0].id, workspaceFolder: folder };
  }
  return { workspaceId: '', workspaceFolder: '' };
}

/**
 * Projects visible from `folder`, mode and settings read for the store's data dir.
 *
 * @param {{ list: () => any[], file?: string }} store
 * @param {string} folder
 * @param {WorkspaceModelContext} [ctx] explicit context (tests, callers that already hold settings)
 * @returns {any[]}
 */
export function listProjectsForFolderFromStore(store, folder, ctx) {
  const projects = store.list();
  return listProjectsForFolder(projects, folder, ctx || loadWorkspaceModelContext(storeDataDir(store)));
}

/**
 * @param {{ file?: string }} store
 * @returns {string}
 */
export function storeDataDir(store) {
  return store?.file ? path.dirname(store.file) : '';
}

/**
 * @typedef {{
 *   invariant: 'I1' | 'I2' | 'I3',
 *   code: string,
 *   workspaceId?: string,
 *   workspaceIds?: string[],
 *   projectId?: string,
 *   projectIds?: string[],
 *   folder?: string,
 * }} WorkspaceModelViolation
 */

/**
 * Check I1-I3 over a project list and the workspace settings. Pure; reports
 * every violation, never throws.
 *
 * @param {{ projects: any[], settings: Record<string, any> | null | undefined, resolveAlias?: (ref: string) => string }} input
 * @returns {WorkspaceModelViolation[]}
 */
export function checkWorkspaceModelInvariants({ projects, settings, resolveAlias }) {
  /** @type {WorkspaceModelViolation[]} */
  const violations = [];
  const registry = sanitizeWorkspaces(settings?.workspaces);
  const sidebar = sanitizeWorkspaceSidebarConfig(settings?.workspaceSidebarConfig);
  const ctx = { v2: true, settings, resolveAlias };

  // I1: projects <-> registry rows, one to one.
  /** @type {Map<string, string[]>} */
  const projectsByRow = new Map(registry.map((entry) => [entry.id, []]));
  for (const project of Array.isArray(projects) ? projects : []) {
    const projectId = String(project?.id || '');
    if (!String(project?.workspaceId || '').trim()) {
      violations.push({ invariant: 'I1', code: 'project_without_workspace', projectId });
      continue;
    }
    const entry = projectWorkspaceEntry(project, ctx);
    if (!entry) {
      violations.push({ invariant: 'I1', code: 'project_workspace_unknown', projectId });
      continue;
    }
    projectsByRow.get(entry.id)?.push(projectId);
  }
  for (const [workspaceId, ids] of projectsByRow) {
    if (ids.length === 0) violations.push({ invariant: 'I1', code: 'workspace_without_project', workspaceId });
    else if (ids.length > 1) violations.push({ invariant: 'I1', code: 'workspace_multiple_projects', workspaceId, projectIds: ids });
  }

  // I2: a repo path (enabled or disabled) is owned by at most one row.
  /** @type {Array<{ folder: string, workspaceIds: string[] }>} */
  const owners = [];
  for (const entry of registry) {
    for (const [folderPath, meta] of Object.entries(sidebar[entry.id]?.folders || {})) {
      if (folderRole(meta) !== 'repo') continue;
      const known = owners.find((owner) => samePath(owner.folder, folderPath));
      if (!known) owners.push({ folder: folderPath, workspaceIds: [entry.id] });
      else if (!known.workspaceIds.includes(entry.id)) known.workspaceIds.push(entry.id);
    }
  }
  for (const owner of owners) {
    if (owner.workspaceIds.length > 1) {
      violations.push({ invariant: 'I2', code: 'repo_folder_shared', folder: owner.folder, workspaceIds: owner.workspaceIds });
    }
  }

  // I3: the default folder of a row is a repo folder of that row.
  for (const entry of registry) {
    const overlay = sidebar[entry.id];
    const home = defaultFolderOfOverlay(overlay);
    if (!home) continue;
    const isRepo = Object.entries(overlay?.folders || {})
      .some(([folderPath, meta]) => folderRole(meta) === 'repo' && samePath(folderPath, home));
    if (!isRepo) violations.push({ invariant: 'I3', code: 'default_folder_not_repo', workspaceId: entry.id, folder: home });
  }
  return violations;
}

/**
 * Mode-aware invariant gate. v2: any violation is a 409 `workspaceModelInvariant`
 * (the error carries the full `violations` list). Legacy: violations are only
 * reported through `warn` and returned, so a legacy install keeps working.
 *
 * @param {{ projects: any[], settings: Record<string, any> | null | undefined, resolveAlias?: (ref: string) => string }} input
 * @param {{ v2?: boolean, warn?: (message: string, detail: unknown) => void }} [options]
 * @returns {WorkspaceModelViolation[]}
 */
export function enforceWorkspaceModelInvariants(input, options = {}) {
  const violations = checkWorkspaceModelInvariants(input);
  if (violations.length === 0) return violations;
  if (options.v2) {
    const error = new ProjectStoreError('workspaceModelInvariant', 409, violations[0].invariant);
    /** @type {any} */ (error).violations = violations;
    throw error;
  }
  const warn = options.warn || ((message, detail) => console.warn(message, detail));
  warn(`[projects] workspace model invariants violated (legacy mode, not enforced): ${violations.length}`, violations);
  return violations;
}

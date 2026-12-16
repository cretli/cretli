/**
 * Migration of an install from the legacy project model (projects linked to
 * folders through `project.workspaceFolders`) to the unified model v2 (one
 * project per registry row, folder roles `repo` / `context`).
 * See lib/projects/workspace-model.js for the model and invariants I1-I3.
 *
 * One module serves three callers:
 * - `computeMigrationPlan` (pure): the dry run. Takes projects, the workspace
 *   settings sections and an optional `--map`, returns the target state of both
 *   stores, the conflicts that block it and a report (narrowed visibility,
 *   grants, folders whose inherited browser policy changes).
 * - `applyWorkspaceModelMigration` / `rollbackWorkspaceModelMigration`: the
 *   CLI (`scripts/migrate-projects-workspaces.mjs`). Apply backs up both stores
 *   (`projects.json` copy, `VACUUM INTO` for `workspaces.sqlite`) into
 *   `<dataDir>/backups/projects-workspaces-<ISO>/` and runs idempotent steps
 *   recorded in a journal (`migration.json`), so a crash resumes where it stopped.
 * - `runWorkspaceModelStartup`: the server at boot. Until the stage that enforces
 *   the invariants at the registry write point lands, applying is opt-in
 *   (`CRETLI_WORKSPACE_MODEL_AUTO_MIGRATE=1`): v2 without that enforcement would
 *   let new rows break I1-I3. Without the flag the boot only logs the dry run and
 *   writes the report file the banner reads.
 *
 * Marker: the leaf text says `meta.workspaceModel = 2`; the store accepts only the
 * stage-1 constant `WORKSPACE_MODEL_V2` (`'v2'`), and every reader compares against
 * that constant, so the migration writes exactly that value.
 *
 * Safety rule: a migration never widens what a folder sees. For every folder the
 * hosts visible after are a subset of the hosts visible before plus explicit
 * `grants` (only with `--allow-grants`); any other widening is a conflict.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { samePath } from '../same-path.js';
import { FOLDER_WORKSPACE_PREFIX, sanitizeWorkspaces, toPosixPath } from '../persist/workspace-registry.js';
import { sanitizeWorkspaceSidebarConfig } from '../persist/settings-sidebar.js';
import {
  closeAllWorkspacesStores,
  hasWorkspaceSections,
  isWorkspacesStoreMigrated,
  readWorkspaceSettingsView,
  replaceWorkspaceSettings,
  workspacesDbPath,
} from '../persist/workspaces-store.js';
import { listRegisteredWorkspacesForFolder, resolveWorkspaceForFolder } from '../workspace-registry-service.js';
import { getWorkspacePolicy, loadPolicyStore } from '../browser/policy-store.js';
import { normalizeWorkspaceKey } from '../browser/scope-key.js';
import { getDelegationOwnerLockPaths, getProcessStartTime, isLockSocketLive, isStoredOwnerLive } from '../delegation-owner-lock.js';
import { PROJECTS_FILE_NAME, WORKSPACE_MODEL_V2 } from './store.js';
import { checkRegistryIntegrity, normalizeProjectInput, slugify } from './validate.js';
import {
  checkWorkspaceModelInvariants,
  defaultFolderOfOverlay,
  legacyProjectHasFolder,
  listProjectsForFolder,
} from './workspace-model.js';

export const CLONE_KEY_SEPARATOR = '#clone-';
export const MIGRATION_STEPS = Object.freeze(['backup', 'workspaces', 'projects', 'marker']);
export const BACKUPS_DIR = 'backups';
export const BACKUP_PREFIX = 'projects-workspaces-';
export const JOURNAL_FILE = 'migration.json';
export const REPORT_FILE = 'workspace-model-migration-report.json';
export const AUTO_MIGRATE_ENV = 'CRETLI_WORKSPACE_MODEL_AUTO_MIGRATE';
export const MIGRATION_LOCK_FILE = 'workspace-model-migration.lock';
const BACKUP_PROJECTS = 'projects.json';
const BACKUP_DB = 'workspaces.sqlite';
const CHROME_FLAGS = ['allowExternalBrowser', 'allowClaudeChrome', 'allowCretliChromeExtension'];

/**
 * @typedef {{ code: string, [key: string]: any }} MigrationConflict
 * @typedef {{
 *   resolve: {
 *     projectWorkspace: Record<string, string>,
 *     folderOwner: Record<string, string>,
 *     folderRole: Record<string, Record<string, string>>,
 *   },
 *   grants: Array<{ project: string, folder: string }>,
 * }} MigrationMap
 */

/**
 * @param {unknown} value
 * @returns {Record<string, any>}
 */
function plainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? /** @type {any} */ (value) : {};
}

/**
 * `--map` file: `resolve` (manual resolutions) and `grants` (explicit access).
 * - resolve.projectWorkspace: { projectId: workspaceId | 'new' }
 * - resolve.folderOwner: { folder: workspaceId } (rule 3)
 * - resolve.folderRole: { workspaceId: { folder: 'repo' | 'context' } }
 * - grants: [{ project: projectId, folder }] (repo folder the project did not see before)
 *
 * @param {unknown} raw
 * @returns {MigrationMap}
 */
export function normalizeMigrationMap(raw) {
  const doc = plainObject(raw);
  const resolve = plainObject(doc.resolve);
  /** @type {Record<string, Record<string, string>>} */
  const folderRole = {};
  for (const [workspaceId, roles] of Object.entries(plainObject(resolve.folderRole))) {
    folderRole[workspaceId] = {};
    for (const [folder, role] of Object.entries(plainObject(roles))) {
      if (role === 'repo' || role === 'context') folderRole[workspaceId][toPosixPath(folder)] = role;
    }
  }
  const strings = (/** @type {unknown} */ value) => Object.fromEntries(Object.entries(plainObject(value))
    .filter(([, v]) => typeof v === 'string' && v.trim())
    .map(([k, v]) => [k, String(v).trim()]));
  const folderOwner = Object.fromEntries(Object.entries(strings(resolve.folderOwner)).map(([k, v]) => [toPosixPath(k), v]));
  const grants = (Array.isArray(doc.grants) ? doc.grants : [])
    .map((grant) => plainObject(grant))
    .filter((grant) => typeof grant.project === 'string' && typeof grant.folder === 'string' && grant.folder.trim())
    .map((grant) => ({ project: String(grant.project), folder: toPosixPath(String(grant.folder)) }));
  return { resolve: { projectWorkspace: strings(resolve.projectWorkspace), folderOwner, folderRole }, grants };
}

/** Canonical folder representatives (compared with `samePath`). */
class FolderSet {
  constructor() {
    /** @type {string[]} */
    this.list = [];
  }

  /**
   * @param {unknown} raw
   * @returns {string}
   */
  canon(raw) {
    const value = toPosixPath(String(raw || ''));
    if (!value) return '';
    const known = this.list.find((item) => item === value) || this.list.find((item) => samePath(item, value));
    if (known) return known;
    this.list.push(value);
    return value;
  }
}

/**
 * @param {any} project
 * @returns {string[]}
 */
function projectHostIds(project) {
  return (Array.isArray(project?.environments) ? project.environments : [])
    .flatMap((env) => (Array.isArray(env?.hosts) ? env.hosts : []).map((host) => String(host?.id || '')))
    .filter(Boolean);
}

/**
 * Hosts visible from `folder`, as `project_*` / `server_*` resolve them.
 *
 * @param {any[]} projects
 * @param {string} folder
 * @param {{ v2?: boolean, settings?: Record<string, any> }} ctx
 * @returns {Set<string>}
 */
function visibleHosts(projects, folder, ctx) {
  return new Set(listProjectsForFolder(projects, folder, ctx).flatMap(projectHostIds));
}

/**
 * Every folder known to either state (registry overlays, clones, project folders).
 *
 * @param {Array<Record<string, any>>} settingsList
 * @param {any[][]} projectLists
 * @returns {string[]}
 */
export function collectRegistryFolders(settingsList, projectLists) {
  const set = new FolderSet();
  for (const settings of settingsList) {
    const sidebar = sanitizeWorkspaceSidebarConfig(settings?.workspaceSidebarConfig);
    for (const overlay of Object.values(sidebar)) {
      if (overlay?.folder) set.canon(overlay.folder);
      for (const folder of Object.keys(overlay?.folders || {})) set.canon(folder);
    }
  }
  for (const projects of projectLists) {
    for (const project of projects || []) for (const folder of project?.workspaceFolders || []) set.canon(folder);
  }
  return set.list;
}

/**
 * Inherited browser (Chrome) consent of a folder: the single registry row it
 * belongs to, mirroring `resolveBrowserPolicy` in lib/browser/policy-store.js.
 *
 * @param {Record<string, any>} settings
 * @param {string} folder
 * @param {boolean} v2
 * @param {(workspaceId: string) => Record<string, any> | null} policyFor
 */
function inheritedBrowserPolicy(settings, folder, v2, policyFor) {
  const row = resolveWorkspaceForFolder(settings, folder, { skipContext: v2 });
  const policy = row ? policyFor(row.id) : null;
  /** @type {Record<string, boolean>} */
  const flags = {};
  for (const flag of CHROME_FLAGS) flags[flag] = policy?.[flag] === true;
  return { workspaceId: row?.id || '', hasPolicy: Boolean(policy), ...flags };
}

/**
 * Effective browser policy key of a folder, mirroring `resolveBrowserPolicyKey`
 * in lib/browser/policy-store.js: the folder's own entry wins; otherwise the one
 * registry row holding the folder that has a stored policy; otherwise the folder
 * itself. v2 skips `context` folders, as the store does once the marker is set.
 *
 * @param {Record<string, any>} settings
 * @param {string} folder
 * @param {boolean} v2
 * @param {(key: string) => Record<string, any> | null} policyFor
 * @returns {string}
 */
function effectiveBrowserPolicyKey(settings, folder, v2, policyFor) {
  if (policyFor(folder)) return folder;
  const withPolicy = listRegisteredWorkspacesForFolder(settings, folder, { skipContext: v2 })
    .filter((entry) => policyFor(entry.id));
  return withPolicy.length === 1 ? withPolicy[0].id : folder;
}

/**
 * Dry run: target state, conflicts and report. Pure apart from the injected
 * `policyFor` lookup; never writes.
 *
 * @param {{
 *   projects: any[],
 *   settings: Record<string, any>,
 *   map?: unknown,
 *   allowGrants?: boolean,
 *   policyFor?: (workspaceId: string) => Record<string, any> | null,
 *   idFactory?: () => string,
 *   now?: string,
 * }} input
 */
export function computeMigrationPlan(input) {
  const projects = Array.isArray(input.projects) ? input.projects : [];
  const settings = plainObject(input.settings);
  const map = normalizeMigrationMap(input.map);
  const newId = typeof input.idFactory === 'function' ? input.idFactory : () => randomUUID();
  const now = input.now || new Date().toISOString();
  const policyFor = typeof input.policyFor === 'function' ? input.policyFor : () => null;
  /** @type {MigrationConflict[]} */
  const conflicts = [];
  /** @type {string[]} */
  const notes = [];
  const registry = sanitizeWorkspaces(settings.workspaces);
  const sidebar = sanitizeWorkspaceSidebarConfig(settings.workspaceSidebarConfig);

  if (registry.length === 0 && projects.length === 0) {
    return { kind: 'empty', ok: true, conflicts, target: null, report: { notes: ['both registries empty: marker only'] } };
  }

  const folders = new FolderSet();
  const fk = (/** @type {unknown} */ raw) => folders.canon(raw);

  /**
   * @typedef {{
   *   entry: Record<string, any>, overlay: Record<string, any>, isNew: boolean, home: string, homeBefore: string,
   *   folders: Array<{ path: string, meta: Record<string, any>, cand: boolean, forced: '' | 'repo' | 'context', granted: boolean }>,
   *   projectId: string, newProject: boolean,
   * }} Row
   */
  /** @type {Row[]} */
  const rows = registry.map((entry) => {
    const overlay = structuredClone(sidebar[entry.id] || {});
    const list = Object.entries(overlay.folders || {}).map(([folderPath, meta]) => ({
      path: fk(folderPath), meta: { ...meta }, cand: false, forced: /** @type {''} */ (''), granted: false,
    }));
    const home = fk(defaultFolderOfOverlay(overlay));
    if (home && !list.some((item) => item.path === home)) {
      list.unshift({ path: home, meta: { enabled: true }, cand: false, forced: '', granted: false });
      notes.push(`default folder ${home} added to the folder list of ${entry.id}`);
    }
    return { entry: { ...entry }, overlay, isNew: false, home, homeBefore: home, folders: list, projectId: '', newProject: false };
  });
  const rowById = (/** @type {string} */ id) => rows.find((row) => row.entry.id === id || row.entry.id === toPosixPath(id));
  const rowFolder = (/** @type {Row} */ row, /** @type {string} */ folder) => row.folders.find((item) => item.path === folder);
  const registryFolderSet = () => new Set(rows.filter((row) => !row.isNew).flatMap((row) => row.folders.map((item) => item.path)));

  // Rule 5: clone rows (`<id>#clone-<label>` overlay keys) fold into their base row.
  /** @type {Record<string, { workspaceId: string, folder: string, routeKey: string }>} */
  const cloneAliases = {};
  const removedOverlayKeys = new Set();
  const routeKeys = plainObject(settings.workspaceRouteKeys);
  for (const [key, cloneOverlay] of Object.entries(sidebar)) {
    const at = key.indexOf(CLONE_KEY_SEPARATOR);
    if (at <= 0) continue;
    const base = rowById(key.slice(0, at));
    if (!base) {
      notes.push(`clone overlay ${key} has no base row and is kept as is`);
      continue;
    }
    for (const [folderPath, meta] of Object.entries(cloneOverlay?.folders || {})) {
      const folder = fk(folderPath);
      if (!rowFolder(base, folder)) base.folders.push({ path: folder, meta: { ...meta }, cand: false, forced: '', granted: false });
    }
    cloneAliases[key] = {
      workspaceId: base.entry.id,
      folder: fk(defaultFolderOfOverlay(cloneOverlay)),
      routeKey: String(plainObject(routeKeys.workspaces)[key] || ''),
    };
    removedOverlayKeys.add(key);
  }

  const projectFolders = new Map(projects.map((project) => [String(project?.id || ''),
    [...new Set((Array.isArray(project?.workspaceFolders) ? project.workspaceFolders : []).map(fk).filter(Boolean))]]));
  const projectById = new Map(projects.map((project) => [String(project?.id || ''), project]));

  // Map sanity: references must exist.
  for (const projectId of Object.keys(map.resolve.projectWorkspace)) {
    if (!projectById.has(projectId)) conflicts.push({ code: 'map_unknown_project', projectId });
  }
  if (map.grants.length > 0 && !input.allowGrants) {
    conflicts.push({ code: 'grants_not_allowed', grants: map.grants });
  }
  const grants = input.allowGrants ? map.grants.filter((grant) => {
    if (projectById.has(grant.project)) return true;
    conflicts.push({ code: 'map_unknown_project', projectId: grant.project });
    return false;
  }) : [];

  /** @param {any} project @param {string[]} list */
  const createRow = (project, list) => {
    const id = `${FOLDER_WORKSPACE_PREFIX}${newId()}`;
    const home = list[0] || '';
    /** @type {Row} */
    const row = {
      entry: { id, kind: 'folders', ...(project?.name ? { label: String(project.name) } : {}) },
      overlay: home ? { folder: home } : {},
      isNew: true,
      home,
      homeBefore: home,
      folders: list.map((folder) => ({ path: folder, meta: { enabled: true }, cand: false, forced: '', granted: false })),
      projectId: '',
      newProject: false,
    };
    return row;
  };

  // Rule 2: pair every project with a registry row.
  /** @type {Array<{ projectId: string, workspaceId: string, how: string }>} */
  const pairs = [];
  /** @type {Row[]} */
  const newRows = [];
  /** @type {Map<string, string[]>} */
  const projectsByRow = new Map();
  /** @type {Map<string, Row>} */
  const rowOfProject = new Map();
  for (const project of projects) {
    const projectId = String(project?.id || '');
    const own = projectFolders.get(projectId) || [];
    const projectGrants = grants.filter((grant) => grant.project === projectId).map((grant) => fk(grant.folder));
    const mapped = map.resolve.projectWorkspace[projectId] || '';
    const stored = String(project?.workspaceId || '').trim();
    /** @type {Row | undefined} */
    let row;
    let how = '';
    if (mapped === 'new') {
      const list = own.length ? own : projectGrants;
      if (list.length === 0) conflicts.push({ code: 'project_empty', projectId });
      else { row = createRow(project, list); newRows.push(row); how = 'map:new'; }
    } else if (mapped) {
      row = rowById(mapped);
      if (!row) conflicts.push({ code: 'map_unknown_workspace', projectId, workspaceId: mapped });
      how = 'map';
    } else if (stored && rowById(stored)) {
      row = rowById(stored);
      how = 'stored';
    } else if (own.length === 0) {
      if (projectGrants.length > 0) { row = createRow(project, projectGrants); newRows.push(row); how = 'grants:new'; }
      else conflicts.push({ code: 'project_empty', projectId });
    } else {
      // Prefer rows whose default folder the project lists; fall back to any shared folder.
      const byHome = rows.filter((candidate) => !candidate.isNew && candidate.home && own.includes(candidate.home));
      const byAny = rows.filter((candidate) => !candidate.isNew && candidate.folders.some((item) => own.includes(item.path)));
      const candidates = byHome.length > 0 ? byHome : byAny;
      if (candidates.length === 1) { row = candidates[0]; how = byHome.length ? 'default-folder' : 'shared-folder'; }
      else if (candidates.length === 0) { row = createRow(project, own); newRows.push(row); how = 'new'; }
      else conflicts.push({ code: 'project_multiple_candidates', projectId, workspaceIds: candidates.map((c) => c.entry.id) });
    }
    if (!row) continue;
    const list = projectsByRow.get(row.entry.id) || [];
    list.push(projectId);
    projectsByRow.set(row.entry.id, list);
    rowOfProject.set(projectId, row);
    pairs.push({ projectId, workspaceId: row.entry.id, how });
  }
  rows.push(...newRows);
  for (const [workspaceId, ids] of projectsByRow) {
    if (ids.length > 1) {
      conflicts.push({ code: 'workspace_multiple_projects', workspaceId, projectIds: ids });
      for (const id of ids) rowOfProject.delete(id);
    } else {
      const row = /** @type {Row} */ (rowById(workspaceId));
      row.projectId = ids[0];
    }
  }
  const conflictedRows = new Set([...projectsByRow].filter(([, ids]) => ids.length > 1).map(([id]) => id));

  // Rule 4: a row without a project gets a new empty project (no environments, so no hosts).
  const slugs = new Set(projects.map((project) => String(project?.slug || '')));
  /** @type {any[]} */
  const newProjects = [];
  for (const row of rows) {
    if (row.projectId || conflictedRows.has(row.entry.id)) continue;
    const name = String(row.overlay.label || row.entry.label || path.posix.basename(row.home || '') || 'Project').slice(0, 200);
    let slug = slugify(name);
    for (let n = 2; slugs.has(slug); n += 1) slug = `${slugify(name).slice(0, 58)}-${n}`;
    slugs.add(slug);
    const id = newId();
    const project = { id, ...normalizeProjectInput({ name, slug, workspaceId: row.entry.id }), createdAt: now, updatedAt: now };
    newProjects.push(project);
    row.projectId = id;
    row.newProject = true;
  }

  // Rule 7: project folders outside the registry join the project's row as disabled repo folders.
  const inRegistry = registryFolderSet();
  for (const [projectId, row] of rowOfProject) {
    if (row.isNew) continue;
    for (const folder of projectFolders.get(projectId) || []) {
      if (!inRegistry.has(folder) && !rowFolder(row, folder)) {
        row.folders.push({ path: folder, meta: { enabled: false }, cand: false, forced: '', granted: false });
      }
    }
  }

  // Grants: the granted folder becomes a repo folder of the project's row.
  /** @type {Map<string, Set<string>>} */
  const grantedHosts = new Map();
  /** @type {Map<string, string>} */
  const grantOwner = new Map();
  for (const grant of grants) {
    const row = rowOfProject.get(grant.project);
    if (!row) continue;
    const folder = fk(grant.folder);
    let item = rowFolder(row, folder);
    if (!item) {
      item = { path: folder, meta: { enabled: false }, cand: false, forced: '', granted: false };
      row.folders.push(item);
    }
    item.forced = 'repo';
    item.granted = true;
    grantOwner.set(folder, row.entry.id);
    const set = grantedHosts.get(folder) || new Set();
    for (const host of projectHostIds(projectById.get(grant.project))) set.add(host);
    grantedHosts.set(folder, set);
  }

  // Repo candidates: rule 6 (existing project: only its former workspaceFolders),
  // rule 4 (new project: every folder) and `resolve.folderRole`.
  for (const row of rows) {
    const own = row.projectId && !row.newProject ? projectFolders.get(row.projectId) || [] : null;
    const forcedRoles = map.resolve.folderRole[row.entry.id] || {};
    for (const item of row.folders) {
      if (!row.projectId) item.cand = false;
      else if (own) item.cand = own.includes(item.path);
      else item.cand = true;
      const forced = Object.entries(forcedRoles).find(([folder]) => fk(folder) === item.path)?.[1];
      if (forced && !item.granted) item.forced = /** @type {'repo' | 'context'} */ (forced);
    }
  }

  // Rule 1: a folder in several rows, default of none and in no project's
  // workspaceFolders, is context everywhere (before rule 4 can claim it).
  const allProjectFolders = new Set([...projectFolders.values()].flat());
  /** @type {Map<string, Row[]>} */
  const rowsByFolder = new Map();
  for (const row of rows) {
    for (const item of row.folders) rowsByFolder.set(item.path, [...(rowsByFolder.get(item.path) || []), row]);
  }
  /** @type {string[]} */
  const ruleOneFolders = [];
  for (const [folder, holders] of rowsByFolder) {
    if (holders.length < 2 || allProjectFolders.has(folder) || holders.some((row) => row.home === folder)) continue;
    ruleOneFolders.push(folder);
    for (const row of holders) {
      const item = /** @type {any} */ (rowFolder(row, folder));
      item.cand = false;
    }
  }

  const isRepo = (/** @type {Row['folders'][number]} */ item) => (item.forced ? item.forced === 'repo' : item.cand);

  // Rule 3: one owner for a repo candidate held by several rows.
  /** @type {Array<{ folder: string, owner: string, losers: string[] }>} */
  const ownerships = [];
  /** @type {Map<string, Set<string>>} */
  const related = new Map();
  for (const [folder, holders] of rowsByFolder) {
    const repoHolders = holders.filter((row) => isRepo(/** @type {any} */ (rowFolder(row, folder))));
    if (repoHolders.length < 2) continue;
    const mappedOwner = map.resolve.folderOwner[folder] || [...Object.entries(map.resolve.folderOwner)]
      .find(([key]) => fk(key) === folder)?.[1] || grantOwner.get(folder) || '';
    let owner = mappedOwner ? rowById(mappedOwner) : undefined;
    if (mappedOwner && !owner) {
      conflicts.push({ code: 'map_unknown_workspace', folder, workspaceId: mappedOwner });
      continue;
    }
    if (!owner) {
      const defaults = holders.filter((row) => row.home === folder);
      if (defaults.length !== 1) {
        conflicts.push({
          code: defaults.length > 1 ? 'folder_default_in_several_workspaces' : 'folder_multiple_owners',
          folder,
          workspaceIds: repoHolders.map((row) => row.entry.id),
          defaultIn: defaults.map((row) => row.entry.id),
        });
        continue;
      }
      owner = defaults[0];
    }
    const losers = [];
    for (const row of repoHolders) {
      if (row === owner) continue;
      const item = /** @type {any} */ (rowFolder(row, folder));
      if (item.forced === 'repo') {
        conflicts.push({ code: 'folder_multiple_owners', folder, workspaceIds: repoHolders.map((r) => r.entry.id), defaultIn: [] });
        continue;
      }
      item.cand = false;
      item.forced = 'context';
      losers.push(row.entry.id);
      if (row.projectId && owner.projectId && row.projectId !== owner.projectId) {
        const set = related.get(row.projectId) || new Set();
        set.add(owner.projectId);
        related.set(row.projectId, set);
      }
    }
    ownerships.push({ folder, owner: owner.entry.id, losers });
  }

  // Rule 6 / I3: the default folder must end up as repo.
  for (const row of rows) {
    if (!row.home || conflictedRows.has(row.entry.id) || !row.projectId) continue;
    const item = rowFolder(row, row.home);
    if (!item || !isRepo(item)) {
      conflicts.push({ code: 'default_folder_context', workspaceId: row.entry.id, folder: row.home, projectId: row.projectId });
    }
  }

  // Target settings.
  /** @type {Record<string, any>} */
  const targetSidebar = {};
  for (const [key, overlay] of Object.entries(sidebar)) {
    if (!removedOverlayKeys.has(key) && !rows.some((row) => row.entry.id === key)) targetSidebar[key] = structuredClone(overlay);
  }
  for (const row of rows) {
    /** @type {Record<string, any>} */
    const out = { ...row.overlay };
    out.folders = Object.fromEntries(row.folders.map((item) => [item.path, { ...item.meta, role: isRepo(item) ? 'repo' : 'context' }]));
    // Appended folders (clones) must not move the derived default folder.
    if (row.homeBefore && defaultFolderOfOverlay(out) !== row.homeBefore) out.folder = row.homeBefore;
    targetSidebar[row.entry.id] = out;
  }
  const targetSettings = {
    workspaces: rows.map((row) => row.entry),
    workspaceSidebarConfig: targetSidebar,
    workspaceRouteKeys: settings.workspaceRouteKeys || { version: 1, workspaces: {}, folders: {} },
    additionalCursorContextDirs: Array.isArray(settings.additionalCursorContextDirs) ? settings.additionalCursorContextDirs : [],
  };

  // Target projects.
  const targetProjects = [
    ...projects.map((project) => {
      const projectId = String(project?.id || '');
      const row = rowOfProject.get(projectId);
      if (!row) return project;
      const relatedIds = [...new Set([...(project.relatedProjectIds || []), ...(related.get(projectId) || [])])]
        .filter((id) => id && id !== projectId);
      return { ...project, workspaceId: row.entry.id, ...(relatedIds.length ? { relatedProjectIds: relatedIds } : {}) };
    }),
    ...newProjects.map((created) => {
      const relatedIds = [...(related.get(created.id) || [])].filter((id) => id !== created.id);
      return relatedIds.length ? { ...created, relatedProjectIds: relatedIds } : created;
    }),
  ];
  try {
    checkRegistryIntegrity(targetProjects, new Set(projects.flatMap(projectHostIds)));
  } catch (err) {
    conflicts.push({ code: 'project_registry_invalid', reason: String(/** @type {any} */ (err)?.code || err) });
  }

  // Visibility: hosts after must be a subset of hosts before plus grants, for every folder.
  const universe = collectRegistryFolders([settings, targetSettings], [projects]);
  const v2ctx = { v2: true, settings: targetSettings };
  /** @type {Array<{ folder: string, lostHostIds: string[], lostProjectIds: string[] }>} */
  const narrowed = [];
  /** @type {Array<{ folder: string, hostIds: string[] }>} */
  const widenedByGrants = [];
  for (const folder of universe) {
    const before = visibleHosts(projects, folder, { v2: false });
    const after = visibleHosts(targetProjects, folder, v2ctx);
    const granted = grantedHosts.get(fk(folder)) || new Set();
    const widened = [...after].filter((host) => !before.has(host) && !granted.has(host));
    if (widened.length) conflicts.push({ code: 'visibility_widened', folder, hostIds: widened });
    const viaGrant = [...after].filter((host) => !before.has(host) && granted.has(host));
    if (viaGrant.length) widenedByGrants.push({ folder, hostIds: viaGrant });
    const lost = [...before].filter((host) => !after.has(host));
    const projectsBefore = projects.filter((project) => legacyProjectHasFolder(project, folder)).map((p) => String(p.id));
    const projectsAfter = new Set(listProjectsForFolder(targetProjects, folder, v2ctx).map((p) => String(p.id)));
    const lostProjects = projectsBefore.filter((id) => !projectsAfter.has(id));
    if (lost.length || lostProjects.length) narrowed.push({ folder, lostHostIds: lost, lostProjectIds: lostProjects });
  }

  // Folders whose inherited browser (Chrome) consent changes because rule 3 /
  // the roles made their registry row unambiguous (policy-store.js resolveBrowserPolicy).
  const browserPolicyChanges = [];
  for (const folder of universe) {
    const before = inheritedBrowserPolicy(settings, folder, false, policyFor);
    const after = inheritedBrowserPolicy(targetSettings, folder, true, policyFor);
    if (before.workspaceId === after.workspaceId) continue;
    if (!before.hasPolicy && !after.hasPolicy) continue;
    browserPolicyChanges.push({ folder, before, after });
  }
  // Every folder whose effective policy key moves (any policy field, not only Chrome
  // consent): e.g. a folder that inherited row A's policy and becomes `context` there.
  /** @type {Array<{ folder: string, before: string, after: string }>} */
  const browserPolicyKeyChanges = [];
  for (const folder of universe) {
    const before = effectiveBrowserPolicyKey(settings, folder, false, policyFor);
    const after = effectiveBrowserPolicyKey(targetSettings, folder, true, policyFor);
    if (before !== after) browserPolicyKeyChanges.push({ folder, before, after });
  }

  const ok = conflicts.length === 0;
  if (ok) {
    const violations = checkWorkspaceModelInvariants({ projects: targetProjects, settings: targetSettings });
    for (const violation of violations) conflicts.push({ code: 'invariant_violation', ...violation });
  }

  const roles = rows.flatMap((row) => row.folders.map((item) => ({
    workspaceId: row.entry.id, folder: item.path, role: isRepo(item) ? 'repo' : 'context', enabled: item.meta.enabled !== false,
  })));
  return {
    kind: 'migrate',
    ok: conflicts.length === 0,
    conflicts,
    usesGrants: grants.length > 0,
    target: { projects: targetProjects, settings: targetSettings, cloneAliases },
    report: {
      pairs,
      newWorkspaces: newRows.map((row) => ({ workspaceId: row.entry.id, folders: row.folders.map((item) => item.path) })),
      newProjects: newProjects.map((project) => ({ projectId: project.id, name: project.name, workspaceId: project.workspaceId })),
      roles,
      contextFolders: ruleOneFolders,
      ownerships,
      clones: cloneAliases,
      narrowed,
      grants: widenedByGrants,
      browserPolicyChanges,
      browserPolicyKeyChanges,
      notes,
    },
  };
}

// ---------------------------------------------------------------- stores

/**
 * @param {string} dataDir
 * @returns {{ exists: boolean, doc: Record<string, any> | null }}
 */
function readProjectsDoc(dataDir) {
  const file = path.join(dataDir, PROJECTS_FILE_NAME);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (/** @type {any} */ (err)?.code === 'ENOENT') return { exists: false, doc: null };
    throw err;
  }
  const doc = JSON.parse(raw);
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.projects)) {
    throw migrationError('projects_file_invalid', `${file} is not a projects document`);
  }
  return { exists: true, doc };
}

/**
 * @param {string} file
 * @param {string} text
 */
function writeFileAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(temporary, text, { mode: 0o600, flag: 'wx' });
  fs.renameSync(temporary, file);
}

/**
 * @param {string} dataDir
 * @param {Record<string, any>} doc
 */
function writeProjectsDoc(dataDir, doc) {
  writeFileAtomic(path.join(dataDir, PROJECTS_FILE_NAME), `${JSON.stringify(doc, null, 2)}\n`);
}

/**
 * @param {string} code
 * @param {string} message
 */
function migrationError(code, message) {
  const err = new Error(message);
  /** @type {any} */ (err).code = code;
  return err;
}

/**
 * Current state of both stores. Refuses when config.json still carries workspace
 * sections the SQL store has not taken over yet (start the server once first).
 *
 * @param {string} dataDir
 */
export function readMigrationInput(dataDir) {
  const { exists, doc } = readProjectsDoc(dataDir);
  const configFile = path.join(dataDir, 'config.json');
  if (fs.existsSync(configFile) && !isWorkspacesStoreMigrated(dataDir)) {
    let config = {};
    try { config = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch { config = {}; }
    if (hasWorkspaceSections(config)) {
      throw migrationError('workspaces_store_not_migrated', 'config.json still holds the workspace registry; start Cretli once so it moves into workspaces.sqlite');
    }
  }
  const dbExists = fs.existsSync(workspacesDbPath(dataDir));
  const settings = dbExists ? readWorkspaceSettingsView(dataDir) : {};
  return {
    projectsExists: exists,
    projects: doc?.projects || [],
    marker: String(doc?.meta?.workspaceModel || ''),
    settings,
    dbExists,
  };
}

/**
 * Stored browser policy of a registry row, or null (for the browser report).
 *
 * @param {string} dataDir
 * @returns {(workspaceId: string) => Record<string, any> | null}
 */
function policyLookup(dataDir) {
  const store = loadPolicyStore(dataDir);
  return (workspaceId) => (store.workspaces[normalizeWorkspaceKey(workspaceId)] ? getWorkspacePolicy(dataDir, workspaceId) : null);
}

/**
 * Dry run against a data directory.
 *
 * @param {string} dataDir
 * @param {{ map?: unknown, allowGrants?: boolean, idFactory?: () => string, now?: string }} [options]
 */
export function planWorkspaceModelMigration(dataDir, options = {}) {
  const pending = findIncompleteMigration(dataDir);
  if (pending) {
    // A half-applied state is not a clean input: resume it or roll it back first.
    return {
      kind: 'interrupted',
      ok: false,
      conflicts: [{ code: 'migration_interrupted', journal: path.join(pending, JOURNAL_FILE) }],
      target: null,
      report: {},
    };
  }
  const state = readMigrationInput(dataDir);
  if (state.marker === WORKSPACE_MODEL_V2) {
    return { kind: 'already', ok: true, conflicts: [], target: null, report: {} };
  }
  return computeMigrationPlan({ ...options, projects: state.projects, settings: state.settings, policyFor: policyLookup(dataDir) });
}

// ---------------------------------------------------------------- migration lock

/**
 * @param {string} dataDir
 * @returns {string}
 */
export function migrationLockPath(dataDir) {
  return path.join(dataDir, MIGRATION_LOCK_FILE);
}

/**
 * @param {string} file
 * @returns {{ raw: string, meta: { pid: number, pidStart: string, token: string } | null }}
 */
function readLockFile(file) {
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return { raw: '', meta: null }; }
  try {
    const parsed = JSON.parse(raw);
    const pid = Number(parsed?.pid) || 0;
    return { raw, meta: pid > 0 ? { pid, pidStart: String(parsed.pidStart || ''), token: String(parsed.token || '') } : null };
  } catch {
    return { raw, meta: null };
  }
}

/**
 * Exclusive lock of one migration run (apply, resume, rollback) on a data dir:
 * `workspace-model-migration.lock` created with O_EXCL and holding pid + process
 * start time. A lock whose owner is dead (or whose pid was reused) is reclaimed;
 * an unreadable lock younger than 30 s counts as live, because its owner may be
 * between creating and writing it. Not reentrant: a second acquire in the same
 * process is refused too.
 *
 * @param {string} dataDir
 * @returns {{ path: string, release: () => void }}
 */
export function acquireMigrationLock(dataDir) {
  const file = migrationLockPath(dataDir);
  const token = randomUUID();
  const body = JSON.stringify({ pid: process.pid, pidStart: getProcessStartTime(process.pid), token, at: new Date().toISOString() });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let fd;
    try {
      fd = fs.openSync(file, 'wx', 0o600);
    } catch (err) {
      if (/** @type {any} */ (err)?.code !== 'EEXIST') throw err;
      const held = readLockFile(file);
      let stale = false;
      if (held.meta) {
        stale = !isStoredOwnerLive(held.meta);
      } else {
        try { stale = Date.now() - fs.statSync(file).mtimeMs > 30_000; } catch { stale = false; }
      }
      if (!stale) {
        const error = migrationError('migration_locked',
          `another workspace model migration holds ${file} (pid ${held.meta?.pid || 'unknown'})`);
        /** @type {any} */ (error).pid = held.meta?.pid || 0;
        throw error;
      }
      // Reclaim only the lock we judged stale: a new owner that replaced it meanwhile wins.
      if (readLockFile(file).raw === held.raw) fs.rmSync(file, { force: true });
      continue;
    }
    try {
      fs.writeSync(fd, body);
    } finally {
      fs.closeSync(fd);
    }
    return {
      path: file,
      release: () => {
        if (readLockFile(file).meta?.token === token) fs.rmSync(file, { force: true });
      },
    };
  }
  throw migrationError('migration_locked', `could not acquire ${file}`);
}

/**
 * Run `fn` holding the migration lock (or with a lock the caller already holds).
 *
 * @template T
 * @param {string} dataDir
 * @param {boolean | undefined} lockHeld
 * @param {() => T} fn
 * @returns {T}
 */
function withMigrationLock(dataDir, lockHeld, fn) {
  if (lockHeld) return fn();
  const lock = acquireMigrationLock(dataDir);
  try {
    return fn();
  } finally {
    lock.release();
  }
}

// ---------------------------------------------------------------- fingerprints

/**
 * @param {unknown} value
 * @returns {unknown} the same value with object keys sorted (canonical JSON)
 */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(/** @type {any} */ (value)[key])]));
  }
  return value;
}

/**
 * @param {string | Buffer} data
 * @returns {string}
 */
function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * @param {Record<string, any>} view
 * @returns {string}
 */
function viewHash(view) {
  return sha256(JSON.stringify(canonical(view)));
}

/**
 * Fingerprint of both stores: the `projects.json` bytes and a canonical dump of the
 * workspace settings view (never creates the database).
 *
 * @param {string} dataDir
 * @returns {{ projects: string, workspaces: string }}
 */
export function storesFingerprint(dataDir) {
  let projects = 'absent';
  try { projects = sha256(fs.readFileSync(path.join(dataDir, PROJECTS_FILE_NAME))); } catch { projects = 'absent'; }
  const workspaces = fs.existsSync(workspacesDbPath(dataDir)) ? viewHash(readWorkspaceSettingsView(dataDir)) : 'absent';
  return { projects, workspaces };
}

/**
 * View hash the workspaces step leaves behind, computed by writing the target
 * sections into a scratch store (the step replaces all four sections, so the
 * result depends on them alone).
 *
 * @param {Record<string, any>} settings
 * @returns {string}
 */
function expectedWorkspacesHash(settings) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-migration-fp-'));
  try {
    replaceWorkspaceSettings(scratch, structuredClone(settings));
    return viewHash(readWorkspaceSettingsView(scratch));
  } finally {
    closeAllWorkspacesStores();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Refuse to resume when a store changed since the journal's last recorded state.
 * The step in flight may have written its own store (crash between the write and
 * the journal update); that store may then also hold the step's expected result.
 *
 * @param {string} dataDir
 * @param {string} dir
 * @param {Record<string, any>} journal
 */
function assertResumable(dataDir, dir, journal) {
  const fingerprints = plainObject(journal.fingerprints);
  if (!fingerprints.base) {
    throw migrationError('journal_unverifiable', `${path.join(dir, JOURNAL_FILE)} has no store fingerprints; roll it back with --rollback ${dir}`);
  }
  let last = fingerprints.base;
  for (const step of MIGRATION_STEPS) if (journal.steps?.[step] && fingerprints[step]) last = fingerprints[step];
  const inFlight = plainObject(journal.inFlight);
  const flying = inFlight.step && !journal.steps?.[inFlight.step] ? inFlight : null;
  const current = storesFingerprint(dataDir);
  for (const store of /** @type {const} */ (['projects', 'workspaces'])) {
    if (current[store] === last[store]) continue;
    if (flying && flying.store === store && current[store] === flying.expected) continue;
    throw migrationError('journal_stores_changed',
      `${store} changed since the interrupted migration (${path.join(dir, JOURNAL_FILE)}); `
      + `it cannot be resumed safely. Restore the backup with: node scripts/migrate-projects-workspaces.mjs --rollback ${dir}`);
  }
}

// ---------------------------------------------------------------- journal

/**
 * @param {string} dataDir
 * @returns {string}
 */
function backupsRoot(dataDir) {
  return path.join(dataDir, BACKUPS_DIR);
}

/**
 * Migration backup directories, oldest first.
 *
 * @param {string} dataDir
 * @returns {string[]}
 */
export function listMigrationBackups(dataDir) {
  let names = [];
  try {
    names = fs.readdirSync(backupsRoot(dataDir)).filter((name) => name.startsWith(BACKUP_PREFIX)).sort();
  } catch {
    return [];
  }
  return names.map((name) => path.join(backupsRoot(dataDir), name)).filter((dir) => fs.existsSync(path.join(dir, JOURNAL_FILE)));
}

/**
 * @param {string} dir
 * @returns {Record<string, any>}
 */
export function readJournal(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, JOURNAL_FILE), 'utf8'));
}

/**
 * @param {string} dir
 * @param {Record<string, any>} journal
 */
function writeJournal(dir, journal) {
  writeFileAtomic(path.join(dir, JOURNAL_FILE), `${JSON.stringify(journal, null, 2)}\n`);
}

/**
 * The newest journal that has not finished (crash or interruption), if any.
 *
 * @param {string} dataDir
 * @returns {string}
 */
export function findIncompleteMigration(dataDir) {
  const dirs = listMigrationBackups(dataDir).reverse();
  for (const dir of dirs) {
    try {
      if (readJournal(dir).status === 'in-progress') return dir;
    } catch { /* an unreadable journal never resumes */ }
  }
  return '';
}

/**
 * @param {string} iso
 * @returns {string}
 */
function stampFor(iso) {
  return iso.replace(/[:.]/g, '-');
}

/**
 * @param {string} dbFile
 * @param {string} target
 */
function vacuumInto(dbFile, target) {
  const db = new DatabaseSync(dbFile);
  try {
    db.prepare('VACUUM INTO ?').run(target);
  } finally {
    db.close();
  }
}

/**
 * Run the journal's remaining steps. Every step is idempotent: a crash after the
 * action but before the journal records it repeats the same action on resume.
 *
 * @param {string} dataDir
 * @param {string} dir backup directory holding the journal
 * @param {{ onStep?: (step: string, phase: 'action' | 'recorded') => void }} [options]
 */
function runJournal(dataDir, dir, options = {}) {
  const journal = readJournal(dir);
  const hook = typeof options.onStep === 'function' ? options.onStep : () => {};
  const target = journal.target;
  /**
   * Announce the store a step is about to write and its expected fingerprint, so a
   * resume can tell the step's own write from a foreign change.
   * @param {string} step @param {'projects' | 'workspaces'} store @param {string} expected
   */
  const announce = (step, store, expected) => {
    journal.inFlight = { step, store, expected };
    writeJournal(dir, journal);
  };
  /** @param {(meta: Record<string, any>, doc: Record<string, any> | null) => Record<string, any>} build */
  const projectsText = (build) => {
    const { doc } = readProjectsDoc(dataDir);
    // The instance id is minted once per journal so a repeated step writes identical bytes.
    const meta = { ...plainObject(doc?.meta) };
    if (!meta.instanceId) meta.instanceId = journal.instanceId;
    return `${JSON.stringify(build(meta, doc), null, 2)}\n`;
  };
  for (const step of MIGRATION_STEPS) {
    if (journal.steps?.[step]) continue;
    if (step === 'backup') {
      for (const name of [BACKUP_PROJECTS, BACKUP_DB]) fs.rmSync(path.join(dir, name), { force: true });
      if (journal.projectsExisted) fs.copyFileSync(path.join(dataDir, PROJECTS_FILE_NAME), path.join(dir, BACKUP_PROJECTS));
      if (journal.dbExisted) vacuumInto(workspacesDbPath(dataDir), path.join(dir, BACKUP_DB));
    } else if (step === 'workspaces') {
      announce(step, 'workspaces', expectedWorkspacesHash(target.settings));
      replaceWorkspaceSettings(dataDir, structuredClone(target.settings));
    } else if (step === 'projects') {
      const text = projectsText((meta) => ({ version: 1, meta, projects: target.projects }));
      announce(step, 'projects', sha256(text));
      writeFileAtomic(path.join(dataDir, PROJECTS_FILE_NAME), text);
    } else if (step === 'marker') {
      const text = projectsText((meta, doc) => {
        /** @type {Record<string, any>} */
        const next = { ...meta, workspaceModel: WORKSPACE_MODEL_V2 };
        if (Object.keys(target.cloneAliases || {}).length) next.workspaceCloneAliases = target.cloneAliases;
        next.workspaceModelMigration = { at: journal.createdAt, backup: path.basename(dir) };
        return { version: 1, meta: next, projects: doc?.projects || target.projects };
      });
      announce(step, 'projects', sha256(text));
      writeFileAtomic(path.join(dataDir, PROJECTS_FILE_NAME), text);
    }
    hook(step, 'action');
    journal.steps = { ...(journal.steps || {}), [step]: new Date().toISOString() };
    journal.fingerprints = { ...plainObject(journal.fingerprints), [step]: storesFingerprint(dataDir) };
    delete journal.inFlight;
    writeJournal(dir, journal);
    hook(step, 'recorded');
  }
  journal.status = 'completed';
  journal.completedAt = new Date().toISOString();
  writeJournal(dir, journal);
  return journal;
}

/**
 * Apply the migration (or resume an interrupted one) under the migration lock.
 * The caller makes sure the server is stopped (CLI) or is the server itself (boot);
 * a caller that already holds the lock passes `lockHeld`.
 *
 * @param {string} dataDir
 * @param {{
 *   map?: unknown, allowGrants?: boolean, idFactory?: () => string, now?: string,
 *   onStep?: (step: string, phase: 'action' | 'recorded') => void,
 *   lockHeld?: boolean,
 * }} [options]
 */
export function applyWorkspaceModelMigration(dataDir, options = {}) {
  return withMigrationLock(dataDir, options.lockHeld, () => applyLocked(dataDir, options));
}

/**
 * @param {string} dataDir
 * @param {Parameters<typeof applyWorkspaceModelMigration>[1] & {}} options
 */
function applyLocked(dataDir, options) {
  const pending = findIncompleteMigration(dataDir);
  if (pending) {
    assertResumable(dataDir, pending, readJournal(pending));
    const journal = runJournal(dataDir, pending, options);
    return { status: 'resumed', backupDir: pending, report: journal.report, conflicts: [] };
  }
  const state = readMigrationInput(dataDir);
  if (state.marker === WORKSPACE_MODEL_V2) return { status: 'already', backupDir: '', report: {}, conflicts: [] };
  const plan = computeMigrationPlan({ ...options, projects: state.projects, settings: state.settings, policyFor: policyLookup(dataDir) });
  if (plan.kind === 'empty') {
    const { doc } = readProjectsDoc(dataDir);
    /** @type {Record<string, any>} */
    const meta = { ...plainObject(doc?.meta), workspaceModel: WORKSPACE_MODEL_V2 };
    if (!meta.instanceId) meta.instanceId = randomBytes(8).toString('hex');
    writeProjectsDoc(dataDir, { version: 1, meta, projects: doc?.projects || [] });
    return { status: 'marker-only', backupDir: '', report: plan.report, conflicts: [] };
  }
  if (!plan.ok || !plan.target) return { status: 'refused', backupDir: '', report: plan.report, conflicts: plan.conflicts };
  const createdAt = options.now || new Date().toISOString();
  let dir = path.join(backupsRoot(dataDir), `${BACKUP_PREFIX}${stampFor(createdAt)}`);
  for (let n = 2; fs.existsSync(dir); n += 1) dir = path.join(backupsRoot(dataDir), `${BACKUP_PREFIX}${stampFor(createdAt)}-${n}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeJournal(dir, {
    version: 1,
    status: 'in-progress',
    createdAt,
    projectsExisted: state.projectsExists,
    dbExisted: state.dbExists,
    steps: {},
    target: plan.target,
    report: plan.report,
    usesGrants: plan.usesGrants,
    instanceId: randomBytes(8).toString('hex'),
    fingerprints: { base: storesFingerprint(dataDir) },
  });
  const journal = runJournal(dataDir, dir, options);
  return { status: 'applied', backupDir: dir, report: journal.report, conflicts: [] };
}

/**
 * Restore both stores from a migration backup: `projects.json` byte for byte
 * (or removed when it did not exist) and `workspaces.sqlite` from its VACUUM copy.
 * Closes the in-process store handles first; never run it against a live server.
 * Runs under the migration lock (or a lock the caller holds: `lockHeld`).
 *
 * @param {string} dataDir
 * @param {string} [backupDir] defaults to the newest backup
 * @param {{ lockHeld?: boolean }} [options]
 */
export function rollbackWorkspaceModelMigration(dataDir, backupDir = '', options = {}) {
  return withMigrationLock(dataDir, options.lockHeld, () => rollbackLocked(dataDir, backupDir));
}

/**
 * @param {string} dataDir
 * @param {string} backupDir
 */
function rollbackLocked(dataDir, backupDir) {
  const dir = backupDir ? path.resolve(backupDir) : listMigrationBackups(dataDir).pop() || '';
  if (!dir || !fs.existsSync(path.join(dir, JOURNAL_FILE))) throw migrationError('backup_not_found', 'no migration backup to roll back');
  const journal = readJournal(dir);
  if (!journal.steps?.backup) throw migrationError('backup_incomplete', `${dir} has no complete backup`);
  closeAllWorkspacesStores();
  const projectsFile = path.join(dataDir, PROJECTS_FILE_NAME);
  if (journal.projectsExisted) {
    const temporary = `${projectsFile}.${randomUUID()}.tmp`;
    fs.copyFileSync(path.join(dir, BACKUP_PROJECTS), temporary);
    fs.renameSync(temporary, projectsFile);
  } else {
    fs.rmSync(projectsFile, { force: true });
  }
  const dbFile = workspacesDbPath(dataDir);
  for (const suffix of ['-wal', '-shm']) fs.rmSync(`${dbFile}${suffix}`, { force: true });
  if (journal.dbExisted) {
    const temporary = `${dbFile}.${randomUUID()}.tmp`;
    fs.copyFileSync(path.join(dir, BACKUP_DB), temporary);
    fs.renameSync(temporary, dbFile);
  } else {
    fs.rmSync(dbFile, { force: true });
  }
  journal.status = 'rolled-back';
  journal.rolledBackAt = new Date().toISOString();
  writeJournal(dir, journal);
  return { status: 'rolled-back', backupDir: dir };
}

/**
 * Is a Cretli server running on this data directory? The server holds the
 * delegation owner lock for its whole life; a live owner PID (with a matching
 * start time) or a live owner socket means yes.
 *
 * @param {string} dataDir
 * @returns {Promise<boolean>}
 */
export async function isCretliServerRunning(dataDir) {
  const { lockDir, sockPath, metaPath } = getDelegationOwnerLockPaths({ dataDir });
  if (!fs.existsSync(lockDir)) return false;
  let meta = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (Number(parsed?.pid) > 0) meta = { pid: Number(parsed.pid), pidStart: String(parsed.pidStart || '') };
  } catch { meta = null; }
  if (meta && isStoredOwnerLive(meta)) return true;
  return isLockSocketLive(sockPath);
}

// ---------------------------------------------------------------- startup

/**
 * Synchronous check used at boot: is the delegation owner lock of this data dir
 * held by a live process other than this one? Missing metadata in an existing
 * lock directory counts as live (the owner may not have written it yet).
 *
 * @param {string} dataDir
 * @returns {boolean}
 */
export function isForeignOwnerLive(dataDir) {
  const { lockDir, metaPath } = getDelegationOwnerLockPaths({ dataDir });
  if (!fs.existsSync(lockDir)) return false;
  let meta = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (Number(parsed?.pid) > 0) meta = { pid: Number(parsed.pid), pidStart: String(parsed.pidStart || '') };
  } catch { meta = null; }
  if (meta && meta.pid === process.pid) return false;
  return isStoredOwnerLive(meta);
}

/**
 * @param {string} dataDir
 * @returns {Record<string, any> | null}
 */
export function readWorkspaceModelMigrationReport(dataDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dataDir, REPORT_FILE), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Boot hook. v2: logs invariant violations. Legacy: dry run; with no conflicts and
 * `CRETLI_WORKSPACE_MODEL_AUTO_MIGRATE=1` it applies (with backup, never with
 * grants), otherwise it stays legacy. Every outcome is logged and written to
 * `<dataDir>/workspace-model-migration-report.json` for the Projects banner.
 * Never throws: a failure leaves the install in legacy mode.
 *
 * @param {{ dataDir: string, env?: Record<string, string | undefined>, log?: Pick<Console, 'log' | 'warn' | 'error'> }} options
 */
export function runWorkspaceModelStartup({ dataDir, env = process.env, log = console }) {
  // Another live process owning this data dir (a second server, or the CLI racing
  // a boot that has not taken the delegation owner lock yet) must not see both
  // stores rewritten under it: the boot then only reports.
  const requested = String(env[AUTO_MIGRATE_ENV] || '') === '1';
  const foreignOwner = requested && isForeignOwnerLive(dataDir);
  if (foreignOwner) log.warn(`[projects] ${AUTO_MIGRATE_ENV}=1 ignored: another live process owns ${dataDir}`);
  const auto = requested && !foreignOwner;
  /** @type {Record<string, any>} */
  let report;
  /**
   * Write only under the migration lock, re-checking the server owner lock once
   * it is held; a busy lock or a foreign owner leaves the stores untouched.
   * @param {(journal?: string) => Record<string, any>} write
   * @param {Record<string, any>} skipped report when the write cannot run
   */
  const underLock = (write, skipped) => {
    let lock;
    try {
      lock = acquireMigrationLock(dataDir);
    } catch (err) {
      if (/** @type {any} */ (err)?.code !== 'migration_locked') throw err;
      log.warn(`[projects] workspace model migration skipped: ${/** @type {any} */ (err).message}`);
      return { ...skipped, lockedBy: /** @type {any} */ (err).pid || 0 };
    }
    try {
      if (isForeignOwnerLive(dataDir)) {
        log.warn(`[projects] workspace model migration skipped: another live process owns ${dataDir}`);
        return skipped;
      }
      return write();
    } finally {
      lock.release();
    }
  };
  try {
    const pending = findIncompleteMigration(dataDir);
    if (pending) {
      // Never plan over a half-applied state: resume it (verified against the
      // journal fingerprints) or report it for a human to resume or roll back.
      const journal = path.join(pending, JOURNAL_FILE);
      const interrupted = { status: 'interrupted', journal, command: `node scripts/migrate-projects-workspaces.mjs --rollback ${pending}` };
      if (!auto) {
        report = interrupted;
        log.warn(`[projects] workspace model migration was interrupted (${journal}); resume with --apply or undo with --rollback`);
      } else {
        report = underLock(() => {
          try {
            const result = applyWorkspaceModelMigration(dataDir, { lockHeld: true });
            return { status: 'migrated', resumed: true, backupDir: result.backupDir, narrowed: result.report?.narrowed || [] };
          } catch (err) {
            if (/** @type {any} */ (err)?.code !== 'journal_stores_changed' && /** @type {any} */ (err)?.code !== 'journal_unverifiable') throw err;
            log.error(`[projects] ${/** @type {any} */ (err).message}`);
            return { ...interrupted, reason: /** @type {any} */ (err).code };
          }
        }, interrupted);
      }
    } else {
      const state = readMigrationInput(dataDir);
      if (state.marker === WORKSPACE_MODEL_V2) {
        const violations = checkWorkspaceModelInvariants({ projects: state.projects, settings: state.settings });
        report = { status: 'v2', violations };
        if (violations.length) log.error(`[projects] workspace model v2: ${violations.length} invariant violation(s)`, violations);
      } else {
        const plan = computeMigrationPlan({ projects: state.projects, settings: state.settings, policyFor: policyLookup(dataDir) });
        const pendingReport = {
          status: 'pending',
          kind: plan.kind,
          narrowed: plan.report?.narrowed || [],
          browserPolicyChanges: plan.report?.browserPolicyChanges || [],
          browserPolicyKeyChanges: plan.report?.browserPolicyKeyChanges || [],
        };
        if (!plan.ok) {
          report = {
            status: 'legacy-conflicts',
            conflicts: plan.conflicts,
            command: 'node scripts/migrate-projects-workspaces.mjs --data-dir <dir> --dry-run --map <file.json>',
          };
          log.warn(`[projects] workspace model migration blocked by ${plan.conflicts.length} conflict(s); staying in legacy mode`);
        } else if (!auto) {
          report = pendingReport;
          log.log(`[projects] workspace model migration ready (dry run, ${AUTO_MIGRATE_ENV}=1 applies it at boot)`);
        } else {
          report = underLock(() => {
            const result = applyWorkspaceModelMigration(dataDir, { lockHeld: true });
            const done = {
              status: 'migrated',
              backupDir: result.backupDir,
              narrowed: result.report?.narrowed || [],
              browserPolicyChanges: result.report?.browserPolicyChanges || [],
              browserPolicyKeyChanges: result.report?.browserPolicyKeyChanges || [],
            };
            log.log(`[projects] workspace model migrated (${result.status}); backup: ${result.backupDir || 'none'}`);
            if (done.narrowed.length) log.warn('[projects] migration narrowed folder visibility', done.narrowed);
            return done;
          }, pendingReport);
        }
      }
    }
  } catch (err) {
    report = { status: 'error', code: String(/** @type {any} */ (err)?.code || 'error'), message: String(/** @type {any} */ (err)?.message || err) };
    log.error(`[projects] workspace model startup check failed: ${report.message}`);
  }
  report.at = new Date().toISOString();
  try {
    writeFileAtomic(path.join(dataDir, REPORT_FILE), `${JSON.stringify(report, null, 2)}\n`);
  } catch { /* the log line is enough when the data dir is read-only */ }
  return report;
}

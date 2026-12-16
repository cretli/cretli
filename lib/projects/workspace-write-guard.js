/**
 * Registry write guard of the unified project model (v2).
 *
 * `replaceWorkspaceSettings` (lib/persist/workspaces-store.js) is the only write
 * point of the workspace registry and its folder overlay. In v2 it runs every
 * write through `planWorkspaceWrite` first, which applies the rules of the
 * approved plan ("Egzekwowanie"):
 *
 * - (a) a new registry row without a project gets an empty project (no
 *   environments, so no hosts); its default folder becomes `repo`, every other
 *   folder `context`;
 * - (b) a removed row removes its project, but only when the project has no
 *   environments; otherwise the write is refused (409);
 * - (c) a write that leaves a touched row violating I2 or I3 is refused (409);
 *   rows the write does not touch are not re-judged, so a pre-existing
 *   violation elsewhere never blocks an unrelated save;
 * - (d) a folder appended to an existing row is `context` whatever the source;
 *   a missing role never changes a stored one; `context` -> `repo` needs the
 *   explicit human actor (`roleActor: 'human'`, passed only by the human panel
 *   route), otherwise the write is refused (403).
 *
 * Pure: no I/O. The caller persists both stores and compensates on failure.
 */

import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { samePath } from '../same-path.js';
import { sanitizeWorkspaces, toPosixPath } from '../persist/workspace-registry.js';
import { folderRole, sanitizeWorkspaceSidebarConfig } from '../persist/settings-sidebar.js';
import { ProjectStoreError, normalizeProjectInput, slugify } from './validate.js';
import { checkWorkspaceModelInvariants, defaultFolderOfOverlay } from './workspace-model.js';

/** Role-change actor accepted by the guard; anything else is an automatic write. */
export const WORKSPACE_ROLE_ACTOR_HUMAN = 'human';

/**
 * Structured refusal of a registry write. `status` is 409 (conflict with the
 * model) or 403 (role change without a human actor); routes map it verbatim.
 *
 * @param {string} code
 * @param {number} status
 * @param {Record<string, unknown>} [details]
 * @returns {ProjectStoreError}
 */
export function workspaceWriteRefusal(code, status, details = {}) {
  const error = new ProjectStoreError(code, status);
  /** @type {any} */ (error).registryRefusal = true;
  /** @type {any} */ (error).details = details;
  return error;
}

/**
 * @param {unknown} error
 * @returns {boolean} true for a refusal raised by the registry write guard
 */
export function isWorkspaceWriteRefusal(error) {
  return error instanceof ProjectStoreError && /** @type {any} */ (error).registryRefusal === true;
}

/**
 * JSON body of a refusal for HTTP routes: `{ ok, error, code, details }`.
 *
 * @param {any} error
 * @returns {{ status: number, body: Record<string, unknown> }}
 */
export function workspaceWriteRefusalResponse(error) {
  return {
    status: Number(error?.status) || 409,
    body: { ok: false, error: String(error?.code || 'workspaceWriteRefused'), code: String(error?.code || ''), details: error?.details || {} },
  };
}

/**
 * Key of `folders` naming the same path as `wanted` (exact key first).
 *
 * @param {Record<string, any>} folders
 * @param {string} wanted
 * @returns {string | undefined}
 */
function findFolderKey(folders, wanted) {
  if (!wanted) return undefined;
  if (Object.hasOwn(folders, wanted)) return wanted;
  return Object.keys(folders).find((key) => samePath(key, wanted));
}

/**
 * Pair new registry rows with old ones the way the store keeps row identity:
 * by id first, then by `importedFrom` (a converted `.code-workspace` row).
 *
 * @param {Array<Record<string, any>>} registry
 * @param {Array<Record<string, any>>} oldRegistry
 * @returns {Map<string, Record<string, any>>} new id -> old entry
 */
function matchOldRows(registry, oldRegistry) {
  /** @type {Map<string, Record<string, any>>} */
  const matched = new Map();
  const used = new Set();
  for (const row of registry) {
    const old = oldRegistry.find((entry) => entry.id === row.id);
    if (old) { matched.set(row.id, old); used.add(old.id); }
  }
  for (const row of registry) {
    if (matched.has(row.id) || !row.importedFrom) continue;
    // A file row converted before it carried `importedFrom` is matched by its own id.
    const old = oldRegistry.find((entry) => !used.has(entry.id) && entry.importedFrom === row.importedFrom)
      || oldRegistry.find((entry) => !used.has(entry.id) && entry.kind === 'file' && entry.id === row.importedFrom);
    if (old) { matched.set(row.id, old); used.add(old.id); }
  }
  return matched;
}

/**
 * A fresh empty project for a new row: no environments, no folders of its own.
 *
 * @param {Record<string, any>} row registry entry
 * @param {Record<string, any>} overlay sidebar entry
 * @param {Set<string>} slugs taken slugs (updated)
 * @param {string} now ISO time
 */
function emptyProjectFor(row, overlay, slugs, now) {
  const home = defaultFolderOfOverlay(overlay);
  const name = String(overlay.label || row.label || (home ? path.posix.basename(home) : '') || 'Project').slice(0, 200);
  const base = slugify(name);
  let slug = base;
  for (let n = 2; slugs.has(slug); n += 1) slug = `${base.slice(0, 58)}-${n}`;
  slugs.add(slug);
  return { id: randomUUID(), ...normalizeProjectInput({ name, slug, workspaceId: row.id }), createdAt: now, updatedAt: now };
}

/**
 * @typedef {{
 *   workspaceId: string,
 *   folder: string,
 *   projectId: string,
 *   environments: number,
 * }} RolePromotion
 */

/**
 * Apply rules (a)-(d) to one registry write.
 *
 * @param {{
 *   current: Record<string, any>,
 *   next: Record<string, any>,
 *   projects: any[],
 *   roleActor?: string,
 *   resolveAlias?: (ref: string) => string,
 *   takeover?: boolean,
 *   now?: string,
 * }} input `current`/`next`: settings-shaped sections before/after the write;
 *   `resolveAlias` maps a former id or row UUID to the current (old) registry id;
 *   `takeover`: the store had no data yet, so rows already paired with a project
 *   are taken over as they are (rows without a project still follow rule (a)).
 * @returns {{ sidebar: Record<string, any>, projects: any[], promotions: RolePromotion[], removedProjectIds: string[], createdProjectIds: string[] }}
 */
export function planWorkspaceWrite({ current, next, projects, roleActor = '', resolveAlias, takeover = false, now = new Date().toISOString() }) {
  const oldRegistry = sanitizeWorkspaces(current?.workspaces);
  const registry = sanitizeWorkspaces(next?.workspaces);
  const oldSidebar = sanitizeWorkspaceSidebarConfig(current?.workspaceSidebarConfig);
  const sidebar = sanitizeWorkspaceSidebarConfig(next?.workspaceSidebarConfig);
  const human = roleActor === WORKSPACE_ROLE_ACTOR_HUMAN;
  const list = Array.isArray(projects) ? projects : [];
  const oldIds = new Set(oldRegistry.map((entry) => entry.id));
  const newIds = new Set(registry.map((entry) => entry.id));

  /** Row a project is paired with: a new row id (pre-paired by the project service) or an old row id. */
  const pairedRow = (project) => {
    const ref = String(project?.workspaceId || '').trim();
    if (!ref) return '';
    // A not yet stored row id: only the first write of a fresh store (takeover) pairs
    // it as is; otherwise a dangling reference is examined below as an adoption.
    if (newIds.has(ref) && !oldIds.has(ref)) return ref;
    if (oldIds.has(ref)) return ref;
    const posix = toPosixPath(ref);
    if (oldIds.has(posix)) return posix;
    const resolved = typeof resolveAlias === 'function' ? String(resolveAlias(ref) || '') : '';
    return oldIds.has(resolved) ? resolved : '';
  };
  /** @type {Map<string, any[]>} */
  const projectsByRow = new Map();
  for (const project of list) {
    const rowId = pairedRow(project);
    if (!rowId) continue;
    projectsByRow.set(rowId, [...(projectsByRow.get(rowId) || []), project]);
  }

  const matched = matchOldRows(registry, oldRegistry);
  const touched = new Set();
  /** @type {Map<string, any>} project id -> replacement */
  const replaced = new Map();
  /** @type {any[]} */
  const created = [];
  /** @type {RolePromotion[]} */
  const promotions = [];
  const slugs = new Set(list.map((project) => String(project?.slug || '')));

  for (const row of registry) {
    const old = matched.get(row.id);
    const entry = { ...(sidebar[row.id] || {}) };
    const folders = { ...(entry.folders || {}) };
    if (!old) {
      touched.add(row.id);
      const takenOver = takeover ? projectsByRow.get(row.id) || [] : [];
      if (takenOver.length > 0) {
        // First write of a not yet initialised store (config.json takeover, restored
        // database): a row already paired with a project keeps the roles it carries.
        // Nothing was recorded before, so supplied `repo` roles on a project with
        // environments would grant server access unseen: human actor only.
        const withEnvironments = takenOver.find((project) => Array.isArray(project?.environments) && project.environments.length > 0);
        if (withEnvironments) {
          if (!human) {
            throw workspaceWriteRefusal('workspaceRoleChangeDenied', 403, {
              workspaceId: row.id, projectId: String(withEnvironments.id || ''), reason: 'adoptProjectWithEnvironments',
            });
          }
          for (const [key, meta] of Object.entries(folders)) {
            if (folderRole(meta) !== 'repo') continue;
            promotions.push({
              workspaceId: row.id, folder: key, projectId: String(withEnvironments.id || ''), environments: withEnvironments.environments.length,
            });
          }
        }
        continue;
      }
      // (a) New row: the default folder is the project's repo, everything else context.
      for (const key of Object.keys(folders)) folders[key] = { ...folders[key], role: 'context' };
      const home = defaultFolderOfOverlay(entry);
      if (home) {
        const key = findFolderKey(folders, home) || home;
        folders[key] = { ...(folders[key] || {}), role: 'repo' };
      }
      if (Object.keys(folders).length > 0) entry.folders = folders;
      sidebar[row.id] = entry;
      const paired = projectsByRow.get(row.id) || [];
      // A new row (e.g. restored from a backup) whose id an existing project still
      // references would adopt that project. Its default folder becomes `repo`, so when
      // the project has environments this is an access grant: human actor only.
      const withEnvironments = paired.filter((project) => Array.isArray(project?.environments) && project.environments.length > 0);
      if (withEnvironments.length > 0) {
        if (!human) {
          throw workspaceWriteRefusal('workspaceRoleChangeDenied', 403, {
            workspaceId: row.id, projectId: String(withEnvironments[0].id || ''), reason: 'adoptProjectWithEnvironments',
          });
        }
        if (home) {
          promotions.push({
            workspaceId: row.id,
            folder: findFolderKey(folders, home) || home,
            projectId: String(withEnvironments[0].id || ''),
            environments: withEnvironments[0].environments.length,
          });
        }
      }
      if (paired.length === 0) {
        const project = emptyProjectFor(row, entry, slugs, now);
        created.push(project);
        projectsByRow.set(row.id, [project]);
      }
      continue;
    }
    const oldEntry = oldSidebar[old.id] || {};
    const oldFolders = oldEntry.folders || {};
    for (const [key, meta] of Object.entries(folders)) {
      const prevKey = findFolderKey(oldFolders, key);
      if (prevKey === undefined) {
        // (d) Appended folder: context, whatever the source of the write.
        folders[key] = { ...meta, role: 'context' };
        touched.add(row.id);
        continue;
      }
      const prevRole = folderRole(oldFolders[prevKey]);
      const requested = meta.role;
      let role = prevRole;
      if (requested === 'repo' && prevRole !== 'repo') {
        if (!human) {
          throw workspaceWriteRefusal('workspaceRoleChangeDenied', 403, { workspaceId: row.id, folder: key });
        }
        role = 'repo';
        const project = (projectsByRow.get(old.id) || [])[0];
        promotions.push({
          workspaceId: row.id,
          folder: key,
          projectId: String(project?.id || ''),
          environments: Array.isArray(project?.environments) ? project.environments.length : 0,
        });
      } else if (requested === 'context') {
        role = 'context';
      }
      folders[key] = { ...meta, role };
    }
    if (Object.keys(folders).length > 0) entry.folders = folders;
    sidebar[row.id] = entry;
    if (old.id !== row.id
      || JSON.stringify(row) !== JSON.stringify(old)
      || JSON.stringify(entry) !== JSON.stringify(oldEntry)) {
      touched.add(row.id);
    }
    const paired = projectsByRow.get(old.id) || [];
    if (old.id !== row.id) {
      // A converted row keeps its project: re-point the pairing to the new id.
      for (const project of paired) replaced.set(project.id, { ...project, workspaceId: row.id });
      projectsByRow.delete(old.id);
      projectsByRow.set(row.id, paired);
    }
    if (paired.length === 0 && touched.has(row.id)) {
      // A touched row without a project is repaired with an empty one (it grants nothing).
      const project = emptyProjectFor(row, entry, slugs, now);
      created.push(project);
      projectsByRow.set(row.id, [project]);
    }
  }

  // (b) Removed rows take their projects along, unless a project has environments.
  const removed = new Set();
  const matchedOldIds = new Set([...matched.values()].map((entry) => entry.id));
  for (const old of oldRegistry) {
    if (matchedOldIds.has(old.id)) continue;
    for (const project of projectsByRow.get(old.id) || []) {
      const environments = Array.isArray(project?.environments) ? project.environments.length : 0;
      if (environments > 0) {
        throw workspaceWriteRefusal('workspaceProjectHasEnvironments', 409, {
          workspaceId: old.id, projectId: String(project.id || ''), environments,
        });
      }
      removed.add(project.id);
    }
  }

  const nextProjects = [...list
    .filter((project) => !removed.has(project?.id))
    .map((project) => {
      const base = replaced.get(project?.id) || project;
      const related = Array.isArray(base?.relatedProjectIds) ? base.relatedProjectIds : null;
      if (!related || !related.some((id) => removed.has(id))) return base;
      const kept = related.filter((id) => !removed.has(id));
      const { relatedProjectIds: _drop, ...rest } = base;
      return kept.length > 0 ? { ...rest, relatedProjectIds: kept } : rest;
    }), ...created];

  // (c) I1-I3 over the result, judged only for the rows this write touched.
  const violations = checkWorkspaceModelInvariants({
    projects: nextProjects,
    settings: { workspaces: registry, workspaceSidebarConfig: sidebar },
    resolveAlias: (ref) => {
      const resolved = typeof resolveAlias === 'function' ? String(resolveAlias(ref) || '') : '';
      const match = registry.find((row) => matched.get(row.id)?.id === resolved);
      return match ? match.id : resolved;
    },
  }).filter((violation) => {
    const ids = [violation.workspaceId, ...(violation.workspaceIds || [])].filter(Boolean);
    if (ids.length > 0) return ids.some((id) => touched.has(id));
    // Project-side I1 violations: only projects this write created or re-paired.
    const ownIds = [violation.projectId, ...(violation.projectIds || [])].filter(Boolean);
    return ownIds.some((id) => created.some((project) => project.id === id) || replaced.has(id));
  });
  if (violations.length > 0) {
    throw workspaceWriteRefusal('workspaceModelInvariant', 409, { violations });
  }
  return {
    sidebar,
    projects: nextProjects,
    promotions,
    removedProjectIds: [...removed],
    createdProjectIds: created.map((project) => project.id),
  };
}

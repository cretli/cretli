/**
 * Project <-> registry row operations started from the project side (the
 * Projects panel and `/api/projects`).
 *
 * In the unified project model (v2) a project and its workspace registry row are
 * one pair (I1). Every change that affects both stores goes through here so the
 * pair never splits:
 *
 * - `create`: the registry row is written first (the registry write guard pairs it
 *   with a fresh empty project), then the project gets the submitted fields; a
 *   failed second write removes the row again (compensation).
 * - `remove`: the registry row is removed (the guard removes the project with it
 *   and refuses a project that has environments).
 * - `update`: plain project fields; in v2 `workspaceFolders` / `workspaceId` are
 *   derived from the registry and never edited here.
 * - `setFolderRole`: the only path that may promote a folder to `repo`. It is
 *   called by the human panel route only (MCP and widget tokens are refused
 *   upstream) and passes the explicit human actor to the write point. A promotion
 *   on a project with environments is recorded in the server agent access log as
 *   an access grant.
 *
 * Legacy mode (no marker) keeps the plain project store behaviour.
 */

import path from 'node:path';
import { createProjectStore, ProjectStoreError } from './store.js';
import { normalizeProjectInput } from './validate.js';
import { isWorkspaceModelV2, defaultFolderOfOverlay, projectRepoFolders } from './workspace-model.js';
import { assertManifestRepoBounds, normalizeModuleManifest } from './modules.js';
import { WORKSPACE_ROLE_ACTOR_HUMAN, isWorkspaceWriteRefusal } from './workspace-write-guard.js';
import { loadSettings as defaultLoadSettings, saveSettings as defaultSaveSettings } from '../persist/settings.js';
import { sanitizeWorkspaces, toPosixPath } from '../persist/workspace-registry.js';
import { folderRole, sanitizeWorkspaceSidebarConfig } from '../persist/settings-sidebar.js';
import { resolveWorkspaceRef } from '../persist/workspaces-store.js';
import { applyWorkspaceAddPath, applyWorkspaceRemoveId } from '../workspace-list.js';
import { invalidateWorkspacesCache } from '../workspace-registry-service.js';
import { createServerAgentAccessLog } from '../servers/agent-access-log.js';
import { samePath } from '../same-path.js';

/**
 * Fields of a project that the registry owns in v2, plus the read-only folder view
 * (`workspace`) and the create-only `folder` that the panel may echo back.
 */
const REGISTRY_OWNED_FIELDS = ['workspaceFolders', 'workspaceId', 'workspace', 'folder'];

/**
 * @param {unknown} input
 * @returns {Record<string, any>}
 */
function withoutPanelFields(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return /** @type {any} */ (input);
  const { workspace: _view, folder: _folder, ...rest } = /** @type {Record<string, any>} */ (input);
  return rest;
}

/**
 * @param {unknown} input
 * @returns {Record<string, any>}
 */
function withoutRegistryFields(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return /** @type {any} */ (input);
  const copy = { ...input };
  for (const key of REGISTRY_OWNED_FIELDS) delete copy[key];
  return copy;
}

/**
 * @param {{
 *   store?: ReturnType<typeof createProjectStore>,
 *   dataDir?: string,
 *   loadSettings?: () => Record<string, any>,
 *   saveSettings?: (settings: Record<string, any>, options?: Record<string, any>) => void,
 *   accessLog?: { append: (row: Record<string, any>) => unknown } | null,
 *   log?: (message: string, detail?: unknown) => void,
 * }} [deps]
 */
export function createProjectWorkspaceService(deps = {}) {
  const store = deps.store || createProjectStore({ dataDir: deps.dataDir });
  const dataDir = deps.dataDir || path.dirname(store.file);
  const loadSettings = deps.loadSettings || defaultLoadSettings;
  const saveSettings = deps.saveSettings || defaultSaveSettings;
  const log = deps.log || ((message, detail) => console.info(message, detail));
  /** @type {{ append: (row: Record<string, any>) => unknown } | null} */
  let accessLog = deps.accessLog === undefined ? null : deps.accessLog;
  const getAccessLog = () => {
    if (accessLog === null && deps.accessLog === undefined) accessLog = createServerAgentAccessLog({ dataDir });
    return accessLog;
  };

  const v2 = () => isWorkspaceModelV2(dataDir);
  const resolveAlias = (ref) => resolveWorkspaceRef(dataDir, ref)?.id || '';

  /**
   * Registry row of a project (current id), or null.
   * @param {any} project
   * @param {Record<string, any>} settings
   */
  function rowOfProject(project, settings) {
    const ref = String(project?.workspaceId || '').trim();
    if (!ref) return null;
    const registry = sanitizeWorkspaces(settings.workspaces);
    const direct = registry.find((entry) => entry.id === ref || entry.id === toPosixPath(ref));
    if (direct) return direct;
    const resolved = resolveAlias(ref);
    return resolved ? registry.find((entry) => entry.id === resolved) || null : null;
  }

  /**
   * Read-only folder view of the paired row: every folder with its role.
   * @param {any} project
   * @param {Record<string, any>} settings
   */
  function workspaceSummary(project, settings) {
    const row = rowOfProject(project, settings);
    if (!row) return null;
    const overlay = sanitizeWorkspaceSidebarConfig(settings.workspaceSidebarConfig)[row.id] || {};
    return {
      id: row.id,
      kind: row.kind,
      label: overlay.label || row.label || '',
      color: overlay.color || '',
      icon: overlay.icon || '',
      defaultFolder: defaultFolderOfOverlay(overlay),
      folders: Object.entries(overlay.folders || {}).map(([folderPath, meta]) => ({
        path: folderPath,
        name: meta.name || path.posix.basename(folderPath),
        enabled: meta.enabled !== false,
        role: folderRole(meta),
      })),
    };
  }

  /**
   * Put a folder back to `context` when it is `repo` in the registry now (the stored
   * state, not the caller's copy). A demotion needs no human actor.
   * @param {string} workspaceId
   * @param {string} folder
   */
  function revertPromotion(workspaceId, folder) {
    try {
      const current = loadSettings();
      const sidebar = sanitizeWorkspaceSidebarConfig(current.workspaceSidebarConfig);
      const entry = sidebar[workspaceId] || {};
      if (folderRole(entry.folders?.[folder]) !== 'repo') return;
      sidebar[workspaceId] = { ...entry, folders: { ...entry.folders, [folder]: { ...entry.folders[folder], role: 'context' } } };
      current.workspaceSidebarConfig = sidebar;
      try {
        saveSettings(current);
      } catch (error) {
        // The registry commit comes first; only a failure that left `repo` in place matters.
        const after = sanitizeWorkspaceSidebarConfig(loadSettings().workspaceSidebarConfig)[workspaceId];
        if (folderRole(after?.folders?.[folder]) === 'repo') throw error;
      }
      invalidateWorkspacesCache();
    } catch (error) {
      log('[projects] could not revert a failed folder promotion', String(error));
    }
  }

  /**
   * Undo a failed `create`: remove the freshly minted registry row when it was
   * committed, and the empty project paired with it. The row id is new (a create
   * never reuses an existing row), so removing it cannot touch earlier state. Looks
   * at the stored state, not the caller's copy, because a failure may come before
   * or after the registry commit.
   * @param {string} workspaceId
   */
  function compensateCreate(workspaceId) {
    try {
      const rollback = loadSettings();
      if (sanitizeWorkspaces(rollback.workspaces).some((entry) => entry.id === workspaceId)) {
        applyWorkspaceRemoveId(rollback, workspaceId);
        try {
          saveSettings(rollback);
        } catch (error) {
          // The registry commit comes first; only a failure that left the row in place matters.
          if (sanitizeWorkspaces(loadSettings().workspaces).some((entry) => entry.id === workspaceId)) throw error;
        }
      }
      invalidateWorkspacesCache();
    } catch (rollbackError) {
      log('[projects] compensation failed: registry row of a failed project create stays', { workspaceId, error: String(rollbackError) });
      return;
    }
    // The write guard removes the paired project with its row; a leftover one goes now.
    try {
      for (const project of store.list()) {
        if (project.workspaceId === workspaceId) store.remove(project.id);
      }
    } catch (rollbackError) {
      log('[projects] compensation failed: empty project of a failed create stays', { workspaceId, error: String(rollbackError) });
    }
  }

  return {
    /** @returns {boolean} */
    isV2: v2,

    /** Projects with the folder view of their registry row (v2 only). */
    list() {
      const projects = store.list();
      if (!v2()) return projects;
      const settings = loadSettings();
      return projects.map((project) => ({ ...project, workspace: workspaceSummary(project, settings) }));
    },

    /** @param {string} id */
    get(id) {
      const project = store.get(id);
      if (!project) throw new ProjectStoreError('projectNotFound', 404);
      if (!v2()) return project;
      return { ...project, workspace: workspaceSummary(project, loadSettings()) };
    },

    /**
     * v2: `input.folder` (absolute directory) becomes the new row's default `repo` folder.
     * @param {any} input
     */
    create(input) {
      const makeError = (code, status, field = '') => new ProjectStoreError(code, status, field);
      // Legacy: the panel's create-only `folder` and the read-only view are not project fields.
      if (!v2()) {
        const clean = withoutPanelFields(input);
        if (clean?.moduleManifest !== undefined && clean?.moduleManifest !== null) {
          const manifest = normalizeModuleManifest(clean.moduleManifest, { makeError });
          assertManifestRepoBounds(manifest, Array.isArray(clean.workspaceFolders) ? clean.workspaceFolders : [], { checkFilesystem: true, makeError });
        }
        return store.create(clean);
      }
      const fields = withoutRegistryFields(input);
      // Validate before any write so a bad payload never leaves a row behind.
      normalizeProjectInput(fields);
      const folder = typeof input?.folder === 'string' ? input.folder.trim() : '';
      if (!folder || !path.isAbsolute(folder)) throw new ProjectStoreError('projectInvalid', 400, 'folder');
      if (fields?.moduleManifest !== undefined && fields?.moduleManifest !== null) {
        const manifest = normalizeModuleManifest(fields.moduleManifest, { makeError });
        assertManifestRepoBounds(manifest, [folder], { checkFilesystem: true, makeError });
      }
      const settings = loadSettings();
      const added = applyWorkspaceAddPath(settings, folder, { preferFolders: true, activate: false, label: fields?.name });
      if (!added.ok || !added.id) throw new ProjectStoreError('projectInvalid', 400, 'folder');
      try {
        // The registry (SQLite) and the paired empty project commit before config.json is
        // written, so even this first save can fail with the row already in place.
        saveSettings(settings);
        invalidateWorkspacesCache();
        const paired = store.list().find((project) => project.workspaceId === added.id);
        if (!paired) throw new ProjectStoreError('projectStorageUnavailable', 503);
        return store.update(paired.id, fields);
      } catch (error) {
        compensateCreate(added.id);
        throw error;
      }
    },

    /**
     * @param {string} id
     * @param {any} input
     */
    update(id, input) {
      const clean = v2() ? withoutRegistryFields(input) : withoutPanelFields(input);
      if (clean && typeof clean === 'object' && !Array.isArray(clean) && clean.moduleManifest !== undefined && clean.moduleManifest !== null) {
        const existing = store.get(id);
        if (existing) {
          const makeError = (code, status, field = '') => new ProjectStoreError(code, status, field);
          const manifest = normalizeModuleManifest(clean.moduleManifest, { makeError });
          const allowed = v2()
            ? projectRepoFolders(existing, { v2: true, settings: loadSettings(), resolveAlias })
            : (Array.isArray(clean.workspaceFolders) ? clean.workspaceFolders : existing.workspaceFolders || []);
          assertManifestRepoBounds(manifest, allowed, { checkFilesystem: true, makeError });
        }
      }
      return store.update(id, clean);
    },

    /** @param {string} id */
    remove(id) {
      if (!v2()) return store.remove(id);
      const project = store.get(id);
      if (!project) throw new ProjectStoreError('projectNotFound', 404);
      const settings = loadSettings();
      const row = rowOfProject(project, settings);
      if (!row) return store.remove(id);
      if ((project.environments || []).length > 0) {
        // Same refusal the write guard would raise, before touching anything.
        const error = new ProjectStoreError('workspaceProjectHasEnvironments', 409);
        /** @type {any} */ (error).registryRefusal = true;
        /** @type {any} */ (error).details = { workspaceId: row.id, projectId: id, environments: project.environments.length };
        throw error;
      }
      applyWorkspaceRemoveId(settings, row.id);
      saveSettings(settings);
      invalidateWorkspacesCache();
      // The guard removed the paired project; a project the guard did not see as paired goes now.
      if (store.get(id)) store.remove(id);
    },

    /**
     * Human-only role change of one folder of a registry row.
     * @param {{ workspaceId: string, folder: string, role: string }} input
     */
    setFolderRole(input) {
      if (!v2()) throw new ProjectStoreError('workspaceModelLegacy', 409);
      const role = input?.role === 'repo' || input?.role === 'context' ? input.role : '';
      if (!role) throw new ProjectStoreError('projectInvalid', 400, 'role');
      const settings = loadSettings();
      const registry = sanitizeWorkspaces(settings.workspaces);
      const ref = String(input?.workspaceId || '').trim();
      const row = registry.find((entry) => entry.id === ref) || registry.find((entry) => entry.id === resolveAlias(ref));
      if (!row) throw new ProjectStoreError('workspaceNotFound', 404, 'workspaceId');
      const sidebar = sanitizeWorkspaceSidebarConfig(settings.workspaceSidebarConfig);
      const overlay = sidebar[row.id] || {};
      const folders = { ...(overlay.folders || {}) };
      const key = Object.keys(folders).find((folderPath) => samePath(folderPath, String(input?.folder || '')));
      if (!key) throw new ProjectStoreError('workspaceFolderNotFound', 404, 'folder');
      const before = folderRole(folders[key]);
      const project = role === 'repo' ? store.list().find((item) => rowOfProject(item, settings)?.id === row.id) || null : null;
      const environments = Array.isArray(project?.environments) ? project.environments : [];
      const audited = role === 'repo' && environments.length > 0;
      const grantRows = (kind) => environments.flatMap((env) => {
        const hosts = Array.isArray(env?.hosts) ? env.hosts : [];
        const base = { kind, actor: 'human', projectId: project.id, environmentId: String(env?.id || ''), workspaceId: row.id, folder: key };
        return hosts.length > 0 ? hosts.map((host) => ({ ...base, hostId: String(host.id || '') })) : [{ ...base, hostId: '' }];
      });
      /** @param {Array<Record<string, any>>} rows */
      const appendAudit = (rows) => {
        const sink = getAccessLog();
        if (!sink) throw new Error('access log unavailable');
        for (const entry of rows) sink.append(entry);
      };
      if (before === role) {
        // A repeated promotion re-records the grant, so a repo folder whose earlier audit
        // was lost never reports success without a durable entry.
        if (audited) {
          try { appendAudit(grantRows('workspaceFolderRepoGrant')); } catch (error) {
            log('[projects] could not re-record a folder access grant', String(error));
            throw new ProjectStoreError('workspaceRoleAuditUnavailable', 503);
          }
        }
        return { workspaceId: row.id, folder: key, role, changed: false };
      }
      // A repo folder on a project with environments is an access grant. The audit
      // entry is written first (fail closed): the role never becomes effective unaudited.
      if (audited) {
        try { appendAudit(grantRows('workspaceFolderRepoGrant')); } catch (error) {
          log('[projects] folder promotion refused: the access grant could not be audited', String(error));
          throw new ProjectStoreError('workspaceRoleAuditUnavailable', 503);
        }
      }
      folders[key] = { ...folders[key], role };
      sidebar[row.id] = { ...overlay, folders };
      settings.workspaceSidebarConfig = sidebar;
      try {
        saveSettings(settings, { workspaceRoleActor: WORKSPACE_ROLE_ACTOR_HUMAN });
      } catch (error) {
        // The registry may already be committed when a later step (config.json) fails:
        // never leave a promotion effective after a failed call.
        if (role === 'repo') revertPromotion(row.id, key);
        if (audited) {
          try { appendAudit(grantRows('workspaceFolderRepoGrantFailed')); } catch { /* the grant entry already exists */ }
        }
        if (isWorkspaceWriteRefusal(error)) throw error;
        log('[projects] folder role change failed', String(error));
        throw new ProjectStoreError('workspaceRoleSaveFailed', 503);
      }
      invalidateWorkspacesCache();
      if (audited) log('[projects] folder promoted to repo grants server access', { projectId: project.id, workspaceId: row.id, folder: key });
      return { workspaceId: row.id, folder: key, role, changed: true };
    },
  };
}

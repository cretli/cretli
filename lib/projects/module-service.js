/**
 * Project module manifest operations: read, save, bounded discovery,
 * accepting/editing/dismissing/restoring candidates, and chat module context
 * resolution.
 */

import path from 'node:path';
import { createProjectStore, ProjectStoreError } from './store.js';
import {
  assertManifestRepoBounds,
  buildCandidateKey,
  getProjectModuleManifest,
  MODULE_MANIFEST_VERSION,
  normalizeModuleEntry,
  normalizeModuleManifest,
  normalizeRelativeModulePath,
  resolveChatModuleContext,
} from './modules.js';
import { discoverProjectModules } from './module-discovery.js';
import {
  isWorkspaceModelV2,
  listProjectsForFolder,
  projectRepoFolders,
  projectWorkspaceEntry,
} from './workspace-model.js';
import { loadSettings as defaultLoadSettings } from '../persist/settings.js';
import { resolveWorkspaceRef } from '../persist/workspaces-store.js';
import { samePath } from '../same-path.js';

/** @param {string} code @param {number} status @param {string} [field] */
const makeError = (code, status, field = '') => new ProjectStoreError(code, status, field);

/**
 * @param {{
 *   store?: ReturnType<typeof createProjectStore>,
 *   dataDir?: string,
 *   loadSettings?: () => Record<string, any>,
 * }} [deps]
 */
export function createProjectModuleService(deps = {}) {
  const store = deps.store || createProjectStore({ dataDir: deps.dataDir });
  const dataDir = deps.dataDir || path.dirname(store.file);
  const loadSettings = deps.loadSettings || defaultLoadSettings;

  const v2 = () => isWorkspaceModelV2(dataDir);
  const resolveAlias = (ref) => resolveWorkspaceRef(dataDir, ref)?.id || '';

  function modelContext() {
    if (!v2()) return { v2: false, settings: null };
    return { v2: true, settings: loadSettings(), resolveAlias };
  }

  /** @param {any} project */
  function repoFoldersForProject(project) {
    return projectRepoFolders(project, modelContext());
  }

  /** @param {string} projectId */
  function requireProject(projectId) {
    const project = store.get(projectId);
    if (!project) throw new ProjectStoreError('projectNotFound', 404);
    return project;
  }

  /**
   * Find the project associated with a chat's workspace (strictly isolated by
   * `workspaceId` when present, otherwise by `workspaceFolder`).
   *
   * @param {{ workspaceId?: string, workspaceFolder?: string }} scope
   */
  function findProjectForScope(scope) {
    const projects = store.list();
    const ctx = modelContext();
    const workspaceId = String(scope?.workspaceId || '').trim();
    if (workspaceId) {
      const resolvedId = ctx.v2 ? (resolveAlias(workspaceId) || workspaceId) : workspaceId;
      const byWs = projects.find((project) => {
        const ref = String(project?.workspaceId || '').trim();
        if (ref && (ref === workspaceId || ref === resolvedId)) return true;
        if (ctx.v2) {
          const entry = projectWorkspaceEntry(project, ctx);
          return Boolean(entry && (entry.id === workspaceId || entry.id === resolvedId));
        }
        return false;
      });
      if (byWs) return byWs;
      // An explicit workspace identity must never resolve another project's folder.
      return null;
    }
    const folder = String(scope?.workspaceFolder || '').trim();
    if (!folder) return null;
    const matches = listProjectsForFolder(projects, folder, ctx);
    return matches.length === 1 ? matches[0] : null;
  }

  return {
    repoFoldersForProject,

    /** API declarations protect shared runs even when their project has no open preview. */
    getWebApiAppIds(dir) {
      const workspace = path.resolve(dir);
      return [...new Set(store.list().flatMap(project => getProjectModuleManifest(project).modules)
        .filter(module => path.resolve(module.repoFolder) === workspace)
        .map(module => module.web?.apiAppId).filter(Boolean))];
    },

    /** @param {string} projectId */
    getModules(projectId) {
      const project = requireProject(projectId);
      const repoFolders = repoFoldersForProject(project);
      return {
        ok: true,
        projectId: project.id,
        workspaceId: String(project.workspaceId || ''),
        repoFolders,
        manifest: getProjectModuleManifest(project),
      };
    },

    /**
     * Save a full versioned module manifest for a project after verifying repo
     * bounds and symlink safety.
     *
     * @param {string} projectId
     * @param {unknown} manifestInput
     */
    saveManifest(projectId, manifestInput) {
      const project = requireProject(projectId);
      const repoFolders = repoFoldersForProject(project);
      const manifest = normalizeModuleManifest(manifestInput, { makeError });
      if (!manifest) throw makeError('projectInvalid', 400, 'moduleManifest');
      assertManifestRepoBounds(manifest, repoFolders, { checkFilesystem: true, makeError });
      const updated = store.update(projectId, { moduleManifest: manifest });
      return {
        ok: true,
        projectId: updated.id,
        workspaceId: String(updated.workspaceId || ''),
        repoFolders,
        manifest: getProjectModuleManifest(updated),
      };
    },

    /**
     * Run bounded, zero-execution module discovery across the project's repo
     * folders.
     *
     * @param {string} projectId
     * @param {{ limits?: Partial<typeof import('./module-discovery.js').DEFAULT_DISCOVERY_LIMITS> }} [options]
     */
    discover(projectId, options = {}) {
      const project = requireProject(projectId);
      const repoFolders = repoFoldersForProject(project);
      const manifest = getProjectModuleManifest(project);
      const scan = discoverProjectModules({ repoFolders, manifest, limits: options.limits });
      return {
        ok: true,
        projectId: project.id,
        workspaceId: String(project.workspaceId || ''),
        repoFolders,
        manifest,
        candidates: scan.candidates,
        stats: scan.stats,
        truncated: scan.truncated,
      };
    },

    /**
     * Accept a discovered candidate (optionally edited by the user) into the
     * project's module manifest.
     *
     * @param {string} projectId
     * @param {unknown} moduleInput
     * @param {{ setAsDefault?: boolean }} [options]
     */
    acceptCandidate(projectId, moduleInput, options = {}) {
      const project = requireProject(projectId);
      const repoFolders = repoFoldersForProject(project);
      const current = getProjectModuleManifest(project);
      const entry = normalizeModuleEntry(moduleInput, 'module', makeError);
      if (current.modules.some((mod) => mod.id === entry.id)) {
        throw makeError('moduleIdTaken', 409, 'module.id');
      }
      const acceptedKeys = new Set(
        entry.capabilities.map((cap) => buildCandidateKey(entry.repoFolder, entry.relativePath, cap)),
      );
      const nextDismissed = current.dismissedCandidates.filter((item) => !acceptedKeys.has(item.key));
      const nextManifest = normalizeModuleManifest({
        version: MODULE_MANIFEST_VERSION,
        defaultModuleId: options.setAsDefault ? entry.id : (current.defaultModuleId || ''),
        modules: [...current.modules, entry],
        ...(current.scenarios ? { scenarios: current.scenarios } : {}),
        dismissedCandidates: nextDismissed,
      }, { makeError });
      assertManifestRepoBounds(nextManifest, repoFolders, { checkFilesystem: true, makeError });
      const updated = store.update(projectId, { moduleManifest: nextManifest });
      return {
        ok: true,
        projectId: updated.id,
        workspaceId: String(updated.workspaceId || ''),
        module: entry,
        manifest: getProjectModuleManifest(updated),
      };
    },

    /**
     * Permanently dismiss a discovered candidate so it does not return on
     * subsequent scans/refreshes.
     *
     * @param {string} projectId
     * @param {{ key?: string, repoFolder?: string, relativePath?: string, capability?: string }} candidateInput
     */
    dismissCandidate(projectId, candidateInput) {
      const project = requireProject(projectId);
      const repoFolders = repoFoldersForProject(project);
      const current = getProjectModuleManifest(project);
      const rawRepo = String(candidateInput?.repoFolder || '').trim();
      if (!rawRepo || !path.isAbsolute(rawRepo)) throw makeError('projectInvalid', 400, 'repoFolder');
      const repoFolder = path.resolve(rawRepo);
      if (repoFolders.length > 0 && !repoFolders.some((f) => samePath(f, repoFolder))) {
        throw makeError('modulePathOutsideRepo', 400, 'repoFolder');
      }
      const relativePath = normalizeRelativeModulePath(candidateInput?.relativePath, 'relativePath', makeError);
      const capability = String(candidateInput?.capability || '').trim().toLowerCase();
      const key = String(candidateInput?.key || '').trim() || buildCandidateKey(repoFolder, relativePath, capability);
      const entry = {
        key,
        repoFolder,
        relativePath,
        capability,
        dismissedAt: new Date().toISOString(),
      };
      const nextManifest = normalizeModuleManifest({
        version: MODULE_MANIFEST_VERSION,
        defaultModuleId: current.defaultModuleId || '',
        modules: current.modules,
        ...(current.scenarios ? { scenarios: current.scenarios } : {}),
        dismissedCandidates: [...current.dismissedCandidates, entry],
      }, { makeError });
      const updated = store.update(projectId, { moduleManifest: nextManifest });
      return {
        ok: true,
        projectId: updated.id,
        workspaceId: String(updated.workspaceId || ''),
        dismissed: entry,
        manifest: getProjectModuleManifest(updated),
      };
    },

    /**
     * Restore a previously dismissed candidate so discovery can suggest it again.
     *
     * @param {string} projectId
     * @param {string} key
     */
    restoreCandidate(projectId, key) {
      const project = requireProject(projectId);
      const wanted = String(key || '').trim();
      if (!wanted) throw makeError('projectInvalid', 400, 'key');
      const current = getProjectModuleManifest(project);
      const nextManifest = normalizeModuleManifest({
        version: MODULE_MANIFEST_VERSION,
        defaultModuleId: current.defaultModuleId || '',
        modules: current.modules,
        ...(current.scenarios ? { scenarios: current.scenarios } : {}),
        dismissedCandidates: current.dismissedCandidates.filter((item) => item.key !== wanted),
      }, { makeError });
      const updated = store.update(projectId, { moduleManifest: nextManifest });
      return {
        ok: true,
        projectId: updated.id,
        workspaceId: String(updated.workspaceId || ''),
        manifest: getProjectModuleManifest(updated),
      };
    },

    /**
     * Resolve the effective module context for a chat (explicit chat moduleId
     * overrides project default; worktree executionFolder is respected).
     *
     * @param {{
     *   chat?: any,
     *   projectId?: string,
     *   workspaceId?: string,
     *   workspaceFolder?: string,
     *   executionFolder?: string,
     *   explicitModuleId?: string,
     * }} input
     */
    resolveForChat(input = {}) {
      const chat = input.chat || null;
      const project = input.projectId
        ? store.get(input.projectId)
        : findProjectForScope({
          workspaceId: input.workspaceId || chat?.workspaceId,
          workspaceFolder: input.workspaceFolder || chat?.workspaceFolder,
        });
      const folderMatches = !project && !input.projectId
        ? listProjectsForFolder(store.list(), input.workspaceFolder || chat?.workspaceFolder || '', modelContext())
        : [];
      const resolved = resolveChatModuleContext({
        project,
        chat,
        workspaceId: input.workspaceId || project?.workspaceId || chat?.workspaceId,
        executionFolder: input.executionFolder || chat?.executionFolder,
        explicitModuleId: input.explicitModuleId,
      });
      return {
        ...resolved,
        ...(!project && (folderMatches.length > 1 || ((input.workspaceId || chat?.workspaceId) && folderMatches.length))
          ? { ok: false, source: folderMatches.length > 1 ? 'ambiguous' : 'missing', error: 'module-target-unavailable' } : {}),
        projectId: project?.id || '',
        projectName: project?.name || '',
      };
    },
  };
}

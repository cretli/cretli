/**
 * Target repository of a TODO integration proof in a multi-folder workspace.
 *
 * A todo is stored under one folder (its storage / home folder), but the code
 * it describes may live in another Git repository of the same workspace (a
 * `.code-workspace` file with several folders). `todo_integration confirm`
 * may name that repository with `repo_folder`; the selector must resolve to a
 * folder that belongs to the caller's workspace, never to an arbitrary path.
 *
 * The stored identity avoids absolute home paths: the workspace folder label,
 * a path relative to the workspace file (or the storage folder), the
 * repository top-level name and a short hash of the Git common dir (a linked
 * worktree shares the hash of its repository).
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadWorkspace } from './workspace.js';
import { findWorkspace, toPosixPath } from './persist/workspace-registry.js';
import { workspaceRouteFolderPaths } from './workspace-route-context.js';
import { resolveWorkspaceForFolder } from './workspace-registry-service.js';
import { resolveRepositoryIdentity } from './worktree/git-worktree.ts';

export { TODO_INTEGRATION_MAX_REPO_PROOFS } from './todo-integration-state.js';

function readText(/** @type {unknown} */ value) {
  return String(value ?? '').trim();
}

/** @param {string} value */
function realpathOrResolved(value) {
  const resolved = path.resolve(value);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * @typedef {{ path: string, name: string }} WorkspaceRepoFolder
 */

/**
 * Folders of the caller's workspace a proof may target: the storage folder,
 * the folders of the `.code-workspace` file and the sidebar folders of the
 * registered workspace (named by id/file, else the single registered workspace
 * holding the storage folder). Deduplicated by real path; order is stable.
 *
 * @param {{
 *   workspaceFolder: string,
 *   workspaceFile?: string,
 *   workspaceId?: string,
 *   settings?: Record<string, any> | null,
 *   loadWorkspaceFn?: (file: string) => { folders?: Array<{ name?: string, resolvedPath?: string }> } | null,
 * }} input
 * @returns {{ folders: WorkspaceRepoFolder[], baseDir: string }}
 */
export function listWorkspaceRepoFolders(input) {
  const loadFn = typeof input.loadWorkspaceFn === 'function' ? input.loadWorkspaceFn : safeLoadWorkspace;
  /** @type {WorkspaceRepoFolder[]} */
  const folders = [];
  /** @type {Map<string, { folder: WorkspaceRepoFolder, named: boolean }>} */
  const seen = new Map();
  const push = (/** @type {unknown} */ raw, /** @type {unknown} */ name) => {
    const value = readText(raw);
    if (!value) return;
    const real = realpathOrResolved(value);
    const label = readText(name);
    const known = seen.get(real);
    if (known) {
      // A .code-workspace name beats the basename fallback of the storage folder.
      if (label && !known.named) Object.assign(known, { named: true }, { folder: Object.assign(known.folder, { name: label }) });
      return;
    }
    const folder = { path: toPosixPath(path.resolve(value)) || path.resolve(value), name: label || path.basename(real) };
    seen.set(real, { folder, named: Boolean(label) });
    folders.push(folder);
  };
  const storage = readText(input.workspaceFolder);
  push(storage, '');
  const settings = input.settings && typeof input.settings === 'object' ? input.settings : null;
  let workspaceFile = readText(input.workspaceFile);
  const named = readText(input.workspaceId) || workspaceFile;
  // Without a named workspace (operator client), use the single registered
  // workspace the storage folder belongs to; an ambiguous folder is not guessed.
  const entry = settings
    ? (named
      ? findWorkspace(settings.workspaces, named) || (workspaceFile ? findWorkspace(settings.workspaces, workspaceFile) : null)
      : resolveWorkspaceForFolder(settings, storage))
    : null;
  if (!workspaceFile && entry?.kind === 'file') {
    workspaceFile = readText(entry.importedFrom || entry.workspaceFile || entry.id);
  }
  if (workspaceFile) {
    const loaded = loadFn(workspaceFile);
    for (const folder of Array.isArray(loaded?.folders) ? loaded.folders : []) push(folder?.resolvedPath, folder?.name);
  }
  if (settings && entry) {
    for (const folderPath of workspaceRouteFolderPaths(settings, entry.id)) push(folderPath, '');
  }
  const baseDir = workspaceFile ? path.dirname(path.resolve(workspaceFile)) : storage;
  return { folders, baseDir };
}

/** @param {string} file */
function safeLoadWorkspace(file) {
  try {
    return loadWorkspace(file);
  } catch {
    return null;
  }
}

/**
 * Resolve a `repo_folder` selector (absolute path, folder name or basename)
 * against the workspace folders. Only an exact member is accepted: a parent,
 * a subdirectory or a symlink that leads outside the workspace is refused.
 *
 * @param {unknown} selector
 * @param {WorkspaceRepoFolder[]} folders
 * @returns {{ ok: true, folder: WorkspaceRepoFolder } | { ok: false, reason: string, detail: string }}
 */
export function resolveWorkspaceRepoFolder(selector, folders) {
  const value = readText(selector);
  const label = value.length > 120 ? `${value.slice(0, 117)}...` : value;
  if (!value) return { ok: false, reason: 'repo_folder_invalid', detail: 'repo_folder is empty' };
  if (path.isAbsolute(value)) {
    const real = realpathOrResolved(value);
    const match = folders.find((folder) => realpathOrResolved(folder.path) === real);
    if (match) return { ok: true, folder: match };
    return { ok: false, reason: 'repo_folder_not_in_workspace', detail: `repo "${path.basename(value)}" is not a folder of this workspace` };
  }
  if (value.includes('/') || value.includes('\\') || value === '.' || value === '..') {
    return { ok: false, reason: 'repo_folder_invalid', detail: `repo "${label}": pass an absolute path or a workspace folder name` };
  }
  const byName = folders.filter((folder) => folder.name === value);
  const matches = byName.length ? byName : folders.filter((folder) => path.basename(folder.path) === value);
  if (matches.length === 1) return { ok: true, folder: matches[0] };
  if (matches.length > 1) {
    return { ok: false, reason: 'repo_folder_ambiguous', detail: `repo "${label}" matches ${matches.length} workspace folders; pass the absolute path` };
  }
  return { ok: false, reason: 'repo_folder_not_in_workspace', detail: `repo "${label}" is not a folder of this workspace (folders: ${folders.map((folder) => folder.name).join(', ')})` };
}

/**
 * Stored identity of the repository behind a workspace folder.
 *
 * @param {WorkspaceRepoFolder} folder
 * @param {string} baseDir workspace file dir, else the storage folder
 * @returns {{ ok: true, repository: { folder: string, path: string, name: string, id: string }, root: string, commonDir: string } | { ok: false, reason: string, detail: string }}
 */
export function describeWorkspaceRepository(folder, baseDir) {
  const identity = resolveRepositoryIdentity(folder.path);
  if (!identity) return { ok: false, reason: 'repo_not_git', detail: `repo "${folder.name}" is not a Git repository` };
  const relative = toPosixPath(path.relative(realpathOrResolved(baseDir || folder.path), realpathOrResolved(folder.path))) || '.';
  return {
    ok: true,
    root: identity.root,
    commonDir: identity.commonDir,
    repository: {
      folder: folder.name,
      // A path on another drive cannot be relative; keep only the label then.
      path: path.isAbsolute(relative) ? folder.name : relative,
      name: path.basename(identity.root),
      id: createHash('sha256').update(realpathOrResolved(identity.commonDir)).digest('hex').slice(0, 16),
    },
  };
}

/**
 * Short repository label for messages: the workspace folder name.
 * @param {{ folder?: unknown, name?: unknown } | null | undefined} repository
 */
export function repositoryLabel(repository) {
  return readText(repository?.folder) || readText(repository?.name);
}

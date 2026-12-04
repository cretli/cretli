import fs from 'node:fs';
import path from 'node:path';
import { resolveRepositoryIdentity } from './worktree/git-worktree.ts';
import { sanitizeWorkspaces } from './persist/workspace-registry.js';
import { sanitizeWorkspaceSidebarConfig } from './persist/settings-sidebar.js';
import { resolveWorkspaceCwd } from './workspace-folders.js';

const REPOSITORY_PATH_PATTERN = /(?:repo(?:sitory)?(?:\s+(?:path|at))?\s*[:=]\s*|file:\/\/)([A-Za-z]:\\[^\s`"']+|\/[^\s`"']+)/gi;

/**
 * Explicit repository paths in the todo's own and ancestors' material that resolve to a Git
 * repository other than the workspace's. Missing paths, files and non-Git folders are ordinary
 * references and are ignored.
 * @param {{ workspaceFolder: string, todo: Record<string, any>, items?: Record<string, any>[] }} input
 * @returns {Array<{ path: string, identity: { root: string, commonDir: string } }>}
 */
export function findForeignRepositoryReferences(input) {
  const workspace = resolveRepositoryIdentity(input.workspaceFolder);
  const rows = Array.isArray(input.items) ? input.items : [];
  const byId = new Map(rows.map((row) => [String(row.id || ''), row]));
  const relevant = new Map([[String(input.todo?.id || ''), input.todo]]);
  let parentId = String(input.todo?.parentId || '');
  while (parentId && !relevant.has(parentId)) {
    const parent = byId.get(parentId);
    if (!parent) break;
    relevant.set(parentId, parent);
    parentId = String(parent.parentId || '');
  }
  const material = [...relevant.values()]
    .filter(Boolean)
    .map((todo) => `${String(todo.body || '')}\n${String(todo.planStoredMarkdown || todo.plan?.markdown || '')}`)
    .join('\n');
  /** @type {Array<{ path: string, identity: { root: string, commonDir: string } }>} */
  const found = [];
  for (const match of material.matchAll(REPOSITORY_PATH_PATTERN)) {
    const candidate = String(match[1] || '').replace(/[),.;]+$/, '');
    if (!path.isAbsolute(candidate)) continue;
    try {
      if (!fs.statSync(candidate).isDirectory()) continue;
    } catch {
      continue;
    }
    const referenced = resolveRepositoryIdentity(candidate);
    if (referenced && (!workspace || referenced.commonDir !== workspace.commonDir)) {
      found.push({ path: candidate, identity: referenced });
    }
  }
  return found;
}

/**
 * Find explicit repository paths in todo material that resolve to another Git repository.
 * @param {{ workspaceFolder: string, todo: Record<string, any>, items?: Record<string, any>[] }} input
 * @returns {{ ok: boolean, reason?: string, path?: string }}
 */
export function validateTodoRepositoryBinding(input) {
  const [first] = findForeignRepositoryReferences(input);
  return first ? { ok: false, reason: 'repository_mismatch', path: first.path } : { ok: true };
}

/**
 * Auto-selection rule for "run this todo elsewhere": when the todo's material points at another
 * repository, the target is the registered workspace holding that repository (an enabled folder of
 * the workspace in the same Git repository). An ambiguous or unregistered repository suggests nothing.
 *
 * @param {{ workspaceFolder: string, todo: Record<string, any>, items?: Record<string, any>[], settings: Record<string, any> }} input
 * @returns {{ workspaceId: string, workspaceFolder: string, repositoryPath: string } | null}
 */
export function suggestTodoWorkspace(input) {
  const sidebar = sanitizeWorkspaceSidebarConfig(input.settings?.workspaceSidebarConfig);
  const registry = sanitizeWorkspaces(input.settings?.workspaces);
  for (const ref of findForeignRepositoryReferences(input)) {
    const matches = registry.filter((entry) => Object.entries(sidebar[entry.id]?.folders || {}).some(
      ([folder, meta]) => meta?.enabled !== false
        && resolveRepositoryIdentity(folder)?.commonDir === ref.identity.commonDir,
    ));
    if (matches.length !== 1) continue;
    const entry = matches[0];
    return {
      workspaceId: entry.id,
      workspaceFolder: resolveWorkspaceCwd({
        workspaceId: entry.id,
        registry: input.settings.workspaces,
        sidebarConfig: input.settings.workspaceSidebarConfig,
        fallbackCwd: ref.path,
      }),
      repositoryPath: ref.path,
    };
  }
  return null;
}

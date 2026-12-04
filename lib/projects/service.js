/**
 * Read views over the project registry.
 *
 * The REST API (authenticated user session) gets the full record. Agents get a
 * reduced view through MCP: only projects linked to the calling chat's
 * workspace, without `access[]`, `notes` or key locations (`keyRefs`), and
 * never the registry `instanceId`. This limits noise and casual exposure; it is
 * not a security boundary, since an agent runs as the same OS user.
 */

import { samePath } from '../same-path.js';
import { resolveDataPath } from '../runtime-paths.js';
import { createProjectStore } from './store.js';

/** @type {Map<string, ReturnType<typeof createProjectStore>>} */
const stores = new Map();

/**
 * One store per data directory; the store itself is stateless over the file.
 * @param {string} [dataDir]
 */
export function getProjectStore(dataDir) {
  const dir = String(dataDir || '').trim() || resolveDataPath();
  let store = stores.get(dir);
  if (!store) {
    store = createProjectStore({ dataDir: dir });
    stores.set(dir, store);
  }
  return store;
}

/**
 * @param {any} project
 * @param {string} workspaceFolder
 * @returns {boolean}
 */
export function projectHasWorkspace(project, workspaceFolder) {
  const folder = String(workspaceFolder || '').trim();
  if (!folder) return false;
  return (Array.isArray(project?.workspaceFolders) ? project.workspaceFolders : [])
    .some((entry) => samePath(String(entry || ''), folder));
}

/** @param {any} host */
function agentHost(host) {
  return {
    id: host.id,
    alias: host.alias,
    hostname: host.hostname,
    port: host.port,
    user: host.user || '',
    ...(host.jumpHostId ? { jumpHostId: host.jumpHostId } : {}),
    hostKeyFingerprints: Array.isArray(host.hostKeyFingerprints) ? [...host.hostKeyFingerprints] : [],
  };
}

/** @param {any} env */
function agentEnvironment(env) {
  return {
    id: env.id,
    kind: env.kind,
    label: env.label,
    ...(env.app ? { app: { workspaceFolder: env.app.workspaceFolder, appId: env.app.appId } } : {}),
    hosts: (env.hosts || []).map(agentHost),
  };
}

/**
 * Allowlisted agent view of one project (built field by field, so new
 * registry fields stay hidden until added here on purpose).
 * @param {any} project
 */
export function toAgentProjectDetail(project) {
  return {
    id: project.id,
    name: project.name,
    slug: project.slug,
    workspaceFolders: [...(project.workspaceFolders || [])],
    environments: (project.environments || []).map((env) => ({ ...agentEnvironment(env), agentRead: env.agentRead || 'off' })),
  };
}

/** @param {any} project */
export function toAgentProjectSummary(project) {
  return {
    id: project.id,
    name: project.name,
    slug: project.slug,
    environments: (project.environments || []).map((env) => ({
      id: env.id, kind: env.kind, label: env.label, hosts: (env.hosts || []).length,
    })),
  };
}

/**
 * @param {ReturnType<typeof createProjectStore>} store
 * @param {string} workspaceFolder
 */
export function listProjectsForWorkspace(store, workspaceFolder) {
  return store.list().filter((project) => projectHasWorkspace(project, workspaceFolder));
}

/**
 * Find a project by id or slug, only among those visible to the workspace.
 * @param {ReturnType<typeof createProjectStore>} store
 * @param {string} workspaceFolder
 * @param {string} ref
 */
export function findProjectForWorkspace(store, workspaceFolder, ref) {
  const key = String(ref || '').trim();
  if (!key) return null;
  return listProjectsForWorkspace(store, workspaceFolder).find((p) => p.id === key || p.slug === key) || null;
}

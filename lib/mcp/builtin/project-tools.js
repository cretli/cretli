/**
 * Read-only builtin MCP tools over the global project registry.
 *
 * Only projects visible from the calling chat's workspace folder are listed
 * (shared rule: lib/projects/workspace-model.js). Results never carry `access[]`, `notes`, key locations
 * (`keyRefs`) or the registry `instanceId` (see lib/projects/service.js).
 */

import { getBuiltinMcpRuntimeDeps } from './runtime-deps.js';
import { resolveCretliToolContext } from './tool-context.js';
import { mcpToolResult } from './result.js';
import { CretliMcpToolError, MCP_BUILTIN_ERROR_CODES } from './errors.js';
import {
  findProjectForWorkspace,
  getProjectStore,
  listProjectsForWorkspace,
  toAgentProjectDetail,
  toAgentProjectSummary,
} from '../../projects/service.js';

function store() {
  return getProjectStore(String(getBuiltinMcpRuntimeDeps().dataDir || '').trim());
}

/** @param {unknown} err */
function storageFailure(err) {
  if (/** @type {any} */ (err)?.code === 'projectStorageUnavailable') {
    return new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.HARNESS_UNAVAILABLE, 'The project registry is unavailable.');
  }
  return err;
}

export const PROJECT_MCP_TOOLS = Object.freeze([
  {
    name: 'project_list',
    readOnly: true,
    description: 'List projects visible from the calling chat\'s folder. Each entry includes id, name, slug and environments with host counts. Projects without environments have an empty environments list. An unrelated folder returns an empty project list. Use wsreg_list / project_ws_list for all project registry rows. Access history, notes and key locations are never returned.',
    inputSchema: { type: 'object', properties: {} },
    async handler(_args, { session }) {
      const { workspaceFolder } = resolveCretliToolContext(session);
      let projects;
      try {
        projects = listProjectsForWorkspace(store(), workspaceFolder).map(toAgentProjectSummary);
      } catch (err) { throw storageFailure(err); }
      const text = projects.length
        ? projects.map((p) => `${p.name} (${p.slug}) id=${p.id}: ${p.environments.map((e) => `${e.label} [${e.kind}]`).join(', ') || 'no environments'}`).join('\n')
        : 'No projects are visible from this chat\'s folder.';
      return mcpToolResult(text, { projects });
    },
  },
  {
    name: 'project_show',
    readOnly: true,
    description: 'Show one project visible from the calling chat\'s folder. Pass its id or slug from project_list to get all its environments, hosts (alias, hostname, port, user, bastion, host key fingerprints) and app links. Access history, notes and key locations are never returned.',
    inputSchema: {
      type: 'object',
      properties: { project: { type: 'string', description: 'Project id or slug from project_list.' } },
      required: ['project'],
    },
    async handler(args, { session }) {
      const { workspaceFolder } = resolveCretliToolContext(session);
      const ref = String(args?.project || '').trim();
      if (!ref) throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'project is required');
      let project;
      try {
        project = findProjectForWorkspace(store(), workspaceFolder, ref);
      } catch (err) { throw storageFailure(err); }
      if (!project) {
        throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.NOT_FOUND, 'No project with this id or slug is visible from this chat\'s folder.');
      }
      const detail = toAgentProjectDetail(project);
      return mcpToolResult(JSON.stringify(detail, null, 2), { project: detail });
    },
  },
]);

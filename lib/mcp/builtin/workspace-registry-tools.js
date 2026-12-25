/**
 * Builtin Cretli MCP workspace registry tools.
 *
 * Let an agent register or remove a project in the Cretli workspace registry
 * (the SQL workspaces store) without calling the authenticated REST API.
 *
 * Tools:
 *   - `wsreg_list`   registry rows with route keys and the active flag (read)
 *   - `wsreg_add`    idempotent add of a folder or `.code-workspace` file
 *   - `wsreg_update` set the icon, accent colour and folders of a registry row
 *   - `wsreg_remove` confirm-gated removal of a registry row (never deletes files)
 *
 * No write switches the active workspace of the UI, except `wsreg_remove`
 * with `force_active: true`, which falls back to the next registry row.
 */

import fs from 'node:fs';
import path from 'node:path';
import { loadSettings, saveSettings } from '../../persist/settings.js';
import { toPosixPath } from '../../persist/workspace-registry.js';
import { applyWorkspaceAddPath, applyWorkspaceRemoveId } from '../../workspace-list.js';
import {
  buildWorkspacesListWithRouteKeys,
  findRegisteredWorkspaceForPath,
  invalidateWorkspacesCache,
} from '../../workspace-registry-service.js';
import { inspectWorkspacePath } from '../../workspace.js';
import { findWorkspaceByRef } from '../../workspace-ref.js';
import { mcpToolResult } from './result.js';
import { isWorkspaceWriteRefusal } from '../../projects/workspace-write-guard.js';
import { isWorkspaceModelV2 } from '../../projects/workspace-model.js';
import { createProjectStore } from '../../projects/store.js';
import { resolveWorkspaceRef } from '../../persist/workspaces-store.js';
import { resolveDataPath } from '../../runtime-paths.js';
import { WORKSPACE_COLOR_KEYS, sanitizeWorkspaceIcon, sanitizeWorkspaceSidebarConfig } from '../../persist/settings-sidebar.js';
import { isWorkspaceImageIcon, saveWorkspaceIcon } from '../../workspace-icons.js';
import { decodeAttachmentBase64 } from '../../todo-attachments.js';
import { readAttachmentSourcePath } from '../../todo-attachments-service.js';
import { CretliMcpToolError, MCP_BUILTIN_ERROR_CODES } from './errors.js';

/**
 * @param {Record<string, any>} settings
 * @returns {string}
 */
function activeWorkspaceId(settings) {
  return toPosixPath(String(settings?.workspaceFile || ''));
}

/**
 * @param {Record<string, any>} row - client list row from buildWorkspacesListWithRouteKeys
 * @param {string} activeId
 * @param {Record<string, any>} settings
 * @returns {{ id: string, kind: string, label: string, route_key: string, enabled: boolean, active: boolean, workspace_file: string, imported_from: string, folders: string[] }}
 */
function summarizeWorkspaceRow(row, activeId, settings) {
  const folders = (Array.isArray(row.folders) ? row.folders : [])
    .filter((folder) => folder?.enabled !== false)
    .map((folder) => toPosixPath(folder?.resolvedPath || folder?.path || ''))
    .filter(Boolean);
  return {
    id: row.id,
    kind: row.kind,
    label: row.name || '',
    route_key: row.workspaceKey || '',
    enabled: settings.workspaceSidebarConfig?.[row.id]?.enabled !== false,
    active: row.id === activeId,
    workspace_file: row.kind === 'file' ? row.workspaceFile || '' : '',
    imported_from: row.importedFrom || '',
    folders,
  };
}

/**
 * @param {ReturnType<typeof summarizeWorkspaceRow>} row
 * @returns {string}
 */
function formatWorkspaceLine(row) {
  const active = row.active ? ' [active]' : '';
  const where = row.kind === 'file' ? row.workspace_file : row.folders.join(', ') || '(no folders)';
  return `${row.label} (${row.kind})${active}${row.enabled ? '' : ' [disabled]'}: ${where}  (id=${row.id})`;
}

/**
 * Registry list on a copy of the settings: a read never persists, so route
 * keys minted for a row nobody has listed yet stay in memory only.
 *
 * @param {Record<string, any>} settings
 * @returns {Array<ReturnType<typeof summarizeWorkspaceRow>>}
 */
function listRegistryRows(settings) {
  const scratch = structuredClone(settings);
  const activeId = activeWorkspaceId(settings);
  return buildWorkspacesListWithRouteKeys(scratch).list.map((row) => summarizeWorkspaceRow(row, activeId, settings));
}

/**
 * @param {string} error - helper error code
 * @param {string} rawPath
 * @returns {CretliMcpToolError}
 */
function toAddPathError(error, rawPath) {
  if (error === 'not_found') {
    return new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.NOT_FOUND, `Path does not exist: ${rawPath}`);
  }
  if (error === 'missing') {
    return new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'path is required');
  }
  return new CretliMcpToolError(
    MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR,
    `path must be a directory or a .code-workspace file: ${rawPath}`,
  );
}

/**
 * The helper would expand `~` and resolve relative paths against the server
 * cwd; an agent has to say exactly which directory it means.
 *
 * @param {unknown} raw
 * @returns {string}
 */
function requireAbsolutePath(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) {
    throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'path is required');
  }
  if (value.startsWith('~') || !path.isAbsolute(value)) {
    throw new CretliMcpToolError(
      MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR,
      `path must be absolute (no ~ or relative paths): ${value}`,
    );
  }
  return value;
}

/**
 * @param {Record<string, any>} settings
 * @param {string} id
 * @returns {ReturnType<typeof summarizeWorkspaceRow> | null}
 */
function persistAndSummarize(settings, id) {
  // Mint the route keys of the new row as part of the write, so a later
  // read-only `wsreg_list` reports stable ids.
  const built = buildWorkspacesListWithRouteKeys(settings);
  saveRegistry(settings);
  invalidateWorkspacesCache();
  const activeId = activeWorkspaceId(settings);
  const row = built.list.find((item) => /** @type {any} */ (item).id === id);
  return row ? summarizeWorkspaceRow(row, activeId, settings) : null;
}

/**
 * Save through the registry write point. An agent never passes the human role actor,
 * so a refusal of the write guard (I2/I3 conflict, a project with environments, a role
 * promotion) surfaces as a tool error instead of an internal failure.
 *
 * @param {Record<string, any>} settings
 */
function saveRegistry(settings) {
  try {
    saveSettings(settings);
  } catch (err) {
    if (!isWorkspaceWriteRefusal(err)) throw err;
    const refusal = /** @type {any} */ (err);
    throw new CretliMcpToolError(
      refusal.status === 403 ? MCP_BUILTIN_ERROR_CODES.OUT_OF_SCOPE : MCP_BUILTIN_ERROR_CODES.CONFLICT,
      `Workspace registry write refused (${refusal.code}); a human can change it in the Projects panel`,
      { reason: refusal.code, status: refusal.status, ...(refusal.details || {}) },
    );
  }
}

/**
 * Environments of the project paired with a registry row (v2) or 0.
 *
 * @param {string} rowId
 * @returns {{ projectId: string, environments: number }}
 */
function pairedProjectEnvironments(rowId) {
  if (!isWorkspaceModelV2()) return { projectId: '', environments: 0 };
  const project = createProjectStore().list().find((item) => {
    const ref = String(item?.workspaceId || '');
    return ref && (ref === rowId || resolveWorkspaceRef(resolveDataPath(), ref)?.id === rowId);
  });
  return { projectId: String(project?.id || ''), environments: Array.isArray(project?.environments) ? project.environments.length : 0 };
}

/**
 * Image icons are read only from the caller's workspace, a registered workspace
 * folder or the uploads folder, so the tool cannot be used to read other files.
 *
 * @param {Record<string, any>} settings
 * @param {string} callerFolder
 * @returns {string[]}
 */
function iconSourceRoots(settings, callerFolder) {
  const registered = listRegistryRows(settings).flatMap((row) => row.folders);
  return [callerFolder, ...registered, resolveDataPath('uploads')].filter(Boolean);
}

/**
 * Resolves the icon an update asks for: `undefined` leaves it alone, `''` clears it.
 *
 * @param {Record<string, any>} args
 * @param {Record<string, any>} settings
 * @param {string} callerFolder
 * @returns {Promise<string | undefined>}
 */
async function resolveRequestedIcon(args, settings, callerFolder) {
  const given = ['icon', 'icon_path', 'icon_base64'].filter((key) => typeof args?.[key] === 'string');
  if (given.length === 0) return undefined;
  if (given.length > 1) {
    throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, `Pass only one of: ${given.join(', ')}`);
  }
  if (given[0] === 'icon') {
    const raw = args.icon.trim();
    const icon = sanitizeWorkspaceIcon(raw);
    // An image token must name a file this server already stores (see icon_path).
    if (raw && (!icon || (isWorkspaceImageIcon(icon) && !fs.existsSync(resolveDataPath('workspace-icons', icon.slice(4)))))) {
      throw new CretliMcpToolError(
        MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR,
        'icon must be an emoji or short symbol (max 16 characters) or an existing img: token; use icon_path for an image file',
      );
    }
    return icon;
  }
  try {
    const buffer = given[0] === 'icon_path'
      ? readAttachmentSourcePath(args.icon_path, { allowedRoots: iconSourceRoots(settings, callerFolder) }).buffer
      : decodeAttachmentBase64(args.icon_base64);
    return (await saveWorkspaceIcon(resolveDataPath(), buffer)).icon;
  } catch (err) {
    const failure = /** @type {any} */ (err);
    if (!failure?.status) throw err;
    throw new CretliMcpToolError(
      failure.status === 404 ? MCP_BUILTIN_ERROR_CODES.NOT_FOUND : MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR,
      failure.message,
    );
  }
}

/**
 * @param {unknown} raw
 * @param {string} field
 * @returns {string[] | undefined} absolute POSIX paths, `undefined` when the field is absent
 */
function readFolderList(raw, field) {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, `${field} must be an array of absolute paths`);
  }
  return [...new Set(raw.map((item) => toPosixPath(requireAbsolutePath(item)).replace(/\/$/, '')))];
}

/**
 * Applies folder additions and removals to the sidebar overlay of one row.
 * Added folders always enter as `context` (no role): promoting a folder to
 * `repo` stays a human action in the Projects panel, and the registry write
 * guard refuses a removal that breaks the project model.
 *
 * @param {Record<string, any>} entryConfig - sidebar overlay of the row (mutated)
 * @param {string[] | undefined} toAdd
 * @param {string[] | undefined} toRemove
 * @returns {{ added: string[], removed: string[] }}
 */
function applyFolderChanges(entryConfig, toAdd, toRemove) {
  const folders = { ...(entryConfig.folders || {}) };
  const added = [];
  const removed = [];
  for (const folder of toRemove || []) {
    if (!Object.prototype.hasOwnProperty.call(folders, folder)) {
      throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.NOT_FOUND, `Folder is not part of this workspace: ${folder}`);
    }
    delete folders[folder];
    removed.push(folder);
  }
  for (const folder of toAdd || []) {
    let stat = null;
    try { stat = fs.statSync(folder); } catch { stat = null; }
    if (!stat) throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.NOT_FOUND, `Path does not exist: ${folder}`);
    if (!stat.isDirectory()) {
      throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, `Folder must be a directory: ${folder}`);
    }
    if (folders[folder] && folders[folder].enabled !== false) continue;
    // Re-enabling a disabled folder keeps its stored name and role.
    folders[folder] = { ...(folders[folder] || { name: path.basename(folder) || folder, source: 'cretli' }), enabled: true };
    added.push(folder);
  }
  if (!Object.values(folders).some((meta) => meta?.enabled !== false)) {
    throw new CretliMcpToolError(
      MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR,
      'A workspace must keep at least one enabled folder; use wsreg_remove to remove the whole row',
    );
  }
  if (entryConfig.folder && !folders[entryConfig.folder]) delete entryConfig.folder;
  entryConfig.folders = folders;
  return { added, removed };
}

const WSREG_BASE_TOOLS = [
  {
    name: 'wsreg_list',
    readOnly: true,
    description: 'List the Cretli projects (the workspace registry rows shown in the project picker; alias project_ws_list): id, kind (folders = Cretli folder project, file = .code-workspace), label, route key, enabled state, enabled folders and which row is active. Read-only.',
    inputSchema: { type: 'object', properties: {} },
    handler() {
      const settings = loadSettings();
      const rows = listRegistryRows(settings);
      const text = rows.length === 0 ? '(no registered workspaces)' : rows.map(formatWorkspaceLine).join('\n');
      return mcpToolResult(text, { items: rows, total: rows.length, active_id: activeWorkspaceId(settings) });
    },
  },
  {
    name: 'wsreg_add',
    readOnly: false,
    description: 'Register a project in the Cretli workspace registry (alias project_ws_add). path is an absolute directory or .code-workspace file. A directory becomes a Cretli folder project (kind folders; prefer_folder defaults to true, even when it contains a .code-workspace file). A .code-workspace file (or prefer_folder=false on a directory holding one) is IMPORTED once: its folders are copied into a new Cretli project and the file is never read again (imported_from keeps its path as metadata). Idempotent: a path that is already registered (or a file already imported) returns the existing row with created=false unless allow_duplicate=true imports it again as a separate project. Does not switch the active project and never writes files besides the registry.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute directory or .code-workspace file path.' },
        label: { type: 'string', description: 'Optional display label (defaults to the folder or file name).' },
        prefer_folder: { type: 'boolean', description: 'Register a directory as a folder project even if it contains a .code-workspace file (default true).' },
        allow_duplicate: { type: 'boolean', description: 'Import an already imported .code-workspace file again as a separate project (default false).' },
      },
      required: ['path'],
    },
    handler(args) {
      const rawPath = requireAbsolutePath(args?.path);
      const preferFolders = args?.prefer_folder !== false;
      const label = typeof args?.label === 'string' ? args.label.trim() : '';
      const inspected = inspectWorkspacePath(rawPath, { preferFolders });
      if (!inspected.ok) throw toAddPathError(inspected.error || 'invalid', rawPath);
      const settings = loadSettings();
      const existing = findRegisteredWorkspaceForPath(settings, /** @type {any} */ (inspected));
      if (existing && args?.allow_duplicate !== true) {
        const row = listRegistryRows(settings).find((item) => item.id === existing.id) || null;
        return mcpToolResult(
          `Already registered: ${row ? formatWorkspaceLine(row) : existing.id}`,
          { created: false, workspace: row },
        );
      }
      const result = applyWorkspaceAddPath(settings, rawPath, {
        preferFolders,
        label,
        activate: false,
        confirmDuplicate: args?.allow_duplicate === true,
      });
      if (!result.ok || !result.id) throw toAddPathError(result.error || 'invalid', rawPath);
      const row = persistAndSummarize(settings, result.id);
      return mcpToolResult(
        `Registered: ${row ? formatWorkspaceLine(row) : result.id}`,
        { created: true, workspace: row },
      );
    },
  },
  {
    name: 'wsreg_update',
    readOnly: false,
    description: 'Change one project (workspace registry row, id from wsreg_list): its visibility (enabled), sidebar label, icon, accent colour and folders. Use enabled=true to restore a hidden project without adding a duplicate. For an image icon pass icon_path (absolute png, jpeg or webp inside the calling project, a registered project folder or data/uploads, max 4 MB, downscaled to 256 px) or icon_base64; for an emoji or short symbol pass icon. An empty icon or color clears it. folders_add appends existing absolute directories as context folders (only a human can make a folder the repo folder); folders_remove drops folders from the row without deleting anything on disk. The row must keep one enabled folder, and the registry guard refuses a change that breaks the project model. Omitted fields stay unchanged.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Registry id from wsreg_list.' },
        icon: { type: 'string', description: 'Emoji / short symbol (max 16 characters); empty string clears the icon.' },
        icon_path: { type: 'string', description: 'Absolute path of a png, jpeg or webp image.' },
        icon_base64: { type: 'string', description: 'Base64 image data (a data: URL prefix is accepted).' },
        color: { type: 'string', description: `One of: ${WORKSPACE_COLOR_KEYS.join(', ')}; empty string clears it.` },
        enabled: { type: 'boolean', description: 'Show or hide the project in the picker.' },
        label: { type: 'string', description: 'Sidebar display label, empty to reset.' },
        folders_add: { type: 'array', items: { type: 'string' }, description: 'Absolute directories to add as context folders (a disabled folder is re-enabled).' },
        folders_remove: { type: 'array', items: { type: 'string' }, description: 'Absolute folder paths to remove from the row (files stay on disk).' },
      },
      required: ['id'],
    },
    async handler(args, context) {
      const id = String(args?.id || '').trim();
      if (!id) throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'id is required');
      const color = typeof args?.color === 'string' ? args.color.trim().toLowerCase() : undefined;
      if (color && !WORKSPACE_COLOR_KEYS.includes(color)) {
        throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, `color must be one of: ${WORKSPACE_COLOR_KEYS.join(', ')}`);
      }
      const { enabled, label } = args;
      if ((enabled !== undefined && typeof enabled !== 'boolean') ||
          (label !== undefined && (typeof label !== 'string' || label.length > 100 || /[\r\n]/.test(label)))) {
        throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'Expected a boolean enabled or a single-line label up to 100 characters');
      }
      const foldersAdd = readFolderList(args?.folders_add, 'folders_add');
      const foldersRemove = readFolderList(args?.folders_remove, 'folders_remove');
      const icon = await resolveRequestedIcon(args, loadSettings(), String(context?.session?.workspaceFolder || ''));
      const folderChange = Boolean(foldersAdd?.length || foldersRemove?.length);
      if (icon === undefined && color === undefined && enabled === undefined && label === undefined && !folderChange) {
        throw new CretliMcpToolError(
          MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR,
          'Pass enabled, label, icon, icon_path, icon_base64, color, folders_add or folders_remove',
        );
      }
      // Loaded after the image work so a concurrent settings write is not overwritten.
      const settings = loadSettings();
      const entry = findWorkspaceByRef(settings.workspaces, id);
      if (!entry) throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.NOT_FOUND, `Workspace not found: ${id}`);
      const sidebar = sanitizeWorkspaceSidebarConfig(settings.workspaceSidebarConfig);
      const next = { ...sidebar[entry.id] };
      if (enabled !== undefined) next.enabled = enabled;
      for (const [field, value] of Object.entries({ icon, color, label: label?.trim() })) {
        if (value === undefined) continue;
        if (value) next[field] = value;
        else delete next[field];
      }
      const folders = folderChange ? applyFolderChanges(next, foldersAdd, foldersRemove) : { added: [], removed: [] };
      sidebar[entry.id] = next;
      settings.workspaceSidebarConfig = sidebar;
      const row = persistAndSummarize(settings, entry.id);
      const folderText = folderChange
        ? ` folders added=${folders.added.join(', ') || '(none)'} removed=${folders.removed.join(', ') || '(none)'}`
        : '';
      return mcpToolResult(
        `Updated ${row ? formatWorkspaceLine(row) : entry.id}: icon=${next.icon || '(none)'} color=${next.color || '(none)'}${folderText}`,
        {
          updated: true,
          id: entry.id,
          icon: next.icon || '',
          color: next.color || '',
          folders_added: folders.added,
          folders_removed: folders.removed,
          workspace: row,
        },
      );
    },
  },
  {
    name: 'wsreg_remove',
    readOnly: false,
    description: 'Remove one project (workspace registry row) from the Cretli registry by id (from wsreg_list). Requires confirm: true. Only the registry row, its sidebar overlay and route keys are removed; no file or folder is deleted. Removing the active project is refused unless force_active: true, which makes the next registry row active.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Registry id from wsreg_list.' },
        confirm: { type: 'boolean', description: 'Must be true.' },
        force_active: { type: 'boolean', description: 'Allow removing the active project.' },
      },
      required: ['id', 'confirm'],
    },
    handler(args) {
      const id = String(args?.id || '').trim();
      if (!id) throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'id is required');
      if (args?.confirm !== true) {
        throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'confirm: true is required to remove a workspace');
      }
      const settings = loadSettings();
      const entry = findWorkspaceByRef(settings.workspaces, id);
      if (!entry) throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.NOT_FOUND, `Workspace not found: ${id}`);
      const wasActive = activeWorkspaceId(settings) === entry.id;
      if (wasActive && args?.force_active !== true) {
        throw new CretliMcpToolError(
          MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR,
          `Workspace ${entry.id} is active; pass force_active: true to remove it anyway`,
        );
      }
      // An agent never removes a project that has environments (hosts): only a human may.
      const paired = pairedProjectEnvironments(entry.id);
      if (paired.environments > 0) {
        throw new CretliMcpToolError(
          MCP_BUILTIN_ERROR_CODES.CONFLICT,
          `Workspace ${entry.id} belongs to a project with environments; only a human can remove it in the Projects panel`,
          { reason: 'workspaceProjectHasEnvironments', project_id: paired.projectId, environments: paired.environments },
        );
      }
      const result = applyWorkspaceRemoveId(settings, entry.id);
      if (!result.ok) throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, `Cannot remove ${entry.id}`);
      saveRegistry(settings);
      invalidateWorkspacesCache();
      const activeId = activeWorkspaceId(settings);
      return mcpToolResult(
        `Removed ${entry.id}${wasActive ? `; active workspace is now ${activeId || '(none)'}` : ''}`,
        { removed: true, id: entry.id, was_active: wasActive, active_id: activeId },
      );
    },
  },
];

/**
 * `project_ws_*` aliases of the `wsreg_*` tools (terminology: a project IS a
 * workspace registry row). Same handler, schema and read-only flag; only the name and
 * a pointer in the description differ. `wsreg_*` keeps working unchanged. The names
 * avoid `project_list` / `project_show`, which read environments and hosts.
 */
export const WORKSPACE_REGISTRY_ALIAS_PREFIX = 'project_ws_';

const WSREG_ALIASES = WSREG_BASE_TOOLS.map((tool) => ({
  ...tool,
  name: tool.name.replace(/^wsreg_/, WORKSPACE_REGISTRY_ALIAS_PREFIX),
  description: `Alias of ${tool.name} (a project is a workspace registry row). ${tool.description}`,
}));

export const WORKSPACE_REGISTRY_MCP_TOOLS = Object.freeze([...WSREG_BASE_TOOLS, ...WSREG_ALIASES]);

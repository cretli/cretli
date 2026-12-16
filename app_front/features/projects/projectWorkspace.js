/**
 * Registry side of a project in the unified Projects panel (v2): folders with
 * their role, the default folder and the sidebar appearance of the paired
 * workspace row.
 *
 * Folder list, default folder and appearance are saved through the regular
 * settings PATCH (the server merge never promotes a folder to `repo`; appended
 * folders are `context`). The role toggle uses the human-only route
 * `POST /api/projects/workspace-folders/role`.
 */

import { cretliApiFetch } from '../../lib/cretliApiRequest.js';

const headers = { 'Content-Type': 'application/json' };

/** Palette keys of a workspace accent colour ('' = none); mirrors lib/persist/settings-sidebar.js. */
export const WORKSPACE_COLOR_KEYS = Object.freeze(['', 'red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink', 'gray']);

/** Error codes of the registry write guard and the panel with their own message. */
export const FOLDER_ERROR_CODES = Object.freeze([
  'workspaceModelInvariant', 'workspaceRoleChangeDenied', 'workspaceProjectHasEnvironments',
  'workspaceFolderNotFound', 'workspaceNotFound', 'todo_home_shared', 'folderRequired', 'workspaceRoleAuditUnavailable',
]);

/**
 * i18n key of a failed folder/appearance/role request body.
 * @param {any} body
 * @returns {string}
 */
export function folderErrorKey(body) {
  const code = String(body?.code || body?.error || '');
  return FOLDER_ERROR_CODES.includes(code) ? `projects.unified.errors.${code}` : 'projects.unified.errors.generic';
}

/**
 * @param {string} folderPath
 * @returns {string}
 */
export function folderBaseName(folderPath) {
  const parts = String(folderPath || '').replace(/\/+$/, '').split('/');
  return parts[parts.length - 1] || folderPath;
}

/**
 * Pure: the sidebar overlay entry after one folder edit. `entry` is not mutated.
 *
 * @param {Record<string, any>} entry current overlay entry of the row
 * @param {{ type: 'add', path: string } | { type: 'remove', path: string } | { type: 'default', path: string } | { type: 'enabled', path: string, enabled: boolean } | { type: 'appearance', label: string, color: string, icon: string }} change
 * @returns {Record<string, any>}
 */
export function applyFolderChange(entry, change) {
  const next = { ...(entry || {}) };
  const folders = { ...(next.folders || {}) };
  if (change.type === 'add') {
    const key = String(change.path || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
    // No role: the server stores an appended folder as `context`.
    if (key && !folders[key]) folders[key] = { enabled: true, name: folderBaseName(key), source: 'cretli' };
  } else if (change.type === 'remove') {
    delete folders[change.path];
    if (next.folder === change.path) delete next.folder;
  } else if (change.type === 'default') {
    next.folder = change.path;
  } else if (change.type === 'enabled') {
    if (folders[change.path]) folders[change.path] = { ...folders[change.path], enabled: change.enabled };
  } else if (change.type === 'appearance') {
    next.label = String(change.label || '').trim();
    next.color = WORKSPACE_COLOR_KEYS.includes(change.color) ? change.color : '';
    next.icon = String(change.icon || '').trim();
    return next;
  }
  next.folders = folders;
  return next;
}

/**
 * Read-modify-write of one row's overlay through `PATCH /api/settings`. The merge on
 * the server drops rows missing from the payload, so the whole map is sent back.
 *
 * @param {string} workspaceId
 * @param {Parameters<typeof applyFolderChange>[1]} change
 * @returns {Promise<{ ok: boolean, body: any }>}
 */
export async function patchWorkspaceEntry(workspaceId, change) {
  const current = await cretliApiFetch('/api/settings');
  if (!current.ok) return { ok: false, body: null };
  const settings = await current.json().catch(() => ({}));
  const all = settings?.workspaceSidebarConfig && typeof settings.workspaceSidebarConfig === 'object' ? settings.workspaceSidebarConfig : {};
  const entry = applyFolderChange(all[workspaceId] || {}, change);
  const res = await cretliApiFetch('/api/settings', {
    method: 'PATCH', headers, body: JSON.stringify({ workspaceSidebarConfig: { ...all, [workspaceId]: entry } }),
  });
  return { ok: res.ok, body: await res.json().catch(() => null) };
}

/**
 * Human-only folder role change.
 *
 * @param {string} workspaceId
 * @param {string} folder
 * @param {'repo' | 'context'} role
 * @returns {Promise<{ ok: boolean, body: any }>}
 */
export async function setFolderRole(workspaceId, folder, role) {
  const res = await cretliApiFetch('/api/projects/workspace-folders/role', {
    method: 'POST', headers, body: JSON.stringify({ workspaceId, folder, role }),
  });
  return { ok: res.ok, body: await res.json().catch(() => null) };
}

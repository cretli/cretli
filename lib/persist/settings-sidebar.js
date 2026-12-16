/**
 * @typedef {{
 *   enabled?: boolean,
 *   name?: string,
 *   source?: 'cursor' | 'cretli',
 *   role?: 'repo' | 'context'
 * }} WorkspaceFolderOverlay
 */

/**
 * Folder roles of the unified project model. A `repo` folder belongs to its
 * workspace's project (agents in it see the project's servers); a `context`
 * folder is only extra context and grants nothing. A missing role means `context`.
 */
export const WORKSPACE_FOLDER_ROLES = Object.freeze(['repo', 'context']);

/**
 * Effective role of one folder overlay entry; anything but an explicit `repo` is `context`.
 *
 * @param {unknown} meta
 * @returns {'repo' | 'context'}
 */
export function folderRole(meta) {
  return meta && typeof meta === 'object' && /** @type {any} */ (meta).role === 'repo' ? 'repo' : 'context';
}

/**
 * @typedef {{
 *   enabled?: boolean,
 *   folder?: string,
 *   workspaceFile?: string,
 *   label?: string,
 *   color?: string,
 *   icon?: string,
 *   folders?: Record<string, WorkspaceFolderOverlay>
 * }} WorkspaceSidebarConfigEntry
 */

/** Uploaded workspace image icon token; mirrors lib/workspace-icons.js. */
export const WORKSPACE_IMAGE_ICON_RE = /^img:[a-f0-9]{24}\.(?:png|jpg|webp)$/;

/** Palette keys a workspace accent colour may take (mapped to tokens in the UI). */
export const WORKSPACE_COLOR_KEYS = ['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink', 'gray'];

/**
 * @param {unknown} raw
 * @returns {string}
 */
export function sanitizeWorkspaceColor(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return WORKSPACE_COLOR_KEYS.includes(value) ? value : '';
}

/**
 * A workspace icon is a short emoji / symbol string (max 16 UTF-16 units to
 * accommodate ZWJ and tag-flag emoji sequences, no markup) or an uploaded
 * image token `img:<hash>.<ext>` (see lib/workspace-icons.js).
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function sanitizeWorkspaceIcon(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (WORKSPACE_IMAGE_ICON_RE.test(value)) return value;
  if (!value || value.length > 16 || /[<>&"'`\\]/.test(value)) return '';
  return value;
}

/**
 * @param {unknown} raw
 * @returns {Record<string, WorkspaceFolderOverlay> | undefined}
 */
export function sanitizeFolderOverlay(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const cleaned = {};
  for (const [pathKey, value] of Object.entries(raw)) {
    const resolvedPath = String(pathKey || '').replace(/\\/g, '/').replace(/\/$/, '').trim();
    if (!resolvedPath) continue;
    const item = value && typeof value === 'object' ? value : {};
    /** @type {WorkspaceFolderOverlay} */
    const next = {};
    if (typeof item.enabled === 'boolean') next.enabled = item.enabled;
    if (typeof item.name === 'string' && item.name.trim()) next.name = item.name.trim();
    if (item.source === 'cursor' || item.source === 'cretli') next.source = item.source;
    if (WORKSPACE_FOLDER_ROLES.includes(item.role)) next.role = item.role;
    cleaned[resolvedPath] = next;
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

/**
 * @param {unknown} raw
 * @returns {Record<string, WorkspaceSidebarConfigEntry>}
 */
export function sanitizeWorkspaceSidebarConfig(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const entries = Object.entries(raw);
  if (!entries.length) return {};
  const cleaned = {};
  for (const [workspaceFile, value] of entries) {
    const key = String(workspaceFile || '').trim();
    if (!key) continue;
    const item = value && typeof value === 'object' ? value : {};
    const next = {};
    if (typeof item.enabled === 'boolean') next.enabled = item.enabled;
    if (typeof item.folder === 'string' && item.folder.trim()) next.folder = item.folder.trim();
    if (typeof item.workspaceFile === 'string' && item.workspaceFile.trim()) {
      next.workspaceFile = item.workspaceFile.trim();
    }
    if (typeof item.label === 'string') {
      const label = item.label.trim();
      if (label) next.label = label;
    }
    const color = sanitizeWorkspaceColor(item.color);
    if (color) next.color = color;
    const icon = sanitizeWorkspaceIcon(item.icon);
    if (icon) next.icon = icon;
    const folders = sanitizeFolderOverlay(item.folders);
    if (folders) next.folders = folders;
    if (Object.keys(next).length === 0) continue;
    cleaned[key] = next;
  }
  return cleaned;
}

/**
 * @param {unknown} existingRaw
 * @param {unknown} incomingRaw
 * @returns {Record<string, WorkspaceSidebarConfigEntry>}
 */
export function mergeWorkspaceSidebarConfig(existingRaw, incomingRaw) {
  const existing = sanitizeWorkspaceSidebarConfig(existingRaw);
  const incoming = sanitizeWorkspaceSidebarConfig(incomingRaw);
  if (!incomingRaw || typeof incomingRaw !== 'object') return existing;
  const incomingKeys = new Set();
  for (const [rawKey, rawEntry] of Object.entries(incomingRaw)) {
    const key = String(rawKey || '').trim();
    if (!key) continue;
    incomingKeys.add(key);
    const prev = existing[key] || {};
    const next = { ...prev, ...(incoming[key] || {}) };
    if (rawEntry && typeof rawEntry === 'object' && typeof rawEntry.label === 'string') {
      const label = rawEntry.label.trim();
      if (label) next.label = label;
      else delete next.label;
    }
    for (const field of ['color', 'icon']) {
      if (rawEntry && typeof rawEntry === 'object' && Object.prototype.hasOwnProperty.call(rawEntry, field)) {
        if (!incoming[key]?.[field]) delete next[field];
      }
    }
    if (rawEntry && typeof rawEntry === 'object' && Object.prototype.hasOwnProperty.call(rawEntry, 'folders')) {
      const folders = sanitizeFolderOverlay(rawEntry.folders);
      if (folders) {
        // A client that does not know folder roles echoes folders without them: keep the
        // stored role of the same path. Omitting the field never changes a role (it can
        // neither grant `repo` nor silently drop it). This generic settings merge never
        // promotes: an incoming `repo` is ignored (the stored role stays; a new folder
        // gets none, i.e. `context`). Only an explicit `context` demotes. Promotion is the
        // human-only folder-role route (lib/projects/project-workspace-service.js).
        const prevFolders = prev.folders || {};
        for (const [folderPath, meta] of Object.entries(folders)) {
          const stored = prevFolders[folderPath]?.role;
          if (meta.role === 'context') continue;
          if (stored) meta.role = stored;
          else delete meta.role;
        }
        next.folders = folders;
      } else delete next.folders;
    }
    if (Object.keys(next).length === 0) {
      delete existing[key];
      continue;
    }
    existing[key] = next;
  }
  for (const key of Object.keys(existing)) {
    if (!incomingKeys.has(key)) delete existing[key];
  }
  return existing;
}

/** Workspace accent marker (emoji or image icon, or a dot in the workspace colour) shared by sidebar rows and menus. */

const WORKSPACE_COLORS = new Set(['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink', 'gray']);

/** Uploaded image icon token stored in the workspace `icon` field (see lib/workspace-icons.js). */
const IMAGE_ICON_RE = /^img:([a-f0-9]{24}\.(?:png|jpg|webp))$/;

/** Key of the virtual "all chats" workspace used by the flat view mode. */
export const ALL_CHATS_KEY = '__all_chats__';

/**
 * Image URL of an uploaded workspace icon, or '' when the icon is an emoji / empty.
 * @param {unknown} icon
 * @returns {string}
 */
export function workspaceIconImageUrl(icon) {
  const match = IMAGE_ICON_RE.exec(String(icon || '').trim());
  return match ? '/api/workspace-icons/' + match[1] : '';
}

/**
 * @param {{ color?: string, icon?: string } | null | undefined} workspace
 */
function workspaceMarkerParts(workspace) {
  const color = WORKSPACE_COLORS.has(String(workspace?.color || '')) ? String(workspace?.color) : '';
  const icon = String(workspace?.icon || '').trim();
  const imageUrl = workspaceIconImageUrl(icon);
  const cls = 'sidebar-ws-marker' + (color ? ' ws-color-' + color : '') + (icon ? ' has-icon' : '') + (imageUrl ? ' has-image' : '');
  return { icon, imageUrl, cls };
}

/**
 * @param {string} url
 * @returns {HTMLImageElement}
 */
export function createWorkspaceIconImage(url) {
  const img = document.createElement('img');
  img.className = 'ws-icon-image';
  img.src = url;
  img.alt = '';
  img.decoding = 'async';
  img.draggable = false;
  return img;
}

/**
 * Create the same marker for persistent UI outside the sidebar's HTML rows.
 * @param {{ color?: string, icon?: string } | null | undefined} workspace
 */
export function createWorkspaceMarkerElement(workspace) {
  const { icon, imageUrl, cls } = workspaceMarkerParts(workspace);
  const marker = document.createElement('span');
  marker.className = cls;
  marker.setAttribute('aria-hidden', 'true');
  if (imageUrl) marker.appendChild(createWorkspaceIconImage(imageUrl));
  else marker.textContent = icon;
  return marker;
}

/**
 * @param {{ color?: string, icon?: string } | null | undefined} workspace
 * @param {(value: unknown) => string} escapeHtml
 * @returns {string}
 */
export function renderWorkspaceMarkerHtml(workspace, escapeHtml) {
  const { icon, imageUrl, cls } = workspaceMarkerParts(workspace);
  const inner = imageUrl
    ? '<img class="ws-icon-image" src="' + escapeHtml(imageUrl) + '" alt="" decoding="async" draggable="false">'
    : (icon ? escapeHtml(icon) : '');
  return '<span class="' + cls + '" aria-hidden="true">' + inner + '</span>';
}

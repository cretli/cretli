/**
 * Rows of the new-chat project picker. The server list has no sidebar clones, so they are added
 * after their source workspace; a clone shares its workspace file and differs by folder.
 */

/** @type {() => any[]} */
let listClones = () => [];

/** @param {() => any[]} lookup returns sidebar clone rows with `sidebarKey` and `cloneFolder` */
export function setNewChatCloneLookup(lookup) {
  listClones = typeof lookup === 'function' ? lookup : () => [];
}

/** @type {() => any[] | null} */
let listSidebarRows = () => null;

/** @param {() => any[] | null} lookup returns the sidebar's selectable source rows (no clones) */
export function setNewChatWorkspaceLookup(lookup) {
  listSidebarRows = typeof lookup === 'function' ? lookup : () => null;
}

/**
 * Base rows of the project pickers (new chat, "move to project"): the same list the sidebar
 * selector shows, with the sidebar display names. Falls back to the raw server list until the
 * sidebar list has loaded.
 *
 * @param {any[]} rawWorkspaces `chatRuntime.workspaces`
 * @returns {any[]}
 */
export function listNewChatWorkspaces(rawWorkspaces) {
  const fromSidebar = listSidebarRows();
  if (Array.isArray(fromSidebar) && fromSidebar.length > 0) return fromSidebar.filter((w) => w && w.workspaceFile);
  return (rawWorkspaces || []).filter((w) => w && w.workspaceFile);
}

const normalizeFolder = (value) => String(value || '').replace(/\\/g, '/').replace(/\/+$/, '');

/** @param {any} row */
export function newChatWorkspaceRowValue(row) {
  return row?.sidebarKey || row?.workspaceFile || '';
}

/** @param {any[]} workspaces server workspace list, already in display order */
export function withNewChatClones(workspaces) {
  const clones = listClones();
  return workspaces.flatMap((w) => [w, ...clones.filter((clone) => clone.workspaceFile === w.workspaceFile)]);
}

/**
 * Value of the row matching the selection: the clone owning the folder, else the source row.
 *
 * @param {any[]} rows
 * @param {string} file
 * @param {string} folder
 */
export function selectedNewChatWorkspaceValue(rows, file, folder) {
  const wanted = normalizeFolder(folder);
  const matching = rows.filter((row) => row.workspaceFile === file);
  const clone = wanted ? matching.find((row) => normalizeFolder(row.cloneFolder) === wanted) : null;
  return newChatWorkspaceRowValue(clone || matching.find((row) => !row.cloneFolder) || matching[0]) || file || '';
}

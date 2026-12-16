/**
 * Whether a project row is offered by the sidebar project selector: its workspace file exists and
 * at least one folder is enabled and present on disk. Shared with the "move to project" and
 * new-chat pickers so every project list in the UI shows the same set.
 *
 * @param {any} item a server workspace row (or an expanded sidebar row)
 * @returns {boolean}
 */
export function isSidebarSelectableWorkspace(item) {
  if (!item || item.fileExists === false) return false;
  const folders = Array.isArray(item.folders) ? item.folders : [];
  return folders.some((folder) => folder && folder.enabled !== false && folder.exists !== false);
}

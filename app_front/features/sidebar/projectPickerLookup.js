import { normalizePath } from '../../app/appShell/workspaceHelpers.js';

let readActivity = () => ({ byProject: new Map(), byFolder: new Map() });
let listProjects = () => [];
let preferredFolder = key => '';

export function setProjectPickerLookup(list, resolveFolder, activity) {
  readActivity = activity;
  listProjects = list;
  preferredFolder = resolveFolder;
}

// A clone shares its parent's folder list but has its own preferred folder and icon.
export function projectPickerIndex() {
  const index = new Map();
  const projects = listProjects();
  for (const project of projects) {
    if (project.isClone) continue;
    for (const folder of project.folders || []) {
      const path = normalizePath(folder.resolvedPath);
      if (path && !index.has(path)) index.set(path, project);
    }
  }
  for (const project of projects) {
    const path = normalizePath(preferredFolder(project.sidebarKey));
    if (path) index.set(path, project);
  }
  return index;
}

// Read once on open so a new reply cannot move a row under the pointer.
export function withProjectActivity(items) {
  const { byProject, byFolder } = readActivity();
  return items.map(item => ({
    ...item,
    lastActivity: byProject.get(item.sidebarKey)?.lastActivity ?? byFolder.get(normalizePath(item.value)) ?? 0,
  }));
}

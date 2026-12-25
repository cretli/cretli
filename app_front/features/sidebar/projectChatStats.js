import {
  buildFolderOwnerIndex,
  chatBelongsToWorkspaceGroup,
  listCloneFoldersForWorkspaceFile,
  normalizeWorkspacePath,
} from './workspaceChatMatch.js';
import { chatChangedMs } from './sidebarListSort.js';

export function projectChatStats(workspaces, resolveFolder, chats) {
  const active = (Array.isArray(chats) ? chats : []).filter(chat => chat && !chat.archivedAt && chat.archived !== true);
  const byProject = new Map();
  const byFolder = new Map();
  const folderOwners = buildFolderOwnerIndex(workspaces, resolveFolder);
  const clones = new Map();
  for (const chat of active) {
    const folder = normalizeWorkspacePath(chat.workspaceFolder);
    if (folder) byFolder.set(folder, Math.max(byFolder.get(folder) || 0, chatChangedMs(chat)));
  }
  for (const row of workspaces) {
    const workspaceFile = normalizeWorkspacePath(row.workspaceFile);
    if (!workspaceFile) continue;
    if (!clones.has(workspaceFile)) {
      clones.set(workspaceFile, listCloneFoldersForWorkspaceFile(workspaces, workspaceFile, resolveFolder));
    }
    const group = {
      workspaceFile, folderOwners, cloneFolders: clones.get(workspaceFile),
      groupFolder: resolveFolder(row.sidebarKey || workspaceFile), isClone: row.isClone === true,
    };
    let chatCount = 0;
    let lastActivity = 0;
    for (const chat of active) {
      if (!chatBelongsToWorkspaceGroup(chat, group)) continue;
      chatCount++;
      lastActivity = Math.max(lastActivity, chatChangedMs(chat));
    }
    byProject.set(row.sidebarKey, { chatCount, lastActivity });
  }
  return { total: active.length, byProject, byFolder };
}

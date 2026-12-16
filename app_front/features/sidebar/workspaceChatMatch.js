/**
 * Which sidebar workspace group a chat belongs to.
 * Clones share workspaceFile with the parent, so grouping must use the folder.
 */

/**
 * @param {string} [pathValue]
 * @returns {string}
 */
export function normalizeWorkspacePath(pathValue) {
  if (typeof pathValue !== 'string') return '';
  // Stored paths are almost always normalized already; skip the regex passes
  // then (this runs per chat on every sidebar / model-label pass).
  if (pathValue.charCodeAt(pathValue.length - 1) !== 47 && !pathValue.includes('\\')
    && pathValue.trim().length === pathValue.length) {
    return pathValue;
  }
  return pathValue.replace(/\\/g, '/').replace(/\/$/, '').trim();
}

/** Normalized clone-folder sets per source collection: one filter pass reuses one set. */
const normalizedCloneFolders = new WeakMap();

/** @param {Iterable<string> | undefined} folders */
function cloneFolderSet(folders) {
  if (!folders) return new Set();
  const cached = typeof folders === 'object' ? normalizedCloneFolders.get(folders) : null;
  if (cached) return cached;
  const set = new Set([...folders].map((folder) => normalizeWorkspacePath(folder)).filter(Boolean));
  // Arrays are rebuilt by the caller when the configuration changes, so identity is the key.
  if (typeof folders === 'object') normalizedCloneFolders.set(folders, set);
  return set;
}

/** Resolve the workspace row that owns a folder (configured folder first, then its directory). */
export function findWorkspaceForFolder(workspaces, folder, getPreferredFolder = () => '') {
  const wanted = normalizeWorkspacePath(folder);
  const rows = Array.isArray(workspaces) ? workspaces : [];
  const primary = rows.find((workspace) => {
    const key = workspace.sidebarKey || workspace.workspaceFile || '';
    return normalizeWorkspacePath(getPreferredFolder(key)) === wanted;
  });
  const fallback = rows.find((workspace) => {
    const key = workspace.sidebarKey || workspace.workspaceFile || '';
    // A configured folder owns the name. Its .code-workspace directory does
    // not identify another watcher, even if that watcher uses the same parent.
    if (normalizeWorkspacePath(getPreferredFolder(key))) return false;
    return normalizeWorkspacePath(workspace.workspaceFolder) === wanted
      || normalizeWorkspacePath(workspace.workspaceDir) === wanted;
  });
  return primary || fallback || null;
}

/** Name a watcher by its selected folder, never by a shared workspace-file parent. */
export function workspaceDisplayNameForFolder(workspaces, folder, getPreferredFolder = () => '') {
  const wanted = normalizeWorkspacePath(folder);
  return findWorkspaceForFolder(workspaces, folder, getPreferredFolder)?.name
    || wanted.split('/').filter(Boolean).pop()
    || folder;
}

/**
 * @param {object[]} workspaces
 * @param {string} workspaceFile
 * @param {(sidebarKey: string) => string} getPreferredWorkspaceFolder
 * @returns {string[]}
 */
export function listCloneFoldersForWorkspaceFile(
  workspaces,
  workspaceFile,
  getPreferredWorkspaceFolder,
) {
  const file = normalizeWorkspacePath(workspaceFile);
  if (!file) return [];
  const getFolder =
    typeof getPreferredWorkspaceFolder === 'function' ? getPreferredWorkspaceFolder : () => '';
  const rows = Array.isArray(workspaces) ? workspaces : [];
  const folders = [];
  const seen = new Set();
  rows.forEach((workspace) => {
    if (!workspace?.isClone) return;
    if (normalizeWorkspacePath(workspace.workspaceFile) !== file) return;
    const folder = normalizeWorkspacePath(
      getFolder(workspace.sidebarKey || workspace.workspaceFile || ''),
    );
    if (!folder || seen.has(folder)) return;
    seen.add(folder);
    folders.push(folder);
  });
  return folders;
}

/**
 * Which workspace row pins each folder as its sidebar folder. A folder pinned by exactly one row is
 * owned by that row: a chat stored in it belongs there even when its `workspaceFile` still names
 * another row (for example a clone that became its own project). Folders pinned by several rows are
 * ambiguous and left out, so they keep the `workspaceFile` rule.
 *
 * @param {Array<{ workspaceFile?: string, sidebarKey?: string, isAllChats?: boolean } | null | undefined>} workspaces
 * @param {(sidebarKey: string) => string} getPreferredFolder
 * @returns {Map<string, { file: string, folder: string }>}
 */
export function buildFolderOwnerIndex(workspaces, getPreferredFolder) {
  const getFolder = typeof getPreferredFolder === 'function' ? getPreferredFolder : () => '';
  /** @type {Map<string, { file: string, folder: string }>} */
  const owners = new Map();
  /** @type {Set<string>} */
  const ambiguous = new Set();
  for (const workspace of Array.isArray(workspaces) ? workspaces : []) {
    if (!workspace || workspace.isAllChats === true) continue;
    const file = normalizeWorkspacePath(workspace.workspaceFile);
    const folder = normalizeWorkspacePath(getFolder(workspace.sidebarKey || workspace.workspaceFile || ''));
    if (!file || !folder) continue;
    const known = owners.get(folder);
    if (known && (known.file !== file || known.folder !== folder)) ambiguous.add(folder);
    else owners.set(folder, { file, folder });
  }
  for (const folder of ambiguous) owners.delete(folder);
  return owners;
}

/**
 * @param {object | null | undefined} chat
 * @param {{
 *   workspaceFile?: string,
 *   groupFolder?: string,
 *   isClone?: boolean,
 *   cloneFolders?: Iterable<string>,
 *   folderOwners?: Map<string, { file: string, folder: string }>,
 * }} params `folderOwners` (from `buildFolderOwnerIndex`) lets the owner of the chat's folder win
 *   over the chat's `workspaceFile`; without it only the file rule applies.
 * @returns {boolean}
 */
export function chatBelongsToWorkspaceGroup(chat, params = {}) {
  const workspaceFile = normalizeWorkspacePath(params.workspaceFile);
  const chatFile = normalizeWorkspacePath(chat?.workspaceFile);
  const chatFolder = normalizeWorkspacePath(chat?.workspaceFolder);
  const groupFolder = normalizeWorkspacePath(params.groupFolder);
  const cloneFolders = cloneFolderSet(params.cloneFolders);

  if (!workspaceFile) return false;

  // A folder pinned by one workspace row belongs to that row, whatever file the chat was saved with.
  const folderOwner = chatFolder && params.folderOwners ? params.folderOwners.get(chatFolder) : undefined;
  if (folderOwner) {
    // Another row owns this folder: the chat is not ours. When this group is the owner it is ours.
    if (folderOwner.file !== workspaceFile) return false;
    if (folderOwner.folder === groupFolder) return true;
  }

  if (!chatFile) {
    // Chats without workspaceFile (e.g. watcher orchestrator chats and their
    // Scout/review chats) belong to the group with their exact folder. A clone
    // owns its folder just as it does for chats that also store workspaceFile.
    if (!chatFolder || !groupFolder || chatFolder !== groupFolder) return false;
    return params.isClone === true || !cloneFolders.has(chatFolder);
  }

  if (chatFile !== workspaceFile) return false;
  if (params.isClone === true) {
    return Boolean(groupFolder && chatFolder === groupFolder);
  }
  if (chatFolder && cloneFolders.has(chatFolder)) return false;
  return true;
}

/**
 * Folder paths stored on a workspace catalog row.
 *
 * @param {object | null | undefined} workspace
 * @returns {string[]}
 */
function workspaceFolderCandidates(workspace) {
  const folders = Array.isArray(workspace?.folders) ? workspace.folders : [];
  return [
    workspace?.workspaceDir,
    workspace?.workspaceFolder,
    ...folders.map((entry) => {
      if (typeof entry === 'string') return entry;
      return entry?.resolvedPath || entry?.path || entry?.folder || '';
    }),
  ];
}

/**
 * `.code-workspace` file whose catalog (or sidebar preferred folder) contains `folder`.
 *
 * @param {object[]} workspaces
 * @param {string} folder
 * @param {(sidebarKey: string) => string} [getPreferredFolder]
 * @returns {string}
 */
export function findWorkspaceFileContainingFolder(workspaces, folder, getPreferredFolder) {
  const wanted = normalizeWorkspacePath(folder);
  if (!wanted) return '';
  const prefer = typeof getPreferredFolder === 'function' ? getPreferredFolder : null;
  const rows = Array.isArray(workspaces) ? workspaces : [];
  // A configured primary/clone folder identifies the intended workspace more
  // precisely than membership: another workspace may include it read-only.
  if (prefer) {
    const primary = rows.find((workspace) => {
      const file = String(workspace?.workspaceFile || workspace?.id || '').trim();
      return file && normalizeWorkspacePath(prefer(workspace.sidebarKey || file)) === wanted;
    });
    if (primary) return String(primary.workspaceFile || primary.id).trim();
  }
  for (const workspace of rows) {
    const file = String(workspace?.workspaceFile || workspace?.id || '').trim();
    if (!file) continue;
    const preferred = prefer ? prefer(workspace.sidebarKey || file) : '';
    const candidates = [preferred, ...workspaceFolderCandidates(workspace)];
    const hit = candidates.some((candidate) => normalizeWorkspacePath(candidate) === wanted);
    if (hit) return file;
  }
  return '';
}

/**
 * Header workspace to apply when `chat` becomes the active chat.
 * Null when the chat has no workspace, or the header already matches.
 *
 * @param {object | null | undefined} chat
 * @param {{ workspaceFile?: string, workspaceFolder?: string } | null | undefined} active
 * @param {object[]} [workspaces]
 * @param {(sidebarKey: string) => string} [getPreferredFolder]
 * @returns {{ workspaceFile: string, workspaceFolder: string } | null}
 */
export function resolveWorkspaceTargetForChat(chat, active, workspaces = [], getPreferredFolder) {
  if (!chat || typeof chat !== 'object') return null;
  let folderRaw = typeof chat.workspaceFolder === 'string' ? chat.workspaceFolder.trim() : '';
  const fileRaw = typeof chat.workspaceFile === 'string' ? chat.workspaceFile.trim() : '';
  const file = fileRaw || findWorkspaceFileContainingFolder(workspaces, folderRaw, getPreferredFolder);
  if (!file) return null;
  if (fileRaw && typeof getPreferredFolder === 'function') {
    const preferred = String(getPreferredFolder(fileRaw) || '').trim();
    const normalizedFile = normalizeWorkspacePath(fileRaw);
    const fileDir = normalizedFile.slice(0, normalizedFile.lastIndexOf('/')) || '/';
    const cloneFolders = listCloneFoldersForWorkspaceFile(workspaces, fileRaw, getPreferredFolder);
    // Old chats often saved the directory containing the .code-workspace files
    // (e.g. projects). Opening one should select the configured project for
    // workspace controls. Keep real project/clone folders and folder-only
    // watcher chats exact; the chat's execution metadata is left intact.
    if (preferred && (!folderRaw || (normalizeWorkspacePath(folderRaw) === fileDir
      && !cloneFolders.includes(normalizeWorkspacePath(folderRaw))))) {
      folderRaw = preferred;
    }
  }
  const activeFile = normalizeWorkspacePath(active?.workspaceFile);
  const activeFolder = normalizeWorkspacePath(active?.workspaceFolder);
  const sameFile = normalizeWorkspacePath(file) === activeFile;
  const sameFolder = !folderRaw || normalizeWorkspacePath(folderRaw) === activeFolder;
  if (sameFile && sameFolder) return null;
  return { workspaceFile: file, workspaceFolder: folderRaw };
}

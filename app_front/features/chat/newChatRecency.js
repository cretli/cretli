import { chatOpenedMs } from '../sidebar/sidebarOpenedOrder.js';
import { chatWorktreeTodoId } from '../sidebar/sidebarOnlyActiveFilter.js';
import { findWorkspaceFileContainingFolder } from '../sidebar/workspaceChatMatch.js';
import { decodeNewChatModelChoice } from './newChatModelOptions.js';
import { decodeNewChatLocation } from './newChatLocationOptions.js';

/**
 * "Recently used" ordering for the new-chat modal. Recency comes from the chats themselves:
 * a harness+model pair, folder or worktree counts as used when a chat that carries it was
 * last opened; a workspace only when the user last wrote to (or created) one of its own chats.
 */

/** @param {any} chat */
function usedMs(chat) {
  const created = typeof chat?.createdAt === 'string' ? Date.parse(chat.createdAt) : 0;
  return Math.max(chatOpenedMs(chat), Number.isFinite(created) ? created : 0);
}

/**
 * When the user last wrote to the chat (server `lastPromptAt`). Opening a chat or a chat an
 * agent created does not count, so only real work lifts a workspace.
 *
 * @param {any} chat
 */
function promptedMs(chat) {
  const ms = typeof chat?.lastPromptAt === 'string' ? Date.parse(chat.lastPromptAt) : 0;
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * A chat an agent or the Watcher opened (delegation child, watcher cycle, todo coordinator, fork).
 * It never lifts a workspace: the user did not choose to work there.
 *
 * @param {any} chat
 */
function isAutomaticChat(chat) {
  return Boolean(chat?.delegationId || chat?.delegationParentChatId || chat?.pickPurpose
    || chat?.todoPlanCoordinator || chat?.forkKind || chat?.operatorChat || chat?.isTemporary);
}

/**
 * When the user last worked in the chat's workspace: the last prompt they typed, else (chats from
 * before prompts were recorded) when they created the chat by hand.
 *
 * @param {any} chat
 */
function workspaceUsedMs(chat) {
  if (isAutomaticChat(chat)) return 0;
  const prompted = promptedMs(chat);
  if (prompted) return prompted;
  const created = typeof chat?.createdAt === 'string' ? Date.parse(chat.createdAt) : 0;
  return Number.isFinite(created) ? created : 0;
}

/** Keep the newest time per key. */
function bump(map, key, ms) {
  if (key && ms > (map.get(key) || 0)) map.set(key, ms);
}

/**
 * @param {any[]} chats
 * @param {any[]} [workspaces] configured workspaces: chats that only store a folder (registry
 *   workspaces without a `.code-workspace` file) are credited to the workspace owning that folder
 * @returns {{ workspace: Map<string, number>, model: Map<string, number>, folder: Map<string, number>, worktree: Map<string, number> }}
 */
export function buildNewChatRecency(chats, workspaces = []) {
  const workspace = new Map();
  const model = new Map();
  const folder = new Map();
  const worktree = new Map();
  /** @type {Map<string, string>} folder -> owning workspace key */
  const folderOwner = new Map();
  const rows = Array.isArray(workspaces) ? workspaces : [];
  // The workspace's own default folder names it more precisely than plain membership.
  const defaultFolderOf = new Map(rows.map((w) => [w?.sidebarKey || w?.workspaceFile || w?.id || '', w?.defaultFolder || '']));
  const preferredFolder = (key) => defaultFolderOf.get(key) || '';
  const workspaceKeyOf = (chat) => {
    if (chat.workspaceFile) return chat.workspaceFile;
    const dir = typeof chat.workspaceFolder === 'string' ? chat.workspaceFolder : '';
    if (!dir || !rows.length) return '';
    if (!folderOwner.has(dir)) folderOwner.set(dir, findWorkspaceFileContainingFolder(rows, dir, preferredFolder));
    return folderOwner.get(dir) || '';
  };
  for (const chat of Array.isArray(chats) ? chats : []) {
    if (!chat || chat.archived) continue;
    const usedWorkspaceMs = workspaceUsedMs(chat);
    if (usedWorkspaceMs) bump(workspace, workspaceKeyOf(chat), usedWorkspaceMs);
    const ms = usedMs(chat);
    if (!ms) continue;
    const harness = String(chat.agentTransport || 'sdk').trim().toLowerCase();
    if (chat.model) bump(model, `${harness}\u0000${chat.model}`, ms);
    const dir = chat.workspaceFolder;
    if (dir) {
      bump(folder, dir, ms);
      const todoId = chatWorktreeTodoId(chat);
      if (todoId) bump(worktree, `${dir}\u0000${todoId}`, ms);
    }
  }
  return { workspace, model, folder, worktree };
}

/** Cheap change detector for memoized option lists. */
export function newChatRecencyStamp(chats) {
  let newest = 0;
  const list = Array.isArray(chats) ? chats : [];
  for (const chat of list) newest = Math.max(newest, usedMs(chat));
  return `${list.length}:${newest}`;
}

/**
 * Stable sort, newest first; items without a time keep their relative order after used ones.
 *
 * @template T
 * @param {T[]} items
 * @param {(item: T) => number} score
 * @returns {T[]}
 */
export function sortByRecency(items, score) {
  return items
    .map((item, idx) => ({ item, idx, s: score(item) || 0 }))
    .sort((a, b) => (b.s - a.s) || (a.idx - b.idx))
    .map((entry) => entry.item);
}

/** Workspaces (`workspaceFile`) most recently used first. */
export function sortWorkspacesByRecency(workspaces, recency) {
  return sortByRecency(workspaces, (w) => recency.workspace.get(w.workspaceFile));
}

/**
 * Picker rows grouped by `group` (harness): groups ordered by their newest model, models inside a
 * group by their own recency. Effort variants of one model stay together in their original order.
 *
 * @param {any[]} rows rows whose `value` is a harness+model choice
 * @param {{ model: Map<string, number> }} recency
 */
export function sortModelOptionsByRecency(rows, recency) {
  const rowScore = (row) => {
    const choice = decodeNewChatModelChoice(row.value);
    return choice ? recency.model.get(`${choice.harness}\u0000${choice.model}`) || 0 : 0;
  };
  const modelKey = (row) => row.variantOf || row.value;
  const maxBy = (list, key) => {
    const best = new Map();
    for (const row of list) best.set(key(row), Math.max(best.get(key(row)) || 0, rowScore(row)));
    return best;
  };
  const groupScore = maxBy(rows, (row) => row.group);
  const modelScore = maxBy(rows, modelKey);
  const groups = sortByRecency([...new Set(rows.map((row) => row.group))], (g) => groupScore.get(g));
  return groups.flatMap((group) => {
    const inGroup = rows.filter((row) => row.group === group);
    const models = sortByRecency([...new Set(inGroup.map(modelKey))], (key) => modelScore.get(key));
    return models.flatMap((key) => inGroup.filter((row) => modelKey(row) === key));
  });
}

/**
 * Location rows (`[folder, todoId]` values): folders newest first; inside a folder the plain
 * project row stays first, worktrees follow by recency.
 *
 * @param {any[]} rows
 * @param {{ folder: Map<string, number>, worktree: Map<string, number> }} recency
 */
export function sortLocationOptionsByRecency(rows, recency) {
  const decoded = (row) => decodeNewChatLocation(row.value);
  const folders = [...new Set(rows.map((row) => decoded(row)?.folder))];
  const ordered = sortByRecency(folders, (folder) => recency.folder.get(folder));
  return ordered.flatMap((folder) => {
    const inFolder = rows.filter((row) => decoded(row)?.folder === folder);
    const plain = inFolder.filter((row) => !decoded(row)?.todoId);
    const worktrees = sortByRecency(inFolder.filter((row) => decoded(row)?.todoId),
      (row) => recency.worktree.get(`${folder}\u0000${decoded(row).todoId}`));
    return [...plain, ...worktrees];
  });
}

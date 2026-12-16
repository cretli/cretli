/**
 * Time-sliced GET /api/chats reconcile into runtime rows (task 8.1).
 */

import { normalizeSdkMode } from '../../../lib/sdk/sdk-mode.ts';
import { isOperatorChat } from './operatorChat.js';
import { normalizeSdkUiMode } from '../../../lib/sdk/sdk-ui-mode.ts';
import {
  isBlockingPersistedLocalChatHarnessState,
  resolvePersistedLocalChatTransport,
} from './persistedLocalChatState.js';
import {
  createSliceSession,
  forEachInTimeSlices,
} from '../../lib/schedulerYield.js';

/** @typedef {Record<string, any>} ServerChat */

/**
 * Origin and delegation fields copied verbatim from the server row. The sidebar
 * reads them to tell Watcher / Scout / todo plan chats and delegated subchats
 * from manual ones (badges and the origin filters); without them a reconciled
 * row looks manual.
 */
const ORIGIN_FIELDS = Object.freeze([
  'pickPurpose',
  // Account pin (read-only on the client): the header badge shows it after a list sync.
  'credentialProfileId',
  'credentialProfileGeneration',
  'todoPlanCoordinator',
  'delegationId',
  'delegationParentChatId',
  'delegationRootChatId',
  'delegationDepth',
  'delegationAssignment',
]);

/**
 * @param {ServerChat} target
 * @param {ServerChat} serverChat
 */
function copyOriginFields(target, serverChat) {
  for (const field of ORIGIN_FIELDS) {
    const value = serverChat[field];
    const present = typeof value === 'string' ? value.trim() !== '' : value === true || Number.isFinite(value);
    if (present) target[field] = typeof value === 'string' ? value.trim() : value;
    else delete target[field];
  }
}

/** Reconcile with yields when the server payload exceeds this row count. */
export const CHAT_LIST_SERVER_RECONCILE_SLICE_THRESHOLD = 64;

/**
 * @param {ServerChat | null | undefined} existing
 * @param {ServerChat} serverChat
 * @param {{
 *   readChatBufferForChatRestore: (id: string, flag: boolean) => unknown[] | null | undefined,
 *   chatBufferMax: number,
 *   blockedTransitions: ServerChat[],
 *   restoredTransitions: ServerChat[],
 * }} ctx
 * @returns {ServerChat}
 */
export function mergeExistingChatFromServerRow(existing, serverChat, ctx) {
  delete existing._fromBootCache;
  const wasBlocked = isBlockingPersistedLocalChatHarnessState(existing);
  existing.title = serverChat.title;
  if (typeof serverChat.titleSource === 'string' && serverChat.titleSource) {
    existing.titleSource = serverChat.titleSource;
  } else {
    delete existing.titleSource;
  }
  existing.cursorSessionId = serverChat.cursorSessionId;
  existing.model = serverChat.model;
  existing.workspaceFile = serverChat.workspaceFile;
  existing.workspaceFolder = serverChat.workspaceFolder;
  existing.createdAt = serverChat.createdAt;
  existing.updatedAt = serverChat.updatedAt;
  existing.summaries = Array.isArray(serverChat.summaries)
    ? serverChat.summaries
    : (Array.isArray(existing.summaries) ? existing.summaries : []);
  existing.agentTransport = resolvePersistedLocalChatTransport(serverChat);
  existing.sdkMode = normalizeSdkMode(serverChat.sdkMode);
  existing.sdkUiMode = normalizeSdkUiMode(serverChat.sdkUiMode);
  existing.autoContextCompressionEnabled = serverChat.autoContextCompressionEnabled === true;
  existing.autoContextCompressionThreshold = Number.isFinite(
    Number(serverChat.autoContextCompressionThreshold)
  )
    ? Number(serverChat.autoContextCompressionThreshold)
    : 80;
  existing.autoContextCompressionReset = serverChat.autoContextCompressionReset !== false;
  if (serverChat.harnessState && typeof serverChat.harnessState === 'object') {
    existing.harnessState = serverChat.harnessState;
  } else {
    delete existing.harnessState;
  }
  if (!wasBlocked && isBlockingPersistedLocalChatHarnessState(existing)) {
    ctx.blockedTransitions.push(existing);
  } else if (wasBlocked && !isBlockingPersistedLocalChatHarnessState(existing)) {
    ctx.restoredTransitions.push(existing);
  }
  if (typeof serverChat.sdkAgentId === 'string' && serverChat.sdkAgentId.trim()) {
    existing.sdkAgentId = serverChat.sdkAgentId.trim();
  } else {
    delete existing.sdkAgentId;
  }
  if (typeof serverChat.todoId === 'string' && serverChat.todoId.trim()) {
    existing.todoId = serverChat.todoId.trim();
  } else {
    delete existing.todoId;
  }
  /** @type {any} */ (existing)._todoBanner?.sync();
  if (serverChat.onWorktree === true) {
    existing.onWorktree = true;
  } else {
    delete existing.onWorktree;
  }
  if (serverChat.isTemporary === true) {
    existing.isTemporary = true;
  } else {
    delete existing.isTemporary;
  }
  if (serverChat.watcherPinned === true) {
    existing.watcherPinned = true;
  } else {
    delete existing.watcherPinned;
  }
  if (isOperatorChat(serverChat)) {
    Object.assign(existing, { operatorChat: true });
  } else {
    Reflect.deleteProperty(existing, 'operatorChat');
  }
  if (typeof serverChat.forkParentChatId === 'string' && serverChat.forkParentChatId.trim()) {
    existing.forkParentChatId = serverChat.forkParentChatId.trim();
  } else {
    delete existing.forkParentChatId;
  }
  if (typeof serverChat.forkKind === 'string' && serverChat.forkKind.trim()) {
    existing.forkKind = serverChat.forkKind.trim();
  } else {
    delete existing.forkKind;
  }
  copyOriginFields(existing, serverChat);
  if (typeof serverChat.widgetPinnedUrl === 'string' && serverChat.widgetPinnedUrl.trim()) {
    existing.widgetPinnedUrl = serverChat.widgetPinnedUrl.trim();
  } else {
    delete existing.widgetPinnedUrl;
  }
  if (typeof serverChat.archivedAt === 'string' && serverChat.archivedAt.trim()) {
    existing.archivedAt = serverChat.archivedAt.trim();
  } else {
    delete existing.archivedAt;
  }
  if (typeof serverChat.lastFinishedAt === 'string' && serverChat.lastFinishedAt) {
    existing.lastFinishedAt = serverChat.lastFinishedAt;
  } else {
    delete existing.lastFinishedAt;
  }
  if (typeof serverChat.lastSeenAt === 'string' && serverChat.lastSeenAt) {
    existing.lastSeenAt = serverChat.lastSeenAt;
  } else {
    delete existing.lastSeenAt;
  }
  if (typeof serverChat.autoArchivePostponedAt === 'string' && serverChat.autoArchivePostponedAt) {
    existing.autoArchivePostponedAt = serverChat.autoArchivePostponedAt;
  } else {
    delete existing.autoArchivePostponedAt;
  }
  if (typeof serverChat.lastPromptAt === 'string' && serverChat.lastPromptAt) {
    existing.lastPromptAt = serverChat.lastPromptAt;
  } else {
    delete existing.lastPromptAt;
  }
  if (!existing._buffer) {
    const saved = ctx.readChatBufferForChatRestore(serverChat.id, true);
    if (saved && saved.length > 0) existing._buffer = saved.slice(-ctx.chatBufferMax);
  }
  return existing;
}

/**
 * @param {ServerChat} serverChat
 * @param {{
 *   readChatBufferForChatRestore: (id: string, flag: boolean) => unknown[] | null | undefined,
 *   chatBufferMax: number,
 *   hydratePresenceChat: (chat: ServerChat) => boolean,
 *   presenceDirtyIds: string[],
 * }} ctx
 * @returns {ServerChat}
 */
export function createRuntimeChatFromServerRow(serverChat, ctx) {
  const created = {
    id: serverChat.id,
    title: serverChat.title,
    titleSource: typeof serverChat.titleSource === 'string' ? serverChat.titleSource : undefined,
    cursorSessionId: serverChat.cursorSessionId,
    model: serverChat.model,
    workspaceFile: serverChat.workspaceFile,
    workspaceFolder: serverChat.workspaceFolder,
    createdAt: serverChat.createdAt,
    updatedAt: serverChat.updatedAt,
    summaries: Array.isArray(serverChat.summaries) ? serverChat.summaries : [],
    agentTransport: resolvePersistedLocalChatTransport(serverChat),
    sdkMode: normalizeSdkMode(serverChat.sdkMode),
    sdkUiMode: normalizeSdkUiMode(serverChat.sdkUiMode),
    autoContextCompressionEnabled: serverChat.autoContextCompressionEnabled === true,
    autoContextCompressionThreshold: Number.isFinite(
      Number(serverChat.autoContextCompressionThreshold)
    )
      ? Number(serverChat.autoContextCompressionThreshold)
      : 80,
    autoContextCompressionReset: serverChat.autoContextCompressionReset !== false,
  };
  if (serverChat.harnessState && typeof serverChat.harnessState === 'object') {
    created.harnessState = serverChat.harnessState;
  }
  if (typeof serverChat.sdkAgentId === 'string' && serverChat.sdkAgentId.trim()) {
    created.sdkAgentId = serverChat.sdkAgentId.trim();
  }
  if (typeof serverChat.todoId === 'string' && serverChat.todoId.trim()) {
    created.todoId = serverChat.todoId.trim();
  }
  if (serverChat.onWorktree === true) {
    created.onWorktree = true;
  }
  if (serverChat.isTemporary === true) {
    created.isTemporary = true;
  }
  if (serverChat.watcherPinned === true) {
    created.watcherPinned = true;
  }
  if (isOperatorChat(serverChat)) {
    Object.assign(created, { operatorChat: true });
  }
  if (typeof serverChat.forkParentChatId === 'string' && serverChat.forkParentChatId.trim()) {
    created.forkParentChatId = serverChat.forkParentChatId.trim();
  }
  if (typeof serverChat.forkKind === 'string' && serverChat.forkKind.trim()) {
    created.forkKind = serverChat.forkKind.trim();
  }
  copyOriginFields(created, serverChat);
  if (typeof serverChat.widgetPinnedUrl === 'string' && serverChat.widgetPinnedUrl.trim()) {
    created.widgetPinnedUrl = serverChat.widgetPinnedUrl.trim();
  }
  if (typeof serverChat.archivedAt === 'string' && serverChat.archivedAt.trim()) {
    created.archivedAt = serverChat.archivedAt.trim();
  }
  if (typeof serverChat.lastFinishedAt === 'string' && serverChat.lastFinishedAt) {
    created.lastFinishedAt = serverChat.lastFinishedAt;
  }
  if (typeof serverChat.lastSeenAt === 'string' && serverChat.lastSeenAt) {
    created.lastSeenAt = serverChat.lastSeenAt;
  }
  if (typeof serverChat.autoArchivePostponedAt === 'string' && serverChat.autoArchivePostponedAt) {
    created.autoArchivePostponedAt = serverChat.autoArchivePostponedAt;
  }
  if (typeof serverChat.lastPromptAt === 'string' && serverChat.lastPromptAt) {
    created.lastPromptAt = serverChat.lastPromptAt;
  }
  const saved = ctx.readChatBufferForChatRestore(created.id, true);
  if (saved && saved.length > 0) created._buffer = saved.slice(-ctx.chatBufferMax);
  if (ctx.hydratePresenceChat(created)) ctx.presenceDirtyIds.push(created.id);
  return created;
}

/**
 * @param {ServerChat} serverChat
 * @param {Map<string, ServerChat>} runtimeById
 * @param {object} ctx
 * @returns {ServerChat}
 */
export function reconcileOneServerChatRow(serverChat, runtimeById, ctx) {
  const existing = runtimeById.get(serverChat.id);
  if (existing) return mergeExistingChatFromServerRow(existing, serverChat, ctx);
  return createRuntimeChatFromServerRow(serverChat, ctx);
}

/**
 * @param {ServerChat[]} serverChats
 * @param {Map<string, ServerChat>} runtimeById
 * @param {object} ctx
 * @returns {ServerChat[]}
 */
export function reconcileServerChatsSync(serverChats, runtimeById, ctx) {
  const list = Array.isArray(serverChats) ? serverChats : [];
  return list.map((serverChat) => reconcileOneServerChatRow(serverChat, runtimeById, ctx));
}

/**
 * @param {ServerChat[]} serverChats
 * @param {Map<string, ServerChat>} runtimeById
 * @param {object} ctx
 * @param {{
 *   isApplyFresh?: () => boolean,
 *   deps?: import('../../lib/schedulerYield.js').SchedulerYieldDeps,
 *   budgetMs?: number,
 *   session?: ReturnType<typeof createSliceSession>,
 * }} [options]
 * @returns {Promise<{ rows: ServerChat[], cancelled: boolean }>}
 */
export async function reconcileServerChatsInTimeSlices(
  serverChats,
  runtimeById,
  ctx,
  options = {},
) {
  const list = Array.isArray(serverChats) ? serverChats : [];
  const isApplyFresh = typeof options.isApplyFresh === 'function' ? options.isApplyFresh : () => true;
  if (list.length <= CHAT_LIST_SERVER_RECONCILE_SLICE_THRESHOLD) {
    return { rows: reconcileServerChatsSync(list, runtimeById, ctx), cancelled: false };
  }
  const session = options.session || createSliceSession();
  /** @type {ServerChat[]} */
  const rows = [];
  const result = await forEachInTimeSlices(list, {
    session,
    deps: options.deps,
    budgetMs: options.budgetMs,
    onItem: (serverChat) => {
      if (!isApplyFresh()) return;
      rows.push(reconcileOneServerChatRow(serverChat, runtimeById, ctx));
    },
  });
  const cancelled = result.cancelled || !isApplyFresh();
  return { rows, cancelled };
}

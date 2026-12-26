import { observeJson, readTimer } from '../server-health/read-phases.js';
import { resolveCodexProfileContext, codexProfileRefOf, assertCodexProfileLive } from '../codex/codex-profile.ts';
import { boundChatPage, CHAT_PAGE_MAX_LIMIT } from '../chat-page-limits.js';
import { startChatRun } from '../chat-run-service.js';
import {
  isPermanentRefusal,
  refusalStatus,
  runChatOperation,
  sendOperationMessage,
  toPublicOperation,
} from '../chat-operations/chat-operations-service.js';
import { updateChatOperation } from '../chat-operations/chat-operations-store.js';
import { boundAppPointers, keepAppPointers, registerChatOperationRoutes, sendOperationError } from './chat-operations-routes.js';
import { getSessionIdFromRequest, isBrowserOwnerSessionActive } from '../auth.js';
import { interruptRunForDeletedChat } from '../operator/operator-owner.js';
import { readCodexContextUsage } from '../codex/codex-context-usage.ts';
import { resolveCodexHomeDir } from '../codex/codex-home.ts';
import express from 'express';
import { readChatCatalog } from '../chat-catalog.js';
import { selectArchiveDays } from '../chat-archive-days.js';
import { getAndroidEmulatorPool } from '../android/pool.js';
import { CHAT_LIST_DTO_VERSION, toChatListDtos } from '../chat-list-dto.js';
import { buildChatListSyncResponse, formatSyncToken, getChatListSyncState } from '../chat-list-sync.js';
import path from 'path';
import { randomUUID } from 'crypto';
import {
  loadChatsAsync,
  getChatByIdAsync,
  peekChatsAsync,
  peekChatsByIdsAsync,
  addChatAsync,
  updateChatAsync,
  deleteChatAsync,
  rotateChatSdkSessionAsync,
  setChatTitleLockedAsync,
  markChatReadStateAsync,
} from '../persist/chats-persist.js';
import { pendingDelegationWarmup } from '../persist/delegations-persist.js';
import {
  getChatTitleHistory,
  getChatTitleHistoryRevision,
  listChatTitleHistoryTitles,
} from '../persist/chat-title-history-persist.js';
import { getChatTitleService } from '../chat-title-service.js';
import { getQuickReplySuggestionService } from '../chat-quick-reply-suggestions.js';
import { applyAgentTitle } from '../chat-title-agent.js';
import { runChatTitleBackfill } from '../chat-title-backfill.js';
import {
  appendChatHistoryEvents,
  readChatHistoryFromHttpQuery,
  readChatHistoryBatch,
  deleteChatHistory,
  getChatHistoryPage,
} from '../persist/chat-history-service.js';
import { searchChatContents, searchChatContentsIndexed, validateContentQuery } from '../chat-content-search.js';
import { ChatFindError, chatFindHttpStatus, parseChatFindArgs, runChatFind } from '../chat-search/chat-find.js';
import { getChatSearchServiceStatus, searchChats } from '../chat-search/chat-search-service.js';
import { appendRelatedChatHistoryLinks } from '../chat-relation-history.js';
import { sendHistoryError } from '../persist/chat-history-http.js';
import { guardAsyncRoutes } from '../http-async-guard.js';
import { getChatHistoryRevisions } from '../persist/chat-history-revisions.js';
import {
  mapChatForClientList,
  mapChatsForClientList,
  countArchivedChatsByWorkspace,
  collectLiveWorktreeTodoIds,
  markWorktreeChats,
} from '../chat-list-payload.js';
import { getWorktreeRecord, readWorktreeRegistryShared } from '../persist/worktree-registry-persist.js';
import { isWorktreeRecordLive } from '../worktree/worktree-record-live.ts';
import { selectChatsForSidebarList, isChatArchived } from '../chat-tree.js';
import { MODULE_ID_RE } from '../projects/modules.js';
import { createProjectModuleService } from '../projects/module-service.js';
import '../chat-archive-guard.js';
import { publishChatLifecycleNotification } from '../notifications/notification-producers.ts';
import {
  disposeSdkRoom,
  getSdkRoomDiag,
  syncSdkRoomModelFromChat,
} from '../sdk/cursor-agent-sdk-ws.ts';
import { resolveSdkCwdForChat } from '../workspace.js';
import { resolveExecutionFolderForChat } from '../execution-folder.js';
import { runSdkChatProbe } from '../sdk/sdk-agent-probe.ts';
import {
  buildContextPressureAssessment,
  collectChatHistoryContextStats,
  collectSdkLocalStoreStats,
  resolveLiveContextUsageInputTokens,
} from '../sdk/sdk-context-stats.ts';
import { getEffectiveCursorApiKey } from '../sdk/cursor-api-key.ts';
import { loadCursorSdk } from '../sdk/cursor-sdk.ts';
import { classifyCreateHarness } from '../agent-harness/chat-create-harness-guard.ts';
import {
  disposeLocalHarnessSession,
  rawHarnessTransportKind,
} from '../agent-harness/local-harness-runtime.ts';
import {
  isPersistedLocalChatTransport,
  resolvePersistedLocalChatState,
  resolvePersistedLocalChatStates,
} from '../agent-harness/persisted-local-chat-state.ts';
import {
  getLoadedOptionalHarnessIds,
  isOptionalHarnessStateCommitted,
} from '../agent-harness/optional-harness-state.ts';
import { getBuiltinHarnessProvider } from '../agent-harness/builtin-harness-providers.ts';
import { formatSdkAgentMessagesToBuffer } from '../sdk/sdk-chat-history.ts';
import { parseTerminalInteraction, resolveTerminalState } from '../status-parser.js';
import { ConversationForkError, executeConversationFork } from '../conversation-fork-execute.js';
import { normalizeAgentTransport } from '../agent-transport.js';
import { isIntegrationProfilesEnabled } from '../integration-profiles/contract.js';
import { ensureLegacyProfile, loadProfileRegistry } from '../integration-profiles/registry.js';
import { resolveSelectedProfilePin } from '../integration-profiles/management.js';
import { createProductionGate, executeSummaryFork } from '../context/summary-fork.js';
import { buildChatCacheViewAsync } from '../usage/cache-freshness-view.ts';
import { msg } from '../messages.js';
import { resolveTodoStartModel } from './resolve-start-model.js';
import { getTodo as getTodoById, updateTodo } from '../persist/todos-store.js';
import { exportTodoPlanFromChat, syncTodoAfterSdkRunFinished } from '../todo-plan-sync.js';
import { findChatPinnedToPageUrl, isSamePageUrl } from '../widget/widget-page-url.ts';
import { buildUnscopedAgentStatesHttpBody, summarizeChatRunStates } from '../agent-run-state.js';
import { initAgentPresenceBus } from '../agent-presence-bus.js';
import { delegationService } from '../delegation-service.js';
import { checkExternalRestoreGeneration } from '../backup/offline/restore-gate.js';
import { loadSettings } from '../persist/settings.js';
import { resolveWorkspaceScope } from '../workspace-scope.js';
import fs from 'node:fs';
import { pageChatsAsync } from '../persist/chats-persist.js';
import { getChatHistoryRevision } from '../persist/chat-history-revisions.js';
import { resolveDataPath } from '../runtime-paths.js';
import { revisionEtag, sendNotModifiedIfFresh } from '../ws/http-etag.js';
import { initHistoryRevisionPush } from '../ws/history-revision-push.js';

/**
 * One value per server process: list rows carry harness state resolved from plugin
 * discovery, which is only re-run on a restart or a settings change.
 */
const CHATS_ETAG_PROCESS_EPOCH = `${process.pid}-${Date.now().toString(36)}`;

/**
 * Settings file mtime, a cheap change marker for list fields derived from settings
 * (harness enable/disable). 0 when the file does not exist.
 *
 * @returns {number}
 */
function readSettingsMtimeMs() {
  try {
    return fs.statSync(resolveDataPath('config.json')).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Store revision of the chat list without loading the rows: a one-row page returns
 * the same `storeRevision` the catalog snapshot uses. Empty = unknown (no ETag).
 *
 * @returns {Promise<string>}
 */
async function readChatsStoreRevision() {
  try {
    const page = await pageChatsAsync({ archived: 'all', limit: 1, cursor: null });
    return String(page?.storeRevision ?? page?.revision ?? '');
  } catch {
    return '';
  }
}

/**
 * Revision ETag of `GET /api/chats`: store revision, exact query, caller scope,
 * live worktree markers and the settings marker. The body is never serialized
 * to compute it.
 *
 * @param {import('express').Request} req
 * @param {string} storeRevision
 * @param {Set<string>} liveWorktreeTodoIds
 * @returns {string}
 */
export function chatsListEtag(req, storeRevision, liveWorktreeTodoIds) {
  const widget = req.widgetAccess
    ? `${req.widgetAccess.installationId || ''}/${req.widgetAccess.pageSessionId || ''}/${req.widgetAccess.workspaceFile || ''}/${req.widgetAccess.workspaceFolder || ''}`
    : '';
  return revisionEtag('chats', [
    storeRevision,
    req.originalUrl || req.url || '',
    widget,
    [...liveWorktreeTodoIds].sort().join(','),
    readSettingsMtimeMs(),
    CHATS_ETAG_PROCESS_EPOCH,
  ]);
}

/**
 * Route-level memo of the last READY quick-reply answer per chat. A 304 is only
 * allowed when the history head, the history revision and the settings marker
 * are unchanged since that answer, so a pending (`empty`/`stale`/`unavailable`)
 * result is never pinned by a validator.
 * @type {Map<string, { key: string, etag: string }>}
 */
const quickReplyReadyEtags = new Map();
const QUICK_REPLY_ETAG_MEMO_MAX = 500;

/**
 * @param {string} chatId
 * @param {boolean} generate
 * @returns {string} revision key; '' when the history head is unknown
 */
function quickReplyRevisionKey(chatId, generate) {
  const head = getChatHistoryRevision(chatId);
  if (!head) return '';
  return [chatId, head.headSeq, head.revision, generate ? 1 : 0, readSettingsMtimeMs()].join('|');
}

/**
 * Sources that are a final answer for one history head.
 * @param {Record<string, any>} result
 */
function isReadyQuickReplyResult(result) {
  if (!result?.ok || result.stale === true) return false;
  return QUICK_REPLY_READY_SOURCES.has(String(result.source || ''));
}

/** `empty`, `unavailable` and `error` may change for the same head once generation finishes. */
const QUICK_REPLY_READY_SOURCES = new Set(['cache', 'generated', 'auto', 'disabled']);

/**
 * @typedef {Object} ChatsRoutesContext
 * @property {string} dataDir
 * @property {Map<string, Record<string, any>>} agentSessions
 * @property {string} agentCmd
 * @property {string} agentModel
 * @property {(workspacePath: string|null|undefined) => string} workspaceDirForAgent
 * @property {() => string|null} getCurrentWorkspaceFile
 * @property {() => string} getCurrentCwd
 * @property {(env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv} buildAgentSpawnEnv
 * @property {(chat: Record<string, any>, access: Record<string, any>) => boolean} widgetChatListScope
 * @property {{ search: (params: any) => any, status: () => any }} [chatSearch] chat search index (default: the
 *   process-wide service, lib/chat-search/chat-search-service.js); injectable for tests
 */

/**
 * Read-only rows this request may see. Omit `ids` = the full allowlist (widget scoped).
 * Requested ids are intersected with the allowlist so widgets cannot leak others.
 *
 * @param {import('express').Request} req
 * @param {ChatsRoutesContext} ctx
 * @param {string[]} [requestedIds] when given, only these ids are looked up (O(ids), no full-list scan)
 */
async function listAllowedChats(req, ctx, requestedIds) {
  const rows = Array.isArray(requestedIds) ? await peekChatsByIdsAsync(requestedIds) : await peekChatsAsync();
  if (!req.widgetAccess) return rows;
  return rows.filter((chat) => (
    chat.widgetInstallationId === req.widgetAccess.installationId && ctx.widgetChatListScope(chat, req.widgetAccess)
  ));
}

async function listScopedChats(req, ctx) {
  const rawIds = typeof req.query?.ids === 'string' ? req.query.ids : '';
  const requested = rawIds
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  return listAllowedChats(req, ctx, requested.length ? [...new Set(requested)] : undefined);
}

/**
 * Explicit id list only. Empty request never expands to the full allowlist.
 *
 * @param {import('express').Request} req
 * @param {ChatsRoutesContext} ctx
 * @param {unknown[]} requestedIds
 * @returns {Promise<string[]>}
 */
async function listExplicitScopedChatIds(req, ctx, requestedIds) {
  const requested = (Array.isArray(requestedIds) ? requestedIds : [])
    .map((value) => String(value || '').trim())
    .filter(Boolean);
  if (requested.length === 0) return [];
  const allowedSet = new Set((await listAllowedChats(req, ctx, requested)).map((row) => row.id));
  return requested.filter((id) => allowedSet.has(id));
}

/**
 * Normalize a workspace path for the archive window comparison so a client that
 * sends backslashes or a trailing slash still matches the persisted `workspaceFile`.
 *
 * @param {unknown} value
 * @returns {string}
 */
function normalizeChatWorkspaceScope(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\\/g, '/').replace(/\/+$/, '').trim();
}

/**
 * @param {import('express').Express} app
 * @param {ChatsRoutesContext} ctx
 */

/**
 * Built-in provider for a persisted chat, matched on the exact stored id (the
 * pre-registry branches compared `chat.agentTransport === '<id>'`). `sdk`
 * (Cursor) has no provider and is handled explicitly.
 *
 * @param {{ agentTransport?: unknown } | null | undefined} chat
 */
function builtinProviderForChat(chat) {
  const provider = getBuiltinHarnessProvider(chat?.agentTransport);
  return provider && provider.id === chat?.agentTransport ? provider : null;
}
import { explicitProfileSelection } from '../integration-profiles/read-context.js';

/** At most one open stamp per chat per minute; keep in sync with chatSelection.js. */
const CHAT_OPEN_STAMP_MIN_MS = 60_000;

/**
 * Archive window of one sidebar group: rows of its workspace file plus folder-only
 * rows of its folder. A clone group (`folderOnly`) shares the file and owns its folder.
 *
 * @param {Record<string, unknown>} query
 * @returns {null | ((chat: Record<string, any>) => boolean)} null when no window is asked for
 */
function archiveWindowFilter(query) {
  const file = normalizeChatWorkspaceScope(query?.archiveWorkspace);
  const folder = normalizeChatWorkspaceScope(query?.archiveWorkspaceFolder);
  if (!file && !folder) return null;
  const folderOnly = String(query?.archiveFolderOnly || '') === '1';
  return (chat) => {
    const chatFile = normalizeChatWorkspaceScope(chat.workspaceFile);
    const chatFolder = normalizeChatWorkspaceScope(chat.workspaceFolder);
    if (folderOnly) return Boolean(folder) && chatFolder === folder && (!chatFile || chatFile === file);
    if (chatFile) return chatFile === file;
    return Boolean(folder) && chatFolder === folder;
  };
}

export function registerChatsRoutes(app, ctx) {
  guardAsyncRoutes(app);
  initAgentPresenceBus();
  // History head changes reach open UIs on the list channel instead of a 15 s poll.
  initHistoryRevisionPush();
  async function clearTodoActiveStartForChat(chat) {
    const todoId = String(chat?.todoId || '').trim();
    const workspaceFolder = String(chat?.workspaceFolder || '').trim();
    if (!todoId || !workspaceFolder) return;
    try {
      const todo = await getTodoById(ctx.dataDir, workspaceFolder, todoId);
      if (todo?.activeStart?.chatId === chat.id) await updateTodo(ctx.dataDir, workspaceFolder, todoId, { activeStart: null });
    } catch { /* Chat lifecycle completion must not fail if todo cleanup is unavailable. */ }
  }
  /**
   * Live task worktrees of one workspace folder, for the new-chat picker.
   * Read-only; paths are shown as labels, the create route re-resolves them.
   */
  app.get('/api/worktrees', async (req, res) => {
    const folder = String(req.query?.workspaceFolder || '').trim();
    if (!folder) return res.status(400).json({ ok: false, error: 'workspaceFolder is required.' });
    const wanted = path.resolve(folder);
    const items = await Promise.all(Object.values(readWorktreeRegistryShared({ dataDir: ctx.dataDir }).items || {})
      .filter((record) => isWorktreeRecordLive(record) && record.worktreePath)
      .filter((record) => path.resolve(String(record.workspaceFolder || '')) === wanted)
      .map(async (record) => {
        let title = '';
        try {
          title = String((await getTodoById(ctx.dataDir, record.workspaceFolder, record.todoId))?.title || '');
        } catch (_) {}
        return {
          todoId: record.todoId,
          branch: record.branch,
          worktreePath: record.worktreePath,
          title,
        };
      }));
    return res.json({ ok: true, worktrees: items });
  });

  /**
   * Live-worktree markers for the list: one registry read. A corrupt registry must
   * not blank the sidebar, so it degrades to "no markers".
   *
   * @returns {Set<string>}
   */
  const readLiveWorktreeTodoIds = () => {
    try {
      return collectLiveWorktreeTodoIds(Object.values(readWorktreeRegistryShared({ dataDir: ctx.dataDir }).items));
    } catch {
      return new Set();
    }
  };

  /**
   * Same scope policy for every list endpoint: widget installation + widget controller
   * scope are applied by the catalog BEFORE any limit or delta.
   *
   * @param {import('express').Request} req
   */
  const chatSearch = ctx.chatSearch ?? { search: searchChats, status: getChatSearchServiceStatus };

  const readScopedListCatalog = async (req) => {
    const widget = req.widgetAccess || null;
    const q = req.query || {};
    const catalog = await readChatCatalog(widget && typeof ctx.widgetChatListScope === 'function'
      ? { matchesWorkspace: (chat) => Boolean(ctx.widgetChatListScope(chat, widget)) }
      : {});
    const scope = {
      workspaceFolder: typeof q.workspaceFolder === 'string' ? q.workspaceFolder : '',
      workspaceFile: typeof q.workspaceFile === 'string' ? q.workspaceFile : '',
      widgetInstallationId: widget ? widget.installationId : '',
    };
    const matcher = widget && typeof ctx.widgetChatListScope === 'function'
      ? (chat) => Boolean(ctx.widgetChatListScope(chat, widget))
      : undefined;
    return { catalog, scope, matcher, widget };
  };

  /**
   * @param {unknown} err
   * @param {import('express').Response} res
   */
  const respondListError = (/** @type {Record<string, any>} */ err, res) => {
    const code = err && err.code;
    if (code === 'INVALID_ARGUMENT') return res.status(400).json({ ok: false, error: err.message, code });
    return res.status(500).json({ ok: false, error: err && err.message ? err.message : 'Internal error' });
  };

  /** Add `harnessState` to rows of persisted local transports. @param {any[]} rows */
  const attachHarnessStates = async (rows) => {
    const states = await resolvePersistedLocalChatStates(rows.map((row) => row?.agentTransport)).catch(() => new Map());
    if (states.size === 0) return rows;
    return rows.map((row) => {
      const id = row && typeof row.agentTransport === 'string' ? row.agentTransport.trim().toLowerCase() : '';
      const harnessState = id ? states.get(id) : null;
      return harnessState ? { ...row, harnessState } : row;
    });
  };

  /**
   * Bounded keyset page of the chat list (additive; GET /api/chats stays the full
   * index). Scope (workspace, widget installation, widget controller scope) is
   * applied before the limit. Query: limit, cursor, archived=include|exclude|only|tree (default tree =
   * GET /api/chats parity: live rows plus archived ancestors of live rows; exclude is strict),
   * workspaceFolder, workspaceFile, view=list (lightweight DTO, docs/architecture-list-sync-contract.md),
   * pinnedTo (widget only: adds `linkedChat`), archiveWorkspace / archiveWorkspaceFolder /
   * archiveFolderOnly=1 (one sidebar group, same rule as GET /api/chats; replaces the workspace scope
   * so view-context params cannot narrow another group). Rows carry `onWorktree` like GET /api/chats;
   * `harnessState` is resolved for persisted local transports (full rows only).
   * A response includes `sync` (`<epoch>.<seq>`) so a client can continue with GET /api/chats/sync.
   */
  app.get('/api/chats/page', async (req, res) => {
    try {
      const q = req.query || {};
      const { catalog, scope, matcher, widget } = await readScopedListCatalog(req);
      const worktreeTodoIds = readLiveWorktreeTodoIds();
      const position = getChatListSyncState().observe(catalog, { worktreeTodoIds });
      const archived = typeof q.archived === 'string' && q.archived ? q.archived : 'tree';
      const inWindow = archiveWindowFilter(q);
      const pageScope = inWindow ? { widgetInstallationId: scope.widgetInstallationId } : scope;
      const filter = inWindow || undefined;
      const result = catalog.page({
        scope: pageScope,
        filter,
        archived,
        limit: q.limit,
        cursor: typeof q.cursor === 'string' ? q.cursor : '',
      });
      const sendPage = (pageBody) => {
        try {
          return res.json(boundChatPage(pageBody, (count) => catalog.page({
            scope: pageScope, filter, archived, cursor: typeof q.cursor === 'string' ? q.cursor : '', limit: count,
          }).nextCursor));
        } catch (err) {
          if (err.code === 'CHAT_PAGE_TOO_LARGE') {
            return res.status(413).json({ ok: false, code: err.code, error: err.message });
          }
          throw err;
        }
      };
      const lightweight = String(q.view || '') === 'list';
      const body = {
        ok: true,
        revision: result.revision,
        sync: formatSyncToken(position),
        nextCursor: result.nextCursor,
        archivedCounts: catalog.archivedCountsByWorkspace({ scope: pageScope }),
      };
      if (lightweight) {
        body.dtoVersion = CHAT_LIST_DTO_VERSION;
        body.chats = toChatListDtos(result.items, { worktreeTodoIds });
        return sendPage(body);
      }
      const rows = markWorktreeChats(
        mapChatsForClientList(result.items, { includeSummaries: String(q.includeSummaries || '') === '1' }),
        worktreeTodoIds,
      );
      const pinnedTo = widget && typeof q.pinnedTo === 'string' ? q.pinnedTo.trim() : '';
      if (pinnedTo) {
        const linked = findChatPinnedToPageUrl(
          catalog.list({ scope: { widgetInstallationId: widget.installationId } }),
          pinnedTo,
        );
        body.linkedChat = linked ? markWorktreeChats([mapChatForClientList(linked)], worktreeTodoIds)[0] : null;
      }
      const transports = rows.map((row) => (row && row.agentTransport));
      if (!transports.some((value) => isPersistedLocalChatTransport(value))) {
        return sendPage({ ...body, chats: rows });
      }
      // Rare path: at least one persisted local transport needs its harness state.
      attachHarnessStates(rows).then((withState) => {
        sendPage({ ...body, chats: withState });
      }).catch((err) => respondListError(err, res));
    } catch (err) {
      respondListError(err, res);
    }
  });

  /**
   * Rows of explicitly listed chats, live or archived. Query: `ids`, 1 to 100 ids separated by commas.
   * Same access rules as /page. `missing` lists the ids this request may not see or that do not
   * exist; the two cases look the same on purpose. An id in neither list did not fit into the
   * page byte limit: the client asks for it again.
   */
  app.get('/api/chats/by-ids', async (req, res) => {
    try {
      const rawIds = typeof req.query?.ids === 'string' ? req.query.ids : '';
      const ids = [...new Set(rawIds.split(',').map((id) => id.trim()).filter(Boolean))];
      if (ids.length === 0) return res.status(400).json({ ok: false, error: 'ids required' });
      if (ids.length > CHAT_PAGE_MAX_LIMIT) {
        return res.status(400).json({ ok: false, error: 'ids batch too large' });
      }
      const allowed = await listAllowedChats(req, ctx, ids);
      const found = new Set(allowed.map((chat) => chat.id));
      const chats = await attachHarnessStates(markWorktreeChats(mapChatsForClientList(allowed), readLiveWorktreeTodoIds()));
      const body = { ok: true, missing: ids.filter((id) => !found.has(id)), chats };
      return res.json(boundChatPage(body, () => null));
    } catch (err) {
      if (err.code === 'CHAT_PAGE_TOO_LARGE') {
        return res.status(413).json({ ok: false, code: err.code, error: err.message });
      }
      return respondListError(err, res);
    }
  });

  /**
   * Content search over the chats of ONE workspace (voice `chat_ops search`). Read-only. Answered by the chat
   * search index (whole histories, user + assistant text) when it is ready; otherwise by the bounded scan
   * (lib/chat-content-search.js): newest events of at most 40 chats, message text only, 1.5 s budget. Both
   * return at most 8 results. Same scope policy as /page (widget scope applied by the catalog);
   * archived chats only with `archived=include`. Query: q, workspaceFolder|workspaceFile (one required).
   * Results carry id, title, a <=160 char snippet and the event time; the snippet is untrusted text.
   * `engine` (index|scan) says which path answered.
   */
  app.get('/api/chats/content-search', async (req, res) => {
    try {
      const q = req.query || {};
      const parsed = /** @type {{ ok: boolean, query?: string, error?: string }} */ (validateContentQuery(q.q));
      if (!parsed.ok) return res.status(400).json({ ok: false, error: parsed.error, code: 'INVALID_ARGUMENT' });
      const { catalog, scope } = await readScopedListCatalog(req);
      if (!scope.workspaceFolder && !scope.workspaceFile) {
        return res.status(400).json({ ok: false, error: 'workspaceFolder or workspaceFile is required.', code: 'INVALID_ARGUMENT' });
      }
      const chats = catalog.list({ scope, archived: String(q.archived || '') === 'include' ? 'include' : 'exclude' });
      const indexed = await searchChatContentsIndexed({ chats: [...chats], query: parsed.query, ...chatSearch });
      if (indexed) return res.json({ ok: true, untrusted: true, query: parsed.query, ...indexed, engine: 'index' });
      const found = await searchChatContents({
        chats: [...chats],
        query: parsed.query,
        readPage: (chatId, limit) => getChatHistoryPage(chatId, { limit }),
      });
      return res.json({ ok: true, untrusted: true, query: parsed.query, ...found, engine: 'scan' });
    } catch (err) {
      respondListError(err, res);
    }
  });

  /**
   * Ranked content search over the chat search index (contract: docs/chat-search.md, shared with MCP `chat_find`).
   * Same access model as /page: the app session sees every chat, widget access only its scoped chats.
   * Query: q | groups (JSON string[][]), scope=workspace|all (default: workspace when workspaceFolder/workspaceFile
   * is given, else all), workspace (path substring), archived=include|exclude|only, harness, roles (comma lists),
   * since, until, collapse=0, excludeChatId, limit (<= 30), cursor.
   * Errors: 400 VALIDATION_ERROR, 403 OUT_OF_SCOPE, 503 index_unavailable. Snippets are untrusted text.
   */
  app.get('/api/chats/search', async (req, res) => {
    try {
      const q = req.query || {};
      let groups;
      if (typeof q.groups === 'string' && q.groups) {
        try { groups = JSON.parse(q.groups); } catch {
          return res.status(400).json({ ok: false, error: 'groups must be a JSON array of string arrays.', code: 'VALIDATION_ERROR' });
        }
      }
      const workspaceFolder = typeof q.workspaceFolder === 'string' ? q.workspaceFolder.trim() : '';
      const workspaceFile = typeof q.workspaceFile === 'string' ? q.workspaceFile.trim() : '';
      const params = parseChatFindArgs({
        query: q.q, groups, workspace: q.workspace, archived: q.archived, harness: q.harness, roles: q.roles,
        since: q.since, until: q.until, collapse: q.collapse, limit: q.limit, cursor: q.cursor,
        scope: q.scope || (workspaceFolder || workspaceFile ? 'workspace' : 'all'),
        exclude_self: true,
      });
      const widget = req.widgetAccess || null;
      const catalog = await readChatCatalog(widget && typeof ctx.widgetChatListScope === 'function'
        ? { matchesWorkspace: (chat) => Boolean(ctx.widgetChatListScope(chat, widget)) }
        : {});
      const chats = catalog.list({ scope: widget ? { widgetInstallationId: widget.installationId } : undefined, archived: 'include' });
      const result = await runChatFind({
        params, chats: /** @type {any[]} */ (chats), workspaceFolder, workspaceFile, listIsBoundary: Boolean(widget),
        excludeChatId: typeof q.excludeChatId === 'string' ? q.excludeChatId.trim() : '',
        deps: chatSearch,
      });
      return res.json({ ok: true, untrusted: true, ...result });
    } catch (err) {
      if (err instanceof ChatFindError) {
        return res.status(chatFindHttpStatus(err.code)).json({ ok: false, error: err.message, code: err.code, ...err.details });
      }
      respondListError(err, res);
    }
  });

  /**
   * Delta since a client position (`since=<epoch>.<seq>`): upserted DTOs + removed ids, a
   * noop, or an explicit `mode: 'resync'` (restart, gap, too large, ahead, no `since`) after
   * which the client walks GET /api/chats/page?view=list. Same scope policy as /page.
   * Read-only; at most 100 rows and 128 KiB per answer (frozen API caps).
   */
  app.get('/api/chats/sync', async (req, res) => {
    try {
      const q = req.query || {};
      const { catalog, scope, matcher } = await readScopedListCatalog(req);
      const body = buildChatListSyncResponse(getChatListSyncState(), catalog, {
        since: typeof q.since === 'string' ? q.since : undefined,
        scope,
        matcher,
        worktreeTodoIds: readLiveWorktreeTodoIds(),
      });
      if (body.mode === 'delta') body.archivedCounts = catalog.archivedCountsByWorkspace({ scope });
      res.json({ ok: true, ...body });
    } catch (err) {
      respondListError(err, res);
    }
  });

  /**
   * Compact map of `{ [chatId]: string[] }` (unique historical titles per chat, newest-first)
   * for instant sidebar title-history search. Supports weak ETag revalidation.
   */
  app.get('/api/chats/title-history-index', async (req, res) => {
    try {
      const scopeTag = req.widgetAccess ? `w:${req.widgetAccess.installationId}` : 'all';
      const etag = `W/"title-history-${scopeTag}-${getChatTitleHistoryRevision()}"`;
      if (sendNotModifiedIfFresh(req, res, etag)) return;
      let allowedIds = null;
      if (req.widgetAccess) {
        const rows = (await peekChatsAsync()).filter((chat) => (
          chat.widgetInstallationId === req.widgetAccess.installationId
          && ctx.widgetChatListScope(chat, req.widgetAccess)
        ));
        allowedIds = new Set(rows.map((chat) => chat.id));
      }
      res.set('ETag', etag);
      res.set('Cache-Control', 'no-cache');
      res.json({ ok: true, titles: listChatTitleHistoryTitles(allowedIds) });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.get('/api/chats/archive-days', async (req, res) => {
    try {
      // Widget sessions have their own scoped list and no day-grouped archive.
      if (req.widgetAccess) return res.status(403).json({ ok: false, error: 'forbidden' });
      const q = req.query || {};
      const day = String(q.day || '');
      const result = selectArchiveDays(await peekChatsAsync(), {
        field: String(q.field || ''),
        timeZone: String(q.tz || ''),
        day,
        hideAutomatic: String(q.hideAutomatic || '') === '1',
        onlyManual: String(q.onlyManual || '') === '1',
      });
      if (!day) return res.json({ ok: true, ...result });
      return res.json({ ok: true, total: result.total, chats: mapChatsForClientList(result.rows || []) });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Only the default, unscoped sidebar has a request-independent projection.
  // Keep one bounded `{ key, body }` entry per route registration; the key holds
  // the store revision, live worktree ids, settings mtime and optional-harness state.
  // It is checked before any row is read, so a hit does not depend on the backend
  // returning the same array. ETags remain URL-specific.
  /** @type {{ key: string, body: Buffer } | null} */
  let sidebarBody = null;
  app.get('/api/chats', async (req, res) => {
    try {
      const includeArchived = String(req.query?.includeArchived || '').trim() === '1';
      const includeSummaries = String(req.query?.includeSummaries || '').trim() === '1';
      const pinnedToQuery = typeof req.query?.pinnedTo === 'string' ? req.query.pinnedTo.trim() : '';
      /**
       * Optional server-side window for an archive expansion: when set together
       * with `includeArchived`, only that workspace's archived rows are added to
       * the live rows instead of returning every archived row in the index. A
       * single workspace expansion does not need ~1800 rows from all workspaces.
       * `archiveWorkspaceFolder` also includes folder-only chats belonging to
       * the expanded group. With neither scope, the load is the full index.
       */
      const archiveWorkspace = normalizeChatWorkspaceScope(req.query?.archiveWorkspace);
      const archiveWorkspaceFolder = normalizeChatWorkspaceScope(req.query?.archiveWorkspaceFolder);
      const listOpts = { includeSummaries };
      /**
       * One registry read marks every chat whose task tree owns a live worktree.
       * A corrupt registry must not blank the sidebar, so the read degrades to
       * "no markers" instead of failing the whole list.
       */
      const liveWorktreeTodoIds = (() => {
        try {
          return collectLiveWorktreeTodoIds(
            Object.values(readWorktreeRegistryShared({ dataDir: ctx.dataDir }).items),
          );
        } catch {
          return new Set();
        }
      })();
      // Revalidation before any row is loaded or mapped: an unchanged list costs one
      // store-revision read and answers 304 without building or serializing the body.
      const storeRevision = await readChatsStoreRevision();
      if (storeRevision && sendNotModifiedIfFresh(req, res, chatsListEtag(req, storeRevision, liveWorktreeTodoIds))) return;
      const cacheable = Boolean(storeRevision)
        && !req.widgetAccess
        && !includeArchived
        && !includeSummaries
        && !pinnedToQuery
        && typeof res.send === 'function'
        && typeof res.type === 'function'
        && !req.app?.get('json replacer')
        && !req.app?.get('json spaces')
        && !req.app?.get('json escape');
      const key = cacheable
        ? JSON.stringify([
          storeRevision,
          [...liveWorktreeTodoIds].sort(),
          readSettingsMtimeMs(),
          isOptionalHarnessStateCommitted() ? getLoadedOptionalHarnessIds() : null,
        ])
        : '';
      if (key && sidebarBody && sidebarBody.key === key) {
        return res.type('application/json; charset=utf-8').send(sidebarBody.body);
      }
      let hasLocalTransport = false;
      /**
       * Map rows exactly as before, then append `harnessState` only to persisted
       * local transports. Built-in rows keep their existing JSON byte-for-byte
       * (same object reference) and a discovery failure degrades to a safe state
       * instead of turning the whole list into a 500.
       */
      const toClientChats = async (rows) => {
        const mapped = markWorktreeChats(mapChatsForClientList(rows, listOpts), liveWorktreeTodoIds);
        const transports = [...new Set(mapped.map((row) => row?.agentTransport))];
        if (!transports.some((value) => isPersistedLocalChatTransport(value))) return mapped;
        hasLocalTransport = true;
        let states = new Map();
        try {
          states = await resolvePersistedLocalChatStates(transports);
        } catch {
          states = new Map();
        }
        if (states.size === 0) return mapped;
        return mapped.map((row) => {
          if (!row || typeof row !== 'object') return row;
          const id = typeof row.agentTransport === 'string'
            ? row.agentTransport.trim().toLowerCase()
            : '';
          const harnessState = id ? states.get(id) : null;
          return harnessState ? { ...row, harnessState } : row;
        });
      };
      const fullIndex = !req.widgetAccess && !pinnedToQuery && includeArchived && !archiveWorkspace && !archiveWorkspaceFolder;
      // Filtering and projection never mutate stored rows. Use one view for counts, pins and the tree.
      const allChats = await peekChatsAsync();
      if (req.widgetAccess) {
        const installationChats = allChats.filter((chat) => (
          chat.widgetInstallationId === req.widgetAccess.installationId
        ));
        const visible = installationChats.filter((chat) => ctx.widgetChatListScope(chat, req.widgetAccess));
        const scopedChats = selectChatsForSidebarList(visible, { includeArchived });
        const archivedCounts = countArchivedChatsByWorkspace(visible);
        if (pinnedToQuery) {
          const linkedChat = findChatPinnedToPageUrl(includeArchived ? installationChats : installationChats.filter((chat) => !chat.archivedAt), pinnedToQuery);
          const mergedChats = linkedChat && !scopedChats.some((chat) => chat.id === linkedChat.id)
            ? [...scopedChats, linkedChat]
            : scopedChats;
          return res.json({
            ok: true,
            fullIndex: false,
            chats: await toClientChats(mergedChats),
            linkedChat: linkedChat ? (await toClientChats([linkedChat]))[0] : linkedChat,
            archivedCounts,
          });
        }
        return res.json({
          ok: true,
          fullIndex: false,
          chats: await toClientChats(scopedChats),
          archivedCounts,
        });
      }
      let chats = selectChatsForSidebarList(allChats, { includeArchived });
      if (includeArchived && (archiveWorkspace || archiveWorkspaceFolder)) {
        // Window: keep every live row across all workspaces (so the sidebar tree
        // is never pruned by the replacement reconcile) and add only the archived
        // rows of the expanded file and folder-only group. Counts stay global so closed
        // groups still show their count.
        const liveRows = selectChatsForSidebarList(allChats, { includeArchived: false });
        const seenIds = new Set(liveRows.map((chat) => chat?.id).filter(Boolean));
        const inWindow = archiveWindowFilter(req.query);
        const scopedArchived = allChats.filter((chat) => (
          chat && typeof chat === 'object' && isChatArchived(chat) && !seenIds.has(chat.id) && inWindow?.(chat)
        ));
        chats = [...liveRows, ...scopedArchived];
      }
      const response = {
        ok: true,
        fullIndex,
        chats: await toClientChats(chats),
        archivedCounts: countArchivedChatsByWorkspace(allChats),
      };
      if (!key || hasLocalTransport) return res.json(response);
      const body = Buffer.from(JSON.stringify(response));
      // A write during this request may have put newer rows under the older revision. The legacy
      // revision is a content hash and can come back, so keep the body only if it did not move.
      if (body.length <= 16 * 1024 * 1024 && await readChatsStoreRevision() === storeRevision) {
        sidebarBody = { key, body };
      }
      return res.type('application/json; charset=utf-8').send(body);
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  /**
   * SDK chat message history from Cursor Cloud (Agent.messages.list) — view rebuild.
   * Query: limit (1–500, default 200), offset (default 0).
   */
  app.get('/api/chats/:id/sdk-messages', async (req, res) => {
    try {
      const chat = await getChatByIdAsync(req.params.id);
      if (!chat) {
        return res.status(404).json({ ok: false, error: 'Chat not found' });
      }
      if (chat.agentTransport !== 'sdk') {
        return res.status(400).json({ ok: false, error: msg(req, 'chat.sdkOnly') });
      }
      const agentId = chat.sdkAgentId && String(chat.sdkAgentId).trim();
      if (!agentId) {
        return res.json({
          ok: true,
          formatted: '',
          messageCount: 0,
          note: 'No sdkAgentId yet — send the first message to create the agent.',
        });
      }
      if (!getEffectiveCursorApiKey()) {
        return res.status(503).json({
          ok: false,
          error: msg(req, 'chat.noApiKey'),
        });
      }
      const limitRaw = Number.parseInt(String(req.query?.limit || '200'), 10);
      const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 500) : 200;
      const offsetRaw = Number.parseInt(String(req.query?.offset || '0'), 10);
      const offset = Number.isFinite(offsetRaw) ? Math.max(0, offsetRaw) : 0;
      const { Agent } = await loadCursorSdk();
      let rows;
      try {
        rows = await Agent.messages.list(agentId, { limit, offset });
      } catch (err) {
        const msg =
          err && typeof err === 'object' && 'message' in err ? String(err.message) : String(err);
        return res.status(502).json({ ok: false, error: msg });
      }
      if (!Array.isArray(rows)) {
        rows = [];
      }
      const formatted = formatSdkAgentMessagesToBuffer(rows);
      return res.json({
        ok: true,
        agentId,
        messageCount: rows.length,
        formatted,
        messages: rows,
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  /**
   * Lightweight revision index for cross-device history pull sync.
   * GET /api/chats/history-revisions?ids=id1,id2
   * Omit `ids` to return revisions for every chat the caller may see (widget
   * scoped). Never dump the unscoped in-memory index — empty/overflow queries
   * used to leak other chats to widgets (431 header workaround).
   */
  app.get('/api/chats/history-revisions', async (req, res) => {
    try {
      const chatIds = (await listScopedChats(req, ctx)).map((row) => row.id);
      res.json({
        ok: true,
        revisions: getChatHistoryRevisions(chatIds),
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  /** Keep in sync with MAX_POLL_REVISIONS_BATCH in chatHistorySyncPoll.js. One poll sends every monitored id in a single POST; ~40 B per id keeps 2000 ids well under the body limit. */
  const MAX_CHAT_REVISIONS_BATCH = 2000;

  /**
   * Explicit revision index batch. POST body must list ids — empty/missing ids is 400,
   * never "every chat".
   */
  app.post(
    '/api/chats/history-revisions-batch',
    express.json({ limit: '512kb' }),
    async (req, res) => {
      try {
        const rawIds = req.body?.ids;
        if (!Array.isArray(rawIds) || rawIds.length === 0) {
          return res.status(400).json({ ok: false, error: 'ids required' });
        }
        if (rawIds.length > MAX_CHAT_REVISIONS_BATCH) {
          return res.status(400).json({ ok: false, error: 'ids batch too large' });
        }
        if (rawIds.every((id) => !String(id || '').trim())) {
          return res.status(400).json({ ok: false, error: 'ids required' });
        }
        const scopedIds = await listExplicitScopedChatIds(req, ctx, rawIds);
        return res.json({
          ok: true,
          revisions: getChatHistoryRevisions(scopedIds),
        });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message });
      }
    },
  );

  /**
   * Lightweight agent presence for the chat list (busy / waiting / attention).
   * GET /api/chats/agent-states?ids=id1,id2
   * Omit `ids` to return non-idle rows for every chat the caller may see.
   * Missing listed chat id means idle.
   */
  app.get('/api/chats/agent-states', async (req, res) => {
    try {
      await pendingDelegationWarmup();
      // Resolve visibility and presence from the same rows. An empty allowlist must stay empty.
      const chats = await listScopedChats(req, ctx);
      const rawIds = typeof req.query?.ids === 'string' ? req.query.ids.trim() : '';
      const cacheable = !req.widgetAccess && !rawIds
        && typeof res.send === 'function' && typeof res.type === 'function'
        && !req.app?.get('json replacer') && !req.app?.get('json spaces') && !req.app?.get('json escape');
      if (cacheable) {
        const { body, etag } = buildUnscopedAgentStatesHttpBody(chats);
        if (sendNotModifiedIfFresh(req, res, etag)) return;
        return res.type('application/json; charset=utf-8').send(body);
      }
      res.json({ ok: true, states: summarizeChatRunStates(undefined, { chats }) });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  /**
   * Batch history delta. POST body must list chats explicitly — missing ids is 400,
   * never "every chat" (that fallback belongs only to history-revisions).
   * Widget callers are intersected with listScopedChats / widgetAccess.
   */
  app.post(
    '/api/chats/history-batch',
    express.json({ limit: '1mb' }),
    async (req, res) => {
      try {
        const rawChats = req.body?.chats;
        if (!Array.isArray(rawChats) || rawChats.length === 0) {
          return res.status(400).json({ ok: false, error: 'chats required' });
        }
        const requestedIds = rawChats.map((row) => row?.id);
        if (requestedIds.every((id) => !String(id || '').trim())) {
          return res.status(400).json({ ok: false, error: 'chats required' });
        }
        const mark = readTimer('batch.');
        const scopedIds = await listExplicitScopedChatIds(req, ctx, requestedIds);
        mark?.('access');
        const histories = await readChatHistoryBatch(rawChats, scopedIds);
        mark?.('load');
        observeJson(res, 'batch.');
        return res.json({ ok: true, histories });
      } catch (err) {
        return sendHistoryError(res, err);
      }
    },
  );

  /**
   * Pull chat history (append-only log with server seq).
   * GET /api/chats/:id/history?since=<seq>&limit=<n>        — forward delta sync
   * GET /api/chats/:id/history?tail=<n>[&before=<seq>]      — backwards window pagination
   */
  app.get('/api/chats/:id/history', async (req, res) => {
    try {
      const chat = await getChatByIdAsync(req.params.id);
      if (!chat) return res.status(404).json({ ok: false, error: 'Chat not found' });

      return res.json(await readChatHistoryFromHttpQuery(req.params.id, req.query));
    } catch (err) {
      return sendHistoryError(res, err);
    }
  });

  /**
   * Push event batch to history log (server assigns seq, idempotent by clientSeq).
   * POST /api/chats/:id/history  body: { cursorSessionId, events: [{ rec, clientSeq? }] }
   */
  app.post(
    '/api/chats/:id/history',
    express.json({ limit: '32mb' }),
    async (req, res) => {
      try {
        const chat = await getChatByIdAsync(req.params.id);
        if (!chat) return res.status(404).json({ ok: false, error: 'Chat not found' });
        const generationError = checkExternalRestoreGeneration(ctx.restoreGate, req.body?.restoreGeneration);
        if (generationError) return res.status(generationError.status).json(generationError.body);
        const cursorSessionId = typeof req.body?.cursorSessionId === 'string' ? req.body.cursorSessionId : '';
        const events = Array.isArray(req.body?.events) ? req.body.events : [];
        const items = events
          .map((e) => (e && typeof e === 'object' ? { rec: e.rec, clientSeq: typeof e.clientSeq === 'number' ? e.clientSeq : undefined } : null))
          .filter(Boolean);
        // Browser queue identity (SQLite backend; the legacy backend ignores it): the producer namespaces the
        // client sequence numbers, `chatEpoch` pins the chat generation the queue was built against and
        // `retryToken` re-drives an earlier uncertain attempt with the SAME events.
        const callOptions = {};
        if (typeof req.body?.queueProducerId === 'string' && req.body.queueProducerId) callOptions.queueProducerId = req.body.queueProducerId;
        if (typeof req.body?.datasetGeneration === 'string' && req.body.datasetGeneration) callOptions.datasetGeneration = req.body.datasetGeneration;
        if (typeof req.body?.chatEpoch === 'string' && req.body.chatEpoch) callOptions.chatEpoch = req.body.chatEpoch;
        if (typeof req.body?.retryToken === 'string' && req.body.retryToken) callOptions.retryToken = req.body.retryToken;
        const result = await appendChatHistoryEvents(req.params.id, cursorSessionId, items, callOptions);
        if (!result.ok) return res.status(result.code === 'history_unnamespaced_input' ? 409 : 400).json(result);
        // A prompt the user typed (no `origin`: delegation, watcher and resume prompts carry one)
        // marks the chat's workspace as recently used in the new-chat modal.
        if (items.some((item) => item?.rec?.kind === 'localUser' && !item.rec.origin)) {
          void Promise.resolve().then(() => markChatReadStateAsync(chat.id, { promptAt: new Date().toISOString() })).catch(() => {});
        }
        res.json(result);
      } catch (err) {
        return sendHistoryError(res, err);
      }
    },
  );

  /**
   * Cascade delete history (also invoked from deleteChat).
   * DELETE /api/chats/:id/history
   */
  app.delete('/api/chats/:id/history', async (req, res) => {
    try {
      const chat = await getChatByIdAsync(req.params.id);
      if (!chat) return res.status(404).json({ ok: false, error: 'Chat not found' });
      const generationError = checkExternalRestoreGeneration(ctx.restoreGate, req.query?.restoreGeneration);
      if (generationError) return res.status(generationError.status).json(generationError.body);
      const deleteOptions = {};
      if (typeof req.query?.retryToken === 'string' && req.query.retryToken) deleteOptions.retryToken = req.query.retryToken;
      if (typeof req.query?.datasetGeneration === 'string' && req.query.datasetGeneration) deleteOptions.datasetGeneration = req.query.datasetGeneration;
      await deleteChatHistory(req.params.id, Object.keys(deleteOptions).length > 0 ? deleteOptions : undefined);
      res.json({ ok: true });
    } catch (err) {
      return sendHistoryError(res, err);
    }
  });

  /**
   * Debug status parser for a chat:
   * - returns last tail of active agent session buffer
   * - returns parseTerminalInteraction + resolveTerminalState result
   */
  app.get('/api/chats/:id/status-tail', async (req, res) => {
    try {
      const chat = await getChatByIdAsync(req.params.id);
      if (!chat) return res.status(404).json({ ok: false, error: 'Chat not found' });
      if (chat.agentTransport === 'sdk' || builtinProviderForChat(chat)?.historyStatusTail === true) {
        const limitRaw = Number.parseInt(String(req.query?.limit || '4000'), 10);
        const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 200), 32000) : 4000;
        return res.json({
          ok: true,
          chatId: chat.id,
          cursorSessionId: chat.cursorSessionId || '',
          transport: chat.agentTransport || 'sdk',
          hasActiveSession: false,
          limit,
          tail: '',
          parsed: null,
          state: null,
          note: 'Harness chat — PTY terminal state does not apply; events arrive over WebSocket.',
        });
      }
      if (rawHarnessTransportKind(chat.agentTransport) === 'local') {
        const limitRaw = Number.parseInt(String(req.query?.limit || '4000'), 10);
        const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 200), 32000) : 4000;
        let harnessState = null;
        try {
          harnessState = await resolvePersistedLocalChatState(chat.agentTransport);
        } catch {
          harnessState = null;
        }
        return res.json({
          ok: true,
          chatId: chat.id,
          cursorSessionId: chat.cursorSessionId || '',
          transport: chat.agentTransport || 'sdk',
          hasActiveSession: false,
          limit,
          tail: '',
          parsed: null,
          state: null,
          harnessState,
          note: 'Harness chat — PTY terminal state does not apply; events arrive over WebSocket.',
        });
      }
      const cursorSessionId = chat.cursorSessionId || '';
      if (!cursorSessionId) {
        return res.status(400).json({ ok: false, error: msg(req, 'chat.noCursorSessionId') });
      }
      const session = ctx.agentSessions.get(cursorSessionId);
      const limitRaw = Number.parseInt(String(req.query?.limit || '4000'), 10);
      const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 200), 32000) : 4000;
      if (!session || typeof session.buffer !== 'string') {
        return res.json({
          ok: true,
          chatId: chat.id,
          cursorSessionId,
          hasActiveSession: false,
          limit,
          tail: '',
        });
      }
      const tail = session.buffer.slice(-limit);
      const parsed = parseTerminalInteraction(tail);
      const state = resolveTerminalState(parsed, 'connected', 'idle', false);
      return res.json({
        ok: true,
        chatId: chat.id,
        cursorSessionId,
        hasActiveSession: true,
        limit,
        tail,
        parsed,
        state,
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.get('/api/chats/:id/diag', async (req, res) => {
    try {
      const chat = await getChatByIdAsync(req.params.id);
      if (!chat) return res.status(404).json({ ok: false, error: 'Chat not found' });
      const cursorSessionId = chat.cursorSessionId || '';
      const chatProvider = builtinProviderForChat(chat);
      /** @type {Record<string, any>} */
      const room = !cursorSessionId
        ? null
        : chat.agentTransport === 'sdk'
          ? getSdkRoomDiag(cursorSessionId)
          : chatProvider
            ? chatProvider.room.getDiag(cursorSessionId)
            : null;
      /** @type {Record<string, any> | null} */
      const historyStats = await collectChatHistoryContextStats(chat.id);
      const localStoreStats = await collectSdkLocalStoreStats(cursorSessionId);
      /** @type {Record<string, any>} */
      const codexContext = chat.agentTransport === 'codex' && chat.codexThreadId
        ? readCodexContextUsage({ homeDir: codexContextHome(chat), threadId: chat.codexThreadId, model: chat.model || '' }) ?? historyStats?.lastContextUsage ?? null
        : null;
      // Prefer Antigravity's native per-step transcript when present, falling back to chat history.
      /** @type {Record<string, any> | null} */
      const antigravityContext = chat.agentTransport === 'antigravity'
        ? (chat.antigravitySessionId && typeof chatProvider?.room?.readContextUsage === 'function'
            ? chatProvider.room.readContextUsage({
                sessionId: chat.antigravitySessionId,
                model: chat.model || '',
                contextWindowTokens: room?.contextWindowTokens ?? historyStats?.lastContextUsage?.contextWindowTokens ?? null,
              })
            : null)
          ?? historyStats?.lastContextUsage
          ?? null
        : null;
      /** @type {Record<string, any> | null} */
      const measuredContext = codexContext || antigravityContext;
      const contextPressure = buildContextPressureAssessment({
        modelId: chat.model || room?.modelId,
        lastUsageInputTokens: resolveLiveContextUsageInputTokens({
          chat,
          room,
          historyStats,
        }),
        maxUsageInputTokens:
          historyStats?.maxEffectiveUsageInputTokens ?? historyStats?.maxUsageInputTokens,
        rawLastUsageInputTokens: historyStats?.lastUsageInputTokens ?? room?.lastUsageInputTokens,
        rawMaxUsageInputTokens: historyStats?.maxUsageInputTokens,
        localStoreTotalBytes: localStoreStats?.totalBytes,
        headSeq: historyStats?.headSeq,
        ...(chat.agentTransport === 'codex' || antigravityContext ? {
          modelId: measuredContext?.model || chat.model,
          contextWindowTokens: measuredContext?.contextWindowTokens,
          lastUsageInputTokens: measuredContext?.usage?.totalTokens,
          maxUsageInputTokens: null,
          rawLastUsageInputTokens: measuredContext?.usage?.inputTokens,
          rawMaxUsageInputTokens: null,
        } : {}),
      });
      const modelAudit = {
        requestedModelId: room?.requestedModelId || chat.model || null,
        effectiveModelId: room?.effectiveModelId || room?.modelId || chat.model || null,
        strictModelRequested: room?.strictModelRequested === true,
        strictModelActive: room?.strictModelActive === true,
        lastModelFallback:
          room?.lastModelFallback && typeof room.lastModelFallback === 'object'
            ? room.lastModelFallback
            : null,
      };
      const runOutcome = {
        lastRunId: room?.lastRunId || null,
        lastRunStatus: room?.lastRunStatus || null,
        lastRunStatusNormalized: room?.lastRunStatusNormalized || null,
        lastErrorCode: room?.lastErrorCode || null,
        lastErrorMessage: room?.lastErrorMessage || null,
      };
      return res.json({
        ok: true,
        chatId: chat.id,
        cursorSessionId,
        sdkAgentId: chat.sdkAgentId || null,
        model: chat.model || null,
        sdkMode: chat.sdkMode || null,
        transport: chat.agentTransport || 'sdk',
        room,
        modelAudit,
        runOutcome,
        contextStats: {
          codex: codexContext,
          antigravity: antigravityContext,
          history: historyStats,
          localStore: localStoreStats,
          pressure: contextPressure,
        },
        serverTime: Date.now(),
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/chats/:id/sdk-probe', async (req, res) => {
    try {
      const chat = await getChatByIdAsync(req.params.id);
      if (!chat) return res.status(404).json({ ok: false, error: 'Chat not found' });
      if (chat.agentTransport !== 'sdk') {
        return res.status(400).json({ ok: false, error: 'SDK probe is available only for SDK chats' });
      }
      if (!getEffectiveCursorApiKey()) {
        return res.status(503).json({
          ok: false,
          error: 'Missing API key (CURSOR_API_KEY or Settings → Cursor API).',
        });
      }
      const cwd = resolveExecutionFolderForChat(chat, ctx.workspaceDirForAgent);
      if (!cwd) {
        return res.status(400).json({ ok: false, error: 'Missing workspace folder for SDK probe' });
      }
      const timeoutRaw = Number.parseInt(String(req.body?.timeoutMs || '120000'), 10);
      const timeoutMs = Number.isFinite(timeoutRaw) ? Math.min(Math.max(timeoutRaw, 10000), 180000) : 120000;
      const includeCreateProbe = req.body?.includeCreate !== false;
      const probe = await runSdkChatProbe(chat, {
        cwd,
        includeCreateProbe,
        probePrompt: typeof req.body?.prompt === 'string' ? req.body.prompt : undefined,
        timeoutMs,
      });
      return res.json({ ok: true, probe });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/chats/:id/dispose-sdk-room', async (req, res) => {
    try {
      const chat = await getChatByIdAsync(req.params.id);
      if (!chat) return res.status(404).json({ ok: false, error: 'Chat not found' });
      if (chat.agentTransport !== 'sdk' || !chat.cursorSessionId) {
        if (rawHarnessTransportKind(chat.agentTransport) === 'local' && chat.cursorSessionId) {
          disposeLocalHarnessSession(chat.agentTransport, chat.cursorSessionId);
          return res.json({ ok: true, chatId: chat.id, cursorSessionId: chat.cursorSessionId });
        }
        const chatProvider = builtinProviderForChat(chat);
        if (chatProvider && chat.cursorSessionId) {
          chatProvider.room.dispose(chat.cursorSessionId);
          return res.json({ ok: true, chatId: chat.id, cursorSessionId: chat.cursorSessionId });
        }
        return res.status(400).json({ ok: false, error: 'Not an SDK chat' });
      }
      disposeSdkRoom(chat.cursorSessionId);
      return res.json({ ok: true, chatId: chat.id, cursorSessionId: chat.cursorSessionId });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/chats', async (req, res) => {
    if (req.body?.operationId === undefined) return handleCreateChat(req, res);
    try {
      boundAppPointers(req);
      // The handler writes to a buffer so concurrent duplicates wait for the whole operation.
      const capture = () => {
        const result = { status: 200, body: /** @type {Record<string, any>} */ ({}) };
        const sink = {
          status(code) { result.status = code; return sink; },
          json(body) { result.body = body; return result; },
        };
        return { result, sink };
      };
      const result = await runChatOperation({
        req,
        kind: 'create_chat',
        chatId: randomUUID(),
        hasMessage: typeof req.body.initialMessage === 'string' && !!req.body.initialMessage.trim(),
        replay: async (record) => {
          const { result: out, sink } = capture();
          await respondCreateOperation(req, sink, record, await getChatByIdAsync(record.chatId), true);
          return out;
        },
        execute: async (record) => {
          const { result: out, sink } = capture();
          const existing = record.state === 'chat_created' ? await getChatByIdAsync(record.chatId) : null;
          if (record.state === 'chat_created' && !existing) {
            // The chat was created and later removed: never create it again.
            const gone = updateChatOperation(record.principal, record.operationId, {
              state: 'rejected', errorCode: 'chat_not_found',
            });
            await respondCreateOperation(req, sink, gone, null, true);
          } else if (existing) {
            await respondCreateOperation(req, sink, record, existing, true);
          } else {
            await handleCreateChat(req, sink, record);
          }
          return out;
        },
      });
      return res.status(result.status).json(result.body);
    } catch (err) {
      return sendOperationError(res, err);
    }
  });

  /**
   * Chat creation. `op` is the durable operation record when the client sent an
   * `operationId`; without it the behaviour is unchanged.
   */
  async function handleCreateChat(req, res, op = null) {
    try {
      const workspaceScope = resolveWorkspaceScope({
        workspaceId: req.widgetAccess?.workspaceId || req.body?.workspaceId,
        workspaceFile: req.widgetAccess?.workspaceFile || req.body?.workspaceFile,
        workspaceFolder: req.widgetAccess?.workspaceFolder || req.body?.workspaceFolder,
      }, loadSettings());
      if (!workspaceScope.ok && workspaceScope.code !== 'workspace-scope-required') {
        return res.status(400).json({ ok: false, error: workspaceScope.code, code: workspaceScope.code });
      }
      /** @type {Record<string, any>} */
      const createHarness = await classifyCreateHarness(req.body?.agentTransport);
      if (!createHarness.ok) {
        return res.status(createHarness.status || 400).json({
          ok: false,
          error: createHarness.error,
          code: createHarness.code,
        });
      }
      const agentTransport = createHarness.harness;
      // Resolve and validate the same account before readiness and persistence.
      const selectedProfile = explicitProfileSelection(req.body);
      if (selectedProfile && (req.widgetAccess || req.mcpIntegration)) return res.status(403).json({ ok: false, error: 'Forbidden' });
      let profilePin = null;
      if (selectedProfile || isIntegrationProfilesEnabled()) {
        if (!selectedProfile) ensureLegacyProfile(agentTransport);
        const profileId = selectedProfile?.id || loadProfileRegistry().defaults[agentTransport];
        profilePin = resolveSelectedProfilePin({ harness: agentTransport, profileId, generation: selectedProfile?.generation });
      }

      if (createHarness.source === 'local') {
        // The guard already loaded and verified the local plugin's entry
        // contract and hostMin; no vendor credential applies to it.
      } else if (getBuiltinHarnessProvider(agentTransport)) {
        const notReady = await getBuiltinHarnessProvider(agentTransport)?.checkCreateReady({
          credentialProfile: profilePin,
          deferRuntimeHealth: req.body?.deferRuntimeHealth === true && !req.body?.initialMessage
            && !req.widgetAccess && !req.mcpIntegration,
          resolveWorkspaceFolder: () => {
            const scope = resolveWorkspaceScope({
              workspaceId: req.widgetAccess?.workspaceId || req.body?.workspaceId,
              workspaceFile: req.widgetAccess?.workspaceFile || req.body?.workspaceFile,
              workspaceFolder: req.widgetAccess?.workspaceFolder || req.body?.workspaceFolder,
            }, loadSettings());
            const workspaceFile = scope.ok ? scope.workspaceFile : null;
            return req.widgetAccess?.workspaceFolder
              || (req.body && req.body.workspaceFolder)
              || (workspaceFile ? ctx.workspaceDirForAgent(workspaceFile) : null);
          },
        });
        if (notReady) return res.status(503).json({ ok: false, error: notReady });
      } else if (!getEffectiveCursorApiKey()) {
        return res.status(503).json({
          ok: false,
          error:
            'SDK chat requires an API key: set CURSOR_API_KEY or save it in Settings → Harness. Or create an OpenCode / OpenRouter chat instead.',
        });
      }
      const workspaceFile = workspaceScope.ok ? workspaceScope.workspaceFile : null;
      const workspaceFolder = req.widgetAccess?.workspaceFolder
        || (req.body && req.body.workspaceFolder)
        || null;
      const model = resolveTodoStartModel(
        agentTransport,
        req.widgetAccess?.model || (req.body && req.body.model),
        ctx.agentModel,
      );
      const requestedPinnedUrl = req.body && typeof req.body.widgetPinnedUrl === 'string'
        ? req.body.widgetPinnedUrl.trim()
        : '';
      const forceNewPinnedChat = req.body?.forceNewPinnedChat === true;
      if (requestedPinnedUrl && !forceNewPinnedChat) {
        const existingPinnedChat = (await loadChatsAsync()).find((chat) => {
          if (req.widgetAccess && chat.widgetInstallationId !== req.widgetAccess.installationId) return false;
          if (chat.archivedAt) return false;
          const pinnedUrl = typeof chat.widgetPinnedUrl === 'string' ? chat.widgetPinnedUrl.trim() : '';
          return pinnedUrl && isSamePageUrl(pinnedUrl, requestedPinnedUrl);
        });
        if (existingPinnedChat) {
          if (op) {
            // Reuse never sends the first message, so the record must not claim it did.
            const settled = updateChatOperation(op.principal, op.operationId, {
              state: op.hasMessage ? 'rejected' : 'accepted',
              errorCode: op.hasMessage ? 'initial_message_not_sent' : '',
              chatId: existingPinnedChat.id,
              reused: true,
            });
            return await respondCreateOperation(req, res, settled, existingPinnedChat, false);
          }
          return res.json({ ok: true, chat: existingPinnedChat, reused: true });
        }
      }
      const sessionKey = randomUUID();
      // Both storage backends already have the count when inserting the row.
      const providerLabel = createHarness.source === 'local'
        ? createHarness.label || 'Local'
        : getBuiltinHarnessProvider(agentTransport)?.chatTitlePrefix ?? 'SDK';
      const sdkMode = req.body && req.body.sdkMode;
      // A chat may join a live task worktree. The client only names the
      // root todo; the execution folder always comes from the registry.
      const worktreeTodoId = String(req.body?.worktreeTodoId || '').trim();
      const worktreeExtras = {};
      if (worktreeTodoId) {
        const record = getWorktreeRecord(worktreeTodoId, { dataDir: ctx.dataDir });
        if (!record || !isWorktreeRecordLive(record) || !record.worktreePath) {
          return res.status(400).json({ ok: false, error: 'The worktree is no longer available.' });
        }
        const recordFolder = path.resolve(String(record.workspaceFolder || ''));
        if (workspaceFolder && path.resolve(String(workspaceFolder)) !== recordFolder) {
          return res.status(400).json({
            ok: false,
            error: 'The worktree belongs to a different workspace folder.',
          });
        }
        worktreeExtras.executionFolder = record.worktreePath;
        worktreeExtras.todoId = record.todoId;
      }
      const requestedModuleId = typeof req.body?.moduleId === 'string' ? req.body.moduleId.trim() : '';
      if (requestedModuleId && !MODULE_ID_RE.test(requestedModuleId)) {
        return res.status(400).json({ ok: false, error: 'Invalid moduleId.' });
      }
      const newChat = await addChatAsync(sessionKey, req.body?.title, workspaceFile, workspaceFolder, model || undefined, {
        defaultTitlePrefix: `${providerLabel} chat`,
        ...(profilePin || {}),
        ...worktreeExtras,
        ...(workspaceScope.ok && workspaceScope.workspaceId ? { workspaceId: workspaceScope.workspaceId } : {}),
        ...(requestedModuleId ? { moduleId: requestedModuleId } : {}),
        agentTransport,
        localHarnessTransport: createHarness.source === 'local',
        sdkMode,
        sdkUiMode: req.body && req.body.sdkUiMode,
        widgetInstallationId: req.widgetAccess?.installationId,
        widgetPageSessionId: req.widgetAccess?.pageSessionId,
        // The ID reserved by the operation makes a repeated create return the same row.
        ...(op ? { id: op.chatId } : {}),
      });
      let createdChat = newChat;
      if (requestedPinnedUrl) {
        createdChat = (await updateChatAsync(newChat.id, { widgetPinnedUrl: requestedPinnedUrl })) || newChat;
      }
      if (op) {
        op = updateChatOperation(op.principal, op.operationId, { state: op.hasMessage ? 'chat_created' : 'accepted', errorCode: '' });
      }
      const sourceChatId = typeof req.body?.sourceChatId === 'string' ? req.body.sourceChatId.trim() : '';
      if (sourceChatId && sourceChatId !== createdChat.id) {
        const sourceChat = await getChatByIdAsync(sourceChatId);
        const sameWidget = !req.widgetAccess || sourceChat?.widgetInstallationId === req.widgetAccess.installationId;
        if (sourceChat && sameWidget) {
          await appendRelatedChatHistoryLinks({
            parentChat: sourceChat,
            childChat: createdChat,
            reason: 'source-ref',
          });
        }
      }
      // Optional first message: the run starts server-side, so the chat works even when the
      // client never opens its pane ("create in background"). A start failure never undoes
      // the created chat; the client decides how to fall back.
      const initialMessage = typeof req.body?.initialMessage === 'string' ? req.body.initialMessage.trim() : '';
      if (initialMessage && op) return await respondCreateOperation(req, res, op, createdChat, false);
      if (initialMessage && !req.widgetAccess) {
        const displayText = typeof req.body?.initialDisplayText === 'string' && req.body.initialDisplayText.trim()
          ? req.body.initialDisplayText.trim()
          : initialMessage;
        try {
          const started = await startChatRun({
            chatId: createdChat.id,
            prompt: initialMessage,
            displayText,
            mode: createdChat.sdkMode || 'agent',
            requestId: `newchat:${createdChat.id}`,
          });
          return res.json({ ok: true, chat: createdChat, initialRun: { started: true, runId: started.runId } });
        } catch (err) {
          return res.json({
            ok: true,
            chat: createdChat,
            initialRun: { started: false, code: err?.code || 'start_failed', error: err?.message || String(err) },
          });
        }
      }
      return res.json({ ok: true, chat: createdChat, ...(op ? { operation: toPublicOperation(op) } : {}) });
    } catch (err) {
      if (op?.state === 'pending' && isPermanentRefusal(String(err?.code || ''))) {
        const refused = updateChatOperation(op.principal, op.operationId, { state: 'rejected', errorCode: err.code });
        return await respondCreateOperation(req, res, refused, null, false);
      }
      if (/^(profile_|integration_profiles_)/.test(String(err?.code || ''))) return res.status(409).json({ ok: false, code: err.code, error: 'The credential profile is not available.' });
      res.status(500).json({ ok: false, error: err.message });
    }
  }

  /** Answers a create operation whose chat exists, sending the first message if still outstanding. */
  async function respondCreateOperation(req, res, record, chat, replayed) {
    let settled = record;
    if (settled.state === 'chat_created' && chat) {
      const initialMessage = String(req.body?.initialMessage || '').trim();
      settled = await sendOperationMessage(settled, {
        prompt: initialMessage,
        displayText: typeof req.body?.initialDisplayText === 'string' ? req.body.initialDisplayText.trim() : '',
        mode: chat.sdkMode || 'agent',
      });
    }
    if (chat) await keepAppPointers(req, settled);
    if (settled.state === 'rejected' && !chat) {
      return res.status(refusalStatus(settled.errorCode)).json({
        ok: false,
        code: settled.errorCode,
        error: 'The chat was not created.',
        replayed,
        operation: toPublicOperation(settled),
      });
    }
    let initialRun;
    if (settled.hasMessage) {
      initialRun = settled.state === 'accepted'
        ? { started: true, runId: settled.runId }
        : { started: false, code: settled.state === 'needs_review' ? 'needs_review' : settled.errorCode || 'start_failed' };
    }
    return res.json({
      ok: true,
      chat: chat || null,
      ...(initialRun ? { initialRun } : {}),
      ...(settled.reused ? { reused: true } : {}),
      replayed,
      operation: toPublicOperation(settled),
    });
  }

  registerChatOperationRoutes(app);

  app.post('/api/chats/:id/fork', async (req, res) => {
    let chat = null;
    try {
      const parentChat = (await getChatByIdAsync(req.params.id));
      if (!parentChat) return res.status(404).json({ ok: false, error: 'Chat not found' });
      // Local harness plugins have no fork/resume contract in this slice. Reject
      // explicitly instead of silently normalizing the id down to the SDK.
      if (
        rawHarnessTransportKind(parentChat.agentTransport) === 'local'
        || rawHarnessTransportKind(req.body?.agentTransport) === 'local'
      ) {
        return res.status(400).json({
          ok: false,
          error: 'Forking a local harness chat is not supported',
          code: 'local_harness_fork_unsupported',
        });
      }
      // Explicit account change: a new chat pinned to the chosen account. The source chat and its
      // native session are untouched; the fork starts a fresh native session under the new account.
      const forkProfile = explicitProfileSelection(req.body);
      let profilePin = null;
      if (forkProfile) {
        if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'Forbidden' });
        const forkHarness = typeof req.body?.agentTransport === 'string' && req.body.agentTransport.trim()
          ? req.body.agentTransport : parentChat.agentTransport;
        profilePin = resolveSelectedProfilePin({ harness: normalizeAgentTransport(forkHarness), profileId: forkProfile.id, generation: forkProfile.generation });
      }
      const forked = await executeConversationFork({
        parentChat,
        profilePin,
        message: typeof req.body?.message === 'string' ? req.body.message : '',
        analyze: req.body?.analyze === true,
        mode: req.body?.mode,
        sourceText: typeof req.body?.sourceText === 'string' ? req.body.sourceText : '',
        upToCreatedAt: typeof req.body?.upToCreatedAt === 'string' ? req.body.upToCreatedAt : '',
        workspaceFile: typeof req.body?.workspaceFile === 'string' ? req.body.workspaceFile : '',
        workspaceFolder: typeof req.body?.workspaceFolder === 'string' ? req.body.workspaceFolder : '',
        title: typeof req.body?.title === 'string' ? req.body.title : '',
        model: typeof req.body?.model === 'string' ? req.body.model : '',
        agentTransport: typeof req.body?.agentTransport === 'string' ? req.body.agentTransport : '',
        copyFailedMessage: msg(req, 'chat.forkCopyHistoryFailed'),
      });
      chat = forked.chat;
      return res.json({
        ok: true,
        chat: forked.chat,
        initialPrompt: forked.initialPrompt,
      });
    } catch (err) {
      if (/^(profile_|integration_profiles_)/.test(String(err?.code || ''))) return res.status(409).json({ ok: false, code: err.code, error: 'The credential profile is not available.' });
      if (err instanceof ConversationForkError) {
        return res.status(err.status).json({ ok: false, error: err.message, code: err.code });
      }
      if (chat?.id) {
        try {
          await deleteChatAsync(chat.id);
        } catch (_) {}
      }
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Opt-in "New chat with summary": one cheap-model call, only on explicit click. A summary
  // failure still creates a plain reference chat and reports `summaryFallback` for the UI.
  app.post('/api/chats/:id/fork-with-summary', async (req, res) => {
    try {
      if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'Forbidden' });
      const parentChat = (await getChatByIdAsync(req.params.id));
      if (!parentChat) return res.status(404).json({ ok: false, error: 'Chat not found' });
      if (rawHarnessTransportKind(parentChat.agentTransport) === 'local') {
        return res.status(400).json({
          ok: false,
          error: 'Forking a local harness chat is not supported',
          code: 'local_harness_fork_unsupported',
        });
      }
      const body = req.body || {};
      const str = (value) => (typeof value === 'string' ? value : '');
      const forked = await executeSummaryFork({
        parentChat,
        message: str(body.message),
        fork: {
          workspaceFile: str(body.workspaceFile),
          workspaceFolder: str(body.workspaceFolder),
          title: str(body.title),
          model: str(body.model),
          agentTransport: str(body.agentTransport),
          copyFailedMessage: msg(req, 'chat.forkCopyHistoryFailed'),
        },
        deps: {
          checkGate: createProductionGate(buildChatCacheViewAsync, ctx.dataDir),
          ...(ctx.summaryForkDeps || {}),
        },
      });
      return res.json({
        ok: true,
        chat: forked.chat,
        initialPrompt: forked.initialPrompt,
        summarized: forked.summarized,
        summaryFallback: forked.summaryFallback,
      });
    } catch (err) {
      if (err instanceof ConversationForkError) {
        return res.status(err.status).json({ ok: false, error: err.message, code: err.code });
      }
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // One-off backfill for placeholder titles. Dry-run is the default; writing needs apply === true
  // in the JSON body (a query string / truthy string is not enough).
  app.post('/api/chats/backfill-titles', async (req, res) => {
    try {
      const body = req.body || {};
      const report = await runChatTitleBackfill({
        apply: body.apply === true,
        propose: body.propose === true,
        limit: body.limit,
      });
      res.json({ ok: true, ...report });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.get('/api/chats/:id/title-history', async (req, res) => {
    /** @type {Record<string, any>} */
    const chat = (await readChatCatalog()).get(req.params.id);
    if (!chat) return res.status(404).json({ ok: false, error: 'Chat not found' });
    res.json({
      ok: true,
      chatId: chat.id,
      title: chat.title || '',
      titleSource: chat.titleSource || '',
      history: getChatTitleHistory(chat.id),
    });
  });

  // Explicit regenerate: force bypasses the manual lock, the throttle and the 'off' mode.
  app.post('/api/chats/:id/regenerate-title', async (req, res) => {
    try {
      const chat = (await getChatByIdAsync(req.params.id));
      if (!chat) return res.status(404).json({ ok: false, error: 'Chat not found' });
      const result = await getChatTitleService().requestTitle(chat.id, {
        reason: 'regenerate',
        force: true,
      });
      const current = (await getChatByIdAsync(chat.id)) || chat;
      const payload = { ok: result.status === 'applied', ...result, chat: current };
      if (result.status === 'applied') return res.json(payload);
      const httpStatus = result.reason === 'no_generator' ? 503 : (result.status === 'error' ? 502 : 200);
      return res.status(httpStatus).json(payload);
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Agent-set title (MCP chat_set_title): same sanitizer/CAS/lock as the server generator.
  app.post('/api/chats/:id/agent-title', async (req, res) => {
    try {
      const result = await applyAgentTitle(req.params.id, req.body?.title);
      const status = result.reason === 'not_found' ? 404 : 200;
      return res.status(status).json(result);
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/chats/:id/title-lock', async (req, res) => {
    const chat = await setChatTitleLockedAsync(req.params.id, req.body?.locked === true);
    if (!chat) return res.status(404).json({ ok: false, error: 'Chat not found' });
    res.json({ ok: true, chat });
  });

  app.patch('/api/chats/:id', async (req, res) => {
    try {
      const body = { ...(req.body || {}) };
      delete body.sdkAgentId;
      // Title provenance is decided by the server only (a PATCH title is always 'manual').
      delete body.titleSource;
      delete body.titleHistory;
      delete body.titleRev;
      // The execution folder is resolved server-side from the authorized
      // chat/TODO context; a client must not set an arbitrary runner cwd.
      delete body.executionFolder;
      delete body.credentialProfileId;
      delete body.credentialProfileGeneration;
      delete body.credentialProfileMap;
      delete body.credentialProfileMigration;
      delete body.localHarnessTransport;
      // Pointers come only with an accepted message.
      delete body.addAppPointers;
      if (Object.prototype.hasOwnProperty.call(body, 'moduleId')) {
        const nextModuleId = body.moduleId == null ? '' : String(body.moduleId).trim();
        if (nextModuleId && !MODULE_ID_RE.test(nextModuleId)) {
          return res.status(400).json({ ok: false, error: 'Invalid moduleId.' });
        }
        body.moduleId = nextModuleId || null;
      }
      if (Object.prototype.hasOwnProperty.call(body, 'archived')) {
        body.archived = body.archived === true;
      }
      // The operator owner thread is pinned: refused before any write, whatever the caller.
      if (body.archived === true && (await getChatByIdAsync(req.params.id))?.operatorChat === true) {
        return res.status(409).json({ ok: false, error: 'The operator thread is pinned and cannot be archived.', code: 'operator_chat_pinned' });
      }
      const chat = await updateChatAsync(req.params.id, body);
      if (!chat) return res.status(404).json({ ok: false, error: 'Chat not found' });
      if (body.archived === true) await clearTodoActiveStartForChat(chat);
      if (Object.prototype.hasOwnProperty.call(body, 'archived') && Boolean(chat.archivedAt) === body.archived) {
        void publishChatLifecycleNotification({
          chatId: chat.id,
          chatTitle: chat.title,
          action: body.archived ? 'archived' : 'restored',
        }).catch(() => {});
      }
      if (Object.prototype.hasOwnProperty.call(body, 'forkParentChatId')) {
        const parentId = String(chat.forkParentChatId || '').trim();
        const parent = parentId ? (await getChatByIdAsync(parentId)) : null;
        if (parent) {
          await appendRelatedChatHistoryLinks({
            parentChat: parent,
            childChat: chat,
            reason: 'nested',
          });
        }
      }
      if (typeof body.model === 'string' && chat.cursorSessionId) {
        if (chat.agentTransport === 'sdk') {
          syncSdkRoomModelFromChat(chat.cursorSessionId, body.model);
        } else {
          builtinProviderForChat(chat)?.room.syncModel?.(chat.cursorSessionId, body.model);
        }
      }
      res.json({ ok: true, chat });
    } catch (err) {
      const message = String(err?.message || '');
      if (err?.code === 'parent_archived') {
        return res.status(409).json({ ok: false, error: message, code: err.code });
      }
      if (err?.code === 'operator_chat_pinned') {
        return res.status(409).json({ ok: false, error: message, code: 'operator_chat_pinned' });
      }
      if (err?.code === 'CHAT_ARCHIVE_BUSY') {
        return res.status(409).json({
          ok: false,
          error: message,
          code: 'CHAT_ARCHIVE_BUSY',
          chatId: String(err.chatId || ''),
        });
      }
      if (
        message === 'Chat cannot be nested under itself' ||
        message === 'Parent chat not found' ||
        message === 'Cannot nest a chat under its descendant'
      ) {
        return res.status(400).json({ ok: false, error: message });
      }
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.get('/api/chats/:id/module-context', async (req, res) => {
    try {
      const chat = await getChatByIdAsync(req.params.id);
      if (!chat) return res.status(404).json({ ok: false, error: 'Chat not found' });
      const moduleService = createProjectModuleService({ dataDir: ctx.dataDir });
      const explicitModuleId = typeof req.query?.moduleId === 'string' ? req.query.moduleId.trim() : undefined;
      const resolved = moduleService.resolveForChat({ chat, explicitModuleId });
      res.json(resolved);
    } catch (err) {
      const status = Number(err?.status) || 500;
      res.status(status).json({ ok: false, error: err?.code || err?.message || 'moduleContextError' });
    }
  });

  // Marks the chat's latest finished run as read (sidebar "finished" check turns grey).
  // `opened: true` also stamps a chat with nothing unread, because opening it restarts
  // the auto-archive idle window; the floor keeps quick chat switching off the store.
  app.post('/api/chats/:id/seen', async (req, res) => {
    /** @type {Record<string, any>} */
    const chat = (await readChatCatalog()).get(req.params.id);
    if (!chat) return res.status(404).json({ ok: false, error: 'Chat not found' });
    const finishedAt = String(chat.lastFinishedAt || '');
    const seenAt = String(chat.lastSeenAt || '');
    const unread = Boolean(finishedAt) && !(seenAt && seenAt >= finishedAt);
    const openStampDue = req.body?.opened === true
      && !(Date.now() - Date.parse(seenAt) < CHAT_OPEN_STAMP_MIN_MS);
    // Nothing to record: skip the write and the broadcast.
    if (!unread && !openStampDue) {
      return res.json({ ok: true, lastFinishedAt: finishedAt, lastSeenAt: seenAt });
    }
    const next = await markChatReadStateAsync(chat.id, { seenAt: new Date().toISOString() });
    res.json({
      ok: true,
      lastFinishedAt: next?.lastFinishedAt || finishedAt,
      lastSeenAt: next?.lastSeenAt || seenAt,
    });
  });

  // "Postpone auto-archive" from the chat banner: restarts the idle window now. It is a
  // read-mark write, so `updatedAt` (list paging order) stays as it is.
  app.post('/api/chats/:id/archive-postpone', async (req, res) => {
    /** @type {Record<string, any>} */
    const chat = (await readChatCatalog()).get(req.params.id);
    if (!chat) return res.status(404).json({ ok: false, error: 'Chat not found' });
    if (chat.archived === true || String(chat.archivedAt || '').trim()) {
      return res.status(409).json({ ok: false, code: 'chat_archived', error: 'Chat is already archived' });
    }
    const next = await markChatReadStateAsync(chat.id, { archivePostponedAt: new Date().toISOString() });
    res.json({ ok: true, autoArchivePostponedAt: String(next?.autoArchivePostponedAt || chat.autoArchivePostponedAt || '') });
  });

  app.post('/api/chats/:id/reset-sdk-context', async (req, res) => {
    try {
      const current = await getChatByIdAsync(req.params.id);
      if (!current) return res.status(404).json({ ok: false, error: 'Chat not found' });
      if (current.agentTransport !== 'sdk') {
        return res.status(400).json({ ok: false, error: 'Reset context is available only for SDK chats' });
      }
      // Automatic compression must never cut into a live run; manual reset keeps its force semantics.
      if (req.body?.auto === true && current.cursorSessionId) {
        const diag = getSdkRoomDiag(current.cursorSessionId);
        if (diag && diag.busy) {
          return res.status(409).json({ ok: false, code: 'run_active', error: 'A run is active; context reset deferred' });
        }
      }
      // Rotate first (single atomic save; chat history is keyed by chat id and untouched), then dispose
      // the old room: if the rotation throws, the old session and history are still intact.
      const chat = await rotateChatSdkSessionAsync(req.params.id);
      if (!chat) return res.status(404).json({ ok: false, error: 'Chat not found' });
      if (current.cursorSessionId) {
        disposeSdkRoom(current.cursorSessionId);
      }
      return res.json({ ok: true, chat });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/chats/:id/sync-todo-plan', async (req, res) => {
    try {
      const chat = await getChatByIdAsync(req.params.id);
      if (!chat) return res.status(404).json({ ok: false, error: 'Chat not found' });
      const cwd = resolveSdkCwdForChat(chat, ctx.workspaceDirForAgent);
      if (!cwd) {
        return res.status(400).json({ ok: false, error: 'Missing workspace folder for Todo sync' });
      }
      const approved = req.body?.approved === true;
      const synced = await syncTodoAfterSdkRunFinished({
        dataDir: ctx.dataDir,
        chatId: chat.id,
        sdkMode: 'plan',
        approvedAt: approved ? new Date().toISOString() : null,
        room: {
          cwd,
          chatId: chat.id,
          chatTitle: chat.title || chat.id,
        },
      });
      if (!synced) {
        return res.status(422).json({ ok: false, error: 'No plan content found in chat history' });
      }
      const refreshed = (await getChatByIdAsync(chat.id)) || chat;
      const todoId = typeof refreshed.todoId === 'string' ? refreshed.todoId.trim() : '';
      const todo = todoId ? await getTodoById(ctx.dataDir, cwd, todoId) : null;
      return res.json({ ok: true, todo, chat: refreshed });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.get('/api/chats/:id/quick-replies', async (req, res) => {
    try {
      const generate = req.query?.generate !== '0' && req.query?.generate !== 'false';
      const chatId = String(req.params.id || '');
      // Fast path: the last READY answer for this exact history head is still current.
      const keyBefore = quickReplyRevisionKey(chatId, generate);
      const memo = quickReplyReadyEtags.get(chatId);
      if (keyBefore && memo && memo.key === keyBefore && sendNotModifiedIfFresh(req, res, memo.etag)) return;
      const result = await getQuickReplySuggestionService().getSuggestions(chatId, { generate, after: Number(req.query?.after) || 0, ...(typeof req.query?.localStep === 'string' ? { localStep: req.query.localStep } : {}) });
      if (!result.ok && result.error === 'not_found') {
        quickReplyReadyEtags.delete(chatId);
        return res.status(404).json({ ok: false, error: 'Chat not found' });
      }
      // The head may move while suggestions are generated: only stamp a validator when
      // the key read after the answer still equals the one read before it.
      const keyAfter = quickReplyRevisionKey(chatId, generate);
      if (keyBefore && keyAfter === keyBefore && isReadyQuickReplyResult(result)) {
        const etag = revisionEtag('qr', [keyAfter, result.seq, result.enabled === false ? 0 : 1, JSON.stringify(result.items)]);
        if (quickReplyReadyEtags.size >= QUICK_REPLY_ETAG_MEMO_MAX && !quickReplyReadyEtags.has(chatId)) {
          const oldest = quickReplyReadyEtags.keys().next().value;
          if (oldest !== undefined) quickReplyReadyEtags.delete(oldest);
        }
        quickReplyReadyEtags.set(chatId, { key: keyAfter, etag });
        if (sendNotModifiedIfFresh(req, res, etag)) return;
      } else {
        quickReplyReadyEtags.delete(chatId);
      }
      return res.json(result);
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || 'Could not load quick reply suggestions' });
    }
  });

  app.post('/api/chats/:id/quick-replies/preferences', async (req, res) => {
    const ok = await getQuickReplySuggestionService().setPairPreferences(req.params.id, req.body?.models, req.body?.trusted);
    res.status(ok ? 200 : 400).json({ ok });
  });

  app.post('/api/chats/:id/quick-replies/refresh', async (req, res) => {
    try {
      // A forced regeneration changes the answer for the same head: drop the validator.
      quickReplyReadyEtags.delete(String(req.params.id || ''));
      const result = await getQuickReplySuggestionService().getSuggestions(req.params.id, { force: true, generate: true, after: 0 });
      if (!result.ok && result.error === 'not_found') {
        return res.status(404).json({ ok: false, error: 'Chat not found' });
      }
      return res.json(result);
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || 'Could not refresh quick reply suggestions' });
    }
  });

  app.delete('/api/chats/:id', async (req, res) => {
    try {
      const doomed = await getChatByIdAsync(req.params.id);
      if (!doomed) return res.status(404).json({ ok: false, error: 'Chat not found' });
      // Only the signed-in owner may delete the operator thread; an agent session, MCP client or widget may not.
      if (doomed.operatorChat === true && (req.mcpIntegration || req.widgetAccess || !isBrowserOwnerSessionActive(getSessionIdFromRequest(req)))) {
        return res.status(403).json({ ok: false, error: 'operator_chat_pinned', code: 'operator_chat_pinned' });
      }
      const generationError = checkExternalRestoreGeneration(ctx.restoreGate, req.query?.restoreGeneration);
      if (generationError) return res.status(generationError.status).json(generationError.body);
      const cancelled = await delegationService.cancelForDeletedChat(doomed.id);
      if (!cancelled.ok) {
        return res.status(cancelled.status || 409).json({
          ok: false,
          error: cancelled.error || 'Could not stop the executor run.',
          code: cancelled.code || 'cancel_failed',
        });
      }
      if (doomed?.todoId) {
        try {
          const cwd = resolveSdkCwdForChat(doomed, ctx.workspaceDirForAgent);
          if (cwd) {
            await exportTodoPlanFromChat({ dataDir: ctx.dataDir, cwd, chat: doomed });
            await updateTodo(ctx.dataDir, cwd, doomed.todoId, {
              chatId: null,
              status: 'ready',
              linkedChatId: doomed.id,
            });
          }
        } catch (_) {}
      }
      if (doomed?.agentTransport === 'sdk' && doomed.cursorSessionId) {
        disposeSdkRoom(doomed.cursorSessionId);
      } else if (builtinProviderForChat(doomed) && doomed.cursorSessionId) {
        builtinProviderForChat(doomed)?.room.dispose(doomed.cursorSessionId);
      } else if (rawHarnessTransportKind(doomed?.agentTransport) === 'local' && doomed.cursorSessionId) {
        // Idempotent best-effort: a plugin that is no longer loaded is a no-op.
        disposeLocalHarnessSession(doomed.agentTransport, doomed.cursorSessionId);
      }
      await deleteChatAsync(req.params.id, typeof req.query?.retryToken === 'string' && req.query.retryToken ? { retryToken: req.query.retryToken } : undefined);
      try { getAndroidEmulatorPool().onChatLost(doomed.id); } catch { /* best effort */ }
      await clearTodoActiveStartForChat(doomed);
      // A live operator run whose chat was just deleted ends as interrupted (events return once).
      if (doomed.pickPurpose === 'operator_run') {
        try { interruptRunForDeletedChat(doomed.id, { dataDir: ctx.dataDir }); } catch (error) { console.warn('[operator] interrupt after chat delete failed:', error?.message || error); }
      }
      void publishChatLifecycleNotification({
        chatId: doomed.id,
        chatTitle: doomed.title,
        action: 'deleted',
      }).catch(() => {});
      res.json({ ok: true });
    } catch (err) {
      return sendHistoryError(res, err);
    }
  });
}

/** Resolve context usage only inside the pinned Codex store. */
function codexContextHome(chat) {
  const ctx = resolveCodexProfileContext(codexProfileRefOf(chat));
  assertCodexProfileLive(ctx);
  return ctx.legacy ? resolveCodexHomeDir() : ctx.homeDir;
}

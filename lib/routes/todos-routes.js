import { buildDocsAgentContext } from '../docs/docs-agent-context.js';
import { buildTodoTimeline } from '../todo-timeline.js';
import { sliceAllTodosPage } from '../todo-all-page.js';
import { registerTodoAttachmentRoutes } from './todo-attachments-routes.js';
import { getTodoRepository } from '../persist/todo-repository.js';
import { acceptWorkspaceWatcherScopeRequest, rejectWorkspaceWatcherScopeRequest } from '../workspace-watcher-cycle-close.js';
import { parseScopeRequest } from '../todo-parallel-scope.js';
import { resolveTodoStartModel } from './resolve-start-model.js';
import { listDelegationsForWorkspace } from '../persist/delegations-persist.js';
import { isDelegationSlotOccupied } from '../delegation-status.js';
import { createHash, randomUUID } from 'crypto';
import { applyExecutionSettingsToPolicy } from '../execution-settings.js';
import { suggestExecutionSettings } from '../execution-settings-suggest.js';
import { registerTodoHomeGuard, registerWorkspaceScopeGuard, resolveRequestTodoHome, validateRequestExecutionFolder } from '../todo-home-http.js';
import path from 'path';
import { loadChatsAsync, peekChatsAsync, getChatByIdAsync, addChatAsync, updateChatAsync, deleteChatAsync } from '../persist/chats-persist.js';
import { markDelegationAutomaticController } from '../delegation-start-context.js';
import { normalizeAgentTransport } from '../agent-transport.js';
import { enrichTodoItemsWithSourceChat, getSharedTodoChatIndex, resolveTodoChats } from '../todo-source-chat.js';
import { getEffectiveCursorApiKey } from '../sdk/cursor-api-key.ts';
import {
  describeBodyTruncation,
  describePlanMarkdownOverflow,
  TODOS_MAX_ITEMS,
} from '../persist/todos-persist.js';
import {
  addTodo,
  deleteTodo,
  getRevision as getTodosRevision,
  getTodo as getTodoById,
  isDocCurrent as isTodosDocCurrent,
  linkTodoChat,
  listTodos,
  peekTodos,
  updateTodo,
} from '../persist/todos-store.js';
import { resolveEffectivePhases, todoPhaseChain, validatePhasesInput } from '../watcher-phases.js';
import { loadSettings } from '../persist/settings.js';
import { sanitizeWorkspaces } from '../persist/workspace-registry.js';
import { todoHomeOf } from '../todo-home.js';
import { resolveWorkspaceScope } from '../workspace-scope.js';
import { startChatRun } from '../chat-run-service.js';
import { moveTodoTree, TODO_MOVE_ERROR_CODES } from '../todo-move.js';
import { getWorkspaceWatcher, getWorkspaceWatcherActiveCycles, takeWatcherLockTimings } from '../persist/workspace-watchers-persist.js';
import { resolveTodoReviewerPoliciesForPrompt } from '../delegation-settings.js';
import { isFeedbackDerivedTodo, latestFeedbackSource } from '../persist/feedback-store.js';
import { buildTodoPlanDraftPrompt, buildTodoAgentInitialPrompt, buildTodoFullOrchestratorPrompt, buildTodoRefineInitialPrompt } from '../todo-agent.js';
import { createPlanReviewerSession } from '../plan-reviewer-cooperation-service.js';
import { normalizePlanReviewerCooperationMode } from '../plan-reviewer-cooperation.js';
import { attachTodoReviewReadModels } from '../todo-review-read.js';
import { attachTodoIntegrationReadModels } from '../todo-integration-read.js';
import { collectTodoSubtreeIds, findApprovedPlanAncestor, isTodoBranchBlocked, readTodoParentId, resolveTodoStartBlock } from '../todo-tree.js';
import {
  confirmWorkspaceTodoIntegration,
  applyWorkspaceTodoIntegration,
  mergeWorkspaceTodoIntegration,
  buildSmartMergeRequest,
  buildVerifyIntegrationRequest,
  prepareManualTodoIntegration,
  rejectWorkspaceTodoIntegration,
  invalidateTodoIntegrationProof,
  markTodoIntegrationNoCode,
  readIntegrationTarget,
  rollbackIntegrationRequest,
} from '../workspace-watcher-integration.js';
import { readWorktreeRegistryShared } from '../persist/worktree-registry-persist.js';
import { pageChatsAsync } from '../persist/chats-persist.js';
import { sendNotModifiedIfFresh } from '../ws/http-etag.js';
import { buildWorktreeActiveAgentCheck, prepareWorkspaceWatcherExecution } from '../workspace-watcher-worktree.js';
import { readChatExecutionFolder } from '../execution-folder.js';
import {
  buildLiveWorktreePredicate,
  collectManualLineageTodoIds,
  resolveManualTodoExecutionMode,
  describeManualWorktreeError,
  manualStartNeedsAsyncPrepare,
  readLiveWorktreeRecord,
  adoptTreeWorktreeOnRoot,
  resolveManualTodoRoot,
} from '../todo-worktree-manual.js';
import { msg } from '../messages.js';
import { acquireIntegrationLock, checkIntegrationUnlocked } from '../integration-lock.js';
import { annotateBatchEligibility } from '../integrate-batch.js';
import { isWorktreeRecordLive } from '../worktree/worktree-record.ts';
import { releaseWorktree } from '../worktree-manager.js';
import { worktreeRegistryOptions } from '../workspace-watcher-worktree.js';
import { setBuiltinMcpRuntimeDeps } from '../mcp/builtin/runtime-deps.js';
import {
  checkReviewGateForTodoWrite,
  clearReviewGateMarker,
  reapplyReviewGateLabel,
  resolveReviewGateCallerFromRequest,
} from '../workspace-watcher-review-gate-guard.js';
import { loadTodoUsage, loadWorkspaceTodoUsage } from '../usage/todo-usage-read.ts';
import { describeUsageWindow } from '../usage/usage-window.ts';
import { afterTodoPlanWrite } from '../decisions/todo-plan-approval.js';
import { getWidgetExplainService } from '../chat-widgets/widget-explain.js';
import { isHumanDecisionRequest } from './decisions-routes.js';
import { getCacheFreshness } from '../usage/cache-state.ts';
import {
  isReuseChatReserved,
  releaseReuseChat,
  reserveReuseChat,
  resolveTodoReuseCandidates,
  todoReuseLimits,
} from '../todo-chat-reuse.js';
import { buildTodoWarmContinuationPrompt } from '../todo-execution-prompt.js';
import { todoRepositoryMatches } from '../todo-integration-proof.js';
import { suggestTodoWorkspace, validateTodoRepositoryBinding } from '../todo-repository-binding.js';
import { buildAutomaticRunLabel } from '../prompt-ui-text.js';
import { readTodoWorkflowState, resumeTodoWorkflowRounds } from '../todo-workflow-state.js';
import { resolveActiveTodoStart } from '../todo-active-start.js';

/**
 * Two-phase manual start jobs (D4): a worktree prepare can take minutes, so the
 * HTTP request must not block on it. Jobs are keyed by workspace + todo +
 * forceNew and live only in this process.
 *
 * @typedef {{ state: 'preparing'|'done'|'error', startedAt: number, payload?: Record<string, any>, error?: { status: number, key: string, code?: string }, promise?: Promise<Record<string, any> | null> }} ManualTodoStartJob
 */
/**
 * @type {Map<string, ManualTodoStartJob>}
 */
const manualStartJobs = new Map();
const todoStartReservations = new Map();
const MANUAL_START_JOB_TTL_MS = 15 * 60 * 1000;
/** How long the start request waits for a prepare job before answering 202 and letting the client poll. */
const MANUAL_START_INLINE_WAIT_MS = 2500;

/** Test-only seam: forget every two-phase start job. */
/**
 * Effective phases for `mode: 'full'`: the same contract the watcher uses
 * (workspace policy merged with the per-todo override).
 */
async function resolveFullModePhases(dataDir, cwd, todoId) {
  try {
    const items = (await listTodos(dataDir, cwd)).items;
    const policy = getWorkspaceWatcher(cwd, { dataDir })?.policy || {};
    return resolveEffectivePhases(policy, todoPhaseChain(items, items.find((row) => row.id === todoId) || null));
  } catch {
    return resolveEffectivePhases(null, []);
  }
}

/**
 * Workspace of a todo-agent chat: the SQL registry row that owns the folder
 * (`workspaceId`), plus the legacy `workspaceFile` kept only for old readers.
 *
 * @param {Record<string, any>} body
 * @param {string | null | undefined} _currentFile
 * @param {Record<string, any>} [settings] - registry view; loaded when omitted
 * @returns {ReturnType<typeof resolveWorkspaceScope>}
 */
export function resolveTodoChatWorkspace(body, _currentFile, settings) {
  const scope = resolveWorkspaceScope(body || {}, settings || loadSettings());
  return scope;
}

export function clearManualStartJobs() {
  manualStartJobs.clear();
}

export { resolveTodoStartModel };

/**
 * @param {string} cwd
 * @param {string} todoId
 * @param {boolean} forceNew
 * @returns {string}
 */
function manualStartJobKey(cwd, todoId, forceNew, reuseChatId = '') {
  return `${cwd}\u0000${todoId}\u0000${forceNew ? 'new' : 'reuse'}\u0000${String(reuseChatId || '').trim()}`;
}

/**
 * Drop jobs whose consumer never came back, so a crashed client cannot leak
 * memory forever.
 *
 * @param {number} now
 */
function pruneManualStartJobs(now) {
  for (const [key, job] of manualStartJobs) {
    if (now - job.startedAt > MANUAL_START_JOB_TTL_MS) manualStartJobs.delete(key);
  }
}

/**
 * @param {string | undefined} dataDir
 * @returns {Record<string, Record<string, any>>}
 */
function safeReadWorktreeRegistryItems(dataDir) {
  if (!dataDir) return {};
  try {
    return readWorktreeRegistryShared({ dataDir })?.items || {};
  } catch {
    return {};
  }
}

/**
 * Attach a per-item `worktree` summary when the item or one of its ancestors
 * owns a live worktree, so the client can offer integration from any node of the
 * tree without reading the registry itself. The owning todo differs by start
 * path (Watcher: the claimed leaf; manual start: the tree root), so the summary
 * names it explicitly as `ownerTodoId`.
 *
 * @param {Record<string, any>[]} items
 * @param {string} dataDir
 * @param {Record<string, Record<string, any>>} [preloadedRegistry]
 * @returns {Record<string, any>[]}
 */
function withWorktreeSummaries(items, dataDir, preloadedRegistry) {
  const list = Array.isArray(items) ? items : [];
  if (!dataDir) return list;
  const registry = preloadedRegistry || safeReadWorktreeRegistryItems(dataDir);
  const byId = new Map(list.map((row) => [String(row?.id || ''), row]));
  /** @type {Map<string, Record<string, any> | null>} */
  const cache = new Map();
  const summaryFor = (item) => {
    const chain = [];
    const seen = new Set();
    let current = item;
    let summary = null;
    while (current && !seen.has(String(current.id))) {
      const id = String(current.id);
      seen.add(id);
      if (cache.has(id)) {
        summary = cache.get(id);
        break;
      }
      chain.push(id);
      const record = registry[id];
      if (isWorktreeRecordLive(record)) {
        summary = {
          live: true,
          ownerTodoId: id,
          branch: String(record.branch || ''),
          worktreePath: String(record.worktreePath || ''),
          baseCommit: String(record.baseCommit || ''),
          executionState: String(record.executionState || ''),
          integrationState: String(record.integrationState || ''),
        };
        break;
      }
      current = byId.get(readTodoParentId(current) || '') || null;
    }
    chain.forEach((id) => cache.set(id, summary));
    return summary;
  };
  return list.map((item) => {
    const summary = summaryFor(item);
    return summary ? { ...item, worktree: summary } : item;
  });
}

/**
 * Read-only `batchEligibility` per todo (bulk integrate). A failure here must
 * never break the todo list itself.
 *
 * @param {Record<string, any>[]} items
 * @param {string} cwd
 * @param {{ dataDir?: string }} [ctx]
 * @param {Record<string, Record<string, any>>} [registry]
 * @returns {Record<string, any>[]}
 */
function withBatchEligibility(items, cwd, ctx, registry) {
  if (!ctx?.dataDir) return items;
  try {
    return annotateBatchEligibility({ dataDir: ctx.dataDir, workspaceFolder: cwd, items, registry });
  } catch {
    return items;
  }
}

/**
 * Bounded neighborhood of one todo: the item itself, its ancestors (whose derived
 * status or plan inheritance may matter) and its direct children (progress count).
 * Used by `PATCH /api/todos/:id?itemOnly=1` so callers like chat widgets do not
 * pay to enrich and transfer the whole workspace list on a single-item write.
 *
 * @param {Record<string, any>[]} items
 * @param {string} id
 * @returns {Record<string, any>[]}
 */
function collectTodoItemNeighborhood(items, id) {
  const list = Array.isArray(items) ? items : [];
  const byId = new Map(list.map((row) => [String(row?.id || ''), row]));
  const target = byId.get(id);
  if (!target) return [];
  const keep = new Set([id]);
  let parentId = readTodoParentId(target);
  while (parentId && !keep.has(parentId)) {
    const parent = byId.get(parentId);
    if (!parent) break;
    keep.add(parentId);
    parentId = readTodoParentId(parent);
  }
  for (const row of list) {
    const rowId = String(row?.id || '');
    if (rowId && readTodoParentId(row) === id) keep.add(rowId);
  }
  return list.filter((row) => keep.has(String(row?.id || '')));
}

async function todoStartPayload(cwd, ctx) {
  return jsonTodosPayload(cwd, await listTodos(ctx.dataDir, cwd), ctx);
}

/**
 * @param {string} cwd
 * @param {{ version: number, updatedAt: string, items: unknown[] }} data
 * @param {{ dataDir?: string, probeChatRunLiveness?: typeof import('../chat-run-service.js').probeChatRunLiveness }} [ctx]
 * @param {{ lean?: boolean, fullItemId?: string, preloadedChats?: any[], preloadedRegistry?: Record<string, any> }} [options] `lean` drops the heavy editor-only fields;
 *   `fullItemId` also returns that one item complete as `fullItem`
 */
async function jsonTodosPayload(cwd, data, ctx, options = {}) {
  // Read-only shared rows: `loadChatsAsync()` copies every chat (~15k) on each call, which made a
  // single-todo detail read (each chat widget card) cost tens of ms of main-thread time.
  const chats = Array.isArray(options.preloadedChats) ? options.preloadedChats : await peekChatsAsync();
  const chatIndex = getSharedTodoChatIndex(chats, { workspaceFolder: cwd });
  // A spread in enrichment invokes lazy checkpoint getters. Omit the field
  // before the first copy, except for a full item returned alongside a lean list.
  const source = options.lean ? data.items.map((item) => {
    if (!item || typeof item !== 'object' || !('leafMaterial' in item)
      || (options.fullItemId && item.id === options.fullItemId)) return item;
    /** @type {Record<string, any>} */
    const row = {};
    for (const key of Object.keys(item)) {
      if (key !== 'leafMaterial') row[key] = item[key];
    }
    return row;
  }) : data.items;
  const withSource = enrichTodoItemsWithSourceChat(source, chatIndex, cwd);
  // Most items have no `activeStart`; avoid thousands of Promise allocations
  // and extra object clones across multi-workspace list builds.
  const enriched = withSource.some((todo) => todo && typeof todo === 'object' && 'activeStart' in todo)
    ? await Promise.all(withSource.map(async (/** @type {Record<string, any>} */ todo) => {
      if (!todo || typeof todo !== 'object' || !('activeStart' in todo)) return todo;
      const activeStart = await resolveActiveTodoStart(todo, {
        probeChatRunLiveness: ctx?.probeChatRunLiveness,
        getChat: (chatId) => getChatByIdAsync(chatId),
      });
      if (!activeStart && todo.activeStart?.chatId) {
        try { await updateTodo(ctx.dataDir, cwd, String(todo.id), { activeStart: null }); } catch { /* The read model still suppresses stale starts if cleanup cannot write. */ }
      }
      const row = { ...todo };
      if (activeStart) row.activeStart = activeStart;
      else delete row.activeStart;
      return row;
    }))
    : withSource;
  const registry = options.preloadedRegistry || safeReadWorktreeRegistryItems(ctx?.dataDir);
  /** @type {Record<string, any> | null} */
  let fullItem = null;
  const items = withBatchEligibility(
    attachTodoIntegrationReadModels(withWorktreeSummaries(attachTodoReviewReadModels(enriched), ctx?.dataDir, registry)),
    cwd,
    ctx,
    registry,
  ).map((item) => {
    // The one item a caller asked for stays complete even in a lean list.
    if (options.fullItemId && item?.id === options.fullItemId) {
      fullItem = slimTodoForList(item);
      return options.lean ? slimTodoForList(item, options) : fullItem;
    }
    return slimTodoForList(item, options);
  });
  return {
    ok: true,
    cwd,
    version: data.version,
    updatedAt: data.updatedAt,
    items,
    ...(options.fullItemId ? { fullItem } : {}),
  };
}

/**
 * @param {Record<string, any>} source
 * @param {string[]} keys
 * @returns {Record<string, any>} only the keys that are present on `source`
 */
function pickDefined(source, keys) {
  const out = {};
  for (const key of keys) if (source[key] !== undefined) out[key] = source[key];
  return out;
}

/**
 * Compact review read model for a list row: exactly what the review badges,
 * filters and status icon read (state, reason, first reviewer, counts,
 * independence, pair-policy hint and the aggregate). Reviewer rows, material and
 * acceptance details come with the full item from `GET /api/todos/:id`.
 *
 * @param {Record<string, any>} review
 * @returns {Record<string, any>}
 */
function compactReviewForList(review) {
  const out = pickDefined(review, ['generation', 'aggregate']);
  // aggregate.computedAt is stamped on every read: in the list it changed every
  // row signature and the list rev on each fetch, so the panel repainted all rows.
  if (out.aggregate && typeof out.aggregate === 'object' && 'computedAt' in out.aggregate) {
    const { computedAt: _computedAt, ...aggregate } = out.aggregate;
    out.aggregate = aggregate;
  }
  for (const subject of ['code', 'plan', 'other']) {
    const snap = review[subject];
    if (!snap || typeof snap !== 'object') continue;
    const compact = pickDefined(snap, ['state', 'stateReason', 'reviewerCount']);
    const first = Array.isArray(snap.reviewers) ? snap.reviewers[0] : null;
    if (first && typeof first === 'object') compact.reviewers = [pickDefined(first, ['harness', 'model'])];
    // The badge only tests presence; the identity comes with the full item.
    if (snap.implementer) compact.implementer = true;
    // Presence flags only: the badge checks truthiness to offer a details panel.
    if (snap.acceptance) compact.acceptance = true;
    if (snap.independence && typeof snap.independence === 'object' && snap.state !== 'none') {
      compact.independence = pickDefined(snap.independence, ['independent', 'class']);
    }
    if (snap.pairPolicy && typeof snap.pairPolicy === 'object') {
      compact.pairPolicy = pickDefined(snap.pairPolicy, ['source', 'liveSelection']);
    }
    if (snap.pairGap && typeof snap.pairGap === 'object') {
      compact.pairGap = pickDefined(snap.pairGap, ['code', 'executor', 'missingMembers', 'resolutions']);
    }
    out[subject] = compact;
  }
  return out;
}

/** Chat roles whose runs the row status icon follows. */
const LIST_AGENT_CHAT_ROLES = new Set(['executor', 'delegate', 'orchestrator']);

/**
 * Drop raw integration material the UI does not read; it consumes the computed
 * integrationSummary instead. Keep complete changelog text because the editor
 * History tab uses the same response and has no separate detail fetch.
 *
 * With `lean`, the editor-only text fields are cut as well: `body` and
 * `plan.markdown` shrink to a short preview (so "has a plan/notes" checks keep
 * working), `changelog` and `linkedChatIds` are dropped, and `chats` becomes
 * `chatCount`, `chatLastAt`, `latestChat` and `agentChatIds`. The editor loads the full values lazily
 * from `GET /api/todos/:id`.
 *
 * @param {Record<string, any>} item
 * @param {{ lean?: boolean }} [options]
 * @returns {Record<string, any>}
 */
export function slimTodoForList(item, options = {}) {
  if (!item || typeof item !== 'object') return item;
  const slim = { ...item };
  delete slim.activity;
  // Server-only copy of the stored plan for integration proofs (~0.9 MB across a large workspace).
  delete slim.planStoredMarkdown;
  // Must precede the lean body cut: the report metadata sits past the preview.
  const feedbackSource = latestFeedbackSource(item.body);
  if (feedbackSource) slim.feedbackSource = feedbackSource;
  // Structured open scope proposal (`## Scope request`) so the UI never parses markdown.
  const scopeRequest = /##\s*Scope request/i.test(String(item.body || '')) ? parseScopeRequest(item.body) : null;
  if (scopeRequest) slim.scopeRequest = scopeRequest;
  if (options.lean) {
    slim.listSlim = true;
    delete slim.changelog;
    // Redundant with the chat records; only server-side logic reads it.
    delete slim.linkedChatIds;
    if (Array.isArray(item.chats)) {
      // Rows only count open chats, open the newest one and detect running agents
      // by role, so the per-chat records collapse into a few scalars. Everything
      // else lives in GET /api/todos/:id.
      const open = item.chats.filter((chat) => chat && typeof chat === 'object' && !chat.deleted);
      delete slim.chats;
      slim.chatCount = open.length;
      const lastAt = open.map((chat) => String(chat.lastAt || '')).filter(Boolean).sort().pop();
      if (lastAt) slim.chatLastAt = lastAt;
      if (open[0]?.id) slim.latestChat = pickDefined(open[0], ['id', 'harness']);
      const agentIds = open
        .filter((chat) => Array.isArray(chat.roles) && chat.roles.some((role) => LIST_AGENT_CHAT_ROLES.has(role)))
        .map((chat) => chat.id)
        .filter(Boolean);
      if (agentIds.length) slim.agentChatIds = agentIds;
    }
    if (item.review && typeof item.review === 'object') slim.review = compactReviewForList(item.review);
    if (item.worktree && typeof item.worktree === 'object') {
      // Branch, owner and integration state are read only for a live worktree.
      slim.worktree = item.worktree.live === true
        ? pickDefined(item.worktree, ['live', 'ownerTodoId', 'branch', 'integrationState'])
        : { live: false };
    }
    if (item.integrationSummary && typeof item.integrationSummary === 'object') {
      slim.integrationSummary = pickDefined(item.integrationSummary, ['state', 'detail']);
    }
    // Server-side material and run diagnostics; no list consumer reads them.
    delete slim.execution;
    delete slim.leafMaterial;
    delete slim.review_reviewer;
    if (item.sourceChat && typeof item.sourceChat === 'object') {
      // List rows only read id (open chat fallback) and agentTransport (start harness fallback).
      slim.sourceChat = pickDefined(item.sourceChat, ['id', 'agentTransport']);
    }
    if (typeof item.body === 'string' && item.body.length > LEAN_TEXT_PREVIEW_CHARS) {
      slim.body = item.body.trimStart().slice(0, LEAN_TEXT_PREVIEW_CHARS);
    }
    const markdown = item.plan && typeof item.plan === 'object' ? item.plan.markdown : undefined;
    if (typeof markdown === 'string' && markdown.length > LEAN_TEXT_PREVIEW_CHARS) {
      slim.plan = { ...item.plan, markdown: markdown.trimStart().slice(0, LEAN_TEXT_PREVIEW_CHARS) };
    }
  }
  if (item.integration && typeof item.integration === 'object') {
    const { evidence, changedFiles, ...integration } = item.integration;
    slim.integration = options.lean
      ? pickDefined(integration, ['state', 'branch', 'appliedAt', 'reason', 'resultPath'])
      : integration;
  }
  if (!options.lean && item.leafMaterial && typeof item.leafMaterial === 'object') {
    // Per-file hash manifests can reach hundreds of KB per checkpointed leaf and
    // no client reads them; server-side logic reads the stored todo, not this
    // response. Keep a path count so the shape stays informative.
    const { baseManifest, ...leafMaterial } = item.leafMaterial;
    if (baseManifest && typeof baseManifest === 'object') {
      leafMaterial.baseManifestPaths = Object.keys(baseManifest).length;
    }
    const checkpoint = leafMaterial.lastCheckpoint;
    if (checkpoint && typeof checkpoint === 'object' && checkpoint.manifest) {
      const { manifest, ...lastCheckpoint } = checkpoint;
      lastCheckpoint.manifestPaths = Object.keys(manifest).length;
      leafMaterial.lastCheckpoint = lastCheckpoint;
    }
    slim.leafMaterial = leafMaterial;
  }
  return slim;
}

/**
 * Explicit null (clear / move to root) must survive; `??` would drop it.
 *
 * @param {Record<string, unknown>} body
 * @param {string} camelKey
 * @param {string} snakeKey
 * @returns {unknown}
 */
function readBodyAlias(body, camelKey, snakeKey) {
  if (body[camelKey] !== undefined) return body[camelKey];
  return body[snakeKey];
}

/**
 * Keys a REST client may never write: `review` is server-owned (contract §10.1).
 * A body that carries one is rejected explicitly instead of being silently
 * dropped by the update mapping.
 */
const SERVER_MANAGED_REVIEW_KEYS = Object.freeze(['review', 'review_subject', 'reviewSubject']);

/**
 * @param {Record<string, unknown>} body
 * @returns {Error|null}
 */
function rejectServerManagedReview(body) {
  if (!body || typeof body !== 'object') return null;
  const provenanceKey = ['feedbackOrigin', 'feedback_origin'].find(
    (candidate) => Object.prototype.hasOwnProperty.call(body, candidate),
  );
  if (provenanceKey) {
    /** @type {Error & { code?: string }} */
    const err = new Error('Feedback origin is server-managed and cannot be set through the API');
    err.code = 'VALIDATION';
    return err;
  }
  const key = SERVER_MANAGED_REVIEW_KEYS.find(
    (candidate) => Object.prototype.hasOwnProperty.call(body, candidate) && body[candidate] !== undefined,
  );
  if (!key) return null;
  /** @type {Error & { code?: string }} */
  const err = new Error('The review field is server-managed and cannot be set through the API');
  err.code = 'VALIDATION';
  return err;
}

/**
 * Chats a todo names (executor, linked, listed): their chat-wide workflow rows belong to it.
 * @param {Record<string, any>} todo
 * @returns {string[]}
 */
function todoLinkedChatIds(todo) {
  const ids = new Set();
  if (typeof todo?.chatId === 'string' && todo.chatId) ids.add(todo.chatId);
  if (typeof todo?.orchestratorChatId === 'string' && todo.orchestratorChatId) ids.add(todo.orchestratorChatId);
  for (const id of Array.isArray(todo?.linkedChatIds) ? todo.linkedChatIds : []) if (typeof id === 'string' && id) ids.add(id);
  for (const chat of Array.isArray(todo?.chats) ? todo.chats : []) if (typeof chat?.id === 'string' && chat.id) ids.add(chat.id);
  return [...ids];
}


/** Message key that names the actual cause of a blocked start. */
function todoStartBlockKey(block) {
  const keys = { manual: 'blockedManually', plan: 'blockedByPlan', sibling: 'blockedBySibling', scope: 'blockedByScope' };
  return `todo.${(block?.title && keys[block.reason]) || 'blockedByTree'}`;
}
function jsonTodosError(req, res, err) {
  const code = err && err.code;
  if (code === 'track_downgrade_human_only') return res.status(403).json({ ok: false, error: err.message, code });
  if (code === 'NOT_FOUND') {
    return res.status(404).json({ ok: false, error: msg(req, 'todo.notFound') });
  }
  if (code === 'AMBIGUOUS') {
    return res.status(409).json({ ok: false, error: err.message, code });
  }
  if (code === 'LIMIT') {
    return res.status(422).json({ ok: false, error: msg(req, 'todo.limitReached', { n: TODOS_MAX_ITEMS }) });
  }
  if (code === 'CONFLICT') {
    return res.status(409).json({
      ok: false,
      error: err.message || 'Conflict',
      conflict: true,
      currentUpdatedAt: err.currentUpdatedAt,
    });
  }
  if (code === 'VALIDATION') {
    return res.status(400).json({ ok: false, error: err.message || msg(req, 'todo.titleRequired') });
  }
  if (code === 'NO_WORKSPACE') {
    return res.status(400).json({ ok: false, error: msg(req, 'files.noWorkspace') });
  }
  // Fail-closed whole-document guards: the shim refuses an oversized document, the row backend any document.
  if (code === 'DOCUMENT_TOO_LARGE') return res.status(413).json({ ok: false, error: err.message, code });
  if (code === 'DOCUMENT_API_UNSUPPORTED') return res.status(501).json({ ok: false, error: err.message, code });
  return res.status(500).json({ ok: false, error: err.message || msg(req, 'todo.saveError') });
}

/**
 * Error mapping for the read-only usage endpoints. A ledger that cannot be read
 * is "unavailable" (503), never an empty result.
 *
 * @param {Record<string, any>} req
 * @param {Record<string, any>} res
 * @param {Error & { code?: string }} err
 */
function jsonTodoUsageError(req, res, err) {
  const code = err && err.code;
  if (code === 'VALIDATION') {
    return res.status(400).json({ ok: false, error: err.message || 'Invalid usage query', code });
  }
  if (code === 'CONFLICT') {
    return res.status(409).json({ ok: false, error: err.message || 'Usage cursor is stale; restart pagination', code });
  }
  if (code === 'NOT_FOUND') {
    return res.status(404).json({ ok: false, error: msg(req, 'todo.notFound'), code });
  }
  if (code === 'USAGE_UNAVAILABLE') {
    return res.status(503).json({ ok: false, error: 'Usage statistics are unavailable.', code });
  }
  return res.status(500).json({ ok: false, error: err.message || msg(req, 'todo.saveError') });
}

/**
 * @typedef {Object} TodosRoutesContext
 * @property {string} dataDir
 * @property {() => string} getCurrentCwd
 * @property {() => string|null} getCurrentWorkspaceFile
 * @property {string} agentModel
 * @property {() => string} getLocalCallbackBaseUrl
 * @property {boolean} useHttps
 * @property {Record<string, any>} [worktreeDeps]
 * @property {any} [loadWatcherPolicy]
 * @property {typeof import('../chat-run-service.js').probeChatRunLiveness} [probeChatRunLiveness]
 */

/** Upper bound on staleness of the cached list body (other inputs than the todo file). */
const TODOS_LIST_CACHE_TTL_MS = 2000;
/**
 * How long a client validator may be confirmed from revisions alone (no listing,
 * no serialization). Runtime-only inputs such as run liveness of `activeStart`
 * have no revision, so they are re-read at least this often.
 */
export const TODOS_ETAG_FAST_MAX_MS = 15000;

/** @type {WeakMap<object, number>} */
const registryDocIds = new WeakMap();
let registryDocSeq = 0;

/**
 * Change marker of the worktree registry: the shared cached document is replaced
 * (never mutated) when the file changes, so its identity is a revision.
 *
 * @param {string | undefined} dataDir
 * @returns {string}
 */
function worktreeRegistryMarker(dataDir) {
  if (!dataDir) return 'none';
  try {
    const doc = readWorktreeRegistryShared({ dataDir });
    if (!doc || typeof doc !== 'object' || Object.keys(doc.items || {}).length === 0) return 'empty';
    let id = registryDocIds.get(doc);
    if (!id) {
      registryDocSeq += 1;
      id = registryDocSeq;
      registryDocIds.set(doc, id);
    }
    return `doc${id}`;
  } catch {
    return '';
  }
}

/**
 * Revision of the inputs of a todo list row that live outside the todo file:
 * the chat store (source chats, active starts) and the worktree registry.
 * Empty when any part is unknown, which disables the fast path.
 *
 * @param {string | undefined} dataDir
 * @returns {Promise<string>}
 */
async function readTodoListDerivedRevision(dataDir) {
  let chats = '';
  try {
    const page = await pageChatsAsync({ archived: 'all', limit: 1, cursor: null });
    chats = String(page?.storeRevision ?? page?.revision ?? '');
  } catch {
    chats = '';
  }
  const registry = worktreeRegistryMarker(dataDir);
  return chats && registry ? `${chats}|${registry}` : '';
}

/** Length of the body / plan preview kept in a lean list row. */
const LEAN_TEXT_PREVIEW_CHARS = 80;

/**
 * @param {import('express').Express} app
 * @param {TodosRoutesContext} ctx
 */
export function registerTodosRoutes(app, ctx) {
  registerWorkspaceScopeGuard(app, '/api/todos');
  registerTodoHomeGuard(app, '/api/todos');

  function todosCwd(req) {
    return resolveRequestTodoHome(req, ctx.getCurrentCwd());
  }

  /**
   * First todo in `id`'s subtree that still owns a live worktree, or ''. Used to
   * refuse a delete/re-parent that would orphan a worktree silently.
   *
   * @param {string} cwd
   * @param {string} id
   * @returns {Promise<string>}
   */
  async function worktreeSubtreeConflict(cwd, id) {
    const items = (await listTodos(ctx.dataDir, cwd)).items;
    const subtree = collectTodoSubtreeIds(items, id);
    const live = buildLiveWorktreePredicate(ctx.dataDir);
    return subtree.find((todoId) => live(todoId)) || '';
  }

  /**
   * 409 `integration_locked` while a bulk batch or another single integration
   * owns the workspace.
   *
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   * @param {string} cwd
   * @returns {boolean} true when the response was sent
   */
  function refuseWhenIntegrationLocked(req, res, cwd) {
    const gate = checkIntegrationUnlocked({ dataDir: ctx.dataDir, workspaceFolder: cwd });
    if (gate.ok) return false;
    res.status(409).json({
      ok: false,
      error: 'integration_locked',
      message: msg(req, 'integrate.integration_locked'),
      lock: gate.lock,
    });
    return true;
  }

  /**
   * Link the chat to the todo and take the `single` lock. Any failure rolls the
   * `smart_merge_running` marker and the lock back so nothing is stranded.
   *
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   * @param {string} cwd
   * @param {{ targetId: string }} built
   * @param {{ id: string }} chat
   * @returns {Promise<boolean>} false when a response was already sent
   */
  async function bindSingleFlow(req, res, cwd, built, chat) {
    const rollback = () => rollbackIntegrationRequest({
      dataDir: ctx.dataDir, workspaceFolder: cwd, targetId: built.targetId, todoId: req.params.id,
    });
    try {
      for (const linkId of new Set([built.targetId, req.params.id])) await linkTodoChat(ctx.dataDir, cwd, linkId, chat.id);
      const acquired = acquireIntegrationLock({ dataDir: ctx.dataDir, workspaceFolder: cwd, owner: 'single', todoId: built.targetId, chatId: chat.id });
      if (!acquired.ok) {
        await rollback();
        res.status(409).json({
          ok: false, error: 'integration_locked', message: msg(req, 'integrate.integration_locked'), lock: acquired.lock,
        });
        return false;
      }
      return true;
    } catch (error) {
      await rollback();
      throw error;
    }
  }

  /**
   * Like `refuseWhenIntegrationLocked`, but a `single` lock owned by the named
   * todo (or its resolved target) does not refuse its own owner.
   *
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   * @param {string} cwd
   * @param {string} todoId
   * @returns {Promise<boolean>} true when the response was sent
   */
  async function refuseWhenLockedForOthers(req, res, cwd, todoId) {
    const gate = checkIntegrationUnlocked({ dataDir: ctx.dataDir, workspaceFolder: cwd });
    if (gate.ok) return false;
    if (gate.lock?.owner === 'single') {
      const resolved = await readIntegrationTarget(ctx.dataDir, cwd, todoId);
      const owned = String(gate.lock.todoId || '');
      if (owned && (owned === todoId || owned === resolved?.targetId)) return false;
    }
    return refuseWhenIntegrationLocked(req, res, cwd);
  }

  // Serialized list responses per workspace. Keyed by the todo file revision;
  // the payload also folds in chats, worktrees and delegations, so entries
  // additionally expire after a short TTL and on any mutating /api/todos call.
  /** @type {Map<string, { at: number, revision: string, body: string, etag: string, items?: any[], derived?: string }>} */
  const listCache = new Map();
  // Per-workspace enriched items cache so a mutation in one workspace does not
  // force `buildAllList()` to re-enrich every other unchanged workspace.
  const TODOS_WORKSPACE_CACHE_TTL_MS = 30000;
  /** @type {Map<string, { at: number, rev: string, derived: string, workspaceId: string, workspaceFile: string, items: any[] }>} */
  const workspaceItemsCache = new Map();
  // Only the newest build for each projection can publish a cache entry.
  const allListBuilds = new Map();
  const invalidateLists = (mutatedCwd = '') => {
    listCache.clear();
    allListBuilds.clear();
    if (mutatedCwd) {
      const home = path.resolve(mutatedCwd);
      workspaceItemsCache.delete(`${home}\u0000lean`);
      workspaceItemsCache.delete(`${home}\u0000full`);
    } else {
      workspaceItemsCache.clear();
    }
  };
  if (typeof app.use === 'function') {
    app.use('/api/todos', (req, res, next) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        let mutatedCwd = '';
        try { mutatedCwd = todosCwd(req); } catch { mutatedCwd = ''; }
        // Clear now as well as on finish: test doubles and early errors may
        // never emit 'finish', and a stale list must not survive a write.
        invalidateLists(mutatedCwd);
        if (typeof res.on === 'function') res.on('finish', () => invalidateLists(mutatedCwd));
      }
      next();
    });
  }

  // After the list-cache middleware so an attachment write also drops cached lists.
  registerTodoAttachmentRoutes(app, { dataDir: ctx.dataDir, todosCwd });

  /**
   * Resolve enabled registered workspace homes for the cross-workspace todo list.
   * Falls back to the current workspace CWD when the registry is empty.
   *
   * @returns {Array<{ home: string, workspaceId: string, workspaceFile: string }>}
   */
  function listAllTodoWorkspaceHomes() {
    const settings = loadSettings();
    const registry = sanitizeWorkspaces(settings?.workspaces);
    const sidebarConfig = settings?.workspaceSidebarConfig && typeof settings.workspaceSidebarConfig === 'object'
      ? settings.workspaceSidebarConfig
      : {};
    /** @type {Array<{ home: string, workspaceId: string, workspaceFile: string }>} */
    const targets = [];
    const seen = new Set();
    for (const entry of registry) {
      const id = String(entry?.id || '').trim();
      if (!id) continue;
      if (sidebarConfig[id]?.enabled === false) continue;
      const homeRaw = todoHomeOf(entry, { registry, sidebarConfig });
      if (!homeRaw) continue;
      const home = path.resolve(homeRaw);
      if (seen.has(home)) continue;
      seen.add(home);
      targets.push({
        home,
        workspaceId: id,
        workspaceFile: String(entry.workspaceFile || id),
      });
    }
    if (!targets.length) {
      const fallback = ctx.getCurrentCwd?.() || '';
      if (fallback) {
        targets.push({
          home: path.resolve(fallback),
          workspaceId: '',
          workspaceFile: String(ctx.getCurrentWorkspaceFile?.() || ''),
        });
      }
    }
    return targets;
  }

  /**
   * Yield between workspaces after a CPU-heavy slice. Promise.all over
   * cached documents otherwise runs every project's enrichment in one turn.
   * Reuses per-workspace enriched slices when a workspace's todo revision and
   * derived revision are unchanged.
   * @param {ReturnType<typeof listAllTodoWorkspaceHomes>} targets
   * @param {boolean} lean
   * @param {Array<[string, string, string, string]>} revisions
   * @param {string} derived
   */
  async function buildAllList(targets, lean, revisions = [], derived = '') {
    const now = Date.now();
    const suffix = lean ? 'lean' : 'full';
    const cachedByIndex = new Array(targets.length).fill(null);
    const missIndexes = [];
    for (let index = 0; index < targets.length; index += 1) {
      const target = targets[index];
      const wsRev = String(revisions[index]?.[3] || '');
      const wsKey = `${target.home}\u0000${suffix}`;
      const hit = wsRev && derived ? workspaceItemsCache.get(wsKey) : null;
      if (hit && hit.rev === wsRev && hit.derived === derived
        && hit.workspaceId === target.workspaceId && hit.workspaceFile === target.workspaceFile
        && now - hit.at <= TODOS_WORKSPACE_CACHE_TTL_MS) {
        cachedByIndex[index] = hit.items;
      } else {
        missIndexes.push(index);
      }
    }
    const preloadedChats = missIndexes.length ? await peekChatsAsync() : null;
    const preloadedRegistry = missIndexes.length ? safeReadWorktreeRegistryItems(ctx?.dataDir) : null;
    const missedDocs = await Promise.all(missIndexes.map((idx) => peekTodos(ctx.dataDir, targets[idx].home)));
    const docsByIndex = new Map(missIndexes.map((idx, pos) => [idx, missedDocs[pos]]));
    const items = [];
    let deadline = performance.now() + 12;
    for (const [index, target] of targets.entries()) {
      const cachedItems = cachedByIndex[index];
      if (cachedItems) {
        for (const item of cachedItems) items.push(item);
        continue;
      }
      if (performance.now() >= deadline) {
        await new Promise((resolve) => setImmediate(resolve));
        deadline = performance.now() + 12;
      }
      const data = docsByIndex.get(index);
      const wsItems = [];
      if (Array.isArray(data?.items) && data.items.length) {
        const payload = await jsonTodosPayload(target.home, data, ctx, { lean, preloadedChats, preloadedRegistry });
        for (const item of payload.items) {
          // slimTodoForList returns fresh response rows, never shared store objects.
          item.workspaceFolder = target.home;
          if (target.workspaceId) item.workspaceId = target.workspaceId;
          if (target.workspaceFile) item.workspaceFile = target.workspaceFile;
          wsItems.push(item);
          items.push(item);
        }
      }
      const wsRev = String(revisions[index]?.[3] || '');
      if (wsRev && derived) {
        if (workspaceItemsCache.size > 128) workspaceItemsCache.clear();
        workspaceItemsCache.set(`${target.home}\u0000${suffix}`, {
          at: Date.now(),
          rev: wsRev,
          derived,
          workspaceId: target.workspaceId,
          workspaceFile: target.workspaceFile,
          items: wsItems,
        });
      }
    }
    const raw = JSON.stringify({ ok: true, scope: 'all', items });
    const hash = createHash('sha1').update(raw).digest('base64url');
    return { at: Date.now(), items, body: `{"rev":"${hash}",${raw.slice(1)}`, etag: `W/"${hash}"` };
  }

  /** Todo list for current CWD or all registered workspaces (`scope=all`). */
  app.get('/api/todos', async (req, res) => {
    try {
      const lean = req.query?.slim === '1' || req.query?.slim === 'true';
      const now = Date.now();
      if (req.query?.scope === 'all') {
        const targets = listAllTodoWorkspaceHomes();
        const revisions = await Promise.all(targets.map(async (target) => {
          const rev = await getTodosRevision(ctx.dataDir, target.home);
          return [target.home, target.workspaceId, target.workspaceFile, rev];
        }));
        const revision = JSON.stringify(revisions);
        const cacheKey = lean ? '__all__\u0000lean' : '__all__';
        const derived = await readTodoListDerivedRevision(ctx.dataDir);
        const wantsPage = req.query?.limit !== undefined && String(req.query.limit).trim() !== '';
        let entry = listCache.get(cacheKey);
        const derivedFresh = Boolean(
          entry && derived && entry.revision === revision && entry.derived === derived
          && now - entry.at <= TODOS_ETAG_FAST_MAX_MS,
        );
        if (!wantsPage && derivedFresh && sendNotModifiedIfFresh(req, res, entry.etag)) return;
        if (!derivedFresh && (!entry || entry.revision !== revision || now - entry.at > TODOS_LIST_CACHE_TTL_MS)) {
          let build = allListBuilds.get(cacheKey);
          if (!build || build.revision !== revision || build.derived !== derived) {
            build = { revision, derived, promise: buildAllList(targets, lean, revisions, derived) };
            allListBuilds.set(cacheKey, build);
          }
          try {
            entry = { ...await build.promise, revision, derived };
            if (allListBuilds.get(cacheKey) === build) {
              if (listCache.size > 32) listCache.clear();
              listCache.set(cacheKey, entry);
            }
          } finally {
            if (allListBuilds.get(cacheKey) === build) allListBuilds.delete(cacheKey);
          }
        }
        if (wantsPage) {
          const page = sliceAllTodosPage(entry.items || [], req.query || {});
          const rawPage = JSON.stringify({ ok: true, scope: 'all', paged: true, ...page });
          const pageHash = createHash('sha1').update(rawPage).digest('base64url');
          const pageEtag = `W/"${pageHash}"`;
          const pageBody = `{"rev":"${pageHash}",${rawPage.slice(1)}`;
          if (typeof res.set !== 'function' || typeof res.send !== 'function') return res.json(JSON.parse(pageBody));
          res.set('ETag', pageEtag);
          res.set('Cache-Control', 'no-cache');
          if (req.fresh) return res.status(304).end();
          res.type('application/json');
          return res.send(pageBody);
        }
        if (typeof res.set !== 'function' || typeof res.send !== 'function') return res.json(JSON.parse(entry.body));
        res.set('ETag', entry.etag);
        res.set('Cache-Control', 'no-cache');
        if (req.fresh) return res.status(304).end();
        res.type('application/json');
        return res.send(entry.body);
      }
      const cwd = todosCwd(req);
      const cacheKey = lean ? `${cwd}\u0000lean` : cwd;
      const revision = await getTodosRevision(ctx.dataDir, cwd);
      let entry = revision ? listCache.get(cacheKey) : undefined;
      const derived = entry ? await readTodoListDerivedRevision(ctx.dataDir) : '';
      // Revision fast path: the client holds the body built for these exact revisions,
      // so it gets a 304 without listing, enriching or serializing anything.
      if (entry && derived && entry.revision === revision && entry.derived === derived
        && now - entry.at <= TODOS_ETAG_FAST_MAX_MS && sendNotModifiedIfFresh(req, res, entry.etag)) {
        return;
      }
      if (!entry || entry.revision !== revision || now - entry.at > TODOS_LIST_CACHE_TTL_MS) {
        // Read before listing: a change that lands during the build must not be stamped as covered.
        const derivedAtBuild = await readTodoListDerivedRevision(ctx.dataDir);
        const data = await peekTodos(ctx.dataDir, cwd);
        const raw = JSON.stringify(await jsonTodosPayload(cwd, data, ctx, { lean }));
        const hash = createHash('sha1').update(raw).digest('base64url');
        const etag = `W/"${hash}"`;
        // `rev` lets the client skip a re-render without diffing the rows. It is
        // spliced in after hashing so the payload is serialized only once.
        const body = `{"rev":"${hash}",${raw.slice(1)}`;
        entry = { at: now, revision, derived: derivedAtBuild, body, etag };
        if (revision) {
          if (listCache.size > 32) listCache.clear();
          listCache.set(cacheKey, entry);
        }
      }
      // Minimal response doubles (tests, embedded callers) only implement json().
      if (typeof res.set !== 'function' || typeof res.send !== 'function') return res.json(JSON.parse(entry.body));
      res.set('ETag', entry.etag);
      res.set('Cache-Control', 'no-cache');
      if (req.fresh) return res.status(304).end();
      res.type('application/json');
      return res.send(entry.body);
    } catch (err) {
      return jsonTodosError(req, res, err);
    }
  });

  /**
   * Bounded keyset page of LIGHT rows (no body/plan/changelog/review/integration
   * material). Registered before `/api/todos/:id` so `page` is never an id.
   */
  app.get('/api/todos/page', async (req, res) => {
    try {
      const cwd = todosCwd(req);
      const q = req.query || {};
      const page = await getTodoRepository(ctx.dataDir).listPage(cwd, {
        status: q.status, review: q.review, parentId: q.parentId, q: q.q,
        sort: q.sort || 'updated', cursor: q.cursor, limit: q.limit,
      });
      return res.json({ ok: true, cwd, ...page });
    } catch (err) {
      return jsonTodosError(req, res, err);
    }
  });

  /** Counters by status and code-review state, optionally filtered. */
  app.get('/api/todos/counts', async (req, res) => {
    try {
      const cwd = todosCwd(req);
      const q = req.query || {};
      const counts = await getTodoRepository(ctx.dataDir).counts(cwd, {
        filter: { status: q.status, review: q.review, parentId: q.parentId, q: q.q },
      });
      return res.json({ ok: true, cwd, ...counts });
    } catch (err) {
      return jsonTodosError(req, res, err);
    }
  });

  /** Direct children of one todo (tree order), paged. */
  app.get('/api/todos/:id/children', async (req, res) => {
    try {
      const cwd = todosCwd(req);
      const q = req.query || {};
      const page = await getTodoRepository(ctx.dataDir).listChildren(cwd, req.params.id, { cursor: q.cursor, limit: q.limit });
      return res.json({ ok: true, cwd, parentId: req.params.id, ...page });
    } catch (err) {
      return jsonTodosError(req, res, err);
    }
  });

  /**
   * Refine/orchestrator loop state of one todo for the human UI (the `todo` chat widget reads the
   * round-cap stop from it). Agents read the same state through `workflow_show`.
   */
  app.get('/api/todos/:id/workflow-state', async (req, res) => {
    if (resolveReviewGateCallerFromRequest(req).kind !== 'session') {
      return res.status(403).json({ ok: false, error: 'forbidden', code: 'forbidden' });
    }
    try {
      const cwd = todosCwd(req);
      const todo = /** @type {any} */ (await getTodoById(ctx.dataDir, cwd, req.params.id));
      if (!todo) return res.status(404).json({ ok: false, error: msg(req, 'todo.notFound') });
      return res.json({ ok: true, todoId: todo.id, workflow: readTodoWorkflowState(todo.id, todoLinkedChatIds(todo)) });
    } catch (error) {
      return jsonTodosError(req, res, error);
    }
  });

  /**
   * One complete todo (body, plan, changelog) for the editor, which opens from
   * a lean list row. Point read: the same enrichment as the list, applied only
   * to the item, its ancestors and its subtree. Accepts a unique id prefix.
   */
  app.get('/api/todos/:id', async (req, res, next) => {
    // Literal GET routes registered later (`integrate-batch`, ...) share this shape.
    if (['usage', 'integrate-batch', 'page', 'counts'].includes(req.params.id)) return next();
    try {
      const cwd = todosCwd(req);
      const item = await getTodoRepository(ctx.dataDir).getDetail(cwd, req.params.id, {
        enrich: async (rows) => (await jsonTodosPayload(cwd, { version: 0, updatedAt: '', items: rows }, ctx)).items,
      });
      if (!item) {
        /** @type {Error & { code?: string }} */
        const error = new Error('Item not found');
        error.code = 'NOT_FOUND';
        throw error;
      }
      return res.json({ ok: true, cwd, item });
    } catch (err) {
      return jsonTodosError(req, res, err);
    }
  });

  /**
   * Workspace-wide TODO usage, read from the existing usage ledger.
   *
   * Registered before the parametric `/api/todos/:id*` routes so the literal
   * `usage` segment can never be captured as an id.
   */
  app.get('/api/todos/:id/history', async (req, res) => {
    try {
      const cwd = todosCwd(req);
      const item = await getTodoById(ctx.dataDir, cwd, req.params.id);
      if (!item) {
        /** @type {Error & { code?: string }} */
        const error = new Error('Item not found');
        error.code = 'NOT_FOUND';
        throw error;
      }
      const entries = buildTodoTimeline(item, listDelegationsForWorkspace(cwd));
      return res.json({ ok: true, todoId: item.id, cwd, entries });
    } catch (err) {
      return jsonTodosError(req, res, err);
    }
  });

  app.get('/api/todos/usage', async (req, res) => {
    try {
      const cwd = todosCwd(req);
      const loaded = await loadWorkspaceTodoUsage({
        dataDir: ctx.dataDir,
        cwd,
        query: req.query || {},
      });
      if (!loaded.ok) {
        /** @type {Error & { code?: string }} */
        const error = new Error(loaded.error);
        error.code = loaded.code;
        return jsonTodoUsageError(req, res, error);
      }
      return res.json({
        ok: true,
        window: describeUsageWindow(loaded.window),
        ...loaded.report,
      });
    } catch (err) {
      return jsonTodoUsageError(req, res, err);
    }
  });

  /**
   * Usage of one TODO, split into `own` (bound to this todo) and
   * `consolidated` (bound to its descendants).
   */
  app.get('/api/todos/:id/usage', async (req, res) => {
    try {
      const cwd = todosCwd(req);
      const loaded = await loadTodoUsage({
        dataDir: ctx.dataDir,
        cwd,
        todoId: req.params.id,
        query: req.query || {},
      });
      if (!loaded.ok) {
        /** @type {Error & { code?: string }} */
        const error = new Error(loaded.error);
        error.code = loaded.code;
        return jsonTodoUsageError(req, res, error);
      }
      return res.json({
        ok: true,
        todoId: loaded.todoId,
        todo: loaded.todo,
        window: describeUsageWindow(loaded.window),
        usage: loaded.usage,
      });
    } catch (err) {
      return jsonTodoUsageError(req, res, err);
    }
  });

  app.post('/api/todos', async (req, res) => {
    try {
      const cwd = todosCwd(req);
      const body = req.body || {};
      const reviewError = rejectServerManagedReview(body);
      if (reviewError) throw reviewError;
      const data = await addTodo(ctx.dataDir, cwd, {
        title: body.title,
        body: body.body,
        status: body.status,
        priority: body.priority,
        deferredUntil: body.deferredUntil ?? body.deferred_until,
        deferredReason: body.deferredReason ?? body.deferred_reason,
        idempotencyKey: body.idempotencyKey || body.idempotency_key,
        strictStatus: body.strictStatus === true,
        parentId: body.parentId ?? body.parent_id,
        siblingIndex: body.siblingIndex ?? body.sibling_index,
        assignee: body.assignee,
        runMode: body.runMode ?? body.run_mode,
        nonBlocking: body.nonBlocking ?? body.non_blocking,
        executionMode: body.executionMode ?? body.execution_mode,
        ...{ executionFolder: validateRequestExecutionFolder(req, body.executionFolder ?? body.execution_folder) },
        track: body.track,
        planning: body.planning,
        checking: body.checking,
        planner: body.planner,
        preset: body.preset,
        reviewerPair: body.reviewerPair ?? body.reviewer_pair,
        orchestratorChatId: body.orchestratorChatId ?? body.orchestrator_chat_id,
        sourceTodoId: body.sourceTodoId ?? body.source_todo_id,
        createdByChatId: body.createdByChatId ?? body.created_by_chat_id,
        sourceHarness: body.sourceHarness ?? body.source_harness,
      });
      const createCut = describeBodyTruncation(body.body);
      return res.json({
        ...(await jsonTodosPayload(cwd, data, ctx)),
        item: data.item,
        replayed: data.replayed === true,
        ...(createCut.truncated ? { truncated: true, truncatedChars: createCut.truncated_chars, maxBodyLen: createCut.max_body_len } : {}),
      });
    } catch (err) {
      return jsonTodosError(req, res, err);
    }
  });

  /**
   * On-demand, advisory-only AI summary for one todo shown in a chat widget.
   * Human session only, workspace-scoped; never modifies the todo.
   */
  app.post('/api/todos/:id/explain', async (req, res) => {
    if (!isHumanDecisionRequest(req)) return res.status(403).json({ ok: false, error: 'Human session required' });
    try {
      const cwd = todosCwd(req);
      const todo = await getTodoById(ctx.dataDir, cwd, req.params.id);
      if (!todo) {
        /** @type {Error & { code?: string }} */
        const error = new Error('Item not found');
        error.code = 'NOT_FOUND';
        throw error;
      }
      const actions = [];
      if (String(todo.plan?.markdown || '').trim() && !String(todo.plan?.approvedAt || '').trim()) actions.push('approve_plan');
      if (['idea', 'deferred'].includes(String(todo.status || ''))) actions.push('set_ready');
      if (['idea', 'ready'].includes(String(todo.status || ''))) actions.push('defer');
      const service = ctx.widgetExplainService || getWidgetExplainService();
      return res.json(await service.explainTodo(todo, {
        actions,
        lang: String(req.body?.lang || ''),
      }));
    } catch (err) {
      return jsonTodosError(req, res, err);
    }
  });

  app.patch('/api/todos/:id', async (req, res) => {
    const timingStart = process.env.CRETLI_TODO_TIMING === '1' ? performance.now() : null;
    if (timingStart != null) {
      takeWatcherLockTimings();
      res.once('finish', () => {
        const lock = takeWatcherLockTimings();
        const total = performance.now() - timingStart;
        console.log(
          `[todo-timing] PATCH /api/todos/${req.params.id} status=${res.statusCode} `
          + `total=${total.toFixed(1)}ms lockWait=${(lock?.waitMs ?? 0).toFixed(1)}ms `
          + `lockHold=${(lock?.holdMs ?? 0).toFixed(1)}ms locks=${lock?.acquisitions ?? 0}`,
        );
      });
    }
    try {
      const cwd = todosCwd(req);
      const id = req.params.id;
      const body = req.body || {};
      const reviewError = rejectServerManagedReview(body);
      if (reviewError) throw reviewError;
      const nextParent = readBodyAlias(body, 'parentId', 'parent_id');
      if (nextParent !== undefined) {
        const current = (await listTodos(ctx.dataDir, cwd)).items.find((row) => row.id === id) || null;
        if (current && readTodoParentId(current) !== String(nextParent || '').trim()) {
          const conflict = await worktreeSubtreeConflict(cwd, id);
          if (conflict) {
            return res.status(409).json({
              ok: false,
              error: msg(req, 'todo.worktreeReparentBlocked'),
              code: 'WORKTREE_REGISTRY_CONFLICT',
              conflictTodoId: conflict,
            });
          }
        }
      }
      // An over-long plan is rejected instead of being cut silently on save.
      const planOverflow = body.plan && typeof body.plan === 'object'
        ? describePlanMarkdownOverflow(body.plan.markdown)
        : null;
      if (planOverflow?.tooLong) {
        return res.status(400).json({
          ok: false,
          error: planOverflow.message,
          code: 'VALIDATION',
          field: 'plan.markdown',
          length: planOverflow.length,
          maxPlanLen: planOverflow.max_plan_len,
        });
      }
      const watcherPhasesInput = readBodyAlias(body, 'watcherPhases', 'watcher_phases');
      if (watcherPhasesInput !== undefined && watcherPhasesInput !== null) {
        const phasesError = validatePhasesInput(watcherPhasesInput);
        if (phasesError) {
          /** @type {Error & { code?: string }} */
          const error = new Error(phasesError);
          error.code = 'VALIDATION';
          throw error;
        }
      }
      // Review gate (D1): identity from the signed token only, never body.chatId.
      const reviewGate = await checkReviewGateForTodoWrite({
        dataDir: ctx.dataDir,
        workspaceFolder: cwd,
        todoId: id,
        patch: { status: body.status },
        caller: resolveReviewGateCallerFromRequest(req),
      });
      const executionFolder = validateRequestExecutionFolder(req, readBodyAlias(body, 'executionFolder', 'execution_folder'));
      if (executionFolder !== undefined) {
        const current = (await listTodos(ctx.dataDir, cwd)).items.find((it) => it.id === id);
        if ((/** @type {any} */ (current)?.executionFolder || '') !== executionFolder) {
          const conflict = await worktreeSubtreeConflict(cwd, id);
          if (conflict) {
            return res.status(409).json({
              ok: false,
              error: 'Cannot change the execution folder while the todo tree has a live worktree',
              code: 'execution_folder_locked',
              conflictTodoId: conflict,
            });
          }
        }
      }
      let data = await updateTodo(ctx.dataDir, cwd, id, {
        executionFolder,
        title: body.title,
        body: body.body,
        status: body.status,
        priority: body.priority,
        deferredUntil: readBodyAlias(body, 'deferredUntil', 'deferred_until'),
        deferredReason: readBodyAlias(body, 'deferredReason', 'deferred_reason'),
        chatId: body.chatId,
        // UI approval deliberately carries no approvedBy: provenance is written
        // only by the operator MCP tool, so a REST caller cannot forge it.
        plan: body.plan && typeof body.plan === 'object' ? (({ approvedBy: _ignored, ...rest }) => rest)(body.plan) : body.plan,
        appendChangelog: body.plan?.approvedAt ? { kind: 'note', text: '[plan-approved]' } : body.appendChangelog,
        linkedChatId: body.linkedChatId,
        sourceHarness: body.sourceHarness,
        expectedUpdatedAt: body.expectedUpdatedAt || body.expected_updated_at,
        strictStatus: body.strictStatus === true,
        parentId: readBodyAlias(body, 'parentId', 'parent_id'),
        siblingIndex: readBodyAlias(body, 'siblingIndex', 'sibling_index'),
        assignee: body.assignee,
        runMode: readBodyAlias(body, 'runMode', 'run_mode'),
        nonBlocking: readBodyAlias(body, 'nonBlocking', 'non_blocking'),
        executionMode: readBodyAlias(body, 'executionMode', 'execution_mode'),
        track: body.track,
        planning: body.planning,
        checking: body.checking,
        planner: body.planner,
        preset: body.preset,
        reviewerPair: readBodyAlias(body, 'reviewerPair', 'reviewer_pair'),
        orchestratorChatId: readBodyAlias(body, 'orchestratorChatId', 'orchestrator_chat_id'),
        sourceTodoId: readBodyAlias(body, 'sourceTodoId', 'source_todo_id'),
        moveToLater: readBodyAlias(body, 'moveToLater', 'move_to_later'),
        restoreToTree: readBodyAlias(body, 'restoreToTree', 'restore_to_tree'),
        watcherPhases: watcherPhasesInput,
        preventTrackDowngrade: resolveReviewGateCallerFromRequest(req).kind !== 'session',
      });
      await reviewGate.afterWrite();
      // Reuse the saved document unless a later writer (review-gate bookkeeping,
      // the `done` checkpoint) touched the file after it.
      if (!(await isTodosDocCurrent(ctx.dataDir, cwd, data))) data = await listTodos(ctx.dataDir, cwd);
      if (body.plan !== undefined) {
        const markdownChanged = body.plan === null
          || (typeof body.plan === 'object' && body.plan.markdown !== undefined);
        await afterTodoPlanWrite({ dataDir: ctx.dataDir, workspaceFolder: cwd, todoId: id, markdownChanged });
        if (markdownChanged && !(await isTodosDocCurrent(ctx.dataDir, cwd, data))) data = await listTodos(ctx.dataDir, cwd);
      }
      const bodyCut = describeBodyTruncation(body.body);
      // The UI asks for the lean list: the full payload of a large workspace is
      // many MB and made every save (e.g. plan approval) slow. `item` is always
      // complete, so the client can seed its detail cache from it. Callers that
      // only need the updated item and its ancestors (e.g. chat widgets) can pass
      // `itemOnly=1` to skip enriching and sending the entire workspace list.
      const lean = req.query?.slim === '1' || req.query?.slim === 'true';
      const itemOnly = req.query?.itemOnly === '1' || req.query?.itemOnly === 'true';
      const payloadData = itemOnly ? { ...data, items: collectTodoItemNeighborhood(data.items, id) } : data;
      const { fullItem, ...payload } = await jsonTodosPayload(cwd, payloadData, ctx, { lean, fullItemId: id });
      const truncation = bodyCut.truncated ? { truncated: true, truncatedChars: bodyCut.truncated_chars, maxBodyLen: bodyCut.max_body_len } : {};
      if (itemOnly) {
        // Only the updated item and its ancestors, as `affectedItems` instead of the workspace list.
        const { items: affectedItems, ...meta } = payload;
        return res.json({ ...meta, item: fullItem, affectedItems, ...truncation });
      }
      return res.json({ ...payload, item: fullItem, ...truncation });
    } catch (err) {
      return jsonTodosError(req, res, err);
    }
  });

  /**
   * Smart merge: prepare the worktree diff and open an agent chat in the logical
   * workspace whose job is to merge the worktree result by hand (the deterministic
   * three-way apply refused it). The chat is deliberately NOT bound to the todo or
   * its worktree, so the agent works on the real workspace.
   */
  app.post('/api/todos/:id/smart-merge', async (req, res) => {
    try {
      const cwd = todosCwd(req);
      const body = req.body || {};
      const chatWorkspace = resolveTodoChatWorkspace(body, undefined);
      if (!chatWorkspace.ok && chatWorkspace.code !== 'workspace-scope-required') {
        return res.status(400).json({ ok: false, error: chatWorkspace.code, code: chatWorkspace.code });
      }
      if (refuseWhenIntegrationLocked(req, res, cwd)) return undefined;
      const built = await buildSmartMergeRequest({
        todoId: req.params.id,
        workspaceFolder: cwd,
        dataDir: ctx.dataDir,
        conflicts: body.conflicts,
        baseUrl: ctx.getLocalCallbackBaseUrl(),
        insecureTls: ctx.useHttps,
        deps: ctx.worktreeDeps,
      });
      if (!built.ok) {
        const status = built.reason === 'not_found' ? 404 : built.reason === 'no_worktree' || built.reason === 'busy' ? 409 : 500;
        return res.status(status).json({ ok: false, error: built.reason || 'smart merge failed' });
      }
      const transport = normalizeAgentTransport(body.agentTransport);
      if (transport === 'sdk' && !getEffectiveCursorApiKey()) {
        return res.status(503).json({ ok: false, error: msg(req, 'sdk.noApiKey') });
      }
      const model = resolveTodoStartModel(transport, body.model, ctx.agentModel);
      let chat;
      try {
        chat = await addChatAsync(randomUUID(), built.title, chatWorkspace.workspaceFile, body.workspaceFolder || null, model || undefined, {
          workspaceId: chatWorkspace.workspaceId,
          agentTransport: transport,
          sdkMode: 'agent',
          todoId: built.targetId,
        });
      } catch (error) {
        await rollbackIntegrationRequest({ dataDir: ctx.dataDir, workspaceFolder: cwd, targetId: built.targetId, todoId: req.params.id });
        throw error;
      }
      // Pin the chat to the todo (history + chats tab) without binding it to the worktree.
      const lock = await bindSingleFlow(req, res, cwd, built, chat);
      if (!lock) return undefined;
      return res.json({ ok: true, chat, initialPrompt: built.prompt, initialDisplayText: buildAutomaticRunLabel('Integration', [built.title]), targetId: built.targetId });
    } catch (err) {
      return jsonTodosError(req, res, err);
    }
  });

  /**
   * Verify integration: open an agent chat in the logical workspace that checks a
   * finished todo (no live worktree) is in the checked-out branch and records the
   * integration proof, closing the todo as integrated.
   */
  app.post('/api/todos/:id/verify-integration', async (req, res) => {
    try {
      const cwd = todosCwd(req);
      const body = req.body || {};
      const chatWorkspace = resolveTodoChatWorkspace(body, undefined);
      if (!chatWorkspace.ok && chatWorkspace.code !== 'workspace-scope-required') {
        return res.status(400).json({ ok: false, error: chatWorkspace.code, code: chatWorkspace.code });
      }
      if (refuseWhenIntegrationLocked(req, res, cwd)) return undefined;
      const built = await buildVerifyIntegrationRequest({ todoId: req.params.id, workspaceFolder: cwd, dataDir: ctx.dataDir });
      if (!built.ok) {
        const status = built.reason === 'not_found' ? 404 : 409;
        return res.status(status).json({ ok: false, error: built.reason || 'verify integration failed' });
      }
      const transport = normalizeAgentTransport(body.agentTransport);
      if (transport === 'sdk' && !getEffectiveCursorApiKey()) {
        return res.status(503).json({ ok: false, error: msg(req, 'sdk.noApiKey') });
      }
      const model = resolveTodoStartModel(transport, body.model, ctx.agentModel);
      let chat;
      try {
        chat = await addChatAsync(randomUUID(), built.title, chatWorkspace.workspaceFile, body.workspaceFolder || null, model || undefined, {
          workspaceId: chatWorkspace.workspaceId,
          agentTransport: transport,
          sdkMode: 'agent',
          todoId: built.targetId,
        });
      } catch (error) {
        await rollbackIntegrationRequest({ dataDir: ctx.dataDir, workspaceFolder: cwd, targetId: built.targetId, todoId: req.params.id });
        throw error;
      }
      // Pin the chat to the todo (history + chats tab) without binding it to the worktree.
      const lock = await bindSingleFlow(req, res, cwd, built, chat);
      if (!lock) return undefined;
      return res.json({ ok: true, chat, initialPrompt: built.prompt, initialDisplayText: buildAutomaticRunLabel('Integration', [built.title]), targetId: built.targetId });
    } catch (err) {
      return jsonTodosError(req, res, err);
    }
  });

  /**
   * Accept the open scope proposal of a leaf (a `needs_rescope` report): the
   * proposed files join `## Leaf scope`, the leaf's blocked backoff and failure
   * counters are cleared and the next cycle resumes from the existing diff.
   * Body: `{ files?: string[], expectedUpdatedAt?: string }`; `files` accepts a
   * subset of the proposal.
   */
  app.post('/api/todos/:id/scope-request/accept', async (req, res) => {
    try {
      const cwd = todosCwd(req);
      const body = req.body || {};
      const result = await acceptWorkspaceWatcherScopeRequest({
        dataDir: ctx.dataDir,
        workspaceFolder: cwd,
        todoId: req.params.id,
        files: Array.isArray(body.files) ? body.files : undefined,
        expectedUpdatedAt: typeof body.expectedUpdatedAt === 'string' ? body.expectedUpdatedAt : undefined,
        actor: 'the Todo panel',
      });
      if ('code' in result) {
        const status = result.code === 'NOT_FOUND' ? 404 : result.code === 'CONFLICT' ? 409 : 400;
        return res.status(status).json({ ok: false, error: result.message, code: result.code });
      }
      const { scheduleWorkspaceWatcherAutopilot } = await import('../workspace-watcher-event-schedule.js');
      scheduleWorkspaceWatcherAutopilot({ workspaceFolder: cwd, dataDir: ctx.dataDir });
      return res.json(result);
    } catch (err) {
      return jsonTodosError(req, res, err);
    }
  });

  /**
   * Reject the open scope proposal of a leaf: the `## Scope request` section is
   * removed, a changelog note is added and the blocked backoff stays in place.
   * Body: `{ reason?: string, expectedUpdatedAt?: string }`.
   */
  app.post('/api/todos/:id/scope-request/reject', async (req, res) => {
    try {
      const cwd = todosCwd(req);
      const body = req.body || {};
      const result = await rejectWorkspaceWatcherScopeRequest({
        dataDir: ctx.dataDir,
        workspaceFolder: cwd,
        todoId: req.params.id,
        reason: typeof body.reason === 'string' ? body.reason : undefined,
        expectedUpdatedAt: typeof body.expectedUpdatedAt === 'string' ? body.expectedUpdatedAt : undefined,
        actor: 'the Todo panel',
      });
      if ('code' in result) {
        const status = result.code === 'NOT_FOUND' ? 404 : result.code === 'CONFLICT' ? 409 : 400;
        return res.status(status).json({ ok: false, error: result.message, code: result.code });
      }
      return res.json(result);
    } catch (err) {
      return jsonTodosError(req, res, err);
    }
  });

  /**
   * Manual integration of a worktree-backed tree. Any node of the tree may be
   * named; the action resolves the ROOT that owns the worktree. `merge` is the
   * explicit human "integrate with workspace" step: prepare when needed, then
   * apply the guarded three-way merge. `confirm` marks the todo done (which
   * unblocks sequential siblings); `reject` returns it to `ready` with a reason
   * and preserves the worktree for a retry. Nothing is ever committed, pushed or
   * merged at the Git level.
   *
   * Lock gating: prepare / merge / apply and reject / invalidate are checked in
   * the route; confirm / no-code are checked in lib code for REST and MCP alike.
   * This route is the human attestation, so it passes `humanAttested: true` for
   * those two actions only.
   */
  app.post('/api/todos/:id/integration', async (req, res) => {
    try {
      const cwd = todosCwd(req);
      const id = req.params.id;
      const body = req.body || {};
      const action = String(body.action || '').trim().toLowerCase();
      const proofBody = body.proof && typeof body.proof === 'object' ? body.proof : body;
      if (action !== 'confirm' && action !== 'reject' && action !== 'prepare' && action !== 'apply' && action !== 'merge' && action !== 'invalidate' && action !== 'no-code') {
        return res.status(400).json({ ok: false, error: 'action must be prepare, merge, apply, confirm, reject, invalidate or no-code' });
      }
      if ((action === 'prepare' || action === 'merge' || action === 'apply') && refuseWhenIntegrationLocked(req, res, cwd)) {
        return undefined;
      }
      // reject / invalidate rewrite integration state a running flow depends on;
      // only the todo owning a `single` lock may do so (that also releases it).
      if ((action === 'reject' || action === 'invalidate') && await refuseWhenLockedForOthers(req, res, cwd, id)) {
        return undefined;
      }
      let result;
      if (action === 'prepare') {
        result = await prepareManualTodoIntegration({
          todoId: id,
          workspaceFolder: cwd,
          dataDir: ctx.dataDir,
        });
      } else if (action === 'merge') {
        result = await mergeWorkspaceTodoIntegration({
          todoId: id,
          workspaceFolder: cwd,
          dataDir: ctx.dataDir,
          deps: ctx.worktreeDeps,
        });
      } else if (action === 'apply') {
        result = await applyWorkspaceTodoIntegration({ todoId: id, workspaceFolder: cwd, dataDir: ctx.dataDir, deps: ctx.worktreeDeps });
      } else if (action === 'confirm') {
        const readProof = (/** @type {Record<string, any>} */ row, /** @type {unknown} */ repoFolder) => ({
          commit: row.commit,
          targetBranch: row.targetBranch || row.target_branch,
          targetCommit: row.targetCommit || row.target_commit,
          sourceCommit: row.sourceCommit || row.source_commit,
          materialRevision: row.materialRevision || row.material_revision,
          changeRef: row.changeRef || row.change_ref,
          changeAttested: row.changeAttested === true || row.change_attested === true,
          scope: row.scope,
          simple: row.simple === true,
          ...(String(repoFolder || '').trim() ? { repoFolder: String(repoFolder).trim() } : {}),
        });
        // A scoped request names its workspace; a bare router (unit tests) may pass it in the body.
        const scope = /** @type {any} */ (req).requestScope || { workspaceFile: body.workspaceFile, workspaceId: body.workspaceId };
        result = await confirmWorkspaceTodoIntegration({
          todoId: id,
          workspaceFolder: cwd,
          dataDir: ctx.dataDir,
          // The UI click is the operator's attestation: it must not be refused
          // by a lock owned by an agent. Only this REST path sets the marker.
          humanAttested: true,
          expectedUpdatedAt: body.expectedUpdatedAt || body.expected_updated_at,
          // repoFolder / proofs[] select repositories of the request's workspace.
          workspaceFile: String(scope.workspaceFile || ''),
          workspaceId: String(scope.workspaceId || ''),
          proof: readProof(proofBody, proofBody.repoFolder || proofBody.repo_folder || body.repoFolder || body.repo_folder),
          ...(Array.isArray(body.proofs)
            ? { proofs: body.proofs.map((/** @type {any} */ row) => readProof(row && typeof row === 'object' ? row : {}, row?.repoFolder || row?.repo_folder)) }
            : {}),
        });
      } else if (action === 'invalidate') {
        result = await invalidateTodoIntegrationProof({
          todoId: id,
          workspaceFolder: cwd,
          dataDir: ctx.dataDir,
          expectedUpdatedAt: body.expectedUpdatedAt || body.expected_updated_at,
          reason: body.reason,
        });
      } else if (action === 'no-code') {
        result = await markTodoIntegrationNoCode({
          todoId: id,
          workspaceFolder: cwd,
          dataDir: ctx.dataDir,
          // Same human attestation as confirm (see above).
          humanAttested: true,
          expectedUpdatedAt: body.expectedUpdatedAt || body.expected_updated_at,
          reason: body.reason,
        });
      } else {
        result = await rejectWorkspaceTodoIntegration({
          todoId: id,
          workspaceFolder: cwd,
          dataDir: ctx.dataDir,
          expectedUpdatedAt: body.expectedUpdatedAt || body.expected_updated_at,
          reason: body.reason,
        });
      }
      if (!result.ok) {
        const status = result.reason === 'not_found' ? 404
          : result.reason === 'conflict' || result.reason === 'not_ready' || result.reason === 'integration_ready' || result.reason === 'not_done'
            || result.reason === 'not_root' || result.reason === 'no_worktree'
            || result.reason === 'integration_conflict' || result.reason === 'already_applied'
            || result.reason === 'busy' || result.reason === 'integration_locked' || result.reason === 'already_integrated' || result.reason === 'target_commit_not_on_branch'
            || result.reason === 'target_ref_missing' || result.reason === 'material_revision_mismatch' || result.reason === 'git_ownership'
            || result.reason === 'worktree_changes_not_integrated' ? 409
            : result.reason === 'git_unavailable' ? 503
            : ['invalid_target_branch', 'full_commit_required', 'task_change_link_required', 'expected_revision_required', 'reason_required', 'validation',
              'repo_folder_invalid', 'repo_folder_not_in_workspace', 'repo_folder_ambiguous', 'repo_folder_required', 'repo_not_git', 'repo_proof_duplicate', 'proofs_invalid'].includes(result.reason) ? 400 : 500;
        return res.status(status).json({
          ok: false,
          error: result.reason || 'integration failed',
          ...(result.detail ? { detail: result.detail } : {}),
          ...(result.repoFolder ? { repoFolder: result.repoFolder } : {}),
          conflicts: Array.isArray(result.conflicts) ? result.conflicts : [],
        });
      }
      const data = await listTodos(ctx.dataDir, cwd);
      return res.json({
        ...(await jsonTodosPayload(cwd, data, ctx)),
        applied: result.applied === true,
        alreadyApplied: result.alreadyApplied === true,
        conflicts: Array.isArray(result.conflicts) ? result.conflicts : [],
        item: data.items.find((row) => row.id === (result.targetId || id)) || null,
      });
    } catch (err) {
      return jsonTodosError(req, res, err);
    }
  });

  app.delete('/api/todos/:id', async (req, res) => {
    try {
      const cwd = todosCwd(req);
      const id = req.params.id;
      // Deleting a subtree that still owns a live worktree would orphan the
      // registry record and its diff; refuse unless the client explicitly
      // confirms the discard with `?force=true`.
      const force = String(req.query?.force || req.body?.force || '') === 'true';
      const conflict = await worktreeSubtreeConflict(cwd, id);
      if (conflict && !force) {
        return res.status(409).json({
          ok: false,
          error: msg(req, 'todo.worktreeDeleteBlocked'),
          code: 'WORKTREE_REGISTRY_CONFLICT',
          conflictTodoId: conflict,
        });
      }
      const { doc, removedItems } = await deleteTodo(ctx.dataDir, cwd, id);
      // Plan sync links chat -> todo without setting todo.chatId, so unlink by
      // both directions.
      const removedIds = new Set((removedItems || []).map((row) => String(row?.id || '')));
      const chatIds = new Set((removedItems || []).map((row) => row?.chatId).filter(Boolean));
      (await loadChatsAsync()).forEach((chat) => {
        if (removedIds.has(String(chat?.todoId || ''))) chatIds.add(chat.id);
      });
      for (const chatId of chatIds) await updateChatAsync(chatId, { todoId: null });
      return res.json(await jsonTodosPayload(cwd, doc, ctx));
    } catch (err) {
      return jsonTodosError(req, res, err);
    }
  });

  /**
   * Non-creating read of the watcher row policy. The manual start resolves the
   * tree ROOT's execution mode against this default; a workspace without a
   * watcher row simply gets the product default (`project`).
   *
   * @param {string} cwd
   * @returns {Record<string, any> | null}
   */
  function readManualPolicy(cwd) {
    if (typeof ctx.loadWatcherPolicy !== 'function') return null;
    try {
      const row = ctx.loadWatcherPolicy(cwd);
      const legacy = row?.policy && typeof row.policy === 'object' ? row.policy : null;
      // The saved execution settings win over the legacy watcher policy.
      return applyExecutionSettingsToPolicy(legacy, cwd, ctx.dataDir);
    } catch {
      return null;
    }
  }

  /**
   * @param {string} chatId
   * @returns {boolean}
   */
  function chatRunBusy(chatId) {
    const probe = typeof ctx.probeChatRunLiveness === 'function' ? ctx.probeChatRunLiveness : null;
    if (!probe || !chatId) return true;
    try {
      const result = probe({ chatId });
      if (result?.known === true) return result.busy !== false;
      // Cold rooms and deleted chats have no live run. Probe failures keep
      // ownership frozen until liveness can be established.
      return !['chat_missing', 'state_missing', 'adapter_missing'].includes(result?.reason);
    } catch {
      return true;
    }
  }

  /** Build the read-only warm-chat choice list from current process state. */
  async function todoReuseCandidates(cwd, todoId, executionFolder = '') {
    const items = (await listTodos(ctx.dataDir, cwd)).items;
    const chats = (await loadChatsAsync()).filter((chat) => {
      const folder = String(chat?.workspaceFolder || '').trim();
      return !folder || path.resolve(folder) === path.resolve(cwd);
    });
    const delegations = listDelegationsForWorkspace(cwd, { dataDir: ctx.dataDir });
    const activeDelegations = delegations.filter((row) => isDelegationSlotOccupied(row));
    const watcher = getWorkspaceWatcher(cwd, { dataDir: ctx.dataDir });
    const cycles = getWorkspaceWatcherActiveCycles(watcher);
    const cycleChatIds = new Set(cycles.map((cycle) => String(cycle?.chatId || '')).filter(Boolean));
    const watcherCycleTodoIds = cycles.flatMap((cycle) => Array.isArray(cycle?.todoIds) ? cycle.todoIds : []);
    const activeChatIds = chats.filter((chat) => chatRunBusy(chat.id)).map((chat) => chat.id);
    const limits = todoReuseLimits();
    return resolveTodoReuseCandidates({
      items,
      todoId,
      chats,
      delegations,
      ownerInputs: { activeChatIds, activeDelegations, chatRows: chats, now: Date.now() },
      watcherCycleTodoIds,
      getCacheFreshness,
      isChatBusy: chatRunBusy,
      hasActiveDelegations: (chatId) => activeDelegations.some((row) => String(row?.controllerChatId || row?.parentChatId || '') === chatId),
      isWatcherCycleChat: (chatId) => cycleChatIds.has(String(chatId || '')),
      isReserved: isReuseChatReserved,
      executionFolder,
      ...limits,
    });
  }

  app.get('/api/todos/:id/reuse-candidates', async (req, res) => {
    try {
      const cwd = todosCwd(req);
      const todoId = req.params.id;
      const items = (await listTodos(ctx.dataDir, cwd)).items;
      const todo = items.find((row) => row.id === todoId);
      if (!todo) return res.status(404).json({ ok: false, error: msg(req, 'todo.notFound') });
      const { rootId } = resolveManualTodoRoot(items, todoId);
      const executionFolder = String(readLiveWorktreeRecord(rootId, ctx.dataDir)?.worktreePath || '');
      return res.json({ ok: true, candidates: await todoReuseCandidates(cwd, todoId, executionFolder) });
    } catch (error) {
      return jsonTodosError(req, res, error);
    }
  });

  /**
   * Map a thrown start error to an HTTP status + i18n key. Worktree failures
   * carry their own stable code; everything else reuses the todo error shape.
   *
   * @param {unknown} error
   * @returns {{ status: number, key: string, code?: string, details?: Record<string, any>, vars?: Record<string, string> }}
   */
  function classifyStartError(/** @type {Record<string, any>} */ error) {
    if (error && typeof error === 'object' && typeof error.key === 'string') {
      return /** @type {any} */ (error);
    }
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code || '') : '';
    if (code === 'NOT_FOUND') return { status: 404, key: 'todo.notFound' };
    if (code === 'TODO_START_ACTIVE') return { status: 409, key: 'todo.startAlreadyActive', code, details: error.details };
    // A stale start revision is the same edit conflict the todo PATCH reports.
    if (code === 'CONFLICT' || code === 'TODO_START_STALE') return { status: 409, key: 'todo.conflict', code: 'CONFLICT' };
    if (code === 'NO_WORKSPACE') return { status: 400, key: 'files.noWorkspace' };
    if (code === 'VALIDATION') return { status: 400, key: 'todo.titleRequired' };
    return { status: 500, key: 'todo.saveError' };
  }

  /**
   * The full manual start: resolve the tree root, prepare its worktree (without
   * blocking on a long prepare for the fast paths), then reuse or create the
   * chat with the frozen execution folder. Failing work happens before
   * `addChat` and before the `doing` transition, so a refusal never leaves a
   * half-created chat or an orphan `doing` row.
   *
   * @param {{ cwd: string, todoId: string, body: Record<string, any>, forceNew: boolean, req: Record<string, any> }} input
   * @returns {Promise<Record<string, any>>}
   */
  async function executeTodoAgentStart(input) {
    const mode = ['plan', 'refine', 'full'].includes(String(input?.body?.mode || '')) ? String(input.body.mode) : '';
    if (!mode) return executeTodoAgentStartUnreserved(input);
    const key = `${path.resolve(input.cwd)}\0${input.todoId}\0${mode}`;
    const humanForce = input.body.force === true && resolveReviewGateCallerFromRequest(input.req).kind === 'session';
    const pending = todoStartReservations.get(key);
    if (pending && !humanForce) {
      const completed = await pending.promise;
      if (completed.chatId) {
        throw { status: 409, key: 'todo.startAlreadyActive', code: 'TODO_START_ACTIVE', details: { chatId: completed.chatId, mode } };
      }
      return executeTodoAgentStart(input);
    }
    let settle;
    const promise = new Promise((resolve) => { settle = resolve; });
    const reservation = { promise };
    if (!humanForce) todoStartReservations.set(key, reservation);
    try {
      const result = await executeTodoAgentStartUnreserved(input);
      settle({ chatId: String(result?.chat?.id || '') });
      return result;
    } catch (error) {
      settle({ chatId: '' });
      throw error;
    } finally {
      if (todoStartReservations.get(key) === reservation) todoStartReservations.delete(key);
    }
  }

  async function executeTodoAgentStartUnreserved(input) {
    const workspaceScope = resolveTodoChatWorkspace(input?.body || {}, undefined);
    if (!workspaceScope.ok && workspaceScope.code !== 'workspace-scope-required') {
      throw { status: 400, key: 'todo.saveError', code: workspaceScope.code };
    }
    const reuseChatId = String(input?.body?.reuseChatId || input?.body?.reuse_chat_id || '').trim();
    if (reuseChatId && (input.forceNew === true || input?.body?.forceNew === true || input?.body?.mode)) {
      throw { status: 400, key: 'todo.reuseInvalid', code: 'TODO_REUSE_INVALID' };
    }
    if (reuseChatId && !String(input?.body?.expectedUpdatedAt || input?.body?.expected_updated_at || '').trim()) {
      throw { status: 400, key: 'todo.reuseExpectedRevision', code: 'TODO_REUSE_INVALID' };
    }
    const reuseOwner = randomUUID();
    if (reuseChatId && !reserveReuseChat(reuseChatId, input.todoId, undefined, undefined, reuseOwner)) {
      throw { status: 409, key: 'todo.reuseNotEligible', code: 'TODO_REUSE_NOT_ELIGIBLE', details: { reason: 'reserved' } };
    }
    try {
      return await executeTodoAgentStartReserved(input, reuseChatId, reuseOwner);
    } finally {
      if (reuseChatId) releaseReuseChat(reuseChatId, input.todoId, reuseOwner);
    }
  }

  async function executeTodoAgentStartReserved(input, reuseChatId = '', reuseOwner = '') {
    const { cwd, todoId, body } = input;
    // A refine start is a side chat for the plan review loop: always a fresh
    // chat, and it never takes over the todo's executor chat or its status.
    const initialTodo = /** @type {any} */ (await getTodoById(ctx.dataDir, cwd, todoId));
    const initialItems = (await listTodos(ctx.dataDir, cwd)).items;
    const refine = body.mode === 'refine' || (isFeedbackDerivedTodo(initialItems, initialTodo)
      && !String(initialTodo?.plan?.approvedAt || '').trim());
    const activeMode = refine ? 'refine' : ['plan', 'full'].includes(String(body.mode || '')) ? String(body.mode) : '';
    const humanForce = body.force === true && resolveReviewGateCallerFromRequest(input.req).kind === 'session';
    if (activeMode && !humanForce) {
      const active = await resolveActiveTodoStart(initialTodo, { probeChatRunLiveness: ctx.probeChatRunLiveness, getChat: getChatByIdAsync });
      if (active?.mode === activeMode) {
        throw { status: 409, key: 'todo.startAlreadyActive', code: 'TODO_START_ACTIVE', details: { chatId: active.chatId, mode: active.mode } };
      }
    }
    // A full start is the per-todo orchestrator: a fresh chat that becomes the
    // root's orchestrator_chat_id (unlike refine).
    const draft = body.mode === 'plan' && !refine;
    const planOnly = refine || draft;
    const full = body.mode === 'full' && !refine;
    const forceNew = input.forceNew === true || planOnly || full;
    let todo = await getTodoById(ctx.dataDir, cwd, todoId);
    if (!todo) throw { status: 404, key: 'todo.notFound' };
    if (body.expectedUpdatedAt && todo.updatedAt !== body.expectedUpdatedAt) {
      throw { status: 409, code: 'TODO_START_STALE' };
    }
    // Same snapshot as `initialItems`: nothing writes between the two reads.
    const allItems = initialItems;
    if (isTodoBranchBlocked(allItems, todo)) {
      const block = resolveTodoStartBlock(allItems, todo);
      throw { status: 409, key: todoStartBlockKey(block), vars: { title: block?.title || '' } };
    }
    const { rootId, root: resolvedRoot } = resolveManualTodoRoot(allItems, todoId);
    const rootMaterial = allItems.find((row) => String(row.id) === String(rootId)) || todo;
    const repositoryBinding = validateTodoRepositoryBinding({ workspaceFolder: cwd, todo: rootMaterial, items: allItems });
    if (!repositoryBinding.ok) throw { status: 409, key: 'todo.repositoryMismatch', code: 'TODO_REPOSITORY_MISMATCH' };
    const requestedExecutionMode = String(body.executionMode || body.execution_mode || '').trim();
    const root = requestedExecutionMode === 'worktree' || requestedExecutionMode === 'project'
      ? { ...resolvedRoot, executionMode: requestedExecutionMode }
      : resolvedRoot;
    // Plan work stays read-only in the project folder, unless the human asked
    // for a worktree when starting a draft plan.
    const keepsProjectFolder = planOnly && !(draft && requestedExecutionMode === 'worktree');
    const policy = readManualPolicy(cwd);
    const lineage = collectManualLineageTodoIds(allItems, rootId);
    // An explicit `project` start never silently falls back to a frozen
    // worktree: the caller must opt in to releasing it (the directory and its
    // branch stay on disk; only the live record is closed).
    const releaseRequested = body.releaseWorktree === true || body.release_worktree === true;
    let releasedWorktree = false;
    if (requestedExecutionMode === 'project' && readLiveWorktreeRecord(rootId, ctx.dataDir)) {
      if (!releaseRequested) {
        throw { status: 409, key: 'todo.worktreeFrozen', code: 'WORKTREE_FROZEN' };
      }
      try {
        releaseWorktree({
          todoId: rootId,
          registryOptions: worktreeRegistryOptions(ctx.dataDir),
          hasActiveAgent: (/** @type {Record<string, any>} */ record) => (Array.isArray(record.chats) ? record.chats : []).some(chatRunBusy),
        });
      } catch (error) {
        const described = describeManualWorktreeError(error);
        throw { status: described.status, key: described.key, code: described.code };
      }
      await updateTodo(ctx.dataDir, cwd, rootId, { executionMode: 'project' });
      releasedWorktree = true;
    }
    // Release completed integration history, then adopt a single active leaf.
    // Remaining live descendants still block mixing the two keyings.
    if (!keepsProjectFolder) adoptTreeWorktreeOnRoot({ rootId, lineage, items: allItems, workspaceFolder: cwd, dataDir: ctx.dataDir, hasActiveAgent: (record) => (Array.isArray(record.chats) ? record.chats : []).some(chatRunBusy) });
    const conflictId = keepsProjectFolder
      ? null
      : lineage.find((id) => id !== rootId && readLiveWorktreeRecord(id, ctx.dataDir));
    if (conflictId) {
      throw {
        status: 409,
        key: 'todo.worktreeMixing',
        code: 'WORKTREE_REGISTRY_CONFLICT',
        details: { conflictTodoId: conflictId },
      };
    }
    let prepared;
    try {
      prepared = await prepareWorkspaceWatcherExecution({
        todoId: rootId,
        workspaceFolder: cwd,
        todo: root,
        policy,
        dataDir: ctx.dataDir,
        lineageTodoIds: lineage,
        lockKey: rootId,
        // A manual start must not dead-end on a settings form scoped to another
        // workspace: derive and persist the layout from the workspace itself.
        allowSuggestedLayout: true,
        // Continuing a tree in a new chat must not reinstall dependencies in a
        // worktree that is already prepared; the route answers synchronously
        // for that case (see manualStartNeedsAsyncPrepare).
        reuseActivePrepare: true,
        hasActiveAgent: buildWorktreeActiveAgentCheck(ctx.probeChatRunLiveness),
        // Plan refinement is read-only review work in the project folder. It
        // must not prepare, reuse, or otherwise enter the todo's worktree.
        planOnly: keepsProjectFolder,
        // Leave unset so the resolved policy (saved or suggested `head`) applies;
        // forcing `block` here contradicted the settings view and the Watcher.
        dirtyPolicy: body.dirtyPolicy || undefined,
        deps: ctx.worktreeDeps,
      });
    } catch (error) {
      const described = describeManualWorktreeError(error);
      // Prefer the sanitized prepare output, retaining dirty paths for other errors.
      const details = described.details ?? error?.details;
      throw { ...described, ...(details ? { details } : {}) };
    }
    // The human picked the other mode in the start dialog: keep it on the root,
    // so later starts and the Watcher resolve the same folder as this chat.
    if (body.persistExecutionMode === true && !keepsProjectFolder && !input.body?.reuseChatId
      && (requestedExecutionMode === 'worktree' || requestedExecutionMode === 'project')
      && resolvedRoot && resolvedRoot.executionMode !== requestedExecutionMode) {
      await updateTodo(ctx.dataDir, cwd, rootId, { executionMode: requestedExecutionMode });
    }
    const executionFolder = prepared.mode === 'worktree' ? prepared.executionFolder : '';
    if (executionFolder && !(await todoRepositoryMatches(cwd, executionFolder))) {
      throw { status: 409, key: 'todo.repositoryMismatch', code: 'TODO_REPOSITORY_MISMATCH' };
    }
    const hasChildren = allItems.some((/** @type {Record<string, any>} */ row) => String(row?.parentId || '') === todoId);
    let reused = false;
    /** @type {Awaited<ReturnType<typeof addChatAsync>> | null} */
    let chat = null;
    // Previous chats for this todo, captured before a new chat is linked so the
    // prompt can point the fresh agent at the earlier context.
    const previousChats = resolveTodoChats(
      todo,
      getSharedTodoChatIndex(await peekChatsAsync(), { workspaceFolder: cwd })
    )
      .filter((entry) => !entry.deleted)
      .slice(0, 20)
      .map((entry) => ({ id: entry.id, title: entry.title, roles: entry.roles }));
    if (reuseChatId) {
      const candidates = await todoReuseCandidates(cwd, todoId, executionFolder);
      const candidate = candidates.find((row) => row.chatId === reuseChatId);
      if (!candidate?.eligible) {
        throw {
          status: 409,
          key: 'todo.reuseNotEligible',
          code: 'TODO_REUSE_NOT_ELIGIBLE',
          details: { reason: candidate?.reason || 'not_found' },
        };
      }
      if (todo.chatId && todo.chatId !== reuseChatId) {
        throw { status: 409, key: 'todo.reuseChatConflict', code: 'TODO_REUSE_CHAT_CONFLICT' };
      }
      chat = await getChatByIdAsync(reuseChatId);
      if (!chat) {
        throw { status: 409, key: 'todo.reuseNotEligible', code: 'TODO_REUSE_NOT_ELIGIBLE', details: { reason: 'not_found' } };
      }
      const currentFolder = readChatExecutionFolder(chat);
      if (currentFolder && currentFolder !== executionFolder) {
        throw { status: 409, key: 'todo.worktreeReuseMismatch', code: 'WORKTREE_REUSE_MISMATCH' };
      }
      if (executionFolder && !currentFolder) {
        if (chatRunBusy(chat.id)) {
          throw { status: 409, key: 'todo.worktreeReuseBusy', code: 'WORKTREE_REUSE_BUSY' };
        }
        // The command returns the stored row, so the follow-up read of the old sync code is not needed.
        chat = (await updateChatAsync(chat.id, { executionFolder })) || chat;
      }
      const expectedUpdatedAt = String(body.expectedUpdatedAt || body.expected_updated_at || '').trim();
      const shouldSetDoing = todo.status === 'idea' || todo.status === 'ready';
      // Worktree prepare can outlive the reservation TTL: renew it (or fail if
      // another start took the chat meanwhile) right before anything is linked.
      if (!reserveReuseChat(reuseChatId, todoId, undefined, undefined, reuseOwner)) {
        throw { status: 409, key: 'todo.reuseNotEligible', code: 'TODO_REUSE_NOT_ELIGIBLE', details: { reason: 'reserved' } };
      }
      // Mark the chat first: a chat deleted in the meantime fails here, before
      // the todo is touched, so no dangling todo link can be left behind.
      const previousTodoId = String(chat.todoId || '');
      if (!(await updateChatAsync(reuseChatId, { todoId }))) {
        throw { status: 409, key: 'todo.reuseNotEligible', code: 'TODO_REUSE_NOT_ELIGIBLE', details: { reason: 'not_found' } };
      }
      let linked;
      try {
        linked = await updateTodo(ctx.dataDir, cwd, todoId, {
          expectedUpdatedAt,
          ...(shouldSetDoing ? { status: 'doing' } : {}),
          chatId: reuseChatId,
          linkedChatId: reuseChatId,
          ...((hasChildren && (!todo.orchestratorChatId || todo.orchestratorChatId === reuseChatId))
            ? { orchestratorChatId: reuseChatId }
            : {}),
        });
      } catch (error) {
        // Only this request owns the reservation, so the chat still carries our todoId.
        await updateChatAsync(reuseChatId, { todoId: previousTodoId });
        throw error;
      }
      todo = linked.items.find((row) => row.id === todoId) || todo;
      releaseReuseChat(reuseChatId, todoId, reuseOwner);
      chat = (await getChatByIdAsync(reuseChatId)) || chat;
      markDelegationAutomaticController(reuseChatId, 'todo_start', { dataDir: ctx.dataDir });
      const { text: docsContext } = await buildDocsAgentContext({ dataDir: ctx.dataDir, workspaceFolder: cwd, todoId });
      const continuationPrompt = buildTodoWarmContinuationPrompt(todo, { hasChildren, executionFolder, docsContext });
      const reviewCaller = resolveReviewGateCallerFromRequest(input.req);
      const markerInput = { dataDir: ctx.dataDir, workspaceFolder: cwd, todoId };
      if (reviewCaller.kind === 'session') clearReviewGateMarker(markerInput);
      else await reapplyReviewGateLabel(markerInput);
      return {
        ...(await todoStartPayload(cwd, ctx)),
        reused: true,
        reuseKind: 'continuation',
        forceNew: false,
        chat,
        todo,
        continuationPrompt,
        ...(executionFolder ? { executionFolder, worktree: true } : {}),
      };
    }
    if (todo.chatId && !forceNew) {
      chat = await getChatByIdAsync(todo.chatId);
      if (chat) {
        reused = true;
        // A reused chat must run in the same frozen folder as the tree. Never
        // silently re-point a chat that already has a different folder, and do
        // not touch a live run.
        if (!executionFolder && releasedWorktree && readChatExecutionFolder(chat)) {
          // The tree left its worktree: re-point the linked chat to the project.
          if (chatRunBusy(chat.id)) {
            throw { status: 409, key: 'todo.worktreeReuseBusy', code: 'WORKTREE_REUSE_BUSY' };
          }
          chat = (await updateChatAsync(chat.id, { executionFolder: '' })) || chat;
        }
        if (executionFolder) {
          const currentFolder = readChatExecutionFolder(chat);
          if (currentFolder && currentFolder !== executionFolder) {
            throw {
              status: 409,
              key: 'todo.worktreeReuseMismatch',
              code: 'WORKTREE_REUSE_MISMATCH',
            };
          }
          if (!currentFolder) {
            if (chatRunBusy(chat.id)) {
              throw { status: 409, key: 'todo.worktreeReuseBusy', code: 'WORKTREE_REUSE_BUSY' };
            }
            chat = (await updateChatAsync(chat.id, { executionFolder })) || chat;
          }
        }
      } else {
        const unlinked = await updateTodo(ctx.dataDir, cwd, todoId, { chatId: null });
        todo = unlinked.items.find((it) => it.id === todoId) || todo;
      }
    }
    if (!chat) {
      const previousChatId = String(todo.chatId || '').trim();
      const assignee = todo.assignee && typeof todo.assignee === 'object' ? todo.assignee : null;
      const transport = normalizeAgentTransport(
        body.agentTransport || assignee?.harness || todo.sourceHarness
      );
      if (transport === 'sdk' && !getEffectiveCursorApiKey()) {
        throw { status: 503, key: 'sdk.noApiKey' };
      }
      const chatWorkspace = resolveTodoChatWorkspace(body, undefined);
      const workspaceFile = chatWorkspace.workspaceFile;
      const workspaceFolder = body.workspaceFolder || null;
      const model = resolveTodoStartModel(transport, body.model || assignee?.model, ctx.agentModel);
      const chatTitle = (`${planOnly ? '[Todo plan]' : '[Todo]'} ${todo.title || 'Task'}`).slice(0, 120);
      const sdkSessionKey = randomUUID();
      const roleSdkMode = { plan: 'plan', implement: 'agent' }[assignee?.role];
      // Plan mode is never inferred from a missing (or unapproved) plan: an
      // executor start without an explicit `sdkMode` runs in Agent. Only a
      // plan-only assignee role keeps a fresh chat in plan mode, and a
      // forced/full start is always an executor regardless of that role.
      const defaultSdkMode = !forceNew && !hasChildren && roleSdkMode === 'plan' ? 'plan' : 'agent';
      try {
        chat = await addChatAsync(sdkSessionKey, chatTitle, workspaceFile, workspaceFolder, model || undefined, {
          workspaceId: chatWorkspace.workspaceId,
          agentTransport: transport,
          sdkMode: body.sdkMode || defaultSdkMode,
          sdkUiMode: body.sdkUiMode,
          todoId,
          ...(planOnly ? { todoPlanCoordinator: true } : {}),
          // Freeze the ROOT worktree on the chat so delegations copy it.
          ...(executionFolder ? { executionFolder } : {}),
        });
      } catch (error) {
        // The worktree record is idempotent and is reused on the next start;
        // make sure the failure surfaces as a normal start error.
        throw { status: 500, key: 'todo.saveError', code: 'ADD_CHAT_FAILED', cause: error };
      }
      try {
        // A new chat only moves an unfinished todo to doing; a done item is
        // never silently reopened (the UI asks first).
        const shouldSetDoing = todo.status === 'idea' || todo.status === 'ready';
        if (planOnly) {
          todo = (await linkTodoChat(ctx.dataDir, cwd, todoId, chat.id)).item || todo;
        } else {
          if (forceNew && previousChatId && previousChatId !== chat.id) {
            // Keep the replaced executor in the visible history even when it was
            // only reachable through the single chatId field (legacy data).
            const stillExists = !!(await getChatByIdAsync(previousChatId));
            if (stillExists) await linkTodoChat(ctx.dataDir, cwd, todoId, previousChatId);
          }
          const linked = await updateTodo(ctx.dataDir, cwd, todoId, {
            ...(shouldSetDoing ? { status: 'doing' } : {}),
            chatId: chat.id,
            ...(hasChildren || full ? { orchestratorChatId: chat.id } : {}),
            linkedChatId: chat.id,
            sourceHarness: transport,
          });
          todo = linked.items.find((it) => it.id === todoId) || todo;
        }
      } catch (error) {
        // Do not leave an unlinked orphan chat behind when linking fails (e.g. a CAS conflict).
        await deleteChatAsync(chat.id).catch(() => {});
        throw error;
      }
      // Server-launched TODO execution is an automatic controller even when the
      // user clicked Start: persist it before any child can start.
      markDelegationAutomaticController(chat.id, 'todo_start', { dataDir: ctx.dataDir });
    }
    const priorChats = previousChats.filter((entry) => entry.id !== chat.id);
    /** @type {{ id?: string, cooperationMode?: string } | null} */
    let planReviewerSession = null;
    const cooperationMode = refine
      ? normalizePlanReviewerCooperationMode(
        body.cooperationMode ?? body.cooperation_mode ?? body.planReviewerCooperationMode,
      )
      : '';
    if (refine) {
      const createdSession = await createPlanReviewerSession({
        dataDir: ctx.dataDir,
        workspaceFolder: cwd,
        todoId,
        coordinatorChatId: chat.id,
        cooperationMode,
      });
      if (createdSession.ok) {
        planReviewerSession = {
          id: createdSession.session.id,
          cooperationMode: createdSession.session.cooperationMode,
        };
      }
    }
    if (activeMode && chat?.id) {
      const fresh = await getTodoById(ctx.dataDir, cwd, todoId);
      if (fresh) {
        const saved = await updateTodo(ctx.dataDir, cwd, todoId, {
          activeStart: { mode: activeMode, chatId: String(chat.id), startedAt: new Date().toISOString() },
        });
        todo = saved.items.find((row) => row.id === todoId) || todo;
      }
    }
    // Opt-in reviewer pool: empty (so prompts stay unchanged) unless enabled.
    const { policies: reviewerPolicies, workPolicies, reviewerPool, reviewerPoolStrict } = resolveTodoReviewerPoliciesForPrompt(cwd, {
      dataDir: ctx.dataDir,
      parentChatId: chat.id,
      todoReviewerPair: todo?.reviewerPair,
    });
    const currentItems = (await listTodos(ctx.dataDir, cwd)).items;
    // The plan gate the tree applies: an approved ancestor plan covers this todo.
    const approvedAncestor = isFeedbackDerivedTodo(currentItems, todo) ? null : findApprovedPlanAncestor(currentItems, todo);
    const { text: docsContext } = await buildDocsAgentContext({ dataDir: ctx.dataDir, workspaceFolder: cwd, todoId });
    // "One more round" after a round cap: the human lifts the stop before the new refine run.
    const resumedRounds = refine && body.resumeRounds === true
      ? resumeTodoWorkflowRounds(todoId, todoLinkedChatIds(todo)).resumed
      : [];
    const initialPrompt = draft
      ? buildTodoPlanDraftPrompt(todo, chat.id, { docsContext, previousChats: priorChats })
      : refine
      ? buildTodoRefineInitialPrompt(todo, chat.id, {
        docsContext,
        reviewerPool,
        reviewerPoolStrict,
        reviewerPolicies,
        workPolicies,
        previousChats: priorChats,
        planReviewerSession: planReviewerSession || { cooperationMode },
        resumeRounds: refine && body.resumeRounds === true,
      })
      : full
      ? buildTodoFullOrchestratorPrompt(
        { ...todo, review: currentItems.find((row) => row.id === todoId)?.review || todo.review },
        chat.id,
        { items: currentItems, docsContext, previousChats: priorChats, phases: await resolveFullModePhases(ctx.dataDir, cwd, todoId), approvedAncestor, reviewerPool, reviewerPoolStrict, reviewerPolicies, workPolicies },
      )
      : buildTodoAgentInitialPrompt(todo, chat.id, {
        docsContext,
        underFeedbackRoot: isFeedbackDerivedTodo(currentItems, todo),
        items: currentItems,
        approvedAncestor,
        previousChats: priorChats,
        hasChildren,
        reviewerPool,
        reviewerPoolStrict,
        reviewerPolicies,
        workPolicies,
      });
    // Review gate (contract §4.1): a human start clears a marker, an agent start
    // (MCP tool, MCP-token REST, widget) keeps it and re-applies the label.
    if (!planOnly) {
      const reviewCaller = resolveReviewGateCallerFromRequest(input.req);
      const markerInput = { dataDir: ctx.dataDir, workspaceFolder: cwd, todoId };
      if (reviewCaller.kind === 'session') clearReviewGateMarker(markerInput);
      else await reapplyReviewGateLabel(markerInput);
    }
    const initialDisplayText = buildAutomaticRunLabel(
      refine ? 'Plan refine' : full ? 'Todo orchestrator (full)' : 'Todo start',
      [todo?.title ? `todo: ${String(todo.title)}` : ''],
    );
    // "Create in background": no pane is open to send the prompt, so the run starts server-side.
    // A start failure never undoes the created chat; the client reports it.
    /** @type {Record<string, any> | undefined} */
    let initialRun;
    if (body.background === true && !reused && initialPrompt) {
      try {
        const started = await startChatRun({
          chatId: chat.id,
          prompt: initialPrompt,
          displayText: initialDisplayText,
          mode: chat.sdkMode || 'agent',
          requestId: `todostart:${chat.id}`,
        });
        initialRun = { started: true, runId: started.runId };
      } catch (err) {
        initialRun = { started: false, code: err?.code || 'start_failed', error: err?.message || String(err) };
      }
    }
    return {
      ...(await todoStartPayload(cwd, ctx)),
      reused,
      forceNew,
      chat,
      todo,
      initialPrompt,
      ...(initialRun ? { initialRun } : {}),
      // The transcript shows this one line; the harness still receives initialPrompt.
      initialDisplayText,
      ...(planReviewerSession ? { planReviewerSession } : {}),
      ...(resumedRounds.length ? { resumedRounds } : {}),
      ...(executionFolder ? { executionFolder, worktree: true } : {}),
      ...(releasedWorktree ? { releasedWorktree: true } : {}),
    };
  }

  setBuiltinMcpRuntimeDeps({
    startTodoAgent: async ({ workspaceFolder, todoId, body = {} }) => {
      const workspace = String(workspaceFolder || '').trim();
      if (!workspace) throw { status: 400, code: 'NO_WORKSPACE' };
      const cwd = path.resolve(workspace);
      return executeTodoAgentStart({
        cwd,
        todoId: String(todoId || ''),
        body,
        forceNew: body.forceNew === true,
        // An MCP tool start is an agent caller: it must not clear review markers.
        req: { mcpIntegration: { chatId: '' } },
      });
    },
  });

  /**
   * Creates (or reopens existing) agent chat linked to a Todo. A tree whose ROOT
   * resolves to `worktree` prepares/reuses the ROOT worktree and freezes it on
   * the chat. When that prepare can be long the route answers 202 and the client
   * polls `/api/todos/:id/start-agent/status` (D4).
   *
   * Optional body: workspaceFile, workspaceFolder, model, agentTransport ('sdk'),
   * sdkMode, forceNew (always create a fresh chat instead of reusing todo.chatId),
   * mode ('refine' starts a plan review-and-refine chat; 'full' starts the per-todo
   * orchestrator that owns orchestrator_chat_id; both imply forceNew).
   */
  /**
   * Auto-selection rule for running a todo in another workspace: the registered workspace holding the
   * repository the todo's body or plan points at. `suggestion` is null when the todo has no such link.
   */
  app.get('/api/todos/:id/suggested-workspace', async (req, res) => {
    try {
      const cwd = todosCwd(req);
      const todo = await getTodoById(ctx.dataDir, cwd, req.params.id);
      if (!todo) return res.status(404).json({ ok: false, error: msg(req, 'todo.notFound') });
      // Only the ancestors matter, so walk them row by row instead of loading the whole document.
      const items = [];
      const seen = new Set();
      let parentId = String(todo.parentId || '');
      while (parentId && !seen.has(parentId)) {
        seen.add(parentId);
        const parent = await getTodoById(ctx.dataDir, cwd, parentId);
        if (!parent) break;
        items.push(parent);
        parentId = String(parent.parentId || '');
      }
      const suggestion = suggestTodoWorkspace({ workspaceFolder: cwd, todo, items, settings: loadSettings() });
      return res.json({ ok: true, suggestion });
    } catch (error) {
      return res.status(500).json({ ok: false, error: String(/** @type {any} */ (error)?.message || 'failed') });
    }
  });

  /**
   * Where a start of this todo would run by default, for the start dialog's worktree
   * switch. A todo not (yet) in this workspace resolves to the workspace policy.
   * `frozen` means the tree already has a live worktree that the start must use.
   */
  app.get('/api/todos/:id/execution-target', async (req, res) => {
    try {
      const cwd = todosCwd(req);
      const items = (await listTodos(ctx.dataDir, cwd)).items;
      const { rootId, root } = resolveManualTodoRoot(items, req.params.id);
      const frozen = Boolean(root && readLiveWorktreeRecord(rootId, ctx.dataDir));
      const mode = frozen
        ? 'worktree'
        : resolveManualTodoExecutionMode({ rootTodo: root, policy: readManualPolicy(cwd) }).mode;
      const available = frozen || suggestExecutionSettings(cwd).available === true;
      return res.json({ ok: true, mode, frozen, available });
    } catch (error) {
      return res.status(500).json({ ok: false, error: String(/** @type {any} */ (error)?.message || 'failed') });
    }
  });

  /**
   * Move a todo subtree into another workspace (the "run it elsewhere" start path). Body:
   * `targetWorkspaceFolder` (registered workspace id or absolute folder), `expectedUpdatedAt`.
   */
  app.post('/api/todos/:id/move', async (req, res) => {
    try {
      const result = await moveTodoTree({
        preventTrackDowngrade: resolveReviewGateCallerFromRequest(req).kind !== 'session',
        dataDir: ctx.dataDir,
        sourceFolder: todosCwd(req),
        targetFolder: String(req.body?.targetWorkspaceFolder || '').trim(),
        todoId: req.params.id,
        expectedUpdatedAt: String(req.body?.expectedUpdatedAt || '').trim(),
      });
      return res.json({ ok: true, targetFolder: result.targetFolder, movedIds: result.movedIds, root: result.root });
    } catch (error) {
      const code = String(/** @type {any} */ (error)?.code || '');
      const status = code === TODO_MOVE_ERROR_CODES.NOT_FOUND ? 404
        : code === TODO_MOVE_ERROR_CODES.VALIDATION ? 400
        : code ? 409 : 500;
      const reasons = Array.isArray(/** @type {any} */ (error)?.reasons) ? /** @type {any} */ (error).reasons : [];
      return res.status(status).json({ ok: false, error: String(/** @type {any} */ (error)?.message || 'move failed'), code, reasons });
    }
  });

  app.post('/api/todos/:id/start-agent', async (req, res) => {
    try {
      const cwd = todosCwd(req);
      const todoId = req.params.id;
      const requestedBody = req.body || {};
      const requestedScope = resolveTodoChatWorkspace(requestedBody, undefined);
      if (!requestedScope.ok && requestedScope.code !== 'workspace-scope-required') {
        return res.status(400).json({ ok: false, error: requestedScope.code, code: requestedScope.code });
      }
      const initialItems = (await listTodos(ctx.dataDir, cwd)).items;
      const initialTodo = /** @type {any} */ (await getTodoById(ctx.dataDir, cwd, todoId));
      const body = isFeedbackDerivedTodo(initialItems, initialTodo)
        && !String(initialTodo?.plan?.approvedAt || '').trim()
        ? { ...requestedBody, mode: 'refine' }
        : requestedBody;
      const forceNew = body.forceNew === true || body.mode === 'refine' || body.mode === 'plan' || body.mode === 'full';
      const reuseChatId = String(body.reuseChatId || body.reuse_chat_id || '').trim();
      if (reuseChatId && (forceNew || body.mode)) {
        return res.status(400).json({ ok: false, error: msg(req, 'todo.reuseInvalid'), code: 'TODO_REUSE_INVALID' });
      }
      if (reuseChatId && !String(body.expectedUpdatedAt || body.expected_updated_at || '').trim()) {
        return res.status(400).json({ ok: false, error: msg(req, 'todo.reuseExpectedRevision'), code: 'TODO_REUSE_INVALID' });
      }
      const todo = await getTodoById(ctx.dataDir, cwd, todoId);
      if (!todo) return res.status(404).json({ ok: false, error: msg(req, 'todo.notFound') });
      // No write happened since the first read, so the same snapshot serves the branch-block check.
      const allItems = initialItems;
      if (isTodoBranchBlocked(allItems, todo)) {
        const block = resolveTodoStartBlock(allItems, todo);
        return res.status(409).json({ ok: false, error: msg(req, todoStartBlockKey(block), { title: block?.title || '' }) });
      }
      const { rootId } = resolveManualTodoRoot(allItems, todoId);
      // Resolve historical/active leaf records before the quick mixing guard.
      const lineage = collectManualLineageTodoIds(allItems, rootId);
      // A per-request mode decides whether a (slow) worktree prepare is coming.
      const requestedMode = String(body.executionMode || body.execution_mode || '').trim();
      const keepsProjectFolder = body.mode === 'refine' || (body.mode === 'plan' && requestedMode !== 'worktree');
      if (!keepsProjectFolder) adoptTreeWorktreeOnRoot({ rootId, lineage, items: allItems, workspaceFolder: cwd, dataDir: ctx.dataDir, hasActiveAgent: (record) => (Array.isArray(record.chats) ? record.chats : []).some(chatRunBusy) });
      const conflictId = keepsProjectFolder
        ? null
        : lineage.find((id) => id !== rootId && readLiveWorktreeRecord(id, ctx.dataDir));
      if (conflictId) {
        return res.status(409).json({
          ok: false,
          error: msg(req, 'todo.worktreeMixing'),
          code: 'WORKTREE_REGISTRY_CONFLICT',
          conflictTodoId: conflictId,
        });
      }
      const policy = readManualPolicy(cwd);
      const prepareItems = requestedMode === 'worktree' || requestedMode === 'project'
        ? allItems.map((row) => (String(row?.id || '') === rootId ? { ...row, executionMode: requestedMode } : row))
        : allItems;
      if (!keepsProjectFolder && manualStartNeedsAsyncPrepare({ items: prepareItems, rootId, policy, dataDir: ctx.dataDir })) {
        pruneManualStartJobs(Date.now());
        const key = manualStartJobKey(cwd, todoId, forceNew, reuseChatId);
        const existing = manualStartJobs.get(key);
        if (existing) {
          if (existing.state === 'done') {
            if (['plan', 'refine', 'full'].includes(String(body.mode || '')) && body.force !== true && existing.payload?.chat?.id) {
              return res.status(409).json({ ok: false, error: msg(req, 'todo.startAlreadyActive'), code: 'TODO_START_ACTIVE', chatId: existing.payload.chat.id, mode: body.mode });
            }
            manualStartJobs.delete(key);
            return res.json(existing.payload);
          }
          if (existing.state === 'error') {
            manualStartJobs.delete(key);
            /** @type {Record<string, any>} */
            const classified = existing.error || { status: 500, key: 'todo.saveError' };
            return res.status(classified.status).json({
              ok: false,
              error: msg(req, classified.key, classified.vars),
              code: classified.code,
              ...(classified.details?.reason ? { reason: classified.details.reason } : {}),
              ...(classified.details ? { details: classified.details } : {}),
              worktree: true,
            });
          }
          if (['plan', 'refine', 'full'].includes(String(body.mode || '')) && body.force !== true && existing.promise) {
            const settled = await existing.promise;
            if (settled?.chat?.id) return res.status(409).json({ ok: false, error: msg(req, 'todo.startAlreadyActive'), code: 'TODO_START_ACTIVE', chatId: settled.chat.id, mode: body.mode });
            return res.status(500).json({ ok: false, error: msg(req, 'todo.saveError') });
          }
          return res.status(202).json({ ok: true, state: 'preparing', todoId, rootId });
        }
        let settleStartJob;
        /** @type {ManualTodoStartJob} */
        const job = { state: 'preparing', startedAt: Date.now(), promise: new Promise((resolve) => { settleStartJob = resolve; }) };
        manualStartJobs.set(key, job);
        executeTodoAgentStart({ cwd, todoId, body, forceNew, req }).then(
          (payload) => {
            job.state = 'done';
            job.payload = payload;
            settleStartJob(payload);
          },
          (error) => {
            job.state = 'error';
            job.error = classifyStartError(error);
            settleStartJob(null);
          },
        );
        // A prepare that finishes quickly (warm cache, existing branch) answers in this very request, so
        // the client skips the poll round-trip; a slow one still falls back to 202 + poll.
        await Promise.race([job.promise, new Promise((resolve) => setTimeout(resolve, MANUAL_START_INLINE_WAIT_MS))]);
        if (job.state === 'done' && manualStartJobs.get(key) === job) {
          manualStartJobs.delete(key);
          return res.json(job.payload);
        }
        return res.status(202).json({ ok: true, state: 'preparing', todoId, rootId });
      }
      const payload = await executeTodoAgentStart({ cwd, todoId, body, forceNew, req });
      return res.json(payload);
    } catch (error) {
      const classified = classifyStartError(error);
      return res.status(classified.status).json({
        ok: false,
        error: msg(req, classified.key, classified.vars),
        code: classified.code,
        ...(classified.details?.reason ? { reason: classified.details.reason } : {}),
        ...(classified.details ? { details: classified.details } : {}),
        ...(classified.code === 'TODO_START_ACTIVE' ? classified.details : {}),
      });
    }
  });

  /**
   * Poll a two-phase start job. Mirrors the POST fast path once the chat is
   * ready; an unknown/expired job returns `idle` and the client may retry the
   * POST.
   */
  app.get('/api/todos/:id/start-agent/status', async (req, res) => {
    try {
      const cwd = todosCwd(req);
      const todoId = req.params.id;
      const forceNew = String(req.query?.forceNew || '') === 'true';
      const reuseChatId = String(req.query?.reuseChatId || req.query?.reuse_chat_id || '').trim();
      pruneManualStartJobs(Date.now());
      const job = manualStartJobs.get(manualStartJobKey(cwd, todoId, forceNew, reuseChatId));
      if (!job) return res.json({ ok: true, state: 'idle', todoId });
      if (job.state === 'preparing') return res.status(202).json({ ok: true, state: 'preparing', todoId });
      if (job.state === 'error') {
        manualStartJobs.delete(manualStartJobKey(cwd, todoId, forceNew, reuseChatId));
        /** @type {Record<string, any>} */
        const classified = job.error || { status: 500, key: 'todo.saveError' };
        return res.status(classified.status).json({
          ok: false,
          error: msg(req, classified.key, classified.vars),
          code: classified.code,
          ...(classified.details?.reason ? { reason: classified.details.reason } : {}),
          ...(classified.details ? { details: classified.details } : {}),
          worktree: true,
        });
      }
      manualStartJobs.delete(manualStartJobKey(cwd, todoId, forceNew, reuseChatId));
      return res.json({ ...job.payload, state: 'ready' });
    } catch (error) {
      return jsonTodosError(req, res, error);
    }
  });
}

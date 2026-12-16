/**
 * Human-UI workspace resolution for chat widgets (`todo` and `decision`).
 *
 * Resolution priority:
 * 1. The chat's own workspace (resolved from `chatId`), never the workspace open in the UI header.
 *    Falls back to the client-supplied workspace scope only when no `chatId` is available (e.g. a
 *    standalone `cretli-ref todo=` marker).
 * 2. When an item is not in the primary workspace and `crossWorkspace` is not `'block'`, registered
 *    workspaces are searched. In `'allow'` mode (or when the ref was explicitly revealed by the
 *    user), the item is returned with its workspace metadata; in `'ask'` mode, only a locked
 *    placeholder with the workspace name is returned until the user confirms.
 *
 * This module is only exposed on authenticated human UI routes (never MCP or embedded widgets),
 * preserving agent workspace isolation.
 */

import path from 'node:path';
import { isTodoBranchBlocked, resolveTodoStartBlock } from '../todo-tree.js';
import { findTodoForWidget } from './types/todo.js';
import { MAX_TODO_WIDGET_IDS } from './registry.js';
import { loadSettings, resolveWorkspaceAlias } from '../persist/settings.js';
import { sanitizeWorkspaces } from '../persist/workspace-registry.js';
import { resolveTodoHome, todoHomeOf } from '../todo-home.js';
import { resolveChatWorkspaceScope } from '../workspace-scope.js';
import { samePath } from '../same-path.js';
import { attachTodoReviewReadModels } from '../todo-review-read.js';
import { FEEDBACK_ROOT_MARKER, isFeedbackRoot } from '../feedback-marker.js';
import { resolveActiveTodoStart } from '../todo-active-start.js';
import { TODO_WIDGET_PLAN_PREVIEW_CHARS } from '../todo-widget-source-row.js';

const CROSS_WORKSPACE_MODES = new Set(['allow', 'ask', 'block']);
const LEAN_PLAN_PREVIEW_CHARS = TODO_WIDGET_PLAN_PREVIEW_CHARS;

/** @param {unknown} value */
function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * @param {unknown} value
 * @returns {'allow' | 'ask' | 'block'}
 */
export function normalizeCrossWorkspaceMode(value) {
  const mode = text(value).toLowerCase();
  return CROSS_WORKSPACE_MODES.has(mode) ? /** @type {'allow' | 'ask' | 'block'} */ (mode) : 'allow';
}

/**
 * @param {Record<string, any> | null | undefined} entry
 * @returns {string}
 */
function workspaceFileForEntry(entry) {
  return entry?.kind === 'file' ? text(entry.importedFrom || entry.workspaceFile || entry.id) : '';
}

/**
 * @param {Record<string, any> | null | undefined} entry
 * @param {string} homeFolder
 * @returns {string}
 */
function workspaceLabelFor(entry, homeFolder) {
  const explicit = text(entry?.label) || text(entry?.name);
  if (explicit) return explicit;
  return homeFolder ? path.basename(homeFolder) : '';
}

/**
 * Enumerate registered workspaces with unique normalized todo home folders.
 *
 * @param {Record<string, any>} [settings]
 * @returns {Array<{ workspaceId: string, workspaceFile: string, workspaceName: string, homeFolder: string }>}
 */
export function listRegisteredTodoWorkspaces(settings = {}) {
  const registry = sanitizeWorkspaces(settings?.workspaces);
  const sidebarConfig = settings?.workspaceSidebarConfig;
  /** @type {Array<{ workspaceId: string, workspaceFile: string, workspaceName: string, homeFolder: string }>} */
  const out = [];
  for (const entry of registry) {
    const home = todoHomeOf(entry, { registry, sidebarConfig });
    if (!home) continue;
    const resolved = path.resolve(home);
    if (out.some((row) => samePath(row.homeFolder, resolved))) continue;
    out.push({
      workspaceId: entry.id,
      workspaceFile: workspaceFileForEntry(entry),
      workspaceName: workspaceLabelFor(entry, resolved),
      homeFolder: resolved,
    });
  }
  return out;
}

/**
 * Resolve the primary workspace for a chat widget read: the chat's own workspace when `chatId`
 * resolves to a chat, otherwise the explicit client scope or server fallback.
 *
 * @param {{
 *   chatId?: string,
 *   workspaceId?: string,
 *   workspaceFile?: string,
 *   workspaceFolder?: string,
 * }} input
 * @param {{
 *   settings?: Record<string, any>,
 *   getChat?: (id: string) => Promise<Record<string, any> | null | undefined>,
   *   fallbackCwd?: string,
   *   probeChatRunLiveness?: (input: { chatId: string }) => Record<string, any>,
   *   getActiveStartChat?: (chatId: string) => Promise<Record<string, any>|null>,
 * }} [deps]
 * @returns {Promise<{ workspaceId: string, workspaceFile: string, workspaceName: string, homeFolder: string, source: 'chat' | 'client' | 'fallback' | 'none' }>}
 */
export async function resolveChatWidgetPrimaryWorkspace(input, deps = {}) {
  const settings = deps.settings || loadSettings();
  const registry = sanitizeWorkspaces(settings?.workspaces);
  const homeCtx = {
    registry,
    sidebarConfig: settings?.workspaceSidebarConfig,
    resolveAlias: resolveWorkspaceAlias,
  };
  const registered = listRegisteredTodoWorkspaces(settings);
  const describe = (/** @type {string} */ folder, /** @type {string} */ wsId, /** @type {string} */ wsFile) => {
    const resolved = folder ? path.resolve(folder) : '';
    const match = registered.find((row) => (wsId && row.workspaceId === wsId) || (resolved && samePath(row.homeFolder, resolved)));
    return {
      workspaceId: match?.workspaceId || wsId || '',
      workspaceFile: match?.workspaceFile || wsFile || '',
      workspaceName: match?.workspaceName || (resolved ? path.basename(resolved) : ''),
      homeFolder: resolved,
    };
  };

  const chatId = text(input?.chatId);
  if (chatId && typeof deps.getChat === 'function') {
    let chat = null;
    try { chat = await deps.getChat(chatId); } catch { chat = null; }
    if (chat) {
      const scope = resolveChatWorkspaceScope(chat, settings);
      if (scope.ok) {
        const home = resolveTodoHome({
          workspaceId: scope.workspaceId || '',
          workspaceFile: scope.workspaceFile || '',
          workspaceFolder: scope.folder || '',
        }, homeCtx);
        if (home.ok && home.homeFolder) {
          return { ...describe(home.homeFolder, home.workspaceId || scope.workspaceId || '', scope.workspaceFile || ''), source: 'chat' };
        }
        if (scope.folder) {
          return { ...describe(scope.folder, scope.workspaceId || '', scope.workspaceFile || ''), source: 'chat' };
        }
      }
    }
  }

  const clientScope = {
    workspaceId: text(input?.workspaceId),
    workspaceFile: text(input?.workspaceFile),
    workspaceFolder: text(input?.workspaceFolder),
  };
  if (clientScope.workspaceId || clientScope.workspaceFile || clientScope.workspaceFolder) {
    const home = resolveTodoHome(clientScope, homeCtx);
    if (home.ok && home.homeFolder) {
      return { ...describe(home.homeFolder, home.workspaceId || clientScope.workspaceId, clientScope.workspaceFile), source: 'client' };
    }
    if (clientScope.workspaceFolder) {
      return { ...describe(clientScope.workspaceFolder, clientScope.workspaceId, clientScope.workspaceFile), source: 'client' };
    }
  }

  const fallback = text(deps.fallbackCwd);
  if (fallback) {
    return { ...describe(fallback, '', ''), source: 'fallback' };
  }
  return { workspaceId: '', workspaceFile: '', workspaceName: '', homeFolder: '', source: 'none' };
}

/**
 * Slim one todo row for the chat widget: keeps fields needed for card/tree/review/plan state
 * while dropping heavy body/changelog/full plan text.
 *
 * @param {Record<string, any>} row
 */
function slimWidgetTodoRow(row) {
  const markdown = typeof row?.plan?.markdown === 'string' ? row.plan.markdown : '';
  const approvedAt = text(row?.plan?.approvedAt);
  const plan = markdown || approvedAt
    ? {
      ...(markdown ? { markdown: markdown.slice(0, LEAN_PLAN_PREVIEW_CHARS) } : {}),
      ...(approvedAt ? { approvedAt } : {}),
    }
    : undefined;
  const integrationState = text(row?.integrationSummary?.state) || text(row?.integration?.state);
  return {
    id: text(row?.id),
    ...(text(row?.parentId || row?.parent_id) ? { parentId: text(row?.parentId || row?.parent_id) } : {}),
    ...(row?.siblingIndex !== undefined ? { siblingIndex: row.siblingIndex } : {}),
    title: typeof row?.title === 'string' ? row.title : '',
    status: text(row?.status) || 'idea',
    ...(text(row?.priority) ? { priority: text(row?.priority) } : {}),
    ...(text(row?.updatedAt) ? { updatedAt: text(row?.updatedAt) } : {}),
    ...(plan ? { plan } : {}),
    ...(row?.review ? { review: row.review } : {}),
    ...(row?.reviewSummary ? { reviewSummary: row.reviewSummary } : {}),
    // Flow state of the widget: effective track, feedback provenance, integration and the chat
    // that runs the todo (for "continue" and the "started in chat" link).
    ...(text(row?.track) ? { track: text(row.track) } : {}),
    ...(row?.feedbackOrigin ? { feedbackOrigin: row.feedbackOrigin } : {}),
    ...(text(row?.sourceTodoId) ? { sourceTodoId: text(row.sourceTodoId) } : {}),
    ...(isFeedbackRoot(row) ? { body: FEEDBACK_ROOT_MARKER } : {}),
    ...(integrationState ? { integrationState } : {}),
    ...(text(row?.orchestratorChatId) ? { orchestratorChatId: text(row.orchestratorChatId) } : {}),
    ...(text(row?.chatId) ? { chatId: text(row.chatId) } : {}),
    ...(row?.activeStart && typeof row.activeStart === 'object' ? { activeStart: row.activeStart } : {}),
  };
}

/**
 * Collect the target todo plus its ancestor chain (for inherited plan approval) and full subtree
 * (for direct children progress and tree mode), all slimmed for the widget payload.
 *
 * @param {Record<string, any>[]} items
 * @param {string} targetId
 * @returns {Record<string, any>[]}
 */
export function collectTodoWidgetRows(items, targetId) {
  const list = Array.isArray(items) ? items : [];
  const byId = new Map(list.map((row) => [text(row?.id), row]));
  /** @type {Map<string, Record<string, any>[]>} */
  const byParent = new Map();
  for (const row of list) {
    const pid = text(row?.parentId || row?.parent_id);
    if (!pid) continue;
    const bucket = byParent.get(pid) || [];
    bucket.push(row);
    byParent.set(pid, bucket);
  }
  /** @type {Set<string>} */
  const keep = new Set();
  // Target + ancestors.
  let cursor = byId.get(targetId);
  while (cursor) {
    const id = text(cursor.id);
    if (!id || keep.has(id)) break;
    keep.add(id);
    const pid = text(cursor.parentId || cursor.parent_id);
    cursor = pid ? byId.get(pid) : undefined;
  }
  // Full subtree (BFS).
  const queue = [targetId];
  for (let i = 0; i < queue.length; i++) {
    const currentId = queue[i];
    for (const child of byParent.get(currentId) || []) {
      const cid = text(child.id);
      if (!cid || keep.has(cid)) continue;
      keep.add(cid);
      queue.push(cid);
    }
  }
  const selected = list.filter((row) => keep.has(text(row?.id)));
  const withReview = attachTodoReviewReadModels(selected);
  return withReview.map(slimWidgetTodoRow);
}

/**
 * `loadTodoWidgetTree` over a `TodoRepository` (lib/persist/todo-repository.js): resolve the ref (exact id
 * or unique prefix), then read the item's closure (ancestors + subtree) through `getDetail`'s `enrich`
 * hook. Bounded by the target's tree, never the whole workspace, and identical on both backends. The
 * closure is read with the `widget` projection, so the rows carry only the widget source fields
 * (lib/todo-widget-source-row.js) from the storage read on: no body, changelog, leaf material or full plan.
 *
 * `getDetail` resolves the ref itself (exact id or unique >= 8-char prefix); an ambiguous prefix is
 * "not found", exactly like `findTodoForWidget`.
 *
 * @param {() => { getDetail: Function }} getRepository
 */
export function createRepositoryTodoWidgetTreeLoader(getRepository) {
  return async (/** @type {string} */ folder, /** @type {string} */ ref) => {
    const repository = getRepository();
    /** @type {Record<string, any>[] | null} */
    let closure = null;
    let found = null;
    try {
      found = await repository.getDetail(folder, ref, {
        project: 'widget',
        enrich: (/** @type {Record<string, any>[]} */ rows) => { closure = rows; return rows; },
      });
    } catch (err) {
      if (/** @type {any} */ (err)?.code === 'AMBIGUOUS') return null;
      throw err;
    }
    return found && closure ? { id: text(found.id), items: closure } : null;
  };
}

/**
 * A widget tree omits siblings. Share the snapshot needed for start checks across
 * all targets in one request, without retaining full workspace lists between reads.
 * @param {(folder: string) => Promise<{ items: Record<string, any>[] }>} list
 */
export function createWidgetStartBlockLoader(list) {
  /** @type {Map<string, Promise<{ items: Record<string, any>[] }>>} */
  const snapshots = new Map();
  return async (folder, todoId) => {
    let pending = snapshots.get(folder);
    if (!pending) {
      pending = list(folder);
      snapshots.set(folder, pending);
    }
    const { items } = await pending;
    const todo = items.find((row) => row.id === todoId);
    return todo && isTodoBranchBlocked(items, todo) ? resolveTodoStartBlock(items, todo) : null;
  };
}

/**
 * Resolve up to `MAX_TODO_WIDGET_IDS` todo refs for a chat widget.
 *
 * @param {{
 *   refs: string[],
 *   chatId?: string,
 *   workspaceId?: string,
 *   workspaceFile?: string,
 *   workspaceFolder?: string,
 *   crossWorkspace?: unknown,
 *   reveal?: Iterable<string>,
 * }} input
 * @param {{
 *   loadSettings?: () => Record<string, any>,
 *   getChat?: (id: string) => Promise<Record<string, any> | null | undefined>,
 *   loadTodoWidgetTree?: (homeFolder: string, ref: string) => Promise<{ id: string, items: Record<string, any>[] } | null>,
 *   listWorkspaceTodos?: (homeFolder: string) => Promise<Record<string, any>[]>,
 *   getActiveStartChat?: (id: string) => Promise<Record<string, any> | null | undefined>,
 *   loadTodoStartBlock?: (homeFolder: string, todoId: string) => Promise<Record<string, any> | null>,
 *   probeChatRunLiveness?: typeof import('../chat-run-service.js').probeChatRunLiveness,
 *   fallbackCwd?: string,
 * }} deps
 */
export async function resolveTodoWidgetRefs(input, deps) {
  const settings = typeof deps.loadSettings === 'function' ? deps.loadSettings() : loadSettings();
  const mode = normalizeCrossWorkspaceMode(input?.crossWorkspace);
  const revealSet = new Set(
    [...(input?.reveal || [])].map((v) => text(v)).filter(Boolean),
  );
  const refs = (Array.isArray(input?.refs) ? input.refs : [])
    .map((v) => text(v))
    .filter(Boolean)
    .slice(0, MAX_TODO_WIDGET_IDS);

  const primary = await resolveChatWidgetPrimaryWorkspace(input, {
    settings,
    getChat: deps.getChat,
    fallbackCwd: deps.fallbackCwd,
  });

  /** Rows with a live-checked `activeStart` (a finished start is dropped). @param {Record<string, any>[]} rows */
  const withLiveActiveStart = (rows) => Promise.all(rows.map(async (todo) => {
    if (!todo?.activeStart) return todo;
    const activeStart = await resolveActiveTodoStart(todo, {
      getChat: deps.getActiveStartChat,
      probeChatRunLiveness: deps.probeChatRunLiveness,
    });
    const row = { ...todo };
    if (activeStart) row.activeStart = activeStart;
    else delete row.activeStart;
    return row;
  }));

  /** @type {Map<string, Record<string, any>[]>} */
  const cache = new Map();
  const loadFolder = async (/** @type {string} */ folder) => {
    const key = path.resolve(folder);
    if (cache.has(key)) return /** @type {Record<string, any>[]} */ (cache.get(key));
    const loaded = await /** @type {NonNullable<typeof deps.listWorkspaceTodos>} */ (deps.listWorkspaceTodos)(key);
    const items = Array.isArray(loaded) ? await withLiveActiveStart(loaded) : [];
    cache.set(key, items);
    return items;
  };

  /**
   * Find `ref` in one workspace and return the widget rows. With `loadTodoWidgetTree` (production) only
   * the target, its ancestors and its subtree are read, as FULL items, so the review read model and the
   * integration state are computed before the rows are slimmed. Repository errors (for example
   * DOCUMENT_API_UNSUPPORTED) propagate: the widget fails closed instead of reporting refs as missing.
   * @param {string} folder @param {string} ref
   * @returns {Promise<{ id: string, rows: Record<string, any>[] } | null>}
   */
  const findIn = async (folder, ref) => {
    if (!folder) return null;
    if (typeof deps.loadTodoWidgetTree === 'function') {
      const tree = await deps.loadTodoWidgetTree(path.resolve(folder), ref);
      if (!tree || !text(tree.id)) return null;
      const rows = await withLiveActiveStart(Array.isArray(tree.items) ? tree.items : []);
      return { id: text(tree.id), rows: collectTodoWidgetRows(rows, text(tree.id)) };
    }
    const items = await loadFolder(folder);
    const hit = findTodoForWidget(items, ref);
    return hit ? { id: text(hit.id), rows: collectTodoWidgetRows(items, text(hit.id)) } : null;
  };

  /**
   * Why the server would refuse to start the target. Only a subtask can wait for something, and a
   * finished one has nothing left to start.
   * @param {string} folder @param {{ id: string, rows: Record<string, any>[] }} hit
   */
  const startBlockOf = async (folder, hit) => {
    const row = hit.rows.find((item) => item.id === hit.id);
    if (!deps.loadTodoStartBlock || !row?.parentId || row.status === 'done') return {};
    const startBlock = await deps.loadTodoStartBlock(path.resolve(folder), hit.id);
    return startBlock ? { startBlock } : {};
  };

  /** @type {ReturnType<typeof listRegisteredTodoWorkspaces> | null} */
  let otherWorkspaces = null;

  /** @type {Array<Record<string, any>>} */
  const entries = [];
  for (const ref of refs) {
    const localHit = await findIn(primary.homeFolder, ref);
    if (localHit) {
      entries.push({
        ref,
        state: 'found',
        id: localHit.id,
        workspaceFolder: primary.homeFolder,
        workspaceId: primary.workspaceId,
        workspaceFile: primary.workspaceFile,
        workspaceName: primary.workspaceName,
        crossWorkspace: false,
        items: localHit.rows,
        ...(await startBlockOf(primary.homeFolder, localHit)),
      });
      continue;
    }

    if (mode === 'block') {
      entries.push({ ref, state: 'missing' });
      continue;
    }

    if (otherWorkspaces === null) {
      otherWorkspaces = listRegisteredTodoWorkspaces(settings)
        .filter((ws) => !primary.homeFolder || !samePath(ws.homeFolder, primary.homeFolder));
    }

    let matched = null;
    for (const ws of otherWorkspaces) {
      const hit = await findIn(ws.homeFolder, ref);
      if (hit) {
        matched = { ws, hit };
        break;
      }
    }

    if (!matched) {
      entries.push({ ref, state: 'missing' });
      continue;
    }

    const hitId = matched.hit.id;
    if (mode === 'ask' && !revealSet.has(ref) && !revealSet.has(hitId)) {
      entries.push({
        ref,
        state: 'cross_workspace_locked',
        workspaceFolder: matched.ws.homeFolder,
        workspaceId: matched.ws.workspaceId,
        workspaceFile: matched.ws.workspaceFile,
        workspaceName: matched.ws.workspaceName,
        crossWorkspace: true,
      });
      continue;
    }

    entries.push({
      ref,
      state: 'found',
      id: hitId,
      workspaceFolder: matched.ws.homeFolder,
      workspaceId: matched.ws.workspaceId,
      workspaceFile: matched.ws.workspaceFile,
      workspaceName: matched.ws.workspaceName,
      crossWorkspace: true,
      items: matched.hit.rows,
      ...(await startBlockOf(matched.ws.homeFolder, matched.hit)),
    });
  }

  return {
    ok: true,
    primaryWorkspace: {
      workspaceFolder: primary.homeFolder,
      workspaceId: primary.workspaceId,
      workspaceFile: primary.workspaceFile,
      workspaceName: primary.workspaceName,
      source: primary.source,
    },
    entries,
  };
}

/**
 * Resolve one decision card for a chat widget, scoping to the chat's own workspace first and
 * falling back to other registered workspaces according to `crossWorkspace`.
 *
 * @param {{
 *   decisionId: string,
 *   chatId?: string,
 *   workspaceId?: string,
 *   workspaceFile?: string,
 *   workspaceFolder?: string,
 *   crossWorkspace?: unknown,
 *   reveal?: boolean,
 * }} input
 * @param {{
 *   loadSettings?: () => Record<string, any>,
 *   getChat?: (id: string) => Promise<Record<string, any> | null | undefined>,
 *   getDecision: (id: string) => Promise<Record<string, any> | null | undefined>,
 *   presentDecision: (card: Record<string, any>) => Promise<Record<string, any>>,
 *   fallbackCwd?: string,
 * }} deps
 */
export async function resolveDecisionWidgetRef(input, deps) {
  const settings = typeof deps.loadSettings === 'function' ? deps.loadSettings() : loadSettings();
  const mode = normalizeCrossWorkspaceMode(input?.crossWorkspace);
  const decisionId = text(input?.decisionId);

  const primary = await resolveChatWidgetPrimaryWorkspace(input, {
    settings,
    getChat: deps.getChat,
    fallbackCwd: deps.fallbackCwd,
  });
  const primaryWorkspace = {
    workspaceFolder: primary.homeFolder,
    workspaceId: primary.workspaceId,
    workspaceFile: primary.workspaceFile,
    workspaceName: primary.workspaceName,
    source: primary.source,
  };

  if (!decisionId) return { ok: true, state: 'missing', primaryWorkspace };

  let card = null;
  try { card = await deps.getDecision(decisionId); } catch { card = null; }
  if (!card) return { ok: true, state: 'missing', primaryWorkspace };

  const cardFolder = text(card.workspaceFolder) ? path.resolve(text(card.workspaceFolder)) : '';
  if (cardFolder && primary.homeFolder && samePath(cardFolder, primary.homeFolder)) {
    return {
      ok: true,
      state: 'found',
      decision: await deps.presentDecision(card),
      workspaceFolder: primary.homeFolder,
      workspaceId: primary.workspaceId,
      workspaceFile: primary.workspaceFile,
      workspaceName: primary.workspaceName,
      crossWorkspace: false,
      primaryWorkspace,
    };
  }

  if (mode === 'block' || !cardFolder) {
    return { ok: true, state: 'missing', primaryWorkspace };
  }

  const other = listRegisteredTodoWorkspaces(settings).find((ws) => samePath(ws.homeFolder, cardFolder));
  if (!other) {
    return { ok: true, state: 'missing', primaryWorkspace };
  }

  if (mode === 'ask' && input?.reveal !== true) {
    return {
      ok: true,
      state: 'cross_workspace_locked',
      workspaceFolder: other.homeFolder,
      workspaceId: other.workspaceId,
      workspaceFile: other.workspaceFile,
      workspaceName: other.workspaceName,
      crossWorkspace: true,
      primaryWorkspace,
    };
  }

  return {
    ok: true,
    state: 'found',
    decision: await deps.presentDecision(card),
    workspaceFolder: other.homeFolder,
    workspaceId: other.workspaceId,
    workspaceFile: other.workspaceFile,
    workspaceName: other.workspaceName,
    crossWorkspace: true,
    primaryWorkspace,
  };
}

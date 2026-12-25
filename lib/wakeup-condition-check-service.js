/**
 * Create / list / cancel / run-now for `condition_check` rows. One module is
 * shared by the REST routes and the MCP tools so both validate identically.
 * The scheduler evaluates time and predicate gates before executing an action.
 */

import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { armWakeup, cancelWakeup, listWakeups, patchWakeup } from './persist/wakeups-persist.js';
import { getConditionPredicate } from './wakeup-condition-predicates.js';
import {
  CONDITION_CHECK_ACTION_START_TODO_CHAT,
  CONDITION_CHECK_BRIEF_MAX,
  CONDITION_CHECK_DEFAULT_TTL_MS,
  CONDITION_CHECK_KIND,
} from './wakeup-condition-check.js';

const TITLE_MAX = 120;
const MIN_TTL_MS = 60_000;
const MAX_TTL_MS = 90 * 24 * 60 * 60 * 1000;

const ISO_WITH_OFFSET_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/i;

/** @returns {{ ok: false, status: number, code: string, error: string }} */
const fail = (status, code, error, extra = {}) => ({ ok: false, status, code, error, ...extra });

/**
 * @param {{
 *   dataDir?: string,
 *   loadChat?: Function,
 *   getScheduler: () => Record<string, any>|null,
 *   getTodo: (workspaceFolder: string, todoId: string) => Record<string, any>|null|Promise<Record<string, any>|null>,
 *   now?: () => number,
 * }} deps
 */
export function createConditionCheckService(deps) {
  const options = { dataDir: deps.dataDir };
  const clock = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const scheduler = () => deps.getScheduler?.() || null;
  const kindDefinition = () => scheduler()?.listKindDefinitions?.().find((k) => k.kind === CONDITION_CHECK_KIND) || null;

  function toItem(row) {
    const described = scheduler()?.describeRow?.(row) || { dueAt: null, details: null };
    return {
      id: row.id,
      kind: row.kind,
      state: row.state,
      reason: row.reason || '',
      title: row.title || '',
      todoId: row.action?.todoId || '',
      trigger: row.trigger || null,
      action: row.action,
      chatId: row.action?.chatId || '',
      dueAt: row.trigger?.at || null,
      predicate: row.predicate || null,
      createdAt: row.createdAt || null,
      expiresAt: row.expiresAt || null,
      startedChatId: row.startedChatId || '',
      progress: described.details?.progress || null,
    };
  }

  /**
   * @param {unknown} at
   * @returns {any} `{ ok: true, atMs }` or a failure
   */
  function parseAt(at) {
    const atMs = typeof at === 'string' && ISO_WITH_OFFSET_RE.test(at) ? Date.parse(at) : NaN;
    if (!Number.isFinite(atMs)) return fail(400, 'invalid_at', 'at must be an ISO timestamp with an offset or Z');
    if (atMs < clock() - 60_000 || atMs > clock() + MAX_TTL_MS) return fail(400, 'at_out_of_range', 'at must be within the next 90 days');
    return { ok: true, atMs };
  }

  /**
   * @param {{ workspaceFolder?: string, title?: string, predicate?: { id?: string, params?: Record<string, any> }, todoId?: string, brief?: string, expiresInMs?: number, at?: string, graceMs?: number, action?: { type?: string, chatId?: string }, createdByChatId?: string }} input
   * @returns {Promise<{ ok: true, item: Record<string, any> } | { ok: false, status: number, code: string, error: string }>}
   */
  async function create(input = {}) {
    const workspaceFolder = String(input.workspaceFolder || '').trim();
    if (!workspaceFolder) return fail(400, 'invalid_workspace', 'workspaceFolder is required');
    const hasAt = input.at !== undefined && input.at !== null;
    const parsedAt = hasAt ? parseAt(input.at) : { ok: true, atMs: NaN };
    if (!parsedAt.ok) return parsedAt;
    const atMs = parsedAt.atMs;
    if (!hasAt && !input.predicate) return fail(400, 'missing_trigger', 'at or predicate is required');
    const predicateId = String(input.predicate?.id || '').trim();
    let normalizedPredicate = null;
    if (input.predicate) {
      const predicate = getConditionPredicate(predicateId);
      if (!predicate) return fail(400, 'unknown_predicate', `Unknown predicate: ${predicateId || '(empty)'}`);
      const params = predicate.validate(input.predicate.params);
      if (!params.ok) return fail(400, 'invalid_params', params.error);
      normalizedPredicate = { id: predicateId, params: params.value };
    }
    const actionType = input.action?.type || CONDITION_CHECK_ACTION_START_TODO_CHAT;
    if (!['start_todo_chat', 'resume_chat', 'notify'].includes(actionType)) return fail(400, 'invalid_action', 'Unknown action');
    const todoId = actionType === 'start_todo_chat' ? String(input.todoId || '').trim() : '';
    let todo = null;
    let chatId = '';
    if (actionType === 'start_todo_chat') {
      if (!todoId) return fail(400, 'invalid_todo', 'todoId is required');
      todo = await deps.getTodo(workspaceFolder, todoId);
      if (!todo) return fail(400, 'todo_not_found', 'The todo does not exist in this workspace');
    } else if (actionType === 'resume_chat') {
      chatId = String(input.action?.chatId || '').trim();
      const chat = chatId ? await deps.loadChat(chatId) : null;
      if (!chat) return fail(400, 'chat_not_found', 'Chat not found');
      if (path.resolve(chat.workspaceFolder || '') !== path.resolve(workspaceFolder)) return fail(400, 'chat_foreign_workspace', 'Chat belongs to another workspace');
      if (chat.archivedAt || chat.archived) return fail(400, 'chat_archived', 'Chat is archived');
    }
    const brief = String(input.brief ?? '').trim();
    if (brief.length > CONDITION_CHECK_BRIEF_MAX) return fail(400, 'brief_too_long', `brief must be at most ${CONDITION_CHECK_BRIEF_MAX} characters`);
    if (!brief && actionType !== 'start_todo_chat') return fail(400, 'invalid_brief', 'brief is required');
    const title = String(input.title || todo?.title || brief).trim().slice(0, TITLE_MAX);
    if (!title) return fail(400, 'invalid_title', 'title is required');
    const ttl = Number(input.expiresInMs);
    const ttlMs = Number.isFinite(ttl) && ttl > 0 ? Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, Math.round(ttl))) : CONDITION_CHECK_DEFAULT_TTL_MS;
    const grace = Number(input.graceMs);
    const graceMs = Number.isFinite(grace) && grace > 0 ? Math.min(7 * 86400_000, Math.max(MIN_TTL_MS, Math.round(grace))) : 86400_000;
    const now = clock();
    const createdAt = new Date(now).toISOString();
    // No await below this admission check: concurrent creates cannot over-admit.
    const active = listWakeups({ kind: CONDITION_CHECK_KIND }, options).filter((row) => ['armed', 'resuming'].includes(row.state));
    if (active.length >= 100) return fail(409, 'wakeups_full', 'Global check limit reached');
    if (active.filter((row) => path.resolve(row.action?.workspaceFolder || '') === path.resolve(workspaceFolder)).length >= 25) return fail(409, 'too_many_checks', 'Workspace check limit reached');
    const row = {
      id: randomUUID(),
      kind: CONDITION_CHECK_KIND,
      subjectType: actionType === 'start_todo_chat' ? 'todo' : actionType === 'resume_chat' ? 'chat' : 'workspace',
      subjectId: todoId || chatId || workspaceFolder,
      state: 'armed',
      reason: '',
      attempts: 0,
      pendingAttempt: 0,
      resumeRequestId: '',
      title,
      predicate: normalizedPredicate,
      ...(hasAt ? { trigger: { at: new Date(atMs).toISOString() } } : {}),
      createdByChatId: String(input.createdByChatId || ''),
      action: {
        type: actionType,
        todoId,
        chatId,
        brief: brief || `Scheduled check met: ${title}. Continue the todo.`,
        workspaceFolder,
      },
      createdAt,
      pausedAt: createdAt,
      expiresAt: new Date((hasAt ? atMs : now) + (hasAt && !normalizedPredicate ? graceMs : ttlMs)).toISOString(),
      startedChatId: '',
    };
    const armed = armWakeup(row, { ...options, now });
    return { ok: true, item: toItem(armed.record) };
  }

  /** @param {{ state?: string, workspaceFolder?: string }} [filter] */
  function list(filter = {}) {
    const state = String(filter.state || '').trim();
    return listWakeups({ kind: CONDITION_CHECK_KIND, ...(state ? { state } : {}) }, options)
      .filter((row) => !filter.workspaceFolder || path.resolve(row.action?.workspaceFolder || '') === path.resolve(filter.workspaceFolder)).map(toItem);
  }

  /** @param {string} id */
  function cancel(id, filter = {}) {
    const existing = listWakeups({ kind: CONDITION_CHECK_KIND }, options).find((row) => row.id === String(id || ''));
    if (!existing || (filter.workspaceFolder && path.resolve(existing.action?.workspaceFolder || '') !== path.resolve(filter.workspaceFolder))) return fail(404, 'not_found', 'Not found');
    if (existing.state !== 'armed') return fail(409, 'not_armed', 'Only an armed check can be cancelled');
    const result = cancelWakeup(existing.id, 'cancelled_by_user', { ...options, now: clock() });
    return { ok: true, item: toItem(result.record || existing) };
  }

  /**
   * Moves an armed timed check to another time; its late-delivery window keeps its length.
   *
   * @param {string} id
   * @param {unknown} at ISO timestamp with an offset
   */
  function reschedule(id, at) {
    const existing = listWakeups({ kind: CONDITION_CHECK_KIND }, options).find((row) => row.id === String(id || ''));
    if (!existing) return fail(404, 'not_found', 'Not found');
    if (existing.state !== 'armed') return fail(409, 'not_armed', 'Only an armed check can be rescheduled');
    const previousMs = Date.parse(existing.trigger?.at || '');
    if (!Number.isFinite(previousMs)) return fail(400, 'no_time_trigger', 'The check has no scheduled time');
    const parsed = parseAt(at);
    if (!parsed.ok) return parsed;
    const windowMs = Date.parse(existing.expiresAt || '') - previousMs;
    const row = patchWakeup(existing.id, {
      trigger: { at: new Date(parsed.atMs).toISOString() },
      expiresAt: new Date(parsed.atMs + (windowMs > 0 ? windowMs : 86400_000)).toISOString(),
    }, { ...options, now: clock(), expectState: 'armed' });
    return row ? { ok: true, item: toItem(row) } : fail(409, 'not_armed', 'Only an armed check can be rescheduled');
  }

  /**
   * Checks of every workspace with the names a human needs, for the Scheduled view.
   *
   * @param {{ pendingOnly?: boolean }} [filter]
   */
  async function overview(filter = {}) {
    const rows = listWakeups({ kind: CONDITION_CHECK_KIND }, options)
      .filter((row) => !filter.pendingOnly || ['armed', 'resuming'].includes(row.state));
    return Promise.all(rows.map(async (row) => {
      const item = toItem(row);
      const chatId = item.startedChatId || item.chatId;
      const chat = chatId ? await Promise.resolve(deps.loadChat?.(chatId)).catch(() => null) : null;
      const workspaceFolder = String(row.action?.workspaceFolder || '');
      return {
        id: item.id,
        state: item.state,
        reason: item.reason,
        title: item.title,
        brief: String(row.action?.brief || ''),
        actionType: String(row.action?.type || CONDITION_CHECK_ACTION_START_TODO_CHAT),
        dueAt: item.dueAt,
        expiresAt: item.expiresAt,
        updatedAt: row.updatedAt || item.createdAt,
        todoId: item.todoId,
        chatId,
        chatTitle: String(chat?.title || ''),
        chatArchived: Boolean(chat?.archivedAt || chat?.archived),
        chatMissing: Boolean(chatId) && !chat,
        workspaceFolder,
        workspaceName: path.basename(workspaceFolder),
      };
    }));
  }

  /**
   * Evaluates one check immediately. It never bypasses the predicate: an unmet
   * condition returns `condition_not_met` with the current progress and
   * changes nothing.
   *
   * @param {string} id
   */
  async function runNow(id) {
    const existing = listWakeups({ kind: CONDITION_CHECK_KIND }, options).find((row) => row.id === String(id || ''));
    if (!existing) return fail(404, 'not_found', 'Not found');
    const live = scheduler();
    if (!live || typeof live.runNow !== 'function') return fail(503, 'scheduler_unavailable', 'The scheduler is not running');
    const result = await live.runNow(existing.id);
    if (!result.ok) {
      return result.code === 'not_found'
        ? fail(404, 'not_found', 'Not found')
        : fail(409, 'not_armed', 'Only an armed check can be run');
    }
    const after = listWakeups({ kind: CONDITION_CHECK_KIND }, options).find((row) => row.id === existing.id) || existing;
    const progress = kindDefinition()?.getEvaluation?.(existing.id) || null;
    if (after.state === 'resumed') return { ok: true, item: toItem(after) };
    if (result.action === 'expire') return fail(409, 'expired', 'The check expired', { item: toItem(after) });
    if (result.action === 'block' || after.state === 'blocked') return fail(409, 'blocked', after.reason || result.reason, { item: toItem(after) });
    if (result.action === 'resume') return fail(409, 'start_deferred', 'The chat could not be started yet; the check stays armed', { item: toItem(after) });
    if (result.reason === 'not_due') return fail(409, 'not_due', 'The scheduled time has not arrived', { item: toItem(after) });
    return fail(409, 'condition_not_met', result.reason || 'not_met', { progress, item: toItem(after) });
  }

  return { create, list, cancel, reschedule, overview, runNow };
}

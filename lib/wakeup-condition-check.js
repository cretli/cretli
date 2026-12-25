/**
 * Durable deterministic wake-ups: an optional time and predicate gate a fresh
 * todo chat, an existing chat run, or a notification. Preflight never writes.
 * Unknown chat-start outcomes are blocked rather than replayed after a crash.
 */

import { getConditionPredicate } from './wakeup-condition-predicates.js';
import { CONDITION_CHECK_SETTINGS_SCHEMA, readConditionCheckSettings } from './condition-check-settings.js';

export const CONDITION_CHECK_KIND = 'condition_check';
export const CONDITION_CHECK_ACTION_START_TODO_CHAT = 'start_todo_chat';
export const CONDITION_CHECK_BRIEF_MAX = 1500;
export const CONDITION_CHECK_DEFAULT_TTL_MS = 14 * 24 * 60 * 60 * 1000;

const EVALUATION_CACHE_MAX = 500;

/** Definitive refusals: no run started, so the attempt is refunded. */
const REFUND_CODES = new Set([
  'adapter_unavailable', 'recipient_busy', 'still_active', 'update_in_progress', 'runtime_not_ready',
  'todo.blockedByTree', 'WORKTREE_REUSE_BUSY',
]);
const isRefundCode = (code) => REFUND_CODES.has(code) || code.startsWith('slot_');
const BLOCK_CODES = new Set(['chat_archived', 'chat_not_found', 'start_failed']);

const codeOf = (err) => String(err && typeof err === 'object' && ('code' in err || 'key' in err) ? (err.code || err.key) : '').trim();

/**
 * @param {Record<string, any>} row stored wake-up row
 * @returns {Record<string, any>|null} a normalized record, or null for a malformed row
 */
export function normalizeConditionCheckRecord(row) {
  if (!row || typeof row !== 'object' || !row.id) return null;
  const predicate = row.predicate && typeof row.predicate === 'object' ? row.predicate : {};
  const action = row.action && typeof row.action === 'object' ? row.action : {};
  return {
    ...row,
    title: String(row.title || ''),
    predicate: { id: String(predicate.id || ''), params: predicate.params && typeof predicate.params === 'object' ? predicate.params : {} },
    action: {
      type: String(action.type || 'start_todo_chat'),
      chatId: String(action.chatId || ''),
      todoId: String(action.todoId || ''),
      brief: String(action.brief || ''),
      workspaceFolder: String(action.workspaceFolder || ''),
    },
    atMs: Date.parse(row.trigger?.at || ''),
    expiresMs: Date.parse(row.expiresAt || ''),
    startedChatId: String(row.startedChatId || ''),
    requestSeq: Number(row.requestSeq) || 0,
    attempts: Number(row.attempts) || 0,
    pendingAttempt: Number(row.pendingAttempt) || 0,
  };
}

/**
 * @param {{
 *   loadChat?: Function, getTransport?: Function, publishNotify?: Function,
 *   loadDelegations: () => Record<string, any>[],
 *   getLimit?: (input: Record<string, any>) => Record<string, any>|null,
 *   startTodoAgent: (input: Record<string, any>) => Promise<Record<string, any>>,
 *   startChatRun: (input: Record<string, any>) => Promise<Record<string, any>>,
 *   lookupChatRunRequest: (input: Record<string, any>) => Record<string, any>|null,
 *   probeChatRunLiveness: (input: Record<string, any>) => Record<string, any>|null,
 *   isColdChatIdle?: (input: { chatId: string, chat: Record<string, any> }) => boolean,
 *   patchRow: (id: string, fields: Record<string, any>, now: number) => Record<string, any>|null,
 *   readSettings?: () => Record<string, any>,
 * }} deps
 * @returns {Record<string, any>} a kind for `createWakeupScheduler().registerKind`
 */
export function createConditionCheckKind(deps) {
  const readSettings = deps.readSettings || (() => readConditionCheckSettings());
  /** @type {Map<string, { at: string, met: boolean, current: number|null, target: number|null, error: string }>} */
  const evaluations = new Map();

  function remember(id, entry) {
    evaluations.delete(id);
    evaluations.set(id, entry);
    if (evaluations.size > EVALUATION_CACHE_MAX) evaluations.delete(evaluations.keys().next().value);
  }

  /** Read-only snapshot for the read API; empty after a restart until the next tick. */
  function getEvaluation(id) {
    return evaluations.get(String(id || '')) || null;
  }

  async function prepare(record, ctx) {
    const settings = ctx.settings || {};
    const expired = Number.isFinite(record.expiresMs) && ctx.now >= record.expiresMs;
    if (expired || settings.enabled === false) return { skipped: true };
    if (Number.isFinite(record.atMs) && ctx.now < record.atMs) return { notYet: true };
    const predicate = record.predicate.id ? getConditionPredicate(record.predicate.id) : null;
    if (!predicate && (record.predicate.id || !Number.isFinite(record.atMs))) return { unknownPredicate: true };
    const at = new Date(ctx.now).toISOString();
    let evaluation;
    try {
      if (predicate) {
        const params = predicate.validate(record.predicate.params);
        if (!params.ok) throw new Error(params.error || 'invalid_params');
        evaluation = predicate.evaluate(params.value, { loadDelegations: deps.loadDelegations });
      } else evaluation = { met: true };
    } catch (err) {
      // A failing predicate degrades to `defer`; it must never stop the tick.
      const error = err instanceof Error ? err.message : String(err || 'predicate_failed');
      remember(record.id, { at, met: false, current: null, target: null, error });
      return { error };
    }
    remember(record.id, { at, met: evaluation.met === true, current: evaluation.current, target: evaluation.target, error: '' });
    if (evaluation.met === true && record.action.type === 'resume_chat') {
      const chat = await deps.loadChat(record.action.chatId);
      if (!chat) return { blocked: 'chat_not_found' };
      if (chat.archivedAt || chat.archived) return { blocked: 'chat_archived' };
      const live = deps.probeChatRunLiveness({ chatId: record.action.chatId });
      // After a server restart an unused chat has no in-memory room (`state_missing`). That is
      // not a running turn: the durable run registry decides, otherwise the row would only expire.
      const idle = live?.known === true
        ? live.busy === false
        : live?.reason === 'state_missing' && deps.isColdChatIdle?.({ chatId: record.action.chatId, chat }) === true;
      if (!idle) return { busy: true };
      const lockout = deps.getLimit?.({ harness: deps.getTransport(chat), model: chat.model || undefined });
      return { evaluation, lockout };
    }
    let lockout = null;
    if (evaluation.met === true && record.action.type !== 'notify' && settings.harness && typeof deps.getLimit === 'function') {
      try {
        lockout = deps.getLimit({ harness: settings.harness, model: settings.model || undefined }) || null;
      } catch {
        lockout = null;
      }
    }
    return { evaluation, lockout };
  }

  function decide({ record, now, settings, prepared }) {
    if (settings?.enabled === false) return { action: 'skip', reason: 'disabled' };
    if (Number.isFinite(record.expiresMs) && now >= record.expiresMs) return { action: 'expire', reason: 'expired' };
    if (prepared?.notYet) return { action: 'defer', reason: 'not_due' };
    if (prepared?.blocked) return { action: 'block', reason: prepared.blocked };
    if (prepared?.busy) return { action: 'defer', reason: 'chat_busy' };
    if (prepared?.unknownPredicate) return { action: 'block', reason: 'unknown_predicate' };
    if (prepared?.error) return { action: 'defer', reason: `predicate_error: ${prepared.error}` };
    if (prepared?.evaluation?.met !== true) return { action: 'defer', reason: 'not_met' };
    if (prepared.lockout) return { action: 'defer', reason: 'harness_locked' };
    return { action: 'resume', reason: 'met' };
  }

  function classifyStartError(err) {
    const code = codeOf(err);
    if (isRefundCode(code)) return { outcome: 'refund', reason: code };
    if (err && typeof err === 'object' && err.status === 404) return { outcome: 'blocked', reason: 'todo_not_found' };
    if (BLOCK_CODES.has(code)) return { outcome: 'blocked', reason: code };
    return { outcome: 'blocked', reason: code || 'start_failed' };
  }

  /** Refund outcome that also moves the request id forward for the next attempt. */
  function refund(record, reason, ctx) {
    deps.patchRow(record.id, { requestSeq: (Number(record.requestSeq) || 0) + 1 }, ctx.now);
    return { outcome: 'refund', reason };
  }

  async function execute(row, ctx) {
    const record = normalizeConditionCheckRecord(row);
    const settings = ctx.settings || {};
    if (record.action.type === 'notify') {
      try {
        await deps.publishNotify(record);
        return { outcome: 'resumed', reason: '' };
      } catch {
        return refund(record, 'publish_failed', ctx);
      }
    }
    let chatId = record.action.type === 'resume_chat' ? record.action.chatId : record.startedChatId;
    let prompt = record.action.brief;
    if (!chatId) {
      let started;
      try {
        started = await deps.startTodoAgent({
          workspaceFolder: record.action.workspaceFolder,
          todoId: record.action.todoId,
          body: {
            forceNew: true,
            workspaceFolder: record.action.workspaceFolder,
            ...(settings.harness ? { agentTransport: settings.harness } : {}),
            ...(settings.model ? { model: settings.model } : {}),
          },
        });
      } catch (err) {
        const failed = classifyStartError(err);
        return failed.outcome === 'refund' ? refund(record, failed.reason, ctx) : failed;
      }
      chatId = String(started?.chat?.id || '').trim();
      if (!chatId) return { outcome: 'blocked', reason: 'start_failed' };
      // Persist the chat id BEFORE the first prompt so a crash or a refund can
      // never lead to a second chat for this row.
      deps.patchRow(record.id, { startedChatId: chatId }, ctx.now);
      prompt = `${record.action.brief}\n\n${String(started.initialPrompt || '')}`.trim();
    } else if (record.action.type === 'resume_chat') {
      prompt = `[SCHEDULED] ${record.action.brief}`;
    } else {
      prompt = `${record.action.brief}\n\ncretli-ref todo=${record.action.todoId}`;
    }
    try {
      // The transcript shows only the brief; the appended todo start contract
      // (or todo reference) still reaches the harness through `prompt`.
      const displayText = String(record.action.brief || '').trim() || 'Wakeup condition met';
      const run = await deps.startChatRun({ chatId, prompt, displayText, requestId: record.resumeRequestId, mode: 'agent', origin: { kind: 'system', subtype: 'wakeup' } });
      if (run?.accepted === true) return { outcome: 'resumed', reason: '' };
      if (run?.accepted === false) return refund(record, 'not_accepted', ctx);
      return { outcome: 'ambiguous', reason: 'acceptance_unconfirmed' };
    } catch (err) {
      const code = codeOf(err);
      if (isRefundCode(code)) return refund(record, code, ctx);
      if (BLOCK_CODES.has(code)) return { outcome: 'blocked', reason: code };
      return { outcome: 'ambiguous', reason: code || 'start_error' };
    }
  }

  async function resolveCrash(row, ctx = {}) {
    // Recovery may republish notifications, so it must also honor the switch.
    if (ctx.settings?.enabled === false) return { outcome: 'ambiguous', reason: 'disabled' };
    const record = normalizeConditionCheckRecord(row);
    if (record.action.type === 'notify') {
      try {
        await deps.publishNotify(record);
        return { outcome: 'resumed', reason: '' };
      } catch {
        return refund(record, 'publish_failed', { now: Date.now() });
      }
    }
    if (record.action.type === 'resume_chat') record.startedChatId = record.action.chatId;
    // No chat id on the row means a chat may or may not exist: never start another.
    if (!record.startedChatId) return { outcome: 'blocked', reason: 'start_uncertain' };
    let lookup = null;
    try {
      lookup = deps.lookupChatRunRequest({ chatId: record.startedChatId, requestId: record.resumeRequestId });
    } catch {
      lookup = null;
    }
    if (lookup?.accepted === true) return { outcome: 'resumed', reason: '' };
    if (lookup?.accepted === false) return refund(record, 'not_accepted', { now: Date.now() });
    const live = deps.probeChatRunLiveness({ chatId: record.startedChatId });
    if (live?.known === true && live.busy === true) return { outcome: 'resumed', reason: '' };
    return { outcome: 'blocked', reason: 'start_uncertain' };
  }

  return {
    kind: CONDITION_CHECK_KIND,
    label: 'Scheduled wake-ups',
    description: 'Starts a todo chat, wakes a chat, or notifies at a scheduled time or when a condition holds. No model calls while waiting.',
    settingsSchema: CONDITION_CHECK_SETTINGS_SCHEMA,
    getSettings: readSettings,
    normalize: normalizeConditionCheckRecord,
    resolveDueAt: (record) => record.trigger?.at || null,
    describeRow: (record) => {
      const evaluation = getEvaluation(record.id);
      return {
        dueAt: record.trigger?.at || null,
        details: {
          title: String(record.title || ''),
          actionType: record.action?.type || 'start_todo_chat',
          chatId: record.action?.chatId || '',
          todoId: String(record.action?.todoId || (record.subjectType === 'todo' ? record.subjectId : '') || ''),
          predicate: String(record.predicate?.id || ''),
          expiresAt: record.expiresAt || null,
          startedChatId: String(record.startedChatId || ''),
          progress: evaluation
            ? { at: evaluation.at, met: evaluation.met, current: evaluation.current, target: evaluation.target, error: evaluation.error }
            : null,
        },
      };
    },
    selectCandidates: ({ records }) => records
      .filter((record) => record.state === 'armed')
      .sort((a, b) => (Number.isFinite(a.atMs) ? a.atMs : Date.parse(a.createdAt) || 0) - (Number.isFinite(b.atMs) ? b.atMs : Date.parse(b.createdAt) || 0))
      .map((record) => ({ record, dueAt: record.trigger?.at || null })),
    // A refund hands the attempt back, so the attempt number alone repeats on a retry;
    // `requestSeq` (bumped on every refund) keeps the retry from deduping into the refused
    // request. Persisted state prevents replaying an uncertain start.
    buildRequestId: (record, attempt) => {
      const seq = Number(record.requestSeq) || 0;
      return `condcheck:${record.id}:${Number(attempt) || 1}${seq ? `:r${seq}` : ''}`;
    },
    prepare,
    decide,
    execute,
    resolveCrash,
    getEvaluation,
  };
}

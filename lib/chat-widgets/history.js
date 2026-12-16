/**
 * Server-authored `meta/chatWidget` history records.
 *
 * A widget the server creates while a blocking tool call waits (a consent card) has no tool result
 * to carry a `cretli-widget id=` marker yet, so the server appends its own history record:
 * `{ kind: 'meta', variant: 'chatWidget', payload: JSON.stringify({ widgetId }) }`. It goes through
 * the regular server write path (`appendChatHistoryEvents(chatId, '', items, callOptions)` with the
 * default server producer, current chat epoch and a reserved clientSeq) and is broadcast like the
 * other server cards, so the card shows up in the stream immediately and is replayed after reload.
 *
 * An uncertain write (the error carries `details.retryToken`: `history_commit_unknown`, a
 * resumable `history_batch_incomplete`, `history_committed_readback_failed`) is re-driven with the
 * SAME token (no new append, so no duplicate record). A non-resumable failure only logs a warning:
 * the consent itself keeps working, the card is still reachable through the instance API.
 *
 * `meta/todoWidgetAction` uses the same write path: after a human approves, starts or re-scopes a
 * todo from a `todo` card, the chat gets a one-line note `{ todoId, action, targetChatId?, track? }`
 * so the agent of that chat sees the click in its history.
 */

import { appendChatHistoryEvents } from '../persist/chat-history-service.js';
import { broadcastChatHistoryUpdate } from '../sdk/sdk-history-updates.ts';
import {
  buildTodoWidgetActionHistoryRecord,
  normalizeTodoWidgetActionPayload,
  parseTodoWidgetActionHistoryPayload,
  TODO_WIDGET_ACTION_HISTORY_VARIANT,
  TODO_WIDGET_ACTIONS,
} from './todo-action-record.js';
import { queueTodoWidgetActionContext } from './todo-action-context.js';

export const CHAT_WIDGET_HISTORY_VARIANT = 'chatWidget';
/** Re-drives of one uncertain append; the first call is not counted. */
export const CHAT_WIDGET_HISTORY_MAX_RETRIES = 2;

const WIDGET_ID = /^[A-Za-z0-9-]{1,128}$/;

/**
 * @param {string} widgetId
 * @returns {{ kind: 'meta', variant: 'chatWidget', payload: string }}
 */
export function buildChatWidgetHistoryRecord(widgetId) {
  if (!WIDGET_ID.test(String(widgetId || ''))) throw Object.assign(new Error('Invalid widget id'), { code: 'invalid_widget_id' });
  return { kind: 'meta', variant: CHAT_WIDGET_HISTORY_VARIANT, payload: JSON.stringify({ widgetId }) };
}

/**
 * @param {unknown} payload record payload string
 * @returns {string} widget id, or '' when the payload is not a valid chatWidget payload
 */
export function parseChatWidgetHistoryPayload(payload) {
  if (typeof payload !== 'string' || !payload) return '';
  try {
    const parsed = JSON.parse(payload);
    const id = typeof parsed?.widgetId === 'string' ? parsed.widgetId.trim() : '';
    return WIDGET_ID.test(id) ? id : '';
  } catch {
    return '';
  }
}

/**
 * Retry token of an uncertain append, or '' when the error is final.
 * @param {unknown} error
 */
export function resumableHistoryRetryToken(error) {
  const details = /** @type {any} */ (error)?.details;
  if (!details || typeof details.retryToken !== 'string' || !details.retryToken) return '';
  if (details.resumable === false) return '';
  return details.retryToken;
}

export {
  buildTodoWidgetActionHistoryRecord,
  normalizeTodoWidgetActionPayload,
  parseTodoWidgetActionHistoryPayload,
  TODO_WIDGET_ACTION_HISTORY_VARIANT,
  TODO_WIDGET_ACTIONS,
};

/**
 * Shared append loop of the server-authored meta records: an uncertain commit is re-driven with
 * the first retry token (never a second append), a final failure only logs a warning.
 *
 * @param {string} chatId
 * @param {Record<string, unknown>} rec
 * @param {Record<string, unknown>} logDetails
 * @param {{
 *   append?: typeof appendChatHistoryEvents,
 *   broadcast?: typeof broadcastChatHistoryUpdate,
 *   warn?: (message: string, details?: Record<string, unknown>) => void,
 * }} deps
 * @returns {Promise<{ ok: boolean, code?: string, attempts: number, appended?: any[] }>}
 */
async function appendServerMetaRecord(chatId, rec, logDetails, deps) {
  const append = deps.append || appendChatHistoryEvents;
  const broadcast = deps.broadcast || broadcastChatHistoryUpdate;
  const warn = deps.warn || ((message, details) => console.warn(`[cretli] ${message}`, details || ''));
  const items = [{ rec }];
  const label = `${String(rec.variant)} history record not written`;
  /** @type {{ retryToken?: string }} */
  const callOptions = {};
  let attempts = 0;
  for (;;) {
    attempts += 1;
    let result;
    try {
      result = await append(chatId, '', /** @type {any} */ (items), callOptions);
    } catch (error) {
      const token = resumableHistoryRetryToken(error);
      const code = String(/** @type {any} */ (error)?.code || 'history_append_failed');
      if (!token || attempts > CHAT_WIDGET_HISTORY_MAX_RETRIES) {
        warn(label, { chatId, ...logDetails, code, attempts });
        return { ok: false, code, attempts };
      }
      // Keep the first token: it names the recorded batch that the adapter re-drives.
      if (callOptions.retryToken === undefined) callOptions.retryToken = token;
      continue;
    }
    if (!result?.ok) {
      const code = String(result?.code || 'history_append_failed');
      warn(label, { chatId, ...logDetails, code, attempts });
      return { ok: false, code, attempts };
    }
    try {
      broadcast(chatId, result.appended, result.identity);
    } catch {
      // The record is persisted; a failed live push only delays the card until the next read.
    }
    return { ok: true, attempts, appended: result.appended };
  }
}

/**
 * Appends one `meta/chatWidget` record for `widgetId` to the chat and broadcasts it.
 *
 * @param {string} chatId
 * @param {string} widgetId
 * @param {{
 *   append?: typeof appendChatHistoryEvents,
 *   broadcast?: typeof broadcastChatHistoryUpdate,
 *   warn?: (message: string, details?: Record<string, unknown>) => void,
 * }} [deps]
 * @returns {Promise<{ ok: boolean, code?: string, attempts: number }>}
 */
export async function appendChatWidgetHistoryRecord(chatId, widgetId, deps = {}) {
  const { appended: _appended, ...result } = await appendServerMetaRecord(chatId, buildChatWidgetHistoryRecord(widgetId), { widgetId }, deps);
  return result;
}

/**
 * Appends one `meta/todoWidgetAction` note (a human acted on a todo card in this chat) and
 * broadcasts it. The note is the chat's own record of the click, so the agent sees it in history.
 *
 * @param {string} chatId
 * @param {{ todoId: string, action: string, targetChatId?: string, track?: string }} action
 * @param {Parameters<typeof appendChatWidgetHistoryRecord>[2] & { contextStore?: object }} [deps]
 * @returns {Promise<{ ok: boolean, code?: string, attempts: number }>}
 */
export async function appendTodoWidgetActionHistoryRecord(chatId, action, deps = {}) {
  const rec = buildTodoWidgetActionHistoryRecord(action);
  const { appended, ...result } = await appendServerMetaRecord(chatId, rec, { todoId: action.todoId, action: action.action }, deps);
  if (result.ok) {
    try {
      queueTodoWidgetActionContext(chatId, action, appended, { store: /** @type {any} */ (deps.contextStore) });
    } catch (error) {
      console.warn('[chat-widgets] failed to queue todo action context:', error?.message || error);
    }
  }
  return result;
}

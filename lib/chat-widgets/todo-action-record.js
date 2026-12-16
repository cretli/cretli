/**
 * Pure shape of the `meta/todoWidgetAction` history note (no persistence imports), shared by the
 * history writer, the chat widget route and the MCP history formatter.
 */

/** Todo widget actions a human can take that leave a note in the chat. */
export const TODO_WIDGET_ACTION_HISTORY_VARIANT = 'todoWidgetAction';
export const TODO_WIDGET_ACTIONS = Object.freeze([
  'approve', 'approveAndRun', 'approveAnyway', 'run', 'buildPlan', 'reviewPlan', 'moreRound', 'track',
  'confirmIntegration',
]);
const TODO_ID = /^[A-Za-z0-9-]{1,128}$/;
const CHAT_ID = /^[A-Za-z0-9-]{1,128}$/;
const TRACK_VALUES = new Set(['quick', 'standard', 'sensitive', 'list', 'list_review', 'plan_only']);

/**
 * Normalized payload of one todo widget action, or null when the input is not valid.
 *
 * @param {unknown} input
 * @returns {{ todoId: string, action: string, targetChatId?: string, track?: string } | null}
 */
export function normalizeTodoWidgetActionPayload(input) {
  const value = /** @type {Record<string, unknown>} */ (input && typeof input === 'object' ? input : {});
  const todoId = typeof value.todoId === 'string' ? value.todoId.trim() : '';
  const action = typeof value.action === 'string' ? value.action.trim() : '';
  if (!TODO_ID.test(todoId) || !TODO_WIDGET_ACTIONS.includes(action)) return null;
  const targetChatId = typeof value.targetChatId === 'string' ? value.targetChatId.trim() : '';
  if (targetChatId && !CHAT_ID.test(targetChatId)) return null;
  const track = typeof value.track === 'string' ? value.track.trim() : '';
  if (action === 'track' && !TRACK_VALUES.has(track)) return null;
  return {
    todoId,
    action,
    ...(targetChatId ? { targetChatId } : {}),
    ...(action === 'track' ? { track } : {}),
  };
}

/**
 * @param {{ todoId: string, action: string, targetChatId?: string, track?: string }} input
 * @returns {{ kind: 'meta', variant: 'todoWidgetAction', payload: string }}
 */
export function buildTodoWidgetActionHistoryRecord(input) {
  const payload = normalizeTodoWidgetActionPayload(input);
  if (!payload) throw Object.assign(new Error('Invalid todo widget action'), { code: 'invalid_todo_widget_action' });
  return { kind: 'meta', variant: TODO_WIDGET_ACTION_HISTORY_VARIANT, payload: JSON.stringify(payload) };
}

/**
 * @param {unknown} payload record payload string
 * @returns {{ todoId: string, action: string, targetChatId?: string, track?: string } | null}
 */
export function parseTodoWidgetActionHistoryPayload(payload) {
  if (typeof payload !== 'string' || !payload) return null;
  try {
    return normalizeTodoWidgetActionPayload(JSON.parse(payload));
  } catch {
    return null;
  }
}

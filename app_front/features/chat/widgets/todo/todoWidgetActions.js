/**
 * Write flows of the `todo` chat widget with their I/O injected, so the order of the requests
 * (approve with CAS, then exactly one orchestrator start; one history note per action) is unit
 * tested in node. The Lit component passes the real REST calls and pickers.
 */
import { resolveApproveAndRunRequest, resolvePlanApproveRequest } from './todoWidgetModel.js';

/**
 * @typedef {{ ok?: boolean, error?: string, code?: string, item?: Record<string, any>, affectedItems?: Record<string, any>[] }} TodoPatchResult
 * @typedef {(id: string, payload: Record<string, any>) => Promise<TodoPatchResult>} TodoPatch
 */

/**
 * Approve the plan of one card. The CAS revision is the one of the plan text on screen; a newer
 * plan fails on the server (409) instead of being approved unseen.
 *
 * @param {{
 *   card: import('./todoWidgetModel.js').TodoWidgetCard,
 *   entry?: import('./todoWidgetModel.js').TodoWidgetPlanEntry,
 *   strict?: boolean,
 *   patch: TodoPatch,
 *   now?: () => string,
 * }} input `strict` requires the open, current plan text ("approve and run").
 * @returns {Promise<{ ok: true, result: TodoPatchResult } | { ok: false, reason: string, result?: TodoPatchResult }>}
 */
export async function approveTodoPlan(input) {
  const request = input.strict
    ? resolveApproveAndRunRequest(input.card, input.entry)
    : resolvePlanApproveRequest(input.card, input.entry);
  if (!request.allowed) return { ok: false, reason: 'reason' in request ? request.reason : 'unavailable' };
  const approvedAt = input.now ? input.now() : new Date().toISOString();
  const result = await input.patch(input.card.id, { plan: { approvedAt }, expectedUpdatedAt: request.expectedUpdatedAt });
  if (!result?.ok) return { ok: false, reason: String(result?.code || 'rejected'), result };
  return { ok: true, result };
}

/**
 * "Approve and run": approve with CAS, and only after a successful approval start the
 * orchestrator once (a new chat through the picker, or this chat).
 *
 * @param {{
 *   card: import('./todoWidgetModel.js').TodoWidgetCard,
 *   entry?: import('./todoWidgetModel.js').TodoWidgetPlanEntry,
 *   patch: TodoPatch,
 *   start: (card: import('./todoWidgetModel.js').TodoWidgetCard, approved: TodoPatchResult) => Promise<unknown> | unknown,
 *   now?: () => string,
 * }} input
 * @returns {Promise<{ ok: true, result: TodoPatchResult } | { ok: false, reason: string, result?: TodoPatchResult }>}
 */
export async function approveAndRunTodo(input) {
  const approved = await approveTodoPlan({ ...input, strict: true });
  if (!approved.ok) return approved;
  await input.start(input.card, approved.result);
  return approved;
}

/**
 * Stable idempotency key of one widget action. The same click (and a retry of its POST) reuses the
 * key, so the server writes the chat note once.
 *
 * @param {{ chatId: string, todoId: string, action: string, targetChatId?: string, track?: string, revision?: string }} input
 */
export function todoWidgetActionKey(input) {
  return ['todo-action', input.chatId, input.todoId, input.action, input.targetChatId || '', input.track || '', input.revision || '']
    .join(':')
    .slice(0, 200);
}

/**
 * Send one message about the click into the chat that shows the card (the server delivers it as a turn,
 * like a decision answer). A network error is retried once with the same key, so a replay sends no
 * second message; a final failure is not surfaced.
 *
 * @param {{ chatId: string, todoId: string, action: string, targetChatId?: string, track?: string, revision?: string, displayText?: string }} input
 * @param {{ post: (body: Record<string, any>) => Promise<{ ok?: boolean } | null | undefined> }} deps
 * @returns {Promise<boolean>}
 */
export async function recordTodoWidgetAction(input, deps) {
  if (!input.chatId || !input.todoId) return false;
  const body = {
    chatId: input.chatId,
    todoId: input.todoId,
    action: input.action,
    ...(input.targetChatId ? { targetChatId: input.targetChatId } : {}),
    ...(input.track ? { track: input.track } : {}),
    ...(input.displayText ? { displayText: input.displayText } : {}),
    idempotencyKey: todoWidgetActionKey(input),
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const result = await deps.post(body);
      if (result?.ok) return true;
    } catch {
      // Retry below with the same key: the server answers a replay without a second note.
    }
  }
  return false;
}

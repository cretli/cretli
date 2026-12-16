/**
 * Delivers a human click on a todo card to its chat as a real message (a turn the agent answers),
 * the same way a decision-card answer is delivered, instead of a UI-only history note.
 */
import { wakeChatWithHumanAnswer } from '../decisions/decision-chat-wake.js';

const ACTION_TEXT = Object.freeze({
  approve: 'approved the plan from the card',
  approveAndRun: 'approved the plan and started the run',
  approveAnyway: 'approved the plan although its review did not pass',
  run: 'started the run',
  buildPlan: 'started writing the plan',
  reviewPlan: 'started the plan review',
  moreRound: 'started another plan review round',
  track: 'changed the track',
  confirmIntegration: 'confirmed the integration from the card',
});

/**
 * @param {{ todoId: string, action: string, track?: string }} payload
 * @returns {string}
 */
export function formatTodoActionMessage(payload) {
  const base = `Todo ${payload.todoId.slice(0, 8)}: ${ACTION_TEXT[payload.action] || payload.action}`;
  return payload.action === 'track' && payload.track ? `${base} to ${payload.track}.` : `${base}.`;
}

/**
 * @param {string} chatId
 * @param {{ todoId: string, action: string, targetChatId?: string, track?: string }} payload
 * @param {{ displayText?: string, key?: string, wake?: typeof wakeChatWithHumanAnswer }} [options]
 * @returns {Promise<{ ok: boolean, code?: string }>}
 */
export async function deliverTodoWidgetAction(chatId, payload, { displayText = '', key = '', wake = wakeChatWithHumanAnswer } = {}) {
  // An action that started its work in this very chat already starts a run here; a message would start a second one.
  if (payload.targetChatId && payload.targetChatId === chatId) return { ok: true };
  const text = formatTodoActionMessage(payload);
  const result = await wake({
    chatId,
    requestId: `todo-action:${chatId}:${key || `${payload.todoId}:${payload.action}`}`,
    prompt: `[TODO CARD ACTION]\nThe human used the todo card in Cretli: ${text}\nContinue the work according to this action.`,
    displayText: String(displayText || '').trim() || text,
    subtype: 'todo_action',
  });
  return result.ok ? { ok: true } : { ok: false, code: result.error || result.delivery || 'delivery_failed' };
}

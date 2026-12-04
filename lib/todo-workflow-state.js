/**
 * Read model of a todo's refine/orchestrator workflow loop for the human UI (the `todo` chat
 * widget). The loop state lives in the delegation workflow store keyed by (parent chat, leaf);
 * a todo can have several rows (one per refine or orchestrator chat), so the newest row that
 * names the todo as its leaf wins, falling back to chat-wide rows of the todo's linked chats.
 */
import { applyDelegationWorkflowPatch } from './delegation-workflow.js';
import { loadDelegationWorkflows } from './persist/delegation-workflows-persist.js';

/** Stop reasons after which a human decides between one more round and approving anyway. */
export const TODO_WORKFLOW_ROUND_CAP_STOPS = Object.freeze([
  'rounds_exhausted',
  'rounds_exhausted_soft',
  'closure_rounds_exhausted',
  'same_findings',
]);

/** @param {unknown} reason */
export function isTodoWorkflowRoundCapStop(reason) {
  return TODO_WORKFLOW_ROUND_CAP_STOPS.includes(String(reason || '').trim());
}

/**
 * Workflow rows that belong to the todo, newest first.
 *
 * @param {Record<string, any>[]} rows
 * @param {string} todoId
 * @param {Iterable<string>} [chatIds] chats linked to the todo (chat-wide rows of those count too)
 * @returns {Record<string, any>[]}
 */
export function selectTodoWorkflowRows(rows, todoId, chatIds = []) {
  const leaf = String(todoId || '').trim().toLowerCase();
  if (!leaf) return [];
  const chats = new Set([...chatIds].map((id) => String(id || '').trim()).filter(Boolean));
  return (Array.isArray(rows) ? rows : [])
    .filter((row) => {
      const rowLeaf = String(row?.leafId || '').trim().toLowerCase();
      if (rowLeaf) return rowLeaf === leaf;
      return chats.has(String(row?.parentChatId || '').trim());
    })
    .sort((a, b) => String(b?.updatedAt || '').localeCompare(String(a?.updatedAt || '')));
}

/**
 * @param {Record<string, any>[]} rows
 * @param {string} todoId
 * @param {Iterable<string>} [chatIds]
 * @returns {{ stopReason: string, roundCap: boolean, round: number, maxRounds: number, parentChatId: string, updatedAt: string } | null}
 */
export function summarizeTodoWorkflowState(rows, todoId, chatIds = []) {
  const [row] = selectTodoWorkflowRows(rows, todoId, chatIds);
  if (!row) return null;
  const stopReason = String(row.stopReason || '').trim();
  return {
    stopReason,
    roundCap: isTodoWorkflowRoundCapStop(stopReason),
    round: Number(row.round) || 0,
    maxRounds: Number(row.maxRounds) || 0,
    parentChatId: String(row.parentChatId || '').trim(),
    updatedAt: String(row.updatedAt || '').trim(),
  };
}

/**
 * @param {string} todoId
 * @param {Iterable<string>} [chatIds]
 * @param {{ load?: () => Record<string, any>[] }} [deps]
 */
export function readTodoWorkflowState(todoId, chatIds = [], deps = {}) {
  const load = deps.load || loadDelegationWorkflows;
  return summarizeTodoWorkflowState(load(), todoId, chatIds);
}

/**
 * "One more round" from the human UI: lift the round cap on every row of the todo that is stopped
 * by it (`workflow_update resume_rounds`; `same_findings` also needs its stop cleared, which
 * resume_rounds alone keeps). Rows without a round-cap stop are left untouched.
 *
 * @param {string} todoId
 * @param {Iterable<string>} [chatIds]
 * @param {{
 *   load?: () => Record<string, any>[],
 *   apply?: (patch: Record<string, unknown>) => Record<string, any>,
 * }} [deps]
 * @returns {{ resumed: Array<{ parentChatId: string, leafId: string, stopReason: string }> }}
 */
export function resumeTodoWorkflowRounds(todoId, chatIds = [], deps = {}) {
  const load = deps.load || loadDelegationWorkflows;
  const apply = deps.apply || applyDelegationWorkflowPatch;
  const resumed = [];
  for (const row of selectTodoWorkflowRows(load(), todoId, chatIds)) {
    const stopReason = String(row.stopReason || '').trim();
    if (!isTodoWorkflowRoundCapStop(stopReason)) continue;
    const leafId = String(row.leafId || '').trim();
    apply({
      parentChatId: row.parentChatId,
      leafId,
      resumeRounds: true,
      ...(stopReason === 'same_findings' ? { clearStop: true } : {}),
      idempotencyKey: `ui-resume-rounds:${String(todoId).trim()}:${String(row.updatedAt || '')}`,
    });
    resumed.push({ parentChatId: String(row.parentChatId), leafId, stopReason });
  }
  return { resumed };
}

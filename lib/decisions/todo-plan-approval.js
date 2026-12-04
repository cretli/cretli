import { listTodos, updateTodo } from '../persist/todos-store.js';
import { stalePlanReviewerSessionsForTodoPlanChange } from '../plan-reviewer-cooperation-service.js';
import { syncTodoReviewTarget } from '../todo-review-sync-hooks.js';
import { logDelegationEvent } from '../delegation-log.js';
import { getWorkspaceWatcher } from '../persist/workspace-watchers-persist.js';

import { changeDecision, listPendingDecisions } from './decision-store.js';
import { planChain, resolveTodoPlanGateApproval } from '../todo-plan-gate.js';

/** Close pending plan questions whose entire scope has an approved or inactive gate. */
export async function closeApprovedPlanDecisions({ dataDir, workspaceFolder, todoId }, { change = changeDecision } = {}) {
  const { items } = await listTodos(dataDir, workspaceFolder);
  const approvedAt = items.find((row) => row.id === todoId)?.plan?.approvedAt;
  const approvedTime = Date.parse(approvedAt || '');
  if (!Number.isFinite(approvedTime)) return;
  const policy = getWorkspaceWatcher(workspaceFolder, { dataDir })?.policy || {};
  const subtree = new Set(items.filter((row) => planChain(items, row).some((node) => node.id === todoId)).map((row) => row.id));
  const { items: cards } = await listPendingDecisions(dataDir, workspaceFolder);
  for (const card of cards) {
    const ids = [...new Set([...(card.subject?.todoIds || []), ...(card.subject?.todoId ? [card.subject.todoId] : [])])];
    const planQuestion = card.kind === 'plan_approval'
      || (card.kind === 'needs_human' && ids.some((id) => card.blockerKey === `plan_approval:${id}`));
    if (!planQuestion || !ids.length || !ids.every((id) => subtree.has(id))
      || !(Date.parse(card.createdAt) < approvedTime)
      || !ids.every((id) => {
        const gate = resolveTodoPlanGateApproval(items, items.find((row) => row.id === id), policy);
        return !gate.gated || gate.approvedAt;
      })) continue;
    // The pending/revision CAS deliberately skips a missing card or a concurrent human claim.
    await change(dataDir, card.id, card.revision, 'stale', {
      staleReason: 'plan_approved', archivedAt: new Date().toISOString(), archivedBy: { kind: 'plan-approval' },
    });
  }
}

/** Shared plan write effects for the todo PATCH route and a decision card. */
export async function afterTodoPlanWrite({ dataDir, workspaceFolder, todoId, markdownChanged = true }) {
  // Approval-only writes do not change plan.markdown or plan.markdownUpdatedAt, so neither
  // plan-reviewer sessions nor todo.review snapshots can become stale. Skipping them avoids a full
  // workspace delegation scan on every human plan approval.
  try {
    await closeApprovedPlanDecisions({ dataDir, workspaceFolder, todoId });
  } catch (error) {
    // The plan is already saved; decision cleanup must not fail the approval request.
    logDelegationEvent('todo-plan-decision-cleanup-failed', {}, {
      todoId, workspaceFolder,
      message: error instanceof Error ? error.message : String(error),
    });
  }
  if (!markdownChanged) return;
  try {
    await stalePlanReviewerSessionsForTodoPlanChange({ dataDir, workspaceFolder, todoId });
  } catch {
    // The todo write succeeds even if cooperation cleanup fails.
  }
  await syncTodoReviewTarget({ todoId, workspaceFolder, dataDir }, { source: 'plan-edit' });
}

/** Approve through the todo store CAS and the same plan effects as the UI PATCH route. */
export async function approveTodoPlanFromDecision({ dataDir, workspaceFolder, todo }) {
  const doc = await updateTodo(dataDir, workspaceFolder, todo.id, {
    plan: { ...todo.plan, approvedAt: new Date().toISOString() }, expectedUpdatedAt: todo.updatedAt,
    appendChangelog: { kind: 'note', text: '[plan-approved]' },
  });
  await afterTodoPlanWrite({ dataDir, workspaceFolder, todoId: todo.id, markdownChanged: false });
  return doc;
}

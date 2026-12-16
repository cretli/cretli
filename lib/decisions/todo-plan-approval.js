import { updateTodo } from '../persist/todos-store.js';
import { stalePlanReviewerSessionsForTodoPlanChange } from '../plan-reviewer-cooperation-service.js';
import { syncTodoReviewTarget } from '../todo-review-sync-hooks.js';
import { logDelegationEvent } from '../delegation-log.js';
import { scheduleWorkspaceWatcherAutopilot } from '../workspace-watcher-event-schedule.js';

import { changeDecision, listPendingDecisions } from './decision-store.js';
import { decisionTodoIds, loadPlanApprovalContext, planApprovedReasons, planGatesForTodos } from './decision-explain.js';
import { planChain } from '../todo-plan-gate.js';

/**
 * Close pending plan-bound cards (`isPlanBoundDecision`) in the approved subtree whose todos all have
 * an open plan gate approved after the card was raised. The same predicate drives the `plan_approved`
 * freshness reason of the periodic stale-archive worker, which stays the fallback for missed paths.
 *
 * @returns {Promise<number>} number of cards archived
 */
export async function closeApprovedPlanDecisions({ dataDir, workspaceFolder, todoId }, { change = changeDecision, loadContext = loadPlanApprovalContext } = {}) {
  const context = await loadContext(dataDir, workspaceFolder);
  const { items } = context;
  const approvedAt = items.find((row) => row.id === todoId)?.plan?.approvedAt;
  if (!Number.isFinite(Date.parse(approvedAt || ''))) return 0;
  const subtree = new Set(items.filter((row) => planChain(items, row).some((node) => node.id === todoId)).map((row) => row.id));
  const { items: cards } = await listPendingDecisions(dataDir, workspaceFolder);
  let archived = 0;
  for (const card of cards) {
    const scope = decisionTodoIds(card);
    if (!scope.length || !scope.every((id) => subtree.has(id))) continue;
    const reasons = planApprovedReasons(card, planGatesForTodos(scope, context), { planOnlyCycleIds: context.planOnlyCycleIds });
    if (!reasons.length) continue;
    // The pending/revision CAS deliberately skips a missing card or a concurrent human claim.
    const at = new Date().toISOString();
    const updated = await change(dataDir, card.id, card.revision, 'stale', {
      staleReason: 'plan_approved', archivedAt: at, archivedBy: { kind: 'plan-approval' },
    }, 'pending', {
      key: 'archived:plan-approval', type: 'stale_archived', at,
      snapshot: { staleReason: 'plan_approved', archivedBy: 'plan-approval', reasons: reasons.slice(0, 10) },
    });
    if (updated) archived += 1;
  }
  return archived;
}

/** Shared plan write effects for the todo PATCH route and a decision card. */
export async function afterTodoPlanWrite({ dataDir, workspaceFolder, todoId, markdownChanged = true }, { schedule = scheduleWorkspaceWatcherAutopilot } = {}) {
  // Approval-only writes do not change plan.markdown or plan.markdownUpdatedAt, so neither
  // plan-reviewer sessions nor todo.review snapshots can become stale. Skipping them avoids a full
  // workspace delegation scan on every human plan approval.
  try {
    // The todo write already nudged the Watcher, possibly before these cards were archived; nudge
    // again so the leaf is claimed on the next tick instead of after the next periodic one.
    if (await closeApprovedPlanDecisions({ dataDir, workspaceFolder, todoId }) > 0) {
      schedule({ workspaceFolder, dataDir });
    }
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

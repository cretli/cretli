import { syncGateDecisionCards, executeGateDecision } from './gate-adapters.js';
import { appendChatNotice } from '../persist/chat-history-service.js';
import { OTHER_ANSWER_ID } from './decision-request.js';
import { listTodos, getTodo, updateTodo } from '../persist/todos-store.js';
import { summarizeTodoIntegration } from '../todo-integration-read.js';
import { approveTodoPlanFromDecision } from './todo-plan-approval.js';
import {
  confirmWorkspaceTodoIntegration, markTodoIntegrationNoCode, rejectWorkspaceTodoIntegration,
} from '../workspace-watcher-integration.js';
import { buildContinuation, reconcileDecisionContinuations } from './decision-continuation.js';
import { computeDecisionScopeVersion } from './decision-request.js';
import { applyPolicyUpgrade } from './decision-autonomy.js';
import { executeOperatorProposal } from './operator-proposal.js';
import { executeTriageProposal, hasTriageProgress, TRIAGE_PROPOSAL_KIND } from './triage-proposal.js';
import { createDecision, changeDecision, listDecisions, listPendingDecisions } from './decision-store.js';
import { integrationContext, planApprovalContext } from './decision-context.js';

function eligible(row, kind, card = null) {
  if (!row) return false;
  if (kind === 'plan_approval') return Boolean(row.plan?.markdown && !row.plan?.approvedAt);
  if (kind === 'integration') {
    const state = summarizeTodoIntegration(row).state;
    // A closing triage action asks the human to close a todo that is not (yet) awaiting; it stays open until integrated.
    if (card?.subject?.origin === TRIAGE_PROPOSAL_KIND) return state !== 'integrated';
    return state === 'awaiting';
  }
  return true;
}
export async function syncDecisionCards(dataDir, workspaceFolder) {
  await syncGateDecisionCards(dataDir, workspaceFolder);
  const todos = (await listTodos(dataDir, workspaceFolder)).items;
  const byId = new Map(todos.map((row) => [row.id, row]));
  for (const card of (await listPendingDecisions(dataDir, workspaceFolder)).items) {
    if (!card.subject.todoId) continue;
    const row = byId.get(card.subject.todoId);
    // A triage card with recorded progress (reopened after a crash) follows its own revision chain; the executor
    // re-checks it step by step, so the subject revision check would wrongly stale a resumable package.
    if (card.kind === TRIAGE_PROPOSAL_KIND && hasTriageProgress(card)) continue;
    if (!row || row.updatedAt !== card.subject.updatedAt || !eligible(row, card.kind, card)) {
      await changeDecision(dataDir, card.id, card.revision, 'stale');
    }
  }
  // A pending question is void once all its todos are gone/done or their scope (plan revision) changed.
  for (const card of (await listPendingDecisions(dataDir, workspaceFolder)).items) {
    const ids = card.subject.todoIds || [];
    if (card.kind !== 'needs_human' || !ids.length || !card.relations?.structured) continue;
    const rows = ids.map((id) => byId.get(id));
    const gone = rows.every((row) => !row || row.status === 'done');
    const scopeChanged = !gone && await computeDecisionScopeVersion(dataDir, workspaceFolder, ids) !== card.relations.scopeVersion;
    if (gone || scopeChanged) await changeDecision(dataDir, card.id, card.revision, 'stale');
  }
  await reconcileDecisionContinuations(dataDir, workspaceFolder);
  // A `deciding` card is never reset here: its owner may be another request or process mid-effect.
  // Only the explicit, human-only reopen route (lib/routes/decisions-routes.js) releases a stranded claim.
  const priorDecisions = await listDecisions(dataDir, workspaceFolder);
  for (const row of todos) {
    const common = {
      subject: { todoId: row.id, updatedAt: row.updatedAt }, workspaceFolder,
      summary: String(row.title || ''), evidence: [], producer: 'todo-adapter',
      harnessChatId: row.orchestratorChatId || row.chatId || row.createdByChatId, onTimeout: 'nothing',
    };
    const planRevision = row.plan?.markdownUpdatedAt || row.plan?.updatedAt;
    const planRejected = priorDecisions.some((card) => card.kind === 'plan_approval'
      && card.subject.todoId === row.id && card.subject.planRevision === planRevision
      && card.status === 'decided' && card.optionId === 'reject');
    // Human-only kinds: the shared context format only describes the card; options keep their ids and are resolved
    // below by the plan/integration services, never by the triage executor.
    if (eligible(row, 'plan_approval') && !planRejected) await createDecision(dataDir, {
      ...common, ...planApprovalContext(row, planRevision), subject: { ...common.subject, planRevision },
      kind: 'plan_approval',
      dedupeKey: `plan:${workspaceFolder}:${row.id}`, recommended: 'approve',
    });
    if (eligible(row, 'integration')) await createDecision(dataDir, {
      ...common, ...integrationContext(row), kind: 'integration',
      dedupeKey: `integration:${workspaceFolder}:${row.id}`, recommended: 'confirm',
    });
  }
  return listPendingDecisions(dataDir, workspaceFolder);
}
/**
 * Runs the effect of a human (or automatic) decision. `claim` is the caller's mutable `{ revision }` of the
 * `deciding` claim; multi-step effects (triage packages) advance it when they record progress on the card.
 */
export async function executeDecision(card, optionId, dataDir, reason = '', request = undefined, claim = null) {
  if (card.kind === 'doc_proposal') {
    const { isHumanDecisionRequest } = await import('../routes/decisions-routes.js');
    if (!request || !isHumanDecisionRequest(request)) return { ok: false, reason: 'human_required' };
    const { getDocsService } = await import('../docs/docs-service.js');
    return getDocsService(dataDir).resolveProposal(card, optionId, 'human');
  }
  if (card.kind === 'operator_proposal') return executeOperatorProposal(card, optionId, dataDir);
  if (card.kind === TRIAGE_PROPOSAL_KIND) return executeTriageProposal(card, optionId, dataDir, reason, claim);
  if (card.kind === 'policy_upgrade') {
    return ['accept', 'reject'].includes(optionId) ? applyPolicyUpgrade(dataDir, card, optionId) : { ok: false, reason: 'unknown_option' };
  }
  const gateResult = await executeGateDecision(card, optionId, dataDir, request, reason);
  if (gateResult) return gateResult;
  const { workspaceFolder, subject } = card;
  if (subject.chatId && !subject.todoId && !['plan_approval', 'integration', 'policy_upgrade'].includes(card.kind)) {
    const option = card.options.find((entry) => entry.id === optionId);
    if (!option && optionId !== OTHER_ANSWER_ID) return { ok: false, reason: 'unknown_option' };
    if (optionId === OTHER_ANSWER_ID && !String(reason || '').trim()) return { ok: false, reason: 'answer_required' };
    const response = { decisionId: card.id, kind: card.kind, optionId, option: option || null,
      text: String(reason || '').trim().slice(0, 4000), todoIds: subject.todoIds || [] };
    // A todo-bound needs_human answer reaches the todo's next cycle through the continuation; any other answer
    // wakes the asking chat, whose agent has usually ended its turn while the card was open.
    const continuationOwned = card.kind === 'needs_human' && (subject.todoIds || []).length > 0;
    const { wakeChatWithDecisionAnswer, formatDecisionAnswerShort } = await import('./decision-chat-wake.js');
    const wake = continuationOwned ? null : await wakeChatWithDecisionAnswer({
      card, chatId: subject.chatId, optionId, option: option || null, text: response.text,
    }).catch((error) => ({ ok: false, delivery: 'failed', error: String(error?.message || error) }));
    // Without a run or a queued message the answer stays visible as a readable history notice. The notice is a
    // side channel: a rejecting chat-history backend must not roll the card back and lose the answer.
    const result = wake?.ok ? { ok: true } : await appendChatNotice(subject.chatId,
      `${card.title || card.question || 'Decision'} → ${formatDecisionAnswerShort({ optionId, option, text: response.text })}`,
      { action: 'decision_response', decisionId: card.id })
      .catch((error) => ({ ok: false, error: String(error?.message || error) }));
    const delivery = { chatNotice: result?.ok ? 'delivered' : 'failed', ...(wake ? { chatWake: wake.delivery } : {}) };
    if (card.kind === 'needs_human') {
      // The decision document is the durable channel; the (usually closed) cycle chat notice is best-effort.
      return { ok: true, response: { ...response, ...delivery }, continuation: buildContinuation(card, optionId, reason) };
    }
    return result?.ok ? { ok: true, response: { ...response, ...delivery } } : { ok: false, reason: 'chat_delivery_failed' };
  }
  const row = await getTodo(dataDir, workspaceFolder, subject.todoId);
  if (!row || row.updatedAt !== subject.updatedAt || !eligible(row, card.kind, card)) return { ok: false, reason: 'stale' };
  if (optionId === OTHER_ANSWER_ID) {
    const chatId = row.orchestratorChatId || row.chatId || row.createdByChatId;
    if (!chatId || !String(reason || '').trim()) return { ok: false, reason: 'answer_required' };
    const result = await appendChatNotice(chatId, `${card.title || 'Decision'} → ${String(reason).trim().slice(0, 4000)}`,
      { action: 'decision_response', decisionId: card.id, todoId: row.id });
    return { ok: result?.ok === true };
  }
  if (card.kind === 'plan_approval') {
    if (optionId === 'approve') {
      await approveTodoPlanFromDecision({ dataDir, workspaceFolder, todo: row });
    } else if (optionId === 'reject') {
      await updateTodo(dataDir, workspaceFolder, row.id, {
        appendChangelog: { kind: 'note', text: String(reason || 'Plan rejected; revision requested.').slice(0, 1000) },
        expectedUpdatedAt: subject.updatedAt,
      });
    }
    return { ok: true };
  }
  if (card.kind === 'integration') {
    const input = { dataDir, workspaceFolder, todoId: row.id, expectedUpdatedAt: subject.updatedAt };
    if (optionId === 'confirm') return confirmWorkspaceTodoIntegration(/** @type {any} */ ({ ...input, humanAttested: true, proof: { simple: true } }));
    if (optionId === 'no_code') return markTodoIntegrationNoCode({ ...input, humanAttested: true, reason: 'No code changes required.' });
    if (optionId === 'reject') return rejectWorkspaceTodoIntegration({ ...input, reason: 'Integration rejected by the operator.' });
  }
  return { ok: false, reason: 'unsupported_kind' };
}

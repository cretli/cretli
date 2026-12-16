import { syncGatesWithSnapshot, executeGateDecision } from './gate-adapters.js';
import { appendChatNotice } from '../persist/chat-history-service.js';
import { OTHER_ANSWER_ID } from './decision-request.js';
import { peekTodos, getTodo, updateTodo } from '../persist/todos-store.js';
import { summarizeTodoIntegration } from '../todo-integration-read.js';
import { approveTodoPlanFromDecision } from './todo-plan-approval.js';
import {
  confirmWorkspaceTodoIntegration, markTodoIntegrationNoCode, readMergedCommitCandidate, readOneClickConfirmBlocker, rejectWorkspaceTodoIntegration,
} from '../workspace-watcher-integration.js';
import { buildContinuation, reconcileDecisionContinuations } from './decision-continuation.js';
import { computeDecisionScopeVersion } from './decision-request.js';
import { applyPolicyUpgrade, readAutonomyState } from './decision-autonomy.js';
import { executeOperatorProposal } from './operator-proposal.js';
import { executeTriageProposal, hasTriageProgress, TRIAGE_PROPOSAL_KIND } from './triage-proposal.js';
import { createDecision, changeDecision, getDecisionHistorySummary, listPendingDecisions } from './decision-store.js';
import { CONFIRM_COMMIT_PREFIX, integrationContext, planApprovalContext } from './decision-context.js';
import { startSmartMergeFromDecision } from './integration-smart-merge.js';
import { checkIntegrationUnlocked } from '../integration-lock.js';

// A visited set bounds malformed cyclic trees as well as normal subtrees.
function subtreeLeafCount(todos, rootId) {
  const children = new Map();
  for (const row of todos) {
    if (!children.has(row.parentId)) children.set(row.parentId, []);
    children.get(row.parentId).push(row.id);
  }
  const pending = [...(children.get(rootId) || [])], seen = new Set([rootId]);
  let count = 0;
  while (pending.length) {
    const id = pending.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    const next = children.get(id) || [];
    if (!next.length) count++;
    else pending.push(...next);
  }
  return count;
}

/**
 * Option to recommend on an `integration` card. A todo that is not `done` (a tree with open leaves, its worktree
 * still unmerged) cannot be attested: one-click confirm refuses it, so recommending it only misleads. A done todo
 * whose result still sits in its worktree gets "smart merge": it has to be integrated first, not rejected.
 * After a merge was applied, the branch commit is recommended instead, unless task files are still uncommitted.
 */
export function recommendedIntegrationOption(row, blocker = '', merged = null) {
  // A reported merge moves the todo back to `doing`; it waits for the human, so it is judged like a done one.
  if (merged) return merged.dirty.length ? '' : `${CONFIRM_COMMIT_PREFIX}${merged.commit}`;
  if (String(row?.status || '') !== 'done' && !row?.integration?.appliedAt) return 'reject';
  return blocker ? 'smart_merge' : 'confirm';
}

// Syncs run on every card list and the check spawns Git, so the answer is reused for a short while.
const confirmBlockers = new Map();
const CONFIRM_BLOCKER_TTL_MS = 60_000;

/** The blocker of a one-click confirm, '' when there is none, null when the check itself failed. */
async function confirmBlocker(dataDir, workspaceFolder, row) {
  const key = `${dataDir}\u0000${row.id}\u0000${row.updatedAt}`;
  const cached = confirmBlockers.get(key);
  if (cached && Date.now() - cached.at < CONFIRM_BLOCKER_TTL_MS) return cached.value;
  const value = await readOneClickConfirmBlocker({ dataDir, workspaceFolder, todoId: row.id }).catch(() => null);
  if (confirmBlockers.size >= 1000) confirmBlockers.clear();
  confirmBlockers.set(key, { at: Date.now(), value });
  return value;
}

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
/** Non-enumerable symbol attaching the same-revision history summary to a sync result. */
export const DECISION_SYNC_SUMMARY = Symbol('decisionSyncSummary');

export async function syncDecisionCards(dataDir, workspaceFolder) {
  const { streakResetAt } = readAutonomyState(dataDir);
  const todos = (await peekTodos(dataDir, workspaceFolder)).items;
  const planTodoIds = todos.filter((row) => eligible(row, 'plan_approval')).map((row) => row.id);
  // Gate sync touches only pending cards; summary reads only decided cards. Running both in
  // parallel cuts one full worker round trip per GET /api/decisions.
  const [gateSnapshot, initialSummary] = await Promise.all([
    syncGatesWithSnapshot(dataDir, workspaceFolder),
    getDecisionHistorySummary(dataDir, workspaceFolder, { planTodoIds, since: streakResetAt }),
  ]);
  let summary = initialSummary;
  const byId = new Map(todos.map((row) => [row.id, row]));
  // The todo snapshot predates the card reads below: a card raised for a todo created or updated after it must
  // not be staled from the old snapshot, so a mismatch is re-checked against the current todo first.
  const current = async (id, matches) => {
    const row = byId.get(id);
    if (row && matches(row)) return row;
    return getTodo(dataDir, workspaceFolder, id).catch(() => row || null);
  };
  let pending = gateSnapshot ?? await listPendingDecisions(dataDir, workspaceFolder);
  let changed = false;
  for (const card of pending.items) {
    if (!card.subject.todoId) continue;
    const row = await current(card.subject.todoId, (r) => r.updatedAt === card.subject.updatedAt);
    // A triage card with recorded progress (reopened after a crash) follows its own revision chain; the executor
    // re-checks it step by step, so the subject revision check would wrongly stale a resumable package.
    if (card.kind === TRIAGE_PROPOSAL_KIND && hasTriageProgress(card)) continue;
    if (!row || row.updatedAt !== card.subject.updatedAt || !eligible(row, card.kind, card)) {
      changed = true;
      await changeDecision(dataDir, card.id, card.revision, 'stale');
    }
  }
  // A pending question is void once all its todos are gone/done or their scope (plan revision) changed.
  if (changed) pending = await listPendingDecisions(dataDir, workspaceFolder);
  let needsHumanChanged = false;
  for (const card of pending.items) {
    const ids = card.subject.todoIds || [];
    if (card.kind !== 'needs_human' || !ids.length || !card.relations?.structured) continue;
    const rows = await Promise.all(ids.map((id) => current(id, (r) => r.status !== 'done')));
    const gone = rows.every((row) => !row || row.status === 'done');
    const scopeChanged = !gone && await computeDecisionScopeVersion(dataDir, workspaceFolder, ids) !== card.relations.scopeVersion;
    if (gone || scopeChanged) {
      needsHumanChanged = true;
      await changeDecision(dataDir, card.id, card.revision, 'stale');
    }
  }
  let reconciled = false;
  if ((Number(summary?.unsettledContinuations) || 0) > 0) {
    await reconcileDecisionContinuations(dataDir, workspaceFolder);
    reconciled = true;
  }
  // A `deciding` card is never reset here: its owner may be another request or process mid-effect.
  // Only the explicit, human-only reopen route (lib/routes/decisions-routes.js) releases a stranded claim.
  // Re-read pending/summary only when something mutated or their revisions diverged.
  if (needsHumanChanged || reconciled) pending = await listPendingDecisions(dataDir, workspaceFolder);
  if (reconciled || (planTodoIds.length && summary.revision !== pending.revision)) {
    summary = await getDecisionHistorySummary(dataDir, workspaceFolder, { planTodoIds, since: streakResetAt });
  }
  const currentCards = pending.items;
  const rejectedPlans = new Set();
  for (const [todoId, planRevision] of summary?.rejectedPlans || []) rejectedPlans.add(`${todoId}\u0000${planRevision ?? ''}`);
  const existingPlans = new Map(currentCards.filter((card) => card.kind === 'plan_approval')
    .map((card) => [card.dedupeKey, card.subject.updatedAt]));
  const integrationCards = new Map(currentCards
    .filter((card) => card.kind === 'integration').map((card) => [card.subject.todoId, card]));
  let wroteCards = false;
  for (const row of todos) {
    const common = {
      subject: { todoId: row.id, updatedAt: row.updatedAt }, workspaceFolder,
      summary: String(row.title || ''), evidence: [], producer: 'todo-adapter',
      harnessChatId: row.orchestratorChatId || row.chatId || row.createdByChatId, onTimeout: 'nothing',
    };
    const planRevision = row.plan?.markdownUpdatedAt || row.plan?.updatedAt;
    const planRejected = rejectedPlans.has(`${row.id}\u0000${planRevision ?? ''}`);
    // Human-only kinds: the shared context format only describes the card; options keep their ids and are resolved
    // below by the plan/integration services, never by the triage executor.
    if (eligible(row, 'plan_approval') && !planRejected
      && existingPlans.get(`plan:${workspaceFolder}:${row.id}`) !== row.updatedAt) {
      wroteCards = true;
      await createDecision(dataDir, {
        ...common, ...planApprovalContext(row, planRevision, undefined, subtreeLeafCount(todos, row.id)), subject: { ...common.subject, planRevision },
        kind: 'plan_approval',
        dedupeKey: `plan:${workspaceFolder}:${row.id}`, recommended: 'approve',
      });
    }
    if (eligible(row, 'integration')) {
      const card = integrationCards.get(row.id);
      const applied = Boolean(row.integration?.appliedAt && !row.integration?.reason);
      // A card waiting for a merge is re-checked: the blocker can go away without the todo changing.
      const heldForMerge = card?.recommended === 'smart_merge' && (row.status === 'done' || applied)
        && !card.options.some((option) => option.id.startsWith(CONFIRM_COMMIT_PREFIX));
      // Replace only a card that recommends something the server refuses, or a second merge of an applied one.
      if (card && !heldForMerge && (card.options.some((option) => option.id.startsWith(CONFIRM_COMMIT_PREFIX))
        || (card.recommended !== 'confirm' && !(applied && ['smart_merge', 'reject'].includes(card.recommended))))) continue;
      // While a merge runs the todo is not waiting for a human; the card returns when the lock is released.
      const { lock } = checkIntegrationUnlocked({ dataDir, workspaceFolder });
      if (!card && !applied && lock?.owner === 'single' && lock.todoId === row.id) continue;
      const checked = row.status === 'done' || applied ? await confirmBlocker(dataDir, workspaceFolder, row) : '';
      // Still blocked, or unknown: keep recommending the merge.
      if (heldForMerge && checked !== '') continue;
      const blocker = checked || '';
      if (card && !blocker && !heldForMerge) continue;
      const merged = blocker ? readMergedCommitCandidate({ workspaceFolder, todo: row }) : null;
      if (card && card.recommended !== 'confirm' && !merged && !heldForMerge) continue;
      // The store keeps one card per key and revision, so the corrected card needs its own key: one per
      // replaced card, because a blocker can come and go on the same todo revision.
      wroteCards = true;
      if (card) await changeDecision(dataDir, card.id, card.revision, 'stale');
      await createDecision(dataDir, {
        ...common, ...integrationContext(row, undefined, blocker, merged), kind: 'integration',
        dedupeKey: `integration:${workspaceFolder}:${row.id}${merged ? ':merged' : blocker ? ':worktree' : ''}${card ? `:after:${card.id}` : ''}`,
        recommended: recommendedIntegrationOption(row, blocker, merged),
      });
    }
  }
  const result = wroteCards ? await listPendingDecisions(dataDir, workspaceFolder) : pending;
  if (summary && summary.revision === result.revision) {
    Object.defineProperty(result, DECISION_SYNC_SUMMARY, { value: { summary, streakResetAt }, enumerable: false });
  }
  return result;
}
/**
 * Runs the effect of a human (or automatic) decision. `claim` is the caller's mutable `{ revision }` of the
 * `deciding` claim; multi-step effects (triage packages) advance it when they record progress on the card.
 */
export async function executeDecision(card, optionId, dataDir, reason = '', request = undefined, claim = null) {
  if (['doc_proposal', 'chat_send'].includes(card.kind)) {
    const { isHumanDecisionRequest } = await import('../routes/decisions-routes.js');
    if (!request || !isHumanDecisionRequest(request)) return { ok: false, reason: 'human_required' };
    if (card.kind === 'chat_send') {
      const { resolveChatSend } = await import('./chat-send.js');
      return resolveChatSend(card, optionId);
    }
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
    if (optionId === 'smart_merge') {
      if (!card.options.some((option) => option.id === optionId)) return { ok: false, reason: 'unknown_option' };
      return startSmartMergeFromDecision({ dataDir, workspaceFolder, todo: row });
    }
    const input = { dataDir, workspaceFolder, todoId: row.id, expectedUpdatedAt: subject.updatedAt };
    if (optionId.startsWith(CONFIRM_COMMIT_PREFIX)) {
      // Only the commit the human saw on the card can be attested.
      if (!card.options.some((option) => option.id === optionId)) return { ok: false, reason: 'unknown_option' };
      const commit = optionId.slice(CONFIRM_COMMIT_PREFIX.length);
      return confirmWorkspaceTodoIntegration(/** @type {any} */ ({ ...input, humanAttested: true, proof: { commit } }));
    }
    if (optionId === 'confirm') return confirmWorkspaceTodoIntegration(/** @type {any} */ ({ ...input, humanAttested: true, proof: { simple: true } }));
    if (optionId === 'no_code') return markTodoIntegrationNoCode({ ...input, humanAttested: true, reason: 'No code changes required.' });
    if (optionId === 'reject') return rejectWorkspaceTodoIntegration({ ...input, reason: 'Integration rejected by the operator.' });
  }
  return { ok: false, reason: 'unsupported_kind' };
}

/**
 * Integration confirmation on the `todo` chat widget. The widget does not decide anything itself:
 * it offers the confirm option of the pending `integration` decision card, which the server builds,
 * and answers it through the same `POST /api/decisions/:id` as the Decisions panel.
 */
import { decisionRequestInit } from '../../../decisions/decisionLogic.js';

/** Mirrors `CONFIRM_COMMIT_PREFIX` of lib/decisions/decision-context.js (a server-only module). */
export const CONFIRM_COMMIT_PREFIX = 'confirm_commit_';

/**
 * @typedef {{ decision: Record<string, any>, optionId: string, commit: string, effect: string }} TodoWidgetIntegrationConfirm
 */

/**
 * Only a card that waits for integration is worth a read of the decision list.
 *
 * @param {{ found?: boolean, integrationState?: string } | null | undefined} card
 */
export function needsIntegrationDecision(card) {
  return Boolean(card?.found && card.integrationState === 'awaiting');
}

/**
 * The confirmation the pending card offers for one todo, or null when the server would refuse it
 * (the card then recommends smart merge or reject). A commit option is offered even without a
 * recommendation: its effect text warns about task files that are still uncommitted.
 *
 * @param {Record<string, any>[] | null | undefined} decisions
 * @param {string} todoId
 * @returns {TodoWidgetIntegrationConfirm | null}
 */
export function resolveIntegrationConfirm(decisions, todoId) {
  const decision = (decisions || []).find((row) => row?.kind === 'integration'
    && row.status === 'pending' && row.subject?.todoId === todoId);
  if (!decision) return null;
  const options = Array.isArray(decision.options) ? decision.options : [];
  const option = options.find((row) => String(row?.id || '').startsWith(CONFIRM_COMMIT_PREFIX))
    || (decision.recommended === 'confirm' ? options.find((row) => row?.id === 'confirm') : null);
  if (!option) return null;
  return {
    decision,
    optionId: option.id,
    commit: option.id.startsWith(CONFIRM_COMMIT_PREFIX) ? option.id.slice(CONFIRM_COMMIT_PREFIX.length, CONFIRM_COMMIT_PREFIX.length + 9) : '',
    effect: String(option.effect || ''),
  };
}

/**
 * Answer the card. `detailsOpened` stays false: the server may demand the details of a control
 * card, and the widget does not show them.
 *
 * @param {TodoWidgetIntegrationConfirm} confirm
 * @param {(url: string, init: RequestInit) => Promise<Response>} fetchImpl
 * @returns {Promise<{ ok: boolean, status: number, body: Record<string, any> }>}
 */
export async function sendIntegrationConfirm(confirm, fetchImpl) {
  const response = await fetchImpl(
    `/api/decisions/${encodeURIComponent(confirm.decision.id)}`,
    decisionRequestInit({ card: confirm.decision, optionId: confirm.optionId, reason: '' }, false),
  );
  const body = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, body };
}

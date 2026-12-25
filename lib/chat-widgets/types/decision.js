/**
 * `decision` chat widget: a chat-linked decision card (`decision_request`) shown inline. This module
 * is pure (no Node imports) and shared with the browser renderer: the instance state that follows
 * the card, the plain-text fallback and a state sync the server runs when an instance is read.
 * Resolution itself is only the human route `POST /api/decisions/:id` (docs/decision-cards.md).
 */

/** Card statuses that still await (or are applying) a human answer. */
export const OPEN_DECISION_STATUSES = Object.freeze(['pending', 'deciding']);

/** @param {unknown} value */
function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Widget instance state for a card: open cards keep the widget `live`, an expired card makes it
 * `expired`, any other settled status (decided, stale, superseded…) makes it `done`.
 * A missing card stays `live`: the read may have failed and the widget then shows "not found".
 *
 * @param {Record<string, any> | null | undefined} decision
 * @returns {'live' | 'done' | 'expired'}
 */
export function decisionWidgetState(decision) {
  const status = text(decision?.status);
  if (!status || OPEN_DECISION_STATUSES.includes(status)) return 'live';
  return status === 'expired' ? 'expired' : 'done';
}

/**
 * Plain-text fallback for `widget_show`:
 * `Decision "<title>" — pending; options: a — effect | b — effect; recommended: a` or
 * `Decision "<title>" — decided: <option>`.
 *
 * @param {Record<string, any> | null | undefined} decision
 * @param {string} ref decision id from the widget props
 * @returns {string}
 */
export function describeDecisionWidgetLine(decision, ref) {
  if (!decision) return `Decision ${text(ref) || '(empty id)'} — not found (deleted or not in this workspace)`;
  const title = text(decision.title) || '(untitled)';
  const status = text(decision.status) || 'pending';
  if (decisionWidgetState(decision) !== 'live') {
    const multi = Array.isArray(decision.response?.optionIds) ? decision.response.optionIds.map(text).filter(Boolean) : [];
    const answer = multi.length ? multi.join(', ') : text(decision.optionId) || text(decision.response?.optionId);
    return `Decision "${title}" — ${status}${answer ? `: ${answer}` : ''}`;
  }
  const options = (Array.isArray(decision.options) ? decision.options : [])
    .map((option) => `${text(option?.label) || text(option?.id)}${text(option?.effect) ? ` — ${text(option.effect)}` : ''}`);
  const recommended = text(decision.recommended);
  const several = decision.multiple === true ? ' The human may choose several options.' : '';
  return `Decision "${title}" — ${status}; options: ${options.join(' | ') || '(none)'}${recommended ? `; recommended: ${recommended}` : ''}.${several} Only the human resolves it.`;
}

/**
 * Server-side sync run when a `decision` instance is read: a settled card moves the live instance
 * to `done` (or `expired`) through the store, which also broadcasts `chatWidgetChanged`. Lookup
 * failures leave the instance untouched.
 *
 * @param {{
 *   store: { updateState: (id: string, state: string) => any },
 *   getDecision: (id: string) => Promise<Record<string, any> | null | undefined>,
 * }} deps
 * @returns {(item: Record<string, any>) => Promise<Record<string, any>>}
 */
export function createDecisionWidgetStateSync({ store, getDecision }) {
  return async (item) => {
    if (item?.type !== 'decision' || item.state !== 'live') return item;
    const decisionId = text(item.props?.decision_id);
    if (!decisionId) return item;
    let decision;
    try { decision = await getDecision(decisionId); } catch { return item; }
    const next = decisionWidgetState(decision);
    if (next === 'live') return item;
    try { return store.updateState(item.id, next) || item; } catch { return item; }
  };
}

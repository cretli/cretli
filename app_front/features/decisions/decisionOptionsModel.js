/**
 * DOM-free view model of the shared decision options (Decisions panel, `decision` chat widget and
 * consent cards), kept apart from lit so node tests can check it directly.
 */

/** Free-text answer id shared with the server (`OTHER_ANSWER_ID`). */
export const OTHER_OPTION_ID = '__other__';
/** Multiple-choice answer id shared with the server (`MULTI_ANSWER_ID`); the chosen ids travel in `optionIds`. */
export const MULTI_OPTION_ID = '__multi__';

/** Continuation intents an option may carry (docs/decision-cards.md, "Continuation"). */
const CONTINUATIONS = new Set(['resume', 'defer', 'none']);

/**
 * One row per option in the card order: the recommended option is the `primary` variant, every
 * other option `secondary`. Effect and continuation are passed through only when present.
 *
 * @param {Array<Record<string, any>> | undefined} options
 * @param {string} [recommended]
 * @returns {Array<{ id: string, label: string, effect: string, continuation: string, recommended: boolean, variant: 'primary' | 'secondary' }>}
 */
export function buildDecisionOptionsView(options, recommended = '') {
  return (Array.isArray(options) ? options : [])
    .filter((option) => option && typeof option.id === 'string' && option.id)
    .map((option) => {
      const isRecommended = Boolean(recommended) && option.id === recommended;
      return {
        id: option.id,
        label: String(option.label || option.id),
        effect: typeof option.effect === 'string' ? option.effect : '',
        continuation: CONTINUATIONS.has(option.continuation) ? option.continuation : '',
        recommended: isRecommended,
        variant: isRecommended ? 'primary' : 'secondary',
      };
    });
}

/**
 * Label of the chosen answer: the option label when the id is one of the card options, else the
 * free-text answer or the raw id.
 *
 * @param {Record<string, any> | null | undefined} card
 * @returns {string}
 */
export function decisionChosenLabel(card) {
  const optionId = String(card?.optionId || card?.response?.optionId || '');
  if (optionId === MULTI_OPTION_ID) return multiOptionLabels(card, card?.response?.optionIds);
  const option = (Array.isArray(card?.options) ? card.options : []).find((entry) => entry?.id === optionId);
  if (option?.label) return String(option.label);
  const textAnswer = String(card?.response?.text || '').trim();
  return textAnswer || optionId;
}

/**
 * Who resolved the card, as an i18n key under `decisions.option.decidedBy`.
 *
 * @param {Record<string, any> | null | undefined} card
 * @returns {'human' | 'push' | 'auto' | 'unknown'}
 */
export function decisionResolverKind(card) {
  const kind = String(card?.decidedBy?.kind || '');
  if (kind === 'human-session' || kind === 'human') return 'human';
  if (kind === 'push') return 'push';
  if (kind === 'auto') return 'auto';
  return 'unknown';
}

/**
 * Done state of a decided card: the chosen answer and who resolved it; null while it is open or
 * when it closed without an answer (stale, expired, superseded).
 *
 * @param {Record<string, any> | null | undefined} card
 * @returns {{ answer: string, resolver: 'human' | 'push' | 'auto' | 'unknown' } | null}
 */
export function decisionOutcomeView(card) {
  if (!card || card.status !== 'decided') return null;
  const answer = decisionChosenLabel(card);
  return answer ? { answer, resolver: decisionResolverKind(card) } : null;
}

/**
 * Labels of several chosen options in card order, joined for one line.
 *
 * @param {Record<string, any> | null | undefined} card
 * @param {unknown} optionIds
 * @returns {string}
 */
export function multiOptionLabels(card, optionIds) {
  const ids = new Set(Array.isArray(optionIds) ? optionIds.map(String) : []);
  return (Array.isArray(card?.options) ? card.options : [])
    .filter((option) => option && ids.has(option.id))
    .map((option) => String(option.label || option.id))
    .join(', ');
}

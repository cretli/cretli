/**
 * Pure view state of the `decision` chat widget, kept DOM-free for node tests.
 */
import { decisionWidgetState } from '../../../../../lib/chat-widgets/types/decision.js';
import { decisionChosenLabel } from '../../../decisions/decisionOptionsModel.js';

/** Label of the chosen option, shared with the decision options component. */
export const decisionAnswerLabel = decisionChosenLabel;

/**
 * @param {Record<string, any> | null} decision
 * @param {string} loadError '' | 'not_found' | 'load_failed' | 'cross_workspace_locked'
 * @param {{ workspaceName?: string }} [locked]
 * @returns {{ kind: 'loading' | 'missing' | 'error' }
 *   | { kind: 'locked', workspaceName: string }
 *   | { kind: 'card', state: 'live' | 'done' | 'expired', labelKey: string, answer: string }}
 */
export function resolveDecisionWidgetView(decision, loadError, locked) {
  if (loadError === 'cross_workspace_locked') {
    return { kind: 'locked', workspaceName: typeof locked?.workspaceName === 'string' ? locked.workspaceName : '' };
  }
  if (loadError === 'not_found') return { kind: 'missing' };
  if (!decision) return loadError ? { kind: 'error' } : { kind: 'loading' };
  const state = decisionWidgetState(decision);
  if (state === 'live') return { kind: 'card', state, labelKey: '', answer: '' };
  if (state === 'expired') return { kind: 'card', state, labelKey: 'chatWidgets.decision.expired', answer: '' };
  if (decision.status === 'decided') {
    const answer = decisionAnswerLabel(decision);
    return { kind: 'card', state, labelKey: answer ? 'chatWidgets.decision.resolved' : 'chatWidgets.decision.resolvedNoAnswer', answer };
  }
  return { kind: 'card', state, labelKey: 'chatWidgets.decision.closed', answer: '' };
}

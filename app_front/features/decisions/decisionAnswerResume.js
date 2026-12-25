import { t } from '../../i18n/index.js';
import { resumeStoredDecisionAnswers } from './decisionAnswerDelivery.js';
import { formatDecisionSendError } from './decisionLogic.js';
import { showDecisionToast } from './decisionToast.js';

/**
 * Delivers the answers left by an earlier page and reports each result as a toast.
 *
 * @param {(id: string) => void} onRefused the card waits for an answer again
 */
export function resumeDecisionAnswers(onRefused) {
  resumeStoredDecisionAnswers((id, reply) => {
    if (reply.ok) showDecisionToast(t('decisions.sent'), 'success');
    else {
      onRefused(id);
      showDecisionToast(formatDecisionSendError(reply.status, reply.body, t), 'error');
    }
    window.dispatchEvent(new CustomEvent('cr-decisions-changed'));
  });
}

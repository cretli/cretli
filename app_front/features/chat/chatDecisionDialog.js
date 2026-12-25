/** Answer a pinned decision in place: the live decision card inside a dialog. */
import { t } from '../../i18n/index.js';
import '../../components/ui/cr-dialog.js';
import './widgets/decision/cr-decision-widget.js';
import { onDecisionAnswerDelivery } from '../decisions/decisionAnswerDelivery.js';
import { decisionAnswerLabel } from '../decisions/decisionCardHost.js';
import { onQueuedAnswersChange } from '../decisions/decisionQueuedAnswers.js';
import { showDecisionToast } from '../decisions/decisionToast.js';

/**
 * The dialog closes as soon as an answer is picked. Its card stays in the page, hidden, until the
 * undo window ends: a toast offers the undo, which brings the dialog back.
 *
 * @param {{ chatId: string, decisionId: string, paint?: object }} options
 */
export function openChatDecisionDialog({ chatId, decisionId, paint }) {
  const dialog = /** @type {any} */ (document.createElement('cr-dialog'));
  dialog.className = 'chat-decision-dialog';
  dialog.heading = t('sendBar.decisionDialogTitle');
  dialog.closable = true;
  dialog.closeLabel = t('decisions.close');
  const card = /** @type {any} */ (document.createElement('cr-decision-widget'));
  if (paint) Object.assign(card, { firstPaint: paint });
  card.setAttribute('chat-id', chatId);
  card.setAttribute('decision-id', decisionId);
  dialog.append(card);

  // Delivery goes on without the card; a removed card reports the result as a toast.
  const stopDelivery = onDecisionAnswerDelivery(({ id, phase }) => {
    if (id === decisionId && phase !== 'deferred' && !dialog.open) remove();
  });
  // The inline card shows the same countdown; an undo there leaves nothing for the hidden dialog to do.
  let undoingHere = false;
  let undoneElsewhere = false;
  const stopQueued = onQueuedAnswersChange(({ id, phase }) => {
    if (id !== decisionId || phase !== 'undone' || undoingHere || dialog.open) return;
    undoneElsewhere = true;
    remove();
  });
  const remove = () => {
    stopDelivery();
    stopQueued();
    dialog.remove();
  };
  card.addEventListener('cr-decision-queued', (event) => {
    const { entry } = event.detail;
    card.answersInBackground = true;
    dialog.hide();
    showDecisionToast(t('decisions.answerQueued', { answer: decisionAnswerLabel(entry.card, entry) }), 'info', {
      durationMs: entry.delay,
      actionLabel: t('decisions.undo'),
      onAction: () => {
        if (undoneElsewhere) return;
        undoingHere = true;
        const undone = card.undo(decisionId);
        undoingHere = false;
        if (!undone) {
          showDecisionToast(t('decisions.undoClosed'), 'info');
          return;
        }
        card.answersInBackground = false;
        dialog.show();
      },
    });
  });
  dialog.addEventListener('cr-dialog-close', (event) => {
    if (event.target === dialog && !card.isAnswerInProgress(decisionId)) remove();
  });
  document.body.append(dialog);
  dialog.show();
}

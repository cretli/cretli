/**
 * What the saved-message cards do in the chat UI: open the source, attach it to the draft, or prepare a
 * question about it. Nothing here sends a message or touches the project.
 */
import { t } from '../../i18n/index.js';
import { savedMessageLabel } from './savedMessagesPanel.js';

/**
 * @param {{
 *   getComposer: () => { chatId: string, sendBar: any } | null,
 *   writeDraft: (chatId: string, text: string) => void,
 *   openMessage: (chatId: string, seq: number) => Promise<{ opened: boolean, revealed: boolean }>,
 *   dismissPanel: (options?: { keepHistory?: boolean }) => void,
 *   isPanelDocked: () => boolean,
 * }} deps
 */
export function createSavedMessageActions(deps) {
  /** An overlay covers the composer and the conversation; a docked column can stay. */
  const dismissOverlay = (options) => { if (!deps.isPanelDocked()) deps.dismissPanel(options); };

  /** @returns {{ composer: any, result: string }} */
  function attach(card) {
    const composer = deps.getComposer();
    const result = composer?.sendBar?.addMessageRef?.({ chatId: card.chatId, seq: card.seq, label: savedMessageLabel(card) });
    return { composer, result: result || 'invalid' };
  }

  return {
    async open(card) {
      // Keep the history entry: a traversal would race the navigation that follows.
      dismissOverlay({ keepHistory: true });
      const outcome = await deps.openMessage(card.chatId, card.seq);
      if (!outcome.opened) return t('bookmarks.openFailed');
      return outcome.revealed ? '' : t('bookmarks.revealFailed');
    },
    recall(card) {
      const { composer, result } = attach(card);
      if (result === 'duplicate') return t('bookmarks.alreadyAttached');
      if (result !== 'added') return t('bookmarks.attachFailed');
      dismissOverlay();
      composer.sendBar.focusInput();
      return t('bookmarks.attached');
    },
    check(card) {
      const { composer, result } = attach(card);
      if (result === 'invalid') return t('bookmarks.attachFailed');
      const question = t('bookmarks.checkQuestion');
      const current = String(composer.sendBar.input?.value || '');
      const draft = current.includes(question) ? current : [current.trimEnd(), question].filter(Boolean).join(' ');
      dismissOverlay();
      composer.sendBar.setValue(draft, { focus: true });
      deps.writeDraft(composer.chatId, draft);
      return t('bookmarks.checkPrepared');
    },
  };
}

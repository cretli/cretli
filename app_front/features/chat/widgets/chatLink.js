import { html } from 'lit';
import { t } from '../../../i18n/index.js';
import { chats } from '../state/chatRuntimeState.js';

/** @param {{ props: { chat_id: string } }} item */
export function renderChatLink(item) {
  const id = item.props.chat_id;
  // Only the local catalog supplies the title. Older chats may load on demand.
  const title = chats.find((chat) => chat.id === id)?.title || id;
  return html`<div class="head">
    <strong class="title">${title}</strong>
    <cr-bar-button variant="primary" data-open-chat=${id} @click=${async (event) => {
      const button = event.currentTarget;
      if (button.disabled) return;
      button.disabled = true;
      try {
        const { openChatById } = await import('../services/chatSelection.js');
        await openChatById(id);
      } catch {
        const { crAlert } = await import('../../../lib/crDialogs.js');
        await crAlert(t('chat.openChatMissing'));
      } finally {
        button.disabled = false;
      }
    }}>${t('decisions.openChat')}</cr-bar-button>
  </div>`;
}

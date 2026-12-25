/**
 * Pane of a chat that is still being created: queued messages and a composer.
 * It opens no socket and loads no history; the regular pane replaces it.
 */

import { t } from '../../../i18n/index.js';
import * as api from '../../../core/api/index.js';
import { createSendBar } from '../../sendBar/index.js';
import '../../../components/chat/cr-chat-outbox-bar.js';
import { bindChatDraftInput } from '../chatStore.js';
import { chatRuntime } from '../state/chatRuntimeState.js';
import { chatHost } from '../services/chatHost.js';
import { sendThroughChatOutbox } from '../services/chatOutboxCompose.js';
import { canStoreChatMessage } from '../chatOutboxSend.js';
import { scheduleChatSendBarReserveSync } from '../chatSendBarLayout.js';

/** @param {any} chat temporary row */
export function openLocalChatPane(chat) {
  if (chat.pane?.isConnected) return;
  const tabs = document.getElementById('chat-tabs');
  if (!tabs) return;
  const pane = /** @type {HTMLDivElement & { _sendBar?: any }} */ (document.createElement('div'));
  pane.className = 'chat-tab-pane chat-local-pane';
  pane.dataset.chatId = chat.id;
  const transcript = document.createElement('div');
  transcript.className = 'chat-local-transcript';
  const note = document.createElement('p');
  note.className = 'chat-local-note';
  note.textContent = t('chatOutbox.localChatNote');
  const bar = /** @type {any} */ (document.createElement('cr-chat-outbox-bar'));
  bar.setAttribute('chat-id', chat.id);
  bar.setAttribute('cards', '');
  chat._outboxBar = bar;
  transcript.append(bar, note);

  const sendBar = createSendBar({
    placeholder: t('chat.commandPlaceholder'),
    showToggleExtra: false,
    showArrows: false,
    showStop: false,
    showExtraBarStop: false,
    showScreenshotButton: true,
    trackDictation: true,
    getChatId: () => chat.id,
    uploadScreenshot: api.uploadScreenshot,
    uploadVideo: api.uploadVideo,
    keepFailedUploads: () => canStoreChatMessage(chat),
    // The send bar also accepts a promise here, which its JSDoc type does not describe.
    onSend: /** @type {any} */ ((message, meta = {}) => {
      const rawText = typeof meta.rawText === 'string' ? meta.rawText : String(message || '');
      if (!rawText.trim() && !meta.pageSelectionContext && !meta.unsentFiles?.length) return false;
      const stored = sendThroughChatOutbox(chat, rawText, meta, '');
      chat._outboxStoring = Promise.resolve(stored);
      return stored;
    }),
    onContextLayoutChange: () => scheduleChatSendBarReserveSync(),
    onArrowUp: () => {},
    onArrowDown: () => {},
  });
  pane._sendBar = sendBar;
  bar.addEventListener('cr-chat-outbox-edit', (event) => {
    const current = sendBar.input?.value || '';
    sendBar.setValue?.([current, event.detail.text].filter(Boolean).join('\n'), { focus: true });
  });
  pane.append(transcript, sendBar.root);
  const draft = chatHost.readChatDraft(chat.id);
  if (draft && sendBar.input) sendBar.input.value = draft;
  sendBar.restoreDictationMark();
  bindChatDraftInput(pane, chat.id, (id, value) => chatHost.writeChatDraft(id, value));
  tabs.appendChild(pane);
  if (chat.id === chatRuntime.activeChatId) pane.classList.add('active');
  chat.pane = pane;
  scheduleChatSendBarReserveSync();
}

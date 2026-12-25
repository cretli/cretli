/**
 * Composer send through the outbox: the same prompt as the direct path, stored
 * first. Nothing of the composer is consumed until the transaction completed.
 */

import { t } from '../../../i18n/index.js';
import { formatHostPagePickContextBlock } from '../../../embed/widgetHostPagePick.js';
import { withVoiceDictationMarker } from '../../../../lib/voice-dictation-marker.js';
import { withDocReadHint } from '../../../../lib/docs/doc-ref.js';
import { consumeSelectedSkillIds } from '../../sendBar/sendBarContextPicker.js';
import { canStoreChatMessage, ensureChatOutboxStarted } from '../chatOutboxSend.js';
import { outboxBlobMarker } from '../chatOutboxSchema.js';
import { normalizeSdkMode } from '../../../../lib/sdk/sdk-mode.ts';
import { appendTodoRef } from '../todoMention.js';
import { chatHost } from './chatHost.js';
import { readTodoContinueBlock } from './chatComposer.js';
import { hideChatResumeAdvice } from './chatResumeAdvice.js';
import { maybeAutoNameNewChat } from './chatTitlesOutput.js';

/**
 * @param {any} chat
 * @param {string} rawText editor text with attachment markers
 * @param {Record<string, any>} meta composer metadata
 * @param {string} draftTodoId
 * @returns {false | Promise<boolean>} true once the message is stored
 */
export function sendThroughChatOutbox(chat, rawText, meta, draftTodoId) {
  const notice = (key, params) => chat._sdkRichView?.appendMetaNotice?.(t(key, params));
  // A temporary chat keeps its composer after the feature is turned off.
  if (!canStoreChatMessage(chat)) {
    notice('chatOutbox.disabled');
    return false;
  }
  if (meta.hasUploadingAttachments) {
    notice('chatOutbox.uploading');
    return false;
  }
  let payloadText = rawText;
  let displayText = rawText;
  if (meta.pageSelectionContext) {
    const block = formatHostPagePickContextBlock(meta.pageSelectionContext);
    payloadText = block + (rawText.trim() ? `\n\n${rawText}` : '');
  }
  if (draftTodoId) {
    const block = readTodoContinueBlock(chat, { id: draftTodoId });
    if (block) {
      notice('sendBar.todoContinueBusy', { title: block.title });
      chat._todoChip?.clearDraft();
      if (!rawText.trim() && !meta.pageSelectionContext) return false;
    } else {
      payloadText = appendTodoRef(payloadText, draftTodoId);
      displayText = appendTodoRef(displayText, draftTodoId);
    }
  }
  // Files that did not reach the server travel with the message and are uploaded by the outbox.
  const markers = (meta.unsentFiles || []).map((file) => outboxBlobMarker(file.attachmentId)).join('\n');
  const withFiles = (text) => (markers ? [text.trimEnd(), markers].filter(Boolean).join('\n') : text);
  const mark = meta.dictated === true ? withVoiceDictationMarker : (text) => text;
  return storeMessage(chat, rawText, meta, mark(withDocReadHint(withFiles(payloadText))), mark(withFiles(displayText)));
}

async function storeMessage(chat, rawText, meta, prompt, displayText) {
  const chatId = chat.id;
  const isLocal = chat._localCreate === true;
  const draft = chatHost.readChatDraft(chatId);
  const selectedSkillIds = consumeSelectedSkillIds(rawText, { keep: true });
  const bar = chat._outboxBar;
  if (bar) bar.saving = displayText || rawText;
  try {
    const outbox = ensureChatOutboxStarted();
    if (!outbox) return false;
    await outbox.enqueue({
      kind: 'sendMessage',
      // A chat that is still being created is addressed by its queue; the message waits for the ID.
      ...(isLocal ? { conversationKey: chatId } : { chatId }),
      payload: {
        prompt,
        ...(displayText && displayText !== prompt ? { displayText } : {}),
        mode: normalizeSdkMode(chat.sdkMode),
        ...(selectedSkillIds.length ? { selectedSkillIds } : {}),
      },
      files: [
        ...(meta.attachmentPaths || []).filter(Boolean).map((path) => ({ path })),
        ...(meta.unsentFiles || []),
      ],
    });
  } catch (error) {
    console.warn('[chat-outbox] not stored:', error?.code || error);
    const tooBig = error?.code === 'attachment_too_large' || error?.code === 'too_many_attachments';
    chat._sdkRichView?.appendMetaNotice?.(t(tooBig ? 'chatOutbox.attachmentTooLarge' : 'chatOutbox.saveFailed'));
    return false;
  } finally {
    if (bar) bar.saving = '';
  }
  consumeSelectedSkillIds(rawText);
  chat._todoChip?.clearDraft();
  // An edit made while saving is a new draft and stays.
  if (chatHost.readChatDraft(chatId) === draft) chatHost.writeChatDraft(chatId, '');
  chatHost.recordChatActivity(chatId);
  hideChatResumeAdvice(chat);
  // There is no server chat to name or connect to yet.
  if (isLocal) return true;
  maybeAutoNameNewChat(chat, rawText);
  if (!chat.ws || chat.ws.readyState !== WebSocket.OPEN) {
    chatHost.ensureChatConnection(chat, { userInitiated: true });
  }
  return true;
}

/**
 * Composer send flow for a chat pane (page picks, delegation commands, title prompts, todo refs).
 */
import { chatHost } from './chatHost.js';
import { usesHarnessWebSocket } from '../../../../lib/agent-transport.js';
import { promptRestoreArchivedChat } from './chatDeleteArchive.js';
import { isChatArchived } from '../../../../lib/chat-tree.js';
import { AUTO_TITLE_PROMPT } from '../../../config.js';
import { formatHostPagePickContextBlock } from '../../../embed/widgetHostPagePick.js';
import { t } from '../../../i18n/index.js';
import { cretliApiFetch } from '../../../lib/cretliApiRequest.js';
import { consumeSelectedSkillIds } from '../../sendBar/sendBarContextPicker.js';
import { sendSequenceToTerminalState } from '../../terminal/services/inputDispatch.js';
import { parseDelegationCommand } from '../chatDelegations.js';
import { AUTO_TITLE_TIMEOUT_MS } from '../chatTitleFork.js';
import { withVoiceDictationMarker } from '../../../../lib/voice-dictation-marker.js';
import { withDocReadHint } from '../../../../lib/docs/doc-ref.js';
import { appendTodoRef } from '../todoMention.js';
import { isWatcherPinnedChat } from '../watcherPinnedChat.js';
import { handleOperatorOwnerSend, isOperatorChat } from '../operatorChat.js';
import { canUseChatOutbox } from '../chatOutboxSend.js';
import { sendThroughChatOutbox } from './chatOutboxCompose.js';
import { handleWatcherPinnedCommandSend, readTodoContinueBlock, sendTextToAgent } from './chatComposer.js';
import { debugAutoTitle } from './chatDebugLogs.js';
import { hideChatResumeAdvice } from './chatResumeAdvice.js';
import { handleExecuteDelegationCommand } from './chatSdkMode.js';
import { isTerminalTextareaMode } from './chatSidebarState.js';
import { maybeAutoNameNewChat } from './chatTitlesOutput.js';
import { consumePendingInheritedPrompt } from './sdkHistoryQueue.js';
import { getChatSpeaker } from '../../voice/chatSpeaker.js';
import { prepareVoiceReplyPayload } from '../../voice/voiceReplyMarker.js';
import { getReadMode } from '../../voice/voicePrefs.js';

/**
 * Field diagnostics for a send refused because the agent socket is not open: phones
 * have no DevTools, so the reconnect outcome goes to the server client-debug log
 * (reason "send-no-socket").
 * @param {any} chat
 * @param {number | null} readyStateBefore
 * @param {unknown} outcome
 */
function traceSendWithoutSocket(chat, readyStateBefore, outcome) {
  try {
    const line = JSON.stringify({
      at: new Date().toISOString(),
      chatId: chat?.id || null,
      readyStateBefore,
      readyStateAfter: chat?.ws ? chat.ws.readyState : null,
      outcome: typeof outcome === 'string' ? outcome : null,
      connectionStatus: chat?._connectionStatus || null,
      visibility: typeof document !== 'undefined' ? document.visibilityState : null,
      online: typeof navigator !== 'undefined' ? navigator.onLine : null,
    });
    void cretliApiFetch(`${window.location.origin || ''}/api/client-debug-log`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-cr-debug-log': '1' },
      body: JSON.stringify({ reason: 'send-no-socket', ua: navigator.userAgent || '', lines: [line] }),
      keepalive: true,
    }).catch(() => {});
  } catch {}
}

/**
 * Build the composer send callback for one chat pane.
 * @param {any} chat
 * @returns {{ chatOnSend: (text: string, meta?: Record<string, any>) => boolean | Promise<boolean> }}
 *   A promise means the outbox is storing the message; the composer waits for it.
 */
export function createChatSendHandlers(chat) {
  function sendKeyToAgent(sequence) {
    if (isChatArchived(chat)) return;
    const focusDelayMs = sequence === '\r' ? chatHost.ENTER_FOCUS_DELAY_MS : 0;
    sendSequenceToTerminalState(chat, sequence, {
      focusDelayMs,
      onBeforeSend: () => {
        if (chat.id) chatHost.recordChatActivity(chat.id);
      },
    });
  }

  function chatOnSend(text, meta = {}) {
    const rawText = typeof meta.rawText === 'string' ? meta.rawText : text || '';
    const trimmed = (text || '').trim();
    const hasPageSelection = !!meta.pageSelectionContext;
    const unsentFiles = meta.unsentFiles?.length > 0;
    const hasAttachments = unsentFiles
      || (Array.isArray(meta.attachmentPaths) && meta.attachmentPaths.some(Boolean));
    const draftTodoId = String(chat._todoChip?.getDraft()?.id || '').trim();
    if (isChatArchived(chat)) {
      if (trimmed || hasPageSelection || hasAttachments || draftTodoId) void promptRestoreArchivedChat(chat);
      return false;
    }
    const textareaMode = isTerminalTextareaMode(chat);
    // Steering, slash commands, spoken replies and prompts carrying fork or seed
    // context depend on the live connection and keep their existing path.
    const outboxEligible = () => meta.steer !== true && meta.preserveDraft !== true && !textareaMode
      && !trimmed.startsWith('/')
      && !trimmed.includes('Reply with a single line of JSON') && trimmed !== AUTO_TITLE_PROMPT.trim()
      && !chat._pendingInheritedPrompt && !chat._contextSeedSummary
      && getReadMode() !== 'agent'
      && canUseChatOutbox(chat);
    // A file the server never received must not be left out of a message.
    if (unsentFiles && !(outboxEligible() && !isOperatorChat(chat) && !isWatcherPinnedChat(chat)
      && !parseDelegationCommand(rawText))) {
      chat._sdkRichView?.appendMetaNotice?.(t('chatOutbox.attachmentsNeedOutbox'));
      return false;
    }
    chat._awaitingInput = false;
    if (!trimmed && !hasPageSelection && !hasAttachments && !draftTodoId) {
      if (textareaMode) return false;
      sendKeyToAgent('\r');
      return true;
    }
    if (isOperatorChat(chat)) {
      // The operator thread is a view: the owner message goes to the human-only route, never to an agent run.
      void handleOperatorOwnerSend(chat, trimmed || rawText);
      if (meta.preserveDraft !== true) chatHost.writeChatDraft(chat.id, '');
      return true;
    }
    if (isWatcherPinnedChat(chat)) {
      // Pinned workspace chat is a command shell over the watcher APIs, not a
      // model conversation. Never start an agent run from it.
      void handleWatcherPinnedCommandSend(chat, trimmed || rawText);
      if (meta.preserveDraft !== true) chatHost.writeChatDraft(chat.id, '');
      return true;
    }
    const executeCommand = parseDelegationCommand(rawText);
    if (executeCommand) {
      void handleExecuteDelegationCommand(chat, executeCommand.extraInstructions);
      if (meta.preserveDraft !== true) chatHost.writeChatDraft(chat.id, '');
      return true;
    }
    if (outboxEligible()) {
      return sendThroughChatOutbox(chat, rawText, meta, draftTodoId);
    }
    if (!chat.ws || chat.ws.readyState !== WebSocket.OPEN) {
      const readyStateBefore = chat.ws ? chat.ws.readyState : null;
      const outcome = chatHost.ensureChatConnection(chat, { userInitiated: true });
      traceSendWithoutSocket(chat, readyStateBefore, outcome);
      chat._sdkRichView?.appendMetaNotice?.(t('chat.agentConnectionLostResend'));
      return false;
    }
    const isTitlePrompt =
      trimmed === AUTO_TITLE_PROMPT.trim() ||
      (trimmed.includes('Reply with a single line of JSON') && trimmed.includes('"title"'));
    if (isTitlePrompt) {
      debugAutoTitle('sendKeys', { chatId: chat.id, setPending: true, msg: 'prompt sent from the input field – now waiting for the JSON reply' });
      if (chat._autoTitleTimeout) {
        clearTimeout(chat._autoTitleTimeout);
        chat._autoTitleTimeout = null;
      }
      chat._pendingAutoTitle = true;
      chat._autoTitleBuffer = '';
      chat._autoTitleRequestAt = Date.now();
      chat._autoTitleTimeout = setTimeout(() => {
        debugAutoTitle('timeout (Enter)', { chatId: chat.id, msg: 'expired – no longer waiting for the JSON reply' });
        chat._pendingAutoTitle = false;
        chat._autoTitleBuffer = '';
        chat._autoTitleTimeout = null;
      }, AUTO_TITLE_TIMEOUT_MS);
    }
    let payloadText = rawText;
    let displayText = rawText;
    if (hasPageSelection) {
      const pageBlock = formatHostPagePickContextBlock(meta.pageSelectionContext);
      payloadText = pageBlock + (rawText.trim() ? `\n\n${rawText}` : '');
    }
    if (!isTitlePrompt) {
      const inherited = consumePendingInheritedPrompt(chat, payloadText);
      if (inherited) {
        payloadText = inherited.payloadText;
        displayText = inherited.displayText || rawText;
      }
      maybeAutoNameNewChat(chat, rawText);
    }
    if (draftTodoId && !isTitlePrompt) {
      const block = readTodoContinueBlock(chat, { id: draftTodoId });
      if (block) {
        chat._sdkRichView?.appendMetaNotice?.(t('sendBar.todoContinueBusy', { title: block.title }));
        chat._todoChip?.clearDraft();
        if (!trimmed && !hasPageSelection && !hasAttachments) return false;
      } else {
        payloadText = appendTodoRef(payloadText, draftTodoId);
        displayText = appendTodoRef(displayText, draftTodoId);
        chat._todoChip?.clearDraft();
      }
    }
    if (!isTitlePrompt) payloadText = withDocReadHint(payloadText);
    hideChatResumeAdvice(chat);
    // Skills travel as IDs; @name counts only when the payload is exactly what the user typed.
    const selectedSkillIds = consumeSelectedSkillIds(rawText);
    const skillMentions = payloadText === rawText;
    let voiceTurn;
    ({ payloadText, displayText, voiceTurn } = prepareVoiceReplyPayload({
      enabled: !isTitlePrompt && usesHarnessWebSocket(chat) && getReadMode() === 'agent',
      payloadText,
      displayText,
      issueTurn: (turn) => getChatSpeaker().issueVoiceTurn(chat.id, turn),
    }));
    if (meta.dictated === true && !isTitlePrompt) {
      // Last, so page, fork and voice-reply context cannot push the marker off the start.
      payloadText = withVoiceDictationMarker(payloadText);
      displayText = withVoiceDictationMarker(displayText);
    }
    sendTextToAgent(chat, payloadText, { displayText, selectedSkillIds, skillMentions, steer: meta.steer === true, ...(voiceTurn ? { voiceTurn } : {}) });
    if (meta.preserveDraft !== true) chatHost.writeChatDraft(chat.id, '');
    return true;
  }
  return { chatOnSend };
}

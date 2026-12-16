/**
 * Mount the chat pane for a chat (send bar, rich view, connection) and start its history hydration.
 */
import { chatHost } from '../services/chatHost.js';
import { mountChatMobileOverscrollActions } from './chatMobileActions.js';
import { createChatComposerStatus } from '../chatComposerStatus.js';
import { closeExtraBar } from '../../sendBar/sendBarContextPicker.js';
import { createChatSendHandlers } from '../services/chatSendHandlers.js';
import { buildChatRichViewOptions } from '../services/chatRichViewOptions.js';
import { hydrateOpenedChat } from '../services/chatOpenHydration.js';
import { setChatStatus } from '../../connection/connectionStatus.js';
import * as api from '../../../core/api/index.js';
import { getHostPagePickLabel } from '../../../embed/widgetHostPagePick.js';
import { t } from '../../../i18n/index.js';
import '../widgets/consent/cr-pending-actions-bar.js';
import '../../../components/chat/cr-manual-queue-bar.js';
import { addManualQueueItem, removeManualQueueItem } from '../chatManualQueue.js';
import { composeRecalledQueueDraft } from '../services/sdkQueueEdit.js';
import { mountNativeSubagentPreview } from '../../native-subagents/mountNativeSubagentPreview.js';
import { createSdkRichView } from '../../../lib/sdk-rich-view.js';
import { createSendBar } from '../../sendBar/index.js';
import { clearPushPreview } from '../../pwa/pushInbox.js';
import { createSendBarTodoChip } from '../../sendBar/sendBarTodoChip.js';
import { createSendBarPromptSuggestion } from '../../sendBar/sendBarPromptSuggestion.js';
import { resetViewAppliedState } from '../chatHistoryConvergence.js';
import { getChatSendBarResizeObserver, scheduleChatSendBarReserveSync } from '../chatSendBarLayout.js';
import { isChatDiagEnabled } from '../chatSettingsPrefs.js';
import { resolvePaneOpenConnectionStatus } from '../chatWsReconnectPolicy.js';
import { isBlockingPersistedLocalChatHarnessState } from '../persistedLocalChatState.js';
import { beginSdkOpenTerminalHydration } from '../sdkEventReplayGuard.js';
import { syncChatTodoChip } from '../services/chatComposer.js';
import { syncArchivedChatSendUi } from '../services/chatDeleteArchive.js';
import {
  isChatPaneMounted,
  isPersistedLocalChatBlockedNoticeMounted,
  isPersistedLocalChatBlockedPaneMounted,
  removeMountedPersistedLocalChatBlockedPane,
  renderPersistedLocalChatBlockedPane,
  replaceMountedPersistedLocalChatBlockedPane,
  scheduleOpenTerminalWhenReady,
} from '../services/chatLifecycle.js';
import { checkChatResumeAdvice, createChatFromSendAction } from '../services/chatResumeAdvice.js';
import { bindChatToSharedSdkModeBar } from '../services/chatSdkMode.js';
import { openChatById } from '../services/chatSelection.js';
import { renderChatTerminalState, updateAwaitingInput } from '../services/chatSidebarState.js';
import {
  resolveSendBarHostPagePick,
  resolveSendBarHostScreenshotCapture,
} from '../services/widgetHostCapture.js';
import { chatRuntime } from '../state/chatRuntimeState.js';
import { createChatTodoBanner } from '../chatTodoBanner.js';

export function openTerminal(chat) {
  // Opening the chat supersedes any transient push-inbox preview.
  clearPushPreview(chat);
  if (isChatPaneMounted(chat)) {
    if (isBlockingPersistedLocalChatHarnessState(chat)) {
      // The plugin state can turn blocking after the SDK pane was already mounted (list
      // refresh): swap the live runtime for the blocked notice instead of returning as-is.
      if (!isPersistedLocalChatBlockedPaneMounted(chat)) {
        replaceMountedPersistedLocalChatBlockedPane(chat);
      }
      return;
    }
    // The blocking state can also clear (blocked -> not_loaded / missing / restored).
    // Only a mounted notice is stale here; a mounted regular pane keeps its fast-path return.
    if (!isPersistedLocalChatBlockedNoticeMounted(chat)) return;
    removeMountedPersistedLocalChatBlockedPane(chat);
  }
  if (chat.pane && !chat.pane.isConnected) {
    try {
      chat._sdkRichView?.destroy?.();
    } catch {
      // Detached pane — rebuild a fresh one with a send bar.
    }
    resetViewAppliedState(chat.id, chat);
    chat.pane = null;
    chat._sdkRichView = null;
    chat.term = null;
    chat.fitAddon = null;
  }
  if (!document.getElementById('chat-tabs')) {
    scheduleOpenTerminalWhenReady(chat);
    return;
  }
  if (isBlockingPersistedLocalChatHarnessState(chat)) {
    renderPersistedLocalChatBlockedPane(chat);
    return;
  }
  if (chat._nativePreviewOnly) {
    mountNativeSubagentPreview(chat, document.getElementById('chat-tabs'));
    return;
  }
  const pane = /** @type {HTMLDivElement & {
   * _sendBar?: any,
   * _mobileActions?: ReturnType<typeof mountChatMobileOverscrollActions>,
   * _composerStatus?: ReturnType<typeof createChatComposerStatus>,
   * }} */ (document.createElement('div'));
  pane.className = 'chat-tab-pane';
  pane.dataset.chatId = chat.id;
  const launchDiv = document.createElement('div');
  launchDiv.className = 'chat-launch-command';
  launchDiv.setAttribute('aria-hidden', 'true');
  launchDiv.style.display = 'none';
  pane.appendChild(launchDiv);
  chat.launchCommandEl = launchDiv;
  if (!chat.sdkMode) chat.sdkMode = 'agent';
  bindChatToSharedSdkModeBar(chat);
  pane.appendChild(chatRuntime.chatDiagnosticsApi.createChatDiagPanel(chat));
  if (chat.delegationParentChatId) {
    const parentLink = document.createElement('button');
    parentLink.type = 'button';
    parentLink.className = 'chat-delegation-parent-link';
    parentLink.textContent = t('chat.delegationOpenParent');
    parentLink.addEventListener('click', () => {
      void openChatById(chat.delegationParentChatId);
    });
    pane.appendChild(parentLink);
  }
  if (isChatDiagEnabled()) chatRuntime.chatDiagnosticsApi.startChatDiagPolling(chat);
  chat._todoBanner = createChatTodoBanner(chat, {
    t,
    loadSummary: (id) => import('../../todo/index.js').then((mod) => mod.loadTodoSummary(id)),
    onOpen: (id) => { void import('../../todo/index.js').then((mod) => mod.openTodo(id)); },
  });
  chat._todoBanner.sync();
  const viewportWrap = document.createElement('div');
  viewportWrap.className = 'terminal-viewport-wrap';
  const container = document.createElement('div');
  viewportWrap.appendChild(container);
  pane._mobileActions = mountChatMobileOverscrollActions({ chat, pane, container, viewportWrap });
  pane.appendChild(viewportWrap);
  // Read-only native subagent group/viewer: a sibling of the transcript container, never inside the parent's answer stream.
  const nativeSubagents = document.createElement('cr-native-subagents-panel');
  nativeSubagents.setAttribute('chat-id', chat.id);
  pane.appendChild(nativeSubagents);
  const { chatOnSend } = createChatSendHandlers(chat);

  const sendBar = createSendBar({
    placeholder: t('chat.commandPlaceholder'),
    showToggleExtra: false,
    getExtraBarWrap: () => document.getElementById('chat-extra-bar-wrap'),
    showArrows: false,
    // Stop lives in chat settings (next to Delete chat), not on the send bar.
    showStop: false,
    showExtraBarStop: false,
    onSend: chatOnSend,
    onContextLayoutChange: () => scheduleChatSendBarReserveSync(),
    onArrowUp: () => {},
    onArrowDown: () => {},
    showScreenshotButton: true,
    showVoiceReadButton: true,
    getChatId: () => chat.id,
    uploadScreenshot: api.uploadScreenshot,
    uploadVideo: api.uploadVideo,
    captureHostScreenshot: resolveSendBarHostScreenshotCapture(),
    getCaptureHostScreenshot: resolveSendBarHostScreenshotCapture,
    requestHostPagePick: resolveSendBarHostPagePick(),
    getRequestHostPagePick: resolveSendBarHostPagePick,
    getHostPagePickLabel,
    sendActions: [
      {
        id: 'steer',
        label: t('sendBar.steerWithMessage'),
        icon: 'mdi-debug-step-into',
        // Without a running turn it falls back to an ordinary send.
        onSelect: (message, meta) => chatOnSend(message, { ...meta, steer: true }),
      },
      {
        id: 'manual-queue',
        label: t('sendBar.holdInManualQueue'),
        icon: 'mdi-playlist-plus',
        onSelect: (message, meta) => {
          const text = String(message || '').trim();
          const rawText = typeof meta?.rawText === 'string' ? meta.rawText : text;
          const attachmentPaths = Array.isArray(meta?.attachmentPaths) ? meta.attachmentPaths : [];
          const pageSelectionContext = meta?.pageSelectionContext || null;
          if (!text && attachmentPaths.length === 0 && !pageSelectionContext) return false;
          addManualQueueItem(chat.id, {
            text,
            rawText,
            attachmentPaths,
            pageSelectionContext,
          });
          chatHost.writeChatDraft(chat.id, '');
          return true;
        },
      },
      {
        id: 'fork-chat',
        label: t('sendBar.forkChatWithMessage'),
        icon: 'mdi-source-fork',
        onSelect: (message) => createChatFromSendAction(chat, message, true),
      },
      {
        id: 'new-chat',
        label: t('sendBar.newChatWithMessage'),
        icon: 'mdi-message-plus-outline',
        onSelect: (message) => createChatFromSendAction(chat, message, false),
      },
    ],
  });
  pane._sendBar = sendBar;
  pane.addEventListener('cr-widget-retry-draft', (event) => {
    const detail = /** @type {CustomEvent} */ (event).detail;
    if (detail?.chatId !== chat.id || !detail.text || !sendBar.input) return;
    const current = sendBar.input.value || '';
    const draft = current.endsWith(detail.text) ? current : [current, detail.text].filter(Boolean).join('\n');
    if (sendBar.setValue(draft, { focus: true })) event.preventDefault();
  });
  pane._composerStatus = createChatComposerStatus(() => {
    closeExtraBar();
    pane._mobileActions.toggle();
  });
  sendBar.root.querySelector('.send-keys-wrap').prepend(pane._composerStatus.root);
  const resumeAdviceHost = document.createElement('div');
  resumeAdviceHost.className = 'chat-resume-advice-host';
  resumeAdviceHost.hidden = true;
  chat._resumeAdviceHost = resumeAdviceHost;
  const archiveNoticeHost = document.createElement('div');
  archiveNoticeHost.className = 'chat-resume-advice-host chat-archive-notice-host';
  archiveNoticeHost.hidden = true;
  chat._archiveNoticeHost = archiveNoticeHost;
  // Consent prompts are `consent` widgets inside the chat history; above the send bar there is
  // only a shortcut to live ones that are scrolled out of view.
  const pendingActions = document.createElement('cr-pending-actions-bar');
  pendingActions.setAttribute('chat-id', chat.id);
  pendingActions.hidden = true;
  pane.appendChild(pendingActions);
  const manualQueueBar = document.createElement('cr-manual-queue-bar');
  manualQueueBar.setAttribute('chat-id', chat.id);
  manualQueueBar.hidden = true;
  manualQueueBar.addEventListener('cr-manual-queue-send', (event) => {
    const item = /** @type {CustomEvent} */ (event).detail?.item;
    if (!item?.id) return;
    const accepted = chatOnSend(item.text || '', {
      rawText: item.rawText || item.text || '',
      hasText: Boolean((item.rawText || item.text || '').length),
      hasTrimmedText: Boolean((item.text || '').trim().length),
      attachmentPaths: Array.isArray(item.attachmentPaths) ? item.attachmentPaths : [],
      pageSelectionContext: item.pageSelectionContext || null,
      preserveDraft: true,
    });
    if (accepted !== false) {
      removeManualQueueItem(chat.id, item.id);
    }
  });
  manualQueueBar.addEventListener('cr-manual-queue-edit', (event) => {
    const item = /** @type {CustomEvent} */ (event).detail?.item;
    if (!item?.id) return;
    const input = sendBar.input;
    if (!input || input.disabled || input.readOnly) return;
    const nextDraft = composeRecalledQueueDraft(input.value ?? '', item.rawText || item.text || '');
    const ok = typeof sendBar.setValue === 'function'
      ? sendBar.setValue(nextDraft, { focus: true })
      : false;
    if (!ok) return;
    chatHost.writeChatDraft(chat.id, nextDraft);
    removeManualQueueItem(chat.id, item.id);
  });
  pane.appendChild(manualQueueBar);
  pane.appendChild(sendBar.root);
  // First idle focus of the composer; the throttle in checkChatResumeAdvice avoids repeats.
  pane.addEventListener('focusin', (event) => {
    if (event.target instanceof Element && event.target.classList.contains('send-keys-input')) {
      void checkChatResumeAdvice(chat);
    }
  });
  if (sendBar.todoChipHost instanceof HTMLElement) {
    chat._todoChip = createSendBarTodoChip({
      host: sendBar.todoChipHost,
      onOpen: (todoId) => {
        void import('../../todo/index.js').then((mod) => mod.openTodo(todoId));
      },
      onLayoutChange: () => sendBar.syncContextStack?.(),
    });
    syncChatTodoChip(chat);
  }
  if (sendBar.promptSuggestionHost instanceof HTMLElement) {
    chat._promptSuggestionChip = createSendBarPromptSuggestion({
      host: sendBar.promptSuggestionHost,
      input: sendBar.input,
      focusInput: sendBar.focusInput,
      onLayoutChange: () => sendBar.syncContextStack?.(),
    });
  }
  if (getChatSendBarResizeObserver() && sendBar.root instanceof HTMLElement) {
    getChatSendBarResizeObserver().observe(sendBar.root);
  }
  scheduleChatSendBarReserveSync();
  const restoredDraft = chatHost.readChatDraft(chat.id);
  if (restoredDraft) {
    const inputEl = sendBar.input;
    if (inputEl) inputEl.value = restoredDraft;
  }
  pane.addEventListener('input', (e) => {
    const target = e.target;
    if (!(target instanceof Element)) return;
    if (!target.classList.contains('send-keys-input')) return;
    chatHost.writeChatDraft(chat.id, target.value || '');
  });
  chat._stopDictationOnSend = sendBar.stopDictation;
  chat._startDictation = sendBar.startDictation;

  const chatTabs = document.getElementById('chat-tabs');
  if (!chatTabs) {
    scheduleOpenTerminalWhenReady(chat);
    return;
  }
  chatTabs.appendChild(pane);
  if (chat.id === chatRuntime.activeChatId) pane.classList.add('active');

  chat._connectionStatus = resolvePaneOpenConnectionStatus(chat);
  if (chat.id === chatRuntime.activeChatId) setChatStatus(chat._connectionStatus);
  chat.pane = pane;
  syncArchivedChatSendUi(chat);

  // Room watermarks claim "this view already shows seq <= N". While the chat had no view,
  // the background socket kept advancing them for events that only reached the plain
  // buffer, so the HTTP catch-up of the new view would skip those records as covered
  // (an agent question then stayed invisible until the next run).
  resetViewAppliedState(chat.id, chat);
  chat._sdkRichView = createSdkRichView(chat, container, buildChatRichViewOptions(chat));
  // Keep task navigation and advice outside the replayed stream, inside the scrollable conversation
  // so they share the exact width of message cards across desktop, mobile and scrollbar states.
  container.prepend(chat._todoBanner.root);
  container.appendChild(resumeAdviceHost);
  container.appendChild(archiveNoticeHost);
  chat.term = null;
  chat.fitAddon = null;
  chat._termContainer = container;
  chat._sdkOpenedAt = Date.now();
  beginSdkOpenTerminalHydration(chat);
  chatHost.ensureChatConnection(chat);
  updateAwaitingInput(chat);
  renderChatTerminalState(chat);
  void hydrateOpenedChat(chat);
}

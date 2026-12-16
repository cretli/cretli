import { registerMobileComposer, createMobileDraftReceiver } from '../../../core/mobileShare.js';
import { uploadFile } from '../../../core/api/uploadFile.js';
import { uploadAttachment } from '../../../core/mobileFileUpload.js';
/**
 * Shared send bar: text field, dictation (Speech Recognition), arrows, stop and send.
 * Used by both the Chat and Terminal panels.
 */
import { createSendBarContextStack } from '../sendBarContextStack.js';
import { createSendBarInput, getStoredMultiline } from '../sendBarInput.js';
import { createSendBarAttachments } from '../sendBarAttachments.js';
import { createSendBarMedia } from '../sendBarMedia.js';
import { createSendBarSendMenu } from '../sendBarSendMenu.js';
import { toggleReadAloud } from '../../voice/voiceReadControls.js';
import { createVoiceReplyHint } from '../../voice/voiceReplyHint.js';
import { getReadMode } from '../../voice/voicePrefs.js';
import { t } from '../../../i18n/index.js';
import { escapeHtml } from '../../chat/chatHtmlUtils.js';
import { crAlert } from '../../../lib/crDialogs.js';

/**
 * Builds the send bar DOM and wires up its behaviour.
 * @param {{
 *   getChatId?: () => string,
 *   placeholder?: string,
 *   showToggleExtra?: boolean,
 *   getExtraBarWrap?: () => HTMLElement | null,
 *   showArrows?: boolean,
 *   showStop?: boolean,
 *   showExtraBarStop?: boolean,
 *   sendLabel?: string,
 *   multiline?: boolean,
 *   onSend: (text: string, meta?: { rawText: string, hasText: boolean, hasTrimmedText: boolean, attachmentPaths?: string[] }) => boolean | void,
 *   onArrowDown?: () => void,
 *   onStop?: () => void,
 *   setSpecialCharsBarVisibility?: (visible: boolean) => void,
 *   showScreenshotButton?: boolean,
 *   showVoiceReadButton?: boolean,
 *   uploadScreenshot?: (fileOrBase64: File|string) => Promise<{ ok: boolean, path?: string, error?: string }>,
 *   uploadVideo?: (file: File) => Promise<{ ok: boolean, path?: string, error?: string }>,
 *   captureHostScreenshot?: () => Promise<{ ok: boolean, file?: File, error?: string, debug?: object }>,
 *   getCaptureHostScreenshot?: () => (() => Promise<{ ok: boolean, file?: File, error?: string, debug?: object }>) | null,
 *   requestHostPagePick?: () => Promise<object>,
 *   getRequestHostPagePick?: () => (() => Promise<object>) | null,
 *   getHostPagePickLabel?: (context: object) => string,
 *   sendActions?: Array<{ id: string, label: string, icon?: string, onSelect: (text: string, meta: { rawText: string, hasText: boolean, hasTrimmedText: boolean, attachmentPaths: string[], pageSelectionContext?: unknown }) => boolean | Promise<boolean> }>,
 *   keepInputFocus?: boolean,
 *   onContextLayoutChange?: () => void,
 *   onArrowUp?: () => void,
 * }} options
 * @returns {{ closeSendMenu: () => void, destroy: () => void, attachTextareaToWrap: () => void, root: HTMLElement, input: HTMLInputElement|HTMLTextAreaElement, focusInput: () => void, submit: (options?: { actionId?: string }) => void | Promise<boolean>, setPlaceholder: (s: string) => void, setReadOnly: (bool: boolean) => void, stopDictation: () => void, startDictation: () => void, setMultiline: (bool: boolean) => void, isMultiline: () => boolean, addExtraBar: (element: HTMLElement) => void, setExtraBarVisible: (visible: boolean) => void, todoChipHost: HTMLElement, promptSuggestionHost: HTMLElement, syncContextStack: () => void, addContextItem: (element: HTMLElement) => void, setValue?: (value: string, options?: { focus?: boolean }) => boolean }}
 */
export function createSendBar(options) {
  const {
    placeholder = '',
    showToggleExtra = false,
    getExtraBarWrap = null,
    showArrows = true,
    showStop = true,
    showExtraBarStop = true,
    sendLabel = t('sendBar.send'),
    multiline: optionMultiline = getStoredMultiline(),
    onSend,
    onArrowDown,
    onStop,
    setSpecialCharsBarVisibility,
    showScreenshotButton = false,
    uploadScreenshot,
    uploadVideo = null,
    captureHostScreenshot = null,
    getCaptureHostScreenshot = null,
    requestHostPagePick = null,
    getRequestHostPagePick = null,
    getHostPagePickLabel = null,
    showVoiceReadButton = false,
    getChatId = () => '',
    sendActions = [],
    keepInputFocus = false,
  } = options;

  if (typeof onSend !== 'function') throw new Error('sendBar: onSend is required');
  let isReadOnly = false;

  const root = document.createElement('div');
  root.className = 'chat-pane-toolbar chat-send-bar';

  const inputHtml = optionMultiline
    ? '<textarea class="send-keys-input" rows="2" placeholder="' + escapeAttr(placeholder) + '" aria-label="' + escapeAttr(t('sendBar.messageAria')) + '" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false"></textarea>'
    : '<input type="text" class="send-keys-input" placeholder="' + escapeAttr(placeholder) + '" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false">';

  const parts = [
    '<span class="send-keys-wrap" title="' + escapeAttr(t('sendBar.sendTitle')) + '">',
  ];
  if (showToggleExtra) {
    parts.push(
      '<button type="button" class="send-keys-toggle-extra-btn" title="' + escapeAttr(t('sendBar.toggleCommands')) + '" aria-expanded="false"><span class="mdi mdi-chevron-up toggle-extra-icon" aria-hidden="true"></span></button>'
    );
  }
  parts.push('<span class="send-keys-input-slot">', inputHtml, '</span>');
  if (showScreenshotButton) {
    parts.push(
      '<input type="file" accept="*/*" multiple class="send-keys-screenshot-input" aria-hidden="true" tabindex="-1" style="position:absolute;width:0;height:0;opacity:0;">',
      '<input type="file" accept="image/*" capture="environment" class="send-keys-camera-input" aria-hidden="true" tabindex="-1" style="position:absolute;width:0;height:0;opacity:0;">'
    );
  }
  parts.push('<span class="send-keys-end-actions">');
  if (showScreenshotButton) {
    parts.push(
      '<button type="button" class="send-keys-screenshot-btn send-keys-attach-btn" title="' + escapeAttr(t('sendBar.attach')) + '" aria-label="' + escapeAttr(t('sendBar.attach')) + '"><span class="mdi mdi-paperclip" aria-hidden="true"></span></button>'
    );
  }
  parts.push(
    '<button type="button" class="send-keys-mic-btn" aria-pressed="false" title="' + escapeAttr(t('sendBar.dictateTitle')) + '" aria-label="' + escapeAttr(t('sendBar.dictate')) + '"><span class="mic-icon mdi mdi-microphone" aria-hidden="true"></span><span class="mic-recording-dot" aria-hidden="true"></span></button>'
  );
  if (showVoiceReadButton) {
    parts.push(
      '<button type="button" class="send-keys-voice-btn" title="' + escapeAttr(t('voice.readAloud')) + '" aria-label="' + escapeAttr(t('voice.readAloud')) + '" aria-pressed="false"><span class="mdi mdi-volume-off" aria-hidden="true"></span></button>'
    );
  }
  if (showArrows) {
    parts.push(
      '<button type="button" class="send-keys-down-btn" title="' + escapeAttr(t('sendBar.arrowDown')) + '"><span class="mdi mdi-arrow-down-bold" aria-hidden="true"></span></button>'
    );
  }
  if (showStop && !showToggleExtra) {
    parts.push(
      '<button type="button" class="send-keys-stop-btn" title="' + escapeAttr(t('sendBar.stopTitle')) + '" aria-label="' + escapeAttr(t('sendBar.stop')) + '"><span class="mdi mdi-stop" aria-hidden="true"></span></button>'
    );
  }
  parts.push(
    '<button type="button" class="send-keys-btn" aria-label="' + escapeAttr(sendLabel) + '">' +
      '<span class="mdi mdi-send send-keys-btn-icon" aria-hidden="true"></span>' +
      '<span class="send-keys-btn-label">' + escapeHtml(sendLabel) + '</span>' +
      '</button>',
    '</span>',
    '</span>'
  );
  root.innerHTML = parts.join('');

  const sendBtn = /** @type {HTMLButtonElement} */ (root.querySelector('.send-keys-btn'));
  const toggleExtraBtn = /** @type {HTMLButtonElement} */ (root.querySelector('.send-keys-toggle-extra-btn'));
  const micBtn = /** @type {HTMLButtonElement} */ (root.querySelector('.send-keys-mic-btn'));
  const voiceBtn = /** @type {HTMLButtonElement} */ (root.querySelector('.send-keys-voice-btn'));
  const downBtn = /** @type {HTMLButtonElement} */ (root.querySelector('.send-keys-down-btn'));
  const stopBtn = /** @type {HTMLButtonElement} */ (root.querySelector('.send-keys-stop-btn'));
  const inputSlot = root.querySelector('.send-keys-input-slot');
  const contextStack = document.createElement('div');
  contextStack.className = 'send-keys-context-stack';
  contextStack.hidden = true;
  const todoChipHost = document.createElement('div');
  todoChipHost.className = 'send-keys-todo-chip';
  todoChipHost.hidden = true;
  const promptSuggestionHost = document.createElement('div');
  promptSuggestionHost.className = 'send-keys-todo-chip';
  promptSuggestionHost.hidden = true;
  const clipboardSuggestionHost = document.createElement('div');
  clipboardSuggestionHost.className = 'send-keys-todo-chip';
  clipboardSuggestionHost.hidden = true;
  const attachmentsBar = document.createElement('div');
  attachmentsBar.className = 'send-keys-attachments-bar';
  attachmentsBar.hidden = true;
  contextStack.append(promptSuggestionHost, todoChipHost, clipboardSuggestionHost, attachmentsBar);
  root.prepend(contextStack);

  const contextStackState = createSendBarContextStack({
    stack: /** @type {any} */ (contextStack),
    members: /** @type {any} */ ([promptSuggestionHost, todoChipHost, clipboardSuggestionHost, attachmentsBar]),
    onChange: () => {
      if (typeof options.onContextLayoutChange === 'function') options.onContextLayoutChange();
    },
  });
  const syncContextStack = contextStackState.sync;
  /** Extra items (e.g. an advisory banner) stacked above the chip and attachments. */
  const addContextItem = /** @type {(element: HTMLElement) => void} */ (contextStackState.addItem);

  function getTextareaBarWrap() {
    return typeof document !== 'undefined' ? document.getElementById('send-bar-textarea-wrap') : null;
  }

  function getExtraWrapElement() {
    return typeof getExtraBarWrap === 'function' ? getExtraBarWrap() : null;
  }

  let attachmentsController = null;
  const inputController = createSendBarInput({
    root,
    inputSlot,
    initialMultiline: optionMultiline,
    basePlaceholder: placeholder,
    getTextareaBarWrap,
    getAttachmentPlaceholder: () => {
      if (!attachmentsController) return placeholder;
      return attachmentsController.getAttachmentPlaceholder();
    },
  });

  attachmentsController = createSendBarAttachments({
    attachmentsBar,
    sendBtn,
    getInputElement: () => inputController.getInputElement(),
    getBasePlaceholder: () => inputController.getBasePlaceholder(),
    isReadOnly: () => isReadOnly,
    onVisibilityChange: syncContextStack,
  });
  inputController.updateInputPlaceholder();

  const mediaController = createSendBarMedia({
    root,
    micBtn,
    showScreenshotButton,
    uploadScreenshot,
    uploadVideo,
    captureHostScreenshot,
    getCaptureHostScreenshot,
    requestHostPagePick,
    getRequestHostPagePick,
    getHostPagePickLabel,
    getInputElement: () => inputController.getInputElement(),
    addUploadingAttachment: (...args) => attachmentsController.addUploadingAttachment(...args),
    finishUploadingAttachment: (...args) => attachmentsController.finishUploadingAttachment(...args),
    removePendingAttachment: (...args) => attachmentsController.removePendingAttachment(...args),
    setPageSelectionAttachment: (...args) => attachmentsController.setPageSelectionAttachment(...args),
    clipboardSuggestionHost,
    onContextLayoutChange: syncContextStack,
  });

  const unregisterMobile = registerMobileComposer(getChatId(), root, createMobileDraftReceiver({
    isAvailable: () => root.isConnected && !isReadOnly,
    upload: (file) => uploadAttachment(file, { image: uploadScreenshot, video: uploadVideo, generic: uploadFile }),
    attach: ({ file, path }) => {
      const kind = file.type.startsWith('video/') ? 'video' : file.type.startsWith('image/') ? 'image' : 'file';
      const id = attachmentsController.addUploadingAttachment('', file.name, kind, file);
      attachmentsController.finishUploadingAttachment(id, path, file);
    },
    appendText: (text) => {
      const input = inputController.getInputElement();
      input.value += (input.value && text ? '\n' : '') + text;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    },
    focus: () => inputController.focusInput(),
  }));

  function resumeDictationAfterSendIfNeeded() {
    if (isReadOnly) return;
    if (!mediaController.shouldResumeAfterSend()) return;
    mediaController.clearResumeAfterSend();
    mediaController.startDictation();
  }

  function getSendPayload() {
    const el = inputController.getInputElement();
    const rawText = el?.value ?? '';
    const attachmentSuffix = attachmentsController.getAttachmentSuffix();
    const rawTextWithAttachments = attachmentSuffix
      ? (rawText ? rawText.trimEnd() + '\n' : '') + attachmentSuffix
      : rawText;
    const text = rawTextWithAttachments.trim();
    return {
      text,
      meta: {
        rawText: rawTextWithAttachments,
        hasText: rawTextWithAttachments.length > 0,
        hasTrimmedText: text.length > 0,
        attachmentPaths: attachmentsController.getAttachmentPaths(),
        pageSelectionContext: attachmentsController.getPageSelectionContext(),
      },
    };
  }

  function clearAcceptedPayload() {
    const el = inputController.getInputElement();
    if (el) el.value = '';
    attachmentsController.clearPendingAttachments();
    setTimeout(() => {
      const current = inputController.getInputElement();
      if (current) current.value = '';
      resumeDictationAfterSendIfNeeded();
    }, 120);
  }

  let sendActionRunning = false;

  function applyReadOnlyState() {
    const input = inputController.getInputElement();
    if (input) input.readOnly = isReadOnly;
    root.querySelectorAll('.send-keys-attach-btn, .send-keys-toggle-extra-btn, input[type="file"]').forEach(control => {
      /** @type {HTMLButtonElement|HTMLInputElement} */ (control).disabled = isReadOnly || control.classList.contains('is-loading');
    });
    mediaController.syncMicDisabledState();
    attachmentsController.updateSendButtonState();
  }

  function setReadOnly(value) {
    isReadOnly = value === true;
    if (isReadOnly) {
      mediaController.stopDictation();
      sendMenu?.close();
    }
    applyReadOnlyState();
  }

  function doSend() {
    if (isReadOnly || sendActionRunning) return;
    const payload = getSendPayload();
    mediaController.stopDictation();
    const accepted = onSend(payload.text || '', payload.meta);
    if (accepted === false) {
      resumeDictationAfterSendIfNeeded();
      return;
    }
    clearAcceptedPayload();
    if (keepInputFocus) inputController.focusInput();
  }

  /** @returns {Promise<boolean>} whether the action accepted and sent the message */
  async function runSendAction(actionId) {
    if (isReadOnly || sendActionRunning) return false;
    const action = sendActions.find((item) => item.id === actionId);
    if (!action || typeof action.onSelect !== 'function') return false;
    const payload = getSendPayload();
    if (!payload.meta.hasTrimmedText && !payload.meta.pageSelectionContext) {
      void crAlert(t('sendBar.messageRequired'));
      return false;
    }
    sendActionRunning = true;
    sendBtn?.setAttribute('aria-busy', 'true');
    mediaController.stopDictation();
    try {
      const accepted = await action.onSelect(payload.text, payload.meta);
      if (accepted === false) {
        resumeDictationAfterSendIfNeeded();
        return false;
      }
      clearAcceptedPayload();
      if (keepInputFocus) inputController.focusInput();
      return true;
    } catch (_) {
      resumeDictationAfterSendIfNeeded();
      return false;
    } finally {
      sendActionRunning = false;
      sendBtn?.removeAttribute('aria-busy');
    }
  }

  inputController.bindSendShortcut(doSend);
  const sendMenu = createSendBarSendMenu({
    sendBtn,
    actions: sendActions,
    onShortPress: doSend,
    onSelect: runSendAction,
  });
  if (sendBtn && !sendMenu) sendBtn.addEventListener('click', doSend);

  /** `agent` read mode: this chat's last turn had no spoken version; the next click reads that answer once. */
  const voiceReplyHint = createVoiceReplyHint({ getChatId, onChange: () => syncVoiceButton() });

  function syncVoiceButton() {
    if (!voiceBtn) return;
    const active = getReadMode() !== 'off';
    if (getReadMode() !== 'agent') voiceReplyHint.clear();
    const voiceReplyMissing = voiceReplyHint.isMissing();
    voiceBtn.classList.remove('is-error');
    voiceBtn.classList.toggle('is-reply-missing', voiceReplyMissing);
    voiceBtn.classList.toggle('is-active', active);
    voiceBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
    voiceBtn.title = voiceReplyMissing
      ? `${t('voice.replyMissing')} ${t('voice.replyMissingRead')}`
      : active ? t('voice.readAloudOnTitle') : t('voice.readAloudOffTitle');
    const icon = voiceBtn.querySelector('.mdi');
    if (icon) icon.className = `mdi ${active ? 'mdi-volume-high' : 'mdi-volume-off'}`;
  }

  if (voiceBtn) {
    voiceBtn.addEventListener('click', () => {
      if (voiceReplyHint.handleClick()) return;
      toggleReadAloud();
      syncVoiceButton();
    });
    if (typeof window !== 'undefined') {
      window.addEventListener('cr-voice-read-mode-changed', syncVoiceButton);
      // Speech failures are otherwise invisible: nothing plays and nothing says why.
      window.addEventListener('cr-voice-error', (event) => {
        const message = String(/** @type {CustomEvent} */ (event).detail?.message || '').trim();
        voiceBtn.classList.add('is-error');
        voiceBtn.title = message
          ? `${t('voice.speakFailed')}: ${message}`
          : t('voice.speakFailed');
      });
    }
    syncVoiceButton();
  }

  function getStopActionRow() {
    if (!showStop || !showExtraBarStop) return null;
    const wrap = getExtraWrapElement();
    if (!wrap) return null;
    let row = /** @type {HTMLElement} */ (wrap.querySelector('.send-bar-stop-action-row'));
    if (!row) {
      row = document.createElement('div');
      row.className = 'send-bar-options-row send-bar-stop-action-row';
      row.hidden = true;
      row.innerHTML =
        '<button type="button" class="send-bar-extra-stop-btn send-bar-extra-action-btn" title="'
        + escapeAttr(t('sendBar.stopTitle')) + '" aria-label="' + escapeAttr(t('sendBar.stop')) + '">' +
        '<span class="mdi mdi-stop" aria-hidden="true"></span> ' + escapeHtml(t('sendBar.stop')) +
        '</button>';
      wrap.insertBefore(row, wrap.firstChild);
    }
    const btn = /** @type {HTMLButtonElement} */ (row.querySelector('.send-bar-extra-stop-btn'));
    if (btn) {
      btn.onclick = () => {
        if (typeof onStop !== 'function') return;
        onStop();
      };
    }
    return row;
  }

  function setExtraWrapVisible(visible) {
    const wrap = getExtraWrapElement();
    if (!wrap) return;
    wrap.querySelectorAll('.send-bar-dictation-options-row').forEach((row) => {
      row.remove();
    });
    if (showExtraBarStop) {
      const stopRow = getStopActionRow();
      if (stopRow) stopRow.hidden = !visible;
    } else if (visible) {
      // This bar keeps Stop out of the ^ popover — also hide a Stop row left
      // behind by the other (terminal) send bar sharing the same extra wrap.
      wrap.querySelectorAll('.send-bar-stop-action-row').forEach((stopRow) => {
        /** @type {HTMLElement} */ (stopRow).hidden = true;
      });
    }
    wrap.classList.toggle('is-visible', visible);
    wrap.setAttribute('aria-hidden', String(!visible));
    if (toggleExtraBtn) {
      toggleExtraBtn.classList.toggle('is-open', visible);
      toggleExtraBtn.setAttribute('aria-expanded', visible ? 'true' : 'false');
      toggleExtraBtn.title = visible ? t('sendBar.hideCommands') : t('sendBar.showCommands');
    }
    if (setSpecialCharsBarVisibility) setSpecialCharsBarVisibility(visible);
  }

  if (toggleExtraBtn && typeof getExtraBarWrap === 'function') {
    toggleExtraBtn.addEventListener('click', () => {
      const wrap = getExtraWrapElement();
      if (!wrap) return;
      const visible = !wrap.classList.contains('is-visible');
      setExtraWrapVisible(visible);
    });
  }
  if (downBtn && onArrowDown) downBtn.addEventListener('click', onArrowDown);
  if (stopBtn && onStop) stopBtn.addEventListener('click', onStop);

  function addExtraBar(element) {
    const extraWrap = typeof getExtraBarWrap === 'function' ? getExtraBarWrap() : null;
    if (!extraWrap || !(element instanceof HTMLElement)) return;
    extraWrap.insertBefore(element, extraWrap.firstChild);
  }

  return {
    root,
    get input() {
      return inputController.getInputElement();
    },
    focusInput: () => inputController.focusInput(),
    setValue: (value, options) => inputController.setValue(value, options),
    /** Sends whatever is in the input, as if the Send button was clicked; `actionId` picks a send-menu action (e.g. `steer`). */
    submit: (options) => (options?.actionId ? runSendAction(String(options.actionId)) : doSend()),
    setPlaceholder: (s) => inputController.setPlaceholder(s),
    setReadOnly,
    stopDictation: () => mediaController.stopDictation(),
    startDictation: () => { if (!isReadOnly) mediaController.startDictation(); },
    setMultiline: (enable) => { inputController.setMultiline(enable); applyReadOnlyState(); },
    isMultiline: () => inputController.isMultiline(),
    closeSendMenu: () => sendMenu?.close(),
    destroy: () => { unregisterMobile(); sendMenu?.destroy(); mediaController.destroy(); },
    addExtraBar,
    setExtraBarVisible: setExtraWrapVisible,
    attachTextareaToWrap: () => inputController.attachTextareaToWrap(),
    todoChipHost,
    promptSuggestionHost,
    syncContextStack,
    addContextItem,
  };
}

function escapeAttr(s) {
  return escapeHtml(s ?? '').replace(/"/g, '&quot;');
}

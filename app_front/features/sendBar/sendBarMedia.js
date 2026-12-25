import { getMobileBridge, MOBILE_FEATURES_EVENT } from '../../core/mobileBridge.js';
import { uploadFile } from '../../core/api/uploadFile.js';
import { initDropdown } from '../../lib/dropdown.js';
import { getCurrentLang, t } from '../../i18n/index.js';
import { readStorageValueWithAlias, writeStorageValueWithAlias } from '../../lib/storageKeyAlias.js';
import { escapeHtml } from '../chat/chatHtmlUtils.js';
import { DICTATION_LANGS, nextFinalSegment } from '../voice/browserSpeechInput.js';
import { createMicRecorder, isMediaRecorderAvailable, isNativeMicBlocked } from '../voice/recorder.js';
import { attachCrejtVoiceMic, getStoredCrejtVoiceDictation } from '../voice/crejtVoiceTrigger.js';
import { applyPagePickMenuVisibility } from './sendBarPagePickMenu.js';
import { crAlert } from '../../lib/crDialogs.js';
import { buildCaptureDebugInfo, captureChromeScreenshot, captureClipboardScreenshot, isMobileLikeDevice } from './sendBarCapture.js';
import { createSendBarClipboardSuggestion, rememberClipboardImage } from './sendBarClipboardSuggestion.js';
import { showScreenshotError } from './sendBarScreenshotError.js';

const DICTATION_RESUME_AFTER_SEND_STORAGE_KEY = 'cretli-dictation-resume-after-send';

export function getStoredDictationResumeAfterSend() {
  if (typeof localStorage === 'undefined') return true;
  try {
    const raw = readStorageValueWithAlias(localStorage, DICTATION_RESUME_AFTER_SEND_STORAGE_KEY, '');
    if (raw == null) return true;
    return raw !== 'false';
  } catch {
    return true;
  }
}

export function setStoredDictationResumeAfterSend(enabled) {
  if (typeof localStorage === 'undefined') return;
  try {
    writeStorageValueWithAlias(
      localStorage,
      DICTATION_RESUME_AFTER_SEND_STORAGE_KEY,
      enabled ? 'true' : 'false'
    );
  } catch {}
}

export function createSendBarMedia(options) {
  const {
    root,
    micBtn,
    showScreenshotButton = false,
    uploadScreenshot,
    uploadVideo = null,
    captureHostScreenshot = null,
    getCaptureHostScreenshot = null,
    requestHostPagePick = null,
    getRequestHostPagePick = null,
    getHostPagePickLabel = null,
    getInputElement,
    addUploadingAttachment,
    finishUploadingAttachment,
    keepFailedUpload = () => false,
    removePendingAttachment,
    setPageSelectionAttachment,
    clipboardSuggestionHost = null,
    onContextLayoutChange = null,
    /** Called whenever dictation put recognized text into the field. */
    onDictated = () => {},
  } = options;

  let dictationResumeAfterSend = getStoredDictationResumeAfterSend();
  let resumeDictationAfterSend = false;

  let recognition = null;
  /** Server-side dictation, used only where Web Speech is missing. */
  let micRecorder = null;
  let isTranscribing = false;
  let micListening = false;
  let userRequestedStop = false;
  let skipFlushToInput = false;
  let accumulatedTranscript = [];
  let lastCumulative = '';
  let dictationPrefix = '';

  /** Listening state on the mic: the CSS class drives the look, aria-pressed tells assistive tech. */
  function setMicListening(on) {
    if (!micBtn) return;
    micBtn.classList.toggle('listening', on);
    micBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
  }

  /** Setting `value` fires no event, and the stored draft follows `input`. */
  function announceDictation(el) {
    el.dispatchEvent(new Event('input', { bubbles: true }));
    onDictated();
  }

  function updateLiveInput(interimTranscript) {
    const el = getInputElement();
    if (!el || el.readOnly) return;
    const base = dictationPrefix + (dictationPrefix ? ' ' : '') + accumulatedTranscript.join(' ');
    const interim = (interimTranscript && interimTranscript.trim()) ? interimTranscript.trim() : '';
    el.value = base + (interim ? ' ' + interim : '');
    if (el.tagName === 'TEXTAREA') el.scrollTop = el.scrollHeight;
    else el.scrollLeft = el.scrollWidth;
    el.selectionStart = el.selectionEnd = el.value.length;
    if (interim || accumulatedTranscript.length) announceDictation(el);
  }

  function appendDictatedText(text) {
    const el = getInputElement();
    const addition = String(text || '').trim();
    if (!el || el.readOnly || !addition) return;
    const prefix = el.value ? `${el.value.trimEnd()} ` : '';
    el.value = prefix + addition;
    if (el.tagName === 'TEXTAREA') el.scrollTop = el.scrollHeight;
    else el.scrollLeft = el.scrollWidth;
    el.selectionStart = el.selectionEnd = el.value.length;
    announceDictation(el);
  }

  async function finishServerDictation() {
    if (!micRecorder || !micRecorder.isRecording()) return;
    isTranscribing = true;
    if (micBtn) {
      micBtn.disabled = true;
      micBtn.title = t('voice.transcribing');
    }
    const result = await micRecorder.stop();
    isTranscribing = false;
    if (micBtn) {
      syncMicDisabledState();
      micBtn.title = t('voice.dictateServerTitle');
    }
    if (!result.ok) {
      void crAlert(`${t('voice.transcribeFailed')}: ${result.error || ''}`.trim());
      return;
    }
    appendDictatedText(result.text);
  }

  function stopDictation() {
    if (!micListening) return;
    resumeDictationAfterSend = getStoredDictationResumeAfterSend();
    skipFlushToInput = true;
    userRequestedStop = true;
    if (recognition) recognition.stop();
  }

  function startDictation() {
    if (getInputElement()?.readOnly) return;
    if (micListening) return;
    if (!recognition) {
      // Server-side path: recording is driven by the mic button, not by send.
      if (micRecorder && !micRecorder.isRecording()) void micRecorder.start();
      return;
    }
    accumulatedTranscript = [];
    lastCumulative = '';
    const el = getInputElement();
    dictationPrefix = (el && el.value) ? el.value.trim() : '';
    userRequestedStop = false;
    micListening = true;
    if (micBtn) {
      setMicListening(true);
      micBtn.title = t('sendBar.dictatingTitle');
    }
    updateLiveInput('');
    recognition.start();
  }

  function shouldResumeAfterSend() {
    return resumeDictationAfterSend;
  }

  function clearResumeAfterSend() {
    resumeDictationAfterSend = false;
  }

  function getDictationResumeAfterSend() {
    return dictationResumeAfterSend;
  }

  function setDictationResumeAfterSend(enabled) {
    dictationResumeAfterSend = !!enabled;
    setStoredDictationResumeAfterSend(dictationResumeAfterSend);
  }

  if (micBtn && typeof window !== 'undefined') {
    setMicListening(false);
    // Registered first: when the option is on it swallows the tap before the browser dictation.
    attachCrejtVoiceMic({
      micBtn,
      getInputElement,
      onDictated,
      listeningTitle: () => t('voice.crejtVoiceListeningTitle'),
      idleTitle: () => t('voice.crejtVoiceTitle'),
      // Its intent link cannot leave an app that offers no microphone support.
      isEnabled: () => !isNativeMicBlocked() && getStoredCrejtVoiceDictation(),
    });
    const SpeechRecognitionAPI = /** @type {Window & {SpeechRecognition?: any, webkitSpeechRecognition?: any}} */ (window).SpeechRecognition || /** @type {any} */ (window).webkitSpeechRecognition;
    if (SpeechRecognitionAPI && !getMobileBridge()) {
      recognition = new SpeechRecognitionAPI();
      recognition.lang = DICTATION_LANGS[getCurrentLang()] || DICTATION_LANGS.en;
      recognition.continuous = true;
      recognition.interimResults = true;

      recognition.onresult = (e) => {
        let lastInterim = '';
        for (let i = e.resultIndex; i < e.results.length; i += 1) {
          const result = e.results[i];
          const transcript = (result[0] && result[0].transcript) ? result[0].transcript.trim() : '';
          if (result.isFinal) {
            const next = nextFinalSegment(accumulatedTranscript, lastCumulative, transcript);
            lastCumulative = next.lastCumulative;
            if (next.segment) accumulatedTranscript.push(next.segment);
          } else {
            lastInterim = transcript;
          }
        }
        updateLiveInput(lastInterim);
      };

      recognition.onerror = () => {
        micListening = false;
        userRequestedStop = false;
        if (!micBtn) return;
        setMicListening(false);
        micBtn.title = t('sendBar.dictateTitle');
      };

      recognition.onend = () => {
        if (userRequestedStop) {
          const el = getInputElement();
          if (el && !skipFlushToInput) {
            el.value = dictationPrefix + (dictationPrefix ? ' ' : '') + accumulatedTranscript.join(' ');
            if (el.tagName === 'TEXTAREA') el.scrollTop = el.scrollHeight;
            else el.scrollLeft = el.scrollWidth;
            el.selectionStart = el.selectionEnd = el.value.length;
          }
          accumulatedTranscript = [];
          micListening = false;
          userRequestedStop = false;
          skipFlushToInput = false;
          if (micBtn) {
            setMicListening(false);
            micBtn.title = t('sendBar.dictateTitle');
          }
          return;
        }
        if (!micListening) return;
        setTimeout(() => {
          if (micListening && recognition) recognition.start();
        }, 80);
      };

      micBtn.addEventListener('click', () => {
        if (micListening) {
          userRequestedStop = true;
          recognition.stop();
          return;
        }
        startDictation();
      });
    } else if (isMediaRecorderAvailable()) {
      // Safari and Firefox have no Web Speech: record and transcribe on the server.
      micRecorder = createMicRecorder({
        getLang: () => getCurrentLang(),
        onStateChange: (isRecording) => {
          setMicListening(isRecording);
          micBtn.title = isRecording ? t('voice.recordingTitle') : t('voice.dictateServerTitle');
        },
      });
      micBtn.title = t('voice.dictateServerTitle');
      micBtn.addEventListener('click', () => {
        if (micRecorder.isRecording()) {
          void finishServerDictation();
          return;
        }
        void micRecorder.start().then((result) => {
          if (result.ok) return;
          void crAlert(`${t('voice.recordFailed')}: ${result.error || ''}`.trim());
        });
      });
    } else {
      micBtn.disabled = true;
      micBtn.title = t('sendBar.dictateUnavailable');
    }
  }

  let screenshotControls = null;
  if (showScreenshotButton && typeof uploadScreenshot === 'function') {
    screenshotControls = initScreenshotControls({
      root,
      uploadScreenshot,
      uploadVideo: typeof uploadVideo === 'function' ? uploadVideo : null,
      captureHostScreenshot: typeof captureHostScreenshot === 'function' ? captureHostScreenshot : null,
      getCaptureHostScreenshot: typeof getCaptureHostScreenshot === 'function' ? getCaptureHostScreenshot : null,
      requestHostPagePick: typeof requestHostPagePick === 'function' ? requestHostPagePick : null,
      getRequestHostPagePick: typeof getRequestHostPagePick === 'function' ? getRequestHostPagePick : null,
      getHostPagePickLabel: typeof getHostPagePickLabel === 'function' ? getHostPagePickLabel : null,
      getInputElement,
      addUploadingAttachment,
      finishUploadingAttachment,
      keepFailedUpload,
      removePendingAttachment,
      setPageSelectionAttachment,
      clipboardSuggestionHost,
      onContextLayoutChange,
    });
  }

  function syncMicDisabledState() {
    if (!micBtn) return;
    const blocked = isNativeMicBlocked();
    // `display` rather than `hidden`: the button's own display rule would win.
    micBtn.style.display = blocked ? 'none' : '';
    micBtn.disabled = blocked || !!getInputElement()?.readOnly || isTranscribing || (!recognition && !micRecorder);
  }

  const onMobileFeatures = () => syncMicDisabledState();
  if (micBtn && getMobileBridge()) {
    syncMicDisabledState();
    window.addEventListener(MOBILE_FEATURES_EVENT, onMobileFeatures);
  }

  return {
    syncMicDisabledState,
    stopDictation,
    startDictation,
    shouldResumeAfterSend,
    clearResumeAfterSend,
    getDictationResumeAfterSend,
    setDictationResumeAfterSend,
    destroy: () => {
      if (typeof window !== 'undefined') window.removeEventListener(MOBILE_FEATURES_EVENT, onMobileFeatures);
      screenshotControls?.destroy();
    },
  };
}

function initScreenshotControls(options) {
  const {
    root,
    uploadScreenshot,
    uploadVideo = null,
    captureHostScreenshot = null,
    getCaptureHostScreenshot = null,
    requestHostPagePick = null,
    getRequestHostPagePick = null,
    getHostPagePickLabel = null,
    getInputElement,
    addUploadingAttachment,
    finishUploadingAttachment,
    keepFailedUpload,
    removePendingAttachment,
    setPageSelectionAttachment,
    clipboardSuggestionHost = null,
    onContextLayoutChange = null,
  } = options;

  const attachBtn = root.querySelector('.send-keys-screenshot-btn');
  const screenshotInput = root.querySelector('.send-keys-screenshot-input');
  if (!attachBtn || !screenshotInput) return null;

  let cameraInput = root.querySelector('.send-keys-camera-input');
  if (!cameraInput) {
    cameraInput = document.createElement('input');
    cameraInput.type = 'file';
    cameraInput.accept = 'image/*';
    cameraInput.setAttribute('capture', 'environment');
    cameraInput.className = 'send-keys-camera-input';
    cameraInput.setAttribute('aria-hidden', 'true');
    cameraInput.tabIndex = -1;
    cameraInput.style.cssText = 'position:absolute;width:0;height:0;opacity:0;';
    root.appendChild(cameraInput);
  }

  let attachLoadingCount = 0;
  const setAttachLoading = (active) => {
    attachLoadingCount += active ? 1 : -1;
    if (attachLoadingCount < 0) attachLoadingCount = 0;
    const isLoading = attachLoadingCount > 0;
    attachBtn.classList.toggle('is-loading', isLoading);
    attachBtn.disabled = isLoading || !!getInputElement()?.readOnly;
    attachBtn.setAttribute('aria-busy', isLoading ? 'true' : 'false');
  };

  const uploadAndHandle = async (task, uploadMeta = {}) => {
    setAttachLoading(true);
    try {
      const uploadingId = addUploadingAttachment(uploadMeta.previewUrl || '', uploadMeta.name || '', uploadMeta.kind || 'image', uploadMeta.file || null);
      try {
        const result = await task();
        if (result.ok && result.path) {
          finishUploadingAttachment(uploadingId, result.path, result.file || null);
          return;
        }
        if (!keepFailedUpload(uploadingId, uploadMeta.file)) removePendingAttachment(uploadingId);
        if (result.error) showScreenshotError(result);
      } catch (error) {
        if (!keepFailedUpload(uploadingId, uploadMeta.file)) removePendingAttachment(uploadingId);
        showScreenshotError({
          error: t('sendBar.uploadImageFailed'),
          debug: buildCaptureDebugInfo({
            reason: 'upload-task-throw',
            errorName: error?.name || '',
            errorMessage: error?.message || String(error || ''),
          }),
        });
      }
    } finally {
      setAttachLoading(false);
    }
  };

  const resolveHostPagePickFn = () => {
    if (typeof getRequestHostPagePick === 'function') {
      const resolved = getRequestHostPagePick();
      if (typeof resolved === 'function') return resolved;
    }
    return typeof requestHostPagePick === 'function' ? requestHostPagePick : null;
  };

  const hasDisplayCapture = typeof navigator?.mediaDevices?.getDisplayMedia === 'function';
  const resolveHostCaptureFn = () => {
    if (typeof getCaptureHostScreenshot === 'function') {
      const resolved = getCaptureHostScreenshot();
      if (typeof resolved === 'function') return resolved;
    }
    return typeof captureHostScreenshot === 'function' ? captureHostScreenshot : null;
  };
  const resolveChromeCaptureAvailability = () => {
    const hostCaptureFn = resolveHostCaptureFn();
    const hasHostCapture = typeof hostCaptureFn === 'function';
    return {
      enabled: hasHostCapture || hasDisplayCapture,
      hasHostCapture,
      hasDisplayCapture,
      hostCaptureFn,
    };
  };
  const screenshotMenu = document.createElement('div');
  screenshotMenu.className = 'chat-list-modal send-keys-screenshot-menu';
  screenshotMenu.hidden = true;
  screenshotMenu.innerHTML =
    '<div class="chat-list-panel send-keys-screenshot-menu-panel">' +
    '<ul class="chat-list-items send-keys-screenshot-menu-items" role="menu">' +
    '<li class="chat-list-item send-keys-screenshot-menu-item" role="menuitem" data-action="page-pick" aria-disabled="true" hidden>' +
    '<span class="mdi mdi-cursor-default-click" aria-hidden="true"></span>' +
    '<span class="chat-list-item-title">' + escapeHtml(t('sendBar.pickPageElement')) + '</span>' +
    '</li>' +
    '<li class="chat-list-item send-keys-screenshot-menu-item" role="menuitem" data-action="file">' +
    '<span class="mdi mdi-image-plus" aria-hidden="true"></span>' +
    '<span class="chat-list-item-title">' + escapeHtml(t('sendBar.attachFile')) + '</span>' +
    '</li>' +
    '<li class="chat-list-item send-keys-screenshot-menu-item" role="menuitem" data-action="camera">' +
    '<span class="mdi mdi-camera" aria-hidden="true"></span>' +
    '<span class="chat-list-item-title">' + escapeHtml(t('sendBar.takePhoto')) + '</span>' +
    '</li>' +
    '<li class="chat-list-item send-keys-screenshot-menu-item" role="menuitem" data-action="chrome" aria-disabled="false">' +
    '<span class="mdi mdi-google-chrome" aria-hidden="true"></span>' +
    '<span class="chat-list-item-title">' + escapeHtml(t('sendBar.chromeScreen')) + '</span>' +
    '</li>' +
    '<li class="chat-list-item send-keys-screenshot-menu-item" role="menuitem" data-action="clipboard">' +
    '<span class="mdi mdi-content-paste" aria-hidden="true"></span>' +
    '<span class="chat-list-item-title">' + escapeHtml(t('sendBar.clipboardPaste')) + '</span>' +
    '</li>' +
    '</ul>' +
    '</div>';
  document.body.appendChild(screenshotMenu);

  const pagePickMenuItem = screenshotMenu.querySelector('[data-action="page-pick"]');
  const pagePickMenuLabel = pagePickMenuItem?.querySelector('.chat-list-item-title') || null;
  const refreshPagePickMenuState = () => {
    const hostPickFn = resolveHostPagePickFn();
    applyPagePickMenuVisibility({
      item: pagePickMenuItem,
      label: pagePickMenuLabel,
      enabled: typeof hostPickFn === 'function',
      enabledLabel: t('sendBar.pickPageElement'),
    });
  };
  const chromeMenuItem = screenshotMenu.querySelector('[data-action="chrome"]');
  const chromeMenuLabel = chromeMenuItem?.querySelector('.chat-list-item-title') || null;
  const refreshChromeCaptureMenuState = () => {
    if (!chromeMenuItem || !chromeMenuLabel) return;
    const availability = resolveChromeCaptureAvailability();
    chromeMenuItem.classList.toggle('is-disabled', !availability.enabled);
    chromeMenuItem.setAttribute('aria-disabled', availability.enabled ? 'false' : 'true');
    if (availability.hasHostCapture) {
      chromeMenuLabel.textContent = t('sendBar.hostScreen');
      return;
    }
    const suffix = availability.enabled
      ? ''
      : (isMobileLikeDevice() ? t('sendBar.desktopOnly') : t('sendBar.unavailable'));
    chromeMenuLabel.textContent = t('sendBar.chromeScreen') + (suffix ? ' (' + suffix + ')' : '');
  };

  const clipboardMenuItem = screenshotMenu.querySelector('[data-action="clipboard"]');
  const clipboardMenuLabel = clipboardMenuItem?.querySelector('.chat-list-item-title') || null;
  const setClipboardMenuState = (enabled, suffix = '') => {
    if (!clipboardMenuItem || !clipboardMenuLabel) return;
    clipboardMenuItem.classList.toggle('is-disabled', !enabled);
    clipboardMenuItem.setAttribute('aria-disabled', enabled ? 'false' : 'true');
    clipboardMenuLabel.textContent = t('sendBar.clipboardPaste') + (suffix ? ' (' + suffix + ')' : '');
  };

  const refreshClipboardMenuState = async () => {
    if (getMobileBridge()?.clipboardImages) {
      setClipboardMenuState(true);
      return;
    }
    if (!navigator?.clipboard?.read) {
      setClipboardMenuState(false, t('sendBar.unavailable'));
      return;
    }
    try {
      const items = await navigator.clipboard.read();
      const hasImage = Array.isArray(items)
        && items.some((item) => Array.isArray(item.types) && item.types.some((type) => type.startsWith('image/')));
      setClipboardMenuState(hasImage, hasImage ? '' : t('sendBar.clipboardEmpty'));
    } catch {
      // Missing clipboard permission: keep the item enabled; click handler shows a modal fallback.
      setClipboardMenuState(true);
    }
  };

  const handleScreenshotMenuAction = async (action) => {
    screenshotMenuApi.close();
    if (action === 'page-pick') {
      const hostPickFn = resolveHostPagePickFn();
      if (typeof hostPickFn !== 'function') {
        showScreenshotError({
          error: t('sendBar.pickPageElementWidgetOnly'),
        });
        return;
      }
      setAttachLoading(true);
      try {
        const context = await hostPickFn();
        const labelFn = typeof getHostPagePickLabel === 'function'
          ? getHostPagePickLabel
          : () => t('sendBar.pickPageElement');
        if (typeof setPageSelectionAttachment === 'function') {
          setPageSelectionAttachment(labelFn(context), context);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error || '');
        if (!/cancel/i.test(message)) {
          showScreenshotError({ error: message || t('sendBar.pickPageElementFailed') });
        }
      } finally {
        setAttachLoading(false);
      }
      return;
    }
    if (action === 'file') {
      screenshotInput.click();
      return;
    }
    if (action === 'camera') {
      cameraInput.click();
      return;
    }
    if (action === 'clipboard') {
      await uploadAndHandle(() => captureClipboardScreenshot(uploadScreenshot));
      return;
    }
    if (action !== 'chrome') return;
    const availability = resolveChromeCaptureAvailability();
    if (!availability.enabled) {
      showScreenshotError({
        error: isMobileLikeDevice()
          ? t('sendBar.chromeCaptureDesktopOnly')
          : t('sendBar.screenCaptureUnsupported'),
        debug: buildCaptureDebugInfo({
          reason: 'chrome-capture-unavailable',
          hasHostCapture: availability.hasHostCapture,
          hasDisplayCapture: availability.hasDisplayCapture,
          isMobileLike: isMobileLikeDevice(),
        }),
      });
      return;
    }
    if (typeof availability.hostCaptureFn === 'function') {
      await uploadAndHandle(async () => {
        const result = await availability.hostCaptureFn();
        if (!result.ok || !result.file) return result;
        const upload = await uploadScreenshot(result.file);
        return { ...upload, file: result.file };
      });
      return;
    }
    await uploadAndHandle(() => captureChromeScreenshot(uploadScreenshot));
  };

  const bindScreenshotMenuItem = (el) => {
    if (!el || el.dataset.bound === '1') return;
    el.dataset.bound = '1';
    el.addEventListener('click', async () => {
      if (el.classList.contains('is-disabled')) return;
      const action = el.getAttribute('data-action');
      await handleScreenshotMenuAction(action);
    });
  };

  const ensureCameraMenuItem = () => {
    if (screenshotMenu.querySelector('[data-action="camera"]')) return;
    const fileItem = screenshotMenu.querySelector('[data-action="file"]');
    if (!fileItem) return;
    const cameraItem = document.createElement('li');
    cameraItem.className = 'chat-list-item send-keys-screenshot-menu-item';
    cameraItem.setAttribute('role', 'menuitem');
    cameraItem.setAttribute('data-action', 'camera');
    cameraItem.innerHTML =
      '<span class="mdi mdi-camera" aria-hidden="true"></span>' +
      '<span class="chat-list-item-title">' + escapeHtml(t('sendBar.takePhoto')) + '</span>';
    fileItem.insertAdjacentElement('afterend', cameraItem);
    bindScreenshotMenuItem(cameraItem);
  };

  const screenshotMenuApi = initDropdown({
    triggerEl: attachBtn,
    floatingEl: screenshotMenu,
    compact: true,
    placement: 'top-end',
    matchTriggerWidth: false,
    offsetPx: 6,
    viewportPadding: 8,
    minWidthPx: 180,
    maxHeightPx: 320,
    onOpen: () => {
      ensureCameraMenuItem();
      // Without `media` the capture input would only open the same picker as "attach file".
      const camera = /** @type {HTMLElement | null} */ (screenshotMenu.querySelector('[data-action="camera"]'));
      if (camera) camera.style.display = getMobileBridge()?.supports('media') === false ? 'none' : '';
      refreshPagePickMenuState();
      refreshChromeCaptureMenuState();
      refreshClipboardMenuState().catch(() => {});
    },
  });

  attachBtn.addEventListener('click', () => screenshotMenuApi.toggle());

  if (typeof window !== 'undefined') {
    window.addEventListener('cr-widget-connected', () => {
      refreshChromeCaptureMenuState();
      refreshPagePickMenuState();
    });
  }
  refreshChromeCaptureMenuState();
  refreshPagePickMenuState();

  const handleImageInputChange = async (inputEl) => {
    const files = inputEl.files ? Array.from(inputEl.files) : [];
    inputEl.value = '';
    if (files.length === 0) return;
    const uploads = files.map((file) => {
      if (file.type.startsWith('video/') && uploadVideo) {
        return uploadAndHandle(async () => {
          const result = await uploadVideo(file);
          return { ...result, file };
        }, { previewUrl: URL.createObjectURL(file), name: file.name, kind: 'video', file });
      }
      const previewUrl = file.type.startsWith('image/') ? URL.createObjectURL(file) : '';
      return uploadAndHandle(async () => {
        const result = await (file.type.startsWith('image/') ? uploadScreenshot(file) : uploadFile(file));
        return { ...result, file };
      }, { previewUrl, name: file.name, kind: file.type.startsWith('image/') ? 'image' : 'file', file });
    });
    await Promise.all(uploads);
  };

  screenshotInput.addEventListener('change', () => {
    void handleImageInputChange(screenshotInput);
  });

  cameraInput.addEventListener('change', () => {
    void handleImageInputChange(cameraInput);
  });

  screenshotMenu.querySelectorAll('.send-keys-screenshot-menu-item').forEach((el) => {
    bindScreenshotMenuItem(el);
  });
  ensureCameraMenuItem();

  const onPaste = async (e) => {
    const el = getInputElement();
    if (!el) return;
    if (e.target !== el && !el.contains(e.target)) return;
    const files = e.clipboardData && e.clipboardData.files;
    if (!files || files.length === 0) return;
    const pastedFiles = Array.from(files).filter((f) => f instanceof File);
    if (pastedFiles.length === 0) return;
    e.preventDefault();
    pastedFiles.forEach((file) => {
      if (file.type.startsWith('image/')) void rememberClipboardImage(file);
    });
    await Promise.all(pastedFiles.map((file) => {
      if (file.type.startsWith('video/') && uploadVideo) {
        return uploadAndHandle(async () => {
          const result = await uploadVideo(file);
          return { ...result, file };
        }, { previewUrl: URL.createObjectURL(file), name: file.name, kind: 'video', file });
      }
      const isImage = file.type.startsWith('image/');
      const previewUrl = isImage ? URL.createObjectURL(file) : '';
      return uploadAndHandle(async () => {
        const result = await (isImage ? uploadScreenshot(file) : uploadFile(file));
        return { ...result, file };
      }, { previewUrl, name: file.name, kind: isImage ? 'image' : 'file', file });
    }));
  };
  document.addEventListener('paste', onPaste);

  const clipboardSuggestion = clipboardSuggestionHost
    ? createSendBarClipboardSuggestion({
      host: clipboardSuggestionHost,
      root,
      getInputElement,
      onLayoutChange: () => { if (typeof onContextLayoutChange === 'function') onContextLayoutChange(); },
      onAccept: (file) => {
        void uploadAndHandle(async () => {
          const result = await uploadScreenshot(file);
          return { ...result, file };
        }, { previewUrl: URL.createObjectURL(file), name: file.name, kind: 'image', file });
      },
    })
    : null;

  return {
    destroy() {
      document.removeEventListener('paste', onPaste);
      clipboardSuggestion?.destroy();
    },
  };
}

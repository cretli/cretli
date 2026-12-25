/**
 * New-chat modal: optional first message, attachments and the "open chat" switch.
 *
 * With the switch off the chat is created and its first turn starts server-side,
 * so the user stays in the current view while the new chat works in the background.
 */
import * as api from '../../../core/api/index.js';
import { t } from '../../../i18n/index.js';
import { crAlert } from '../../../lib/crDialogs.js';
import { initDropdown } from '../../../lib/dropdown.js';
import { withVoiceDictationMarker } from '../../../../lib/voice-dictation-marker.js';
import { createDictationMark } from '../../sendBar/sendBarDictationMark.js';
import { canCaptureScreen, captureClipboardImageFile, captureScreenImageFile } from '../../sendBar/sendBarCapture.js';
import { createSendBarMedia } from '../../sendBar/sendBarMedia.js';
import { classifyFile } from '../../../lib/filePreview/fileTypes.js';
import { filePathToUploadRef, openSdkImageLightbox } from '../history/services/inlineImages.js';
import { createSendBarClipboardSuggestion, rememberClipboardImage, runClipboardSuggestionCheck } from '../../sendBar/sendBarClipboardSuggestion.js';
import {
  deleteNewChatDraftFile,
  loadNewChatDraftFile,
  readNewChatDraft,
  saveNewChatDraftFile,
  writeNewChatDraft,
} from '../newChatDraft.js';
import { newChatModalState } from '../state/newChatModalState.js';

const OPEN_PREF_KEY = 'cretli.newChat.openAfterCreate';

/**
 * Attachments of the saved draft; they outlive the dialog until the chat is created.
 * An entry with neither `path` nor `uploading` failed to upload and can be retried.
 * @type {Array<{ key: string, name: string, kind: 'image'|'video'|'file', path: string, uploading: boolean, previewUrl: string, file: File | null, fingerprint: string }>}
 */
let attachments = [];
/** True while the dialog shows the draft (plain new chat); other flows must not overwrite it. */
let draftActive = false;
let wired = false;
/** @type {ReturnType<typeof createSendBarMedia> | null} */
let dictation = null;
/** @type {ReturnType<typeof createDictationMark> | null} */
let dictationMark = null;

function el(id) {
  return document.getElementById(id);
}

function readOpenPreference() {
  try {
    return localStorage.getItem(OPEN_PREF_KEY) !== '0';
  } catch {
    return true;
  }
}

function writeOpenPreference(open) {
  try {
    localStorage.setItem(OPEN_PREF_KEY, open ? '1' : '0');
  } catch {
    // Preference is optional.
  }
}

function setOpenSwitch(open) {
  const toggle = el('chat-new-open-toggle');
  if (toggle) toggle.setAttribute('aria-checked', open ? 'true' : 'false');
  syncCreateLabel();
}

/** @returns {boolean} */
export function readNewChatOpenAfterCreate() {
  const row = el('chat-new-message-row');
  if (!(row instanceof HTMLElement) || row.hidden) return true;
  return el('chat-new-open-toggle')?.getAttribute('aria-checked') !== 'false';
}

function syncCreateLabel() {
  const btn = el('chat-new-create');
  if (!(btn instanceof HTMLElement) || btn.dataset.originalLabel !== undefined) return;
  const row = el('chat-new-message-row');
  if (!(row instanceof HTMLElement) || row.hidden) return;
  const background = !readNewChatOpenAfterCreate();
  const openLabel = (newChatModalState.todoAgentModalSubmit && newChatModalState.todoAgentModalSubmitLabel)
    || t('chat.create');
  btn.textContent = background ? t('chat.newCreateBackground') : openLabel;
}

/** Persist what the dialog holds right now. No-op outside a plain new chat. */
export function saveNewChatDraft() {
  if (!draftActive) return;
  const input = el('chat-new-message-input');
  const title = el('chat-new-title-input');
  writeNewChatDraft({
    text: input instanceof HTMLTextAreaElement ? input.value : '',
    title: title instanceof HTMLInputElement ? title.value : '',
    attachments,
  });
}

function forgetAttachment(item) {
  if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
  void deleteNewChatDraftFile(item.key);
}

function renderAttachments() {
  const host = el('chat-new-attachments');
  if (!(host instanceof HTMLElement)) return;
  host.replaceChildren();
  host.hidden = !draftActive || attachments.length === 0;
  for (const item of attachments) {
    const failed = !item.uploading && !item.path;
    const chip = document.createElement('div');
    chip.className = 'chat-new-attachment';
    if (item.uploading) chip.classList.add('is-uploading');
    const imageSrc = item.previewUrl || filePathToUploadRef(item.path)?.href || '';
    if (item.kind === 'image' && imageSrc) {
      const img = document.createElement('img');
      img.src = imageSrc;
      img.alt = '';
      chip.append(img);
    } else {
      const icon = document.createElement('span');
      const iconName = item.kind === 'video' ? 'mdi-video-outline' : classifyFile(item.name || item.path).icon;
      icon.className = `mdi ${iconName}`;
      icon.setAttribute('aria-hidden', 'true');
      chip.append(icon);
    }
    const name = document.createElement('span');
    name.className = 'chat-new-attachment-name';
    name.textContent = item.uploading ? t('chat.newAttachUploading') : item.name;
    chip.append(name);

    if (failed && item.file) {
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'chat-new-attachment-remove chat-new-attachment-retry';
      retry.setAttribute('aria-label', t('chat.newAttachRetry'));
      retry.title = t('chat.newAttachRetry');
      const retryIcon = document.createElement('span');
      retryIcon.className = 'mdi mdi-refresh';
      retryIcon.setAttribute('aria-hidden', 'true');
      retry.append(retryIcon);
      retry.addEventListener('click', (event) => {
        event.stopPropagation();
        void uploadAttachment(item);
      });
      chip.append(retry);
    }

    const canPreview = item.kind === 'image'
      ? Boolean(item.previewUrl || item.path)
      : Boolean(item.file instanceof File || item.path);
    if (canPreview) {
      const openPreview = () => {
        if (item.kind === 'image') {
          const upload = filePathToUploadRef(item.path);
          openSdkImageLightbox(item.previewUrl || upload?.href || '', item.name || '');
          return;
        }
        const upload = filePathToUploadRef(item.path);
        void import('../../../lib/filePreview/filePreviewModal.js').then(({ openUploadedFilePreview }) => {
          void openUploadedFilePreview({
            file: item.file || null,
            href: upload?.href || '',
            filename: upload?.filename || item.name || '',
            source: item.path || item.name || '',
            name: item.name || '',
            onOpenImage: openSdkImageLightbox,
          });
        });
      };
      chip.classList.add('is-previewable');
      chip.tabIndex = 0;
      chip.setAttribute('role', 'button');
      chip.title = t('filePreview.openFileOf', { name: item.name || '' });
      chip.setAttribute('aria-label', t('filePreview.openFileOf', { name: item.name || '' }));
      chip.addEventListener('click', (event) => {
        if (event.target instanceof Element && event.target.closest('.chat-new-attachment-remove')) return;
        openPreview();
      });
      chip.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        if (event.target instanceof Element && event.target.closest('.chat-new-attachment-remove')) return;
        event.preventDefault();
        openPreview();
      });
    }

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'chat-new-attachment-remove';
    remove.setAttribute('aria-label', t('chat.newAttachRemove'));
    remove.title = t('chat.newAttachRemove');
    const removeIcon = document.createElement('span');
    removeIcon.className = 'mdi mdi-close';
    removeIcon.setAttribute('aria-hidden', 'true');
    remove.append(removeIcon);
    remove.addEventListener('click', (event) => {
      event.stopPropagation();
      forgetAttachment(item);
      attachments = attachments.filter((entry) => entry.key !== item.key);
      saveNewChatDraft();
      renderAttachments();
    });
    chip.append(remove);
    host.append(chip);
  }
}

/**
 * @param {File[]} files
 */
/**
 * Content fingerprint used to drop duplicate attachments (the same shot arriving several
 * times from one paste, e.g. a multi-image clipboard from a screenshot app).
 * @param {File} file
 * @returns {Promise<string>}
 */
async function fileFingerprint(file) {
  const base = `${file.type}:${file.size}`;
  try {
    const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
    return `${base}:${Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')}`;
  } catch {
    return `${base}:${file.name}:${file.lastModified}`;
  }
}

async function addFiles(incoming) {
  const prints = await Promise.all(incoming.map(fileFingerprint));
  const seen = new Set(attachments.map((item) => item.fingerprint).filter(Boolean));
  /** @type {Map<File, string>} */
  const fresh = new Map();
  incoming.forEach((file, i) => {
    if (seen.has(prints[i])) return;
    seen.add(prints[i]);
    fresh.set(file, prints[i]);
  });
  const added = Array.from(fresh.keys(), (file) => {
    /** @type {'image' | 'video' | 'file'} */
    const kind = file.type.startsWith('image/') ? 'image' : file.type.startsWith('video/') ? 'video' : 'file';
    const item = {
      key: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
      name: file.name || kind,
      kind,
      path: '',
      uploading: false,
      previewUrl: kind === 'image' ? URL.createObjectURL(file) : '',
      file,
      fingerprint: fresh.get(file) || '',
    };
    attachments.push(item);
    void saveNewChatDraftFile(item.key, file);
    return item;
  });
  saveNewChatDraft();
  await Promise.all(added.map((item) => uploadAttachment(item)));
}

/**
 * A failed upload keeps the chip and the stored file, so a server outage loses nothing.
 *
 * @param {(typeof attachments)[number]} item
 * @param {{ quiet?: boolean }} [options] `quiet` skips the alert for automatic retries
 */
async function uploadAttachment(item, { quiet = false } = {}) {
  const { file } = item;
  if (!file || item.uploading || item.path) return;
  item.uploading = true;
  renderAttachments();
  try {
    const result = item.kind === 'image'
      ? await api.uploadScreenshot(file)
      : item.kind === 'video'
        ? await api.uploadVideo(file)
        : await api.uploadFile(file);
    if (!result?.ok || !result.path) throw new Error(result?.error || t('chat.unknownError'));
    item.path = String(result.path);
    // The server has the file now; the local copy is no longer needed.
    void deleteNewChatDraftFile(item.key);
  } catch (err) {
    if (!quiet) void crAlert(t('chat.newAttachFailed', { detail: err?.message || String(err) }));
  }
  item.uploading = false;
  // The dialog may have been closed or reopened meanwhile; persist only a still listed item.
  if (!attachments.includes(item)) return;
  if (draftActive) saveNewChatDraft();
  else if (item.path) {
    const draft = readNewChatDraft();
    const stored = draft.attachments.find((entry) => entry.key === item.key);
    if (stored) {
      stored.path = item.path;
      writeNewChatDraft(draft);
    }
  }
  renderAttachments();
}

/** Put the saved draft back into the dialog and retry uploads that never succeeded. */
function restoreDraft() {
  const draft = readNewChatDraft();
  const input = el('chat-new-message-input');
  if (input instanceof HTMLTextAreaElement) input.value = draft.text;
  const title = el('chat-new-title-input');
  if (title instanceof HTMLInputElement && draft.title) title.value = draft.title;
  // Entries already in memory are reused, so an upload still running keeps its item.
  const live = new Map(attachments.map((item) => [item.key, item]));
  attachments = draft.attachments.map((entry) => live.get(entry.key)
    || { ...entry, uploading: false, previewUrl: '', file: null });
  renderAttachments();
  for (const item of attachments) {
    if (item.path || item.uploading) continue;
    if (item.file) {
      void uploadAttachment(item, { quiet: true });
      continue;
    }
    void loadNewChatDraftFile(item.key).then((file) => {
      if (!file || !attachments.includes(item)) return;
      item.file = file;
      if (item.kind === 'image') item.previewUrl = URL.createObjectURL(file);
      renderAttachments();
      void uploadAttachment(item, { quiet: true });
    });
  }
}

/** Same "paste the clipboard image?" card as the chat send bar, under the message field. */
function wireClipboardSuggestion() {
  const row = el('chat-new-message-row');
  const attachmentsHost = el('chat-new-attachments');
  if (!(row instanceof HTMLElement) || !(attachmentsHost instanceof HTMLElement)) return;
  const host = document.createElement('div');
  host.className = 'chat-new-clipboard-suggestion';
  host.hidden = true;
  attachmentsHost.before(host);
  createSendBarClipboardSuggestion({
    host,
    root: row,
    getInputElement: () => {
      const input = el('chat-new-message-input');
      return input instanceof HTMLTextAreaElement && !row.hidden ? input : null;
    },
    onAccept: (file) => { void addFiles([file]); },
    priority: 1,
  });
}

/** Same attach options as the chat send bar paperclip (file, photo, screen, clipboard). */
function wireAttachMenu(fileInput, cameraInput) {
  const attachBtn = el('chat-new-attach');
  if (!(attachBtn instanceof HTMLElement)) return;
  /** @param {string} action @param {string} icon @param {string} label */
  const item = (action, icon, label) => {
    const li = document.createElement('li');
    li.className = 'chat-list-item send-keys-screenshot-menu-item';
    li.setAttribute('role', 'menuitem');
    li.dataset.action = action;
    const glyph = document.createElement('span');
    glyph.className = `mdi ${icon}`;
    glyph.setAttribute('aria-hidden', 'true');
    const title = document.createElement('span');
    title.className = 'chat-list-item-title';
    title.textContent = label;
    li.append(glyph, title);
    return li;
  };
  const list = document.createElement('ul');
  list.className = 'chat-list-items send-keys-screenshot-menu-items';
  list.setAttribute('role', 'menu');
  list.append(
    item('file', 'mdi-image-plus', t('sendBar.attachFile')),
    item('camera', 'mdi-camera', t('sendBar.takePhoto')),
    item('screen', 'mdi-google-chrome', t('sendBar.chromeScreen')),
    item('clipboard', 'mdi-content-paste', t('sendBar.clipboardPaste')),
  );
  const panel = document.createElement('div');
  panel.className = 'chat-list-panel send-keys-screenshot-menu-panel';
  panel.append(list);
  const menu = document.createElement('div');
  menu.className = 'chat-list-modal send-keys-screenshot-menu chat-new-attach-menu';
  menu.hidden = true;
  menu.append(panel);
  document.body.appendChild(menu);

  const screenItem = menu.querySelector('[data-action="screen"]');
  const syncScreenItem = () => {
    if (!(screenItem instanceof HTMLElement)) return;
    const enabled = canCaptureScreen();
    screenItem.classList.toggle('is-disabled', !enabled);
    screenItem.setAttribute('aria-disabled', enabled ? 'false' : 'true');
    const title = screenItem.querySelector('.chat-list-item-title');
    if (title) title.textContent = t('sendBar.chromeScreen') + (enabled ? '' : ` (${t('sendBar.desktopOnly')})`);
  };

  const menuApi = initDropdown({
    triggerEl: attachBtn,
    floatingEl: menu,
    compact: true,
    placement: 'top-start',
    matchTriggerWidth: false,
    offsetPx: 6,
    viewportPadding: 8,
    minWidthPx: 180,
    maxHeightPx: 320,
    onOpen: syncScreenItem,
  });
  attachBtn.addEventListener('click', () => menuApi.toggle());

  const captureInto = async (capture) => {
    const result = await capture();
    if (result?.ok && result.file) {
      void addFiles([result.file]);
      return;
    }
    if (result?.error) void crAlert(result.error);
  };

  menu.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target.closest('[data-action]') : null;
    if (!(target instanceof HTMLElement) || target.classList.contains('is-disabled')) return;
    menuApi.close();
    const action = target.dataset.action;
    if (action === 'file' && fileInput instanceof HTMLInputElement) fileInput.click();
    else if (action === 'camera') cameraInput.click();
    else if (action === 'screen') void captureInto(captureScreenImageFile);
    else if (action === 'clipboard') void captureInto(captureClipboardImageFile);
  });
}

/** Same dictation as the chat send bar mic (Web Speech, server fallback, Crejt voice). */
function wireDictation() {
  const micBtn = el('chat-new-mic');
  const row = el('chat-new-message-row');
  if (!(micBtn instanceof HTMLButtonElement) || !(row instanceof HTMLElement)) return;
  const getInputElement = () => {
    const input = el('chat-new-message-input');
    return input instanceof HTMLTextAreaElement ? input : null;
  };
  const markHost = document.createElement('div');
  markHost.className = 'chat-new-dictation-mark';
  el('chat-new-attachments')?.before(markHost);
  dictationMark = createDictationMark({ host: markHost, getInputElement, draftId: 'new-chat' });
  getInputElement()?.addEventListener('input', () => dictationMark?.sync());
  dictation = createSendBarMedia({
    root: row,
    micBtn,
    getInputElement,
    onDictated: () => dictationMark?.mark(),
  });
}

/** Stop a running dictation (modal closed or submitted). */
export function stopNewChatDictation() {
  dictation?.stopDictation();
}

/**
 * Reveal a collapsed optional field and hide the button that revealed it.
 * @param {'name' | 'location'} which
 * @param {{ focus?: boolean }} [options]
 */
function revealOptionalField(which, { focus = false } = {}) {
  const row = el(which === 'name' ? 'chat-new-title-row' : 'chat-new-folder-row');
  const button = el(which === 'name' ? 'chat-new-name-toggle' : 'chat-new-location-toggle');
  if (row instanceof HTMLElement) row.hidden = false;
  if (button instanceof HTMLElement) button.hidden = true;
  syncNewChatWorkspaceHeading();
  if (!focus) return;
  if (which === 'name') {
    el('chat-new-title-input')?.focus();
    return;
  }
  const picker = /** @type {any} */ (el('chat-new-location'));
  const trigger = picker?.shadowRoot?.querySelector('.trigger');
  if (trigger instanceof HTMLElement) trigger.focus();
}

function wireRevealButtons() {
  el('chat-new-name-toggle')?.addEventListener('click', () => revealOptionalField('name', { focus: true }));
  el('chat-new-location-toggle')?.addEventListener('click', () => revealOptionalField('location', { focus: true }));
}

/** The folder picker has its own label even when the project is fixed. */
export function syncNewChatWorkspaceHeading() {
  const project = el('chat-new-project');
  if (project) project.hidden = el('chat-new-workspace-row')?.hidden !== false;
}

/**
 * Collapse the rarely used name and folder/worktree fields of a plain new chat behind
 * small buttons in the message tools row. Flows that do not use name or location at all
 * (such as plan review, code review, or fixed-target agent pickers) hide those fields
 * completely.
 *
 * @param {{
 *   collapsible: boolean,
 *   showName?: boolean,
 *   showLocation?: boolean,
 *   hideName?: boolean,
 *   hideLocation?: boolean,
 * }} options
 *   `showName` / `showLocation` keep a collapsible field open because it already holds a non-default value;
 *   `hideName` / `hideLocation` omit a field that the current flow does not use
 */
export function syncNewChatOptionalFields({
  collapsible,
  showName = false,
  showLocation = false,
  hideName = false,
  hideLocation = false,
}) {
  const nameRow = el('chat-new-title-row');
  const folderRow = el('chat-new-folder-row');
  const nameButton = el('chat-new-name-toggle');
  const locationButton = el('chat-new-location-toggle');
  const nameCollapsed = !hideName && collapsible && !showName;
  const locationCollapsed = !hideLocation && collapsible && !showLocation;
  if (nameRow instanceof HTMLElement) nameRow.hidden = hideName || nameCollapsed;
  if (nameButton instanceof HTMLElement) nameButton.hidden = hideName || !nameCollapsed;
  if (folderRow instanceof HTMLElement) folderRow.hidden = hideLocation || locationCollapsed;
  if (locationButton instanceof HTMLElement) locationButton.hidden = hideLocation || !locationCollapsed;
  syncNewChatWorkspaceHeading();
}

function wire() {
  if (wired) return;
  wired = true;
  const fileInput = el('chat-new-attach-input');
  const cameraInput = document.createElement('input');
  cameraInput.type = 'file';
  cameraInput.accept = 'image/*';
  cameraInput.setAttribute('capture', 'environment');
  cameraInput.hidden = true;
  fileInput?.after(cameraInput);
  for (const input of [fileInput, cameraInput]) {
    if (!(input instanceof HTMLInputElement)) continue;
    input.addEventListener('change', () => {
      const files = input.files ? Array.from(input.files) : [];
      input.value = '';
      if (files.length) void addFiles(files);
    });
  }
  wireAttachMenu(fileInput, cameraInput);
  el('chat-new-message-input')?.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    const form = el('chat-new-form');
    if (form instanceof HTMLFormElement) form.requestSubmit();
  });
  el('chat-new-message-input')?.addEventListener('paste', (event) => {
    const items = Array.from(event.clipboardData?.items || []);
    const files = items
      .filter((entry) => entry.kind === 'file')
      .map((entry) => entry.getAsFile())
      .filter((file) => file instanceof File);
    if (!files.length) return;
    event.preventDefault();
    files.forEach((file) => {
      if (file.type.startsWith('image/')) void rememberClipboardImage(file);
    });
    void addFiles(files);
  });
  for (const id of ['chat-new-message-input', 'chat-new-title-input']) {
    el(id)?.addEventListener('input', saveNewChatDraft);
  }
  // Dictation writes the field without input events, and a mobile tab may be killed unseen.
  window.addEventListener('pagehide', saveNewChatDraft);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') saveNewChatDraft();
  });
  wireClipboardSuggestion();
  wireDictation();
  wireRevealButtons();
  const toggle = el('chat-new-open-toggle');
  toggle?.addEventListener('click', () => {
    const open = !readNewChatOpenAfterCreate();
    setOpenSwitch(open);
    writeOpenPreference(open);
  });
  // The visible text is part of the switch hit area (larger touch target on mobile).
  el('chat-new-open-label')?.addEventListener('click', () => toggle?.click());
}

/**
 * Reset the first-message section when the modal opens.
 * @param {boolean} visible false for fork/monitor/plan/todo-agent flows
 * @param {boolean} [switchOnly] show just the "open chat" switch (todo-agent start: the prompt is built server-side)
 */
export function resetNewChatFirstMessage(visible, switchOnly = false) {
  wire();
  stopNewChatDictation();
  draftActive = false;
  const row = el('chat-new-message-row');
  if (row instanceof HTMLElement) row.hidden = !visible && !switchOnly;
  for (const node of row?.querySelectorAll?.('label, textarea, #chat-new-attachments, .chat-new-message-tools-start') || []) {
    if (node instanceof HTMLElement && node.id !== 'chat-new-attachments') node.hidden = switchOnly;
  }
  const input = el('chat-new-message-input');
  if (input instanceof HTMLTextAreaElement) input.value = '';
  draftActive = visible;
  dictationMark?.suspend();
  if (visible) restoreDraft();
  else renderAttachments();
  if (visible) dictationMark?.restore();
  // Hidden flows keep the label applyNewChatModalForkLabels already set.
  setOpenSwitch(readOpenPreference());
  // Offer a fresh clipboard image as soon as the dialog is on screen.
  if (visible) setTimeout(() => { void runClipboardSuggestionCheck({ force: true, trigger: 'new-chat-open' }); }, 150);
}

/** @returns {boolean} */
export function hasUploadingNewChatAttachments() {
  return draftActive && attachments.some((item) => item.uploading);
}

/** @returns {boolean} true when an attachment never reached the server */
export function hasFailedNewChatAttachments() {
  return draftActive && attachments.some((item) => !item.uploading && !item.path);
}

/**
 * First message as sent to the agent (text + attachment references) and as displayed.
 * @returns {{ prompt: string, displayText: string }}
 */
export function readNewChatFirstMessage() {
  const row = el('chat-new-message-row');
  if (!(row instanceof HTMLElement) || row.hidden) return { prompt: '', displayText: '' };
  // Submitting ends dictation; the field already holds the live transcript.
  stopNewChatDictation();
  const input = el('chat-new-message-input');
  const value = input instanceof HTMLTextAreaElement ? input.value : '';
  const draft = dictationMark?.read(value) ?? { text: value, dictated: false };
  const text = draft.dictated ? withVoiceDictationMarker(draft.text.trim()) : draft.text.trim();
  const suffix = (draftActive ? attachments : [])
    .filter((item) => item.path)
    .map((item) => (item.kind === 'video' ? '[Video: ' : item.kind === 'file' ? '[File: ' : '[Screenshot: ') + item.path + ']')
    .join('\n');
  const prompt = suffix ? (text ? `${text}\n` : '') + suffix : text;
  return { prompt: prompt.trim(), displayText: prompt.trim() };
}

/**
 * Files the server never received, at this moment. Taken at submit time, so a later
 * edit or a reopened dialog does not change what travels with the message.
 */
export function readUnsentNewChatAttachments() {
  return draftActive ? attachments.filter((entry) => !entry.path) : [];
}

/**
 * Files the server never received, for the durable outbox to store. Each gets the
 * ID that stands for it in the message.
 * The dialog keeps no trace of it, so a failed store leaves nothing behind; null when a saved file can no longer be read.
 *
 * @param {ReturnType<typeof readUnsentNewChatAttachments>} items
 * @returns {Promise<Array<{ attachmentId: string, blob: File, name: string }> | null>}
 */
export async function prepareNewChatOutboxFiles(items) {
  const files = [];
  for (const item of items) {
    const blob = item.file || await loadNewChatDraftFile(item.key);
    if (!blob) return null;
    files.push({ attachmentId: crypto.randomUUID(), blob, name: item.name || 'file' });
  }
  return files;
}

/** Only release the exact draft submitted, even if the request finishes after another edit. */
export function captureNewChatDraft() {
  const snapshot = () => JSON.stringify([
    el('chat-new-message-input')?.value, el('chat-new-title-input')?.value,
    attachments.map(item => [item.key, item.path]),
  ]);
  saveNewChatDraft();
  const submitted = snapshot();
  return () => {
    if (draftActive && snapshot() === submitted) clearNewChatFirstMessage();
  };
}

function clearNewChatFirstMessage() {
  attachments.forEach(forgetAttachment);
  attachments = [];
  renderAttachments();
  const input = el('chat-new-message-input');
  if (input instanceof HTMLTextAreaElement) input.value = '';
  writeNewChatDraft({ text: '', title: '', attachments: [] });
  // Closing the dialog right after must not save the name field back.
  draftActive = false;
}

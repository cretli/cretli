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
import { canCaptureScreen, captureClipboardImageFile, captureScreenImageFile, createSendBarMedia } from '../../sendBar/sendBarMedia.js';
import { classifyFile } from '../../../lib/filePreview/fileTypes.js';
import { filePathToUploadRef, openSdkImageLightbox } from '../history/services/inlineImages.js';
import { createSendBarClipboardSuggestion, rememberClipboardImage, runClipboardSuggestionCheck } from '../../sendBar/sendBarClipboardSuggestion.js';

const OPEN_PREF_KEY = 'cretli.newChat.openAfterCreate';

/** @type {Array<{ id: number, name: string, kind: 'image'|'video'|'file', path: string, uploading: boolean, previewUrl: string, file: File | null }>} */
let attachments = [];
let nextAttachmentId = 1;
let wired = false;
/** @type {ReturnType<typeof createSendBarMedia> | null} */
let dictation = null;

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
  btn.textContent = background ? t('chat.newCreateBackground') : t('chat.create');
}

function revokePreviews() {
  for (const item of attachments) {
    if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
  }
}

function renderAttachments() {
  const host = el('chat-new-attachments');
  if (!(host instanceof HTMLElement)) return;
  host.replaceChildren();
  host.hidden = attachments.length === 0;
  for (const item of attachments) {
    const chip = document.createElement('div');
    chip.className = 'chat-new-attachment';
    if (item.uploading) chip.classList.add('is-uploading');
    if (item.kind === 'image' && item.previewUrl) {
      const img = document.createElement('img');
      img.src = item.previewUrl;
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
      if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      attachments = attachments.filter((entry) => entry.id !== item.id);
      renderAttachments();
    });
    chip.append(remove);
    host.append(chip);
  }
}

/**
 * @param {File[]} files
 */
async function addFiles(files) {
  const uploads = files.map(async (file) => {
    /** @type {'image' | 'video' | 'file'} */
    const kind = file.type.startsWith('image/') ? 'image' : file.type.startsWith('video/') ? 'video' : 'file';
    const item = {
      id: nextAttachmentId++,
      name: file.name || kind,
      kind,
      path: '',
      uploading: true,
      previewUrl: kind === 'image' ? URL.createObjectURL(file) : '',
      file,
    };
    attachments.push(item);
    renderAttachments();
    try {
      const result = kind === 'image'
        ? await api.uploadScreenshot(file)
        : kind === 'video'
          ? await api.uploadVideo(file)
          : await api.uploadFile(file);
      if (!result?.ok || !result.path) throw new Error(result?.error || t('chat.unknownError'));
      item.path = String(result.path);
      item.uploading = false;
    } catch (err) {
      if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      attachments = attachments.filter((entry) => entry.id !== item.id);
      void crAlert(t('chat.newAttachFailed', { detail: err?.message || String(err) }));
    }
    renderAttachments();
  });
  await Promise.all(uploads);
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
  dictation = createSendBarMedia({
    root: row,
    micBtn,
    getInputElement: () => {
      const input = el('chat-new-message-input');
      return input instanceof HTMLTextAreaElement ? input : null;
    },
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

/** The "Workspace" heading only makes sense while one of its rows is on screen. */
export function syncNewChatWorkspaceHeading() {
  const heading = el('chat-new-workspace-heading');
  if (!(heading instanceof HTMLElement)) return;
  const workspaceRow = el('chat-new-workspace-row');
  const folderRow = el('chat-new-folder-row');
  heading.hidden = (workspaceRow instanceof HTMLElement && workspaceRow.hidden)
    && (folderRow instanceof HTMLElement && folderRow.hidden);
}

/**
 * Collapse the rarely used name and folder/worktree fields of a plain new chat behind
 * small buttons in the message tools row. Flows anchored to a source chat or a todo keep
 * every field visible: they have no tools row to reveal them from.
 *
 * @param {{ collapsible: boolean, showName?: boolean, showLocation?: boolean }} options
 *   `showName` / `showLocation` keep a field open because it already holds a non-default value
 */
export function syncNewChatOptionalFields({ collapsible, showName = false, showLocation = false }) {
  const nameRow = el('chat-new-title-row');
  const folderRow = el('chat-new-folder-row');
  const nameButton = el('chat-new-name-toggle');
  const locationButton = el('chat-new-location-toggle');
  const nameCollapsed = collapsible && !showName;
  const locationCollapsed = collapsible && !showLocation;
  if (nameRow instanceof HTMLElement) nameRow.hidden = nameCollapsed;
  if (nameButton instanceof HTMLElement) nameButton.hidden = !nameCollapsed;
  if (folderRow instanceof HTMLElement) folderRow.hidden = locationCollapsed;
  if (locationButton instanceof HTMLElement) locationButton.hidden = !locationCollapsed;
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
  revokePreviews();
  attachments = [];
  renderAttachments();
  const row = el('chat-new-message-row');
  if (row instanceof HTMLElement) row.hidden = !visible && !switchOnly;
  for (const node of row?.querySelectorAll?.('label, textarea, #chat-new-attachments, .chat-new-message-tools-start') || []) {
    if (node instanceof HTMLElement && node.id !== 'chat-new-attachments') node.hidden = switchOnly;
  }
  const input = el('chat-new-message-input');
  if (input instanceof HTMLTextAreaElement) input.value = '';
  // Hidden flows keep the label applyNewChatModalForkLabels already set.
  setOpenSwitch(readOpenPreference());
  // Offer a fresh clipboard image as soon as the dialog is on screen.
  if (visible) setTimeout(() => { void runClipboardSuggestionCheck({ force: true, trigger: 'new-chat-open' }); }, 150);
}

/** @returns {boolean} */
export function hasUploadingNewChatAttachments() {
  return attachments.some((item) => item.uploading);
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
  const text = input instanceof HTMLTextAreaElement ? input.value.trim() : '';
  const suffix = attachments
    .filter((item) => item.path)
    .map((item) => (item.kind === 'video' ? '[Video: ' : item.kind === 'file' ? '[File: ' : '[Screenshot: ') + item.path + ']')
    .join('\n');
  const prompt = suffix ? (text ? `${text}\n` : '') + suffix : text;
  return { prompt: prompt.trim(), displayText: prompt.trim() };
}

/** Drop the composed message after a successful create. */
export function clearNewChatFirstMessage() {
  revokePreviews();
  attachments = [];
  renderAttachments();
  const input = el('chat-new-message-input');
  if (input instanceof HTMLTextAreaElement) input.value = '';
}

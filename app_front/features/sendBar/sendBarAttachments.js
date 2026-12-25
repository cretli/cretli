import { t } from '../../i18n/index.js';
import { classifyFile } from '../../lib/filePreview/fileTypes.js';
import { filePathToUploadRef, openSdkImageLightbox } from '../chat/history/services/inlineImages.js';

/**
 * Replaces the element's content with a decorative Material Design icon (no HTML parsing).
 * @param {HTMLElement} el
 * @param {string} icon e.g. `mdi-close`
 */
function setIcon(el, icon) {
  const span = document.createElement('span');
  span.className = `mdi ${icon}`;
  span.setAttribute('aria-hidden', 'true');
  el.replaceChildren(span);
}

export function createSendBarAttachments(options) {
  const {
    attachmentsBar,
    sendBtn,
    getInputElement,
    getBasePlaceholder,
    onVisibilityChange = () => {},
    isReadOnly = () => false,
  } = options;

  if (!(attachmentsBar instanceof HTMLElement)) {
    throw new Error('sendBarAttachments: attachmentsBar is required');
  }

  let attachmentIdSeq = 0;
  const pendingAttachments = [];

  function hasUploadingAttachments() {
    return pendingAttachments.some((attachment) => attachment.uploading);
  }

  function getAttachmentPlaceholder() {
    if (isReadOnly()) return getBasePlaceholder();
    const count = pendingAttachments.length;
    const hasPageSelection = pendingAttachments.some((attachment) => attachment.kind === 'page-selection');
    if (count <= 0) return getBasePlaceholder();
    if (hasPageSelection && count === 1) return t('sendBar.placeholderPageSelection');
    const videoCount = pendingAttachments.filter((attachment) => attachment.kind === 'video').length;
    if (videoCount > 0 && videoCount === count) return t('sendBar.placeholderVideo');
    const imageCount = pendingAttachments.filter((attachment) => attachment.kind !== 'page-selection').length;
    if (imageCount <= 0) return t('sendBar.placeholderPageSelection');
    return imageCount === 1
      ? t('sendBar.placeholderOneImage')
      : t('sendBar.placeholderManyImages', { count: imageCount });
  }

  function updateInputPlaceholder() {
    if (typeof getInputElement !== 'function') return;
    const el = getInputElement();
    if (!el) return;
    el.placeholder = getAttachmentPlaceholder();
  }

  function updateSendButtonState() {
    if (!sendBtn) return;
    const uploading = hasUploadingAttachments();
    sendBtn.disabled = uploading || isReadOnly();
    sendBtn.setAttribute('aria-busy', uploading ? 'true' : 'false');
    sendBtn.title = uploading ? t('sendBar.uploadingImage') : '';
  }

  function removePendingAttachment(id) {
    const idx = pendingAttachments.findIndex((attachment) => attachment.id === id);
    if (idx === -1) return;
    const attachment = pendingAttachments[idx];
    if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
    pendingAttachments.splice(idx, 1);
    renderAttachmentsBar();
  }

  function clearPendingAttachments() {
    pendingAttachments.forEach((attachment) => {
      if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
    });
    pendingAttachments.length = 0;
    renderAttachmentsBar();
  }

  function renderAttachmentsBar() {
    if (pendingAttachments.length === 0) {
      attachmentsBar.hidden = true;
      attachmentsBar.textContent = '';
      updateInputPlaceholder();
      updateSendButtonState();
      onVisibilityChange();
      return;
    }

    attachmentsBar.hidden = false;
    attachmentsBar.textContent = '';
    pendingAttachments.forEach((attachment) => {
      const item = document.createElement('div');
      item.className = 'send-keys-attachment-item';
      if (attachment.kind === 'page-selection') item.classList.add('is-page-selection');
      if (attachment.kind === 'video') item.classList.add('is-video');
      if (attachment.kind === 'file') item.classList.add('is-file');
      if (attachment.uploading) item.classList.add('is-uploading');
      if (attachment.blobId) item.classList.add('is-unsent');

      const thumb = document.createElement('div');
      thumb.className = 'send-keys-attachment-thumb';
      let openPreview = null;

      if (attachment.kind === 'page-selection') {
        setIcon(thumb, 'mdi-cursor-default-click');
        thumb.title = attachment.label || t('sendBar.pageElement');
      } else if (attachment.kind === 'file') {
        const meta = classifyFile(attachment.name || attachment.path);
        setIcon(thumb, meta.icon);
        if (!attachment.uploading || attachment.file instanceof File) {
          openPreview = () => {
            const upload = filePathToUploadRef(attachment.path);
            void import('../../lib/filePreview/filePreviewModal.js').then(({ openUploadedFilePreview }) => {
              void openUploadedFilePreview({
                file: attachment.file || null,
                href: upload?.href || '',
                filename: upload?.filename || attachment.name || '',
                source: attachment.path || attachment.name || '',
                name: attachment.name || '',
                onOpenImage: openSdkImageLightbox,
              });
            });
          };
        }
      } else if (attachment.kind === 'video') {
        if (attachment.previewUrl) {
          const frame = document.createElement('video');
          frame.className = 'send-keys-attachment-video';
          frame.src = `${attachment.previewUrl}#t=0.1`;
          frame.muted = true;
          frame.preload = 'metadata';
          frame.playsInline = true;
          frame.addEventListener('error', () => {
            frame.remove();
            setIcon(thumb, 'mdi-video');
          });
          thumb.appendChild(frame);
        } else {
          setIcon(thumb, 'mdi-video');
        }
        if (!attachment.uploading || attachment.file instanceof File || attachment.previewUrl) {
          openPreview = () => {
            const upload = filePathToUploadRef(attachment.path);
            void import('../../lib/filePreview/filePreviewModal.js').then(({ openUploadedFilePreview }) => {
              void openUploadedFilePreview({
                file: attachment.file || null,
                href: upload?.href || '',
                filename: upload?.filename || attachment.name || '',
                source: attachment.path || attachment.name || '',
                name: attachment.name || t('sendBar.videoLabel'),
                onOpenImage: openSdkImageLightbox,
              });
            });
          };
        }
      } else if (attachment.previewUrl) {
        thumb.style.backgroundImage = `url("${attachment.previewUrl}")`;
        if (!attachment.uploading || attachment.previewUrl) {
          openPreview = () => openSdkImageLightbox(attachment.previewUrl, attachment.name || '');
        }
      } else {
        thumb.textContent = 'IMG';
      }

      if (attachment.kind !== 'page-selection') {
        const displayTitle = attachment.name || attachment.path || '';
        thumb.title = openPreview ? t('filePreview.openFileOf', { name: displayTitle }) : displayTitle;
      }
      if (attachment.blobId) thumb.title = t('sendBar.attachmentWillUpload');
      if (attachment.uploading) {
        const spinner = document.createElement('div');
        spinner.className = 'send-keys-attachment-spinner';
        thumb.appendChild(spinner);
      }
      item.appendChild(thumb);
      if (attachment.kind === 'page-selection' || attachment.kind === 'video' || attachment.kind === 'file') {
        const label = document.createElement('span');
        label.className = 'send-keys-attachment-page-label';
        label.textContent = attachment.kind !== 'page-selection' ? (attachment.name || t('sendBar.videoLabel')) : (attachment.label || t('sendBar.pageElement'));
        item.appendChild(label);
      }

      if (openPreview) {
        item.classList.add('is-previewable');
        thumb.classList.add('is-previewable');
        item.tabIndex = 0;
        item.setAttribute('role', 'button');
        item.setAttribute('aria-label', t('filePreview.openFileOf', { name: attachment.name || attachment.path || '' }));
        item.addEventListener('click', (event) => {
          if (event.target instanceof Element && event.target.closest('.send-keys-attachment-remove')) return;
          openPreview();
        });
        item.addEventListener('keydown', (event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          if (event.target instanceof Element && event.target.closest('.send-keys-attachment-remove')) return;
          event.preventDefault();
          openPreview();
        });
      }

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'send-keys-attachment-remove';
      removeBtn.setAttribute('aria-label', t('sendBar.removeAttachment'));
      removeBtn.title = t('sendBar.removeAttachment');
      setIcon(removeBtn, 'mdi-close');
      removeBtn.disabled = !!attachment.uploading;
      removeBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        removePendingAttachment(attachment.id);
      });
      item.appendChild(removeBtn);
      attachmentsBar.appendChild(item);
    });

    updateInputPlaceholder();
    updateSendButtonState();
    onVisibilityChange();
  }

  function setPageSelectionAttachment(label, context) {
    const existingIdx = pendingAttachments.findIndex((attachment) => attachment.kind === 'page-selection');
    if (existingIdx !== -1) pendingAttachments.splice(existingIdx, 1);
    attachmentIdSeq += 1;
    pendingAttachments.unshift({
      id: 'att-' + attachmentIdSeq,
      kind: 'page-selection',
      label: label || t('sendBar.pageElement'),
      context: context || null,
      path: '',
      name: 'page-selection',
      uploading: false,
    });
    renderAttachmentsBar();
  }

  function getPageSelectionContext() {
    const attachment = pendingAttachments.find((item) => item.kind === 'page-selection');
    return attachment?.context || null;
  }

  function addUploadingAttachment(previewUrl = '', name = 'uploading', kind = 'image', file = null) {
    attachmentIdSeq += 1;
    const id = 'att-' + attachmentIdSeq;
    pendingAttachments.push({
      id,
      kind,
      path: '',
      name,
      previewUrl,
      file: file instanceof File ? file : null,
      uploading: true,
    });
    renderAttachmentsBar();
    return id;
  }

  function finishUploadingAttachment(id, path, file = null) {
    const attachment = pendingAttachments.find((item) => item.id === id);
    if (!attachment) return;
    attachment.path = path || '';
    attachment.name = file?.name || basenameFromPath(path || '');
    if (file instanceof File) attachment.file = file;
    if (!attachment.previewUrl && attachment.kind !== 'file' && file instanceof File) {
      attachment.previewUrl = URL.createObjectURL(file);
    }
    attachment.uploading = false;
    renderAttachmentsBar();
  }

  /** Keeps a file whose upload failed, so the outbox can store and upload it later. */
  function keepFailedAttachment(id) {
    const attachment = pendingAttachments.find((item) => item.id === id);
    if (!attachment?.file) return false;
    attachment.uploading = false;
    attachment.blobId = crypto.randomUUID();
    renderAttachmentsBar();
    return true;
  }

  function getUnsentFiles() {
    return pendingAttachments
      .filter((attachment) => attachment.blobId)
      .map((attachment) => ({ attachmentId: attachment.blobId, blob: attachment.file, name: attachment.name }));
  }

  function getAttachmentSuffix() {
    return pendingAttachments
      .filter((attachment) => !!attachment.path)
      .map((attachment) => (attachment.kind === 'video' ? '[Video: ' : attachment.kind === 'file' ? '[File: ' : '[Screenshot: ') + attachment.path + ']')
      .join('\n');
  }

  function getAttachmentPaths() {
    return pendingAttachments
      .filter((attachment) => attachment.kind !== 'page-selection' && !attachment.blobId)
      .map((attachment) => attachment.path);
  }

  function getAttachmentIds() {
    return pendingAttachments.map((attachment) => attachment.id);
  }

  /** @param {Array<number | string>} ids */
  function removeAttachments(ids) {
    for (const id of ids) removePendingAttachment(id);
  }

  renderAttachmentsBar();

  return {
    getAttachmentIds,
    removeAttachments,
    hasUploadingAttachments,
    getAttachmentPlaceholder,
    renderAttachmentsBar,
    addUploadingAttachment,
    finishUploadingAttachment,
    removePendingAttachment,
    clearPendingAttachments,
    getAttachmentSuffix,
    getAttachmentPaths,
    keepFailedAttachment,
    getUnsentFiles,
    getPageSelectionContext,
    setPageSelectionAttachment,
    updateInputPlaceholder,
    updateSendButtonState,
  };
}

function basenameFromPath(path) {
  if (!path) return '';
  const normalized = String(path).replace(/\\/g, '/');
  const parts = normalized.split('/');
  return parts[parts.length - 1] || normalized;
}

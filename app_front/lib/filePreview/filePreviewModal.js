/**
 * Modal preview for uploaded chat files (`/api/uploads/...`) and local `File`
 * attachments before sending. Uses `<cr-dialog>` + `<cr-file-preview>`.
 */
import '../../components/ui/cr-dialog.js';
import './cr-file-preview.js';
import { t } from '../../i18n/index.js';
import { classifyFile, decodeTextBuffer, formatFileDisplayName, mimeTypeForFilePath } from './fileTypes.js';

const MAX_INLINE_TEXT_BYTES = 2 * 1024 * 1024;

/**
 * Opens a modal preview for an uploaded file URL or local File instance.
 *
 * @param {{
 *   href?: string,
 *   source?: string,
 *   filename?: string,
 *   name?: string,
 *   file?: File | null,
 *   onOpenImage?: (url: string, label: string) => void,
 * }} ref
 */
export async function openUploadedFilePreview(ref) {
  if (!ref || typeof document === 'undefined') return;
  const href = String(ref.href || '').trim();
  const source = String(ref.source || ref.filename || ref.name || href).trim();
  const file = ref.file instanceof File ? ref.file : null;
  const pathForClassify = file?.name || ref.filename || source || href;
  const displayName = formatFileDisplayName(source || href, ref.name || file?.name || '');
  const info = classifyFile(pathForClassify);

  /** @type {HTMLElement & { heading: string, closable: boolean, closeLabel: string, show: () => void }} */
  const dialog = /** @type {any} */ (document.createElement('cr-dialog'));
  dialog.heading = displayName || t('filePreview.title');
  dialog.closable = true;
  dialog.closeLabel = t('common.close');
  dialog.style.setProperty('--cr-dialog-max-width', '74rem');

  const body = document.createElement('div');
  body.className = 'cr-file-preview-dialog-body';
  const statusEl = document.createElement('p');
  statusEl.className = 'cr-file-preview-loading';
  statusEl.textContent = t('files.loading');
  body.append(statusEl);
  dialog.append(body);

  /** @type {string[]} */
  const objectUrls = [];
  /** @type {any} */
  let previewEl = null;

  // Capture phase: Escape closes only the preview modal, not an underlying dialog (e.g. New Chat).
  const onCaptureKeydown = (event) => {
    if (event.key !== 'Escape' || !dialog.isConnected) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    /** @type {any} */ (dialog).hide?.();
  };
  document.addEventListener('keydown', onCaptureKeydown, true);

  dialog.addEventListener('cr-dialog-close', () => {
    document.removeEventListener('keydown', onCaptureKeydown, true);
    if (previewEl && typeof previewEl.stopMedia === 'function') previewEl.stopMedia();
    for (const url of objectUrls) {
      try { URL.revokeObjectURL(url); } catch { /* ignore */ }
    }
    dialog.remove();
  });

  document.body.append(dialog);
  dialog.show();

  const mountPreview = (props) => {
    if (!dialog.isConnected) return;
    const el = /** @type {any} */ (document.createElement('cr-file-preview'));
    el.filePath = pathForClassify;
    el.fileName = displayName;
    if (typeof ref.onOpenImage === 'function') el.onOpenImage = ref.onOpenImage;
    Object.assign(el, props);
    previewEl = el;
    body.replaceChildren(el);
  };

  const showError = (message) => {
    if (!dialog.isConnected) return;
    const err = document.createElement('div');
    err.className = 'cr-file-preview-error';
    err.textContent = message;
    body.replaceChildren(err);
  };

  try {
    if (file) {
      if (info.kind === 'pdf' || info.kind === 'image' || info.kind === 'video' || info.kind === 'audio') {
        const inferredMime = mimeTypeForFilePath(pathForClassify);
        const rawType = String(file.type || '').trim().toLowerCase();
        const blobSource = inferredMime && (!rawType || rawType === 'application/octet-stream')
          ? new Blob([file], { type: inferredMime })
          : file;
        const blobUrl = URL.createObjectURL(blobSource);
        objectUrls.push(blobUrl);
        mountPreview({
          mediaType: info.kind,
          mediaUrl: blobUrl,
          downloadUrl: href || blobUrl,
          byteSize: file.size,
        });
        return;
      }
      if (info.kind === 'archive' || info.kind === 'binary' || file.size > MAX_INLINE_TEXT_BYTES) {
        mountPreview({
          mediaType: 'binary',
          downloadUrl: href || '',
          byteSize: file.size,
        });
        return;
      }
      const buffer = await file.arrayBuffer();
      const decoded = decodeTextBuffer(buffer);
      if (decoded.binary) {
        mountPreview({ mediaType: 'binary', downloadUrl: href || '', byteSize: file.size });
        return;
      }
      mountPreview({
        content: decoded.text,
        encoding: decoded.encoding,
        downloadUrl: href || '',
        byteSize: file.size,
      });
      return;
    }

    if (!href) {
      showError(t('files.readError'));
      return;
    }

    if ((info.kind === 'pdf' || info.kind === 'video' || info.kind === 'audio' || (info.kind === 'image' && info.inlineMedia)) && href.startsWith('/api/uploads/')) {
      const inlineUrl = href.includes('?') ? `${href}&inline=1` : `${href}?inline=1`;
      mountPreview({
        mediaType: info.kind,
        mediaUrl: inlineUrl,
        downloadUrl: href,
      });
      return;
    }

    if (info.kind === 'archive' || info.kind === 'binary') {
      mountPreview({ mediaType: 'binary', downloadUrl: href });
      return;
    }

    const response = await fetch(href, { credentials: 'same-origin' });
    if (!dialog.isConnected) return;
    if (!response.ok) {
      const errMsg = response.status === 404
        ? t('filePreview.notFoundOrExpired')
        : t('files.readError');
      showError(errMsg);
      return;
    }

    const declaredSize = Number(response.headers.get('content-length') || 0);
    if (Number.isFinite(declaredSize) && declaredSize > MAX_INLINE_TEXT_BYTES) {
      mountPreview({ mediaType: 'binary', downloadUrl: href, byteSize: declaredSize });
      return;
    }

    const buffer = await response.arrayBuffer();
    if (!dialog.isConnected) return;
    if (buffer.byteLength > MAX_INLINE_TEXT_BYTES) {
      mountPreview({ mediaType: 'binary', downloadUrl: href, byteSize: buffer.byteLength });
      return;
    }

    const decoded = decodeTextBuffer(buffer);
    if (decoded.binary) {
      mountPreview({ mediaType: 'binary', downloadUrl: href, byteSize: buffer.byteLength });
      return;
    }

    mountPreview({
      content: decoded.text,
      encoding: decoded.encoding,
      downloadUrl: href,
      byteSize: buffer.byteLength,
    });
  } catch (error) {
    showError(error instanceof Error ? error.message : t('files.readError'));
  }
}

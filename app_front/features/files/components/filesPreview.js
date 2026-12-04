import { getViewContextRuntimeScope } from '../../../app/appShell/viewContextBridge.js';
/** File preview controller: loads content/diff and renders it with Lit. */
import { render } from 'lit';
import * as api from '../../../core/api/index.js';
import { t } from '../../../i18n/index.js';
import { dom } from '../state/filesDom.js';
import { filesState } from '../state/filesState.js';
import { fileHasGitChanges } from '../services/gitStatus.js';
import { getSavedPreviewHeight } from '../services/filesPrefs.js';
import { isMarkdownFilePath, isStructuredPreviewPath } from '../services/highlight.js';
import { ensurePreviewResizeDrag, setPreviewHeightPx } from '../services/previewInteractions.js';
import { codeView, diffView, markdownView, mediaView, previewMessageView, structuredView } from '../views/previewView.js';

let onChange = () => {};
let previewRequest = 0;

export function configureFilesPreview(hooks) {
  onChange = hooks.onChange;
}

function showMessage(text) {
  filesState.previewMessage = text;
  if (dom.previewContent) render(previewMessageView(text), dom.previewContent);
}

function stopPreviewMedia() {
  dom.previewContent?.querySelectorAll('video, audio').forEach((player) => {
    const media = /** @type {HTMLMediaElement} */ (player);
    media.pause();
    media.removeAttribute('src');
    media.load();
  });
}

function updateToggleVisibility(wrap, toggle, visible) {
  if (!wrap || !toggle) return;
  wrap.hidden = !visible;
  if (!visible) toggle.checked = false;
}

export function updateDiffToggleVisibility(filePath) {
  updateToggleVisibility(dom.diffToggleWrap, dom.diffToggle, !filesState.previewMedia && fileHasGitChanges(filePath));
}

function ensureDiffLoaded() {
  if (filesState.diffContent !== null || filesState.diffLoading) return Promise.resolve();
  if (!filesState.previewPath || !fileHasGitChanges(filesState.previewPath)) {
    filesState.diffContent = '';
    return Promise.resolve();
  }
  const generation = filesState.generation;
  const previewPath = filesState.previewPath;
  const request = previewRequest;
  filesState.diffLoading = true;
  return api.getGitFileDiff(filesState.previewPath, getViewContextRuntimeScope()).then((data) => {
    if (generation !== filesState.generation || previewPath !== filesState.previewPath || request !== previewRequest) return;
    filesState.diffLoading = false;
    filesState.diffContent = data?.ok
      ? data.diff || ''
      : (data?.error ? t('files.errorDetail', { detail: data.error }) : t('files.diffFetchError'));
  }).catch((err) => {
    if (generation !== filesState.generation || previewPath !== filesState.previewPath || request !== previewRequest) return;
    filesState.diffLoading = false;
    filesState.diffContent = err?.message ? t('files.errorDetail', { detail: err.message }) : t('files.diffFetchError');
  });
}

export function renderCurrentPreview() {
  const host = dom.previewContent;
  if (!host || !filesState.previewPath) return;

  if (filesState.previewMedia) {
    const media = filesState.previewMedia;
    render(mediaView(media, filesState.previewPath, () => {
      if (filesState.previewMedia !== media) return;
      media.failed = true;
      renderCurrentPreview();
    }), host);
    return;
  }
  if (filesState.previewMessage) {
    render(previewMessageView(filesState.previewMessage), host);
    return;
  }

  if (dom.diffToggle?.checked) {
    const renderNow = () => render(diffView(filesState.diffContent || ''), host);
    if (filesState.diffContent === null) {
      render(previewMessageView(t('files.loadingDiff')), host);
      const request = previewRequest;
      ensureDiffLoaded().then(() => {
        if (request === previewRequest && !filesState.diffLoading) renderCurrentPreview();
      });
      return;
    }
    renderNow();
    return;
  }
  if (dom.mdToggle?.checked && isMarkdownFilePath(filesState.previewPath)) {
    render(markdownView(filesState.previewContent), host);
    return;
  }
  if (dom.mdToggle?.checked && isStructuredPreviewPath(filesState.previewPath)) {
    render(structuredView(filesState.previewContent, filesState.previewPath), host);
    return;
  }
  render(codeView(filesState.previewContent, filesState.previewPath), host);
}

export function openFile(path) {
  if (!dom.previewWrap || !dom.previewPath || !dom.previewContent) return;
  const request = ++previewRequest;
  stopPreviewMedia();
  filesState.previewPath = path;
  filesState.previewContent = '';
  filesState.previewMedia = null;
  updateToggleVisibility(dom.mdToggleWrap, dom.mdToggle, false);
  updateToggleVisibility(dom.diffToggleWrap, dom.diffToggle, false);
  const mediaUrl = api.getFileMediaUrl(path);
  const downloadUrl = api.getFileMediaUrl(path, true);
  ensurePreviewResizeDrag();
  dom.previewPath.textContent = path;
  showMessage(t('files.loading'));
  dom.previewWrap.hidden = false;
  requestAnimationFrame(() => setPreviewHeightPx(getSavedPreviewHeight()));

  filesState.diffContent = null;
  filesState.diffLoading = false;

  const generation = filesState.generation;
  api.getFileContent(path).then((data) => {
    if (generation !== filesState.generation || request !== previewRequest) return;
    if (!data.ok) {
      showMessage(data.error || t('files.readError'));
      return;
    }
    filesState.previewMessage = '';
    filesState.previewContent = data.content || '';
    filesState.previewMedia = data.mediaType && mediaUrl
      ? { type: data.mediaType, url: mediaUrl, downloadUrl, failed: false }
      : null;
    const isStructured = !filesState.previewMedia && isStructuredPreviewPath(path);
    const hasRichPreview = !filesState.previewMedia && (isMarkdownFilePath(path) || isStructured);
    updateToggleVisibility(dom.mdToggleWrap, dom.mdToggle, hasRichPreview);
    if (isStructured && /\.(?:csv|tsv)$/i.test(path) && dom.mdToggle) {
      dom.mdToggle.checked = true;
    }
    updateDiffToggleVisibility(path);
    renderCurrentPreview();
    onChange();
  }).catch((err) => {
    if (generation !== filesState.generation || request !== previewRequest) return;
    showMessage(err.message || t('files.error'));
  });
}

export function closePreview() {
  previewRequest += 1;
  stopPreviewMedia();
  filesState.previewPath = '';
  filesState.previewMedia = null;
  filesState.previewContent = '';
  filesState.previewMessage = '';
  if (dom.previewContent) render('', dom.previewContent);
  if (dom.previewWrap) dom.previewWrap.hidden = true;
  onChange();
}

/** Re-checks the diff toggle after a git status change and drops the cached diff. */
export function refreshPreviewAfterGitChange() {
  if (!filesState.previewPath) return;
  filesState.diffContent = null;
  updateDiffToggleVisibility(filesState.previewPath);
  // diff was on but the file no longer has changes — fall back to the plain preview
  if (dom.diffToggle?.checked && !fileHasGitChanges(filesState.previewPath)) dom.diffToggle.checked = false;
  renderCurrentPreview();
}

export function bindPreviewControls() {
  dom.previewClose?.addEventListener('click', (e) => {
    e.stopPropagation();
    closePreview();
  });
  // markdown and diff are mutually exclusive
  dom.mdToggle?.addEventListener('change', (e) => {
    e.stopPropagation();
    if (dom.mdToggle?.checked && dom.diffToggle) dom.diffToggle.checked = false;
    renderCurrentPreview();
  });
  dom.diffToggle?.addEventListener('change', (e) => {
    e.stopPropagation();
    if (dom.diffToggle?.checked && dom.mdToggle) dom.mdToggle.checked = false;
    renderCurrentPreview();
  });
}

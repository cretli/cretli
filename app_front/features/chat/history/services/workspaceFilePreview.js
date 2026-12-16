import { render } from 'lit';
import { unsafeHTML } from 'lit/directives/unsafe-html.js';
import '../../../../components/ui/cr-dialog.js';
import '../../../../components/ui/cr-bar-button.js';
import { t } from '../../../../i18n/index.js';
import { preloadMarkdown, renderMarkdownHtml } from '../../../../lib/render-markdown.js';
import { bindWorkspaceFileLinks, resolveWorkspaceImages } from './workspaceFileLinks.js';
import { openSdkImageLightbox } from './inlineImages.js';

/** A chat-scoped preview never changes the global Files panel workspace. */
/** @param {string} chatId @param {string} path */
export async function openWorkspaceFilePreview(chatId, path) {
  /** @type {HTMLElement & { heading: string, closable: boolean, closeLabel: string, show: () => void }} */
  const dialog = /** @type {any} */ (document.createElement('cr-dialog'));
  dialog.heading = path;
  dialog.closable = true;
  dialog.closeLabel = t('common.close');
  dialog.style.setProperty('--cr-dialog-max-width', '74rem');
  const content = document.createElement('div');
  content.className = 'files-preview-markdown';
  Object.assign(content.style, { maxHeight: '75dvh', overflow: 'auto', overflowWrap: 'anywhere' });
  content.textContent = t('files.loading');
  dialog.append(content);
  /** @type {any} */
  let previewEl = null;
  dialog.addEventListener('cr-dialog-close', () => {
    if (previewEl && typeof previewEl.stopMedia === 'function') previewEl.stopMedia();
    dialog.remove();
  });
  document.body.append(dialog);
  dialog.show();
  await loadPreview();

  async function loadPreview(allowOutsideWorkspace = false) {
    content.textContent = t('files.loading');
    try {
      const query = new URLSearchParams({ path });
      if (allowOutsideWorkspace) query.set('allowOutsideWorkspace', '1');
      const response = await fetch(`/api/chats/${encodeURIComponent(chatId)}/files/read?${query}`);
      const data = await response.json();
      if (!dialog.isConnected) return;
      if (!allowOutsideWorkspace && data.code === 'files.outsideWorkspace') {
        content.textContent = t('files.externalPreviewHint');
        const button = /** @type {HTMLElement & { variant?: string }} */ (/** @type {unknown} */ (document.createElement('cr-bar-button')));
        button.slot = 'actions';
        button.variant = 'primary';
        button.textContent = t('files.openExternalPreview');
        button.addEventListener('click', () => {
          button.remove();
          void loadPreview(true);
        }, { once: true });
        dialog.append(button);
        return;
      }
      if (!response.ok || !data.ok) throw new Error(data.error || t('files.readError'));
      dialog.heading = data.path;
      if (data.mediaType) {
        const mediaQuery = new URLSearchParams({ path });
        if (allowOutsideWorkspace) mediaQuery.set('allowOutsideWorkspace', '1');
        const mediaUrl = `/api/chats/${encodeURIComponent(chatId)}/files/media?${mediaQuery}`;
        mediaQuery.set('download', '1');
        const downloadUrl = `/api/chats/${encodeURIComponent(chatId)}/files/media?${mediaQuery}`;
        await mountRichPreview({
          filePath: data.path,
          mediaType: data.mediaType,
          mediaUrl,
          downloadUrl,
        });
        return;
      }
      if (/\.(?:md|markdown)$/i.test(data.path)) {
        await preloadMarkdown();
        if (!dialog.isConnected) return;
        // markdown-it runs with html:false, so raw HTML in the document is already escaped.
        content.replaceChildren();
        render(unsafeHTML(renderMarkdownHtml(data.content)), content);
        // References inside a document are relative to that document's directory.
        const directory = data.path.includes('/') ? data.path.slice(0, data.path.lastIndexOf('/') + 1) : '';
        for (const link of content.querySelectorAll('a[href]')) {
          const href = link.getAttribute('href');
          if (href && !/^(?:[a-z][a-z\d+.-]*:|\/|[?#])/i.test(href)) link.setAttribute('href', directory + href);
        }
        resolveWorkspaceImages(content, chatId, directory);
        bindWorkspaceFileLinks(content, chatId);
      } else if (typeof customElements !== 'undefined') {
        await mountRichPreview({
          filePath: data.path,
          content: data.content,
        });
      } else {
        const pre = document.createElement('pre');
        pre.textContent = data.content;
        content.replaceChildren(pre);
      }
    } catch (error) {
      if (dialog.isConnected) content.textContent = error.message || t('files.readError');
    }
  }

  async function mountRichPreview(props) {
    if (typeof customElements !== 'undefined') {
      await import('../../../../lib/filePreview/cr-file-preview.js');
    }
    if (!dialog.isConnected) return;
    content.className = 'cr-file-preview-dialog-body';
    Object.assign(content.style, { maxHeight: '', overflow: '', overflowWrap: '' });
    const el = /** @type {any} */ (document.createElement('cr-file-preview'));
    Object.assign(el, props);
    if (typeof openSdkImageLightbox === 'function') el.onOpenImage = openSdkImageLightbox;
    previewEl = el;
    content.replaceChildren(el);
  }
}

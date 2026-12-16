import { isLoadableInlineImageUrl } from './inlineImages.js';

/** Recognize file references (including local file:// URIs) without changing web URLs or in-page anchors. */
export function workspaceFilePath(href) {
  let value = String(href || '').trim();
  if (!value) return null;
  const localFileMatch = value.match(/^file:\/\/(?:localhost)?(\/.*)$/i);
  const sandbox = /^sandbox:\/mnt\/data\//i.test(value);
  if (sandbox) {
    value = value.slice('sandbox:'.length);
  } else if (localFileMatch) {
    value = localFileMatch[1];
  } else if (/^(?:[a-z][a-z\d+.-]*:|\/\/|[?#])/i.test(value)) {
    return null;
  } else if (/^\/(?:api|uploads|dist)(?:\/|$)/.test(value)) {
    return null;
  }
  let decoded;
  try { decoded = decodeURIComponent(value.split(/[?#]/)[0]); } catch { return null; }
  if (sandbox && decoded.split('/').slice(3).some((part) => !part || part === '.' || part === '..')) return null;
  if (localFileMatch && /^\/[A-Za-z]:\//.test(decoded)) decoded = decoded.slice(1);
  decoded = decoded.replace(/:\d+(?::\d+)?$/, '');
  if (!decoded || /[\0\r\n\\]/.test(decoded)) return null;
  return decoded;
}

/**
 * @param {string} target
 * @param {string} alt
 * @returns {string}
 */
function fallbackImageLabel(target, alt) {
  const cleanAlt = String(alt || '').trim();
  if (cleanAlt && !/^file:\/\//i.test(cleanAlt)) return cleanAlt;
  const withoutQuery = String(target || '').split(/[?#]/)[0];
  const parts = withoutQuery.split('/').filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : withoutQuery || 'image';
}

/**
 * Replaces a broken markdown `<img>` with a compact inline chip instead of the
 * browser's broken-image icon. Workspace paths remain clickable through
 * `bindWorkspaceFileLinks` (opening the chat file preview / external opt-in).
 *
 * @param {Element} targetEl
 * @param {{ href: string, alt?: string, workspacePath?: string }} options
 * @returns {HTMLElement | null}
 */
function createBrokenImageFallback(targetEl, { href, alt = '', workspacePath = '' }) {
  if (typeof document === 'undefined') return null;
  const insideLink = Boolean(targetEl.closest?.('a[href]'));
  const isHttp = /^https?:\/\//i.test(href);
  const canLink = !insideLink && (Boolean(workspacePath) || isHttp);
  const el = document.createElement(canLink ? 'a' : 'span');
  el.className = 'sdk-rich-image-fallback';
  if (canLink) {
    el.setAttribute('href', workspacePath || href);
    if (isHttp && !workspacePath) {
      el.setAttribute('target', '_blank');
      el.setAttribute('rel', 'noopener noreferrer');
    }
  }
  if (workspacePath) {
    el.dataset.workspaceImageFallback = '1';
    el.dataset.workspacePath = workspacePath;
  }
  if (alt) el.dataset.alt = alt;
  el.title = workspacePath || href;
  const icon = document.createElement('span');
  icon.className = 'mdi mdi-file-image-outline';
  icon.setAttribute('aria-hidden', 'true');
  const label = document.createElement('span');
  label.className = 'sdk-rich-image-fallback-label';
  label.textContent = fallbackImageLabel(workspacePath || href, alt);
  el.append(icon, label);
  return el;
}

/**
 * @param {Element} img
 * @param {{ href: string, alt?: string, workspacePath?: string }} options
 */
function attachBrokenImageFallback(img, options) {
  if (typeof img.addEventListener !== 'function' || typeof img.replaceWith !== 'function') return;
  if (typeof document === 'undefined') return;
  img.addEventListener('error', () => {
    if (!img.isConnected) return;
    const fallback = createBrokenImageFallback(img, options);
    if (fallback) img.replaceWith(fallback);
    else img.remove();
  }, { once: true });
}

/**
 * @param {string} chatId
 * @param {string} fullPath
 * @param {Map<string, string> | null} [localImagesBySource]
 * @returns {string}
 */
function resolveWorkspaceImageSrc(chatId, fullPath, localImagesBySource = null) {
  const durable = localImagesBySource?.get(fullPath);
  if (durable && isLoadableInlineImageUrl(durable)) return durable;
  return `/api/chats/${encodeURIComponent(chatId)}/files/media?${new URLSearchParams({ path: fullPath })}`;
}

/**
 * Markdown images that point at workspace files (`![x](output/a.jpg)`) would
 * resolve against the app URL; load them through the chat file endpoint instead.
 * `baseDir` prefixes relative paths (a previewed document's own directory).
 *
 * Also upgrades safe `file://` image placeholders emitted by `allowLocalFileLinks`
 * and swaps any failed markdown `<img>` to a clean fallback chip so broken image
 * boxes do not appear in chats or previews.
 *
 * @param {ParentNode} host
 * @param {string} chatId
 * @param {string} [baseDir]
 * @param {Map<string, string> | null} [localImagesBySource]
 */
export function resolveWorkspaceImages(host, chatId, baseDir = '', localImagesBySource = null) {
  if (!chatId || !host?.querySelectorAll) return;

  if (typeof document !== 'undefined') {
    for (const node of Array.from(host.querySelectorAll('[data-local-image]'))) {
      const placeholder = /** @type {HTMLElement} */ (node);
      if (placeholder.dataset?.localImage !== '1') continue;
      if (typeof placeholder.replaceWith !== 'function') continue;
      const rawHref = placeholder.getAttribute('href') || placeholder.dataset.localHref || '';
      const path = workspaceFilePath(rawHref);
      if (!path) continue;
      const fullPath = path.startsWith('/') ? path : baseDir + path;
      const alt = placeholder.dataset.alt || '';
      // Sandbox files normally live outside the workspace. Keep a clickable
      // preview until the run supplies its saved copy, avoiding a failed fetch.
      if (/^sandbox:/i.test(rawHref) && !localImagesBySource?.has(fullPath)) {
        placeholder.dataset.workspaceImageFallback = '1';
        placeholder.dataset.workspacePath = fullPath;
        continue;
      }
      const img = document.createElement('img');
      img.dataset.workspacePath = fullPath;
      img.alt = alt;
      img.loading = 'lazy';
      img.decoding = 'async';
      attachBrokenImageFallback(img, { href: fullPath, alt, workspacePath: fullPath });
      img.setAttribute('src', resolveWorkspaceImageSrc(chatId, fullPath, localImagesBySource));
      placeholder.replaceWith(img);
    }
  }

  for (const node of Array.from(host.querySelectorAll('img[src]'))) {
    const img = /** @type {HTMLImageElement} */ (node);
    if (img.dataset?.workspacePath) continue;
    const rawSrc = String(img.getAttribute('src') || '').trim();
    const path = workspaceFilePath(rawSrc);
    if (path) {
      const fullPath = path.startsWith('/') ? path : baseDir + path;
      const alt = typeof img.getAttribute === 'function' ? String(img.getAttribute('alt') || '') : '';
      img.dataset.workspacePath = fullPath;
      img.loading = 'lazy';
      attachBrokenImageFallback(img, { href: fullPath, alt, workspacePath: fullPath });
      img.setAttribute('src', resolveWorkspaceImageSrc(chatId, fullPath, localImagesBySource));
      continue;
    }
    if (img.dataset?.brokenImageBound === '1') continue;
    if (img.dataset) img.dataset.brokenImageBound = '1';
    const alt = typeof img.getAttribute === 'function' ? String(img.getAttribute('alt') || '') : '';
    if (rawSrc && !isLoadableInlineImageUrl(rawSrc) && typeof img.replaceWith === 'function' && typeof document !== 'undefined') {
      const fallback = createBrokenImageFallback(img, { href: rawSrc, alt });
      if (fallback) img.replaceWith(fallback);
      else img.remove();
      continue;
    }
    attachBrokenImageFallback(img, { href: rawSrc, alt });
  }
}

/**
 * Applies durable `local_images` media URLs to any matching inline markdown
 * workspace images (or their already-failed fallback chips) inside `block`.
 * Returns refs not already displayed inline so the caller can append them as
 * thumbnails without duplicating inline images.
 *
 * @param {Element | null} block
 * @param {Array<{ source: string, href: string }>} refs
 * @returns {Array<{ source: string, href: string }>}
 */
export function upgradeLocalImagesInBlock(block, refs) {
  if (!block?.querySelectorAll || !Array.isArray(refs) || refs.length === 0) return refs || [];
  /** @type {Map<string, string>} */
  const bySource = new Map();
  for (const ref of refs) {
    if (!ref || !isLoadableInlineImageUrl(ref.href)) continue;
    const key = workspaceFilePath(ref.source) || String(ref.source || '').trim();
    if (key) bySource.set(key, ref.href);
  }
  const upgradedHrefs = new Set();

  for (const node of Array.from(block.querySelectorAll('img[data-workspace-path]'))) {
    const img = /** @type {HTMLImageElement} */ (node);
    const key = img.dataset?.workspacePath || '';
    const durable = bySource.get(key);
    if (!durable) continue;
    if (img.getAttribute('src') !== durable) {
      const alt = img.getAttribute('alt') || '';
      attachBrokenImageFallback(img, { href: key, alt, workspacePath: key });
      img.setAttribute('src', durable);
    }
    upgradedHrefs.add(durable);
  }

  if (typeof document !== 'undefined') {
    for (const node of Array.from(block.querySelectorAll('[data-workspace-image-fallback][data-workspace-path]'))) {
      const fallback = /** @type {HTMLElement} */ (node);
      const key = fallback.dataset?.workspacePath || '';
      const durable = bySource.get(key);
      if (!durable || typeof fallback.replaceWith !== 'function') continue;
      const alt = fallback.dataset?.alt || '';
      const img = document.createElement('img');
      img.dataset.workspacePath = key;
      img.alt = alt;
      img.loading = 'lazy';
      img.decoding = 'async';
      attachBrokenImageFallback(img, { href: key, alt, workspacePath: key });
      img.setAttribute('src', durable);
      fallback.replaceWith(img);
      upgradedHrefs.add(durable);
    }
  }

  return refs.filter((ref) => !upgradedHrefs.has(ref.href));
}

/** One delegated listener survives streaming Markdown repaints. */
export function bindWorkspaceFileLinks(host, chatId) {
  if (!chatId || host.dataset.workspaceFileLinks === '1') return;
  host.dataset.workspaceFileLinks = '1';
  host.addEventListener('click', (event) => {
    const image = event.target?.closest?.('img[data-workspace-path]');
    if (image && host.contains(image) && !image.closest('a[href]')) {
      event.preventDefault();
      void import('./inlineImages.js').then(({ openSdkImageLightbox, imageGalleryOf }) => {
        const images = [...host.querySelectorAll('img[data-workspace-path]')].filter((img) => !img.closest('a[href]'));
        openSdkImageLightbox(image.getAttribute('src'), image.getAttribute('alt') || image.dataset.workspacePath, {
          gallery: imageGalleryOf(images),
          index: images.indexOf(image),
        });
      });
      return;
    }
    const link = event.target?.closest?.('a[href]');
    if (!link || !host.contains(link)) return;
    const path = workspaceFilePath(link.getAttribute('href'));
    if (!path) return;
    event.preventDefault();
    event.stopPropagation();
    const media = host.closest?.('cr-sdk-block')?._localImagesBySource;
    const saved = media?.get(path);
    if (saved) {
      void import('./inlineImages.js').then(({ openSdkImageLightbox }) => {
        const gallery = new Map();
        for (const anchor of host.querySelectorAll('a[href]')) {
          const href = media.get(workspaceFilePath(anchor.getAttribute('href')));
          if (href && !gallery.has(href)) gallery.set(href, { href, caption: anchor.textContent.trim() });
        }
        openSdkImageLightbox(saved, link.textContent.trim(), { gallery: [...gallery.values()] });
      });
      return;
    }
    void import('./workspaceFilePreview.js').then(({ openWorkspaceFilePreview }) => {
      openWorkspaceFilePreview(chatId, path);
    });
  });
}

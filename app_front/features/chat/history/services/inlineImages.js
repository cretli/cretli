/**
 * Inline image detection, thumbnails and the shared image lightbox.
 */

import { t } from '../../../../i18n/index.js';
import { escapeHtml } from '../../chatHtmlUtils.js';
import { classifyFile, formatFileDisplayName } from '../../../../lib/filePreview/fileTypes.js';
import { initImageLightboxZoom } from './imageLightboxZoom.js';

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|svg)(?:[?#].*)?$/i;
const SAME_ORIGIN_IMAGE_ROUTE_RE = /^\/api\/(?:uploads\/[a-f0-9-]{36}(?:\.file\.(?:png|jpe?g|webp|gif|bmp|avif|ico)|\.jpg)(?:\?inline=1)?|chats\/[A-Za-z0-9_-]{1,64}\/(?:media\/[0-9]{10,16}-[a-f0-9-]{36}\.(?:jpg|png|webp|gif)|files\/media\?[^\s#]+)|files\/media\?[^\s#]+)$/i;
const SCREENSHOT_MARKER_RE = /\[Screenshot:\s*([^\]\n]+)\]/gi;
const VIDEO_MARKER_RE = /\[Video:\s*([^\]\n]+)\]/gi;
const FILE_MARKER_RE = /\[File:\s*([^\]\n]+)\]/gi;
const UPLOAD_FILE_NAME_RE = /(?:^|\/)uploads\/([a-f0-9-]{36}(?:\.file\.[a-z0-9]{1,12}|\.[a-z0-9]{1,12}))$/i;
const IMAGE_URL_RE = /\bhttps?:\/\/[^\s<>"')\]]+\.(?:png|jpe?g|webp|gif|bmp|svg)(?:[^\s<>"')]*)?/gi;
let sdkImageLightboxEl = null;
let sdkImageLightboxImgEl = null;
let sdkImageLightboxCaptionEl = null;
let sdkImageLightboxCloseBtnEl = null;
let sdkImageLightboxKeysBound = false;
let sdkImageLightboxItems = [];
let sdkImageLightboxIndex = 0;
let sdkImageLightboxZoom = null;

/**
 * @param {string} href
 * @returns {boolean}
 */
export function isImageLikeHref(href) {
  const value = String(href || '').trim();
  if (!value) return false;
  if (/^data:image\//i.test(value)) return true;
  return IMAGE_EXT_RE.test(value);
}

/**
 * True only for URLs a browser can actually fetch in an `<img>` on an HTTP(S)
 * page (web URLs, inline data/blob URLs, and same-origin Cretli media routes).
 * Rejects `file://`, bare local filesystem paths, and relative workspace paths.
 *
 * @param {string} href
 * @returns {boolean}
 */
export function isLoadableInlineImageUrl(href) {
  const value = String(href || '').trim();
  if (!value) return false;
  if (/^(?:https?:\/\/|data:image\/|blob:)/i.test(value)) return true;
  return SAME_ORIGIN_IMAGE_ROUTE_RE.test(value);
}

/**
 * @param {string} rawPath
 * @returns {string}
 */
export function screenshotPathToPreviewUrl(rawPath) {
  const value = String(rawPath || '').trim();
  if (!value) return '';
  if (isLoadableInlineImageUrl(value)) return value;
  const normalized = value.replace(/\\/g, '/');
  const match = normalized.match(/(?:^|\/)uploads\/([a-f0-9-]{36}\.jpg)$/i);
  if (!match) return '';
  return `/api/uploads/${encodeURIComponent(match[1])}`;
}

/**
 * @param {string} text
 * @returns {Array<{ source: string, href: string }>}
 */
export function collectInlineImageRefs(text) {
  const raw = String(text || '');
  if (!raw.trim()) return [];
  const refs = [];
  const seen = new Set();

  SCREENSHOT_MARKER_RE.lastIndex = 0;
  let markerMatch;
  while ((markerMatch = SCREENSHOT_MARKER_RE.exec(raw)) !== null) {
    const source = String(markerMatch[1] || '').trim();
    if (!source) continue;
    const href = screenshotPathToPreviewUrl(source);
    if (!href || seen.has(href)) continue;
    seen.add(href);
    refs.push({ source, href });
  }

  IMAGE_URL_RE.lastIndex = 0;
  let urlMatch;
  while ((urlMatch = IMAGE_URL_RE.exec(raw)) !== null) {
    const source = String(urlMatch[0] || '').trim();
    if (!source) continue;
    if (!isImageLikeHref(source) || seen.has(source)) continue;
    seen.add(source);
    refs.push({ source, href: source });
  }

  return refs;
}

/**
 * Resolves a Cretli upload path (e.g. `.../data/uploads/<uuid>.file.csv`)
 * into its `/api/uploads/<filename>` URL.
 *
 * @param {string} rawPath
 * @returns {{ filename: string, href: string } | null}
 */
export function filePathToUploadRef(rawPath) {
  const value = String(rawPath || '').trim();
  if (!value) return null;
  const normalized = value.replace(/\\/g, '/');
  const match = normalized.match(UPLOAD_FILE_NAME_RE);
  if (!match) return null;
  return { filename: match[1], href: `/api/uploads/${encodeURIComponent(match[1])}` };
}

/**
 * Strips technical attachment markers (`[Screenshot: ...]`, `[Video: ...]`,
 * and upload `[File: ...]`) from displayed content. Cards and thumbnails are
 * rendered separately from those markers.
 *
 * @param {string} text
 * @returns {string}
 */
export function stripScreenshotMarkers(text) {
  const raw = String(text || '');
  if (!raw) return '';
  SCREENSHOT_MARKER_RE.lastIndex = 0;
  VIDEO_MARKER_RE.lastIndex = 0;
  FILE_MARKER_RE.lastIndex = 0;
  return raw
    .replace(SCREENSHOT_MARKER_RE, '')
    .replace(VIDEO_MARKER_RE, '')
    .replace(FILE_MARKER_RE, (full, source) => (filePathToUploadRef(source) ? '' : full))
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Collects `[File: <path>]` markers that point at Cretli uploads.
 *
 * @param {string} text
 * @returns {Array<{ source: string, href: string, filename: string, label: string, badge: string, icon: string, kind: string }>}
 */
export function collectInlineFileRefs(text) {
  const raw = String(text || '');
  const refs = [];
  const seen = new Set();
  FILE_MARKER_RE.lastIndex = 0;
  let match;
  while ((match = FILE_MARKER_RE.exec(raw)) !== null) {
    const source = String(match[1] || '').trim();
    const upload = filePathToUploadRef(source);
    if (!upload || seen.has(upload.filename)) continue;
    seen.add(upload.filename);
    const meta = classifyFile(upload.filename);
    refs.push({
      source,
      href: upload.href,
      filename: upload.filename,
      label: formatFileDisplayName(upload.filename),
      badge: meta.badge,
      icon: meta.icon,
      kind: meta.kind,
    });
  }
  return refs;
}

/**
 * Renders clickable attachment chips for uploaded files (`[File: ...]`).
 * Clicking a chip opens the rich file preview modal (CSV table, PDF viewer,
 * JSON tree, Markdown, code, media or download).
 *
 * @param {HTMLElement} container
 * @param {Array<{ source: string, href: string, filename: string, label: string, badge: string, icon: string, kind: string }>} refs
 */
export function appendInlineFiles(container, refs) {
  if (!(container instanceof HTMLElement) || !Array.isArray(refs) || refs.length === 0) return;
  const strip = document.createElement('div');
  strip.className = 'sdk-rich-inline-files';

  refs.forEach((ref) => {
    if (!ref || !ref.href) return;
    const chip = document.createElement('div');
    chip.className = 'sdk-rich-inline-file';

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'sdk-rich-inline-file-btn';
    openBtn.title = ref.source;
    openBtn.setAttribute('aria-label', t('filePreview.openFileOf', { name: ref.label }));

    const icon = document.createElement('span');
    icon.className = `mdi ${ref.icon || 'mdi-file-document-outline'} sdk-rich-inline-file-icon`;
    icon.setAttribute('aria-hidden', 'true');

    const nameEl = document.createElement('span');
    nameEl.className = 'sdk-rich-inline-file-name';
    nameEl.textContent = ref.label;

    const badgeEl = document.createElement('span');
    badgeEl.className = 'sdk-rich-inline-file-badge';
    badgeEl.textContent = ref.badge || 'FILE';

    openBtn.append(icon, nameEl, badgeEl);
    openBtn.addEventListener('click', () => {
      void import('../../../../lib/filePreview/filePreviewModal.js').then(({ openUploadedFilePreview }) => {
        void openUploadedFilePreview({
          href: ref.href,
          source: ref.source,
          filename: ref.filename,
          name: ref.label,
          onOpenImage: openSdkImageLightbox,
        });
      });
    });

    const downloadLink = document.createElement('a');
    downloadLink.className = 'sdk-rich-inline-file-dl';
    downloadLink.href = ref.href;
    downloadLink.download = ref.filename;
    downloadLink.title = t('files.downloadMedia');
    downloadLink.setAttribute('aria-label', t('files.downloadMedia'));
    const dlIcon = document.createElement('span');
    dlIcon.className = 'mdi mdi-download';
    dlIcon.setAttribute('aria-hidden', 'true');
    downloadLink.append(dlIcon);

    chip.append(openBtn, downloadLink);
    strip.append(chip);
  });

  if (strip.childElementCount === 0) return;
  container.appendChild(strip);
}

/**
 * Collects `[Video: <path>]` markers that point at Cretli uploads.
 *
 * @param {string} text
 * @returns {Array<{ source: string, href: string }>}
 */
export function collectInlineVideoRefs(text) {
  const raw = String(text || '');
  const refs = [];
  const seen = new Set();
  VIDEO_MARKER_RE.lastIndex = 0;
  let match;
  while ((match = VIDEO_MARKER_RE.exec(raw)) !== null) {
    const source = String(match[1] || '').trim();
    const name = source.replace(/\\/g, '/').match(/(?:^|\/)uploads\/([a-f0-9-]{36}\.(?:mp4|mov|webm|mkv|m4v|3gp))$/i);
    if (!name || seen.has(name[1])) continue;
    seen.add(name[1]);
    refs.push({ source, href: `/api/uploads/${encodeURIComponent(name[1])}` });
  }
  return refs;
}

/**
 * Renders playable video previews (first frame as poster, native controls).
 *
 * @param {HTMLElement} container
 * @param {Array<{ source: string, href: string }>} refs
 */
export function appendInlineVideos(container, refs) {
  if (!(container instanceof HTMLElement) || !Array.isArray(refs) || refs.length === 0) return;
  const strip = document.createElement('div');
  strip.className = 'sdk-rich-inline-videos';
  refs.forEach((ref) => {
    const video = document.createElement('video');
    video.className = 'sdk-rich-inline-video';
    video.controls = true;
    video.preload = 'metadata';
    video.playsInline = true;
    video.title = ref.source;
    // Deleted by retention or a format the browser cannot play: drop the player quietly.
    video.addEventListener('error', () => {
      video.remove();
      if (strip.childElementCount === 0) strip.remove();
    }, { once: true });
    video.src = `${ref.href}#t=0.1`;
    strip.appendChild(video);
  });
  container.appendChild(strip);
}

/**
 * @param {HTMLElement} container
 * @param {Array<{ source: string, href: string }>} refs
 * @param {{ large?: boolean }} [options] `large` shows the image itself rather than a chip.
 */
export function appendInlineImageThumbs(container, refs, { large = false } = {}) {
  if (!(container instanceof HTMLElement)) return;
  if (!Array.isArray(refs) || refs.length === 0) return;
  const strip = document.createElement('div');
  strip.className = large ? 'sdk-rich-inline-thumbs sdk-rich-inline-thumbs--large' : 'sdk-rich-inline-thumbs';
  refs.forEach((ref) => {
    if (!ref || typeof ref !== 'object') return;
    const href = String(ref.href || '').trim();
    if (!isLoadableInlineImageUrl(href)) return;
    const source = String(ref.source || href);

    const thumbBtn = document.createElement('button');
    thumbBtn.type = 'button';
    thumbBtn.className = 'sdk-rich-inline-thumb';
    thumbBtn.title = source;
    thumbBtn.setAttribute('aria-label', t('sdkView.imagePreviewOf', { source }));
    thumbBtn.addEventListener('click', () => {
      openSdkImageLightbox(href, source, { gallery: imageGalleryOf(strip.querySelectorAll('img')) });
    });

    const img = document.createElement('img');
    img.alt = source;
    // Eager: these are small, immutable-cached files, and a deferred lazy load
    // leaves empty grey tiles on a busy page.
    img.loading = 'eager';
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    // Attach before assigning `src` so a synchronous or cached error removes
    // the tile (and an otherwise empty strip) instead of leaving a broken box.
    img.addEventListener('error', () => {
      thumbBtn.remove();
      if (strip.childElementCount === 0) strip.remove();
    }, { once: true });
    img.src = href;
    thumbBtn.appendChild(img);
    strip.appendChild(thumbBtn);
  });
  if (strip.childElementCount === 0) return;
  container.appendChild(strip);
}

/**
 * Lightbox gallery of rendered images; broken tiles are already gone from the DOM.
 *
 * @param {Iterable<HTMLImageElement>} images
 * @returns {Array<{ href: string, caption: string }>}
 */
export function imageGalleryOf(images) {
  return [...images].map((img) => ({ href: img.getAttribute('src') || '', caption: img.alt || '' }));
}

function closeSdkImageLightbox() {
  if (!(sdkImageLightboxEl instanceof HTMLElement)) return;
  sdkImageLightboxEl.hidden = true;
  sdkImageLightboxZoom?.reset();
  sdkImageLightboxItems = [];
  document.body.classList.remove('sdk-image-lightbox-open');
  if (sdkImageLightboxImgEl instanceof HTMLImageElement) {
    sdkImageLightboxImgEl.removeAttribute('src');
    sdkImageLightboxImgEl.alt = '';
  }
  if (sdkImageLightboxCaptionEl instanceof HTMLElement) {
    sdkImageLightboxCaptionEl.textContent = '';
  }
}

/** Closes SDK image preview if it stayed open after PWA resume. */
export function dismissSdkImageLightboxIfOpen() {
  if (!(sdkImageLightboxEl instanceof HTMLElement)) return false;
  if (sdkImageLightboxEl.hidden !== false) return false;
  closeSdkImageLightbox();
  return true;
}

function ensureSdkImageLightbox() {
  if (sdkImageLightboxEl instanceof HTMLElement) return sdkImageLightboxEl;
  if (typeof document === 'undefined') return null;
  const host = document.createElement('div');
  host.className = 'sdk-image-lightbox';
  host.hidden = true;
  host.innerHTML =
    '<div class="sdk-image-lightbox-backdrop"></div>' +
    `<div class="sdk-image-lightbox-dialog" role="dialog" aria-modal="true" aria-label="${escapeHtml(t('sdkView.imagePreview'))}">` +
    `<button type="button" class="sdk-image-lightbox-close" aria-label="${escapeHtml(t('sdkView.closePreview'))}"><span class="mdi mdi-close" aria-hidden="true"></span></button>` +
    `<button type="button" class="sdk-image-lightbox-nav sdk-image-lightbox-prev" aria-label="${escapeHtml(t('sdkView.previousImage'))}"><span class="mdi mdi-chevron-left" aria-hidden="true"></span></button>` +
    `<button type="button" class="sdk-image-lightbox-nav sdk-image-lightbox-next" aria-label="${escapeHtml(t('sdkView.nextImage'))}"><span class="mdi mdi-chevron-right" aria-hidden="true"></span></button>` +
    '<div class="sdk-image-lightbox-viewport"><img class="sdk-image-lightbox-img" alt="" draggable="false" /></div>' +
    '<div class="sdk-image-lightbox-caption"></div>' +
    '</div>';
  document.body.appendChild(host);
  sdkImageLightboxEl = host;
  sdkImageLightboxImgEl = host.querySelector('.sdk-image-lightbox-img');
  sdkImageLightboxCaptionEl = host.querySelector('.sdk-image-lightbox-caption');
  sdkImageLightboxCloseBtnEl = host.querySelector('.sdk-image-lightbox-close');
  sdkImageLightboxZoom = initImageLightboxZoom(host.querySelector('.sdk-image-lightbox-viewport'), sdkImageLightboxImgEl, {
    onTap: closeSdkImageLightbox,
    onSwipe: stepSdkImageLightbox,
  });
  host.querySelector('.sdk-image-lightbox-prev')?.addEventListener('click', () => stepSdkImageLightbox(-1));
  host.querySelector('.sdk-image-lightbox-next')?.addEventListener('click', () => stepSdkImageLightbox(1));

  // The image area handles its own taps; this covers the margins and the caption.
  host.addEventListener('click', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.closest('button, .sdk-image-lightbox-viewport')) return;
    closeSdkImageLightbox();
  });
  sdkImageLightboxCloseBtnEl?.addEventListener('click', () => {
    closeSdkImageLightbox();
  });

  if (!sdkImageLightboxKeysBound) {
    // Capture phase: the keys belong to the lightbox, not to the view that opened it.
    window.addEventListener('keydown', (event) => {
      if (sdkImageLightboxEl?.hidden !== false) return;
      if (event.key === 'Escape') closeSdkImageLightbox();
      else if (event.key === 'ArrowLeft') stepSdkImageLightbox(-1);
      else if (event.key === 'ArrowRight') stepSdkImageLightbox(1);
      else return;
      event.preventDefault();
      event.stopPropagation();
    }, true);
    sdkImageLightboxKeysBound = true;
  }
  return host;
}

function showSdkImageLightboxItem() {
  const item = sdkImageLightboxItems[sdkImageLightboxIndex];
  const count = sdkImageLightboxItems.length;
  if (!item) return;
  sdkImageLightboxZoom?.reset();
  if (sdkImageLightboxImgEl instanceof HTMLImageElement) {
    sdkImageLightboxImgEl.src = item.href;
    sdkImageLightboxImgEl.alt = item.caption || t('sdkView.imagePreview');
  }
  if (sdkImageLightboxCaptionEl instanceof HTMLElement) {
    const position = count > 1 ? `${sdkImageLightboxIndex + 1} / ${count}` : '';
    sdkImageLightboxCaptionEl.textContent = [position, item.caption].filter(Boolean).join(' · ');
  }
  const prev = sdkImageLightboxEl?.querySelector('.sdk-image-lightbox-prev');
  const next = sdkImageLightboxEl?.querySelector('.sdk-image-lightbox-next');
  if (prev instanceof HTMLButtonElement) {
    prev.hidden = count < 2;
    prev.disabled = sdkImageLightboxIndex <= 0;
  }
  if (next instanceof HTMLButtonElement) {
    next.hidden = count < 2;
    next.disabled = sdkImageLightboxIndex >= count - 1;
  }
}

/** @param {1 | -1} step */
function stepSdkImageLightbox(step) {
  const index = sdkImageLightboxIndex + step;
  if (index < 0 || index >= sdkImageLightboxItems.length) return;
  sdkImageLightboxIndex = index;
  showSdkImageLightboxItem();
}

/**
 * @param {string} href
 * @param {string} [caption]
 * @param {{ gallery?: Array<{ href: string, caption?: string }>, index?: number }} [options]
 *   `gallery` enables previous/next; without `index` it starts at the entry matching `href`.
 */
export function openSdkImageLightbox(href, caption, { gallery, index } = {}) {
  const host = ensureSdkImageLightbox();
  if (!(host instanceof HTMLElement)) return;
  const imageSrc = String(href || '').trim();
  if (!imageSrc) return;
  const items = gallery?.length ? gallery : [{ href: imageSrc, caption }];
  const start = index ?? items.findIndex((item) => item.href === imageSrc);
  sdkImageLightboxItems = items;
  sdkImageLightboxIndex = Math.max(0, Math.min(items.length - 1, start));
  host.hidden = false;
  showSdkImageLightboxItem();
  document.body.classList.add('sdk-image-lightbox-open');
  sdkImageLightboxCloseBtnEl?.focus();
}

const CHAT_MEDIA_URL_RE = /^\/api\/chats\/[A-Za-z0-9_-]{1,64}\/media\/[0-9]{10,16}-[a-f0-9-]{36}\.(?:jpg|png|webp|gif)$/;
const IMAGE_MARKER_RE = /\[image:\s*(\/api\/chats\/\S+?)(?:\s[^\]]*)?\]/g;
const PREVIEW_LINE_RE = /^Preview:\s*(\S+)\s*$/gm;
const CHAT_MEDIA_PATH_RE = /chat-media\/([A-Za-z0-9_-]{1,64})\/([0-9]{10,16}-[a-f0-9-]{36}\.(?:jpg|png|webp|gif))/g;

/**
 * Validated refs of a server `local_images` event: same-origin chat media only,
 * because history records are data and must not choose what the page loads.
 *
 * @param {Record<string, any>} ev
 * @returns {Array<{ source: string, href: string }>}
 */
export function collectLocalImageRefs(ev) {
  if (!Array.isArray(ev?.images)) return [];
  return ev.images
    .map((image) => ({ href: String(image?.href || ''), source: String(image?.source || '') }))
    .filter((image) => CHAT_MEDIA_URL_RE.test(image.href));
}

/**
 * True when a tool output is nothing but `[image: <chat media url> ...]` markers,
 * so the thumbnails say everything and the raw marker text is noise.
 *
 * @param {unknown} text
 * @returns {boolean}
 */
export function isImageOnlyToolOutput(text) {
  const raw = String(text ?? '');
  if (!raw.includes('[image:')) return false;
  const rest = raw.replace(IMAGE_MARKER_RE, '').trim();
  IMAGE_MARKER_RE.lastIndex = 0;
  return rest.length === 0 && raw.trim().length > 0;
}

/**
 * @param {unknown} value
 * @param {string[]} out
 * @param {number} depth
 */
function collectStrings(value, out, depth) {
  if (depth > 6 || out.length > 200) return;
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => collectStrings(v, out, depth + 1));
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => collectStrings(v, out, depth + 1));
}

/**
 * Finds durable chat-media images referenced by a tool event: structured
 * `frame.mediaUrl`, a `Preview: <url>` line in text, or a `chat-media` path in
 * the args. Only same-origin `/api/chats/...` URLs are returned, deduplicated.
 *
 * @param {Record<string, any>} ev
 * @returns {Array<{ source: string, href: string }>}
 */
export function collectToolImageRefs(ev) {
  const refs = [];
  const seen = new Set();
  const filePath = [ev?.args?.file_path, ev?.args?.path].find((value) => typeof value === 'string' && value.trim());
  const add = (href) => {
    if (!CHAT_MEDIA_URL_RE.test(href) || seen.has(href)) return;
    seen.add(href);
    refs.push({ source: filePath ? filePath.trim() : t('sdkView.toolScreenshot'), href });
  };
  if (!ev || typeof ev !== 'object') return refs;
  const result = ev.result;
  const structured = result?.structuredContent?.frame?.mediaUrl ?? result?.frame?.mediaUrl;
  if (typeof structured === 'string') add(structured.trim());
  const texts = [];
  collectStrings(result, texts, 0);
  texts.forEach((text) => {
    PREVIEW_LINE_RE.lastIndex = 0;
    let m;
    while ((m = PREVIEW_LINE_RE.exec(text)) !== null) add(m[1]);
    IMAGE_MARKER_RE.lastIndex = 0;
    while ((m = IMAGE_MARKER_RE.exec(text)) !== null) add(m[1]);
  });
  const argTexts = [];
  collectStrings(ev.args, argTexts, 0);
  argTexts.forEach((text) => {
    CHAT_MEDIA_PATH_RE.lastIndex = 0;
    let m;
    while ((m = CHAT_MEDIA_PATH_RE.exec(text)) !== null) add(`/api/chats/${m[1]}/media/${m[2]}`);
  });
  return refs;
}

import { getCurrentLang, t } from '../../i18n/index.js';
import { getMobileBridge } from '../../core/mobileBridge.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';

/**
 * Messenger-style "paste the image from your clipboard?" chip above the send bar.
 *
 * The web cannot peek at the clipboard silently, so the chip only reads it when the
 * `clipboard-read` permission is already `granted` (the user allowed it once through
 * "Paste from clipboard"). It never triggers a permission prompt by itself, which also
 * means it stays inert on Safari/iOS and Firefox, where that permission is not queryable.
 *
 * Several send bars may exist; one shared set of window listeners runs a single check
 * and shows the chip only in the bar the user touched last.
 */

const SEEN_STORAGE_KEY = 'cretli-clipboard-suggestion-seen';
const SEEN_LIMIT = 20;
const MIN_CHECK_INTERVAL_MS = 1500;
// Long enough to collect several screenshots taken one after another.
const AUTO_HIDE_MS = 120000;
const MAX_STACK = 8;

// Typed loosely: the instance type would refer back to this set through its own closures.
/** @type {Set<any>} */
const instances = new Set();
let lastActive = null;
let globalListenersBound = false;
let lastCheckAt = 0;
let checkInFlight = false;

/**
 * Temporary field diagnostics: phones have no DevTools, so each check outcome is
 * posted to the server client-debug log (reason "clipboard-suggest").
 */
function trace(outcome, extra = {}) {
  try {
    const line = JSON.stringify({ at: new Date().toISOString(), outcome, ...extra });
    void cretliApiFetch(`${window.location.origin || ''}/api/client-debug-log`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-cr-debug-log': '1' },
      body: JSON.stringify({ reason: 'clipboard-suggest', ua: navigator.userAgent || '', lines: [line] }),
      keepalive: true,
    }).catch(() => {});
  } catch {}
}

/**
 * FNV-1a over the image bytes: a cheap identity so the same clipboard image is
 * offered only once. Works without crypto.subtle (plain-HTTP LAN origins).
 * @param {ArrayBuffer} buffer
 */
export function hashImageBytes(buffer) {
  const bytes = new Uint8Array(buffer);
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 1) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${bytes.length}:${hash.toString(16)}`;
}

/** @param {Blob} blob */
export async function clipboardImageKey(blob) {
  if (!blob || typeof blob.arrayBuffer !== 'function') return '';
  try {
    return hashImageBytes(await blob.arrayBuffer());
  } catch {
    return '';
  }
}

function readSeenKeys() {
  try {
    const raw = globalThis.localStorage?.getItem(SEEN_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((key) => typeof key === 'string') : [];
  } catch {
    return [];
  }
}

export function isClipboardImageSeen(key) {
  return !!key && readSeenKeys().includes(key);
}

export function markClipboardImageSeen(key) {
  if (!key) return;
  const keys = readSeenKeys().filter((item) => item !== key);
  keys.push(key);
  try {
    globalThis.localStorage?.setItem(SEEN_STORAGE_KEY, JSON.stringify(keys.slice(-SEEN_LIMIT)));
  } catch {}
}

/** Marks an image the user attached by hand (Ctrl+V, menu) so the chip does not offer it again. */
export async function rememberClipboardImage(blob) {
  markClipboardImageSeen(await clipboardImageKey(blob));
  for (const instance of instances) instance.hide();
}

/**
 * The Android app wraps the page in a WebView, where navigator.clipboard.read() is not
 * usable; the native layer reads the clipboard itself while the app is in front.
 * @returns {Promise<Blob|null>} the first clipboard image, or null.
 */
export async function readNativeClipboardImage(bridge = getMobileBridge()) {
  if (!bridge?.clipboardImages) return null;
  try {
    const { images } = await bridge.clipboardImages();
    const first = Array.isArray(images) ? images[0] : null;
    if (!first?.data) return null;
    const bytes = Uint8Array.from(atob(first.data), (char) => char.charCodeAt(0));
    return new Blob([bytes], { type: String(first.type || 'image/png') });
  } catch {
    return null;
  }
}

/** @returns {Promise<string>} permission state, or 'unsupported' when it cannot be queried. */
export async function getClipboardReadState(nav = globalThis.navigator) {
  if (nav === globalThis.navigator && getMobileBridge()?.clipboardImages) return 'granted';
  if (typeof nav?.clipboard?.read !== 'function') return 'unsupported';
  if (typeof nav?.permissions?.query !== 'function') return 'unsupported';
  try {
    const status = await nav.permissions.query({ name: /** @type {any} */ ('clipboard-read') });
    return String(status?.state || 'unsupported');
  } catch {
    // Firefox and Safari reject the 'clipboard-read' name: no silent reads there.
    return 'unsupported';
  }
}

/** @returns {Promise<boolean>} true only when reading needs no prompt. */
export async function isClipboardReadGranted(nav = globalThis.navigator) {
  return (await getClipboardReadState(nav)) === 'granted';
}

/** @returns {Promise<Blob|null>} the first image on the clipboard, or null. */
export async function readClipboardImage(nav = globalThis.navigator) {
  if (nav === globalThis.navigator && getMobileBridge()?.clipboardImages) return readNativeClipboardImage();
  const items = await nav.clipboard.read();
  for (const item of items || []) {
    const type = (item.types || []).find((value) => value.startsWith('image/'));
    if (type) return item.getType(type);
  }
  return null;
}

function pickTarget() {
  // A dialog composer (priority > 0) wins over the send bar visible behind it.
  let best = null;
  for (const instance of instances) {
    if (instance.priority > 0 && instance.isAvailable() && (!best || instance.priority > best.priority)) best = instance;
  }
  if (best) return best;
  if (lastActive && instances.has(lastActive) && lastActive.isAvailable()) return lastActive;
  for (const instance of instances) {
    if (instance.isAvailable()) return instance;
  }
  return null;
}

/**
 * Moves images still offered in another bar to the active one. An image is marked seen
 * when first shown, so without the hand-over a screenshot detected in the chat bar would
 * never reach the new-chat dialog opened right after it (and back when the dialog closes).
 * @param {ReturnType<typeof createSendBarClipboardSuggestion>['instance']} target
 */
function handOverPendingImages(target) {
  for (const instance of instances) {
    if (instance === target || !instance.pendingCount()) continue;
    for (const blob of instance.takePending()) target.show(blob);
  }
}

/** Runs one shared clipboard check and offers a new image in the active bar. */
export async function runClipboardSuggestionCheck({ force = false, trigger = '' } = {}) {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  const target = pickTarget();
  if (target) handOverPendingImages(target);
  const now = Date.now();
  if (checkInFlight || (!force && now - lastCheckAt < MIN_CHECK_INTERVAL_MS)) return;
  if (!target) {
    trace('no-target', { trigger, bars: instances.size });
    return;
  }
  checkInFlight = true;
  lastCheckAt = now;
  try {
    const state = await getClipboardReadState();
    if (state !== 'granted') {
      trace('not-granted', { trigger, state });
      return;
    }
    let blob = null;
    try {
      blob = await readClipboardImage();
    } catch (error) {
      // NotAllowedError right after the tab becomes visible (document not focused yet):
      // allow the next trigger (focus, tap) to retry immediately.
      lastCheckAt = 0;
      trace('read-failed', { trigger, name: error?.name || '', message: String(error?.message || error || '') });
      return;
    }
    if (!blob) {
      trace('no-image', { trigger });
      return;
    }
    const key = await clipboardImageKey(blob);
    if (!key || isClipboardImageSeen(key)) {
      trace('already-seen', { trigger, key });
      return;
    }
    // Shown once per image: the chip is a hint, not a nag.
    markClipboardImageSeen(key);
    target.show(blob);
    trace('shown', { trigger, key, type: blob.type });
  } finally {
    checkInFlight = false;
  }
}

function bindGlobalListeners() {
  if (globalListenersBound || typeof window === 'undefined') return;
  globalListenersBound = true;
  window.addEventListener('focus', () => { void runClipboardSuggestionCheck({ trigger: 'focus' }); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void runClipboardSuggestionCheck({ trigger: 'visible' });
  });
  // Mobile PWAs often skip window focus on resume and the first read can fail before the
  // document is focused; the first tap afterwards is a reliable moment to retry.
  document.addEventListener('pointerdown', () => { void runClipboardSuggestionCheck({ trigger: 'tap' }); }, { capture: true, passive: true });
  const clipboard = /** @type {any} */ (navigator?.clipboard);
  if (typeof clipboard?.addEventListener === 'function') {
    // clipboardchange (Chrome/Edge): an image copied while Cretli stays in front.
    try { clipboard.addEventListener('clipboardchange', () => { void runClipboardSuggestionCheck({ force: true, trigger: 'clipboardchange' }); }); } catch {}
  }
}

/**
 * @param {{
 *   host: HTMLElement,
 *   root: HTMLElement,
 *   getInputElement: () => (HTMLInputElement|HTMLTextAreaElement|null),
 *   onAccept: (file: File) => void,
 *   onLayoutChange?: () => void,
 *   priority?: number,
 * }} options
 */
export function createSendBarClipboardSuggestion(options) {
  const { host, root, getInputElement, onAccept, onLayoutChange = () => {}, priority = 0 } = options;
  /** @type {Array<{ blob: Blob, url: string }>} newest last */
  let stack = [];
  let hideTimer = null;

  const hide = () => {
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = null;
    for (const item of stack) URL.revokeObjectURL(item.url);
    stack = [];
    if (host.hidden && !host.childElementCount) return;
    host.replaceChildren();
    host.hidden = true;
    onLayoutChange();
  };

  const acceptAll = () => {
    const items = stack.map((item) => item.blob);
    hide();
    items.forEach((blob, index) => {
      const type = blob.type || 'image/png';
      const ext = (type.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '') || 'png';
      onAccept(new File([blob], `clipboard-${Date.now()}-${index + 1}.${ext}`, { type }));
    });
  };

  const render = () => {
    const count = stack.length;
    const card = document.createElement('div');
    card.className = 'send-keys-clipboard-suggestion';

    // Thumbnail pile + label form one compact "paste" chip, like the todo chip.
    const accept = document.createElement('button');
    accept.type = 'button';
    accept.className = 'send-keys-clipboard-suggestion-accept';
    accept.setAttribute('aria-label', t('sendBar.clipboardSuggestionAria'));
    accept.addEventListener('click', acceptAll);

    const thumbs = document.createElement('span');
    thumbs.className = 'send-keys-clipboard-suggestion-thumbs';
    thumbs.setAttribute('aria-hidden', 'true');
    // Newest first, so the latest screenshot sits on top; three are enough for a pile.
    for (const item of stack.slice(-3).reverse()) {
      const thumb = document.createElement('span');
      thumb.className = 'send-keys-clipboard-suggestion-thumb';
      thumb.style.backgroundImage = `url("${item.url}")`;
      thumbs.appendChild(thumb);
    }
    if (count > 1) {
      const badge = document.createElement('span');
      badge.className = 'send-keys-clipboard-suggestion-count';
      badge.textContent = String(count);
      thumbs.appendChild(badge);
    }

    const label = document.createElement('span');
    label.className = 'send-keys-clipboard-suggestion-label';
    if (count === 1) {
      label.textContent = t('sendBar.clipboardSuggestion');
    } else {
      let category = 'other';
      try { category = new Intl.PluralRules(getCurrentLang()).select(count); } catch {}
      if (!['one', 'few', 'many', 'other'].includes(category)) category = 'other';
      label.textContent = t(`sendBar.clipboardSuggestionCount.${category}`, { count });
    }
    accept.append(thumbs, label);

    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'send-keys-clipboard-suggestion-dismiss';
    dismiss.setAttribute('aria-label', t('sendBar.clipboardSuggestionDismiss'));
    dismiss.title = t('sendBar.clipboardSuggestionDismiss');
    const closeIcon = document.createElement('span');
    closeIcon.className = 'mdi mdi-close';
    closeIcon.setAttribute('aria-hidden', 'true');
    dismiss.append(closeIcon);
    dismiss.addEventListener('click', hide);

    card.append(accept, dismiss);
    host.replaceChildren(card);
    host.hidden = false;
    onLayoutChange();
  };

  /** Adds a newly detected clipboard image to the pile instead of replacing it. */
  const show = (blob) => {
    stack.push({ blob, url: URL.createObjectURL(blob) });
    while (stack.length > MAX_STACK) {
      const dropped = stack.shift();
      if (dropped) URL.revokeObjectURL(dropped.url);
    }
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(hide, AUTO_HIDE_MS);
    render();
  };

  const instance = {
    priority,
    show,
    hide,
    pendingCount: () => stack.length,
    /** Returns the offered images (oldest first) and clears this bar. */
    takePending() {
      const blobs = stack.map((item) => item.blob);
      hide();
      return blobs;
    },
    isAvailable() {
      const input = getInputElement();
      return root.isConnected && !!input && !input.readOnly && root.getClientRects().length > 0;
    },
  };

  root.addEventListener('focusin', () => {
    lastActive = instance;
    // Focusing the composer is the most explicit "I am about to write" moment.
    void runClipboardSuggestionCheck({ trigger: 'composer-focus' });
  });
  root.addEventListener('pointerdown', () => { lastActive = instance; });

  instances.add(instance);
  bindGlobalListeners();

  return {
    instance,
    hide,
    destroy() {
      hide();
      instances.delete(instance);
      if (lastActive === instance) lastActive = null;
    },
  };
}

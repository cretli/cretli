/**
 * Page-wide "re-read your data" signal for live chat widgets. Widgets follow server changes through
 * socket frames; a frame sent while the socket was down or the page was asleep is lost, so a widget
 * re-reads its state after a chat socket reconnects, when the page becomes visible again after a
 * while in the background, and when the browser comes back online. Bursts (several chat sockets
 * reconnecting at once) are coalesced into one event. Dependency-injected for node tests.
 */

export const WIDGET_RESYNC_EVENT = 'cretli:widgets-resync';
/** A short tab switch does not need a re-read: the socket stayed up and frames kept arriving. */
export const WIDGET_RESYNC_MIN_HIDDEN_MS = 10_000;
export const WIDGET_RESYNC_DEBOUNCE_MS = 300;

/**
 * @param {{
 *   win: { addEventListener: Function, removeEventListener: Function, dispatchEvent: (event: any) => boolean },
 *   doc: { addEventListener: Function, removeEventListener: Function, visibilityState?: string },
 *   now?: () => number,
 *   setTimer?: (fn: () => void, ms: number) => any,
 *   clearTimer?: (handle: any) => void,
 *   createEvent?: (reason: string) => any,
 *   minHiddenMs?: number,
 *   debounceMs?: number,
 * }} deps
 */
export function createWidgetResync(deps) {
  const now = deps.now || (() => Date.now());
  const setTimer = deps.setTimer || ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer || ((handle) => clearTimeout(handle));
  const createEvent = deps.createEvent || ((reason) => new CustomEvent(WIDGET_RESYNC_EVENT, { detail: { reason } }));
  const minHiddenMs = Number.isFinite(deps.minHiddenMs) ? Number(deps.minHiddenMs) : WIDGET_RESYNC_MIN_HIDDEN_MS;
  const debounceMs = Number.isFinite(deps.debounceMs) ? Number(deps.debounceMs) : WIDGET_RESYNC_DEBOUNCE_MS;
  /** @type {any} */
  let timer = null;
  let pendingReason = '';
  /** @type {number | null} */
  let hiddenAt = deps.doc.visibilityState === 'hidden' ? now() : null;
  let installed = false;

  /** @param {string} reason */
  function request(reason) {
    if (!pendingReason) pendingReason = reason;
    if (timer) return;
    timer = setTimer(() => {
      timer = null;
      const fired = pendingReason;
      pendingReason = '';
      deps.win.dispatchEvent(createEvent(fired));
    }, debounceMs);
  }

  const onVisibility = () => {
    if (deps.doc.visibilityState === 'hidden') {
      hiddenAt = now();
      return;
    }
    const since = hiddenAt;
    hiddenAt = null;
    if (since != null && now() - since >= minHiddenMs) request('visible');
  };
  const onOnline = () => request('online');

  return {
    request,
    install() {
      if (installed) return;
      installed = true;
      deps.doc.addEventListener('visibilitychange', onVisibility);
      deps.win.addEventListener('online', onOnline);
    },
    uninstall() {
      if (!installed) return;
      installed = false;
      deps.doc.removeEventListener('visibilitychange', onVisibility);
      deps.win.removeEventListener('online', onOnline);
      if (timer) clearTimer(timer);
      timer = null;
      pendingReason = '';
    },
  };
}

/** @type {ReturnType<typeof createWidgetResync> | null} */
let pageResync = null;

function ensurePageResync() {
  if (pageResync || typeof window === 'undefined' || typeof document === 'undefined') return pageResync;
  pageResync = createWidgetResync({ win: window, doc: document });
  pageResync.install();
  return pageResync;
}

/**
 * Ask every live widget to re-read (coalesced). Called by the chat transport after a reconnect.
 *
 * @param {string} reason
 */
export function requestWidgetResync(reason) {
  ensurePageResync()?.request(reason);
}

/**
 * @param {(event: Event) => void} listener
 * @returns {() => void} unsubscribe
 */
export function onWidgetResync(listener) {
  if (typeof window === 'undefined') return () => {};
  ensurePageResync();
  window.addEventListener(WIDGET_RESYNC_EVENT, listener);
  return () => window.removeEventListener(WIDGET_RESYNC_EVENT, listener);
}

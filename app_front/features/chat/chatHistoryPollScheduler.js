/**
 * Fallback scheduler for the chat history revision poll.
 *
 * History head changes arrive as `chatHistoryRevisions` frames on the chat-list
 * WebSocket channel. HTTP polling is only a fallback while no socket is open:
 * it starts at `baseMs` and doubles up to `maxMs`. While a socket is open, or
 * while the tab is hidden, no timer is armed at all. Exactly one refresh runs
 * whenever the push channel comes up (changes made while it was down are not
 * lost; this also covers boot) and one when the tab becomes visible again.
 *
 * Pure and DOM-free: time, visibility and socket state are injected, so the
 * behaviour is testable without a browser.
 */

/** Window event a chat socket dispatches when it opens or closes (push channel state). */
export const CHAT_SOCKET_STATE_EVENT = 'cretli:chat-socket-state';

let socketStateDispatchQueued = false;

/**
 * Tell the history poll scheduler that a chat socket opened, closed or was detached.
 * Coalesced and deferred to the next task, so the caller has finished updating
 * `chat.ws` before the scheduler reads the socket state.
 */
export function dispatchChatSocketStateChanged() {
  if (socketStateDispatchQueued) return;
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  socketStateDispatchQueued = true;
  setTimeout(() => {
    socketStateDispatchQueued = false;
    try {
      window.dispatchEvent(new CustomEvent(CHAT_SOCKET_STATE_EVENT));
    } catch (_) {}
  }, 0);
}

/**
 * The periodic full chat-list read (title sync) is a fallback too: titles and
 * removals arrive as `chatsChanged` frames while any chat socket is open.
 *
 * @param {Array<{ ws?: { readyState?: number } | null }>} list
 * @returns {boolean}
 */
export function shouldSkipChatTitlesSync(list) {
  return Array.isArray(list) && list.some((chat) => chat?.ws?.readyState === 1);
}

export const HISTORY_FALLBACK_POLL_BASE_MS = 15_000;
export const HISTORY_FALLBACK_POLL_MAX_MS = 120_000;
/** Boot without an open socket: first pass after this delay unless a socket opens first. */
export const HISTORY_FALLBACK_POLL_START_DELAY_MS = 1_500;

/**
 * @typedef {object} HistoryPollSchedulerDeps
 * @property {() => boolean} isHidden
 * @property {() => boolean} isPushConnected at least one list-subscribed socket is open
 *   and its frames are authoritative for this client
 * @property {() => boolean} [isFixedCadence] keep polling at `baseMs` without backoff
 *   (push is known not to be authoritative, e.g. a multi-instance room bus)
 * @property {(reason: string) => void} refresh runs one poll pass
 * @property {(fn: () => void, ms: number) => any} [setTimer]
 * @property {(id: any) => void} [clearTimer]
 * @property {number} [baseMs]
 * @property {number} [maxMs]
 * @property {number} [startDelayMs]
 */

/**
 * @param {HistoryPollSchedulerDeps} deps
 */
export function createHistoryPollScheduler(deps) {
  const setTimer = deps.setTimer || ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer || ((id) => clearTimeout(id));
  const baseMs = Math.max(1, Number(deps.baseMs) || HISTORY_FALLBACK_POLL_BASE_MS);
  const maxMs = Math.max(baseMs, Number(deps.maxMs) || HISTORY_FALLBACK_POLL_MAX_MS);
  const startDelayMs = Math.max(0, Number.isFinite(deps.startDelayMs) ? Number(deps.startDelayMs) : HISTORY_FALLBACK_POLL_START_DELAY_MS);
  /** @type {any} */
  let timerId = null;
  let delayMs = baseMs;
  /** Push state seen by the last evaluation. */
  let lastConnected = false;
  let started = false;

  function clear() {
    if (timerId !== null) {
      clearTimer(timerId);
      timerId = null;
    }
  }

  /**
   * @param {number} ms
   * @param {boolean} backoff
   */
  function arm(ms, backoff) {
    if (timerId !== null) return;
    timerId = setTimer(() => {
      timerId = null;
      if (!started || deps.isHidden()) return;
      if (deps.isPushConnected()) {
        evaluate();
        return;
      }
      deps.refresh('fallback');
      if (backoff && deps.isFixedCadence?.() !== true) delayMs = Math.min(maxMs, delayMs * 2);
      evaluate();
    }, ms);
  }

  /** Re-read visibility and socket state and arm or drop the fallback timer. */
  function evaluate() {
    if (!started) return;
    const connected = deps.isPushConnected();
    const cameUp = connected && !lastConnected;
    lastConnected = connected;
    if (deps.isHidden()) {
      clear();
      return;
    }
    if (connected) {
      clear();
      delayMs = baseMs;
      // The push sweep only reports changes after it saw this socket: one catch-up pass.
      if (cameUp) deps.refresh('reconnect');
      return;
    }
    arm(delayMs, true);
  }

  return {
    /** Boot: one refresh now (socket open) or after a short delay (fallback). */
    start() {
      if (started) return;
      started = true;
      lastConnected = false;
      delayMs = baseMs;
      if (deps.isHidden()) return;
      if (deps.isPushConnected()) {
        evaluate();
        return;
      }
      arm(startDelayMs, false);
    },
    stop() {
      started = false;
      clear();
      delayMs = baseMs;
      lastConnected = false;
    },
    /** A chat socket opened or closed. */
    onSocketStateChanged() {
      evaluate();
    },
    /** Visibility changed: hidden drops the timer, visible runs one refresh. */
    onVisibilityChanged() {
      if (!started) return;
      if (deps.isHidden()) {
        clear();
        return;
      }
      lastConnected = deps.isPushConnected();
      delayMs = baseMs;
      deps.refresh('visible');
      evaluate();
    },
    /** Tests and diagnostics. */
    getState() {
      return { armed: timerId !== null, delayMs, started, lastConnected };
    },
  };
}

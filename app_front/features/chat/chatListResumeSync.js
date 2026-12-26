/**
 * Refreshes the chat list after the page becomes visible again (mobile PWA
 * resume). The resume path in chatTransport only reconnects the active chat,
 * so chats created elsewhere while the page was hidden (another device,
 * widget, agent run) stayed invisible until the next explicit action that
 * reloads the list. A socket that reconnects while the page is visible missed
 * list frames the same way.
 */

const RESUME_SYNC_DEFER_MS = 1200;

/**
 * State machine for the resume refresh. Tests can inject timer fakes.
 *
 * @param {{
 *   refresh: (query: { skipAutoSelect: boolean, forceRefresh?: boolean }) => unknown,
 *   setTimeoutFn?: typeof setTimeout,
 *   clearTimeoutFn?: typeof clearTimeout,
 *   deferMs?: number,
 * }} dependencies
 */
export function createChatListResumeSync({
  refresh,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  deferMs = RESUME_SYNC_DEFER_MS,
}) {
  let armed = false;
  let timerId = null;
  /** Frames were lost, so a recently loaded list must not count as fresh. */
  let missedFrames = false;

  function trigger() {
    if (!armed) return;
    armed = false;
    if (timerId != null) clearTimeoutFn(timerId);
    timerId = setTimeoutFn(() => {
      timerId = null;
      const query = missedFrames ? { skipAutoSelect: true, forceRefresh: true } : { skipAutoSelect: true };
      missedFrames = false;
      Promise.resolve()
        .then(() => refresh(query))
        .catch(() => {});
    }, deferMs);
  }

  return {
    onHidden() {
      armed = true;
    },
    onVisible() {
      trigger();
    },
    onPageshow(persisted) {
      if (!persisted) return;
      armed = true;
      trigger();
    },
    /** @param {boolean} visible a hidden page refreshes when it is shown */
    onReconnect(visible) {
      missedFrames = true;
      armed = true;
      if (visible) trigger();
    },
    cancel() {
      missedFrames = false;
      if (timerId != null) clearTimeoutFn(timerId);
      timerId = null;
      armed = false;
    },
  };
}

/**
 * @param {{
 *   refresh: (query: { skipAutoSelect: boolean, forceRefresh?: boolean }) => unknown,
 *   deferMs?: number,
 * }} dependencies
 */
export function initChatListResumeSync(dependencies) {
  const sync = createChatListResumeSync(dependencies);
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) sync.onHidden();
      else sync.onVisible();
    });
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('pageshow', (event) => sync.onPageshow(event?.persisted === true));
    window.addEventListener('cretli-chat-socket-reconnected', () => {
      sync.onReconnect(typeof document === 'undefined' || !document.hidden);
    });
  }
  return sync;
}

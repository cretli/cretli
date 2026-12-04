/**
 * One refresh coordinator for every todo widget on the page. Todo writes from this tab (the Todo
 * panel, another card) and `cretli:todo-changed` events (the `todosChanged` frame) are coalesced
 * into a single cache invalidation plus one notification per burst; all widgets then re-read the
 * same shared list request. Writes outside `/api/todos` are ignored. Dependency-injected so the
 * logic runs in node tests; cr-todo-widget.js wires the browser instance.
 */

/** Same-tab writes come in bursts (start + settled per request, several requests per action). */
export const TODO_WIDGET_REFRESH_DEBOUNCE_MS = 250;

/**
 * @param {{ url?: string, phase?: string } | undefined} write
 * @returns {boolean}
 */
export function isTodoApiWrite(write) {
  const raw = String(write?.url || '');
  if (!raw) return false;
  let pathname = '';
  try { pathname = new URL(raw, 'http://local.invalid').pathname; } catch { return false; }
  return pathname === '/api/todos' || pathname.startsWith('/api/todos/');
}

/**
 * @param {{
 *   subscribeWrites: (listener: (write?: { url?: string, phase?: string }) => void) => () => void,
 *   subscribeChanges: (listener: () => void) => () => void,
 *   invalidate: () => void,
 *   setTimer?: (fn: () => void, ms: number) => any,
 *   clearTimer?: (handle: any) => void,
 *   delayMs?: number,
 * }} deps
 */
export function createTodoWidgetRefreshCoordinator(deps) {
  const setTimer = deps.setTimer || ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer || ((handle) => clearTimeout(handle));
  const delayMs = Number.isFinite(deps.delayMs) ? Number(deps.delayMs) : TODO_WIDGET_REFRESH_DEBOUNCE_MS;
  /** @type {Set<(updates?: Record<string, any>[]) => void>} */
  const subscribers = new Set();
  /** @type {any} */
  let timer = null;
  /** @type {Array<() => void>} */
  let unsubscribers = [];
  /** Counter of widget-originated writes already applied locally via `applyItems`. */
  let suppressedWrites = 0;

  function flush() {
    timer = null;
    deps.invalidate();
    for (const listener of [...subscribers]) {
      try { listener(); } catch (_) { /* one widget must not stop the others */ }
    }
  }

  function schedule() {
    if (timer !== null) clearTimer(timer);
    timer = setTimer(flush, delayMs);
  }

  /** @param {{ url?: string, phase?: string } | undefined} write */
  function onWrite(write) {
    // React once the write has settled; the `start` notification precedes the server change.
    if (write?.phase === 'start' || !isTodoApiWrite(write)) return;
    if (suppressedWrites > 0) {
      suppressedWrites -= 1;
      return;
    }
    schedule();
  }

  function stop() {
    for (const unsubscribe of unsubscribers) unsubscribe();
    unsubscribers = [];
    if (timer !== null) clearTimer(timer);
    timer = null;
    suppressedWrites = 0;
  }

  return Object.freeze({
    /**
     * @param {(updates?: Record<string, any>[]) => void} listener called once per coalesced burst,
     *   or immediately with `updates` when a widget already received the patched items
     * @returns {() => void} unsubscribe; the last one detaches the global listeners
     */
    subscribe(listener) {
      subscribers.add(listener);
      if (!unsubscribers.length) unsubscribers = [deps.subscribeWrites(onWrite), deps.subscribeChanges(schedule)];
      return () => {
        subscribers.delete(listener);
        if (!subscribers.size) stop();
      };
    },
    /**
     * Apply updated rows returned directly by a widget's own PATCH to every mounted widget right
     * away, invalidating the shared list cache for other views without scheduling a redundant full
     * list re-fetch for the widget's own write.
     *
     * @param {Record<string, any>[]} updates
     */
    applyItems(updates) {
      if (!Array.isArray(updates) || !updates.length) return;
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      } else {
        // The API write hook may still fire after this call in tests or custom transports.
        suppressedWrites += 1;
      }
      deps.invalidate();
      for (const listener of [...subscribers]) {
        try { listener(updates); } catch (_) { /* one widget must not stop the others */ }
      }
    },
    /** For tests and diagnostics. */
    get size() { return subscribers.size; },
    get pending() { return timer !== null; },
  });
}

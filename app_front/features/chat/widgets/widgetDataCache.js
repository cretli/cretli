/**
 * Page-wide read cache for chat widgets. A widget element is recreated on every markdown repaint,
 * so without it each repaint starts from "Loading widget…" and reads everything again. Cached data
 * paints at once; a read is skipped only while the value is very fresh, concurrent reads of one key
 * share a request, and every attempt is time-bounded and retried so a stalled server cannot leave a
 * card loading forever. Memory only: it lives and dies with the page. Dependency-injected for node
 * tests.
 */
import { onCretliApiWrite } from '../../../lib/cretliApiRequest.js';
import { WIDGET_RESYNC_EVENT } from './widgetResync.js';

/** Long enough to absorb the repaints of one streaming answer, short enough to go unnoticed. */
export const WIDGET_FRESH_MS = 5_000;
export const WIDGET_CACHE_MAX_ENTRIES = 200;
export const WIDGET_REQUEST_TIMEOUT_MS = 15_000;
/** Pause before each retry; the array length is the number of retries. */
export const WIDGET_RETRY_DELAYS_MS = Object.freeze([1_000, 3_000]);
/** Window events after which a cached value may no longer match the server. */
const EXPIRING_EVENTS = ['cr-chat-widget-changed', 'cr-decisions-changed', 'cretli:todo-changed', WIDGET_RESYNC_EVENT];

/**
 * A failed widget read. `transient` failures (timeout, network, 408, 429, 5xx) are retried and
 * must not wipe an already painted card; the others are the server's definitive answer.
 */
export class WidgetReadError extends Error {
  /**
   * @param {string} message
   * @param {{ status?: number }} [info]
   */
  constructor(message, { status = 0 } = {}) {
    super(message);
    this.status = status;
    this.transient = !status || status === 408 || status === 429 || status >= 500;
  }
}

/** @param {unknown} error */
export function isTransientWidgetError(error) {
  return !(error instanceof WidgetReadError) || error.transient;
}

/**
 * Run one attempt with a deadline, retrying transient failures. The deadline also covers reading
 * the body, and holds even when `attempt` ignores the abort signal.
 *
 * @template T
 * @param {(signal: AbortSignal) => Promise<T>} attempt
 * @param {{ timeoutMs?: number, retryDelaysMs?: readonly number[], sleep?: (ms: number) => Promise<unknown> }} [options]
 * @returns {Promise<T>}
 */
export async function retryWidgetRead(attempt, options = {}) {
  const timeoutMs = options.timeoutMs ?? WIDGET_REQUEST_TIMEOUT_MS;
  const delays = options.retryDelaysMs ?? WIDGET_RETRY_DELAYS_MS;
  const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  for (let index = 0; ; index += 1) {
    const controller = new AbortController();
    /** @type {any} */
    let timer = null;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new WidgetReadError('widget_timeout'));
      }, timeoutMs);
    });
    try {
      return await Promise.race([attempt(controller.signal), deadline]);
    } catch (error) {
      if (index >= delays.length || !isTransientWidgetError(error)) throw error;
      await sleep(delays[index]);
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * @param {{ now?: () => number, freshMs?: number, maxEntries?: number }} [options]
 */
export function createWidgetDataCache(options = {}) {
  const now = options.now || (() => Date.now());
  const freshMs = options.freshMs ?? WIDGET_FRESH_MS;
  const maxEntries = options.maxEntries ?? WIDGET_CACHE_MAX_ENTRIES;
  /** @type {Map<string, { value: any, at: number, epoch: number }>} insertion order = recency */
  const entries = new Map();
  /** @type {Map<string, { epoch: number, promise: Promise<any> }>} */
  const inFlight = new Map();
  let epoch = 0;

  function store(key, value, version, partial = false) {
    entries.delete(key);
    entries.set(key, { value, at: partial ? -Infinity : now(), epoch: version });
    while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
  }

  return {
    /** Last known value, however old. */
    peek(key) {
      return entries.get(key)?.value;
    },

    /** True when the value is recent and nothing has changed since it was read. */
    isFresh(key) {
      const hit = entries.get(key);
      return Boolean(hit) && hit.epoch === epoch && now() - hit.at < freshMs;
    },

    /** Keep the values for instant paint, but make every next read go to the server. */
    expireAll() {
      epoch += 1;
    },

    delete(key) {
      entries.delete(key);
      inFlight.delete(key);
    },

    /**
     * Read through the cache's in-flight table. `loader` returns `{ value, partial? }`; a partial
     * value is kept for painting but is never considered fresh.
     *
     * @param {string} key
     * @param {(seed: (relatedKey: string, value: any) => void) => Promise<{ value: any, partial?: boolean }>} loader
     * @param {{ force?: boolean }} [opts] `force` ignores a request already in flight
     */
    read(key, loader, { force = false } = {}) {
      const running = inFlight.get(key);
      if (!force && running && running.epoch === epoch) return running.promise;
      const slot = { epoch, promise: /** @type {Promise<any>} */ (Promise.resolve()) };
      inFlight.set(key, slot);
      // Optional related rows from the same response must never replace a direct read. After an
      // invalidation they keep the old epoch: they paint at once, and the next read re-fetches them.
      const seed = (relatedKey, value) => {
        if (inFlight.get(key) !== slot || inFlight.has(relatedKey)
          || entries.has(relatedKey)) return;
        store(relatedKey, value, slot.epoch);
      };
      slot.promise = Promise.resolve().then(() => loader(seed)).then(({ value, partial }) => {
        if (inFlight.get(key) === slot) store(key, value, slot.epoch, partial);
        return value;
      }).finally(() => {
        if (inFlight.get(key) === slot) inFlight.delete(key);
      });
      return slot.promise;
    },
  };
}

export const widgetDataCache = createWidgetDataCache();

// Registered at import, so these run before the listeners of any widget element: the re-reads
// they trigger already see an expired cache.
// These POSTs carry read filters, presence or diagnostics. They run during
// chat selection and must not invalidate an in-flight card on every poll.
export function affectsWidgetData({ method, url }) {
  if (method !== 'POST') return true;
  const path = new URL(url, 'https://localhost').pathname;
  return !/^\/api\/(?:client-debug-log|client-instances\/heartbeat|chats\/(?:history-batch|history-revisions-batch|[^/]+\/seen))$/.test(path);
}

onCretliApiWrite((write) => {
  if (affectsWidgetData(write)) widgetDataCache.expireAll();
});
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  for (const type of EXPIRING_EVENTS) window.addEventListener(type, () => widgetDataCache.expireAll());
}

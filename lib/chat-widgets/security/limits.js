/**
 * Sliding-window rate limiter used for the `tools/call` budget of sandboxed widgets and for the
 * audit ingestion route. In memory: a restart resets the windows, which only ever relaxes a limit
 * that protects against a runaway View, never an authorization decision.
 */

/**
 * @param {{ limit: number | (() => number), windowMs?: number, now?: () => number, maxKeys?: number }} options
 */
export function createRateLimiter({ limit, windowMs = 60_000, now = () => Date.now(), maxKeys = 2000 }) {
  /** @type {Map<string, number[]>} */
  const hits = new Map();
  const currentLimit = () => Math.max(1, Math.floor(Number(typeof limit === 'function' ? limit() : limit) || 1));

  return Object.freeze({
    /**
     * Records one hit for `key` when it fits the window.
     * @param {string} key
     * @returns {{ ok: true, remaining: number } | { ok: false, retryAfterMs: number, limit: number }}
     */
    hit(key) {
      const at = now();
      const max = currentLimit();
      const list = (hits.get(key) || []).filter((stamp) => at - stamp < windowMs);
      if (list.length >= max) {
        hits.set(key, list);
        return { ok: false, retryAfterMs: Math.max(1, windowMs - (at - list[0])), limit: max };
      }
      list.push(at);
      hits.delete(key);
      hits.set(key, list);
      // Bounded memory: the oldest keys go first.
      while (hits.size > maxKeys) hits.delete(/** @type {string} */ (hits.keys().next().value));
      return { ok: true, remaining: max - list.length };
    },
    /** @param {string} key */
    reset(key) { hits.delete(key); },
  });
}

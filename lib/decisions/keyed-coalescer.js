/**
 * Per-key coalescing of an expensive idempotent job (the workspace decision-card sync).
 *
 * At most one run per key is in flight. Callers that arrive while it runs share one queued follow-up run, which
 * starts only after the running one settled, so it sees every write made before the callers asked. A storm of
 * triggers (todo changes, GET polls, post-response effects) therefore costs at most two runs, never a stack.
 *
 * @template T
 * @param {(key: string) => Promise<T>} job
 * @returns {{ run: (key: string) => Promise<T>, active: () => number }}
 */
export function createKeyedCoalescer(job) {
  /** @type {Map<string, { current: Promise<T> | null, queued: Promise<T> | null }>} */
  const entries = new Map();
  function run(key) {
    const entry = entries.get(key) || { current: null, queued: null };
    entries.set(key, entry);
    if (entry.queued) return entry.queued;
    const launch = () => {
      const current = Promise.resolve().then(() => job(key));
      entry.current = current;
      const clear = () => {
        if (entry.current !== current) return;
        entry.current = null;
        if (!entry.queued && entries.get(key) === entry) entries.delete(key);
      };
      current.then(clear, clear);
      return current;
    };
    if (!entry.current) return launch();
    entry.queued = entry.current.catch(() => {}).then(() => { entry.queued = null; return launch(); });
    return entry.queued;
  }
  return { run, active: () => entries.size };
}

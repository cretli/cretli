import v8 from 'node:v8';

/**
 * Hands unused memory back to the system after a peak.
 *
 * V8 keeps the pages of collected objects for reuse and releases them only in a "reduce memory" collection. It
 * starts one by itself when the process has been almost idle for several seconds, which a server with running agents
 * rarely is, so the size reached at boot stayed for hours. `--optimize-for-size` makes that same incremental
 * collection run on a busy process too. It is switched on for a few seconds and off again, because left on it would
 * also favour small over fast compiled code.
 *
 * "Unaccounted" is resident memory that is neither the main heap nor buffers: held pages, but also worker heaps and
 * native libraries. What a release leaves behind is therefore remembered as the floor for the next decision.
 */

const MB = 1024 * 1024;

export const MEMORY_RELEASE_DEFAULTS = Object.freeze({
  checkMs: 60_000,
  /** Boot allocates in waves; releasing in between would only slow it down. */
  startDelayMs: 3 * 60_000,
  minGapMs: 10 * 60_000,
  /** First release: unaccounted memory that is worth a collection. */
  firstExcessBytes: 800 * MB,
  /** Later releases: growth above what the previous one left behind. */
  growthBytes: 400 * MB,
  pollMs: 1000,
  /** Longest time the flag stays on. */
  maxActiveMs: 30_000,
  /** Drop that counts as "the collection has run". */
  releasedBytes: 200 * MB,
});

/** @param {{ rss: number, heapTotal: number, external: number }} memory */
export function unaccountedBytes(memory) {
  return Math.max(0, memory.rss - memory.heapTotal - memory.external);
}

/**
 * @param {Partial<typeof MEMORY_RELEASE_DEFAULTS> & {
 *   readMemory?: () => { rss: number, heapTotal: number, external: number },
 *   setReduceMode?: (on: boolean) => void,
 *   now?: () => number,
 *   log?: (line: string) => void,
 * }} [options]
 */
export function createMemoryRelease(options = {}) {
  const settings = { ...MEMORY_RELEASE_DEFAULTS, ...options };
  const readMemory = options.readMemory || (() => process.memoryUsage());
  const setReduceMode = options.setReduceMode
    || ((on) => v8.setFlagsFromString(on ? '--optimize-for-size' : '--no-optimize-for-size'));
  const now = options.now || (() => performance.now());
  const log = options.log || ((line) => console.log(line));
  /** @type {NodeJS.Timeout | null} */
  let timer = null;
  /** @type {{ startedAt: number, rss: number, excess: number } | null} */
  let active = null;
  /** @type {number | null} */
  let floor = null;
  let lastFinishedAt = -Infinity;

  /** @param {number} delay */
  function schedule(delay) {
    timer = setTimeout(tick, delay);
    timer.unref?.();
  }

  function tick() {
    try {
      step();
    } catch (error) {
      if (active) setReduceMode(false);
      active = null;
      timer = null;
      log(`[memory] release disabled: ${error instanceof Error ? error.message : error}`);
      return;
    }
    schedule(active ? settings.pollMs : settings.checkMs);
  }

  /** One check: start a release, finish the running one, or do nothing. Returns whether a release is running. */
  function step() {
    const memory = readMemory();
    const excess = unaccountedBytes(memory);
    const at = now();
    if (!active) {
      const limit = floor === null ? settings.firstExcessBytes : Math.max(settings.firstExcessBytes, floor + settings.growthBytes);
      if (excess < limit || at - lastFinishedAt < settings.minGapMs) return false;
      active = { startedAt: at, rss: memory.rss, excess };
      setReduceMode(true);
      return true;
    }
    if (active.excess - excess < settings.releasedBytes && at - active.startedAt < settings.maxActiveMs) return true;
    setReduceMode(false);
    log(`[memory] released unused pages: rss ${Math.round(active.rss / MB)} -> ${Math.round(memory.rss / MB)} MB in ${Math.round((at - active.startedAt) / 1000)} s`);
    active = null;
    floor = excess;
    lastFinishedAt = at;
    return false;
  }

  return {
    step,
    start() {
      if (!timer) schedule(settings.startDelayMs);
    },
    stop() {
      if (timer) clearTimeout(timer);
      timer = null;
      if (active) setReduceMode(false);
      active = null;
    },
  };
}

/** Start the release for this process; `CRETLI_MEMORY_RELEASE=0` turns it off. */
export function startMemoryRelease() {
  if (process.env.CRETLI_MEMORY_RELEASE === '0') return null;
  const release = createMemoryRelease();
  release.start();
  return release;
}

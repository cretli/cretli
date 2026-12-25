/**
 * Non-essential boot work, run after the runtime is ready: one task at a time,
 * with a quiet window first and a pause between tasks so the first requests
 * after a restart never queue behind retention or repair passes.
 */
import { bootPhase } from './boot-log.js';
import { withPerformanceContext } from './server-health/loop-blocks.js';

/** Quiet window after runtime-ready before the first deferred task. */
export const BOOT_DEFER_DEFAULT_MS = 60_000;
/** Pause between two deferred tasks. */
export const BOOT_DEFER_GAP_MS = 5_000;

/**
 * @param {Record<string, string | undefined>} [env]
 * @returns {number} `CRETLI_BOOT_DEFER_MS` (0 runs immediately) or the default
 */
export function resolveBootDeferMs(env = process.env) {
  const raw = env.CRETLI_BOOT_DEFER_MS;
  const value = Number(raw);
  return raw != null && raw !== '' && Number.isFinite(value) && value >= 0 ? value : BOOT_DEFER_DEFAULT_MS;
}

/**
 * @param {{ delayMs?: number, gapMs?: number, setTimeoutFn?: Function, clearTimeoutFn?: Function,
 *   onPhase?: (name: string) => void, onError?: (name: string, error: unknown) => void }} [options]
 */
export function createBootTaskQueue(options = {}) {
  const delayMs = options.delayMs ?? resolveBootDeferMs();
  const gapMs = options.gapMs ?? Math.min(BOOT_DEFER_GAP_MS, delayMs);
  const setTimeoutFn = options.setTimeoutFn || setTimeout;
  const clearTimeoutFn = options.clearTimeoutFn || clearTimeout;
  const onPhase = options.onPhase || ((name) => { bootPhase(name); });
  /** @type {Array<{ name: string, run: () => unknown }>} */
  const tasks = [];
  let timer = null;
  let stopped = false;

  function arm(ms) {
    timer = setTimeoutFn(next, ms);
    timer?.unref?.();
  }

  async function next() {
    timer = null;
    const task = tasks.shift();
    if (!task || stopped) return;
    try {
      await withPerformanceContext(`boot: ${task.name}`, () => task.run());
      onPhase(`deferred-${task.name}`);
    } catch (error) {
      options.onError?.(task.name, error);
    }
    if (tasks.length && !stopped) arm(gapMs);
  }

  return {
    /** @param {string} name @param {() => unknown} run */
    add(name, run) { tasks.push({ name, run }); },
    start() {
      if (stopped || timer || !tasks.length) return;
      arm(delayMs);
    },
    stop() {
      stopped = true;
      if (timer) clearTimeoutFn(timer);
      timer = null;
      tasks.length = 0;
    },
  };
}

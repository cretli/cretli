/**
 * Shared runner for recurring, subject-less background jobs (for example the
 * idle-chat auto-archive sweep). Wake-up rows are single-fire episodes, so a
 * periodic job is not modelled as one. The runner has no dependency on the
 * wake-up scheduler, so it also works while the delegation runtime is degraded.
 */

import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { Worker } from 'node:worker_threads';
import { runAsStorageBackground } from './storage/fair-queue.js';
import { withPerformanceContext } from './server-health/loop-blocks.js';

const MAX_ERROR_LENGTH = 200;

/**
 * Synchronous work budget of one background slice. Background jobs (retention,
 * backup, janitor) yield the event loop once a slice has run this long, so an
 * interactive request never waits behind more than about one slice.
 */
export const BACKGROUND_SLICE_MS = 10;

/** @returns {Promise<void>} resolves on the next turn of the event loop (after pending I/O). */
export function yieldToLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Cooperative slice budget: call `maybeYield()` between small units of work;
 * it yields the loop once `budgetMs` of synchronous work has accumulated.
 *
 * @param {number} [budgetMs]
 * @param {() => number} [now]
 * @returns {{ maybeYield: () => Promise<void> | null, yields: () => number }}
 */
export function createSliceBudget(budgetMs = BACKGROUND_SLICE_MS, now = () => performance.now()) {
  let sliceStart = now();
  let count = 0;
  return {
    // Returns null (no await needed) while the slice still has budget, so hot loops avoid a microtask per item.
    maybeYield() {
      if (now() - sliceStart < budgetMs) return null;
      count += 1;
      return yieldToLoop().then(() => { sliceStart = now(); });
    },
    yields: () => count,
  };
}

/**
 * Map `items` through `fn` in slices of at most `budgetMs` synchronous work,
 * yielding the loop between slices.
 *
 * @template T, R
 * @param {Iterable<T>} items
 * @param {(item: T, index: number) => R} fn
 * @param {{ budgetMs?: number }} [options]
 * @returns {Promise<R[]>}
 */
export async function mapInSlices(items, fn, options = {}) {
  const budget = createSliceBudget(options.budgetMs);
  /** @type {R[]} */
  const out = [];
  let index = 0;
  for (const item of items) {
    out.push(fn(item, index));
    index += 1;
    const pause = budget.maybeYield();
    if (pause) await pause;
  }
  return out;
}

/** Worker source of {@link removeTreeOffThread}. */
const REMOVE_TREE_WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
require('node:fs').rmSync(workerData.target, { recursive: true, force: true });
parentPort.postMessage(true);
`;

/**
 * Recursive delete in a worker thread. `fs.promises.rm` walks a large tree with
 * main-thread work and blocked the loop for tens of milliseconds on a
 * `node_modules` or old backup directory. Falls back to `fs.promises.rm` when
 * no worker can be started.
 *
 * @param {string} target
 * @returns {Promise<void>}
 */
export async function removeTreeOffThread(target) {
  try {
    await new Promise((resolve, reject) => {
      const worker = new Worker(REMOVE_TREE_WORKER_SOURCE, { eval: true, workerData: { target } });
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', (code) => reject(new Error(`remove worker exited with ${code}`)));
    });
  } catch {
    await fs.promises.rm(target, { recursive: true, force: true });
  }
}

/**
 * Run a periodic/maintenance job as background work: its storage requests
 * without an explicit priority use the `background` queue class
 * (lib/storage/worker-protocol.md).
 *
 * @template T
 * @param {() => T} fn
 * @returns {T}
 */
export function runBackgroundJob(fn) {
  return runAsStorageBackground(fn);
}

/**
 * @typedef {{
 *   id: string,
 *   label: string,
 *   intervalMs: number,
 *   settingKey: string,
 *   runOnStart?: boolean,
 *   jitterMs?: number,
 *   isEnabled: () => boolean,
 *   run: (ctx: { now: number }) => unknown,
 * }} PeriodicJob
 */

/**
 * @typedef {{
 *   enabled: boolean,
 *   running: boolean,
 *   lastRunAt: string|null,
 *   lastDurationMs: number|null,
 *   maxDurationMs: number,
 *   runs: number,
 *   lastResult: unknown,
 *   lastError: string|null,
 *   skipped: number,
 * }} PeriodicJobState
 */

/** Last-run measurements for jobs that are not driven by the runner (for example watcher tick passes). */
const externalTimings = new Map();

/**
 * Record one run of a named periodic task so /api/health can show where
 * periodic work lands. Cheap: one Map write per call.
 *
 * @param {string} id
 * @param {{ durationMs: number, at?: number, skipped?: boolean }} sample
 */
export function recordJobTiming(id, sample) {
  const prev = externalTimings.get(id) || { runs: 0, skipped: 0, lastRunAt: null, lastDurationMs: null, maxDurationMs: 0 };
  if (sample.skipped) {
    externalTimings.set(id, { ...prev, skipped: prev.skipped + 1 });
    return;
  }
  const durationMs = Math.max(0, Math.round(Number(sample.durationMs) || 0));
  externalTimings.set(id, {
    runs: prev.runs + 1,
    skipped: prev.skipped,
    lastRunAt: new Date(sample.at ?? Date.now()).toISOString(),
    lastDurationMs: durationMs,
    maxDurationMs: Math.max(prev.maxDurationMs, durationMs),
  });
}

/** Runs `fn` and records its duration under `id`. */
export function timeJob(id, fn) {
  const startedAt = Date.now();
  try {
    return fn();
  } finally {
    recordJobTiming(id, { durationMs: Date.now() - startedAt, at: startedAt });
  }
}

/** Async variant of {@link timeJob}; the duration covers the awaited promise. */
export async function timeJobAsync(id, fn) {
  const startedAt = Date.now();
  try {
    return await fn();
  } finally {
    recordJobTiming(id, { durationMs: Date.now() - startedAt, at: startedAt });
  }
}

/** @returns {Array<{ id: string, runs: number, skipped: number, lastRunAt: string|null, lastDurationMs: number|null, maxDurationMs: number }>} */
export function getExternalJobTimings() {
  return [...externalTimings.entries()].map(([id, v]) => ({ id, ...v }));
}

export function resetExternalJobTimings() {
  externalTimings.clear();
}

function shortError(error) {
  const text = String(error?.message || error || 'error');
  return text.length > MAX_ERROR_LENGTH ? `${text.slice(0, MAX_ERROR_LENGTH)}…` : text;
}

function readEnabled(job) {
  try {
    return Boolean(job.isEnabled());
  } catch {
    return false;
  }
}

/**
 * @param {{ now?: () => number, setTimeoutFn?: Function, clearTimeoutFn?: Function, setIntervalFn?: Function, clearIntervalFn?: Function, random?: () => number }} [deps]
 */
export function createPeriodicJobRunner(deps = {}) {
  const now = deps.now || Date.now;
  const setTimeoutFn = deps.setTimeoutFn || setTimeout;
  const clearTimeoutFn = deps.clearTimeoutFn || clearTimeout;
  const setIntervalFn = deps.setIntervalFn || setInterval;
  const clearIntervalFn = deps.clearIntervalFn || clearInterval;
  const random = deps.random || Math.random;
  /** @type {Map<string, { job: PeriodicJob, state: PeriodicJobState, interval: any, boot: any, jitterMs?: number }>} */
  const entries = new Map();
  let started = false;
  /** Earliest time and spacing of boot runs; survives a re-registration of the same job. */
  let bootNotBefore = 0;
  let bootStagger = 0;

  function unref(handle) {
    if (handle && typeof handle.unref === 'function') handle.unref();
    return handle;
  }

  /**
   * @returns {Promise<'disabled'|'already_running'|'ok'|'error'>} outcome of this attempt
   */
  async function execute(entry) {
    const { job, state } = entry;
    state.enabled = readEnabled(job);
    if (!state.enabled) return 'disabled';
    if (state.running) {
      state.skipped += 1;
      return 'already_running';
    }
    state.running = true;
    const startedAt = now();
    let outcome = /** @type {'ok'|'error'} */ ('ok');
    try {
      // Every registered periodic job is background work for the storage queue.
      const result = await withPerformanceContext(`job: ${job.id}`, () => runBackgroundJob(() => job.run({ now: now() })));
      state.lastResult = result === undefined ? null : result;
      state.lastError = null;
    } catch (error) {
      state.lastError = shortError(error);
      outcome = 'error';
    } finally {
      state.running = false;
      state.lastDurationMs = Math.max(0, now() - startedAt);
      state.maxDurationMs = Math.max(state.maxDurationMs, state.lastDurationMs);
      state.runs += 1;
      state.lastRunAt = new Date(now()).toISOString();
    }
    return outcome;
  }

  function arm(entry) {
    const { job } = entry;
    // Jitter spreads job starts so periodic jobs do not land in the same second.
    // A job without jitterMs keeps the original timing (boot run at 0).
    const jitter = Number(job.jitterMs) > 0 ? Math.floor(random() * Number(job.jitterMs)) : 0;
    entry.jitterMs = jitter;
    const startInterval = () => {
      entry.interval = unref(setIntervalFn(() => { void execute(entry); }, job.intervalMs));
    };
    if (job.runOnStart !== false) {
      const order = [...entries.values()].filter((item) => item.job.runOnStart !== false).indexOf(entry);
      const quiet = bootNotBefore > now() ? bootNotBefore - now() + Math.max(0, order) * bootStagger : 0;
      entry.boot = unref(setTimeoutFn(() => {
        entry.boot = null;
        void execute(entry);
        if (jitter > 0) startInterval();
      }, quiet + jitter));
      if (jitter > 0) return;
    } else if (jitter > 0) {
      entry.boot = unref(setTimeoutFn(() => {
        entry.boot = null;
        startInterval();
      }, jitter));
      return;
    }
    startInterval();
  }

  function disarm(entry) {
    if (entry.boot) clearTimeoutFn(entry.boot);
    if (entry.interval) clearIntervalFn(entry.interval);
    entry.boot = null;
    entry.interval = null;
  }

  /** @param {PeriodicJob} job */
  function register(job) {
    if (!job || !job.id || !(Number(job.intervalMs) > 0) || typeof job.run !== 'function') {
      throw new Error('invalid periodic job');
    }
    const previous = entries.get(job.id);
    if (previous) disarm(previous);
    const entry = {
      job,
      boot: null,
      interval: null,
      state: { enabled: readEnabled(job), running: false, lastRunAt: null, lastDurationMs: null, maxDurationMs: 0, runs: 0, lastResult: null, lastError: null, skipped: 0 },
    };
    entries.set(job.id, entry);
    if (started) arm(entry);
  }

  /**
   * @param {{ bootDelayMs?: number, bootStaggerMs?: number }} [options] hold the boot runs back
   *   and space them out; intervals are unaffected
   */
  function start(options = {}) {
    if (started) return;
    started = true;
    bootNotBefore = Number(options.bootDelayMs) > 0 ? now() + Number(options.bootDelayMs) : 0;
    bootStagger = Number(options.bootStaggerMs) > 0 ? Number(options.bootStaggerMs) : 0;
    for (const entry of entries.values()) arm(entry);
  }

  function stop() {
    started = false;
    for (const entry of entries.values()) disarm(entry);
  }

  function getJobsStatus() {
    return [...entries.values()].map(({ job, state }) => ({
      id: job.id,
      label: job.label || job.id,
      intervalMs: job.intervalMs,
      enabled: readEnabled(job),
      settingKey: job.settingKey || '',
      running: state.running,
      lastRunAt: state.lastRunAt,
      lastDurationMs: state.lastDurationMs,
      maxDurationMs: state.maxDurationMs,
      runs: state.runs,
      lastResult: state.lastResult,
      lastError: state.lastError,
      skipped: state.skipped,
    }));
  }

  /** Run one job now and return a detailed result for API consumers. */
  async function runNowDetailed(id) {
    const entry = entries.get(id);
    if (!entry) return false;
    const status = await execute(entry);
    return {
      ok: status === 'ok',
      status,
      ...(status === 'error' ? { error: entry.state.lastError } : {}),
    };
  }

  /**
   * Legacy-compatible one-shot run. Known ids resolve to true even if gated;
   * unknown ids resolve to false. Use runNowDetailed when the outcome matters.
   *
   * @param {string} id
   * @returns {Promise<boolean>}
   */
  async function runNow(id) {
    return Boolean(await runNowDetailed(id));
  }

  /** @param {string} id */
  function has(id) {
    return entries.has(id);
  }

  return { register, start, stop, getJobsStatus, runNow, runNowDetailed, has };
}

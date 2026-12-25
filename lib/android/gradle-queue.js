import { workloadPressure } from '../host-pressure.js';
/**
 * Bounded FIFO queue dedicated to Gradle / Android build commands.
 *
 * Kept separate from the AVD pool queue (`lib/android/pool.js`) and the ADB
 * operation scheduler (`lib/android/device-lease.js`) so heavy builds never
 * starve ADB screenshots/input or AVD status checks, and vice versa.
 *
 * Lowering `maxGradleBuilds` never cancels or disturbs already running builds;
 * it only gates subsequent queued starts. Cancelling a queued or running build
 * affects only that request's own entry/AbortController.
 */

import crypto from 'node:crypto';
import { androidError } from './adb.js';
import { ANDROID_POOL_DEFAULTS, normalizeAndroidPoolSettings, onAndroidPoolSettingsChanged } from './pool-settings.js';
import { getAndroidPoolSettings } from '../persist/settings.js';
import { getAndroidDiagnostics } from './diagnostics.js';

export const DEFAULT_MAX_GRADLE_QUEUE = 8;

/**
 * @param {{
 *   getSettings?: (() => Record<string, any>) | null,
 *   maxConcurrency?: number | null,
 *   maxQueue?: number,
 *   pressure?: () => number,
 *   now?: () => number,
 *   diagnostics?: ReturnType<typeof getAndroidDiagnostics> | null,
 * }} [options]
 */
export function createGradleQueue(options = {}) {
  const readPressure = options.pressure || workloadPressure;
  const now = options.now || Date.now;
  const maxQueue = () => Math.max(1, Number(options.maxQueue) || normalizeAndroidPoolSettings(options.getSettings?.() || getAndroidPoolSettings()).maxGradleQueue);
  const diag = () => options.diagnostics || getAndroidDiagnostics();

  function maxConcurrency() {
    const pressure = readPressure();
    if (pressure >= 2) return 0;
    if (pressure === 1) return 1;
    return Math.min(configuredConcurrency(), 2);
  }

  function configuredConcurrency() {
    if (Number.isInteger(options.maxConcurrency) && options.maxConcurrency >= 1) {
      return options.maxConcurrency;
    }
    const raw = typeof options.getSettings === 'function'
      ? options.getSettings()
      : (getAndroidPoolSettings() || ANDROID_POOL_DEFAULTS);
    return normalizeAndroidPoolSettings(raw).maxGradleBuilds;
  }

  /** @type {Map<string, { requestId: string, owner: string | null, controller: AbortController, startedAt: number }>} */
  const running = new Map();
  /** @type {Array<Record<string, any>>} */
  const queue = [];

  function removeQueued(entry) {
    const idx = queue.indexOf(entry);
    if (idx >= 0) queue.splice(idx, 1);
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener('abort', entry.onAbort);
      entry.onAbort = null;
    }
  }

  function startEntry(entry) {
    const waitMs = Math.max(0, now() - entry.enqueuedAt);
    diag().recordQueueWait?.('gradle', waitMs);
    const controller = new AbortController();
    const onOuterAbort = () => {
      diag().recordCancel?.('running');
      controller.abort();
    };
    if (entry.signal) {
      if (entry.signal.aborted) {
        diag().recordCancel?.('queued');
        entry.reject(androidError('build-cancelled', 409));
        return;
      }
      entry.signal.addEventListener('abort', onOuterAbort, { once: true });
    }
    running.set(entry.requestId, {
      requestId: entry.requestId,
      owner: entry.owner,
      controller,
      startedAt: now(),
    });
    Promise.resolve()
      .then(() => entry.fn({ signal: controller.signal, waitMs, requestId: entry.requestId }))
      .then(entry.resolve, entry.reject)
      .finally(() => {
        if (entry.signal) entry.signal.removeEventListener('abort', onOuterAbort);
        running.delete(entry.requestId);
        pump();
      });
  }

  let settingsTimer = null;
  function watchSettings() {
    if (settingsTimer || !queue.length) return;
    settingsTimer = setTimeout(() => { settingsTimer = null; pump(); watchSettings(); }, readPressure() >= 2 ? 1000 : 25);
    settingsTimer.unref?.();
  }

  function pump() {
    const limit = maxConcurrency();
    while (running.size < limit && queue.length > 0) {
      const next = queue.shift();
      if (!next || next.settled) continue;
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener('abort', next.onAbort);
        next.onAbort = null;
      }
      if (next.signal?.aborted) {
        next.settled = true;
        diag().recordCancel?.('queued');
        next.reject(androidError('build-cancelled', 409));
        continue;
      }
      next.settled = true;
      startEntry(next);
    }
  }

  /**
   * Executes a Gradle/build task within the bounded Gradle queue.
   * @template T
   * @param {(ctx: { signal: AbortSignal, waitMs: number, requestId: string }) => Promise<T>} fn
   * @param {{ signal?: AbortSignal | null, requestId?: string | null, owner?: string | null }} [opts]
   * @returns {Promise<T>}
   */
  function run(fn, { signal = null, requestId = null, owner = null } = {}) {
    if (signal?.aborted) {
      diag().recordCancel?.('queued');
      return Promise.reject(androidError('build-cancelled', 409));
    }
    const id = String(requestId || crypto.randomUUID());
    return new Promise((resolve, reject) => {
      const entry = {
        requestId: id,
        owner: owner ? String(owner) : null,
        fn,
        signal,
        enqueuedAt: now(),
        settled: false,
        onAbort: null,
        resolve,
        reject,
      };
      if (running.size < maxConcurrency() && queue.length === 0) {
        entry.settled = true;
        startEntry(entry);
        return;
      }
      if (queue.length >= maxQueue()) {
        reject(androidError('gradle-queue-full', 429));
        return;
      }
      if (signal) {
        entry.onAbort = () => {
          if (entry.settled) return;
          entry.settled = true;
          removeQueued(entry);
          diag().recordCancel?.('queued');
          reject(androidError('build-cancelled', 409));
          pump();
        };
        signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      queue.push(entry);
      watchSettings();
    });
  }

  /**
   * Cancels only matching queued or running build tasks by `requestId` or `owner`.
   * Never touches unrelated tasks.
   */
  function cancel({ requestId = null, owner = null } = {}) {
    if (!requestId && !owner) return { cancelled: false, queued: 0, running: 0 };
    let cancelledQueued = 0;
    let cancelledRunning = 0;
    for (const entry of [...queue]) {
      const matchId = requestId ? entry.requestId === requestId : true;
      const matchOwner = owner ? entry.owner === owner : true;
      if (!matchId || !matchOwner || entry.settled) continue;
      entry.settled = true;
      removeQueued(entry);
      diag().recordCancel?.('queued');
      entry.reject(androidError('build-cancelled', 409));
      cancelledQueued++;
    }
    for (const activeEntry of [...running.values()]) {
      const matchId = requestId ? activeEntry.requestId === requestId : true;
      const matchOwner = owner ? activeEntry.owner === owner : true;
      if (!matchId || !matchOwner) continue;
      diag().recordCancel?.('running');
      activeEntry.controller.abort();
      cancelledRunning++;
    }
    if (cancelledQueued > 0) pump();
    return {
      cancelled: cancelledQueued + cancelledRunning > 0,
      queued: cancelledQueued,
      running: cancelledRunning,
    };
  }

  function stats() {
    return {
      active: running.size,
      queued: queue.length,
      maxConcurrency: maxConcurrency(),
      maxQueue: maxQueue(),
      runningIds: [...running.keys()],
    };
  }

  const unsubscribe = options.getSettings ? () => {} : onAndroidPoolSettingsChanged(pump);
  return { run, cancel, stats, pump, dispose: () => { unsubscribe(); if (settingsTimer) clearTimeout(settingsTimer); } };
}

let shared = null;
/** Process-wide Gradle build queue shared by test-runner and deploy builds. */
export function getAndroidGradleQueue() {
  if (!shared) shared = createGradleQueue();
  return shared;
}
/** Test hook; null restores a fresh queue on next use. */
export function setAndroidGradleQueue(queue) { shared = queue; }

import { withTimeout } from './with-timeout.js';

export const EXTERNAL_STOP_TOTAL_MS = 36_000;
export const EXTERNAL_STOP_PREPARE_MS = 20_000;
export const EXTERNAL_STOP_EXIT_RESERVE_MS = 1_000;

/**
 * Bound the wait itself; a timed-out task must not be awaited by a later stage.
 * @template T
 * @param {() => T | Promise<T>} work
 * @param {number} deadlineAt
 * @param {string} [code]
 * @param {() => number} [now]
 * @returns {Promise<T>}
 */
export function runBeforeDeadline(work, deadlineAt, code = 'external_stop_deadline', now = Date.now) {
  if (now() >= deadlineAt) return Promise.reject(Object.assign(new Error(code), { code }));
  return withTimeout(Promise.resolve().then(work), Math.max(1, deadlineAt - now()), code);
}

/** Share one absolute deadline between preparation and teardown. */
export async function runExternalStop({ prepare, shutdown, wasPrepared = () => false, onPreparationError = (_error) => {},
  now = Date.now, totalMs = EXTERNAL_STOP_TOTAL_MS, prepareMs = EXTERNAL_STOP_PREPARE_MS,
  exitReserveMs = EXTERNAL_STOP_EXIT_RESERVE_MS, startedAt = now() }) {
  const deadlineAt = startedAt + totalMs - exitReserveMs;
  const prepareDeadlineAt = Math.min(startedAt + prepareMs, deadlineAt);
  let prepared = false;
  try {
    await runBeforeDeadline(() => prepare({ deadlineAt: prepareDeadlineAt }), prepareDeadlineAt, 'external_stop_prepare_deadline', now);
    prepared = true;
  } catch (error) {
    prepared = wasPrepared() || error?.externalStopPrepared === true;
    onPreparationError(error);
  }
  return runBeforeDeadline(() => shutdown({ deadlineAt, prepared }), deadlineAt, 'external_stop_shutdown_deadline', now);
}

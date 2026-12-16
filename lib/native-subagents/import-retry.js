/**
 * Post-turn native history import with bounded retries. Storage reports `io`/`busy` both for
 * transient faults (SQLITE_IOERR, EAGAIN, a full queue; `retryable: true`) and for permanent
 * refusals (a result over the worker size limit, an invalid payload; `retryable: false`). A
 * transient failure is retried with backoff; a permanent one is logged once per chat and code,
 * because the same import runs again after every turn and would otherwise flood the log.
 */
const TRANSIENT_CODES = new Set(['busy', 'EAGAIN', 'EBUSY', 'EMFILE', 'ENFILE', 'ETIMEDOUT']);
const DEFAULT_DELAYS_MS = [500, 2000];
const MAX_LOGGED = 2048;
const logged = new Set();

/** @param {any} error */
export function isTransientNativeImportError(error) {
  if (typeof error?.retryable === 'boolean') return error.retryable;
  return TRANSIENT_CODES.has(String(error?.code || ''));
}

const sleep = (ms) => new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); });

/**
 * @param {{ chatId: string, harness: string, run: () => Promise<unknown>, log?: (...args: unknown[]) => void, delaysMs?: number[], wait?: (ms: number) => Promise<unknown> }} options
 * @returns {Promise<{ ok: boolean, attempts: number, code?: string }>}
 */
export async function runNativeHistoryImport({ chatId, harness, run, log = console.warn, delaysMs = DEFAULT_DELAYS_MS, wait = sleep }) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await run();
      return { ok: true, attempts: attempt + 1 };
    } catch (error) {
      const code = String(/** @type {any} */ (error)?.code || 'error');
      // A deleted or foreign parent is an expected end state, not an import failure.
      if (code === 'parent_not_found') return { ok: false, attempts: attempt + 1, code };
      if (isTransientNativeImportError(error) && attempt < delaysMs.length) {
        await wait(delaysMs[attempt]);
        continue;
      }
      const key = `${harness}\u0000${chatId}\u0000${code}`;
      if (!logged.has(key)) {
        if (logged.size >= MAX_LOGGED) logged.delete(logged.values().next().value);
        logged.add(key);
        const operation = /** @type {any} */ (error)?.details?.operation;
        log(`[${harness}] native subagent import failed`, code, ...(operation ? [operation] : []), `chat=${chatId}`, `attempts=${attempt + 1}`);
      }
      return { ok: false, attempts: attempt + 1, code };
    }
  }
}

/** Test hook: forget which failures were already logged. */
export function resetNativeImportLogForTests() { logged.clear(); }

/** Wait for the captured task only; a reused id or PID never authorizes another signal. */

export async function terminateOwnedRun(taskRuns, runId, { timeoutMs = 3000, now = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), isAlive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } } } = {}) {
  const run = taskRuns.get(runId);
  if (!run) return { ok: true, alreadyExited: true };
  const pid = run.pty?.pid;
  if (!run.exited) { try { run.pty?.kill(); } catch { /* Await exit confirmation even if the PTY is already closing. */ } }
  const deadline = now() + timeoutMs;
  for (;;) {
    const exited = run.exitPromise ? run.exited === true : (!pid || !isAlive(pid));
    if (exited && (!pid || !isAlive(pid))) {
      if (taskRuns.get(runId) === run) taskRuns.delete(runId);
      return { ok: true };
    }
    if (now() >= deadline) return { ok: false, error: 'app-cleanup-timeout' };
    await sleep(Math.min(25, Math.max(1, deadline - now())));
  }
}

/**
 * Race only inert asynchronous work. Callers must clean up owned runs after cancellation.
 * @param {Promise<unknown>} work
 * @param {{ signal?: AbortSignal, deadline?: number, now?: () => number }} [options]
 */
export function awaitStartWork(work, { signal, deadline, now = Date.now } = {}) {
  return new Promise((resolve, reject) => {
    let timer;
    const finish = (fn, value) => { clearTimeout(timer); signal?.removeEventListener('abort', abort); fn(value); };
    const abort = () => finish(reject, Object.assign(new Error('app-start-cancelled'), { code: 'app-start-cancelled', status: 499 }));
    Promise.resolve(work).then(value => finish(resolve, value), error => finish(reject, error));
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener('abort', abort, { once: true });
    if (deadline !== undefined) timer = setTimeout(() => finish(reject, Object.assign(new Error('app-start-timeout'), { code: 'app-start-timeout', status: 504 })), Math.max(0, deadline - now()));
  });
}

/**
 * Pure server health logic for the connection dialog: turns one `/api/health`
 * probe into a named state. No DOM and no app imports, so every state is testable.
 *
 * The inline boot overlay in public/index.html cannot import modules, so it repeats
 * the timeout and slow-response thresholds; its test checks they stay in step.
 */

export const HEALTH_TIMEOUT_MS = 5000;
export const HEALTH_RECHECK_MS = 3000;
export const SLOW_RESPONSE_MS = 1500;
export const HIGH_EVENT_LOOP_LAG_MS = 500;

/** Why an answering server counts as busy: a slow answer, or stalls it reported itself. */
export const BUSY_CAUSE = {
  slow: 'slow',
  stalls: 'stalls',
};

export const SERVER_STATE = {
  starting: 'starting',
  stopping: 'stopping',
  available: 'available',
  busy: 'busy',
  notResponding: 'notResponding',
  unreachable: 'unreachable',
};

/**
 * @param {unknown} health
 * @returns {number} the worst event loop delay the server reported, in ms
 */
function readEventLoopLagMs(health) {
  const lag = /** @type {any} */ (health)?.eventLoopLagMs;
  const value = Number(typeof lag === 'number' ? lag : lag?.p99);
  return Number.isFinite(value) ? value : 0;
}

/**
 * @param {{ health?: any, durationMs?: number, timedOut?: boolean }} probe
 * @returns {{ state: string, phase: string, durationMs: number, cause: string, lagMs: number }}
 */
export function classifyHealthProbe({ health = null, durationMs = 0, timedOut = false }) {
  const lagMs = readEventLoopLagMs(health);
  const result = (state, phase = '', cause = '') => (
    { state, phase, durationMs: Math.max(0, Math.round(durationMs)), cause, lagMs }
  );
  if (timedOut) return result(SERVER_STATE.notResponding);
  if (health?.ok !== true) return result(SERVER_STATE.unreachable);
  const lifecycle = health.lifecycle;
  if (lifecycle?.state === 'booting') return result(SERVER_STATE.starting, String(lifecycle.phase || ''));
  if (lifecycle?.state === 'stopping') return result(SERVER_STATE.stopping, String(lifecycle.phase || ''));
  // A slow answer is what the user feels, so it wins over the reported stalls.
  if (durationMs >= SLOW_RESPONSE_MS) return result(SERVER_STATE.busy, '', BUSY_CAUSE.slow);
  if (lagMs >= HIGH_EVENT_LOOP_LAG_MS) return result(SERVER_STATE.busy, '', BUSY_CAUSE.stalls);
  return result(SERVER_STATE.available);
}

/** @param {string} state */
export function isAnsweringState(state) {
  return state !== SERVER_STATE.notResponding && state !== SERVER_STATE.unreachable;
}

/**
 * Health data of one dialog opening. `reset()` on a new opening drops everything,
 * so nothing measured before (possibly before a server restart) is shown again.
 * `startedAt` and `answeredAt` come from the last answer of this opening.
 */
export function createHealthSession({ now = Date.now } = {}) {
  const session = {
    /** @type {ReturnType<typeof classifyHealthProbe> | null} */
    probe: null,
    answeredAt: 0,
    startedAt: 0,
    silentSinceAt: 0,
    reset() {
      session.probe = null;
      session.answeredAt = 0;
      session.startedAt = 0;
      session.silentSinceAt = now();
    },
    /** @param {{ health?: any, durationMs?: number, timedOut?: boolean }} result */
    record(result) {
      session.probe = classifyHealthProbe(result);
      if (!isAnsweringState(session.probe.state)) {
        if (!session.silentSinceAt) session.silentSinceAt = session.answeredAt || now();
        return;
      }
      session.answeredAt = now();
      session.startedAt = Number(result.health?.startedAt) || 0;
      session.silentSinceAt = 0;
    },
  };
  return session;
}

/**
 * Runs one health request with a client timeout. Never rejects.
 *
 * @param {(signal: AbortSignal) => Promise<any>} request resolves with the parsed health body
 * @param {{ timeoutMs?: number, now?: () => number }} [options]
 * @returns {Promise<{ health: any, durationMs: number, timedOut: boolean }>}
 */
export function probeServerHealth(request, { timeoutMs = HEALTH_TIMEOUT_MS, now = Date.now } = {}) {
  const startedAt = now();
  const controller = new AbortController();
  return new Promise((resolve) => {
    const finish = (health, timedOut) => {
      clearTimeout(timer);
      resolve({ health, durationMs: now() - startedAt, timedOut });
    };
    const timer = setTimeout(() => {
      controller.abort();
      finish(null, true);
    }, timeoutMs);
    Promise.resolve()
      .then(() => request(controller.signal))
      .then((health) => finish(health, false), () => finish(null, false));
  });
}

/**
 * Repeats a probe while started. The next run is scheduled only after the previous
 * one settled, so requests never overlap; results of a stopped run are dropped.
 *
 * @param {{ probe: () => Promise<any>, onResult: (result: any) => void, intervalMs?: number }} options
 */
export function createHealthPoller({ probe, onResult, intervalMs = HEALTH_RECHECK_MS }) {
  let active = false;
  let inFlight = false;
  let generation = 0;
  let timer = null;

  function run() {
    clearTimeout(timer);
    timer = null;
    if (!active || inFlight) return;
    inFlight = true;
    const runGeneration = generation;
    probe().then((result) => {
      inFlight = false;
      if (!active) return;
      // A restart while this request was in flight: ask again right away.
      if (runGeneration !== generation) {
        run();
        return;
      }
      onResult(result);
      timer = setTimeout(run, intervalMs);
    });
  }

  return {
    start() {
      active = true;
      generation += 1;
      run();
    },
    stop() {
      active = false;
      generation += 1;
      clearTimeout(timer);
      timer = null;
    },
  };
}

/**
 * Terminal row state: a terminal that never opened a socket is not a failure.
 *
 * @param {{ _connectionStatus?: string } | null | undefined} activeTerminal
 * @param {string} headerStatus
 * @returns {string} the header status, or 'notOpened'
 */
export function resolveTerminalRowStatus(activeTerminal, headerStatus) {
  if (headerStatus === 'disconnected' && !activeTerminal?._connectionStatus) return 'notOpened';
  return headerStatus;
}

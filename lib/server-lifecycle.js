/**
 * Coarse server lifecycle for clients: `booting` until the deferred post-listen boot
 * finished, then `ready`, and `stopping` from the first shutdown phase. Exposed on the
 * pre-auth `/api/health` (phase names only, no data) so a restarting UI can say what
 * the server is doing instead of showing a bare spinner.
 */

/** @typedef {'booting' | 'ready' | 'stopping'} ServerLifecycleState */

/** @type {ServerLifecycleState} */
let state = 'booting';
let phase = '';
let stateSince = Date.now();
let planned = false;

/**
 * Records the latest boot phase name (from `bootPhase`). Ignored once booted.
 * @param {string} name
 * @returns {void}
 */
export function noteBootPhase(name) {
  if (state !== 'booting') return;
  phase = String(name || '').slice(0, 80);
}

/** @returns {void} */
export function markServerReady() {
  if (state !== 'booting') return;
  state = 'ready';
  phase = '';
  stateSince = Date.now();
}

/**
 * @param {{ planned?: boolean }} [options]
 * @returns {boolean} true on the first call
 */
export function markServerStopping(options = {}) {
  if (state === 'stopping') return false;
  state = 'stopping';
  phase = '';
  planned = options.planned === true;
  stateSince = Date.now();
  return true;
}

/**
 * @param {number} [now]
 * @returns {{ state: ServerLifecycleState, phase: string, sinceMs: number, planned: boolean }}
 */
export function getServerLifecycleSnapshot(now = Date.now()) {
  return { state, phase, sinceMs: Math.max(0, now - stateSince), planned };
}

/** Test hook. */
export function resetServerLifecycleForTests() {
  state = 'booting';
  phase = '';
  stateSince = Date.now();
  planned = false;
}

/**
 * Post-response effects of a resolved decision card (docs/decision-cards.md, "Post-response effects").
 *
 * A resolve writes the answer and a durable `postEffects` marker in the same `decided` transaction, answers the
 * client, and only then runs the heavy follow-up work here: the continuation (needs_human answers) and the
 * workspace card sync. The marker is the outbox:
 * - `pending`: queued, not settled yet (also what a crash between the response and the effect leaves behind);
 * - `failed`: the last attempt threw; `lastError`/`lastErrorAt`/`attempts` are the visible trace and a retry is
 *   scheduled with backoff. After `maxAttempts` failed attempts the marker is `failed` with `terminal: true`:
 *   no timer, no restart replay, no further revision bumps or broadcasts; only a manual `retry` re-arms it;
 * - `done`: every effect ran.
 * On start the server replays every non-terminal `pending`/`failed` marker (`replayPending`, paged). Each effect
 * is idempotent: the continuation claims `saved -> applying` with a compare-and-swap and the sync is a
 * reconciliation.
 */
import { applyDecisionContinuation } from './decision-continuation.js';
import { getDecision, listDecisionsWithPendingEffects, updateDecisionPostEffects } from './decision-store.js';

/** Effects in execution order: the continuation first (cheap, user-visible), then the workspace sync. */
export const DECISION_POST_EFFECTS = Object.freeze(['continuation', 'sync']);
export const DEFAULT_RETRY_DELAYS_MS = Object.freeze([1000, 5000, 30_000, 120_000, 600_000]);
/** Failed attempts after which an effect stops retrying on its own (a permanently failing effect, e.g. a removed workspace). */
export const DEFAULT_MAX_EFFECT_ATTEMPTS = 5;
/** Cards per page of the restart replay; every page is settled before the next one is read. */
export const DEFAULT_REPLAY_PAGE_SIZE = 200;
/** Longest wait for one replay page to settle; a hung handler must not stall the rest of the backlog. */
export const DEFAULT_REPLAY_PAGE_WAIT_MS = 30_000;

/** Marker stored with the `decided` transition. */
export function queuedPostEffects(at = new Date().toISOString(), effects = DECISION_POST_EFFECTS) {
  return { status: 'pending', effects: [...effects], done: [], attempts: 0, queuedAt: at };
}

/** Continuation statuses that mean the effect has not run yet (the apply lost a store write or never started). */
const UNSETTLED_CONTINUATION = new Set(['saved']);

/**
 * Default effect handlers. `continuation` throws when the stored continuation is still unapplied so the runner
 * retries; a continuation that settled as `failed` (scope changed, todo gone) is its own visible, human-retryable
 * outcome and is not retried here.
 * @param {string} dataDir
 * @param {(dataDir: string, workspaceFolder: string) => Promise<unknown>} syncCards
 */
export function defaultPostEffectHandlers(dataDir, syncCards) {
  return {
    continuation: async (card) => {
      if (!card.continuation) return card;
      const next = await applyDecisionContinuation(dataDir, card.id);
      if (next?.continuation && UNSETTLED_CONTINUATION.has(next.continuation.status) && !next.supersededBy) {
        throw new Error('continuation not applied');
      }
      return next;
    },
    sync: async (card) => { await syncCards(dataDir, card.workspaceFolder); },
  };
}

/**
 * @param {{
 *   dataDir: string,
 *   handlers: Record<string, (card: any) => Promise<any>>,
 *   retryDelaysMs?: readonly number[],
 *   maxAttempts?: number,
 *   replayPageSize?: number,
 *   replayPageWaitMs?: number,
 *   log?: (...args: any[]) => void,
 * }} options
 */
export function createDecisionEffectsRunner({
  dataDir, handlers, retryDelaysMs = DEFAULT_RETRY_DELAYS_MS, maxAttempts = DEFAULT_MAX_EFFECT_ATTEMPTS,
  replayPageSize = DEFAULT_REPLAY_PAGE_SIZE, replayPageWaitMs = DEFAULT_REPLAY_PAGE_WAIT_MS, log = console.error,
}) {
  /** @type {Map<string, { continuation: Promise<any>, done: Promise<any> }>} */
  const inflight = new Map();
  /** @type {Map<string, NodeJS.Timeout>} */
  const retryTimers = new Map();
  /**
   * Manual re-arm generation per card. `retry` bumps it before resetting the marker; a run that started under an
   * older generation must not record its failure over that reset (its `marker.attempts` is stale) and leaves the
   * re-run to the job `retry` chains after it.
   * @type {Map<string, number>}
   */
  const rearms = new Map();
  let stopped = false;

  const delayFor = (attempts) => retryDelaysMs[Math.min(retryDelaysMs.length - 1, Math.max(0, attempts - 1))];

  /** Write the marker, re-reading once when a concurrent writer replaced its generation. */
  async function writeMarker(card, patch, event) {
    const queuedAt = card.postEffects?.queuedAt;
    return updateDecisionPostEffects(dataDir, card.id, patch, { ...(queuedAt ? { expectQueuedAt: queuedAt } : {}), ...(event ? { event } : {}) });
  }

  function scheduleRetry(id, attempts) {
    if (stopped || retryTimers.has(id)) return;
    const timer = setTimeout(() => {
      retryTimers.delete(id);
      void run(id).done.catch(() => {});
    }, delayFor(attempts));
    timer.unref?.();
    retryTimers.set(id, timer);
  }

  async function execute(id, signalContinuation) {
    if (stopped) { signalContinuation(null); return null; }
    const rearm = rearms.get(id) || 0;
    const rearmedSince = () => (rearms.get(id) || 0) !== rearm;
    let card = await getDecision(dataDir, id);
    const marker = card?.postEffects;
    // A terminal marker waits for a manual `retry`; a stray run (replay page, old timer) must not re-execute it.
    if (!card || card.status !== 'decided' || !marker || marker.status === 'done' || marker.terminal === true) { signalContinuation(card); return card; }
    const done = new Set(Array.isArray(marker.done) ? marker.done : []);
    const effects = (Array.isArray(marker.effects) ? marker.effects : DECISION_POST_EFFECTS).filter((name) => !done.has(name));
    let latest = card;
    for (const name of effects) {
      const handler = handlers[name];
      try {
        if (!handler) throw new Error(`unknown effect ${name}`);
        const result = await handler(latest);
        // A stopped runner (shutdown) writes nothing more: the marker stays unsettled and the next start replays it.
        if (stopped) { signalContinuation(null); return latest; }
        done.add(name);
        if (result && typeof result === 'object' && result.id === id) latest = result;
      } catch (error) {
        signalContinuation(null);
        if (stopped) return latest;
        // A manual retry re-armed the marker while this attempt ran: keep its reset, the chained run retries.
        if (rearmedSince()) return latest;
        const attempts = (Number(marker.attempts) || 0) + 1;
        const at = new Date().toISOString();
        const reason = String(error?.message || error).slice(0, 300);
        const terminal = attempts >= maxAttempts;
        log(`[decisions] post-response effect ${name} failed for ${id} (attempt ${attempts}${terminal ? ', giving up' : ''}):`, reason);
        await writeMarker(card, { status: 'failed', done: [...done], attempts, terminal, lastError: `${name}: ${reason}`, lastErrorAt: at },
          { key: `effects:failed:${attempts}:${Date.now()}`, type: 'post_effect_failed', at, snapshot: { effect: name, reason, attempts, terminal } })
          .catch((writeError) => log('[decisions] post-response effect trace failed:', writeError?.message || writeError));
        if (!terminal) scheduleRetry(id, attempts);
        return latest;
      }
      if (name === 'continuation') signalContinuation(latest);
    }
    signalContinuation(latest);
    const settled = await writeMarker(card, { status: 'done', done: [...done], doneAt: new Date().toISOString(), lastError: '' })
      .catch((error) => { log('[decisions] post-response effect marker failed:', error?.message || error); return null; });
    if (!settled) {
      // The marker write was lost (store error or a concurrent generation): leave it unsettled and retry; every
      // effect is idempotent, so a re-run only re-checks.
      card = await getDecision(dataDir, id).catch(() => null);
      const attempts = (Number(marker.attempts) || 0) + 1;
      if (!rearmedSince() && card?.postEffects && card.postEffects.status !== 'done' && card.postEffects.terminal !== true && attempts < maxAttempts) scheduleRetry(id, attempts);
    }
    return latest;
  }

  /**
   * Run (or join) the effects of one card. `continuation` resolves with the card after the continuation effect
   * (or null when it failed), `done` when every effect ran or the failure was recorded.
   * @param {string} id
   */
  function run(id) {
    const existing = inflight.get(id);
    if (existing) return existing;
    let signal = (/** @type {any} */ _card) => {};
    const continuation = new Promise((resolve) => {
      let sent = false;
      signal = (card) => { if (!sent) { sent = true; resolve(card); } };
    });
    const done = execute(id, (card) => signal(card)).finally(() => {
      signal(null);
      inflight.delete(id);
    });
    const job = { continuation, done };
    inflight.set(id, job);
    done.catch((error) => log('[decisions] post-response effects crashed:', error?.message || error));
    return job;
  }

  /**
   * Re-run every unsettled, non-terminal marker (process start). Pages through the store by `seq` cursor and
   * settles each page before reading the next, so a large backlog neither waits for another restart nor floods
   * the storage worker at once. Returns the number of cards scheduled.
   */
  async function replayPending() {
    let afterSeq = 0;
    let total = 0;
    while (!stopped) {
      const items = await listDecisionsWithPendingEffects(dataDir, { limit: replayPageSize, afterSeq });
      if (!items.length) break;
      const jobs = [];
      for (const item of items) if (!stopped) jobs.push(run(item.id).done.catch(() => {}));
      total += jobs.length;
      let pageTimer;
      await Promise.race([
        Promise.allSettled(jobs),
        new Promise((resolve) => { pageTimer = setTimeout(resolve, replayPageWaitMs); pageTimer.unref?.(); }),
      ]);
      clearTimeout(pageTimer);
      const last = Number(items.at(-1)?.seq);
      if (items.length < replayPageSize || !Number.isSafeInteger(last) || last <= afterSeq) break;
      afterSeq = last;
      await new Promise((resolve) => setImmediate(resolve));
    }
    return total;
  }

  /**
   * Manual retry (human action): re-arm a failed or terminal marker with a fresh attempt counter and run it.
   * Returns the job, or null when the card has nothing to retry. When a run is already in flight it is not
   * joined (it read the marker before the reset): the returned job runs once more after it settles, and the
   * stale run does not record its failure over the reset.
   * @param {string} id
   */
  async function retry(id) {
    if (stopped) return null;
    const card = await getDecision(dataDir, id);
    const marker = card?.postEffects;
    if (!card || card.status !== 'decided' || !marker || marker.status === 'done') return null;
    const timer = retryTimers.get(id);
    if (timer) { clearTimeout(timer); retryTimers.delete(id); }
    const running = inflight.get(id);
    if (running || marker.status === 'failed') rearms.set(id, (rearms.get(id) || 0) + 1);
    if (marker.status === 'failed') {
      const at = new Date().toISOString();
      const rearmed = await writeMarker(card, { status: 'pending', attempts: 0, terminal: false },
        { key: `effects:retry:${Date.now()}`, type: 'post_effect_retry', at, snapshot: { previousAttempts: Number(marker.attempts) || 0 } });
      // A lost reset with a run in flight still chains the re-run: that run skips its failure write (see above).
      if (!rearmed && !inflight.get(id)) return null;
    }
    const current = inflight.get(id);
    if (!current) return run(id);
    const next = current.done.catch(() => {}).then(() => run(id));
    const done = next.then((job) => job.done);
    // `run()` already logs a crash of the chained job; this derived promise must not surface as an unhandled
    // rejection when the caller ignores it (`/continuation/retry`). Callers that await `done` still see it.
    done.catch(() => {});
    return { continuation: next.then((job) => job.continuation), done };
  }

  function stop() {
    stopped = true;
    for (const timer of retryTimers.values()) clearTimeout(timer);
    retryTimers.clear();
  }

  /** Wait until no effect is running (tests, shutdown). */
  async function idle() {
    while (inflight.size) await Promise.allSettled([...inflight.values()].map((job) => job.done));
  }

  return { run, retry, replayPending, stop, idle, isRunning: (id) => inflight.has(id), pendingRetries: () => [...retryTimers.keys()] };
}

/**
 * Asks the server about chats by id, for changes a page read cannot show: an old chat
 * archived on another device is not on the first archive page, and a chat deleted while
 * this window was disconnected stays on a page loaded earlier.
 *
 * Ids wait in a queue and are read in bounded batches, one request at a time. A failed
 * request keeps its ids; it is repeated a few times with a growing delay, then waits for
 * the next `run`.
 */

/** The server takes 100; 50 ids keep the address under the 2 kB used for other id queries. */
export const CHAT_ID_BATCH = 50;

/** Pauses before each automatic repeat of a failed read; after the last one it stops. */
export const RETRY_DELAYS_MS = [2_000, 10_000, 30_000];

/**
 * A repeat of `run` after a failure, limited to the delays above.
 *
 * @param {() => void} run
 * @param {{ setTimeoutFn?: typeof setTimeout, clearTimeoutFn?: typeof clearTimeout }} [timers]
 */
export function createRetry(run, { setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout } = {}) {
  let attempts = 0;
  /** @type {any} */
  let timer = null;
  function stopTimer() {
    if (timer != null) clearTimeoutFn(timer);
    timer = null;
  }
  return {
    stopTimer,
    /** A success or a new request from outside: the next failure starts from the first delay. */
    reset() {
      attempts = 0;
      stopTimer();
    },
    /** @returns {boolean} false when the limit is reached */
    schedule() {
      stopTimer();
      if (attempts >= RETRY_DELAYS_MS.length) return false;
      timer = setTimeoutFn(() => {
        timer = null;
        run();
      }, RETRY_DELAYS_MS[attempts]);
      attempts += 1;
      return true;
    },
  };
}

/**
 * @param {{
 *   fetchByIds: (ids: string[]) => Promise<any>,
 *   apply: (answer: { chats: any[], missing: string[] }) => void,
 *   canRun: () => boolean,
 *   setTimeoutFn?: typeof setTimeout,
 *   clearTimeoutFn?: typeof clearTimeout,
 * }} deps `apply` gets only ids that were asked for
 */
export function createChatIdCheck(deps) {
  /** Id to the number of the last `add` that asked for it. @type {Map<string, number>} */
  const waiting = new Map();
  let asks = 0;
  /** @type {Promise<void> | null} */
  let running = null;
  let session = 0;
  const retry = createRetry(() => void drain(), deps);

  async function readBatches() {
    const started = session;
    while (waiting.size && deps.canRun()) {
      const asked = new Map([...waiting].slice(0, CHAT_ID_BATCH));
      let data;
      try {
        data = await deps.fetchByIds([...asked.keys()]);
        if (!data?.ok || !Array.isArray(data.chats) || !Array.isArray(data.missing)) throw new Error('Chat read failed');
      } catch {
        if (started === session) retry.schedule();
        return;
      }
      if (started !== session) return;
      const answered = [...data.chats.map((row) => row?.id), ...data.missing].filter((id) => asked.has(id));
      if (!answered.length) {
        retry.schedule();
        return;
      }
      // An id asked for again after this request left keeps waiting: this answer may be older
      // than that question. Ids in neither list did not fit into the answer and wait as well.
      const current = new Set(answered.filter((id) => waiting.get(id) === asked.get(id)));
      for (const id of current) waiting.delete(id);
      if (!current.size) continue;
      deps.apply({
        chats: data.chats.filter((row) => current.has(row?.id)),
        missing: data.missing.filter((id) => current.has(id)),
      });
    }
    retry.reset();
  }

  /** @returns {Promise<void>} */
  function drain() {
    if (!running) {
      const current = readBatches().finally(() => {
        if (running === current) running = null;
      });
      running = current;
    }
    return running;
  }

  return {
    /** @param {Iterable<string>} ids */
    add(ids) {
      asks += 1;
      for (const id of ids) if (id) waiting.set(id, asks);
    },
    /** @returns {Promise<void>} */
    run() {
      if (!waiting.size || !deps.canRun()) return Promise.resolve();
      if (!running) retry.reset();
      return drain();
    },
    reset() {
      session += 1;
      waiting.clear();
      running = null;
      retry.reset();
    },
  };
}

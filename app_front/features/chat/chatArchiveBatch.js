import { getChatBootListHydrationController } from './chatLocalBootAsyncHydrate.js';

/**
 * Let archive writes run concurrently, then reconcile once after the burst.
 * Invalidating list reads at both ends prevents an older response from undoing
 * an optimistic hide or reviving a row after a successful write.
 */
export function createChatArchiveBatch({
  invalidateList = () => {},
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  delayMs = 500,
} = {}) {
  let pending = 0;
  let timer = null;
  let reload = null;

  function arm() {
    if (timer !== null) clearTimeoutFn(timer);
    timer = null;
    if (pending || !reload) return;
    timer = setTimeoutFn(() => {
      timer = null;
      const run = reload;
      reload = null;
      void Promise.resolve().then(run).catch(() => {});
    }, delayMs);
  }

  return {
    isPending: () => pending > 0,
    begin() {
      pending += 1;
      invalidateList();
      arm();
      let settled = false;
      return () => {
        if (settled) return;
        settled = true;
        pending -= 1;
        invalidateList();
        arm();
      };
    },
    scheduleReload(callback) {
      invalidateList();
      reload = callback;
      arm();
    },
  };
}

export const chatArchiveBatch = createChatArchiveBatch({
  invalidateList: () => getChatBootListHydrationController().bumpListRevision(),
});

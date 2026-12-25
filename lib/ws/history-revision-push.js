/**
 * History revision push on the existing chat-list WebSocket channel.
 *
 * Every open UI used to POST `/api/chats/history-revisions-batch` every 15 s to
 * learn which background chats have new history. This module watches the
 * in-memory revision index instead and broadcasts only the entries that changed
 * as one coalesced `chatHistoryRevisions` frame. The client then pulls history
 * only for those chats.
 *
 * The index lives in `lib/persist/chat-history-revisions.js`; this module only
 * takes the entries the index marked as changed since the last sweep, so its cost
 * follows the number of changes, not the number of chats (no I/O). Nothing is read
 * while no list subscriber is connected.
 */

import { discardChangedHistoryRevisions, takeChangedHistoryRevisions } from '../persist/chat-history-revisions.js';
import { broadcastChatHistoryRevisions, hasChatListSubscribers } from '../chat-list-updates.js';

/** Upper bound for how late a background chat change reaches an open UI. */
export const HISTORY_REVISION_PUSH_INTERVAL_MS = 1000;

/**
 * @typedef {object} HistoryRevisionPushDeps
 * @property {() => Record<string, { headSeq: number, revision: number, hasPendingDelegation?: boolean }>} [takeChanges]
 * @property {() => void} [discardChanges]
 * @property {(revisions: Record<string, any>) => number} [broadcast]
 * @property {() => boolean} [hasSubscribers]
 */

/**
 * Sweeper: `sweep()` broadcasts the entries changed since the previous sweep. The
 * first sweep after start (or after the last subscriber left) only sets the
 * baseline: a socket that subscribes receives the current state through its own
 * catch-up pass, not through this frame.
 *
 * @param {HistoryRevisionPushDeps} [deps]
 */
export function createHistoryRevisionPusher(deps = {}) {
  const takeChanges = deps.takeChanges || takeChangedHistoryRevisions;
  const discardChanges = deps.discardChanges || discardChangedHistoryRevisions;
  const broadcast = deps.broadcast || broadcastChatHistoryRevisions;
  const hasSubscribers = deps.hasSubscribers || hasChatListSubscribers;
  let hasBaseline = false;

  /**
   * @returns {{ changed: number, sent: number }}
   */
  function sweep() {
    if (!hasSubscribers()) {
      // Nobody listens: drop the baseline so a later subscriber is not flooded with
      // every chat that changed while the UI was closed.
      hasBaseline = false;
      discardChanges();
      return { changed: 0, sent: 0 };
    }
    if (!hasBaseline) {
      hasBaseline = true;
      discardChanges();
      return { changed: 0, sent: 0 };
    }
    /** @type {Record<string, any>} */
    const changed = {};
    let count = 0;
    for (const [id, entry] of Object.entries(takeChanges() || {})) {
      changed[id] = {
        headSeq: Number(entry.headSeq) || 0,
        revision: Number(entry.revision) || 0,
        hasPendingDelegation: entry.hasPendingDelegation === true,
      };
      count += 1;
    }
    if (count === 0) return { changed: 0, sent: 0 };
    return { changed: count, sent: broadcast(changed) };
  }

  function reset() {
    hasBaseline = false;
  }

  return { sweep, reset };
}

/** @type {ReturnType<typeof setInterval> | null} */
let timer = null;
/** @type {ReturnType<typeof createHistoryRevisionPusher> | null} */
let pusher = null;

/**
 * Start the process-wide sweeper once. Idempotent; the timer is unref'd so it
 * never keeps a test process or a shutting-down server alive.
 *
 * @returns {void}
 */
export function initHistoryRevisionPush() {
  if (timer !== null) return;
  pusher = createHistoryRevisionPusher();
  timer = setInterval(() => {
    try {
      pusher?.sweep();
    } catch (err) {
      console.error('[history-revision-push] sweep failed:', err instanceof Error ? err.message : err);
    }
  }, HISTORY_REVISION_PUSH_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
}

/**
 * Tests only.
 * @returns {void}
 */
export function __stopHistoryRevisionPushForTest() {
  if (timer !== null) clearInterval(timer);
  timer = null;
  pusher = null;
}

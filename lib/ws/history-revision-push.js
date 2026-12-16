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
 * reads it, so the write path of the history store is untouched. A sweep compares
 * `(headSeq, revision, hasPendingDelegation)` per chat against the last value
 * pushed; it runs only while at least one list subscriber is connected and costs
 * one pass over an in-memory map (no I/O).
 */

import { getChatHistoryRevisions } from '../persist/chat-history-revisions.js';
import { broadcastChatHistoryRevisions, hasChatListSubscribers } from '../chat-list-updates.js';

/** Upper bound for how late a background chat change reaches an open UI. */
export const HISTORY_REVISION_PUSH_INTERVAL_MS = 1000;

/**
 * @param {{ headSeq?: number, revision?: number, hasPendingDelegation?: boolean } | null | undefined} entry
 * @returns {string}
 */
function entryKey(entry) {
  return `${Number(entry?.headSeq) || 0}:${Number(entry?.revision) || 0}:${entry?.hasPendingDelegation === true ? 1 : 0}`;
}

/**
 * @typedef {object} HistoryRevisionPushDeps
 * @property {() => Record<string, { headSeq: number, revision: number, hasPendingDelegation?: boolean }>} [readRevisions]
 * @property {(revisions: Record<string, any>) => number} [broadcast]
 * @property {() => boolean} [hasSubscribers]
 */

/**
 * Pure sweeper: `sweep()` diffs the index against the last pushed state and
 * broadcasts the changed entries. The first sweep after start (or after the last
 * subscriber left) only records a baseline: a socket that subscribes receives the
 * current state through its own catch-up pass, not through this frame.
 *
 * @param {HistoryRevisionPushDeps} [deps]
 */
export function createHistoryRevisionPusher(deps = {}) {
  const readRevisions = deps.readRevisions || (() => getChatHistoryRevisions(undefined));
  const broadcast = deps.broadcast || broadcastChatHistoryRevisions;
  const hasSubscribers = deps.hasSubscribers || hasChatListSubscribers;
  /** @type {Map<string, string> | null} */
  let lastKeys = null;

  /**
   * @returns {{ changed: number, sent: number }}
   */
  function sweep() {
    if (!hasSubscribers()) {
      // Nobody listens: drop the baseline so a later subscriber is not flooded with
      // every chat that changed while the UI was closed.
      lastKeys = null;
      return { changed: 0, sent: 0 };
    }
    const current = readRevisions() || {};
    const nextKeys = new Map();
    /** @type {Record<string, any>} */
    const changed = {};
    let count = 0;
    for (const [id, entry] of Object.entries(current)) {
      const key = entryKey(entry);
      nextKeys.set(id, key);
      if (lastKeys !== null && lastKeys.get(id) !== key) {
        changed[id] = {
          headSeq: Number(entry.headSeq) || 0,
          revision: Number(entry.revision) || 0,
          hasPendingDelegation: entry.hasPendingDelegation === true,
        };
        count += 1;
      }
    }
    const firstSweep = lastKeys === null;
    lastKeys = nextKeys;
    if (firstSweep || count === 0) return { changed: 0, sent: 0 };
    return { changed: count, sent: broadcast(changed) };
  }

  function reset() {
    lastKeys = null;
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

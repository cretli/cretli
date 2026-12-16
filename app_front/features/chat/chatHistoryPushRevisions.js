/**
 * History heads pushed over the chat-list WebSocket (`chatHistoryRevisions`).
 *
 * Holds the last pushed head per chat with its local receive time, and the chats
 * that still need a push-only pass. DOM-free so ordering is testable on its own.
 */

/**
 * @typedef {{ headSeq: number, revision: number, hasPendingDelegation: boolean }} PushedHead
 * @type {Map<string, { entry: PushedHead, at: number }>}
 */
export const pushedRevisions = new Map();
/** Chats named by a push frame that still need a (push-only) pass. */
const pendingPushIds = new Set();
/**
 * Pushed chats a pass could not handle yet (outside the monitored set). They ride
 * along with the next pass, so a chat that becomes monitored later is not lost.
 */
const parkedPushIds = new Set();

/**
 * @param {any} a
 * @param {any} b
 * @returns {number} >0 when `a` is the newer head by (headSeq, revision)
 */
function compareHeads(a, b) {
  const seq = Number(a.headSeq) - Number(b.headSeq);
  if (seq !== 0) return seq;
  return (Number(a.revision) || 0) - (Number(b.revision) || 0);
}

/**
 * Let WS frames that landed after an HTTP revisions request left win over its
 * answer: the response cannot contain them. Entries are merged per chat; a pushed
 * head ahead of the HTTP one by (headSeq, revision) is used, and an equal one when it
 * arrived at/after `requestedAt`. A head never moves backwards.
 *
 * @param {Record<string, any>} httpRevisions
 * @param {Map<string, { entry: any, at: number }>} pushed
 * @param {number} requestedAt
 * @returns {Record<string, any>}
 */
export function mergePushedRevisions(httpRevisions, pushed, requestedAt) {
  /** @type {Record<string, any>} */
  const out = { ...(httpRevisions && typeof httpRevisions === 'object' ? httpRevisions : {}) };
  for (const [id, record] of pushed) {
    const http = out[id];
    if (!http) {
      if (record.at >= requestedAt) out[id] = { ...record.entry };
      continue;
    }
    const order = compareHeads(record.entry, http);
    if (order > 0 || (order === 0 && record.at >= requestedAt)) out[id] = { ...http, ...record.entry };
  }
  return out;
}

/**
 * Record a frame. Every list-subscribed socket re-delivers the same frame, so an
 * entry equal to the last pushed one is a duplicate and dropped.
 *
 * @param {Record<string, any> | null | undefined} revisions
 * @param {number} [now]
 * @returns {number} chats with a new head
 */
export function recordPushedRevisions(revisions, now = Date.now()) {
  if (!revisions || typeof revisions !== 'object') return 0;
  let fresh = 0;
  for (const [id, raw] of Object.entries(revisions)) {
    if (!id || !raw || typeof raw.headSeq !== 'number') continue;
    const entry = {
      headSeq: raw.headSeq,
      revision: Number(raw.revision) || 0,
      hasPendingDelegation: raw.hasPendingDelegation === true,
    };
    const prev = pushedRevisions.get(id)?.entry;
    if (prev && prev.headSeq === entry.headSeq && prev.revision === entry.revision
      && prev.hasPendingDelegation === entry.hasPendingDelegation) continue;
    pushedRevisions.set(id, { entry, at: now });
    pendingPushIds.add(id);
    fresh += 1;
  }
  return fresh;
}

/** @returns {boolean} */
export function hasPendingPushIds() {
  return pendingPushIds.size > 0;
}

/** @returns {string[]} pending and parked ids, both cleared */
export function takePendingPushIds() {
  const ids = [...new Set([...pendingPushIds, ...parkedPushIds])];
  pendingPushIds.clear();
  parkedPushIds.clear();
  return ids;
}

/**
 * Keep ids for the next pass without scheduling one (`hasPendingPushIds` ignores them).
 * @param {Iterable<string>} ids
 */
export function parkPushIds(ids) {
  for (const id of ids) parkedPushIds.add(id);
}

/**
 * Pushed heads of these chats in the shape of an HTTP revisions answer.
 * @param {any[]} chats rows with an `id`
 * @returns {Record<string, PushedHead>}
 */
export function pushedRevisionsFor(chats) {
  /** @type {Record<string, PushedHead>} */
  const out = {};
  for (const chat of chats) {
    const record = pushedRevisions.get(chat.id);
    if (record) out[chat.id] = { ...record.entry };
  }
  return out;
}

export function clearPushedRevisions() {
  pushedRevisions.clear();
  pendingPushIds.clear();
  parkedPushIds.clear();
}

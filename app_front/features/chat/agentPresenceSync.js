/**
 * Agent presence on the chat list: applies WS frames and HTTP agent-states to chat objects and
 * tracks whether the local picture is complete. The history poll decides when to ask over HTTP.
 */
import { notifyRecoveryWidgets } from './recoveryActions.js';
import {
  hasAgentPresenceSeqGap,
  shouldSkipHttpAgentStates,
} from '../../../lib/agent-presence-policy.js';
import {
  agentRunStateDedupeKey,
  applyDelta as applyPresenceDelta,
  applyHttpStates as applyPresenceHttpStates,
  applySnapshot as applyPresenceSnapshot,
} from './agentPresenceStore.js';

// The presence identity lives in the store, which is the only module that has to compare a
// remembered row against a chat object. Re-exported so `pushInbox.js` keeps one definition.
export { agentRunStateDedupeKey };

let lastPresenceAt = 0;
let lastPresenceSeq = 0;
/**
 * Bus process identity of the last presence frame. A change means the server restarted
 * (or the bus was re-initialized), so the local seq baseline is meaningless and a full
 * snapshot is required before deltas can be trusted again.
 * @type {string}
 */
let lastPresenceEpoch = '';
/**
 * Set when local presence is known incomplete (seq gap or epoch change). The HTTP
 * agent-states fallback must not be skipped while this is set, and a snapshot clears it.
 * @type {boolean}
 */
let presenceFallbackRequired = false;
/**
 * When the current uncertainty started. An HTTP response is only allowed to clear
 * `presenceFallbackRequired` when it was requested after this instant; a gap that lands
 * while the request is in flight stays pending for the next poll.
 * @type {number}
 */
let presenceUncertaintyAt = 0;

/**
 * Ask an already mounted chat view to re-read its persisted recovery banner
 * when the server presence starts (or stops) carrying a recovery row. Unrelated
 * presence ticks never trigger a recovery fetch.
 *
 * @param {{ id?: string }} chat
 * @param {{ recoveryStatus?: unknown } | null} previous
 * @param {{ recoveryStatus?: unknown } | null} next
 * @returns {void}
 */
export function notifyRecoveryPresenceChange(chat, previous, next) {
  if (!(previous?.recoveryStatus || next?.recoveryStatus)) return;
  // The banner and every delegation card of this chat register as widgets.
  notifyRecoveryWidgets(chat?.id);
}

/**
 * A shared agent-states read may have left before this caller asked: use the
 * earlier of the two so a WS frame newer than the request still wins.
 * @param {any} response
 * @param {number} askedAt
 */
export function sharedRequestedAt(response, askedAt) {
  const sentAt = Number(response?.requestedAt);
  return Number.isFinite(sentAt) && sentAt > 0 ? Math.min(sentAt, askedAt) : askedAt;
}

/**
 * Apply a compact agent-states map. Missing keys are idle (clears a previous busy row).
 *
 * A response is authoritative even when a chat's state did not change, so every
 * chat is stamped with the server watermark `_serverRunStateAt`. That watermark
 * blocks an older push-inbox record from resurrecting a superseded state.
 *
 * The full map also goes into `agentPresenceStore` first, so an id the list does not
 * contain yet keeps its row and its watermark until the chat object exists.
 *
 * @param {any[]} chats
 * @param {Record<string, any> | null | undefined} statesById
 * @param {{ requestedAt?: number }} [options] HTTP request start time. Rows already newer
 *   than the request (a WS frame that landed while it was in flight) are left untouched,
 *   so a late HTTP response can never roll back a newer push.
 * @returns {{ changed: boolean, dirtyIds: string[] }} `dirtyIds` are the chats whose
 *   rendered state changed (a new state or a missing one cleared to idle). Callers must
 *   read `.changed`, never the object as a boolean (an object is always truthy).
 */
export function applyAgentStatesToChats(chats, statesById, options = {}) {
  if (!statesById || typeof statesById !== 'object') return { changed: false, dirtyIds: [] };
  let changed = false;
  /** @type {string[]} */
  const dirtyIds = [];
  const touchedAt = Date.now();
  const requestedAt = Number(options?.requestedAt);
  const watermark = Number.isFinite(requestedAt) && requestedAt > 0 ? requestedAt : touchedAt;
  applyPresenceHttpStates(statesById, touchedAt, { ifRowAtOrBefore: watermark });
  const list = Array.isArray(chats) ? chats : [];
  for (const chat of list) {
    const prevAt = Number(chat._serverRunStateAt) || 0;
    if (prevAt > watermark) continue;
    const next = statesById[chat.id] || null;
    const prev = chat._serverRunState || null;
    chat._serverRunStateAt = touchedAt;
    if (agentRunStateDedupeKey(prev) === agentRunStateDedupeKey(next)) continue;
    chat._serverRunState = next;
    notifyRecoveryPresenceChange(chat, prev, next);
    changed = true;
    if (chat?.id) dirtyIds.push(chat.id);
  }
  // A full HTTP map is authoritative for the uncertainty it was requested after. A gap or
  // epoch change that landed while the request was in flight stays pending for the next pass.
  if (!(Number.isFinite(requestedAt) && requestedAt > 0) || presenceUncertaintyAt <= requestedAt) {
    presenceFallbackRequired = false;
  }
  return { changed, dirtyIds };
}

/**
 * Patch presence from a WS frame. Snapshot treats missing ids as idle.
 *
 * Every chat mentioned by the frame gets `_serverRunStateAt = Date.now()`, even
 * when its state is unchanged and even in a snapshot. The watermark is the
 * authoritative server clock that push-inbox patches are compared against, so it
 * must advance on every server message, not only on a state-key change.
 *
 * The frame is recorded in `agentPresenceStore` before any chat object is touched, so a
 * snapshot that arrives while the list is still loading — or a delta naming a delegation
 * sub-chat the client has never seen — is not lost: `chatController` hydrates the row when
 * the chat object appears.
 *
 * @param {any[]} chats
 * @param {{ states?: Record<string, any>, cleared?: string[], snapshot?: boolean, partial?: boolean } | null | undefined} message
 * @returns {{ changed: boolean, dirtyIds: string[] }}
 */
export function applyAgentPresenceToChats(chats, message) {
  if (!message || typeof message !== 'object') return { changed: false, dirtyIds: [] };
  const list = Array.isArray(chats) ? chats : [];
  const touchedAt = Date.now();
  if (message.snapshot === true && message.partial === true) {
    // A windowed snapshot only speaks for the ids it names: treat it as a delta so chats
    // outside the window keep their remembered state until the HTTP agent-states fill-in.
    return applyAgentPresenceToChats(chats, { ...message, snapshot: false, cleared: [] });
  }
  if (message.snapshot === true) {
    const states = message.states && typeof message.states === 'object' ? message.states : {};
    applyPresenceSnapshot(states, touchedAt);
    const dirtyIds = [];
    for (const chat of list) {
      const next = states[chat.id] || null;
      const prev = chat._serverRunState || null;
      chat._serverRunStateAt = touchedAt;
      if (agentRunStateDedupeKey(prev) === agentRunStateDedupeKey(next)) continue;
      chat._serverRunState = next;
      notifyRecoveryPresenceChange(chat, prev, next);
      dirtyIds.push(chat.id);
    }
    return { changed: dirtyIds.length > 0, dirtyIds };
  }
  const states = message.states && typeof message.states === 'object' ? message.states : {};
  applyPresenceDelta(states, message.cleared, touchedAt);
  const byId = new Map(list.map((chat) => [chat.id, chat]));
  const dirtyIds = [];
  for (const [id, next] of Object.entries(states)) {
    const chat = byId.get(id);
    if (!chat) continue;
    const prev = chat._serverRunState || null;
    chat._serverRunStateAt = touchedAt;
    if (agentRunStateDedupeKey(prev) === agentRunStateDedupeKey(next)) continue;
    chat._serverRunState = next;
    notifyRecoveryPresenceChange(chat, prev, next);
    dirtyIds.push(id);
  }
  for (const rawId of Array.isArray(message.cleared) ? message.cleared : []) {
    const id = String(rawId || '').trim();
    const chat = byId.get(id);
    if (!chat) continue;
    const prev = chat._serverRunState || null;
    chat._serverRunStateAt = touchedAt;
    if (!prev) continue;
    chat._serverRunState = null;
    notifyRecoveryPresenceChange(chat, prev, null);
    dirtyIds.push(id);
  }
  return { changed: dirtyIds.length > 0, dirtyIds };
}

/**
 * Apply one presence frame and track its `(epoch, seq)` continuity.
 *
 * @param {any[]} chats
 * @param {any} message
 * @returns {{ changed: boolean, dirtyIds: string[], seqGap: boolean, degraded?: boolean, duplicate?: boolean }}
 *   `seqGap` asks the caller for an HTTP agent-states fill-in
 */
export function ingestAgentPresenceMessage(chats, message) {
  if (!message || typeof message !== 'object') {
    return { changed: false, dirtyIds: [], seqGap: false };
  }
  // The server could not compute presence: the empty states are not authoritative, so keep
  // what we remember and leave seq/epoch bookkeeping to the next healthy frame.
  if (message.degraded === true) {
    return { changed: false, dirtyIds: [], seqGap: false, degraded: true };
  }
  const seq = Number(message.seq);
  const snapshot = message.snapshot === true;
  const epoch = typeof message.epoch === 'string' ? message.epoch : '';
  const epochChanged = epoch !== '' && lastPresenceEpoch !== '' && epoch !== lastPresenceEpoch;
  if (epoch !== '') lastPresenceEpoch = epoch;

  if (epochChanged) {
    // The previous process's seq baseline is gone. Reset it before deciding anything.
    lastPresenceSeq = 0;
    presenceFallbackRequired = true;
    presenceUncertaintyAt = Date.now();
  }

  if (snapshot) {
    // A snapshot is self-contained and always wins, even when its seq is lower than the
    // one we last applied (server restart). Reset downward, never keep the stale high seq.
    if (Number.isSafeInteger(seq)) lastPresenceSeq = seq;
    lastPresenceAt = Date.now();
    const applied = applyAgentPresenceToChats(chats, message);
    // A partial snapshot leaves the rest of the map unknown: keep the HTTP fill-in pending.
    presenceFallbackRequired = message.partial === true;
    if (message.partial === true) lastPresenceAt = 0;
    return { ...applied, seqGap: message.partial === true };
  }

  if (epochChanged) {
    // A delta from a new epoch cannot be trusted as a continuation. Apply its content (it
    // is newer than the snapshot we no longer have) and require a snapshot for the rest.
    if (Number.isSafeInteger(seq) && seq > 0) lastPresenceSeq = seq;
    lastPresenceAt = 0;
    presenceFallbackRequired = true;
    presenceUncertaintyAt = Date.now();
    const applied = applyAgentPresenceToChats(chats, message);
    return { ...applied, seqGap: true };
  }

  if (Number.isSafeInteger(seq) && seq > 0 && seq <= lastPresenceSeq) {
    // Duplicate or out-of-order (epoch, seq): each chat socket re-delivers the shared bus
    // frame, so this is the common path. Drop it before any apply work.
    return { changed: false, dirtyIds: [], seqGap: false, duplicate: true };
  }

  if (hasAgentPresenceSeqGap(lastPresenceSeq, seq, snapshot)) {
    // Apply the frame: it is a valid newer delta. The missing middle is filled by the
    // HTTP agent-states snapshot the caller triggers on `seqGap`.
    lastPresenceAt = 0;
    presenceFallbackRequired = true;
    presenceUncertaintyAt = Date.now();
    if (Number.isSafeInteger(seq) && seq > 0) lastPresenceSeq = seq;
    const applied = applyAgentPresenceToChats(chats, message);
    return { ...applied, seqGap: true };
  }

  if (Number.isSafeInteger(seq) && seq > 0) lastPresenceSeq = seq;
  lastPresenceAt = Date.now();
  const applied = applyAgentPresenceToChats(chats, message);
  return { ...applied, seqGap: false };
}

export function invalidateAgentPresenceTrust() {
  lastPresenceAt = 0;
}

/**
 * @param {{ redisBus: boolean, hasOpenHarnessWs: boolean }} connection
 * @returns {boolean} true when the WS presence is fresh and complete
 */
export function shouldSkipAgentStatesHttp({ redisBus, hasOpenHarnessWs }) {
  return shouldSkipHttpAgentStates({
    redisBus,
    hasOpenHarnessWs,
    lastPresenceAt,
    hidden: typeof document !== 'undefined' && document.hidden === true,
    presenceUncertain: presenceFallbackRequired,
  });
}

/**
 * Tests only. Reads the module-local presence sync state.
 * @returns {{ lastPresenceSeq: number, lastPresenceEpoch: string, lastPresenceAt: number, presenceFallbackRequired: boolean, presenceUncertaintyAt: number }}
 */
export function __getAgentPresenceSyncStateForTest() {
  return {
    lastPresenceSeq,
    lastPresenceEpoch,
    lastPresenceAt,
    presenceFallbackRequired,
    presenceUncertaintyAt,
  };
}

/**
 * Forgets the presence baseline: the poll stopped, or a test starts clean.
 * @returns {void}
 */
export function resetAgentPresenceSync() {
  lastPresenceAt = 0;
  lastPresenceSeq = 0;
  lastPresenceEpoch = '';
  presenceFallbackRequired = false;
  presenceUncertaintyAt = 0;
}

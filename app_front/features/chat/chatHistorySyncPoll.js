import { getChatAgentStates, postChatHistoryBatch, postChatHistoryRevisionsBatch } from '../../core/api/index.js';
import {
  CHAT_HISTORY_BACKGROUND_PULL_LIMIT,
  CHAT_HISTORY_BACKGROUND_PULL_MAX_PAGES,
} from '../../config.js';
import { buildChatHistoryBatchBody } from '../../lib/chatIdsQuery.js';
import { getLastAckedSeq, ingestChatHistoryDeltaResponse } from '../../lib/sdk-chat-history-store.js';
import { isMobileLikeClient } from '../../lib/mobileClient.js';
import { getChatActivityAt } from './chatStore.js';
import { getRenderedSidebarChatIds } from '../sidebar/sidebarVisibleChats.js';
import {
  resolveBackgroundMonitorMode,
  selectBackgroundWsChatIds,
  selectMonitoredChatIds,
  selectMonitoredChatIdsAsync,
  selectHistoryHttpChatIds,
  shouldSkipBackgroundHistoryHttp,
  capHistoryHttpJobs,
  HISTORY_HTTP_MAX_POSTS_PER_POLL,
} from './chatBackgroundPolicy.js';
import {
  resolveBackgroundHttpBatchDelayMs,
  resolveBackgroundHttpBatchSize,
} from './chatWsReconnectPolicy.js';
import { getUiFreezeCounters } from '../../lib/uiFreezeCounters.js';
import {
  beginPendingRemoteHistoryBatch,
  configureChatPendingRemoteHistoryPublisher,
  endPendingRemoteHistoryBatch,
  flushPendingRemoteHistoryPublish,
  setChatPendingRemoteHistoryFlag,
} from './chatPendingRemoteHistoryFlag.js';
import {
  ACTIVE_CHAT_HISTORY_POLL_WS_GRACE_MS,
  RESUME_POLL_DEFER_MOBILE_MS,
  shouldSkipActiveChatHistoryPollSync,
} from './chatResumePolicy.js';
import { notifyChatBackendReachable, notifyChatConnectionRestored } from './chatServerRecovery.js';
import {
  getViewAppliedSeq,
  resolveHistorySyncPollFollowUp,
  shouldClearPendingRemoteHistory,
} from './chatHistoryConvergence.js';
import {
  applyAgentStatesToChats,
  invalidateAgentPresenceTrust,
  resetAgentPresenceSync,
  sharedRequestedAt,
  shouldSkipAgentStatesHttp,
} from './agentPresenceSync.js';
import { isBlockingPersistedLocalChatHarnessState } from './persistedLocalChatState.js';
import { CHAT_SOCKET_STATE_EVENT, createHistoryPollScheduler } from './chatHistoryPollScheduler.js';
import {
  clearPushedRevisions,
  hasPendingPushIds,
  mergePushedRevisions,
  pushedRevisions,
  parkPushIds,
  pushedRevisionsFor,
  recordPushedRevisions,
  takePendingPushIds,
} from './chatHistoryPushRevisions.js';

export { mergePushedRevisions };
export {
  __getAgentPresenceSyncStateForTest,
  agentRunStateDedupeKey,
  applyAgentPresenceToChats,
  applyAgentStatesToChats,
  ingestAgentPresenceMessage,
  invalidateAgentPresenceTrust,
  notifyRecoveryPresenceChange,
  resetAgentPresenceSync as __resetAgentPresenceSyncForTest,
  sharedRequestedAt,
} from './agentPresenceSync.js';
/** Keep in sync with MAX_CHAT_REVISIONS_BATCH in lib/routes/chats-routes.js (the server answers 400 above it). */
export const MAX_POLL_REVISIONS_BATCH = 2000;
const RESUME_POLL_DEFER_MS = 5000;
const BACKGROUND_HISTORY_SYNC_GAP_MS = 250;
const EMPTY_HISTORY_PULL_BACKOFF_MS = 60000;
/** @type {Map<string, number>} */
const emptyPullBackoffUntil = new Map();

const backgroundHistoryPullOptions = {
  pageLimit: CHAT_HISTORY_BACKGROUND_PULL_LIMIT,
  maxPages: CHAT_HISTORY_BACKGROUND_PULL_MAX_PAGES,
};

/** @type {ChatHistorySyncPollDeps | null} */
let deps = null;
/** @type {ReturnType<typeof createHistoryPollScheduler> | null} */
let pollScheduler = null;
/** @type {(() => void) | null} */
let unbindPollEvents = null;
/** A full pass (agent-states + revisions HTTP) was requested. */
let fullPollRequested = false;
/** @type {ReturnType<typeof setTimeout> | null} */
let resumePollTimerId = null;
/** @type {Map<string, number>} */
const lastActiveHistorySyncAt = new Map();
/** @type {Map<string, number>} */
const gapFirstSeenAt = new Map();
/** @type {Map<string, ReturnType<typeof setTimeout>>} */
const gapRecheckTimers = new Map();
/** @type {Map<string, number>} */
const historySyncRetryAttempt = new Map();
let pollInFlight = false;
let pollQueued = false;
/**
 * @typedef {object} ChatHistorySyncPollDeps
 * @property {() => object[]} getChats
 * @property {() => string | null} getActiveChatId
 * @property {(chat: object, context?: object) => Promise<{ status?: string } | void>} syncSdkHistoryOnResume
 * @property {{ log: (tag: string, message: string, payload?: object) => void }} appLogger
 * @property {(changedChats: object[], meta?: { ids?: string[], addedIds?: string[], removedIds?: string[] }) => void} [onPendingHistoryChange]
 * @property {(ids?: string[]) => void} [onAgentStatesChange]
 * @property {(ids?: string[]) => void} [onAgentPresenceChange]
 * @property {() => 'local' | 'redis' | string} [getSdkRoomBusMode]
 * @property {() => boolean} [hasOpenHarnessWs]
 */

/**
 * @returns {boolean}
 */
export function isChatHistoryRevisionPollInFlight() {
  return pollInFlight;
}

/**
 * Interval + gap-recheck share one cycle. A signal during the run queues one more pass.
 *
 * @returns {boolean} true when this caller owns the cycle
 */
export function tryEnterChatHistoryRevisionPoll() {
  if (pollInFlight) {
    pollQueued = true;
    return false;
  }
  pollInFlight = true;
  return true;
}

/**
 * @returns {boolean} true when another pass was requested while in flight
 */
export function leaveChatHistoryRevisionPoll() {
  const again = pollQueued;
  pollQueued = false;
  pollInFlight = false;
  return again;
}

function clearGapRecheck(chatId) {
  const timer = gapRecheckTimers.get(chatId);
  if (timer != null) {
    clearTimeout(timer);
    gapRecheckTimers.delete(chatId);
  }
  gapFirstSeenAt.delete(chatId);
}

function scheduleGapRecheck(chatId, delayMs, options = {}) {
  if (gapRecheckTimers.has(chatId)) {
    if (options.replace !== true) return;
    clearTimeout(gapRecheckTimers.get(chatId));
    gapRecheckTimers.delete(chatId);
  }
  gapRecheckTimers.set(
    chatId,
    setTimeout(() => {
      gapRecheckTimers.delete(chatId);
      void pollChatHistoryRevisions();
    }, Math.max(0, delayMs))
  );
}

/**
 * Store ACK is not the view. Keep the badge until viewAppliedSeq catches headSeq.
 *
 * @param {{ headSeq?: number, viewAppliedSeq?: number, incomplete?: boolean }} input
 * @returns {boolean}
 */
export function canClearPendingRemoteHistoryAfterStoreAck(input) {
  if (input?.incomplete === true) return false;
  return shouldClearPendingRemoteHistory({
    status: 'success',
    headSeq: input?.headSeq,
    viewAppliedSeq: input?.viewAppliedSeq,
  });
}

/**
 * @param {number} [ms]
 * @returns {Promise<void>}
 */
function waitMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

/**
 * Chats the revision poll may touch. A persisted local chat whose plugin is missing,
 * disabled, not chat-capable, or host-incompatible has no SDK runtime, so it must never
 * trigger an agent-state/history-revision HTTP request or an active resume sync. Every
 * other row (including `not_loaded`, no-state, and legacy rows) is preserved unchanged.
 *
 * @param {object[] | null | undefined} chats
 * @returns {object[]}
 */
export function selectPersistedLocalChatHistoryPollChats(chats) {
  return (Array.isArray(chats) ? chats : []).filter(
    (chat) => chat?.id && chat?.cursorSessionId && !isBlockingPersistedLocalChatHarnessState(chat)
  );
}

// A selection or a WebSocket delivery may overtake a scheduled HTTP pull.
export function needsBackgroundPage(chat, revision, activeId, ack) {
  return chat.id !== activeId && !chat._sdkHistoryHydrating && revision.headSeq > ack;
}

/**
 * @param {Array<{ chat: object, revision: object }>} jobs
 */
async function pullBackgroundHistoryQueue(jobs) {
  if (!deps || jobs.length === 0) return;
  const chunkSize = Math.max(1, resolveBackgroundHttpBatchSize());
  const delayMs = resolveBackgroundHttpBatchDelayMs();
  const cappedJobs = capHistoryHttpJobs(jobs, {
    chunkSize,
    maxPosts: HISTORY_HTTP_MAX_POSTS_PER_POLL,
  });
  for (let offset = 0; offset < cappedJobs.length; offset += chunkSize) {
    if (offset > 0) await waitMs(delayMs);
    // Yield once per batch during foreground hydration. Bound the wait so that
    // a stuck view cannot starve the other chats or the next revision poll.
    const activeId = deps.getActiveChatId();
    if (activeId && deps.getChats().some(chat => chat.id === activeId && chat._sdkHistoryHydrating)) {
      await waitMs(BACKGROUND_HISTORY_SYNC_GAP_MS);
      if (!deps) return;
    }
    // A background chat can turn blocking while the poll is in flight. Drop it before
    // the fetch, and re-check again before ingest because the POST itself is async.
    const slice = cappedJobs
      .slice(offset, offset + chunkSize)
      .filter(({ chat, revision }) => !isBlockingPersistedLocalChatHarnessState(chat)
        && needsBackgroundPage(chat, revision, deps.getActiveChatId(), getLastAckedSeq(chat.id)));
    if (slice.length === 0) continue;
    const body = buildChatHistoryBatchBody(
      slice.map(({ chat }) => ({
        id: chat.id,
        since: getLastAckedSeq(chat.id),
        limit: CHAT_HISTORY_BACKGROUND_PULL_LIMIT,
      }))
    );
    if (!body) continue;
    let response = null;
    try {
      response = await postChatHistoryBatch(body.chats);
    } catch (err) {
      deps.appLogger.log('chat-history-poll', 'background history batch failed', {
        error: String(err?.message || err),
        chatIds: slice.map(({ chat }) => chat.id),
      });
      continue;
    }
    if (!response?.ok || !response.histories || typeof response.histories !== 'object') continue;
    for (const { chat, revision } of slice) {
      // The response is async: a chat may have flipped to blocking while the batch was
      // in flight. It must never ingest history or be pulled any further.
      if (isBlockingPersistedLocalChatHarnessState(chat)) continue;
      const page = response.histories[chat.id];
      if (!page) continue;
      const sinceBeforePull = getLastAckedSeq(chat.id);
      if (!needsBackgroundPage(chat, revision, deps.getActiveChatId(), sinceBeforePull)) continue;
      const synced = await ingestChatHistoryDeltaResponse(
        chat.id,
        chat.cursorSessionId || '',
        page,
        sinceBeforePull
      );
      if (!synced) {
        emptyPullBackoffUntil.set(chat.id, Date.now() + EMPTY_HISTORY_PULL_BACKOFF_MS);
        continue;
      }
      if (!synced.applied) {
        emptyPullBackoffUntil.set(chat.id, Date.now() + EMPTY_HISTORY_PULL_BACKOFF_MS);
      } else {
        emptyPullBackoffUntil.delete(chat.id);
      }
      if (synced.incomplete === true) {
        deps.appLogger.log('chat-history-poll', 'background history partial', {
          chatId: chat.id,
          applied: synced.applied,
          headSeq: synced.headSeq,
          ackSeq: synced.ackSeq,
        });
        continue;
      }
      if (
        !canClearPendingRemoteHistoryAfterStoreAck({
          headSeq: revision.headSeq,
          viewAppliedSeq: getViewAppliedSeq(chat.id, chat),
          incomplete: synced.incomplete,
        })
      ) {
        continue;
      }
      setChatPendingRemoteHistoryFlag(chat, false);
      clearGapRecheck(chat.id);
      deps.appLogger.log('chat-history-poll', 'background history synced', {
        chatId: chat.id,
        applied: synced.applied,
        headSeq: synced.headSeq,
        ackSeq: synced.ackSeq,
        pageLimit: CHAT_HISTORY_BACKGROUND_PULL_LIMIT,
      });
    }
    flushPendingRemoteHistoryPublish();
    if (isMobileLikeClient()) await waitMs(BACKGROUND_HISTORY_SYNC_GAP_MS);
  }
}

/**
 * `chatHistoryRevisions` frame from the chat-list channel: changed chats get one
 * push-only pass (no agent-states / revisions HTTP); duplicates are dropped.
 *
 * @param {Record<string, any> | null | undefined} revisions
 * @returns {number} chats with a new head
 */
export function applyChatHistoryRevisionsFrame(revisions) {
  const fresh = recordPushedRevisions(revisions);
  if (fresh > 0 && deps) void pollChatHistoryRevisions('push');
  return fresh;
}

/**
 * Wrapper around one revision-poll pass. Pending UI publishes are batched only
 * around synchronous flag updates inside the pass (not across awaits). With the
 * freeze diagnostics flag off the counter calls are no-ops.
 *
 * @returns {Promise<void>}
 */
export async function runChatHistoryRevisionPoll(pushIds = null) {
  const counters = getUiFreezeCounters();
  if (counters) counters.beginPendingBatch();
  try {
    await runChatHistoryRevisionPollPass(pushIds);
  } finally {
    if (counters) counters.endPendingBatch();
  }
}

/**
 * One revisions POST per poll (getChatHistoryRevisions() would split into sequential GETs of 32),
 * split only when the id list exceeds the server batch cap. Parts are merged; any failed part makes
 * the merged response not ok, but revisions from successful parts are kept.
 *
 * @param {string[]} ids
 * @param {(ids: string[]) => Promise<{ ok?: boolean, revisions?: Record<string, any> }>} [post]
 * @returns {Promise<{ ok: boolean, revisions: Record<string, any> }>}
 */
export async function fetchPollRevisions(ids, post = postChatHistoryRevisionsBatch) {
  /** @type {string[][]} */
  const parts = [];
  for (let offset = 0; offset < ids.length; offset += MAX_POLL_REVISIONS_BATCH) {
    parts.push(ids.slice(offset, offset + MAX_POLL_REVISIONS_BATCH));
  }
  const responses = await Promise.all(parts.map((part) => post(part)));
  /** @type {Record<string, any>} */
  const revisions = {};
  let ok = true;
  for (const response of responses) {
    if (!response?.ok) {
      ok = false;
      continue;
    }
    if (response.revisions && typeof response.revisions === 'object') Object.assign(revisions, response.revisions);
  }
  return { ok, revisions };
}

/**
 * One revision-poll pass. Runs through `runChatHistoryRevisionPoll`; kept as a
 * separate function so the batch wrapper can measure the whole pass.
 *
 * @param {string[] | null} [pushIds] push-only pass: use the pushed heads of these
 *   chats, no agent-states and no revisions HTTP.
 * @returns {Promise<void>}
 */
async function runChatHistoryRevisionPollPass(pushIds = null) {
  const pushOnly = Array.isArray(pushIds);
  if (!deps || typeof document === 'undefined') return;
  if (document.hidden && pushOnly) parkPushIds(pushIds);
  if (document.hidden) return;
  // Blocked persisted local chats are dropped before any agent-state/history HTTP so a
  // missing/disabled plugin can never drive SDK sync for that chat.
  const chats = selectPersistedLocalChatHistoryPollChats(deps.getChats());
  if (chats.length === 0) return;
  const now = Date.now();
  if (!pushOnly && !shouldSkipAgentStatesHttp({
    redisBus: isRedisRoomBus(),
    hasOpenHarnessWs: deps?.hasOpenHarnessWs?.() === true,
  })) {
    try {
      // Remember when the request left: a WS frame that lands while it is in flight must
      // win over this response, which cannot contain it.
      const requestedAt = Date.now();
      const stateResponse = await getChatAgentStates();
      if (stateResponse?.ok) {
        const applied = applyAgentStatesToChats(chats, stateResponse.states, {
          requestedAt: sharedRequestedAt(stateResponse, requestedAt),
        });
        if (applied.changed && typeof deps.onAgentStatesChange === 'function') {
          deps.onAgentStatesChange(applied.dirtyIds);
        }
      }
    } catch (err) {
      deps.appLogger.log('chat-history-poll', 'agent-state poll failed', {
        error: String(err?.message || err),
      });
    }
  }
  // A chat can turn blocking while the agent-state request was in flight: re-check the
  // live state before deciding which chats may be history-polled or resume-synced.
  const eligibleChats = chats.filter(
    (chat) => !isBlockingPersistedLocalChatHarnessState(chat)
  );
  if (eligibleChats.length === 0) return;
  const activeChatId = deps.getActiveChatId();
  // Task 0.1/3.1: while diagnostics are on, report the raw candidate reasons
  // ("before") and the archive-gated result ("after") per chat, split by
  // archivedAt. Production keeps the exact previous call.
  const pollCounters = getUiFreezeCounters();
  const classifiedOptions = pollCounters
    ? {
      onClassified: (chat, info) => {
        for (const reason of info.candidateReasons) {
          pollCounters.recordMonitoringCandidate({ reason, archived: info.archived });
        }
        for (const reason of info.reasons) {
          pollCounters.recordMonitoringQualification({ reason, archived: info.archived });
        }
      },
    }
    : {};
  const monitoredSet = await selectMonitoredChatIdsAsync(
    eligibleChats,
    deps.getActiveChatId,
    getChatActivityAt,
    Date.now(),
    classifiedOptions,
  );
  const monitoredChatIds = selectHistoryHttpChatIds(
    monitoredSet,
    eligibleChats,
    {
      activeChatId,
      visibleChatIds: getRenderedSidebarChatIds(),
    },
  );
  const wsChatIds = selectBackgroundWsChatIds(eligibleChats, deps.getActiveChatId, getChatActivityAt, now);
  const pushIdSet = pushOnly ? new Set(pushIds) : null;
  // Pushed chats outside the monitored set wait for a later pass instead of being dropped.
  if (pushIdSet) parkPushIds(eligibleChats.filter((/** @type {any} */ chat) => pushIdSet.has(chat.id) && !monitoredChatIds.has(chat.id)).map((/** @type {any} */ chat) => chat.id));
  const monitoredChats = eligibleChats.filter(
    (/** @type {any} */ chat) => monitoredChatIds.has(chat.id) && (!pushIdSet || pushIdSet.has(chat.id))
  );
  if (pollCounters) {
    pollCounters.bump('poll.passes');
    pollCounters.bump('poll.eligibleChats', eligibleChats.length);
    pollCounters.bump('poll.monitoredChats', monitoredChats.length);
    pollCounters.bump('poll.visibleChats', getRenderedSidebarChatIds().size);
  }
  if (monitoredChats.length === 0) return;
  try {
    /** @type {Record<string, any>} */
    let revisions;
    if (pushOnly) {
      revisions = pushedRevisionsFor(monitoredChats);
    } else {
      const requestedAt = Date.now();
      const response = await fetchPollRevisions(monitoredChats.map((chat) => chat.id));
      if (!response?.ok) return;
      // A push frame that landed while this request was in flight beats its answer.
      revisions = mergePushedRevisions(
        response.revisions && typeof response.revisions === 'object' ? response.revisions : {},
        pushedRevisions,
        requestedAt,
      );
    }
    /** @type {Array<{ chat: object, revision: object }>} */
    const backgroundHttpJobs = [];
    beginPendingRemoteHistoryBatch();
    try {
    for (const chat of monitoredChats) {
      // Re-check the live state after the revision request and immediately before any
      // active resume sync or background fetch/ingest: a chat that flipped to blocking
      // in flight must not drive SDK history.
      if (isBlockingPersistedLocalChatHarnessState(chat)) continue;
      const revision = revisions[chat.id];
      if (pushOnly && !revision) continue;
      if (!revision || typeof revision.headSeq !== 'number') {
        setChatPendingRemoteHistoryFlag(chat, false);
        clearGapRecheck(chat.id);
        continue;
      }
      const localAck = getLastAckedSeq(chat.id);
      const viewAppliedSeq = getViewAppliedSeq(chat.id, chat);
      const storeLag = revision.headSeq > localAck;
      const viewLag = revision.headSeq > viewAppliedSeq;
      if (!storeLag && !viewLag) {
        setChatPendingRemoteHistoryFlag(chat, false);
        clearGapRecheck(chat.id);
        continue;
      }
      setChatPendingRemoteHistoryFlag(chat, true);
      if (!gapFirstSeenAt.has(chat.id)) gapFirstSeenAt.set(chat.id, now);
      const currentActiveId = deps.getActiveChatId();
      const isActive = chat.id === currentActiveId;
      const monitorMode = resolveBackgroundMonitorMode(
        chat,
        wsChatIds,
        monitoredChatIds,
        currentActiveId
      );
      const hasPendingDelegation = revision.hasPendingDelegation === true;
      if (
        !isActive &&
        shouldSkipBackgroundHistoryHttp({
          monitorMode,
          hasPendingDelegation,
        })
      ) {
        if (!viewLag) {
          setChatPendingRemoteHistoryFlag(chat, false);
          clearGapRecheck(chat.id);
        }
        continue;
      }
      if (isActive) {
        const wsOpen = chat.ws?.readyState === WebSocket.OPEN;
        const gapObservedAt = gapFirstSeenAt.get(chat.id) || now;
        if (
          shouldSkipActiveChatHistoryPollSync({
            headSeq: revision.headSeq,
            localAck,
            viewAppliedSeq,
            wsOpen,
            hydrating: chat._sdkHistoryHydrating === true,
            lastSyncAt: lastActiveHistorySyncAt.get(chat.id),
            now,
            gapObservedAt,
            hasPendingDelegation,
          })
        ) {
          if (!viewLag) {
            setChatPendingRemoteHistoryFlag(chat, false);
            clearGapRecheck(chat.id);
          } else {
            const graceLeft = ACTIVE_CHAT_HISTORY_POLL_WS_GRACE_MS - (now - gapObservedAt);
            if (wsOpen && graceLeft > 0) {
              scheduleGapRecheck(chat.id, graceLeft);
            }
          }
          continue;
        }
        // Close the sync batch and publish before the long resume fetch.
        endPendingRemoteHistoryBatch();
        const result = await deps.syncSdkHistoryOnResume(chat, { reason: 'cross_device_poll' });
        const viewSeqAfter = getViewAppliedSeq(chat.id, chat);
        const followUp = resolveHistorySyncPollFollowUp({
          status: result?.status,
          headSeq: revision.headSeq,
          viewAppliedSeq: viewSeqAfter,
          wsOpen: chat.ws?.readyState === WebSocket.OPEN,
          retryAttempt: historySyncRetryAttempt.get(chat.id) || 0,
        });
        if (followUp.canClearPending) {
          lastActiveHistorySyncAt.set(chat.id, Date.now());
          setChatPendingRemoteHistoryFlag(chat, false);
          clearGapRecheck(chat.id);
          historySyncRetryAttempt.delete(chat.id);
        } else if (followUp.retryDelayMs > 0) {
          historySyncRetryAttempt.set(
            chat.id,
            (historySyncRetryAttempt.get(chat.id) || 0) + 1
          );
          scheduleGapRecheck(chat.id, followUp.retryDelayMs, { replace: true });
        } else {
          historySyncRetryAttempt.delete(chat.id);
        }
        if (followUp.notifyRestored) {
          notifyChatConnectionRestored(chat);
        } else if (followUp.notifyReachable) {
          notifyChatBackendReachable(chat);
        }
        flushPendingRemoteHistoryPublish();
        beginPendingRemoteHistoryBatch();
        continue;
      }
      const backoffUntil = emptyPullBackoffUntil.get(chat.id) || 0;
      if (backoffUntil > now) continue;
      backgroundHttpJobs.push({ chat, revision });
    }
    } finally {
      endPendingRemoteHistoryBatch();
    }
    // Flush before the background batch HTTP: a long pull must not hold back
    // the badges for the chats already marked in this pass.
    flushPendingRemoteHistoryPublish();
    await pullBackgroundHistoryQueue(backgroundHttpJobs);
  } catch (err) {
    deps.appLogger.log('chat-history-poll', 'revision poll failed', {
      error: String(err?.message || err),
    });
  }
}

/**
 * @param {'full' | 'push'} [kind] `push` runs only for chats named by push frames.
 */
async function pollChatHistoryRevisions(kind = 'full') {
  if (kind === 'full') fullPollRequested = true;
  if (!tryEnterChatHistoryRevisionPoll()) return;
  try {
    do {
      pollQueued = false;
      const full = fullPollRequested;
      fullPollRequested = false;
      const pushIds = takePendingPushIds();
      // A full pass reads monitored heads itself; pushed ids stay parked for the rest.
      if (full) parkPushIds(pushIds);
      await runChatHistoryRevisionPoll(full ? null : pushIds);
    } while (pollQueued || fullPollRequested || hasPendingPushIds());
  } finally {
    leaveChatHistoryRevisionPoll();
  }
}

// Redis room bus: other instances change state too, an open socket here is not authoritative.
const isRedisRoomBus = () => deps?.getSdkRoomBusMode?.() === 'redis';
function isPollPushConnected() {
  return !isRedisRoomBus() && deps?.hasOpenHarnessWs?.() === true;
}

function isDocumentHidden() {
  return typeof document !== 'undefined' && document.hidden === true;
}

/**
 * @param {string} reason
 */
function requestSchedulerRefresh(reason) {
  if (reason !== 'visible') {
    void pollChatHistoryRevisions();
    return;
  }
  // Coming back to the tab: let the sockets resume first, then one pass.
  if (resumePollTimerId != null) clearTimeout(resumePollTimerId);
  const deferMs = isMobileLikeClient() ? RESUME_POLL_DEFER_MOBILE_MS : RESUME_POLL_DEFER_MS;
  resumePollTimerId = setTimeout(() => {
    resumePollTimerId = null;
    void pollChatHistoryRevisions();
  }, deferMs);
}

function startPolling() {
  if (pollScheduler != null || typeof window === 'undefined') return;
  pollScheduler = createHistoryPollScheduler({
    isHidden: isDocumentHidden,
    isPushConnected: isPollPushConnected,
    isFixedCadence: isRedisRoomBus,
    refresh: requestSchedulerRefresh,
  });
  pollScheduler.start();
}

function stopPolling() {
  pollScheduler?.stop();
  pollScheduler = null;
  if (resumePollTimerId != null) {
    clearTimeout(resumePollTimerId);
    resumePollTimerId = null;
  }
}

function bindPollEvents() {
  if (unbindPollEvents || typeof document === 'undefined') return;
  const onVisibility = () => {
    if (document.hidden) {
      invalidateAgentPresenceTrust();
      if (resumePollTimerId != null) {
        clearTimeout(resumePollTimerId);
        resumePollTimerId = null;
      }
    }
    pollScheduler?.onVisibilityChanged();
  };
  const onSocketState = () => pollScheduler?.onSocketStateChanged();
  const onRevisions = (/** @type {any} */ ev) => applyChatHistoryRevisionsFrame(ev?.detail?.revisions);
  /** @type {Array<[string, (ev: any) => void]>} */
  const windowListeners = [[CHAT_SOCKET_STATE_EVENT, onSocketState], ['cretli:chat-history-revisions', onRevisions]];
  document.addEventListener('visibilitychange', onVisibility);
  if (typeof window !== 'undefined') for (const [name, fn] of windowListeners) window.addEventListener(name, fn);
  unbindPollEvents = () => {
    document.removeEventListener('visibilitychange', onVisibility);
    if (typeof window !== 'undefined') for (const [name, fn] of windowListeners) window.removeEventListener(name, fn);
  };
}

/**
 * @param {ChatHistorySyncPollDeps} dependencies
 */
export function initChatHistorySyncPoll(dependencies) {
  deps = dependencies;
  // All three pending writers (poll, push inbox, convergence run) publish UI
  // changes through this single callback so one synchronous batch = one render.
  configureChatPendingRemoteHistoryPublisher(deps?.onPendingHistoryChange);
  bindPollEvents();
  startPolling();
}

export function stopChatHistorySyncPoll() {
  stopPolling();
  unbindPollEvents?.();
  unbindPollEvents = null;
  clearPushedRevisions();
  fullPollRequested = false;
  deps = null;
  configureChatPendingRemoteHistoryPublisher(null);
  pollInFlight = false;
  pollQueued = false;
  lastActiveHistorySyncAt.clear();
  historySyncRetryAttempt.clear();
  resetAgentPresenceSync();
  for (const timer of gapRecheckTimers.values()) clearTimeout(timer);
  gapRecheckTimers.clear();
  gapFirstSeenAt.clear();
}

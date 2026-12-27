/**
 * Applies authoritative HTTP history onto the rich view after local boot / replay settle.
 */

import {
  captureViewApplyToken,
  isViewApplyTokenCurrent,
  syncViewAppliedSessionKey,
} from './chatHistoryConvergence.js';
import { applyCatchUpSdkHistoryRecords, replaySdkRichViewHistory } from './chatHistoryViewApply.js';
import {
  resolveLocalToHttpMergeMode,
  LOCAL_HTTP_MERGE_CATCH_UP,
  LOCAL_HTTP_MERGE_REPLACE,
  waitForHistoryReplaySettled,
} from './chatHistoryHydrationLive.js';
import { partitionRecordsByWindowStart, rememberHistoryWindowStart } from './chatHistoryWindowOrder.js';
import { prependHistoryOlderLocal } from './chatHistoryMountedParking.js';
import { replaceSdkChatHistoryRecords } from '../../lib/sdk-chat-history-store.js';

/**
 * @typedef {{
 *   chatId: string,
 *   sessionKey: string,
 *   cursorSessionId: string,
 *   viewToken: { view?: object | null, generation?: number },
 * }} HydrationHttpBoundary
 */

/**
 * Snapshot chat/session/view ownership before a slow HTTP history pull.
 *
 * @param {object | null | undefined} chat
 * @param {string} sessionKey
 * @returns {HydrationHttpBoundary}
 */
export function captureHydrationHttpBoundary(chat, sessionKey) {
  const chatId = typeof chat?.id === 'string' ? chat.id : '';
  const resolvedSessionKey = typeof sessionKey === 'string' ? sessionKey.trim() : '';
  const cursorSessionId =
    typeof chat?.cursorSessionId === 'string' ? chat.cursorSessionId.trim() : '';
  return {
    chatId,
    sessionKey: resolvedSessionKey,
    cursorSessionId,
    viewToken: captureViewApplyToken(chat),
  };
}

/**
 * @param {object | null | undefined} chat
 * @param {HydrationHttpBoundary | null | undefined} boundary
 * @returns {boolean}
 */
export function isHydrationHttpBoundaryCurrent(chat, boundary) {
  if (!boundary || typeof boundary !== 'object') return false;
  const chatId = typeof chat?.id === 'string' ? chat.id : '';
  if (boundary.chatId && chatId !== boundary.chatId) return false;
  const cursorSessionId =
    typeof chat?.cursorSessionId === 'string' ? chat.cursorSessionId.trim() : '';
  if (boundary.cursorSessionId && cursorSessionId !== boundary.cursorSessionId) return false;
  if (boundary.sessionKey && cursorSessionId !== boundary.sessionKey) return false;
  return isViewApplyTokenCurrent(chat, boundary.viewToken);
}

/**
 * @param {unknown[]} records
 * @returns {number} the newest durable seq, 0 when the records carry none
 */
export function newestHistorySeq(records) {
  let newest = 0;
  for (const record of Array.isArray(records) ? records : []) {
    const seq = Number(/** @type {{ historySeq?: unknown } | null} */ (record)?.historySeq) || 0;
    if (seq > newest) newest = seq;
  }
  return newest;
}

/**
 * The cached window ended before the server page begins: appending that page would put new
 * turns right under old ones, and the turns between them could only be paged in above both.
 *
 * @param {{ localNewestSeq?: number, serverOldestSeq?: number }} range
 * @returns {boolean}
 */
export function hasGapBeforeServerPage({ localNewestSeq = 0, serverOldestSeq = 0 } = {}) {
  return localNewestSeq > 0 && serverOldestSeq > localNewestSeq + 1;
}

/**
 * Catch-up treats rows below the live watermark as shown. The first cached paint holds only the
 * last turns, so server rows between the parked prefix and that paint are on screen nowhere:
 * park them too, or scrolling up skips them.
 *
 * @param {any} chat
 * @param {unknown[]} serverEvents
 */
function parkServerRowsAboveView(chat, serverEvents) {
  const firstShownSeq = Number(chat._sdkRichView?.getOldestRenderedHistorySeq?.()) || 0;
  const above = firstShownSeq > 0
    ? serverEvents.filter((record) => {
      const seq = Number(/** @type {{ historySeq?: unknown } | null} */ (record)?.historySeq) || 0;
      return seq > 0 && seq < firstShownSeq;
    })
    : partitionRecordsByWindowStart(serverEvents, chat._historyWindowOldestAt || '').older;
  prependHistoryOlderLocal(chat, above);
}

/**
 * @param {object} chat
 * @param {unknown[]} serverEvents
 * @param {string} sessionKey
 * @param {boolean} structuredReplayDone
 * @param {HydrationHttpBoundary | null | undefined} httpBoundary
 * @param {(target: object) => void} [syncPlainBuffer]
 * @param {{ localNewestSeq?: number, serverOldestSeq?: number }} [range] cached end and server page start
 * @returns {Promise<{ hydratedRecords: unknown[], structuredReplayDone: boolean, staleHttp?: boolean }>}
 */
export async function mergeServerSdkHistoryIntoRichView(
  chat,
  serverEvents,
  sessionKey,
  structuredReplayDone,
  httpBoundary,
  syncPlainBuffer,
  range = {},
) {
  if (!chat?._sdkRichView || !Array.isArray(serverEvents) || serverEvents.length === 0) {
    return { hydratedRecords: serverEvents || [], structuredReplayDone };
  }
  const boundary = httpBoundary || captureHydrationHttpBoundary(chat, sessionKey);
  await waitForHistoryReplaySettled(chat);
  if (!isHydrationHttpBoundaryCurrent(chat, boundary)) {
    return { hydratedRecords: [], structuredReplayDone, staleHttp: true };
  }
  const resolvedSessionKey = sessionKey || '';
  const mergeMode = hasGapBeforeServerPage(range)
    ? LOCAL_HTTP_MERGE_REPLACE
    : resolveLocalToHttpMergeMode(chat, structuredReplayDone);
  if (mergeMode === LOCAL_HTTP_MERGE_CATCH_UP) {
    const applied = await applyCatchUpSdkHistoryRecords(chat, serverEvents);
    if (!isHydrationHttpBoundaryCurrent(chat, boundary)) {
      return { hydratedRecords: [], structuredReplayDone, staleHttp: true };
    }
    parkServerRowsAboveView(chat, serverEvents);
    if (applied > 0 && typeof syncPlainBuffer === 'function') syncPlainBuffer(chat);
    if (resolvedSessionKey) {
      await replaceSdkChatHistoryRecords(chat.id, resolvedSessionKey, serverEvents);
    }
    return { hydratedRecords: serverEvents, structuredReplayDone: true };
  }
  if (!isHydrationHttpBoundaryCurrent(chat, boundary)) {
    return { hydratedRecords: [], structuredReplayDone, staleHttp: true };
  }
  rememberHistoryWindowStart(chat, serverEvents, { reset: true });
  syncViewAppliedSessionKey(chat.id, chat, resolvedSessionKey);
  await replaySdkRichViewHistory(chat, serverEvents, { instant: true, source: 'http' });
  if (!isHydrationHttpBoundaryCurrent(chat, boundary)) {
    return { hydratedRecords: [], structuredReplayDone, staleHttp: true };
  }
  if (resolvedSessionKey) {
    await replaceSdkChatHistoryRecords(chat.id, resolvedSessionKey, serverEvents);
  }
  if (typeof syncPlainBuffer === 'function') syncPlainBuffer(chat);
  return { hydratedRecords: serverEvents, structuredReplayDone: true };
}

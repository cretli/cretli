import { countClaudeBackgroundTasks } from '../claude/claude-background-state.ts';
import { outstandingSdkBackgroundWork } from './sdk-run-background.ts';
import { supportsSdkRunSteer } from './sdk-run-steer.ts';

export const ROOM_STATE_HEARTBEAT_INTERVAL_MS = 15000;

/**
 * Builds a lightweight room snapshot for reconnect sync without full replay.
 *
 * @param {{
 *   eventStreamId?: string,
 *   eventSeq?: number,
 *   busy?: boolean,
 *   currentRun?: { id?: string } | null,
 *   lastRunId?: string | null,
 *   pendingPrompts?: Array<unknown>,
 *   clients?: Set<unknown>,
 *   _sdkBackgroundWork?: { pending?: Map<string, unknown> },
 * }} room
 * @returns {Record<string, unknown>}
 */
export function buildSdkRoomStatePayload(
  room: {
    eventStreamId?: string;
    eventSeq?: number;
    busy?: boolean;
    currentRun?: { id?: string } | null;
    lastRunId?: string | null;
    pendingPrompts?: Array<unknown>;
    clients?: Set<unknown>;
    _sdkBackgroundWork?: { pending?: Map<string, unknown> };
  } | any
): Record<string, unknown> {
  const eventStreamId =
    typeof room?.eventStreamId === 'string' ? room.eventStreamId.trim() : '';
  const lastRoomEventSeq = Number.isFinite(room?.eventSeq) ? Number(room.eventSeq) : 0;
  const queuedCount = Array.isArray(room?.pendingPrompts) ? room.pendingPrompts.length : 0;
  const currentRunId =
    room?.currentRun &&
    typeof room.currentRun === 'object' &&
    typeof room.currentRun.id === 'string'
      ? room.currentRun.id.trim()
      : '';
  const lastRunId = typeof room?.lastRunId === 'string' ? room.lastRunId.trim() : '';
  const lastRunStatus =
    typeof room?.lastRunStatus === 'string' ? room.lastRunStatus.trim() : '';
  const lastErrorCode =
    typeof room?.lastErrorCode === 'string' ? room.lastErrorCode.trim() : '';
  const lastErrorMessage =
    typeof room?.lastErrorMessage === 'string' ? room.lastErrorMessage.trim() : '';
  const pendingQuestionCount = room?._pendingQuestions instanceof Map
    ? room._pendingQuestions.size
    : (room?._pendingOpenCodeQuestions instanceof Map ? room._pendingOpenCodeQuestions.size : 0);
  const pendingPermissionCount =
    room?._pendingOpenCodePermissions instanceof Map ? room._pendingOpenCodePermissions.size : 0;
  const lastEventAt = Number.isFinite(room?.lastEventAt) ? Number(room.lastEventAt) : null;
  const transport = typeof room?.transport === 'string' ? room.transport.trim() : '';
  // Claude rooms steer through the live input stream (no `Run.steer`), so they
  // opt in with `steerViaInput` instead of a run handle method.
  const steerSupported = !!room?.busy
    && (supportsSdkRunSteer(room?.currentRun) || room?.steerViaInput === true);
  const backgroundOutstanding = outstandingSdkBackgroundWork(room?._sdkBackgroundWork);
  return {
    type: 'sdkRoomState',
    eventStreamId,
    busy: !!room?.busy,
    retry: room?._sdkCapacityRetry || null,
    hasCurrentRun: !!room?.currentRun,
    runId: currentRunId || lastRunId || null,
    lastRunId: lastRunId || null,
    lastRunStatus: lastRunStatus || null,
    lastErrorCode: lastErrorCode || null,
    lastErrorMessage: lastErrorMessage || null,
    lastRoomEventSeq,
    queuedCount,
    clientCount: room?.clients?.size || 0,
    pendingQuestionCount,
    // Live questions must remain recoverable even after their history page is evicted.
    pendingQuestions: [...(room?._pendingQuestions instanceof Map
      ? room._pendingQuestions.values()
      : (room?._pendingOpenCodeQuestions instanceof Map ? room._pendingOpenCodeQuestions.values() : []))]
      .filter((event: any) => event?.type === 'opencode_question'),
    pendingPermissionCount,
    lastEventAt,
    transport: transport || null,
    promptSuggestion: room?.promptSuggestion && typeof room.promptSuggestion.text === 'string'
      ? { text: room.promptSuggestion.text, turnRunId: String(room.promptSuggestion.turnRunId || '') }
      : null,
    steerSupported,
    backgroundOutstanding,
    claudeBackgroundTaskCount: room?._claudeSession?.alive === true && room?._claudeSession?.query
      ? countClaudeBackgroundTasks(room._claudeSession) : 0,
    at: Date.now(),
  };
}

/**
 * Returns true when the client should pull HTTP history to close a seq gap.
 *
 * @param {{ _sdkLastRoomEventSeq?: number, _sdkHistoryHydrating?: boolean }} chat
 * @param {Record<string, unknown>} message
 * @returns {boolean}
 */
export function shouldSyncHistoryFromRoomState(
  chat: { _sdkLastRoomEventSeq?: number; _sdkHistoryHydrating?: boolean },
  message: Record<string, unknown>
): boolean {
  if (!chat || chat._sdkHistoryHydrating === true) return false;
  if (!message || message.type !== 'sdkRoomState') return false;
  const serverSeq = Number(message.lastRoomEventSeq);
  if (!Number.isSafeInteger(serverSeq) || serverSeq < 1) return false;
  const clientSeq = Number(chat._sdkLastRoomEventSeq);
  if (!Number.isSafeInteger(clientSeq) || clientSeq < 1) return true;
  return serverSeq > clientSeq;
}

/**
 * @param {'idle' | 'active' | 'disconnected'} prev
 * @param {Record<string, unknown>} message
 * @returns {'idle' | 'active' | 'disconnected' | null}
 */
export function resolveAgentStateFromRoomState(
  prev: 'idle' | 'active' | 'disconnected',
  message: Record<string, unknown>
): 'idle' | 'active' | 'disconnected' | null {
  if (!message || message.type !== 'sdkRoomState') return null;
  if (message.busy === true) return 'active';
  const queuedCount = Number(message.queuedCount);
  if (Number.isSafeInteger(queuedCount) && queuedCount > 0) return 'active';
  const pendingQuestionCount = Number(message.pendingQuestionCount);
  if (Number.isSafeInteger(pendingQuestionCount) && pendingQuestionCount > 0) return 'active';
  const pendingPermissionCount = Number(message.pendingPermissionCount);
  if (Number.isSafeInteger(pendingPermissionCount) && pendingPermissionCount > 0) return 'active';
  if (prev === 'disconnected') return null;
  return 'idle';
}

/**
 * @param {unknown} clientSeq
 * @param {unknown} serverSeq
 * @returns {number | null}
 */
export function computeRoomEventSeqGap(clientSeq: unknown, serverSeq: unknown): number | null {
  const server = Number(serverSeq);
  if (!Number.isSafeInteger(server) || server < 0) return null;
  const client = Number(clientSeq);
  if (!Number.isSafeInteger(client) || client < 1) return server;
  return Math.max(0, server - client);
}

/**
 * @param {unknown} clientSeq
 * @param {unknown} serverSeq
 * @returns {{
 *   clientSeq: number | null,
 *   serverSeq: number | null,
 *   gap: number | null,
 *   gapLabel: string,
 *   isSynced: boolean,
 * }}
 */
export function formatRoomEventSeqDiag(
  clientSeq: unknown,
  serverSeq: unknown
): {
  clientSeq: number | null;
  serverSeq: number | null;
  gap: number | null;
  gapLabel: string;
  isSynced: boolean;
} {
  const normalizedClient =
    Number.isSafeInteger(Number(clientSeq)) && Number(clientSeq) > 0 ? Number(clientSeq) : null;
  const normalizedServer =
    Number.isSafeInteger(Number(serverSeq)) && Number(serverSeq) > 0 ? Number(serverSeq) : null;
  const gap = computeRoomEventSeqGap(normalizedClient, normalizedServer);
  if (gap == null) {
    return {
      clientSeq: normalizedClient,
      serverSeq: normalizedServer,
      gap: null,
      gapLabel: '—',
      isSynced: false,
    };
  }
  if (gap === 0) {
    return {
      clientSeq: normalizedClient,
      serverSeq: normalizedServer,
      gap: 0,
      gapLabel: '0 (synced)',
      isSynced: true,
    };
  }
  return {
    clientSeq: normalizedClient,
    serverSeq: normalizedServer,
    gap,
    gapLabel: String(gap),
    isSynced: false,
  };
}

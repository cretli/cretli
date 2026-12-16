import { shareRunEndSnapshot } from './run-end-snapshot.js';
/** Per-run accounting state retained with the room for delayed provider reports. */
const STATE_FIELDS = new Set([
  '_firstOutputAt', '_lastRecordedUsageTokens', '_lastUsagePayload', '_firstApiCallUsage',
  '_codexCallUsage', '_openCodeTokensByMessageId', '_usageWorkspaceFilePromise',
]);
const CONTEXT_FIELDS = [
  '_currentTurnId', '_contextEpoch',
  'transport', 'modelId', 'model', '_lastRequestedModelId', 'workspaceFile', 'workspaceId',
  'workspaceFolder', 'chatId', 'sessionKey', 'sourceSessionId', 'antigravitySessionId',
  'opencodeSessionId', 'codebuddySessionId', 'sessionId', 'watcherCycleId', 'delegationId',
  'delegationAttemptId', 'delegationWorkRole', 'delegationAssignment',
  'delegationAccountingScope', '_mistralBillingSource',
];
const isStateField = (key) => key.startsWith('_run') || STATE_FIELDS.has(key);

/** Capture the last measured context before a transport prepares the next turn. */
export function noteRunTelemetryContext(room) {
  const state = room?._usageRunStates?.get(room._runId);
  if (!state) return;
  state._currentTurnId = room._currentTurnId;
  state._contextEpoch = room._contextEpoch;
}

/** Save only mutable accounting fields; the original run's context stays frozen. */
export function archiveRunTelemetry(room) {
  const previous = room?._usageRunStates?.get(room._runId);
  if (!previous) return;
  shareRunEndSnapshot(room, previous);
  previous._usageHistoricalRun = true;
  for (const key of Object.keys(room)) if (isStateField(key)) previous[key] = room[key];
}

export function beginRunTelemetry(room) {
  if (!room?._runId) return;
  if (!(room._usageRunStates instanceof Map)) room._usageRunStates = new Map();
  const state = {};
  for (const key of Object.keys(room)) {
    if (isStateField(key) || CONTEXT_FIELDS.includes(key)) state[key] = room[key];
  }
  shareRunEndSnapshot(room, state);
  room._usageRunStates.set(room._runId, state);
}

/** Unknown explicit ids have isolated, unmeasured state and no current-run baseline. */
export function resolveRunTelemetry(room, runId) {
  const id = String(runId || '').trim();
  if (!room || !id || id === String(room._runId || '')) return room;
  const state = room._usageRunStates?.get(id);
  if (state) return state;
  const unknown = {
    _usageHistoricalRun: true,
    _runId: id,
    _runProfiles: room._runProfiles,
    _hasProfiledRuns: room._hasProfiledRuns,
    chatId: room.chatId,
    workspaceFile: room.workspaceFile,
    workspaceFolder: room.workspaceFolder,
    sessionKey: room.sessionKey,
  };
  if (!(room._usageRunStates instanceof Map)) room._usageRunStates = new Map();
  room._usageRunStates.set(id, unknown);
  return unknown;
}

/**
 * WebSocket rooms for the DeepSeek Harness SDK — SDK-compatible event protocol.
 */

import { randomUUID } from 'crypto';
import { rejectArchivedRoomPromptAsync } from '../../lib/chat-message-guard.js';
import {
  getChatByCursorSessionIdAsync,
  setChatDeepSeekSessionIdAsync,
  updateChatAsync,
} from '../../lib/persist/chats-persist.js';
import { runChatWrite } from '../../lib/chat-write-async.js';
import { resolveExecutionFolderForChat } from '../../lib/execution-folder.js';
import { beginEnforcedSdkMode, clearEnforcedSdkMode, normalizeSdkMode, readEnforcedSdkMode } from '../../lib/sdk/sdk-mode.ts';
import { buildAgentHelloPayload } from '../../lib/sdk/sdk-ws-handshake.ts';
import { sendSdkChatNotFoundAndClose } from '../../lib/sdk/sdk-ws-chat-gone.ts';
import { buildAssistantDeltaEvent, buildUserEvent } from '../../lib/agent-harness/event-normalizer.ts';
import {
  readClientDisplayText,
  resolvePromptUiText,
  resolveQueuedPromptUiText,
} from '../../lib/prompt-ui-text.js';
import {
  setActiveSelection,
  readClientSkillSelection,
  withSkillSelection,
} from '../../lib/skills/skill-selection.js';
import { handleQueueControlMessage, listHeldPromptTexts } from '../../lib/agent-harness/queue-controls.ts';
import { normalizeDeepSeekNotification } from './deepseek-event-normalizer.js';
import { decorateHarnessPrompt } from '../../lib/sdk/harness-plan-prompt.ts';
import { bindHarnessPlanSync } from '../../lib/sdk/harness-plan-sync.ts';
import { bindRoomToDelegation, noteDelegationRoomEvent, syncRoomDelegationAssignment } from '../../lib/delegation-run-bridge.js';
import { confirmDelegationReportsFromRoom } from '../../lib/delegation-report-context.js';
import { bindRoomRecoveryLifecycle, registerKernelChatRunAdapter } from '../../lib/chat-run/kernel-adapter.ts';
import { drainOnePendingPrompt } from '../../lib/agent-harness/pending-prompt-drain.ts';
import { registerPendingPromptRoomSource } from '../../lib/agent-harness/pending-prompt-resume.ts';
import { canAcceptNewRun } from '../../lib/update-gate.js';
import { msg } from '../../lib/messages.js';
import { createAgentRoomKernel } from '../../lib/agent-harness/room-kernel.ts';
import { isDeepSeekChat } from '../../lib/agent-transport.js';
import {
  resolvePlanModeSdkEventDecision,
  resolveReadOnlyGuardUserMessage,
} from '../../lib/sdk/sdk-plan-guard.ts';
import { resolvePlanGuardMcpServerIdentity } from '../../lib/mcp/mcp-session.js';
import { SCOUT_READ_ONLY_MESSAGE, isScoutReadOnlyChatId } from '../../lib/workspace-scout-chat.js';
import { trackSdkRoomRunOutcome } from '../../lib/sdk/sdk-run-outcome.ts';
import { getEffectiveDeepSeekApiKey } from './deepseek-api-key.js';
import { isDeepSeekCliFound } from './deepseek-cli.js';
import { loadDeepSeekSdk } from './deepseek-sdk.js';
import { resolveDefaultDeepSeekModel } from './deepseek-models.js';
import { buildDeepSeekHarnessOptions } from './deepseek-harness-options.js';
import { shouldReuseDeepSeekHarness } from './deepseek-harness-cache.js';
import { isReviewReadOnlyAssignment } from '../../lib/delegation-review-policy.js';
import {
  pinDeepSeekRootSessionId,
  resolveDeepSeekRunStatus,
  shouldRetryDeepSeekRunWithoutSession,
} from './deepseek-run-outcome.js';
import { buildMcpRuntimeContext, markMcpConfigApplied, prepareHarnessMcp } from '../../lib/mcp/mcp-session.js';
import { CONTEXT_RESTART_REASON, recordContextRestart } from '../../lib/usage/context-restarts.ts';
import {
  enforceWatcherOrchestratorMcpGate,
  isMcpOrchestratorErrorCode,
  stampWatcherOrchestratorRoom,
} from '../../lib/mcp/watcher-orchestrator-mcp-gate.js';

/**
 * A sessionId is only valid for the live dsh process. Reusing it after a
 * rebuild collides with the persisted log and the SDK returns an empty idle.
 * The dropped id is kept in memory so the next turn can tell the user that the
 * model context restarted instead of silently forgetting the conversation.
 * @param {any} room
 * @param {string} [reason]
 */
function clearDeepSeekSession(room, reason = '') {
  if (!room) return;
  const previous = String(room.deepseekSessionId || '').trim();
  room.deepseekSessionId = '';
  if (room.deepseekChildSessionIds instanceof Set) room.deepseekChildSessionIds.clear();
  if (room.deepseekChildDiagnostics instanceof Map) room.deepseekChildDiagnostics.clear();
  if (room.chatId) runChatWrite('setChatDeepSeekSessionId', () => setChatDeepSeekSessionIdAsync(room.chatId, ''), room.chatId);
  if (previous) {
    room.previousDeepSeekSessionId = previous;
    room._sessionResetReason = reason || room._sessionResetReason || 'the DeepSeek runtime restarted';
  }
}

/**
 * @param {any} room
 * @returns {Set<string>}
 */
function ensureChildSessions(room) {
  if (!(room.deepseekChildSessionIds instanceof Set)) {
    room.deepseekChildSessionIds = new Set();
  }
  return room.deepseekChildSessionIds;
}

/**
 * @param {any} room
 * @returns {Map<string, string>}
 */
function ensureChildDiagnostics(room) {
  if (!(room.deepseekChildDiagnostics instanceof Map)) {
    room.deepseekChildDiagnostics = new Map();
  }
  return room.deepseekChildDiagnostics;
}

/**
 * Prefer the pinned parent id over `result.sessionId` when a child is already known.
 * @param {any} room
 * @param {unknown} [result]
 * @param {string} [usedSessionId]
 * @returns {{ rootSessionId: string }}
 */
export function resolveDeepSeekRoomRunScope(room, result, usedSessionId = '') {
  const rec = result && typeof result === 'object' ? /** @type {Record<string, unknown>} */ (result) : null;
  return {
    rootSessionId: pinDeepSeekRootSessionId({
      roomRootId: room?.deepseekSessionId,
      usedSessionId,
      resultSessionId: rec?.sessionId,
      childSessionIds: room?.deepseekChildSessionIds,
    }),
  };
}

/**
 * Parent turn outcome, scoped so a child finish cannot override it.
 * @param {any} room
 * @param {unknown} result
 * @param {string} [usedSessionId]
 * @returns {{ status: 'completed' | 'error' | 'cancelled', errorMessage: string, reasonKind: string, isSessionCollision: boolean }}
 */
export function resolveDeepSeekRoomOutcome(room, result, usedSessionId = '') {
  return resolveDeepSeekRunStatus(result, resolveDeepSeekRoomRunScope(room, result, usedSessionId));
}

/**
 * Root session id stays on the parent dsh session. Child ids from workflow
 * subagents must not replace it or persist onto the chat.
 * @param {any} room
 * @param {string} sessionId
 * @param {boolean} [isChild]
 */
function rememberRootDeepSeekSession(room, sessionId, isChild = false) {
  const id = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!id) return;
  const children = ensureChildSessions(room);
  if (isChild) {
    children.add(id);
    return;
  }
  if (children.has(id)) return;
  if (room.deepseekSessionId && room.deepseekSessionId !== id) {
    children.add(id);
    return;
  }
  if (room.deepseekSessionId === id) return;
  room.deepseekSessionId = id;
  if (room.chatId) runChatWrite('setChatDeepSeekSessionId', () => setChatDeepSeekSessionIdAsync(room.chatId, id), room.chatId);
}

/**
 * Close the live harness and serialize successive closes so a queued run never
 * builds a new runtime while the previous one is still tearing down.
 * @param {any} room
 * @returns {Promise<void>}
 */
function closeRuntime(room) {
  const harness = room?._harness;
  if (room) room._harness = null;
  clearDeepSeekSession(room);
  const prior = room && room._closePromise ? room._closePromise : Promise.resolve();
  const closing = prior.catch(() => {}).then(async () => {
    if (!harness || typeof harness.close !== 'function') return;
    try {
      await harness.close();
    } catch (err) {
      console.warn('[deepseek-ws] runtime close failed:', err?.message || err);
    }
  });
  if (room) room._closePromise = closing;
  return closing;
}

function abortDeepSeekRoom(room) {
  if (room) room.cancelled = true;
  void closeRuntime(room);
}

const kernel = createAgentRoomKernel({
  transport: 'deepseek',
  logLabel: 'deepseek-ws',
  goneMessage: 'DeepSeek chat not found for this session.',
  abortRoom: abortDeepSeekRoom,
  afterBroadcast(room, payload) {
    trackSdkRoomRunOutcome(room, payload);
    noteDelegationRoomEvent(room, payload);
  },
});
const deepSeekRooms = kernel.rooms;
registerPendingPromptRoomSource(() => deepSeekRooms.values());
const {
  broadcastRoom,
  applySdkModeIfChanged,
  persistRoomEvent,
  flushPersistBuffer,
  sendRoomState,
  attachClient,
  detachClient,
  scheduleEventLogReplay,
} = kernel;

/**
 * Tell the user, once, that the model session was replaced and earlier turns
 * are no longer in its context.
 * @param {any} room
 */
function broadcastSessionResetNotice(room) {
  const reason = room && room._sessionResetReason;
  if (!reason) return;
  const previous = String(room.previousDeepSeekSessionId || '').trim();
  room._sessionResetReason = '';
  const detail = previous ? ` (previous session ${previous})` : '';
  broadcastRoom(room, {
    type: 'sdkEvent',
    event: buildAssistantDeltaEvent(
      `\n[DeepSeek started a new model session${detail}: ${reason}. Earlier turns are no longer in the model context.]\n`,
    ),
  });
}

/**
 * The dsh runtime accepts the MCP config only when it starts, so the applied
 * revision is recorded after the first run rather than after construction.
 * @param {any} room
 */
function markHarnessMcpApplied(room) {
  const pending = room && room._pendingMcpApply;
  if (!pending) return;
  room._pendingMcpApply = null;
  markMcpConfigApplied(pending.context, pending.servers, pending.revision);
}

/**
 * @param {string} sessionKey
 */
export function disposeDeepSeekRoom(sessionKey) {
  kernel.disposeRoom(sessionKey);
}

/**
 * @param {string} sessionKey
 * @param {string} model
 */
export function syncDeepSeekRoomModelFromChat(sessionKey, model) {
  const room = deepSeekRooms.get(sessionKey);
  if (!room) return;
  const nextModel = String(model || '').trim();
  if (!nextModel || nextModel === room.modelId) return;
  room.modelId = nextModel;
  recordContextRestart({
    chatId: room.chatId,
    harness: 'deepseek',
    reason: CONTEXT_RESTART_REASON.MODEL_CHANGE,
  });
  void closeRuntime(room);
}

/**
 * @param {Record<string, unknown>} event
 * @param {any} room
 * @returns {boolean}
 */
function applyPlanGuardIfNeeded(event, room) {
  const mode = readEnforcedSdkMode(room);
  const assignment = room.delegationAssignment;
  const scoutReadOnly = isScoutReadOnlyChatId(room?.chatId);
  const decision = resolvePlanModeSdkEventDecision({
    transport: 'deepseek',
    mode,
    assignment,
    event,
    scoutReadOnly,
    projectRoot: room.cwd,
    mcpServer: resolvePlanGuardMcpServerIdentity({ room, harness: 'deepseek', event }),
  });
  if (!decision.notify) return false;
  if (decision.abortRun) {
    room.cancelled = true;
    room._planGuardTriggered = true;
    void closeRuntime(room);
  }
  broadcastRoom(room, {
    type: 'sdkPlanGuard',
    message: scoutReadOnly
      ? SCOUT_READ_ONLY_MESSAGE
      : resolveReadOnlyGuardUserMessage(mode, assignment, 'deepseek'),
    toolName: typeof event.name === 'string' ? event.name : '',
  });
  return true;
}

/**
 * @param {any} room
 * @param {unknown} notification
 */
/**
 * Apply one DSH notification to room scope and return events that may broadcast.
 * Child session.event never becomes a parent assistant message.
 * @param {any} room
 * @param {unknown} notification
 * @returns {Array<Record<string, unknown>>}
 */
export function applyDeepSeekRoomNotification(room, notification) {
  const children = ensureChildSessions(room);
  const diagnostics = ensureChildDiagnostics(room);
  const items = normalizeDeepSeekNotification(notification, {
    rootSessionId: String(room.deepseekSessionId || ''),
    childSessionIds: children,
    childDiagnostics: diagnostics,
  });
  const broadcast = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'tool_call' && item.name === 'subagent' && typeof item.call_id === 'string' && item.call_id) {
      children.add(item.call_id);
    }
    if (item.type === 'usage' && item.usage && typeof item.usage === 'object') {
      // DSH emits one usage per step; delegation metrics need the run's
      // cumulative total, so fold each step into the SDK-compatible payload
      // collectRoomDelegationMetrics reads. `inputTokens` is already
      // cache-disjoint, so do not subtract cache again. The cache/reasoning
      // counters are carried along so cache-state inference does not lose them.
      // beginHarnessRun nulls this on the next sdkPromptStarted (per-run reset).
      const prev = room._lastUsagePayload && typeof room._lastUsagePayload === 'object'
        ? room._lastUsagePayload
        : { inputTokens: 0, outputTokens: 0 };
      room._lastUsagePayload = {
        inputTokens: (Number(prev.inputTokens) || 0) + (Number(item.usage.inputTokens) || 0),
        outputTokens: (Number(prev.outputTokens) || 0) + (Number(item.usage.outputTokens) || 0),
        cacheReadTokens: (Number(prev.cacheReadTokens) || 0) + (Number(item.usage.cacheReadTokens) || 0),
        cacheWriteTokens: (Number(prev.cacheWriteTokens) || 0) + (Number(item.usage.cacheWriteTokens) || 0),
        reasoningTokens: (Number(prev.reasoningTokens) || 0) + (Number(item.usage.reasoningTokens) || 0),
      };
    }
    if (item.kind === 'session' || item.kind === 'status') {
      rememberRootDeepSeekSession(room, String(item.sessionId || ''), item.child === true);
      continue;
    }
    if (typeof item.sessionId === 'string' && children.has(item.sessionId) && item.name !== 'subagent') {
      continue;
    }
    broadcast.push(item);
  }
  // Expected child sessions for run coverage: every discovered child session is
  // expected to report usage. A child that never does keeps coverage partial.
  room._runExpectedChildren = Math.max(Number(room._runExpectedChildren) || 0, children.size);
  return broadcast;
}

function handleNotification(room, notification) {
  const events = applyDeepSeekRoomNotification(room, notification);
  for (const item of events) {
    if (applyPlanGuardIfNeeded(item, room)) return;
    broadcastRoom(room, { type: 'sdkEvent', event: item });
  }
}

/**
 * @param {any} room
 * @returns {Promise<object | null>}
 */
async function ensureHarness(room) {
  const mcpContext = buildMcpRuntimeContext({
    chat: await getChatByCursorSessionIdAsync(room.sessionKey) || { id: room.chatId, workspaceFolder: room.cwd, agentTransport: 'deepseek' },
    room,
    harness: 'deepseek',
    mode: room.sdkMode,
  });
  const mcpPrep = prepareHarnessMcp(mcpContext);
  const reviewReadOnly = isReviewReadOnlyAssignment(room.delegationAssignment);
  if (shouldReuseDeepSeekHarness(room, mcpPrep.revision, reviewReadOnly, room.delegationAttemptId)) return room._harness;
  if (room._harness) {
    let reason = CONTEXT_RESTART_REASON.PROCESS_RECREATED;
    if (room._mcpRevision !== mcpPrep.revision) reason = CONTEXT_RESTART_REASON.MCP_REVISION;
    else if (room._reviewReadOnly !== reviewReadOnly) reason = CONTEXT_RESTART_REASON.SESSION_DROP;
    recordContextRestart({
      chatId: room.chatId,
      harness: 'deepseek',
      reason,
    });
  }
  await closeRuntime(room);
  if (room.cancelled) return null;
  const sdk = await loadDeepSeekSdk();
  if (room.cancelled) return null;
  const DeepSeekHarness = sdk.DeepSeekHarness;
  if (typeof DeepSeekHarness !== 'function') {
    throw new Error('DeepSeekHarness export is missing from @deepseek-ai/dsh-sdk-client.');
  }
  const harness = new DeepSeekHarness(buildDeepSeekHarnessOptions({
    cwd: room.cwd,
    model: room.modelId,
    mcpBridge: mcpPrep.bridge,
    reviewReadOnly,
  }));
  if (room.cancelled) {
    try {
      await harness.close();
    } catch {
      // cancelled before the runtime ever started
    }
    return null;
  }
  room._harness = harness;
  room._mcpRevision = mcpPrep.revision;
  room._reviewReadOnly = reviewReadOnly;
  room._harnessAttemptId = String(room.delegationAttemptId || '');
  room._pendingMcpApply = { context: mcpContext, servers: mcpPrep.servers, revision: mcpPrep.revision };
  return harness;
}


/**
 * @param {any} room
 * @param {object} chat
 */
function bindDeepSeekPromptRunner(room, chat) {
  void chat;
  if (!Array.isArray(room.pendingPrompts)) room.pendingPrompts = [];
  /**
   * @param {string} text
   * @param {string} [modeOverride]
   * @param {string} [displayText]
   */
  function enqueuePrompt(text, modeOverride, displayText = '', selection = null, origin = null, requestId = '') {
    const uiText = resolvePromptUiText(text, displayText);
    const item = {
      text,
      mode: normalizeSdkMode(modeOverride || room.sdkMode),
    };
    if (uiText && uiText !== text) item.displayText = uiText;
    withSkillSelection(item, selection);
    if (origin) item.origin = origin;
    if (requestId) item.requestId = requestId;
    room.pendingPrompts.push(item);
    broadcastRoom(room, { type: 'sdkQueued', text: uiText || text }, { log: false });
    sendRoomState(room);
  }

  /**
   * @returns {void}
   */
  function drainQueue() {
    drainOnePendingPrompt(room, (/** @type {any} */ next) => {
      void runPrompt(next.text, next.mode, true, next.displayText, next.selection, next.origin, next.requestId);
    });
  }

  /**
   * @param {any} harness
   * @param {string} prompt
   * @returns {Promise<{ result: unknown, scope: { rootSessionId: string } }>}
   */
  async function runDeepSeekTurn(harness, prompt) {
    const usedSessionId = String(room.deepseekSessionId || '').trim();
    const ownsHarness = () => room._harness === harness;
    /** @type {{ sessionId?: string, onNotification: (notification: unknown) => void }} */
    const runOptions = {
      onNotification: (notification) => {
        if (room.cancelled || !ownsHarness()) return;
        handleNotification(room, notification);
      },
    };
    if (usedSessionId) runOptions.sessionId = usedSessionId;
    let result = await harness.run(prompt, runOptions);
    markHarnessMcpApplied(room);
    let scope = resolveDeepSeekRoomRunScope(room, result, usedSessionId);
    if (!room.cancelled && ownsHarness()
      && shouldRetryDeepSeekRunWithoutSession(result, usedSessionId, scope)) {
      clearDeepSeekSession(room, 'the previous session collided with a persisted dsh log');
      broadcastSessionResetNotice(room);
      result = await harness.run(prompt, { onNotification: runOptions.onNotification });
      markHarnessMcpApplied(room);
      scope = resolveDeepSeekRoomRunScope(room, result, '');
    }
    if (!room.cancelled && ownsHarness() && scope.rootSessionId) {
      rememberRootDeepSeekSession(room, scope.rootSessionId);
    }
    return { result, scope };
  }

  /**
   * @param {string} text
   * @param {string} [modeOverride]
   * @param {boolean} [fromQueue]
   * @param {string} [displayText]
   * @param {unknown} [selection] Explicit skill IDs / mention policy of this prompt.
   */
  async function runPrompt(text, modeOverride, fromQueue = false, displayText = '', selection = null, origin = null, requestId = '') {
    if (await rejectArchivedRoomPromptAsync(room, broadcastRoom)) return;
    const trimmed = String(text || '').trim();
    if (!trimmed) return;
    const uiText = resolvePromptUiText(trimmed, displayText);
    if (room.busy) {
      enqueuePrompt(trimmed, modeOverride, displayText, selection, origin, requestId);
      return;
    }
    if (!canAcceptNewRun()) {
      if (fromQueue === true) {
        room.pendingPrompts.unshift(withSkillSelection({
          text: trimmed,
          mode: normalizeSdkMode(modeOverride || room.sdkMode),
          ...(uiText && uiText !== trimmed ? { displayText: uiText } : {}),
          ...(origin ? { origin } : {}),
          ...(requestId ? { requestId } : {}),
        }, selection));
        return;
      }
      broadcastRoom(room, {
        type: 'sdkError',
        code: 'update_in_progress',
        message: msg(null, 'update.notAcceptingRuns'),
      });
      return;
    }
    room.busy = true;
    setActiveSelection(room, selection);
    room.cancelled = false;
    room._planGuardTriggered = false;
    const runId = randomUUID();
    room.currentRun = { id: runId, startedAt: Date.now() };
    const mode = normalizeSdkMode(modeOverride || room.sdkMode);
    room.sdkMode = mode;
    beginEnforcedSdkMode(room, mode);
    syncRoomDelegationAssignment(room);
    broadcastRoom(room, {
      type: 'sdkPromptStarted',
      runId,
      text: uiText,
      ...(origin ? { origin } : {}),
      ...(requestId ? { requestId } : {}),
      fromQueue: fromQueue === true,
      remaining: room.pendingPrompts.length,
    });
    broadcastRoom(room, { type: 'sdkBusy', busy: true }, { log: false });
    sendRoomState(room);
    persistRoomEvent(room, { kind: 'localUser', text: uiText, ...(origin ? { origin } : {}), ...(requestId ? { requestId } : {}) }, true);
    broadcastRoom(room, { type: 'sdkEvent', event: buildUserEvent(uiText) });
    broadcastRoom(room, {
      type: 'sdkRunProgress',
      runId,
      phase: 'setup',
      transport: 'deepseek',
    }, { log: false });
    let status = 'completed';
    let errorMessage = '';
    let mcpGateErrorCode = '';
    try {
      const harness = await ensureHarness(room);
      if (!harness || room.cancelled) {
        status = 'cancelled';
      } else {
        const mcpContext = buildMcpRuntimeContext({
          chat,
          room,
          harness: 'deepseek',
          mode,
        });
        const mcpPrep = prepareHarnessMcp(mcpContext);
        const mcpBlock = await enforceWatcherOrchestratorMcpGate({
          chat,
          room,
          mcpPrep,
          mcpContext,
          sessionStartedAt: room.currentRun.startedAt,
        });
        if (mcpBlock) {
          mcpGateErrorCode = mcpBlock.code;
          status = 'error';
          errorMessage = mcpBlock.message;
        } else {
        broadcastRoom(room, {
          type: 'sdkRunProgress',
          runId,
          phase: 'stream',
          transport: 'deepseek',
        }, { log: false });
        broadcastSessionResetNotice(room);
        confirmDelegationReportsFromRoom(room);
        const { result, scope } = await runDeepSeekTurn(
          harness,
          await decorateHarnessPrompt(room, trimmed, 'deepseek'),
        );
        if (room._planGuardTriggered) {
          status = 'plan_guard_cancelled';
          errorMessage = resolveReadOnlyGuardUserMessage(mode, room.delegationAssignment, 'deepseek');
        } else if (room.cancelled) {
          status = 'cancelled';
        } else {
          const outcome = resolveDeepSeekRunStatus(result, scope);
          if (outcome.status === 'error') {
            status = 'error';
            errorMessage = outcome.errorMessage;
          } else if (outcome.status === 'cancelled') {
            status = 'cancelled';
          }
        }
        }
      }
    } catch (err) {
      const errCode = String(err?.code || '');
      if (isMcpOrchestratorErrorCode(errCode)) mcpGateErrorCode = errCode;
      if (room.cancelled || room._planGuardTriggered) {
        status = room._planGuardTriggered ? 'plan_guard_cancelled' : 'cancelled';
      } else {
        status = 'error';
        errorMessage = err?.message ? String(err.message) : String(err);
      }
      void closeRuntime(room);
    } finally {
      room.busy = false;
      room.currentRun = null;
      clearEnforcedSdkMode(room);
      broadcastRoom(room, { type: 'sdkBusy', busy: false }, { log: false });
      const finished = {
        type: 'sdkRunFinished',
        runId,
        status,
        lastErrorMessage: errorMessage,
      };
      const errorCode = mcpGateErrorCode
        || (errorMessage && status === 'error' ? 'deepseek_error' : '');
      if (errorCode) finished.lastErrorCode = errorCode;
      broadcastRoom(room, finished);
      if (errorMessage && status === 'error') {
        broadcastRoom(room, {
          type: 'sdkError',
          code: errorCode || 'deepseek_error',
          message: errorMessage,
        });
      }
      sendRoomState(room);
      flushPersistBuffer(room);
      drainQueue();
    }
  }


  async function cancelCurrentRun() {
    room.cancelled = true;
    await closeRuntime(room);
  }
  room.startPrompt = runPrompt;
  room.drainQueue = drainQueue;
  room.cancelCurrentRun = cancelCurrentRun;
  bindRoomRecoveryLifecycle({ room, chat, transport: 'deepseek' });
}


/**
 * @param {string} sessionKey
 * @param {{ workspaceDirForAgent?: Function, todoSyncDataDir?: string, delegationId?: string, attemptId?: string }} [deps]
 */
export async function ensureDeepSeekRoom(sessionKey, deps = {}) {
  if (!getEffectiveDeepSeekApiKey()) {
    return {
      error: 'Missing DeepSeek API key (DEEPSEEK_API_KEY or Settings → Harness → DeepSeek).',
      code: 'missing_api_key',
    };
  }
  if (!isDeepSeekCliFound()) {
    return {
      error: 'DeepSeek Harness CLI not found. Install `@deepseek-ai/dsh` or set DSH_BIN.',
      code: 'missing_cli',
    };
  }
  const chat = await getChatByCursorSessionIdAsync(sessionKey);
  if (!chat) {
    return { error: 'DeepSeek chat not found for this session.', code: 'chat_not_found' };
  }
  if (!isDeepSeekChat(chat)) {
    return { error: 'DeepSeek chat not found for this session.', code: 'invalid_session' };
  }
  const cwd = resolveExecutionFolderForChat(chat, deps.workspaceDirForAgent);
  if (!cwd) {
    return { error: 'Missing workspace directory.', code: 'no_cwd' };
  }
  let room = deepSeekRooms.get(sessionKey);
  if (!room) {
    room = kernel.createRoomState({
      sessionKey,
      chatId: chat.id,
      chatTitle: chat.title || chat.id,
      cwd,
      modelId: chat.model || resolveDefaultDeepSeekModel(),
      sdkMode: normalizeSdkMode(chat.sdkMode),
      cancelled: false,
      deepseekSessionId: typeof chat.deepseekSessionId === 'string' ? chat.deepseekSessionId : '',
      currentRun: null,
      _harness: null,
      _closePromise: null,
      _pendingMcpApply: null,
      previousDeepSeekSessionId: '',
      _sessionResetReason: '',
      _planGuardTriggered: false,
    });
    deepSeekRooms.set(sessionKey, room);
  } else {
    room.cwd = cwd;
    room.modelId = chat.model || room.modelId || resolveDefaultDeepSeekModel();
    room.sdkMode = normalizeSdkMode(chat.sdkMode);
    if (typeof chat.deepseekSessionId === 'string' && chat.deepseekSessionId.trim()) {
      room.deepseekSessionId = chat.deepseekSessionId.trim();
    }
  }
  bindHarnessPlanSync(room, deps);
  await bindRoomToDelegation(room, deps);
  stampWatcherOrchestratorRoom(room, chat, deps);
  bindDeepSeekPromptRunner(room, chat);
  return { room, chat };
}

/**
 * @param {import('ws').WebSocket} ws
 * @param {string} sessionKey
 * @param {{ workspaceDirForAgent: (p: string | null) => string, todoSyncDataDir?: string }} deps
 */
export async function handleDeepSeekAgentWebSocket(ws, sessionKey, deps) {
  const ensured = await ensureDeepSeekRoom(sessionKey, deps);
  if ('error' in ensured) {
    if (ensured.code === 'chat_not_found') {
      sendSdkChatNotFoundAndClose(ws, ensured.error);
      return;
    }
    if (ws.readyState === 1) {
      ws.send(JSON.stringify({
        type: 'sdkError',
        code: ensured.code,
        message: ensured.error,
      }));
    }
    ws.close();
    return;
  }
  const { room, chat } = ensured;
  attachClient(room, ws);
  const hello = buildAgentHelloPayload({
    transport: 'deepseek',
    sessionKey,
    modelId: room.modelId,
    sdkMode: room.sdkMode,
    eventStreamId: room.eventStreamId,
    busy: !!room.busy,
    queuedPrompts: room.pendingPrompts.map((item) => resolveQueuedPromptUiText(item)),
    heldPrompts: listHeldPromptTexts(room),
  });
  if (ws.readyState === 1) ws.send(JSON.stringify(hello));
  sendRoomState(room);
  scheduleEventLogReplay(room, ws);

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(Buffer.from(raw).toString('utf8'));
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ping') {
      if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'pong' }));
      return;
    }
    if (msg.type === 'cancel') {
      void room.cancelCurrentRun();
      return;
    }
    if (handleQueueControlMessage(room, msg, { broadcast: broadcastRoom })) return;
    if (msg.type === 'setSdkMode') {
      applySdkModeIfChanged(room, msg.mode, { chatId: chat.id, updateChat: updateChatAsync });
      return;
    }
    if (msg.type === 'send' && typeof msg.text === 'string') {
      void room.startPrompt(msg.text, msg.mode, false, readClientDisplayText(msg), readClientSkillSelection(msg));
    }
  });

  ws.on('close', () => {
    detachClient(room, ws, sessionKey);
  });
}

registerKernelChatRunAdapter({
  transport: 'deepseek',
  rooms: deepSeekRooms,
  ensureRoom: ensureDeepSeekRoom,
});

/**
 * @param {string} sessionKey
 * @returns {Record<string, unknown> | null}
 */
export function getDeepSeekRoomDiag(sessionKey) {
  const room = deepSeekRooms.get(sessionKey);
  if (!room) return null;
  return {
    transport: 'deepseek',
    busy: !!room.busy,
    modelId: room.modelId,
    clients: room.clients.size,
    eventSeq: room.eventSeq,
    deepseekSessionId: room.deepseekSessionId || '',
    lastRunId: room.lastRunId || null,
    lastRunStatus: room.lastRunStatus || null,
    queuedCount: Array.isArray(room.pendingPrompts) ? room.pendingPrompts.length : 0,
  };
}

import { createHostedToolPermissionGate, handleHostedToolPermissionReply } from '../../lib/approval/hosted-tool-permission.ts';
/**
 * WebSocket rooms for OpenRouter agent harness — SDK-compatible event protocol.
 */

import { randomUUID } from 'crypto';
import { rejectArchivedRoomPromptAsync } from '../../lib/chat-message-guard.js';
import { getChatByCursorSessionIdAsync, updateChatAsync } from '../../lib/persist/chats-persist.js';
import { resolveExecutionFolderForChat } from '../../lib/execution-folder.js';
import { getEffectiveOpenRouterApiKey } from '../../lib/providers/openrouter/openrouter-api-key.ts';
import { beginEnforcedSdkMode, clearEnforcedSdkMode, normalizeSdkMode } from '../../lib/sdk/sdk-mode.ts';
import { buildAgentHelloPayload } from '../../lib/sdk/sdk-ws-handshake.ts';
import { sendSdkChatNotFoundAndClose } from '../../lib/sdk/sdk-ws-chat-gone.ts';
import {
  appendUserMessage,
  runOpenRouterAgentLoop,
} from './openrouter-agent-loop.js';
import { abortRoomController, createAgentRoomKernel } from '../../lib/agent-harness/room-kernel.ts';
import { buildUserEvent } from '../../lib/agent-harness/event-normalizer.ts';
import {
  readClientDisplayText,
  resolvePromptUiText,
  resolveQueuedPromptUiText,
} from '../../lib/prompt-ui-text.js';
import { isOpenRouterChat } from '../../lib/agent-transport.js';
import { decorateHarnessPrompt } from '../../lib/sdk/harness-plan-prompt.ts';
import { bindHarnessPlanSync } from '../../lib/sdk/harness-plan-sync.ts';
import { bindRoomToDelegation, noteDelegationRoomEvent, syncRoomDelegationAssignment } from '../../lib/delegation-run-bridge.js';
import { confirmDelegationReportsFromRoom } from '../../lib/delegation-report-context.js';
import { registerChatRunAdapter } from '../../lib/chat-run-service.js';
import { canAcceptNewRun } from '../../lib/update-gate.js';
import { drainOnePendingPrompt } from '../../lib/agent-harness/pending-prompt-drain.ts';
import { handleQueueControlMessage, listHeldPromptTexts } from '../../lib/agent-harness/queue-controls.ts';
import {
  setActiveSelection,
  readClientSkillSelection,
  selectionFromSkillIds,
  withSkillSelection,
} from '../../lib/skills/skill-selection.js';
import { msg } from '../../lib/messages.js';
import { loadChatHistory } from '../../lib/persist/chat-history-service.js';
import { buildOpenRouterConversationFromHistory, planOpenRouterInstructionDelivery } from '../../lib/providers/openrouter/openrouter-conversation-hydrate.ts';
import { buildMcpRuntimeContext, markMcpConfigApplied, prepareHarnessMcp } from '../../lib/mcp/mcp-session.js';
import { loadOpenRouterMcpTools } from '../../lib/mcp/mcp-openrouter-tools.js';
import { isScoutReadOnlyChatId } from '../../lib/workspace-scout-chat.js';
import {
  enforceWatcherOrchestratorMcpGate,
  stampWatcherOrchestratorRoom,
} from '../../lib/mcp/watcher-orchestrator-mcp-gate.js';

const kernel = createAgentRoomKernel({
  transport: 'openrouter',
  logLabel: 'openrouter-ws',
  goneMessage: 'OpenRouter chat not found for this session.',
  afterBroadcast: noteDelegationRoomEvent,
});
const openRouterRooms = kernel.rooms;
const {
  broadcastRoom,
  applySdkModeIfChanged,
  persistRoomEvent,
  flushPersistBuffer,
  attachClient,
  detachClient,
  scheduleEventLogReplay,
} = kernel;
const DEFAULT_OPENROUTER_MODEL = 'openai/gpt-4o-mini';

/**
 * @param {string} sessionKey
 */
export function disposeOpenRouterRoom(sessionKey) {
  kernel.disposeRoom(sessionKey);
}

/**
 * @param {string} sessionKey
 * @param {{ workspaceDirForAgent: (p: string | null) => string, todoSyncDataDir?: string, delegationId?: string, attemptId?: string }} deps
 * @returns {{ room: object, chat: object } | { error: string, code: string }}
 */
export async function ensureOpenRouterRoom(sessionKey, deps) {
  const chat = await getChatByCursorSessionIdAsync(sessionKey);
  if (!chat || !isOpenRouterChat(chat)) {
    return { error: 'OpenRouter chat not found for this session.', code: 'invalid_session' };
  }
  const cwd = resolveExecutionFolderForChat(chat, deps.workspaceDirForAgent);
  if (!cwd) {
    return { error: 'Missing workspace directory.', code: 'no_cwd' };
  }
  let room = openRouterRooms.get(sessionKey);
  if (!room) {
    room = kernel.createRoomState({
      sessionKey,
      chatId: chat.id,
      chatTitle: chat.title || chat.id,
      cwd,
      modelId: chat.model || DEFAULT_OPENROUTER_MODEL,
      sdkMode: normalizeSdkMode(chat.sdkMode),
      cancelled: false,
      abortController: null,
      conversationMessages: buildOpenRouterConversationFromHistory(
        (await loadChatHistory(chat.id))?.events || [],
      ),
    });
    planOpenRouterInstructionDelivery(room, { hydrated: true });
    openRouterRooms.set(sessionKey, room);
  } else {
    room.cwd = cwd;
    room.modelId = chat.model || room.modelId || DEFAULT_OPENROUTER_MODEL;
    room.sdkMode = normalizeSdkMode(chat.sdkMode);
  }
  if (!Array.isArray(room.pendingPrompts)) room.pendingPrompts = [];
  room.drainQueue = () => drainOpenRouterQueue(room, chat);
  bindHarnessPlanSync(room, deps);
  await bindRoomToDelegation(room, deps);
  stampWatcherOrchestratorRoom(room, chat, deps);
  return { room, chat };
}

/**
 * Hand the next queued prompt (with its skill selection) to a fresh run.
 *
 * @param {any} room
 * @param {object} chat
 */
function drainOpenRouterQueue(room, chat) {
  drainOnePendingPrompt(room, (/** @type {any} */ next) => {
    void runOpenRouterPrompt(room, chat, next.text, next.mode, next.displayText || '', next.selection);
  });
}

/**
 * Queue a prompt that arrived while a run is active. The payload (text, mode,
 * display text and skill selection) is kept, so a busy room never drops it.
 *
 * @param {any} room
 * @param {string} text
 * @param {string} [modeOverride]
 * @param {string} [displayText]
 * @param {unknown} [selection]
 */
function enqueueOpenRouterPrompt(room, text, modeOverride, displayText, selection = null) {
  if (!Array.isArray(room.pendingPrompts)) room.pendingPrompts = [];
  const uiText = resolvePromptUiText(text, displayText);
  const item = { text, mode: normalizeSdkMode(modeOverride || room.sdkMode) };
  if (uiText && uiText !== text) item.displayText = uiText;
  withSkillSelection(item, selection);
  room.pendingPrompts.push(item);
  broadcastRoom(room, {
    type: 'sdkQueued',
    position: room.pendingPrompts.length,
    text: uiText || text,
  });
}

/**
 * @param {object} room
 * @param {object} chat
 * @param {string} text
 * @param {string} [modeOverride]
 * @param {string} [displayText]
 * @param {unknown} [selection] Explicit skill IDs / mention policy of this prompt.
 */
async function runOpenRouterPrompt(room, chat, text, modeOverride, displayText = '', selection = null) {
  if (await rejectArchivedRoomPromptAsync(room, broadcastRoom)) return;
  const trimmed = String(text || '').trim();
  if (!trimmed) return;
  const uiText = resolvePromptUiText(trimmed, displayText);
  if (room.busy) {
    enqueueOpenRouterPrompt(room, trimmed, modeOverride, displayText, selection);
    return;
  }
  if (!canAcceptNewRun()) {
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
  room.abortController = new AbortController();
  const runId = randomUUID();
  room.currentRun = { id: runId, startedAt: Date.now() };
  const mode = normalizeSdkMode(modeOverride || room.sdkMode);
  room.sdkMode = mode;
  beginEnforcedSdkMode(room, mode);
  syncRoomDelegationAssignment(room);
  broadcastRoom(room, { type: 'sdkPromptStarted', runId });
  broadcastRoom(room, { type: 'sdkBusy', busy: true });
  persistRoomEvent(room, { kind: 'localUser', text: uiText }, true);
  broadcastRoom(room, { type: 'sdkEvent', event: buildUserEvent(uiText) });
  room.conversationMessages = appendUserMessage(
    room.conversationMessages,
    await decorateHarnessPrompt(room, trimmed, 'openrouter'),
  );
  const model = String(room.modelId || chat.model || DEFAULT_OPENROUTER_MODEL).trim() || DEFAULT_OPENROUTER_MODEL;
  const mcpContext = buildMcpRuntimeContext({
    chat,
    room,
    harness: 'openrouter',
    mode: room.sdkMode,
  });
  const mcpPrep = prepareHarnessMcp(mcpContext);
  const extraTools = await loadOpenRouterMcpTools(mcpContext);
  markMcpConfigApplied(mcpContext, mcpPrep.servers, mcpPrep.revision);
  const mcpBlock = await enforceWatcherOrchestratorMcpGate({
    chat,
    room,
    mcpPrep,
    mcpContext,
    sessionStartedAt: room.currentRun.startedAt,
    liveToolNames: extraTools.map((tool) => String(tool?.function?.name || '').trim()).filter(Boolean),
  });
  if (mcpBlock) {
    room.busy = false;
    room.abortController = null;
    room.currentRun = null;
    clearEnforcedSdkMode(room);
    broadcastRoom(room, { type: 'sdkBusy', busy: false });
    broadcastRoom(room, {
      type: 'sdkRunFinished',
      runId,
      status: 'error',
      lastErrorMessage: mcpBlock.message,
      lastErrorCode: mcpBlock.code,
    });
    broadcastRoom(room, {
      type: 'sdkError',
      code: mcpBlock.code,
      message: mcpBlock.message,
    });
    flushPersistBuffer(room);
    drainOpenRouterQueue(room, chat);
    return;
  }
  let reportsConfirmed = false;
  const confirmReports = () => {
    if (reportsConfirmed) return;
    reportsConfirmed = true;
    confirmDelegationReportsFromRoom(room);
  };
  const result = await runOpenRouterAgentLoop({
    room,
    checkPermission: createHostedToolPermissionGate({ harness: 'openrouter', room: /** @type {any} */ (room), broadcastRoom, sendRoomState: kernel.sendRoomState }),
    model,
    cwd: room.cwd,
    mode: room.sdkMode,
    assignment: room.delegationAssignment,
    delegationId: room.delegationId,
    attemptId: room.delegationAttemptId,
    scoutReadOnly: isScoutReadOnlyChatId(room?.chatId),
    messages: room.conversationMessages,
    extraTools,
    mcpContext,
    signal: room.abortController.signal,
    callbacks: {
      onEvent: (event) => {
        confirmReports();
        broadcastRoom(room, { type: 'sdkEvent', event });
      },
      onFinished: (status, detail) => {
        if (status === 'completed') confirmReports();
        room.busy = false;
        room.abortController = null;
        room.currentRun = null;
        clearEnforcedSdkMode(room);
        broadcastRoom(room, { type: 'sdkBusy', busy: false });
        broadcastRoom(room, {
          type: 'sdkRunFinished',
          runId,
          status,
          lastErrorMessage: detail || '',
        }, { log: true });
        if (detail && status === 'error') {
          broadcastRoom(room, {
            type: 'sdkError',
            code: 'openrouter_error',
            message: detail,
          });
        }
      },
      isCancelled: () => room.cancelled,
    },
  });
  if (result.messages) room.conversationMessages = result.messages;
  flushPersistBuffer(room);
  // After the conversation is updated, so the next queued prompt sees this turn.
  drainOpenRouterQueue(room, chat);
}

/**
 * @param {import('ws').WebSocket} ws
 * @param {string} sessionKey
 * @param {{ workspaceDirForAgent: (p: string | null) => string, todoSyncDataDir?: string }} deps
 */
export async function handleOpenRouterAgentWebSocket(ws, sessionKey, deps) {
  if (!getEffectiveOpenRouterApiKey()) {
    if (ws.readyState === 1) {
      ws.send(JSON.stringify({
        type: 'sdkError',
        code: 'missing_api_key',
        message: 'Missing OpenRouter API key (OPENROUTER_API_KEY or Settings).',
      }));
    }
    ws.close();
    return;
  }
  const ensured = await ensureOpenRouterRoom(sessionKey, deps);
  if ('error' in ensured) {
    if (ensured.code === 'no_cwd') {
      if (ws.readyState === 1) {
        ws.send(JSON.stringify({
          type: 'sdkError',
          code: 'no_cwd',
          message: ensured.error,
        }));
      }
      ws.close();
      return;
    }
    sendSdkChatNotFoundAndClose(ws, ensured.error);
    return;
  }
  const { room, chat } = ensured;
  attachClient(room, ws);

  const hello = buildAgentHelloPayload({
    transport: 'openrouter',
    sessionKey,
    modelId: room.modelId,
    sdkMode: room.sdkMode,
    eventStreamId: room.eventStreamId,
    busy: !!room.busy,
    queuedPrompts: (/** @type {any} */ (room).pendingPrompts || []).map((item) => resolveQueuedPromptUiText(item)),
    heldPrompts: listHeldPromptTexts(room),
  });
  if (ws.readyState === 1) ws.send(JSON.stringify(hello));
  kernel.sendRoomState(room);
  scheduleEventLogReplay(room, ws);

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(Buffer.from(raw).toString('utf8'));
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'opencodePermissionReply') {
      handleHostedToolPermissionReply(/** @type {any} */ (room), msg);
      return;
    }
    if (msg.type === 'ping') {
      if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'pong' }));
      return;
    }
    if (msg.type === 'cancel') {
      room.cancelled = true;
      abortRoomController(room);
      return;
    }
    if (msg.type === 'setSdkMode') {
      applySdkModeIfChanged(room, msg.mode, { chatId: chat.id, updateChat: updateChatAsync });
      return;
    }
    if (handleQueueControlMessage(room, msg, { broadcast: broadcastRoom })) return;
    if (msg.type === 'send' && typeof msg.text === 'string') {
      void runOpenRouterPrompt(room, chat, msg.text, msg.mode, readClientDisplayText(msg), readClientSkillSelection(msg));
    }
  });

  ws.on('close', () => {
    detachClient(room, ws, sessionKey);
  });
}

/**
 * @param {{ chat: object, prompt: string, mode?: string, displayText?: string, selectedSkillIds?: string[], deps?: object }} input
 */
export async function startOpenRouterChatRun(input) {
  const sessionKey = String(input.chat?.cursorSessionId || '').trim();
  const ensured = await ensureOpenRouterRoom(sessionKey, input.deps || {});
  if ('error' in ensured) {
    const error = new Error(ensured.error);
    error.code = ensured.code;
    throw error;
  }
  const { room, chat } = ensured;
  if (room.busy) {
    const error = new Error('Recipient is busy');
    error.code = 'recipient_busy';
    throw error;
  }
  room.serverHold = true;
  void runOpenRouterPrompt(room, chat, input.prompt, input.mode, input.displayText || '', selectionFromSkillIds(input.selectedSkillIds));
  return { runId: String(room.currentRun?.id || ''), accepted: true };
}

/**
 * @param {{ chat: object, runId?: string }} input
 */
export async function cancelOpenRouterChatRun(input) {
  const sessionKey = String(input.chat?.cursorSessionId || '').trim();
  const room = openRouterRooms.get(sessionKey);
  if (!room) return;
  if (input.runId && room.currentRun?.id && room.currentRun.id !== input.runId) return;
  room.cancelled = true;
  abortRoomController(room);
}

registerChatRunAdapter({
  transport: 'openrouter',
  start: startOpenRouterChatRun,
  cancel: cancelOpenRouterChatRun,
  getState({ chat, runId }) {
    const room = openRouterRooms.get(String(chat?.cursorSessionId || ''));
    if (!room) return null;
    if (runId && room.currentRun?.id && room.currentRun.id !== runId) return null;
    return {
      runId: String(room.currentRun?.id || ''),
      busy: !!room.busy,
    };
  },
});

/**
 * @param {string} sessionKey
 * @returns {Record<string, unknown> | null}
 */
export function getOpenRouterRoomDiag(sessionKey) {
  const room = openRouterRooms.get(sessionKey);
  if (!room) return null;
  return {
    transport: 'openrouter',
    busy: !!room.busy,
    modelId: room.modelId,
    clients: room.clients.size,
    eventSeq: room.eventSeq,
    messageCount: Array.isArray(room.conversationMessages) ? room.conversationMessages.length : 0,
  };
}

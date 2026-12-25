import { syncHarnessRecovery } from '../harnessRecovery.js';
import { getSdkEventTerminalChunk } from '../../../lib/sdk-chat-format.js';
import { normalizeSdkMode, parseExplicitSdkMode } from '../../../../lib/sdk/sdk-mode.ts';
import { bufferSdkRoomEventDuringHydration, isSdkOpenTerminalHydrating, isServerAuthoredHistoryMeta, noteRenderedSdkRoomEvent, rememberUnrenderedSdkRoomEvent, shouldApplySdkRoomEvent, syncSdkEventStream } from '../sdkEventReplayGuard.js';
import { bufferLiveEventDuringHistoryReplay } from '../chatHistoryHydrationLive.js';
import { isUiFreezeTraceActive, traceUiFreeze, traceUiFreezeWs } from '../../../lib/uiFreezeTrace.js';
import { measureSpan } from '../../../lib/chatPerfBudget.js';
import { getUiFreezeMetrics, presenceFrameReason } from '../../sidebar/sidebarRenderMetrics.js';
import { resolveAgentStateFromMessage } from '../sdkStateResolver.js';
import { isSdkChatGoneErrorCode } from '../../../../lib/sdk/sdk-ws-chat-gone.ts';
import { resolveAgentStateFromRoomState, shouldSyncHistoryFromRoomState } from '../../../../lib/sdk/sdk-room-state.ts';
import { dispatchAppsChangedEvent, dispatchBrowserConsentEvent, dispatchPortExposeConsentEvent,
  dispatchDeviceRunConsentEvent, dispatchTodoChangedEvent, dispatchMessageBookmarksChangedEvent, dispatchInitiativeChangedEvent, dispatchWorkspacesChangedEvent } from './events.js';
import { t } from '../../../i18n/index.js';
import { handleChatWidgetFrame } from '../widgets/widgetSocket.js';
import { applyClaudeMeasuredContextUsage, applyClaudeContextBreakdown, applyCodexMeasuredContextUsage, applyServerContextOccupancy, isClaudeContextMeterChat, isMeasuredContextTransportChat, resetChatContextMeterState } from '../chatContextMeter.js';
import { ROOM_STATE_GAP_SYNC_COOLDOWN_MS, ROOM_STATE_MISSING_INTERACTIVE_SYNC_COOLDOWN_MS, shouldHttpCatchUpAfterWsReplay } from '../chatResumePolicy.js';
import { recordPongReceived, shouldMarkResumeSocketHealthy } from '../chatPingPolicy.js';
import { markPageResumeStage, notePageResumeFirstMessage } from '../pageResumeTrace.js';
import { isSdkSetupErrorCode } from '../chatWsReconnectPolicy.js';
import { applyLiveServerHistoryCards } from '../chatHistoryViewApply.js';
import { getChatSpeaker } from '../../voice/chatSpeaker.js';
import { parseVoiceReplyPayload } from '../../voice/voiceReplyMarker.js';
import { chatRuntime } from '../state/chatRuntimeState.js';
import { noteServerHistoryIdentity } from '../../../lib/sdk-chat-history-store.js';
import { clearHistorySyncInFlightAfterWsReplay } from '../chatHistoryConvergence.js';
import { handleSdkPromptLifecycleMessage } from './sdkPromptLifecycle.js';
import { appendSdkErrorOnce } from '../sdkErrorPresentation.js';
import { consumePendingSdkSteer, settleDeliveredSdkSteer, settleRefusedSdkSteer, settleRemoteDeliveredSdkSteer } from '../services/sdkPendingSteer.js';
import { buildHarnessLaunchLabel, isHarnessHelloTransport, resolveHarnessDisplayLabel, resolveHarnessModeLabel } from '../sdk-transport-labels.js';
import {
  noteInAppSignalIfLive,
  resolveSdkRunFailureNotice,
  sdkStreamReset,
} from './frameHelpers.js';

/**
 * Build the `socket.onmessage` handler for one chat socket. The handler is the
 * frame dispatcher: it routes every server frame to the chat state, the
 * history replay guards and the host callbacks. `ctx` carries the
 * transport-scoped helpers that live in the `createChatTransport` closure.
 *
 * @param {any} chat
 * @param {WebSocket} socket
 * @param {Record<string, any>} ctx
 * @returns {(ev: { data: string, parsed?: Record<string, unknown> }) => void}
 */
export function createSocketMessageHandler(chat, socket, ctx) {
  const {
    appendSdkQueuedPromptLine,
    appendSdkTermChunk,
    appendTransportNotice,
    appLogger,
    applyPongState,
    applySdkModeFromServer,
    applySdkRoomCapabilityFields,
    clearSdkWsReplayWaitState,
    completeSdkHistoryHydration,
    confirmPendingModelChange,
    extractModelIdFromLaunchCommandLine,
    finalizePageResumeTrace,
    flushSdkStructuredHistoryNow,
    formatDurationSeconds,
    handleBackgroundAgentWsOutput,
    handleRemoteChatGone,
    lastRoomStateGapSyncAt,
    logSdkVerbose,
    markChatConnectionHealthy,
    onAgentPresence,
    onChatsChanged,
    onNotificationsChanged,
    onSdkInvalidSession,
    onSdkModeChange,
    onSdkResume,
    onSdkRunFinished,
    onSidebarLayout,
    readSdkViewOrderMeta,
    recoverMissedSdkRunOutcomeFromMessage,
    renderChatTerminalState,
    requestActiveSdkWarmup,
    requestHttpCatchUpAfterReplay,
    scheduleSdkWsReplayFallback,
    setAgentState,
    setLaunchCommand,
    shouldHandleSdkRunFinished,
    shouldIgnoreStaleServerSdkMode,
    stopChatReconnect,
    syncSdkModeToServer,
  } = ctx;
  return (ev) => {
    let messageType = 'unknown';
    /** @type {Record<string, unknown> | undefined} */
    let msg;
    try {
      // `parsed` is the in-process re-entry path (replay / hydration flush): the
      // frame is already an object, so the stringify + parse round trip is skipped.
      msg = ev.parsed !== undefined ? ev.parsed : (ev.data !== undefined ? JSON.parse(ev.data) : ev);
      if (typeof msg?.type === 'string' && msg.type.trim()) {
        messageType = msg.type;
      }
      if (isUiFreezeTraceActive()) {
        const wsExtra = {};
        if (msg.type === 'replayBatch' && Array.isArray(msg.events)) {
          wsExtra.eventCount = msg.events.length;
        }
        if (msg.replay === true) wsExtra.replay = true;
        traceUiFreezeWs('in', chat.id, msg.type || 'unknown', wsExtra);
        // Presence-frame baseline (requirement 4a/4c). Guarded here at the callsite.
        // chat.id is the socket discriminator: each chat's agent socket re-delivers
        // the same shared bus seq, so a repeat of one seq across chat ids is a dup.
        if (msg.type === 'agentPresence') {
          getUiFreezeMetrics()?.recordPresenceFrame({
            reason: presenceFrameReason(msg),
            seq: msg.seq,
            socketId: chat.id,
          });
        }
      }
      notePageResumeFirstMessage(chat._pageResumeTrace, messageType);
      if (msg.type === 'sdkTtft' && !Number.isFinite(msg.clientReceivedAt)) {
        msg.clientReceivedAt = Date.now();
      }
      if (msg.type === 'pong') {
        applyPongState(chat, recordPongReceived(Date.now()));
        if (shouldMarkResumeSocketHealthy({
          awaitingResumeProbePong: chat._awaitingResumeProbePong === true,
        })) {
          markChatConnectionHealthy(chat);
        }
        if (chat._pageResumeTrace && chat._pageResumeTrace.expectsCatchUp !== true) {
          markPageResumeStage(chat._pageResumeTrace, 'uiReady');
          finalizePageResumeTrace(chat, 'probe_pong');
        }
        return;
      }
      if (msg.type === 'chatsChanged') {
        if (typeof onChatsChanged === 'function') onChatsChanged(msg);
        return;
      }
      if (msg.type === 'chatHistoryRevisions') {
        // History heads of background chats from the list channel: replaces the
        // periodic history-revisions poll while a socket is open.
        window.dispatchEvent(new CustomEvent('cretli:chat-history-revisions', { detail: msg }));
        return;
      }
      if (msg.type === 'todosChanged') {
        // Server-owned `todo.review` snapshot changed: hand the Todo panel a
        // DOM event on the existing socket, no new channel.
        dispatchTodoChangedEvent(msg);
        return;
      }
      if (handleChatWidgetFrame(msg, chat)) return;
      if (msg.type === 'browserConsentChanged') {
        dispatchBrowserConsentEvent(msg);
        return;
      }
      if (msg.type === 'serverLifecycle') {
        // The server is stopping: the restart coordinator shows the status and waits for the next instance.
        window.dispatchEvent(new CustomEvent('cretli-server-lifecycle', { detail: msg }));
        return;
      }
      if (msg.type === 'appsChanged' || msg.type === 'portExposuresChanged') {
        dispatchAppsChangedEvent();
        return;
      }
      if (msg.type === 'deviceRunConsentChanged' || msg.type === 'portExposeConsentChanged') {
        (msg.type === 'deviceRunConsentChanged' ? dispatchDeviceRunConsentEvent : dispatchPortExposeConsentEvent)(msg);
        return;
      }
      if (dispatchMessageBookmarksChangedEvent(msg) || dispatchWorkspacesChangedEvent(msg)) return;
      if (msg.type === 'sidebarLayout') {
        if (typeof onSidebarLayout === 'function') onSidebarLayout(msg);
        return;
      }
      if (msg.type === 'agentPresence') {
        if (typeof onAgentPresence === 'function') onAgentPresence(msg);
        return;
      }
      if (msg.type === 'notificationsChanged') {
        window.dispatchEvent(new CustomEvent('cretli-notifications-changed', { detail: msg }));
        // The frame carries only { revision, reason }: the notification store
        // ignores a stale revision and otherwise does a full GET.
        if (typeof onNotificationsChanged === 'function') onNotificationsChanged(msg);
        return;
      }
      if (msg.type === 'decisionsChanged') {
        window.dispatchEvent(new CustomEvent('cr-decisions-changed', { detail: msg }));
        return;
      }
      if (dispatchInitiativeChangedEvent(msg)) return;
      if (msg.type === 'harness-update-job') {
        window.dispatchEvent(new CustomEvent('cretli-harness-update-job', { detail: msg.job || null }));
        return;
      }
      if (msg.type === 'sdkHistoryChanged') {
        // The history identity the write carried: a changed chat epoch invalidates the local delta cursor.
        if (msg.identity && chat?.id) noteServerHistoryIdentity(chat.id, msg.identity);
        // Keep metadata through initial history hydration, even when live
        // model frames are allowed through. The view may still be replaced.
        if (chat._sdkHistoryHydrating === true) {
          if (!Array.isArray(chat._sdkPendingRoomEvents)) chat._sdkPendingRoomEvents = [];
          chat._sdkPendingRoomEvents.push(msg);
          return;
        }
        const liveRecords = Array.isArray(msg.records) ? msg.records : [];
        // The spoken summary goes to the speaker only; it never becomes a card.
        if (chat?.id && chat.id === chatRuntime.activeChatId) {
          for (const record of liveRecords) {
            if (record?.kind !== 'meta' || record.variant !== 'voiceReply') continue;
            const reply = parseVoiceReplyPayload(record.payload);
            if (reply) getChatSpeaker().handleVoiceReply(chat.id, reply);
          }
        }
        const records = liveRecords
          .filter((record) => isServerAuthoredHistoryMeta(record) && record.variant !== 'voiceReply');
        if (records.length > 0 && chat._sdkRichView) {
          // These rows are already persisted. Do not advance the store ACK:
          // there may be intervening model events still to pull.
          void applyLiveServerHistoryCards(chat, records).catch((error) => {
            appLogger.log('history', 'live card failed', { error: String(error) });
          });
        }
        return;
      }
      if (msg.type === 'replayBatchStart') {
        chat._sdkReplayBatchActive = true;
        chat._sdkReplayBatchExpected = Number(msg.totalEvents) || 0;
        scheduleSdkWsReplayFallback(chat);
        traceUiFreeze('sdk-replay', 'batch-start', {
          chatId: chat.id,
          totalEvents: chat._sdkReplayBatchExpected,
          hydrating: chat._sdkHistoryHydrating === true,
        });
        return;
      }
      if (msg.type === 'replayBatch' && Array.isArray(msg.events)) {
        // Re-enter the socket handler so hydration can buffer, and so room
        // watermarks move only on the same path that actually renders.
        const events = msg.events;
        const deliver = () => {
          for (const event of events) {
            if (!event || typeof event !== 'object') continue;
            // These events were allocated by parsing this socket frame, so they
            // are owned by this handler and safe to tag for replay delivery.
            event.replay = true;
            chat._processSdkSocketMessage?.(event);
          }
        };
        if (!isUiFreezeTraceActive()) {
          deliver();
          return;
        }
        measureSpan('ws.replayBatch', { events: events.length }, deliver);
        return;
      }
      if (msg.type === 'replayBatchEnd') {
        traceUiFreeze('sdk-replay', 'batch-end', {
          chatId: chat.id,
          expected: chat._sdkReplayBatchExpected || 0,
          hydrating: chat._sdkHistoryHydrating === true,
        });
        markPageResumeStage(chat._pageResumeTrace, 'replayEnd');
        delete chat._sdkReplayBatchActive;
        delete chat._sdkReplayBatchExpected;
        clearSdkWsReplayWaitState(chat);
        if (shouldHttpCatchUpAfterWsReplay()) {
          requestHttpCatchUpAfterReplay(chat, 'replay_complete');
          return;
        }
        clearHistorySyncInFlightAfterWsReplay(chat, false, renderChatTerminalState);
        if (chat._sdkHistoryHydrating === true && !isSdkOpenTerminalHydrating(chat)) {
          completeSdkHistoryHydration(chat, []);
        }
        return;
      }
      if (msg.type === 'sdkRoomState') {
        chat._sdkRichView?.syncRetry?.(msg.retry);
        handleSdkPromptLifecycleMessage(chat, msg, ctx);
        if (typeof msg.eventStreamId === 'string') {
          syncSdkEventStream(chat, msg.eventStreamId);
        }
        chat._sdkServerBusy = msg.busy === true;
        chat._sdkServerQueuedCount = Math.max(0, Number(msg.queuedCount) || 0);
        if (Object.prototype.hasOwnProperty.call(msg, 'lastRunStatus')) {
          chat._sdkLastRunStatus = typeof msg.lastRunStatus === 'string' ? msg.lastRunStatus : '';
        }
        applySdkRoomCapabilityFields(chat, msg);
        if (chat._sdkServerBusy) chat._sdkRichView?.onHarnessBusy?.();
        else chat._sdkRichView?.onHarnessIdle?.();
        const pendingQuestionCount = Math.max(0, Number(msg.pendingQuestionCount) || 0);
        const pendingPermissionCount = Math.max(0, Number(msg.pendingPermissionCount) || 0);
        chat._sdkServerPendingQuestionCount = pendingQuestionCount;
        chat._sdkServerPendingPermissionCount = pendingPermissionCount;
        if (Array.isArray(msg.pendingQuestions)) {
          const questions = msg.pendingQuestions.filter((event) => (
            event?.type === 'opencode_question' && typeof event.requestId === 'string'
            && Array.isArray(event.questions) && event.questions.length > 0
          ));
          chat._opencodePendingQuestion = questions.at(-1) || null;
          chat._sdkRichView?.syncPendingQuestions?.(questions);
        } else if (pendingQuestionCount === 0) {
          delete chat._opencodePendingQuestion;
        }
        if (pendingPermissionCount === 0) delete chat._opencodePendingPermission;
        const isAwaitingInteractiveInput = pendingQuestionCount > 0 || pendingPermissionCount > 0;
        if (isAwaitingInteractiveInput) {
          chat._awaitingInput = true;
          chat._terminalInteraction = {
            ...(chat._terminalInteraction || {}),
            question: true,
            awaiting: true,
          };
        } else if (!chat._opencodePendingQuestion && !chat._opencodePendingPermission) {
          chat._awaitingInput = false;
          chat._terminalInteraction = {
            ...(chat._terminalInteraction || {}),
            question: false,
            awaiting: false,
          };
        }
        const roomState = resolveAgentStateFromRoomState(chat._agentState || 'idle', msg);
        if (roomState) setAgentState(chat, roomState);
        renderChatTerminalState(chat);
        markChatConnectionHealthy(chat);
        const visiblePending = chat._sdkRichView?.getPendingInteractiveCounts?.();
        const missingInteractive = !!chat._sdkRichView && (
          pendingQuestionCount > (visiblePending?.questions || 0)
          || pendingPermissionCount > (visiblePending?.permissions || 0)
        );
        if ((missingInteractive || shouldSyncHistoryFromRoomState(chat, msg)) && typeof onSdkResume === 'function') {
          // A pending question/permission the view does not show blocks the agent, so it gets
          // its own short cooldown instead of waiting behind an unrelated gap sync.
          const cooldownKey = missingInteractive ? `${chat.id}:interactive` : chat.id;
          const cooldownMs = missingInteractive
            ? ROOM_STATE_MISSING_INTERACTIVE_SYNC_COOLDOWN_MS
            : ROOM_STATE_GAP_SYNC_COOLDOWN_MS;
          const now = Date.now();
          const lastSyncAt = lastRoomStateGapSyncAt.get(cooldownKey) || 0;
          if (now - lastSyncAt >= cooldownMs) {
            lastRoomStateGapSyncAt.set(cooldownKey, now);
            Promise.resolve(onSdkResume(chat, { reason: missingInteractive ? 'room_state_missing_interactive' : 'room_state_gap' }))
              .then((result) => {
                // A deferred run (view replaced while opening the chat, hidden tab) synced
                // nothing: release the slot so the next room heartbeat retries.
                if (result?.status === 'deferred' && lastRoomStateGapSyncAt.get(cooldownKey) === now) {
                  lastRoomStateGapSyncAt.delete(cooldownKey);
                }
              })
              .catch(() => {});
          }
        }
        syncHarnessRecovery(chat, msg);
        recoverMissedSdkRunOutcomeFromMessage(chat, msg);
        return;
      }
      if (msg.type === 'hello' && isHarnessHelloTransport(msg.transport)) {
        chat._sdkRichView?.syncRetry?.(msg.retry);
        // A hello means the server accepted the handshake: the setup error is fixed.
        delete chat._sdkSetupErrorAt;
        delete chat._sdkSetupErrorCode;
        delete chat._sdkSetupErrorCount;
        chat.agentTransport = msg.transport === 'cursor-sdk' ? 'sdk' : String(msg.transport);
        syncSdkEventStream(chat, msg.eventStreamId);
        chat._sdkReplayTagged = msg.replayTagged === true;
        chat._sdkServerBusy = msg.busy === true;
        chat._sdkServerQueuedCount = Array.isArray(msg.queuedPrompts) ? msg.queuedPrompts.length : 0;
        applySdkRoomCapabilityFields(chat, msg);
        chat._sdkOptimisticSentNow = [];
        chat._sdkOptimisticSentQueued = [];
        chat._sdkPendingSteers = [];
        sdkStreamReset(chat);
        if (chat._sdkServerBusy) chat._sdkRichView?.onHarnessBusy?.();
        else chat._sdkRichView?.onHarnessIdle?.();
        const helloState = resolveAgentStateFromMessage(chat._agentState || 'idle', msg);
        if (helloState) setAgentState(chat, helloState);
        const helloModel = typeof msg.modelId === 'string' ? msg.modelId.trim() : '';
        if (helloModel) confirmPendingModelChange(chat, helloModel, 'hello');
        const helloMode = parseExplicitSdkMode(msg.sdkMode) || null;
        // The server persists the mode (PATCH on every change), so on connect it is authoritative.
        // Only a mode the user set moments ago may outrank it; the pane's default 'agent' must not
        // overwrite a stored 'ask'/'plan' after a reload.
        const modeUserSetAt = Number(chat._sdkModeUserSetAt);
        const modeSetRecently = Number.isFinite(modeUserSetAt) && Date.now() - modeUserSetAt < 15000;
        const localMode = normalizeSdkMode(modeSetRecently ? chat.sdkMode : (helloMode || chat.sdkMode || 'agent'));
        chat.sdkMode = localMode;
        if (typeof onSdkModeChange === 'function') onSdkModeChange(chat, localMode);
        if (helloMode && helloMode !== localMode) {
          syncSdkModeToServer(chat);
        }
        requestActiveSdkWarmup(chat);
        markChatConnectionHealthy(chat);
        const hasQueuedPrompts = Array.isArray(msg.queuedPrompts) && msg.queuedPrompts.length > 0;
        if (hasQueuedPrompts) {
          if (chat._sdkHistoryHydrating === true) {
            chat._sdkHelloQueuedPrompts = msg.queuedPrompts.slice();
            chat._sdkHelloHeldPrompts = Array.isArray(msg.heldPrompts) ? msg.heldPrompts.slice() : [];
          } else {
            msg.queuedPrompts.forEach((queuedText, index) => {
              if (chat._sdkRichView?.hasQueuedOrSentUserText?.(queuedText)) return;
              appendSdkQueuedPromptLine(chat, queuedText, index + 1);
            });
            (Array.isArray(msg.heldPrompts) ? msg.heldPrompts : []).forEach((heldText) => {
              chat._sdkRichView?.setQueuedPromptHeld?.(heldText, true);
            });
          }
        }
        setLaunchCommand(
          chat,
          buildHarnessLaunchLabel({
            transport: chat?.agentTransport,
            mode: localMode,
            sessionRef: (msg.sessionKey && String(msg.sessionKey).slice(0, 8)) || '?',
          }),
          ''
        );
        syncHarnessRecovery(chat, msg);
        recoverMissedSdkRunOutcomeFromMessage(chat, msg);
        if (chat._sdkAwaitingWsReplay === true) {
          scheduleSdkWsReplayFallback(chat);
        }
        return;
      }
      if (bufferLiveEventDuringHistoryReplay(chat, msg)) return;
      if (bufferSdkRoomEventDuringHydration(chat, msg)) return;
      if (!shouldApplySdkRoomEvent(chat, msg)) return;
      if (msg.type === 'sdkSteerAck') {
        const outcome = typeof msg.outcome === 'string' ? msg.outcome : '';
        const steerText = typeof msg.text === 'string' ? msg.text : '';
        if (outcome === 'complete_delivered') {
          // Harnesses without a user event for the steer (Cursor SDK) settle the queued echo here.
          // Steered from another device: no local pending entry, but the queued block is still shown.
          if (!settleDeliveredSdkSteer(chat, steerText)) settleRemoteDeliveredSdkSteer(chat, steerText);
          chat._sdkRichView?.appendMetaNotice?.(t('chat.sdkSteerDelivered'));
        } else {
          // Reverted: the follow-up `sdkQueued` keeps the queued echo.
          consumePendingSdkSteer(chat, steerText);
          chat._sdkRichView?.appendMetaNotice?.(t('chat.sdkSteerReverted'));
        }
        return;
      }
      if (msg.type === 'sdkSteerError') {
        const restored = settleRefusedSdkSteer(chat, typeof msg.text === 'string' ? msg.text : '');
        const steerMessage = typeof msg.message === 'string' ? msg.message.trim() : '';
        chat._sdkRichView?.appendMetaNotice?.(
          t('chat.sdkSteerFailed', { message: steerMessage || String(msg.code || '') })
        );
        if (restored) {
          // A refused direct steer is not queued on the server: give the text back.
          const input = chat.pane?._sendBar?.input;
          if (input && !String(input.value || '').trim()) {
            input.value = restored;
            input.dispatchEvent(new Event('input', { bubbles: true }));
          }
          chat._sdkRichView?.appendMetaNotice?.(t('chat.sdkSteerRestored'));
        }
        return;
      }
      if (msg.type === 'sdkBackgroundWork') {
        const outstanding = Math.max(0, Number(msg.outstanding) || 0);
        chat._sdkBackgroundOutstanding = outstanding;
        chat._sdkRichView?.setBackgroundWorkOutstanding?.(outstanding);
        const phase = typeof msg.phase === 'string' ? msg.phase : '';
        if (phase === 'budget_exceeded') {
          chat._sdkRichView?.appendMetaNotice?.(t('chat.sdkBackgroundWorkBudget'));
        } else if (outstanding > 0) {
          chat._sdkRichView?.appendMetaNotice?.(
            t('chat.sdkBackgroundWorkRunning', { count: outstanding })
          );
        }
        return;
      }
      if (msg.type === 'sdkTtft') {
        const clientSentAt = Number(msg.clientSentAt);
        const clientReceivedAt = Number(msg.clientReceivedAt);
        const clientTtftMs =
          Number.isFinite(clientSentAt) && Number.isFinite(clientReceivedAt)
            ? clientReceivedAt - clientSentAt
            : null;
        chat._sdkLastTtft = {
          ...msg,
          clientTtftMs,
        };
        appLogger.log('sdk-ttft', 'first assistant delta received', {
          chatId: chat.id,
          socketToServerMs: Number.isFinite(msg.socketToServerMs) ? msg.socketToServerMs : null,
          agentSetupMs: Number.isFinite(msg.agentSetupMs) ? msg.agentSetupMs : null,
          sendCallMs: Number.isFinite(msg.sendCallMs) ? msg.sendCallMs : null,
          sendToFirstEventMs: Number.isFinite(msg.sendToFirstEventMs)
            ? msg.sendToFirstEventMs
            : null,
          serverTtftMs: Number.isFinite(msg.serverTtftMs) ? msg.serverTtftMs : null,
          clientTtftMs,
        });
        return;
      }
      if (msg.type === 'sdkAgent') {
        const confirmedModel = typeof msg.modelId === 'string' ? msg.modelId.trim() : '';
        if (confirmedModel) confirmPendingModelChange(chat, confirmedModel, 'sdkAgent');
        const runMode = parseExplicitSdkMode(msg.sdkMode) || null;
        if (runMode && !shouldIgnoreStaleServerSdkMode(chat, runMode)) {
          chat.sdkMode = runMode;
          if (typeof onSdkModeChange === 'function') onSdkModeChange(chat, runMode);
        }
        const transportLabel = resolveHarnessDisplayLabel(chat?.agentTransport);
        const modeLabel = resolveHarnessModeLabel(chat?.agentTransport, chat.sdkMode);
        setLaunchCommand(chat, `${transportLabel} · ${modeLabel} · ${msg.agentId || ''}`, '');
        return;
      }
      if (msg.type === 'sdkModelFallback') {
        const fallbackModel = typeof msg.modelId === 'string' ? msg.modelId.trim() : '';
        const previousModel = typeof msg.previousModelId === 'string' ? msg.previousModelId.trim() : '';
        // A refusal switch is explained by its own notice, saved in the chat history.
        if (fallbackModel && msg.reason === 'refusal') {
          confirmPendingModelChange(chat, fallbackModel, 'sdkModelFallback');
        } else if (fallbackModel) {
          appendTransportNotice(
            chat,
            previousModel
              ? t('chatUi.modelUnavailableSwitched', {
                previous: previousModel,
                model: fallbackModel,
              })
              : t('chatUi.modelSwitched', { model: fallbackModel }),
            'warn'
          );
          confirmPendingModelChange(chat, fallbackModel, 'sdkModelFallback');
        }
        return;
      }
      if (msg.type === 'sdkMode' && (msg.mode === 'plan' || msg.mode === 'agent' || msg.mode === 'ask')) {
        applySdkModeFromServer(chat, msg.mode, 'sdkMode', {
          force: msg.reason === 'plan_question_approved',
        });
        const sessionRef =
          (chat.cursorSessionId && String(chat.cursorSessionId).slice(0, 8)) || '?';
        setLaunchCommand(
          chat,
          buildHarnessLaunchLabel({
            transport: chat?.agentTransport,
            mode: msg.mode,
            sessionRef,
          }),
          ''
        );
        return;
      }
      if (msg.type === 'questionReplyRejected') {
        const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
        if (requestId) {
          chat._sdkRichView?.resolveOpenCodeQuestion?.(requestId, {
            status: msg.reason === 'expired' ? 'expired' : 'cancelled',
          });
          if (chat._opencodePendingQuestion?.requestId === requestId) {
            delete chat._opencodePendingQuestion;
          }
          if (!chat._opencodePendingQuestion && !chat._opencodePendingPermission) {
            chat._awaitingInput = false;
            if (chat._terminalInteraction) {
              chat._terminalInteraction = {
                ...chat._terminalInteraction,
                question: false,
                awaiting: false,
              };
            }
            renderChatTerminalState(chat);
          }
        }
        appendTransportNotice(chat, t('sdkView.questionExpired'), 'warn');
        return;
      }
      if (msg.type === 'opencodeQuestionResolved' || msg.type === 'questionResolved') {
        const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
        const status = typeof msg.status === 'string' ? msg.status : 'answered';
        chat._sdkRichView?.resolveOpenCodeQuestion?.(requestId, { status, answers: msg.answers });
        if (chat._opencodePendingQuestion?.requestId === requestId) {
          delete chat._opencodePendingQuestion;
        }
        if (!chat._opencodePendingQuestion && !chat._opencodePendingPermission) {
          chat._awaitingInput = false;
          if (chat._terminalInteraction) {
            chat._terminalInteraction = {
              ...chat._terminalInteraction,
              question: false,
              awaiting: false,
            };
          }
          renderChatTerminalState(chat);
        }
        return;
      }
      if (msg.type === 'opencodePermissionDecision') {
        const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
        chat._sdkRichView?.showOpenCodePermissionDecision?.(requestId, msg);
        return;
      }
      if (msg.type === 'opencodePermissionAdvisorPick') {
        const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
        const reply = typeof msg.reply === 'string' ? msg.reply : 'once';
        const applyAfterMs = Number(msg.applyAfterMs);
        const advisorDecision = typeof msg.advisorDecision === 'string' ? msg.advisorDecision : '';
        chat._sdkRichView?.showOpenCodePermissionAdvisorPick?.(requestId, reply, applyAfterMs, {
          advisorDecision,
        });
        return;
      }
      if (msg.type === 'opencodePermissionAdvisorStatus') {
        const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
        const status = typeof msg.status === 'string' ? msg.status : '';
        const advisorDecision = typeof msg.advisorDecision === 'string' ? msg.advisorDecision : '';
        const reason = typeof msg.reason === 'string' ? msg.reason : '';
        const localCategories = Array.isArray(msg.localCategories)
          ? msg.localCategories.filter((entry) => typeof entry === 'string')
          : [];
        chat._sdkRichView?.showOpenCodePermissionAdvisorStatus?.(requestId, {
          status,
          advisorDecision,
          finalDecision: typeof msg.finalDecision === 'string' ? msg.finalDecision : '',
          reason,
          advisorName: typeof msg.advisorName === 'string' ? msg.advisorName : '',
          advisorProtocol: typeof msg.advisorProtocol === 'string' ? msg.advisorProtocol : '',
          localRisk: typeof msg.localRisk === 'string' ? msg.localRisk : '',
          localCategories,
          alwaysAvailable: msg.alwaysAvailable === true,
          advisoryAssessment: msg.advisoryAssessment && typeof msg.advisoryAssessment === 'object'
            ? msg.advisoryAssessment
            : null,
        });
        return;
      }
      if (msg.type === 'opencodePermissionResolved') {
        const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
        chat._sdkRichView?.resolveOpenCodePermission?.(requestId);
        if (chat._opencodePendingPermission?.requestId === requestId) {
          delete chat._opencodePendingPermission;
        }
        if (!chat._opencodePendingQuestion && !chat._opencodePendingPermission) {
          chat._awaitingInput = false;
          if (chat._terminalInteraction) {
            chat._terminalInteraction = {
              ...chat._terminalInteraction,
              question: false,
              awaiting: false,
            };
          }
          renderChatTerminalState(chat);
        }
        return;
      }
      if (msg.type === 'sdkContextUsage') {
        const measured = applyClaudeMeasuredContextUsage(chat, msg.usage, msg.model, msg.contextWindowTokens);
        const withBreakdown = applyClaudeContextBreakdown(chat, msg.breakdown);
        if (measured || withBreakdown) renderChatTerminalState(chat);
        return;
      }
      if (msg.type === 'sdkEvent' && msg.event) {
        chat._sdkLastLiveEventAt = Date.now();
        if (msg.event && typeof msg.event === 'object' && msg.event.type === 'opencode_question') {
          chat._opencodePendingQuestion = msg.event;
          chat._awaitingInput = true;
          chat._terminalInteraction = {
            ...(chat._terminalInteraction || {}),
            question: true,
            awaiting: true,
          };
          renderChatTerminalState(chat);
          noteInAppSignalIfLive(msg, 'question', msg.event.requestId, chat);
        }
        if (msg.event && typeof msg.event === 'object' && msg.event.type === 'opencode_permission') {
          chat._opencodePendingPermission = msg.event;
          chat._awaitingInput = true;
          chat._terminalInteraction = {
            ...(chat._terminalInteraction || {}),
            question: true,
            awaiting: true,
          };
          renderChatTerminalState(chat);
          noteInAppSignalIfLive(msg, 'permission', msg.event.requestId, chat);
        }
        if (msg.event.type === 'context_usage' && isMeasuredContextTransportChat(chat)) {
          if (applyCodexMeasuredContextUsage(chat, msg.event)) renderChatTerminalState(chat);
          noteRenderedSdkRoomEvent(chat, msg);
          return;
        }
        if (msg.event.type === 'context_usage' && !isClaudeContextMeterChat(chat)) {
          if (applyServerContextOccupancy(chat, msg.event)) renderChatTerminalState(chat);
          noteRenderedSdkRoomEvent(chat, msg);
          return;
        }
        if (msg.event && typeof msg.event === 'object' && msg.event.type === 'usage') {
          const measured = isMeasuredContextTransportChat(chat);
          // Claude run usage is not current context occupancy (sdk-limits-context-contract §6).
          if (isClaudeContextMeterChat(chat)) {
            applyClaudeMeasuredContextUsage(
              chat,
              msg.event.lastCallUsage,
              msg.event.lastCallModel,
              msg.event.lastCallContextWindowTokens,
            );
          } else if (!measured) {
            // Billing totals are not occupancy: only the server-stamped
            // snapshot (usageMeta) feeds the meter for these harnesses.
            applyServerContextOccupancy(chat, msg.event);
          }
          if (!measured) delete chat._sdkContextFreshSession;
          renderChatTerminalState(chat);
        }
        setAgentState(chat, 'active');
        delete chat._sdkLastRunStatus;
        if (chat._sdkRichView) {
          chat._sdkRichView.applyEvent(msg.event, readSdkViewOrderMeta(msg));
          noteRenderedSdkRoomEvent(chat, msg);
          return;
        }
        const chunk = getSdkEventTerminalChunk(chat, msg.event);
        if (!chunk) return;
        appendSdkTermChunk(chat, chunk);
        noteRenderedSdkRoomEvent(chat, msg);
        return;
      }
      if (msg.type === 'sdkRunFinished') {
        if (!shouldHandleSdkRunFinished(chat, msg)) {
          const replayState = resolveAgentStateFromMessage(chat._agentState || 'active', msg);
          const hasVisibleQueue = (chat._sdkRichView?.queuedCount || 0) > 0;
          if (replayState) setAgentState(chat, hasVisibleQueue ? 'active' : replayState);
          return;
        }
        chat._sdkLastLiveEventAt = Date.now();
        chat._sdkLastRunStatus = typeof msg.status === 'string' ? msg.status : '';
        const remaining = Math.max(
          0,
          Number(msg.remaining) || 0,
          chat._sdkRichView?.queuedCount || 0
        );
        chat._sdkServerBusy = remaining > 0;
        chat._sdkServerQueuedCount = remaining;
        syncHarnessRecovery(chat, msg);
        chat._sdkOptimisticSentNow = [];
        sdkStreamReset(chat);
        const runStatus = typeof msg.status === 'string' ? msg.status : '';
        const failureDetail = resolveSdkRunFailureNotice(msg);
        appLogger.log('sdk-run', 'run finished', {
          chatId: chat.id,
          runId: typeof msg.runId === 'string' ? msg.runId : null,
          status: runStatus || null,
          hasFailureDetail: !!failureDetail,
        });
        noteInAppSignalIfLive(msg, 'finished', msg.runId, chat);
        if (chat._sdkRichView) {
          chat._sdkRichView.appendRunFinished(runStatus, {
            ...readSdkViewOrderMeta(msg),
            lastErrorCode: typeof msg.lastErrorCode === 'string' ? msg.lastErrorCode.trim() : '',
          });
          chat._sdkRichView.clearRetry?.();
          if (msg.lastErrorCode === 'cursor_rate_limit') {
            appendSdkErrorOnce(chat, msg.lastErrorMessage || msg.result, msg.lastErrorCode);
          } else if (failureDetail) {
            if (runStatus === 'cancelled') chat._sdkRichView.appendMetaNotice(failureDetail);
            else appendSdkErrorOnce(chat, failureDetail, msg.lastErrorCode);
          }
        } else {
          appendSdkTermChunk(chat, `\r\n\x1b[32m[run finished: ${runStatus}]\x1b[0m\r\n`);
          if (failureDetail) {
            appendSdkTermChunk(chat, `\r\n\x1b[33m[SDK] ${failureDetail}\x1b[0m\r\n`);
          }
        }
        flushSdkStructuredHistoryNow(chat);
        const nextState = resolveAgentStateFromMessage(chat._agentState || 'active', msg);
        setAgentState(chat, nextState || (remaining > 0 ? 'active' : 'idle'));
        if (typeof onSdkRunFinished === 'function') {
          try {
            onSdkRunFinished(chat, msg);
          } catch (err) {
            appLogger.log('chat-ws', 'onSdkRunFinished handler failed', {
              chatId: chat.id,
              error: String(err?.message || err),
            });
          }
        }
        return;
      }
      if (msg.type === 'sdkBusy') {
        chat._sdkLastLiveEventAt = Date.now();
        chat._sdkServerBusy = msg.busy === true;
        if (msg.busy === true) {
          delete chat._sdkLastRunStatus;
          syncHarnessRecovery(chat, msg);
        }
        const busyState = resolveAgentStateFromMessage(chat._agentState || 'idle', msg);
        if (busyState) setAgentState(chat, busyState);
        if (msg.busy === false) {
          chat._sdkRichView?.clearRetry?.();
          chat._sdkRichView?.onHarnessIdle?.();
          renderChatTerminalState(chat);
          return;
        }
        chat._sdkRichView?.onHarnessBusy?.();
        const busyMessage = typeof msg.message === 'string' ? msg.message.trim() : '';
        // Claude and Codex send a message-less frame at every run start: it only
        // flips the state above, so it must not paint an empty "Busy" banner.
        if (chat._sdkRichView) {
          if (msg.retry) chat._sdkRichView.syncRetry?.(msg.retry);
          else {
            chat._sdkRichView.clearRetry?.();
            if (busyMessage) chat._sdkRichView.appendBusy(busyMessage);
          }
        } else {
          const label = busyMessage || t('chatUi.sdkBusy');
          appendSdkTermChunk(chat, `\r\n\x1b[33m[SDK] ${label}\x1b[0m\r\n`);
        }
        return;
      }
      if (msg.type === 'sdkPromptStarted') syncHarnessRecovery(chat, msg);
      if (handleSdkPromptLifecycleMessage(chat, msg, ctx)) {
        return;
      }
      if (msg.type === 'sdkRunProgress') {
        chat._sdkLastLiveEventAt = Date.now();
        // These notices can arrive between turns or in a replay and say nothing about a running turn.
        if (msg.noticeType !== 'background_tasks' && msg.noticeType !== 'model_fallback') setAgentState(chat, 'active');
        if (isClaudeContextMeterChat(chat)) {
          const noticeType = typeof msg.noticeType === 'string' ? msg.noticeType.trim() : '';
          if (noticeType === 'compact' || noticeType === 'session_reset') {
            resetChatContextMeterState(chat, { reason: noticeType });
            renderChatTerminalState(chat);
          }
        }
        const phase = typeof msg.phase === 'string' ? msg.phase : '';
        if (phase === 'started') chat._lastShownSdkErrorText = '';
        const idleForMs = Number.isFinite(msg.idleForMs) ? Number(msg.idleForMs) : 0;
        const remainingMs = Number.isFinite(msg.remainingMs) ? Number(msg.remainingMs) : null;
        const timeoutMs = Number.isFinite(msg.timeoutMs) ? Number(msg.timeoutMs) : null;
        let notice = '';
        const transportLabel = resolveHarnessDisplayLabel(chat?.agentTransport);
        const progress = { transport: transportLabel, duration: formatDurationSeconds(idleForMs) };
        if (phase === 'started') {
          notice = t('chatUi.runProgressStarted', { transport: transportLabel });
        } else if (phase === 'connecting' || phase === 'setup') {
          notice = t('chatUi.runProgressPreparingAgent', progress);
        } else if (phase === 'preparing') {
          notice = t('chatUi.runProgressPreparingPrompt', progress);
        } else if (phase === 'sending') {
          notice = t('chatUi.runProgressSendingPrompt', progress);
        } else if (phase === 'setup_past_budget') {
          notice = t('chatUi.runProgressSetupPastBudget', progress);
        } else if (phase === 'awaiting_first_event') {
          notice = t('chatUi.runProgressAwaitingFirstEvent', progress);
        } else if (phase === 'awaiting_next_event') {
          notice = t('chatUi.runProgressAwaitingNextEvent', progress);
        } else if (phase === 'awaiting_past_budget') {
          notice = t('chatUi.runProgressAwaitingPastBudget', progress);
        } else if (phase === 'notice' || phase === 'retry') {
          notice = typeof msg.message === 'string' ? msg.message.trim() : '';
        }
        if (remainingMs != null && remainingMs > 0 && phase !== 'started') {
          notice += ` ${t('chatUi.runProgressWarnThreshold', {
            duration: formatDurationSeconds(remainingMs),
          })}`;
        }
        if (timeoutMs != null && timeoutMs > 0) {
          logSdkVerbose('sdk-progress', 'run waiting', {
            chatId: chat.id,
            phase,
            idleForMs,
            remainingMs,
            timeoutMs,
          });
        }
        if (notice) {
          if (chat._sdkRichView?.appendSdkRunProgress) {
            chat._sdkRichView.appendSdkRunProgress({
              phase,
              idleForMs,
              remainingMs,
              timeoutMs,
              transport: msg.transport,
              message: msg.message,
              noticeType: msg.noticeType,
              roomEventSeq: msg.roomEventSeq,
            });
            if (chat.term) {
              appendSdkTermChunk(chat, `\r\n\x1b[33m${notice}\x1b[0m\r\n`);
            }
          } else {
            appendTransportNotice(chat, notice, 'warn');
          }
        }
        return;
      }
      if (msg.type === 'sdkPlanGuard') {
        chat._sdkLastLiveEventAt = Date.now();
        const guardMsg = msg.message || t('chatUi.planGuardBlocked');
        if (chat._sdkRichView) {
          chat._sdkRichView.appendMetaNotice(guardMsg);
        } else {
          appendSdkTermChunk(chat, `\r\n\x1b[33m[PLAN] ${guardMsg}\x1b[0m\r\n`);
        }
        return;
      }
      if (msg.type === 'sdkError') {
        if (isSdkChatGoneErrorCode(msg.code)) {
          handleRemoteChatGone(chat);
          return;
        }
        if (isSdkSetupErrorCode(msg.code)) {
          const setupText = String(msg.message || msg.code).trim();
          const repeated = !!chat._sdkSetupErrorAt && chat._lastShownSdkErrorText === setupText;
          chat._sdkSetupErrorAt = Date.now();
          chat._sdkSetupErrorCode = String(msg.code);
          chat._sdkSetupErrorCount = (chat._sdkSetupErrorCount || 0) + 1;
          stopChatReconnect(chat);
          // Each retry gets the same answer; show it once instead of on every handshake.
          if (repeated) return;
        }
        chat._sdkLastLiveEventAt = Date.now();
        const queuedCount =
          chat._sdkRichView?.queuedCount || Number(chat._sdkServerQueuedCount) || 0;
        chat._sdkServerBusy = queuedCount > 0;
        chat._sdkOptimisticSentNow = [];
        sdkStreamReset(chat);
        appLogger.log('sdk-run', 'sdk error', {
          chatId: chat.id,
          code: msg.code || null,
          message: msg.message || null,
        });
        const pendingModel = chat?._pendingModelChange?.requestedModel;
        if (pendingModel) {
          appendTransportNotice(
            chat,
            t('chatUi.modelChangeFailed', { model: pendingModel }),
            'warn'
          );
          delete chat._pendingModelChange;
        }
        if (chat._sdkRichView) {
          chat._sdkRichView.clearRetry?.();
          appendSdkErrorOnce(chat, msg.message, msg.code);
        } else {
          appendSdkTermChunk(
            chat,
            `\r\n\x1b[31m[SDK error] ${msg.message || msg.code || 'unknown'}\x1b[0m\r\n`
          );
        }
        if (msg.code === 'invalid_session' && typeof onSdkInvalidSession === 'function') {
          const now = Date.now();
          const lastRecoveryAt = Number(chat._sdkInvalidSessionRecoveryAt) || 0;
          const cooldownMs = 15000;
          const canRecover = now - lastRecoveryAt >= cooldownMs
            && chat._sdkInvalidSessionRecoveryPending !== true;
          if (canRecover) {
            chat._sdkInvalidSessionRecoveryAt = now;
            chat._sdkInvalidSessionRecoveryPending = true;
            chat._sdkRichView?.appendMetaNotice?.(t('chatUi.invalidSessionRecovering'));
            Promise.resolve(onSdkInvalidSession(chat, msg))
              .catch((recoveryError) => {
                appLogger.log('sdk-run', 'auto recovery failed', {
                  chatId: chat.id,
                  error: String(recoveryError?.message || recoveryError),
                });
              })
              .finally(() => {
                chat._sdkInvalidSessionRecoveryPending = false;
              });
          }
        }
        flushSdkStructuredHistoryNow(chat);
        setAgentState(chat, queuedCount > 0 ? 'active' : 'idle');
        return;
      }
      if (msg.type === 'agentLaunch') {
        setLaunchCommand(chat, msg.commandLine || '', msg.cwd || '');
        const launchModel = extractModelIdFromLaunchCommandLine(msg.commandLine);
        if (launchModel) {
          confirmPendingModelChange(chat, launchModel, 'agentLaunch');
        }
        return;
      }
      if (msg.type === 'output') {
        handleBackgroundAgentWsOutput(chat, msg);
      }
    } catch (err) {
      rememberUnrenderedSdkRoomEvent(chat, msg);
      appLogger.log('chat-ws', 'socket message handler failed', {
        chatId: chat.id,
        messageType,
        error: String(err?.message || err),
      });
    }
  };
}

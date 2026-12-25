import { ensureChatWidget } from '../../widgets/ensureChatWidget.js';
import { noteOutboxProof } from '../../chatOutboxProof.js';
import { probeSync } from '../../../../lib/perfProbe.js';
import { presentSdkActivityTrayStatus } from '../../../../../lib/sdk/sdk-run-outcome.ts';
import { parseExplicitSdkMode, shouldRenderModeChange } from '../../../../../lib/sdk/sdk-mode.ts';
import { parseContextSeedPayload } from '../../../../lib/context-seed-payload.js';
import { parseInheritedPrompt } from '../../../../../lib/conversation-fork.js';
import { t } from '../../../../i18n/index.js';
import { escapeHtml } from '../../chatHtmlUtils.js';
import { resolveEventStreamId, resolveViewOrderKey, viewOrderIdentity } from '../../chatHistoryViewOrder.js';
import { removeHistoryRecordFromMountedParking } from '../../chatHistoryMountedParking.js';
import { isMountedHistoryRecordApplied, isMountedViewOrderKeyApplied, resolveMountedRecordIdentity } from '../../../../lib/sdkHistoryMountedWindow.js';

export function resolveContextNoticeText(payload, translate = t) {
  let info = {};
  try { info = JSON.parse(String(payload || '')); } catch {}
  if (info.code === 'context_restored') return translate('chat.contextRestored', { n: Number(info.turns) || 0 });
  if (info.code === 'context_lost') return translate('chat.contextLost');
  return String(info.text || payload || '').trim();
}

/**
 * Widget id of a server-authored `meta/chatWidget` payload (`{"widgetId":"…"}`), or ''.
 * @param {unknown} payload
 * @returns {string}
 */
export function parseChatWidgetRecordPayload(payload) {
  if (typeof payload !== 'string' || !payload) return '';
  try {
    const id = JSON.parse(payload)?.widgetId;
    return typeof id === 'string' && /^[A-Za-z0-9-]{1,128}$/.test(id) ? id : '';
  } catch {
    return '';
  }
}

const TODO_WIDGET_ACTION_KEYS = {
  approve: 'chatWidgets.todo.record.approve',
  approveAndRun: 'chatWidgets.todo.record.approveAndRun',
  approveAnyway: 'chatWidgets.todo.record.approveAnyway',
  run: 'chatWidgets.todo.record.run',
  buildPlan: 'chatWidgets.todo.record.buildPlan',
  reviewPlan: 'chatWidgets.todo.record.reviewPlan',
  moreRound: 'chatWidgets.todo.record.moreRound',
  track: 'chatWidgets.todo.record.track',
  confirmIntegration: 'chatWidgets.todo.record.confirmIntegration',
};

/**
 * One-line text of a `meta/todoWidgetAction` note (`{ todoId, action, targetChatId?, track? }`),
 * or '' when the payload is not a known action.
 * @param {unknown} payload
 * @param {(key: string, params?: Record<string, string>) => string} [translate]
 * @returns {string}
 */
export function resolveTodoWidgetActionText(payload, translate = t) {
  if (typeof payload !== 'string' || !payload) return '';
  let info;
  try { info = JSON.parse(payload); } catch { return ''; }
  const todoId = typeof info?.todoId === 'string' ? info.todoId.trim() : '';
  const key = TODO_WIDGET_ACTION_KEYS[/** @type {keyof typeof TODO_WIDGET_ACTION_KEYS} */ (String(info?.action || ''))];
  if (!todoId || !key) return '';
  const targetChatId = typeof info?.targetChatId === 'string' ? info.targetChatId.trim() : '';
  const track = typeof info?.track === 'string' ? info.track.trim() : '';
  const text = translate(key, { todo: todoId.slice(0, 8), track: track ? translate(`chatWidgets.todo.track.${track}`) : '' });
  return targetChatId ? `${text} ${translate('chatWidgets.todo.record.inChat', { chat: targetChatId.slice(0, 8) })}` : text;
}

/**
 * Ordered apply of live events and persisted history records.
 *
 * @param {any} rv Shared view scope created by `createSdkRichView`.
 */
export function installHistoryApply(rv) {
  const { chat } = rv;
  rv.flushPendingAssistantMarkdown = flushPendingAssistantMarkdown;
  rv.runViewApplyWithOrder = runViewApplyWithOrder;
  rv.applyHistoryRecord = applyHistoryRecord;

  /**
   * Server-created widget (a consent card while a tool waits): one `<cr-chat-widget>` per widget id.
   * A host already in the view (an earlier replay of the record, or a `cretli-widget id=` marker
   * of the same instance) is kept; the record never adds a second card.
   * @param {string} payload
   * @param {string} createdAt
   */
  function renderChatWidgetRecord(payload, createdAt) {
    const widgetId = parseChatWidgetRecordPayload(payload);
    const chatId = String(chat?.id || '');
    if (!widgetId || !chatId || !rv.stream) return;
    if (rv.stream.querySelector(`cr-chat-widget[data-widget-id="${widgetId}"]`)) return;
    rv.lineMeta('sdk-rich-line--widget', '', createdAt);
    const line = rv.lastStreamChild;
    const content = line instanceof HTMLElement ? line.querySelector('.sdk-rich-line__content') : null;
    if (!(content instanceof HTMLElement)) return;
    const host = document.createElement('cr-chat-widget');
    ensureChatWidget(host);
    host.setAttribute('data-widget-id', widgetId);
    host.setAttribute('data-chat-id', chatId);
    content.appendChild(host);
  }

  /**
   * Recovered earlier seqs must not reuse the live tail's assistant/thinking pointers.
   * A proven new stream starts a fresh tail card so room seq 1 cannot merge into
   * an older session. Isolation is the wrong tool here: restoring the old
   * assistant pointer would keep later deltas on the previous stream.
   *
   * @param {{ historySeq?: number, roomEventSeq?: number, eventStreamId?: string }} incomingKey
   * @returns {boolean}
   */
  function shouldStartFreshTailForNewEventStream(incomingKey) {
    if (rv.stream !== rv.realStream) return false;
    const incomingStream = resolveEventStreamId(incomingKey);
    if (!incomingStream) return false;
    const tail = rv.lastStreamChild instanceof HTMLElement
      ? rv.lastStreamChild
      : (rv.stream.lastElementChild instanceof HTMLElement ? rv.stream.lastElementChild : null);
    if (!tail) return false;
    const tailStream = resolveEventStreamId(rv.readElementOrderKey(tail));
    return !!tailStream && tailStream !== incomingStream;
  }

  /**
   * The answer text host directly above `anchor` when it belongs to the same
   * event stream and was opened before `incomingKey`. A replayed snapshot of
   * that answer must update the host instead of starting a second block.
   *
   * @param {HTMLElement} anchor
   * @param {{ roomEventSeq?: number, eventStreamId?: string }} incomingKey
   * @returns {HTMLElement | null}
   */
  function findAnswerBlockPrecedingAnchor(anchor, incomingKey) {
    const incomingStream = resolveEventStreamId(incomingKey);
    const incomingRoom = Number(incomingKey?.roomEventSeq) || 0;
    if (!incomingStream || incomingRoom <= 0) return null;
    const prev = anchor.previousElementSibling;
    if (!(prev instanceof HTMLElement)) return null;
    const md = prev.querySelector('.sdk-rich-assistant-md');
    if (!(md instanceof HTMLElement)) return null;
    const prevKey = rv.readElementOrderKey(prev);
    if (resolveEventStreamId(prevKey) !== incomingStream) return null;
    if (!((Number(prevKey.roomEventSeq) || 0) > 0 && Number(prevKey.roomEventSeq) < incomingRoom)) return null;
    return md;
  }

  /**
   * The thinking block above `anchor` (past hidden tool twins and status lines) when it
   * belongs to the same event stream and was opened before `incomingKey`. History keeps
   * one record per thinking segment, so the partial snapshots a reconnect replays have no
   * card of their own; without this each one would open another Thinking block.
   *
   * @param {HTMLElement} anchor
   * @param {{ roomEventSeq?: number, eventStreamId?: string }} incomingKey
   * @returns {HTMLElement | null}
   */
  function findThinkingBlockPrecedingAnchor(anchor, incomingKey) {
    const incomingStream = resolveEventStreamId(incomingKey);
    const incomingRoom = Number(incomingKey?.roomEventSeq) || 0;
    if (!incomingStream || incomingRoom <= 0) return null;
    let prev = anchor.previousElementSibling;
    while (prev instanceof HTMLElement
      && (prev.classList.contains('sdk-full-tool-block') || prev.classList.contains('sdk-rich-line'))) {
      prev = prev.previousElementSibling;
    }
    if (!(prev instanceof HTMLElement) || !prev.querySelector('.sdk-rich-thinking-pre')) return null;
    const prevKey = rv.readElementOrderKey(prev);
    if (resolveEventStreamId(prevKey) !== incomingStream) return null;
    if (!((Number(prevKey.roomEventSeq) || 0) > 0 && Number(prevKey.roomEventSeq) < incomingRoom)) return null;
    return prev;
  }

  function flushPendingAssistantMarkdown() {
    const pendingHost = rv.mdScheduledHost || (rv.mdRaf ? rv.assistantMdEl : null);
    rv.mdScheduledHost = null;
    if (rv.mdRaf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rv.mdRaf);
    }
    rv.mdRaf = 0;
    if (pendingHost instanceof HTMLElement && pendingHost.isConnected) {
      rv.flushMarkdown(pendingHost, pendingHost.dataset.rawMd || '');
    }
  }

  /**
   * @param {() => void} fn
   */
  function startFreshTailForNewEventStream(fn) {
    flushPendingAssistantMarkdown();
    rv.assistantMdEl = null;
    rv.thinkingDetails = null;
    rv.thinkingPre = null;
    rv.activeKind = 'idle';
    rv.activeThinkingRunKey = '';
    if (chat && typeof chat === 'object') {
      delete chat._sdkAssistantAcc;
      delete chat._sdkThinkingAcc;
    }
    fn();
  }

  /**
   * @param {{ historySeq?: number, roomEventSeq?: number, eventStreamId?: string }} incomingKey
   * @param {() => void} fn
   */
  function runViewApplyWithOrder(incomingKey, fn) {
    rv.isolatedApplyHosts = null;
    const existing = rv.findStreamChildByOrderKey(incomingKey);
    if (existing) {
      rv.stampElementOrderKey(existing);
      rv.foldDuplicateOrderKeyCards();
      fn();
      return;
    }
    const appliedRecord = {
      historySeq: incomingKey.historySeq,
      roomEventSeq: incomingKey.roomEventSeq,
      eventStreamId: incomingKey.eventStreamId,
    };
    if (isMountedHistoryRecordApplied(appliedRecord, rv.mountedHistoryRecordRegistry)) {
      const identity = viewOrderIdentity(incomingKey);
      if (identity && rv.mountedHistoryRecordRegistry.isMounted(identity)) {
        return;
      }
      removeHistoryRecordFromMountedParking(chat, incomingKey);
      if (identity) rv.pendingLiveRemountProtectIdentity = identity;
    } else if (isMountedViewOrderKeyApplied(incomingKey, rv.mountedHistoryRecordRegistry)) {
      return;
    }
    const later = rv.stream === rv.realStream ? rv.findInsertBeforeChild(incomingKey) : null;
    if (later) rv.noteInsertBeforeAnchor(later);
    if (later) {
      // A reconnect replays every snapshot of an answer that is already on screen.
      // Its older snapshots sort before the cards that followed it, so without a
      // hint each one would open a new answer block in the isolated state.
      rv.snapshotAdoptCandidate = findAnswerBlockPrecedingAnchor(later, incomingKey);
      rv.thinkingAdoptCandidate = findThinkingBlockPrecedingAnchor(later, incomingKey);
      try {
        rv.withIsolatedRenderState(() => {
          fn();
          // The isolated render state is dropped right after; keep the blocks this
          // record actually wrote so it is linked to them, not to the live answer.
          rv.isolatedApplyHosts = { assistant: rv.assistantMdEl, thinking: rv.thinkingDetails };
        });
      } finally {
        rv.snapshotAdoptCandidate = null;
        rv.thinkingAdoptCandidate = null;
      }
      return;
    }
    if (shouldStartFreshTailForNewEventStream(incomingKey)) {
      startFreshTailForNewEventStream(fn);
      return;
    }
    fn();
  }

  rv.lastHistoryErrorText = '';

  function applyHistoryRecord(record) {
    probeSync('chat.history.applyRecord', () => applyHistoryRecordBody(record));
  }

  function applyHistoryRecordBody(record) {
    if (!record || typeof record !== 'object') return;
    const rec = /** @type {Record<string, unknown>} */ (record);
    const createdAt = typeof rec.createdAt === 'string' ? rec.createdAt : '';
    const historySeq = Number(rec.historySeq) > 0 ? Number(rec.historySeq) : 0;
    const roomEventSeq = Number(rec.roomEventSeq) > 0 ? Number(rec.roomEventSeq) : 0;
    const eventStreamId = resolveEventStreamId(rec);
    const previousSeq = rv.renderedRecordHistorySeq;
    const previousRoom = rv.renderedRecordRoomEventSeq;
    const previousStream = rv.renderedRecordEventStreamId;
    rv.renderedRecordHistorySeq = historySeq;
    rv.renderedRecordRoomEventSeq = roomEventSeq;
    rv.renderedRecordEventStreamId = eventStreamId;
    const historyRecordSnapshot = rv.cloneHistoryRecordForParking(record);
    let didRenderHistoryRecord = false;
    try {
    runViewApplyWithOrder(resolveViewOrderKey({ historySeq, roomEventSeq, eventStreamId }), () => {
    didRenderHistoryRecord = true;
    if (rec.kind === 'sdk' && rec.event != null && typeof rec.event === 'object') {
      rv.applySdkEvent(rec.event, createdAt, historySeq);
      return;
    }
    if (rec.kind === 'localUser' && typeof rec.text === 'string') {
      const parsed = parseContextSeedPayload(rec.text);
      const inherited = parseInheritedPrompt(rec.text);
      const raw = rv.normalizeUserPromptText(
        parsed.hasSeed ? parsed.userText : rv.resolveVisibleUserPromptText(rec.text)
      );
      if (!raw) return;
      const origin = rec.origin && typeof rec.origin === 'object'
        ? /** @type {Record<string, unknown>} */ (rec.origin) : null;
      const nonHumanOrigin = ['operator', 'delegation', 'mailbox', 'watcher', 'system'].includes(String(origin?.kind || ''));
      const requestId = typeof rec.requestId === 'string' ? rec.requestId : '';
      noteOutboxProof(requestId);
      // The next SDK user event can confirm this record even when it reuses a
      // queued or live block. Arm suppression before any of those early returns.
      chat._sdkLastLocalUserEcho = parsed.hasSeed || inherited.wrapped ? '' : raw;
      const liveMatch = requestId
        ? Array.from(rv.stream.children).find((node) => node?.originRequestId === requestId)
        : null;
      if (liveMatch) {
        if (historySeq && !(Number(liveMatch.historySeq) > 0)) liveMatch.historySeq = historySeq;
        if (createdAt) liveMatch.createdAt = createdAt;
        rv.stampElementOrderKey(liveMatch);
        rv.applyMessageSourceActions(liveMatch);
        rv.scrollToBottom();
        return;
      }
      const idx = nonHumanOrigin ? -1 : rv.queuedUserBlocks.findIndex((item) => rv.normalizeUserPromptText(item.text) === raw);
      if (idx >= 0) {
        const item = rv.queuedUserBlocks.splice(idx, 1)[0];
        if (item?.block) {
          item.block.label = t('sdkView.you');
          item.block.classList.remove('sdk-rich-block--queued');
          item.block.queued = false;
          item.block.steerable = false;
          rv.placeBeforeQueuedBlocks(item.block);
          // The sent record carries the authoritative cut point for "fork from here".
          if (createdAt) item.block.createdAt = createdAt;
          if (historySeq) item.block.historySeq = historySeq;
          item.block.forkable = true;
          rv.applyMessageSourceActions(item.block);
          rv.relabelQueuedBlocks();
          rv.scrollToBottom();
          return;
        }
      }
      // Dedupe by stable record identity only; equal text alone is not proof of the same message.
      const existing = historySeq > 0
        ? Array.from(rv.stream.children).find((node) => node?.localName === 'cr-sdk-block'
          && Number(node.historySeq) === historySeq && rv.normalizeUserPromptText(node.copyText) === raw)
        : null;
      if (existing && !existing.queued) {
        rv.applyMessageSourceActions(existing);
        rv.scrollToBottom();
        return;
      }
      // Bind the server record to its unsaved live echo once. Saved turns with
      // identical text remain separate messages with their own history seqs.
      const unsavedEcho = !origin && historySeq > 0
        ? Array.from(rv.stream.children).find((node) => node?.localName === 'cr-sdk-block'
          && node.variant === 'user' && !node.queued && !node.originRequestId
          && !(Number(node.historySeq) > 0) && rv.normalizeUserPromptText(node.copyText) === raw)
        : null;
      if (unsavedEcho) {
        unsavedEcho.historySeq = historySeq;
        if (createdAt) unsavedEcho.createdAt = createdAt;
        rv.stampElementOrderKey(unsavedEcho);
        rv.applyMessageSourceActions(unsavedEcho);
        rv.scrollToBottom();
        return;
      }
      // The request id lets a replayed `sdkPromptStarted` recognise this turn instead of adding a copy.
      rv.renderUserTurn(rec.text, createdAt, origin, requestId);
      rv.scrollToBottom();
      return;
    }
    if (rec.kind !== 'meta') return;

    const variant = rec.variant;
    if (variant === 'permissionDecision') {
      // Payload is a JSON string (history validation only allows string payloads).
      let decision = null;
      try {
        decision = typeof rec.payload === 'string' ? JSON.parse(rec.payload) : null;
      } catch {
        decision = null;
      }
      if (decision && typeof decision === 'object') {
        rv.markOpenCodePermissionDecision(String(decision.requestId || ''), decision);
      }
      return;
    }
    if (variant === 'questionResolved') {
      // Persisted records carry a JSON string; older in-memory records carried an object.
      let meta = {};
      if (typeof rec.payload === 'string') {
        try {
          const parsed = JSON.parse(rec.payload);
          if (parsed && typeof parsed === 'object') meta = /** @type {Record<string, unknown>} */ (parsed);
        } catch {
          meta = {};
        }
      } else if (rec.payload && typeof rec.payload === 'object') {
        meta = /** @type {Record<string, unknown>} */ (rec.payload);
      }
      const requestId = typeof meta.requestId === 'string' ? meta.requestId : '';
      const status = typeof meta.status === 'string' ? meta.status : 'answered';
      rv.markOpenCodeQuestionResolved(requestId, { status, answers: meta.answers });
      return;
    }
    const payload = typeof rec.payload === 'string' ? rec.payload : '';
    if (variant === 'banner') {
      // Replay shows at most one banner row; the server does not store them, but legacy records may exist.
      if (rv.connectedBannerShown === true) return;
      rv.connectedBannerShown = true;
      rv.lineMeta(
        'sdk-rich-line--ok',
        `<cr-badge tone="success">SDK</cr-badge> ${escapeHtml(t('sdkView.connected'))}`,
        createdAt
      );
    } else if (variant === 'runFinished') {
      const presented = presentSdkActivityTrayStatus({ status: payload });
      rv.closeLiveTurn();
      rv.finalizeOpenToolCalls('', presented.terminalStatus || payload);
      rv.markAllTraysFinished(payload);
      rv.lineMeta(
        rv.resolveRunFinishedLineClass(payload),
        `<strong>${escapeHtml(t('sdkView.runFinished'))}</strong> · ${escapeHtml(rv.resolveActivityTrayLabel(presented.datasetStatus) || payload)}`,
        createdAt,
        true
      );
    } else if (variant === 'busy') {
      const busyText = payload == null ? '' : String(payload).trim();
      const busyBadge = `<cr-badge tone="warn">${escapeHtml(t('sdkView.busy'))}</cr-badge>`;
      const busyLine = busyText ? `${busyBadge} ${escapeHtml(busyText)}` : busyBadge;
      rv.lineMeta('sdk-rich-line--warn', busyLine, createdAt);
    } else if (variant === 'queued') {
      const raw = rv.normalizeUserPromptText(payload);
      if (!raw) return;
      if (rv.queuedUserBlocks.some((item) => rv.normalizeUserPromptText(item.text) === raw)) return;
      if (rv.findUserBlockByText(raw)) return;
      // Not lastElementChild: a new block lands above the pinned queue.
      const lastBlock = rv.createUserBlock(raw, createdAt);
      if (lastBlock) {
        lastBlock.label = t('sdkView.youQueued');
        rv.attachQueuedBlockActions(lastBlock, raw);
        rv.queuedUserBlocks.push({ text: raw, block: lastBlock });
      }
    } else if (variant === 'queueRemoved') {
      const raw = rv.normalizeUserPromptText(payload);
      const idx = rv.queuedUserBlocks.findIndex((item) => rv.normalizeUserPromptText(item.text) === raw);
      if (idx >= 0) {
        const item = rv.queuedUserBlocks.splice(idx, 1)[0];
        item?.block?.remove();
        rv.relabelQueuedBlocks();
      }
    } else if (variant === 'mode') {
      if (!shouldRenderModeChange(rv.lastRenderedMode, payload)) return;
      const renderedMode = parseExplicitSdkMode(payload);
      const modeLabel =
        renderedMode === 'plan' ? 'Plan' : renderedMode === 'ask' ? 'Ask' : renderedMode === 'agent' ? 'Agent' : '';
      if (modeLabel) {
        rv.lastRenderedMode = renderedMode;
        rv.lineMeta(
          'sdk-rich-line--notice',
          `<cr-badge tone="status">${escapeHtml(t('sdkView.modeBadge'))}</cr-badge> ${escapeHtml(modeLabel)}`,
          createdAt
        );
      }
    } else if (variant === 'error') {
      rv.lastHistoryErrorText = payload.trim();
      rv.lineMeta(
        'sdk-rich-line--err',
        `<cr-badge tone="error">${escapeHtml(t('sdkView.error'))}</cr-badge> ${escapeHtml(payload)}`,
        createdAt
      );
    } else if (variant === 'notice') {
      const noticeText = payload.trim();
      if (noticeText && noticeText === rv.lastHistoryErrorText) return;
      const progress =
        rec.progress && typeof rec.progress === 'object' ? rec.progress : null;
      rv.handleMetaNotice(payload, { silent: true, progress });
    } else if (variant === 'watcher') {
      const info = rv.parseWatcherNoticeRecord(payload);
      if (!info) return;
      rv.renderWatcherNoticeLine(info, createdAt);
    } else if (variant === 'contextSeed') {
      if (!payload.trim()) return;
      rv.createContextSeedBlock(payload.trim(), createdAt);
    } else if (variant === 'contextNotice') {
      const text = resolveContextNoticeText(payload);
      if (text) rv.lineMeta('sdk-rich-line--notice', escapeHtml(text), createdAt);
    } else if (variant === 'delegation') {
      rv.renderDelegationCard(payload, createdAt);
    } else if (variant === 'mailbox') {
      rv.renderMailboxCard(payload, createdAt);
    } else if (variant === 'relatedChat') {
      rv.renderRelatedChatCard(payload, createdAt);
    } else if (variant === 'voiceReply') {
      // The spoken summary renders no block, and hydrating a chat never speaks it.
    } else if (variant === 'chatWidget') {
      renderChatWidgetRecord(payload, createdAt);
    } else if (variant === 'todoWidgetAction') {
      const text = resolveTodoWidgetActionText(payload);
      if (text) rv.lineMeta('sdk-rich-line--notice sdk-rich-line--todo-action', escapeHtml(text), createdAt);
    }
    });
    } finally {
      const renderedIdentity = didRenderHistoryRecord
        ? resolveMountedRecordIdentity(historyRecordSnapshot)
        : '';
      if (renderedIdentity) {
        rv.mountedHistoryRecordRegistry.note(historyRecordSnapshot);
        rv.linkHistoryRecordToHostCard?.(historyRecordSnapshot, renderedIdentity);
      }
      rv.renderedRecordHistorySeq = previousSeq;
      rv.renderedRecordRoomEventSeq = previousRoom;
      rv.renderedRecordEventStreamId = previousStream;
    }
  }
}

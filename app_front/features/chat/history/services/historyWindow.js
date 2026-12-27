import { isUserTurnBoundaryRecord, splitHistoryPageAtUserTurn, takeNewestHistoryRenderStep } from '../../../../../lib/sdk/sdk-history-turn-window.ts';
import { appLogger } from '../../../../core/logging/logger.js';
import { runHistoryReplayAsyncTail } from '../../../../lib/chatHistoryReplayAsyncLoop.js';
import { t } from '../../../../i18n/index.js';
import { getHistoryOlderLocal, prependHistoryOlderLocal, takeOlderHistoryPageFromLocalCache } from '../../chatHistoryMountedParking.js';
import { rememberHistoryWindowStart } from '../../chatHistoryWindowOrder.js';
import { mergeParkedHistoryRecords } from '../../../../lib/sdkHistoryMountedWindow.js';
import { resetSdkStreamState, SDK_STREAM_STATE_KEYS } from '../../../../lib/sdk-chat-format.js';

/** Older records mounted in one go; the rest of a longer page waits for the next step. */
const OLDER_RENDER_STEP = 40;

/** Older messages load this far above the visible part, so a flick rarely reaches the top. */
const OLDER_PRELOAD_MARGIN = '150% 0px 0px 0px';

/**
 * History window: isolated render, older-page prepend/load and the top sentinel.
 *
 * @param {any} rv Shared view scope created by `createSdkRichView`.
 */
export function installHistoryWindow(rv) {
  const { chat, mountEl, hooks } = rv;
  rv.withIsolatedRenderState = withIsolatedRenderState;
  rv.prependHistoryRecordsImpl = prependHistoryRecordsImpl;
  rv.replayHistoryRecordsChunkedImpl = replayHistoryRecordsChunkedImpl;
  rv.renderHistoryTopState = renderHistoryTopState;
  rv.disconnectHistoryTopObserver = disconnectHistoryTopObserver;
  rv.ensureHistoryTopObserver = ensureHistoryTopObserver;
  rv.setHistoryTurnSegment = setHistoryTurnSegment;

  /**
   * Runs `fn` with a blank renderer state, then restores the live one.
   *
   * applyHistoryRecord is stateful: it keeps segment pointers and per-run maps that describe the
   * currently rendered tail. Older records are a self-contained prefix, so they must render from
   * scratch without clobbering that state.
   *
   * @param {() => void} fn
   */
  function withIsolatedRenderState(fn) {
    const scalars = {
      assistantMdEl: rv.assistantMdEl,
      thinkingDetails: rv.thinkingDetails,
      thinkingPre: rv.thinkingPre,
      activeKind: rv.activeKind,
      activeThinkingRunKey: rv.activeThinkingRunKey,
      toolRanSinceThinking: rv.toolRanSinceThinking,
      runScope: rv.runScope,
      isLiveTurn: rv.isLiveTurn,
      timeoutProgressSeries: rv.timeoutProgressSeries,
      timeoutProgressTickTimer: rv.timeoutProgressTickTimer,
      renderedRecordCreatedAt: rv.renderedRecordCreatedAt,
      renderedRecordHistorySeq: rv.renderedRecordHistorySeq,
      renderedRecordRoomEventSeq: rv.renderedRecordRoomEventSeq,
      renderedRecordEventStreamId: rv.renderedRecordEventStreamId,
    };
    // Run-scoped state only. compactTrayHosts / fullToolBlocks / compactStatusLines are left
    // alone on purpose: they register DOM nodes that get toggled when the UI mode changes, and
    // the nodes rendered here end up in the real stream — dropping them would freeze the
    // prepended history in whatever mode was active when it loaded.
    /** @type {Array<Map<unknown, unknown> | Set<unknown>>} */
    const collections = [
      rv.toolByCallId,
      rv.planByCallId,
      rv.openCodeQuestionByRequestId,
      rv.openCodePermissionByRequestId,
      rv.latestThinkingByRun,
      rv.latestTrayByRun,
      rv.thinkingBlocksByRun,
      rv.traysByRun,
      rv.runStatusByRun,
      rv.runningToolCallsByRun,
    ];
    const snapshots = collections.map((c) => (c instanceof Map ? new Map(c) : new Set(c)));
    const queuedSnapshot = rv.queuedUserBlocks.slice();
    // The live answer/thinking accumulators live on the chat. Older records rendered with
    // them in place append to (or overwrite) the live text, so they are swapped out too.
    const streamKeys = SDK_STREAM_STATE_KEYS.filter((key) => Object.prototype.hasOwnProperty.call(chat, key));
    const streamSnapshot = streamKeys.map((key) => chat[key]);
    resetSdkStreamState(chat);

    collections.forEach((c) => c.clear());
    rv.queuedUserBlocks.length = 0;
    rv.assistantMdEl = null;
    rv.thinkingDetails = null;
    rv.thinkingPre = null;
    rv.activeKind = 'idle';
    rv.activeThinkingRunKey = '';
    rv.runScope += 1;
    rv.timeoutProgressSeries = null;
    rv.timeoutProgressTickTimer = 0;

    try {
      fn();
    } finally {
      // A ticker started while rendering the prefix would outlive its (offscreen) block.
      if (rv.timeoutProgressTickTimer) clearInterval(rv.timeoutProgressTickTimer);
      collections.forEach((c, index) => {
        c.clear();
        const snapshot = snapshots[index];
        if (c instanceof Map && snapshot instanceof Map) {
          snapshot.forEach((value, key) => /** @type {Map<unknown, unknown>} */ (c).set(key, value));
        } else if (c instanceof Set && snapshot instanceof Set) {
          snapshot.forEach((value) => /** @type {Set<unknown>} */ (c).add(value));
        }
      });
      rv.queuedUserBlocks.length = 0;
      rv.queuedUserBlocks.push(...queuedSnapshot);
      resetSdkStreamState(chat);
      streamKeys.forEach((key, index) => {
        chat[key] = streamSnapshot[index];
      });
      rv.assistantMdEl = scalars.assistantMdEl;
      rv.thinkingDetails = scalars.thinkingDetails;
      rv.thinkingPre = scalars.thinkingPre;
      rv.activeKind = scalars.activeKind;
      rv.activeThinkingRunKey = scalars.activeThinkingRunKey;
      rv.toolRanSinceThinking = scalars.toolRanSinceThinking;
      rv.runScope = scalars.runScope;
      rv.isLiveTurn = scalars.isLiveTurn;
      rv.timeoutProgressSeries = scalars.timeoutProgressSeries;
      rv.timeoutProgressTickTimer = scalars.timeoutProgressTickTimer;
      rv.renderedRecordCreatedAt = scalars.renderedRecordCreatedAt;
      rv.renderedRecordHistorySeq = scalars.renderedRecordHistorySeq;
      rv.renderedRecordRoomEventSeq = scalars.renderedRecordRoomEventSeq;
      rv.renderedRecordEventStreamId = scalars.renderedRecordEventStreamId;
      if (rv.stream === rv.realStream) rv.adoptTrailingTimeoutProgressSeries();
    }
  }

  /**
   * Renders older records above the current stream, keeping the viewport visually anchored.
   *
   * @param {unknown[]} records
   * @returns {number} number of records rendered
   */
  function prependHistoryRecordsImpl(records) {
    if (!Array.isArray(records) || records.length === 0) return 0;
    const offscreen = document.createElement('div');
    offscreen.className = 'sdk-rich-stream';

    const previousStream = rv.stream;
    const previousSuppressPlain = rv.suppressHooksPlain;
    const previousSuppressPersist = rv.suppressHistoryPersist;
    const previousMdImmediate = rv.mdRenderImmediate;
    rv.stream = offscreen;
    rv.suppressHooksPlain = true;
    rv.suppressHistoryPersist = true;
    rv.mdRenderImmediate = true;
    rv.suppressAutoScroll = true;
    try {
      withIsolatedRenderState(() => {
        rv.applyHistoryRecordsInViewportBatches(records, 0, records.length, (record) => {
          rv.applyHistoryRecord(record);
        });
      });
    } finally {
      rv.stream = previousStream;
      rv.suppressHooksPlain = previousSuppressPlain;
      rv.suppressHistoryPersist = previousSuppressPersist;
      rv.mdRenderImmediate = previousMdImmediate;
      rv.suppressAutoScroll = false;
    }

    if (offscreen.childElementCount === 0) return 0;
    const anchor = rv.viewportController.captureAnchor();
    rv.suppressScrollStickUpdate = true;
    try {
      const added = Array.from(offscreen.children);
      rv.realStream.prepend(...Array.from(offscreen.childNodes));
      rv.refreshDuplicateMailboxReports();
      rv.viewportController.restoreAnchor(anchor);
      rv.adoptTrailingTimeoutProgressSeries();
      rv.enforceMountedHistoryWindowBudget();
      rv.viewportController.restoreAnchor(anchor);
      void holdAnchorUntilRendered(added, anchor);
    } finally {
      const scheduleFrame =
        typeof requestAnimationFrame === 'function' ? requestAnimationFrame : undefined;
      rv.historyReplayGenerationGate.scheduleMergedFrameWork(
        0,
        () => {
          rv.suppressScrollStickUpdate = false;
        },
        scheduleFrame,
      );
    }
    return records.length;
  }

  /**
   * Lit fills the new cards in microtasks, so the restore above ran against empty ones. Restore
   * again once they have content: still inside this task, before a frame can show the shift or
   * bring a new touch position.
   *
   * @param {Element[]} added
   * @param {any} anchor
   */
  async function holdAnchorUntilRendered(added, anchor) {
    if (rv.stickToBottom) return;
    try {
      await Promise.all(added.map((card) => /** @type {any} */ (card).updateComplete));
    } catch {
      // A card that failed to render has no height to wait for.
    }
    if (!rv.viewDestroyed && !rv.stickToBottom) rv.viewportController.restoreAnchor(anchor);
  }

  async function replayHistoryRecordsChunkedImpl(records, startIndex, replayGeneration) {
    if (!rv.historyReplayGenerationGate.isActive(replayGeneration)) {
      if (rv.replayOutcomeByGeneration.has(replayGeneration)) {
        rv.settleReplayOutcome(replayGeneration, 'cancelled');
      }
      return;
    }
    let appliedCount = Math.min(records.length, Math.max(0, startIndex));
    rv.endHistoryReplayApplySlice();
    try {
      await runHistoryReplayAsyncTail({
        records,
        startIndex,
        replayGeneration,
        lifecycle: rv.historyReplayLifecycle,
        isCancelled: () => !rv.historyReplayGenerationGate.isActive(replayGeneration),
        onSliceStart: () => {
          if (rv.historyReplayGenerationGate.isActive(replayGeneration)) rv.beginViewportAnchorBatch();
          rv.beginHistoryReplayApplySlice(replayGeneration);
        },
        onSliceEnd: () => {
          rv.endHistoryReplayApplySlice();
          if (rv.viewportAnchorBatch.getDepth() > 0) rv.endViewportAnchorBatch();
        },
        applyHistoryRecord: (record) => {
          if (!rv.historyReplayGenerationGate.isActive(replayGeneration)) return;
          try {
            rv.applyHistoryRecord(record);
            appliedCount += 1;
            rv.noteReplayApplied(replayGeneration, appliedCount);
          } catch (err) {
            rv.endHistoryReplayApplySlice();
            while (rv.viewportAnchorBatch.getDepth() > 0) rv.endViewportAnchorBatch();
            throw err;
          }
        },
        scheduleFrame: typeof requestAnimationFrame === 'function' ? requestAnimationFrame : undefined,
        getFinalizeSteps: () => rv.buildHistoryReplayFinalizeSteps(replayGeneration),
        getAppliedMeta: () => ({
          applied: appliedCount,
          children: rv.realStream.childElementCount,
        }),
      });
    } finally {
      rv.endHistoryReplayApplySlice();
    }
    if (!rv.historyReplayGenerationGate.isActive(replayGeneration)) return;
    if (!rv.replayOutcomeByGeneration.has(replayGeneration)) return;
    const reason = rv.historyReplayGenerationGate.isActive(replayGeneration) ? 'complete' : 'cancelled';
    rv.settleReplayOutcome(replayGeneration, reason);
  }

  rv.hasOlderHistory = false;
  rv.isLoadingOlderHistory = false;
  /** @type {IntersectionObserver | null} */
  let historyTopObserver = null;
  /** Records trimmed off the oldest edge of a page so it starts on a user turn. */
  rv.bufferedOlderRecords = [];
  /** @type {{ partIndex: number, partCount: number, includesTurnOpen: boolean } | null} */
  let historyTurnSegment = null;
  /**
   * Bumped on every (dis)arming. A page fetched under an older token belongs to a paging
   * session that no longer exists — applying it would resurrect a dead sentinel state
   * (notably `error` over `hidden`), leaving a retry button that can never load anything.
   */
  rv.historyArmToken = 0;

  /**
   * `idle` keeps the sentinel rendered but empty — it must have a box for IntersectionObserver
   * to ever report it; `hidden` is only for chats with nothing older to load.
   *
   * @param {'hidden'|'idle'|'loading'|'error'|'start'} state
   */
  function renderHistoryTopState(state) {
    rv.historyTopEl.replaceChildren();
    rv.historyTopEl.dataset.state = state;
    rv.historyTopEl.hidden = state === 'hidden';
    if (state === 'hidden' || state === 'idle') return;
    if (state === 'error') {
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'sdk-rich-history-top-retry';
      retry.textContent = t('sdkView.loadOlderFailed');
      retry.addEventListener('click', () => void retryOlderHistoryPage());
      rv.historyTopEl.appendChild(retry);
      return;
    }
    if (state === 'loading') {
      const spinner = document.createElement('span');
      spinner.className = 'sdk-rich-history-top-spinner';
      rv.historyTopEl.appendChild(spinner);
    }
    const label = document.createElement('span');
    label.className = 'sdk-rich-history-top-label';
    if (state === 'loading') {
      label.textContent = t('sdkView.loadingOlder');
    } else if (
      historyTurnSegment &&
      historyTurnSegment.includesTurnOpen !== true &&
      historyTurnSegment.partCount > 1
    ) {
      label.textContent = t('sdkView.historyTurnSegment', {
        part: historyTurnSegment.partIndex,
        total: historyTurnSegment.partCount,
      });
    } else {
      label.textContent = t('sdkView.historyStart');
    }
    rv.historyTopEl.appendChild(label);
  }

  function disconnectHistoryTopObserver() {
    if (!historyTopObserver) return;
    historyTopObserver.disconnect();
    historyTopObserver = null;
  }

  function ensureHistoryTopObserver() {
    if (historyTopObserver) return;
    if (typeof IntersectionObserver !== 'function') return;
    historyTopObserver = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        void loadOlderHistoryPage();
      },
      { root: mountEl, rootMargin: OLDER_PRELOAD_MARGIN },
    );
    historyTopObserver.observe(rv.historyTopEl);
  }

  /**
   * Re-observes the sentinel to force a fresh intersection report. Without it a sentinel that
   * stays visible after a page (short conversation, tall viewport) would never fire again,
   * because the observer only reports transitions.
   */
  function refreshHistoryTopObserver() {
    if (!historyTopObserver) return;
    historyTopObserver.unobserve(rv.historyTopEl);
    historyTopObserver.observe(rv.historyTopEl);
  }

  /**
   * Splits a page so the rendered part starts on a user turn; the older remainder waits
   * for the next page instead of showing a run without its opening prompt. A page with no
   * user turn is buffered whole — rendering it would split its Activity tray from the
   * earlier page that holds the run opening. Only a short page waits: a long run is shown in
   * steps, or the reader would watch the spinner until its opening is found.
   *
   * @param {unknown[]} records
   * @returns {{ buffered: unknown[], renderable: unknown[] }}
   */
  function splitPageAtUserTurn(records) {
    const allowMidRunContinuation =
      (historyTurnSegment !== null && historyTurnSegment.includesTurnOpen !== true) ||
      records.length >= OLDER_RENDER_STEP;
    return splitHistoryPageAtUserTurn(records, { allowMidRunContinuation });
  }

  /**
   * @param {{ partIndex: number, partCount: number, includesTurnOpen: boolean } | null} segment
   */
  function setHistoryTurnSegment(segment) {
    if (
      !segment ||
      typeof segment !== 'object' ||
      !Number.isFinite(segment.partIndex) ||
      !Number.isFinite(segment.partCount)
    ) {
      historyTurnSegment = null;
      return;
    }
    historyTurnSegment = {
      partIndex: Math.max(1, Math.floor(Number(segment.partIndex))),
      partCount: Math.max(1, Math.floor(Number(segment.partCount))),
      includesTurnOpen: segment.includesTurnOpen === true,
    };
  }

  function finishOlderHistory() {
    // Nothing older is left, so the turn opening is on screen: the top reads as the
    // start of the history, not as a mid-turn segment.
    if (historyTurnSegment && historyTurnSegment.includesTurnOpen !== true) {
      historyTurnSegment = { ...historyTurnSegment, includesTurnOpen: true };
      if (chat && typeof chat === 'object') chat._sdkHistoryTurnSegment = historyTurnSegment;
    }
    disconnectHistoryTopObserver();
    renderHistoryTopState('start');
  }

  /**
   * The error state is only ever rendered while a page was owed, so a cleared `hasOlderHistory`
   * means the paging state was lost (e.g. the view got disarmed mid-flight), not that history
   * ended. Re-arm before retrying; a genuinely exhausted log answers with an empty page and the
   * sentinel settles on `start`.
   */
  function retryOlderHistoryPage() {
    if (rv.isLoadingOlderHistory) return undefined;
    const canFetch = typeof hooks.loadOlderHistory === 'function';
    if (!rv.hasOlderHistory && rv.bufferedOlderRecords.length === 0 && canFetch) rv.hasOlderHistory = true;
    return loadOlderHistoryPage();
  }

  /**
   * Mounts the newest step of `records`; the older rest goes back to the local cache, which is
   * always used up before the next page is fetched.
   *
   * @param {unknown[]} records
   * @returns {unknown[]} the records handed to the stream
   */
  function prependNewestStep(records) {
    const { rest, render } = takeNewestHistoryRenderStep(records, OLDER_RENDER_STEP);
    prependHistoryRecordsImpl(render);
    if (rest.length > 0) {
      // Rows buffered for the previous turn are older than the rest: one ordered cache.
      prependHistoryOlderLocal(chat, mergeParkedHistoryRecords(rv.bufferedOlderRecords, rest));
      rv.bufferedOlderRecords = [];
      rv.hasOlderHistory = true;
    }
    return render;
  }

  /** Parked and evicted records: free to show. The server is asked once they are used up. */
  function takeLocalOlderPage() {
    const { records } = takeOlderHistoryPageFromLocalCache(chat, OLDER_RENDER_STEP * 2);
    rememberHistoryWindowStart(chat, records);
    return { records, hasOlder: true };
  }

  async function loadOlderHistoryPage() {
    if (rv.isLoadingOlderHistory) return;
    if (!rv.hasOlderHistory && rv.bufferedOlderRecords.length === 0) return;
    const armToken = rv.historyArmToken;
    // Nothing can supply older pages — that is an exhausted history, not a failure.
    const hasLocal = getHistoryOlderLocal(chat).length > 0;
    if (rv.hasOlderHistory && !hasLocal && typeof hooks.loadOlderHistory !== 'function') {
      rv.hasOlderHistory = false;
      if (rv.bufferedOlderRecords.length === 0) {
        finishOlderHistory();
        return;
      }
    }
    rv.isLoadingOlderHistory = true;
    renderHistoryTopState('loading');
    const restoreBuffer = rv.bufferedOlderRecords;
    const restoreHasOlder = rv.hasOlderHistory;
    let retryRecords = restoreBuffer;
    try {
      let fetched = [];
      if (rv.hasOlderHistory) {
        const page = hasLocal ? takeLocalOlderPage() : await hooks.loadOlderHistory();
        if (armToken !== rv.historyArmToken) return;
        if (!page) {
          renderHistoryTopState('error');
          return;
        }
        fetched = Array.isArray(page.records) ? page.records : [];
        rv.hasOlderHistory = page.hasOlder === true;
      }

      // Ordered merge: cards evicted while following can be newer than the buffered rows.
      const batch = mergeParkedHistoryRecords(fetched, rv.bufferedOlderRecords);
      retryRecords = batch;
      rv.bufferedOlderRecords = [];
      if (rv.hasOlderHistory) {
        const split = splitPageAtUserTurn(batch);
        rv.bufferedOlderRecords = split.buffered;
        const rendered = prependNewestStep(split.renderable);
        if (
          historyTurnSegment &&
          rendered.length > 0 &&
          isUserTurnBoundaryRecord(rendered[0])
        ) {
          historyTurnSegment = { ...historyTurnSegment, includesTurnOpen: true };
          if (chat && typeof chat === 'object') chat._sdkHistoryTurnSegment = historyTurnSegment;
        }
      } else {
        prependNewestStep(batch);
      }

      if (rv.hasOlderHistory || rv.bufferedOlderRecords.length > 0) {
        renderHistoryTopState('idle');
        rv.isLoadingOlderHistory = false;
        refreshHistoryTopObserver();
        return;
      }
      finishOlderHistory();
    } catch (err) {
      appLogger.log('sdk-rich-history', 'older history page failed', {
        error: String(err?.message || err),
        stack: String(err?.stack || '').slice(0, 900),
      });
      if (armToken !== rv.historyArmToken) return;
      // Keep the fetched page too: its cursor may already have moved past it, and
      // dropping freshly buffered records here would make the retry skip that page.
      rv.bufferedOlderRecords = retryRecords;
      rv.hasOlderHistory = restoreHasOlder;
      renderHistoryTopState('error');
    } finally {
      rv.isLoadingOlderHistory = false;
    }
  }
}

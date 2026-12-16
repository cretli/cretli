import * as api from '../core/api/index.js';
import { t } from '../i18n/index.js';
import {
  canStartServerRestart,
  evaluateRestartHealth,
  isServerRestartPhaseActive,
  isServerRestartTimedOut,
  shouldSuppressDisconnectUi,
} from './serverRestartState.js';
import { crConfirm } from '../lib/crDialogs.js';
import { cretliApiFetch } from '../lib/cretliApiRequest.js';
import '../components/ui/cr-dialog.js';
import '../components/ui/cr-bar-button.js';

export const SERVER_RESTART_READY_EVENT = 'cretli-server-restart-ready';

const STORAGE_KEY = 'cretli-server-restart';
const POLL_INTERVAL_MS = 1000;
const POLL_TIMEOUT_MS = 90000;
/** A fast restart waits the grace window before the server even goes down; allow boot time on top. */
const FAST_RESTART_BOOT_MARGIN_MS = 60000;

/** Show the live chat snapshot before a restart requested from the UI. */
async function chooseRestartMode(initialMode) {
  let chats = [];
  try {
    const response = await cretliApiFetch('/api/dev-actions/restart-chats', { cache: 'no-store' });
    if (!response.ok) throw new Error('preview_unavailable');
    chats = (await response.json()).chats || [];
  } catch {
    finishWithError(t('serverRestart.previewFailed'));
    return null;
  }
  return new Promise((resolve) => {
    const dialog = /** @type {any} */ (document.createElement('cr-dialog'));
    dialog.heading = t('serverRestart.chooseTitle');
    const description = document.createElement('p');
    description.textContent = t('serverRestart.chooseHint');
    dialog.appendChild(description);
    const list = document.createElement('ul');
    for (const chat of chats) {
      const item = document.createElement('li');
      const state = chat.waitingForInput ? t('serverRestart.waitingForAnswer')
        : chat.canInterrupt && chat.canResume ? t('serverRestart.willResume') : t('serverRestart.noAutoResume');
      item.textContent = `${chat.title} (${chat.harness}) — ${state}`;
      list.appendChild(item);
    }
    if (!chats.length) {
      const empty = document.createElement('p');
      empty.textContent = t('serverRestart.noRunningChats');
      dialog.appendChild(empty);
    } else dialog.appendChild(list);
    const status = document.createElement('p');
    dialog.appendChild(status);
    let finished = false;
    let waiting = false;
    let timer = null;
    const done = (mode) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      dialog.remove();
      resolve(mode);
    };
    const button = (label, action, variant) => {
      const el = /** @type {any} */ (document.createElement('cr-bar-button'));
      el.slot = 'actions';
      el.textContent = t(label);
      if (variant) el.variant = variant;
      el.addEventListener('click', action);
      dialog.appendChild(el);
    };
    button('common.cancel', () => done(null));
    button('serverRestart.waitForChats', () => {
      if (waiting) return;
      waiting = true;
      status.textContent = t('serverRestart.waitingForChats');
      const poll = async () => {
        if (finished) return;
        try {
          const response = await cretliApiFetch('/api/dev-actions/restart-chats', { cache: 'no-store' });
          const live = (await response.json()).chats || [];
          if (live.length === 0) return done('drain');
        } catch { status.textContent = t('serverRestart.previewUnavailable'); }
        timer = setTimeout(poll, 2000);
      };
      void poll();
    });
    button('serverRestart.interruptAndResume', () => done('fast'), 'primary');
    dialog.addEventListener('cr-dialog-close', () => done(null));
    document.body.appendChild(dialog);
    dialog.open = true;
    if (initialMode === 'fast') status.textContent = t('serverRestart.fastSelectedHint');
  });
}

/** @param {{ timeoutMs?: number } | null | undefined} flow */
function pollTimeoutFor(flow) {
  return Number.isFinite(flow?.timeoutMs) ? Math.max(POLL_TIMEOUT_MS, flow.timeoutMs) : POLL_TIMEOUT_MS;
}
const STABLE_PROBE_COUNT = 2;
const RECOVERING_TRANSITION_MS = 1200;
const SUCCESS_AUTO_DISMISS_MS = 1800;
const RECOVERING_WATCHDOG_MS = 5000;
const RECOVERING_DISMISSIBLE_MS = 2500;
/** A restart this page only observed (agent, operator, systemd) may also wait out the supervisor stop timeout. */
const OBSERVED_RESTART_TIMEOUT_MS = 150000;
/** The success card stays longer when the new instance is still loading its data. */
const SUCCESS_BOOTING_DISMISS_MS = 4500;

let initialized = false;
let state = null;
let pollTimerId = null;
let successTransitionTimerId = null;
let recoveringWatchdogTimerId = null;
let stableToken = '';
let stableProbeCount = 0;
let suppressDisconnectUiUntil = 0;
let pollGeneration = 0;
let restartFlowFinished = false;
let modalHidden = false;
let recoveringDismissFallbackTimerId = null;
let visibilityListenerBound = false;
let modalWatchdogIntervalId = null;
let recoveringBackendPollTimerId = null;
/** Last boot phase name of the new instance while it reported `booting`, '' once ready. */
let newInstanceBootPhase = '';
let elapsedTimerId = null;

function emitRestartStatus() {
  window.dispatchEvent(new CustomEvent('cretli-server-restart-status', {
    detail: { active: isServerRestartActive(), hidden: state?.modalHidden === true },
  }));
}

function updateElapsedTime() {
  const el = document.getElementById('restart-server-loading-elapsed');
  if (el) el.textContent = state && isServerRestartActive()
    ? t('serverRestart.elapsed', { seconds: elapsedSeconds() }) : '';
}

function startElapsedTimer() {
  updateElapsedTime();
  if (elapsedTimerId == null) elapsedTimerId = setInterval(updateElapsedTime, 1000);
}

function stopElapsedTimer() {
  clearInterval(elapsedTimerId);
  elapsedTimerId = null;
  updateElapsedTime();
}

/** @param {string} phase */
function bootPhaseLabel(phase) {
  const name = String(phase || '');
  if (/history|conversation/.test(name)) return t('serverRestart.bootPhaseHistory');
  if (/delegation|watcher|todo/.test(name)) return t('serverRestart.bootPhaseDelegations');
  return t('serverRestart.bootPhaseData');
}

/** @param {any} health */
function noteNewInstanceLifecycle(health) {
  const lifecycle = health?.lifecycle;
  newInstanceBootPhase = lifecycle?.state === 'booting' ? String(lifecycle.phase || 'boot') : '';
}

function elapsedSeconds() {
  const startedAt = Number(state?.startedAt);
  return String(Number.isFinite(startedAt) ? Math.max(0, Math.round((Date.now() - startedAt) / 1000)) : 0);
}

/**
 * Live hint while waiting: what the server is doing and for how long, so the wait is explained.
 * @param {'stopping' | 'starting' | 'newInstance'} stage
 */
function updateWaitingHint(stage) {
  if (!isPollingPhase() || restartFlowFinished || !isRestartLoadingModalVisible()) return;
  const hintEl = document.getElementById('restart-server-loading-hint');
  if (!hintEl) return;
  const key = stage === 'stopping' ? 'serverRestart.hintStopping'
    : stage === 'newInstance' ? 'serverRestart.hintNewInstance'
      : 'serverRestart.hintStarting';
  hintEl.textContent = t(key, { seconds: elapsedSeconds() });
}

function readStoredState() {
  if (typeof sessionStorage === 'undefined') return null;
  try {
    const parsed = JSON.parse(sessionStorage.getItem(STORAGE_KEY) || 'null');
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.previousToken !== 'string' || !parsed.previousToken) return null;
    if (!Number.isFinite(parsed.startedAt)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function storeState() {
  if (typeof sessionStorage === 'undefined') return;
  try {
    if (!state) {
      sessionStorage.removeItem(STORAGE_KEY);
      return;
    }
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Restart flow can continue without sessionStorage persistence after reload.
  }
}

function bumpPollGeneration() {
  pollGeneration += 1;
  return pollGeneration;
}

function resetRestartFlowFlags() {
  restartFlowFinished = false;
  modalHidden = false;
}

function isPollingPhase() {
  if (!state) return false;
  return state.phase === 'requesting' || state.phase === 'waiting';
}

function setModalContent({ title, hint, loading }) {
  const modal = document.getElementById('restart-server-loading-modal');
  const titleEl = document.getElementById('restart-server-loading-text');
  const hintEl = document.getElementById('restart-server-loading-hint');
  const spinnerEl = modal?.querySelector('.restart-server-loading-spinner');
  const closeBtn = document.getElementById('restart-server-loading-close');
  if (!modal || !titleEl || !hintEl) return;
  titleEl.textContent = title;
  hintEl.textContent = hint;
  if (spinnerEl) spinnerEl.style.display = loading ? '' : 'none';
  if (closeBtn) closeBtn.style.display = 'inline-block';
  modal.hidden = modalHidden;
  updateElapsedTime();
}

function showWaitingModal() {
  setModalContent({
    title: t('serverRestart.restarting'),
    hint: t('serverRestart.waitingHint'),
    loading: true,
  });
}

function clearPollTimer() {
  if (pollTimerId == null) return;
  clearTimeout(pollTimerId);
  pollTimerId = null;
}

function clearRecoveringBackendPollTimer() {
  if (recoveringBackendPollTimerId == null) return;
  clearTimeout(recoveringBackendPollTimerId);
  recoveringBackendPollTimerId = null;
}

function clearSuccessTransitionTimers() {
  if (successTransitionTimerId != null) {
    clearTimeout(successTransitionTimerId);
    successTransitionTimerId = null;
  }
  if (recoveringWatchdogTimerId != null) {
    clearTimeout(recoveringWatchdogTimerId);
    recoveringWatchdogTimerId = null;
  }
  if (recoveringDismissFallbackTimerId != null) {
    clearTimeout(recoveringDismissFallbackTimerId);
    recoveringDismissFallbackTimerId = null;
  }
}

function stopModalWatchdog() {
  if (modalWatchdogIntervalId == null) return;
  clearInterval(modalWatchdogIntervalId);
  modalWatchdogIntervalId = null;
}

function startModalWatchdog() {
  if (modalWatchdogIntervalId != null) return;
  modalWatchdogIntervalId = setInterval(() => {
    if (!isRestartLoadingModalVisible()) {
      stopModalWatchdog();
      return;
    }
    if (restartFlowFinished) {
      forceDismissRestartModalIfVisible();
      stopModalWatchdog();
      return;
    }
    if (state?.phase === 'recovering') {
      ensureRecoveringCompletionScheduled();
      const recoveringSince = Number(state.recoveringSince);
      const elapsed = Number.isFinite(recoveringSince) ? Date.now() - recoveringSince : RECOVERING_WATCHDOG_MS;
      if (elapsed >= RECOVERING_TRANSITION_MS) {
        completeRecoveringUi();
      }
      return;
    }
    forceDismissRestartModalIfVisible();
    stopModalWatchdog();
  }, 1000);
}

function isRestartLoadingModalVisible() {
  const modal = document.getElementById('restart-server-loading-modal');
  return !!modal && modal.hidden !== true;
}

function forceDismissRestartModalIfVisible() {
  if (!isRestartLoadingModalVisible()) return;
  dismissRestartModal();
}

function dismissRestartModal() {
  clearPollTimer();
  clearSuccessTransitionTimers();
  clearRecoveringBackendPollTimer();
  stopModalWatchdog();
  bumpPollGeneration();
  state = null;
  modalHidden = false;
  stableToken = '';
  stableProbeCount = 0;
  resetRestartFlowFlags();
  storeState();
  stopElapsedTimer();
  emitRestartStatus();
  const modal = document.getElementById('restart-server-loading-modal');
  if (modal) modal.hidden = true;
}

function closeModal() {
  if (restartFlowFinished) {
    dismissRestartModal();
    return;
  }
  if (isServerRestartActive()) {
    modalHidden = true;
    state.modalHidden = true;
    storeState();
    const modal = document.getElementById('restart-server-loading-modal');
    if (modal) modal.hidden = true;
    emitRestartStatus();
    return;
  }
  dismissRestartModal();
}

function showRecoveryCompleteModal() {
  state = null;
  storeState();
  restartFlowFinished = true;
  modalHidden = false;
  stopElapsedTimer();
  emitRestartStatus();
  setModalContent({
    title: t('serverRestart.restoredTitle'),
    hint: newInstanceBootPhase
      ? t('serverRestart.bootingHint', { phase: bootPhaseLabel(newInstanceBootPhase) })
      : t('serverRestart.restoredHint'),
    loading: false,
  });
}

function scheduleAutoDismissSuccessModal() {
  clearSuccessTransitionTimers();
  const delayMs = newInstanceBootPhase ? SUCCESS_BOOTING_DISMISS_MS : SUCCESS_AUTO_DISMISS_MS;
  newInstanceBootPhase = '';
  successTransitionTimerId = setTimeout(() => {
    successTransitionTimerId = null;
    closeModal();
  }, delayMs);
}

function completeRecoveringUi() {
  if (restartFlowFinished) {
    forceDismissRestartModalIfVisible();
    return;
  }
  clearPollTimer();
  clearSuccessTransitionTimers();
  clearRecoveringBackendPollTimer();
  stopModalWatchdog();
  bumpPollGeneration();
  showRecoveryCompleteModal();
  scheduleAutoDismissSuccessModal();
}

function enableRecoveringDismissFallback() {
  recoveringDismissFallbackTimerId = null;
  if (restartFlowFinished) {
    forceDismissRestartModalIfVisible();
    return;
  }
  if (state?.phase !== 'recovering') return;
  setModalContent({
    title: t('serverRestart.recoveringTitle'),
    hint: t('serverRestart.recoveringDismissHint'),
    loading: false,
  });
}

function ensureRecoveringCompletionScheduled() {
  if (state?.phase !== 'recovering' || restartFlowFinished) return;
  if (successTransitionTimerId != null || recoveringWatchdogTimerId != null) return;
  scheduleRecoveringCompletionTimers();
}

function scheduleRecoveringBackendPoll(delayMs = 500) {
  if (state?.phase !== 'recovering' || restartFlowFinished) return;
  clearRecoveringBackendPollTimer();
  recoveringBackendPollTimerId = setTimeout(() => {
    recoveringBackendPollTimerId = null;
    pollRecoveringBackend();
  }, delayMs);
}

function pollRecoveringBackend() {
  if (state?.phase !== 'recovering' || restartFlowFinished) return;
  api.getServerHealth().then((health) => {
    if (state?.phase !== 'recovering' || restartFlowFinished) return;
    if (!health?.ok) {
      scheduleRecoveringBackendPoll(1000);
      return;
    }
    noteNewInstanceLifecycle(health);
    completeRecoveringUi();
  }).catch(() => {
    if (state?.phase !== 'recovering' || restartFlowFinished) return;
    scheduleRecoveringBackendPoll(1000);
  });
}

function scheduleRecoveringCompletionTimers() {
  clearSuccessTransitionTimers();
  successTransitionTimerId = setTimeout(() => {
    successTransitionTimerId = null;
    completeRecoveringUi();
  }, RECOVERING_TRANSITION_MS);
  recoveringWatchdogTimerId = setTimeout(() => {
    recoveringWatchdogTimerId = null;
    completeRecoveringUi();
  }, RECOVERING_WATCHDOG_MS);
  recoveringDismissFallbackTimerId = setTimeout(() => {
    enableRecoveringDismissFallback();
  }, RECOVERING_DISMISSIBLE_MS);
}

function startRecoveringPhase(serverInstanceToken) {
  if (!state || restartFlowFinished) return;
  if (state.phase === 'recovering') {
    ensureRecoveringCompletionScheduled();
    scheduleRecoveringBackendPoll(0);
    startModalWatchdog();
    return;
  }
  bumpPollGeneration();
  clearPollTimer();
  const detail = {
    serverInstanceToken,
    restartRequestId: state.restartRequestId || '',
    source: state.source || 'unknown',
  };
  state = {
    ...state,
    phase: 'recovering',
    recoveringSince: Date.now(),
  };
  suppressDisconnectUiUntil = Date.now() + 10000;
  storeState();
  emitRestartStatus();
  setModalContent({
    title: t('serverRestart.recoveringTitle'),
    hint: t('serverRestart.recoveringHint'),
    loading: true,
  });
  startModalWatchdog();
  scheduleRecoveringCompletionTimers();
  scheduleRecoveringBackendPoll(0);
  try {
    window.dispatchEvent(new CustomEvent(SERVER_RESTART_READY_EVENT, { detail }));
  } catch (err) {
    console.warn('[server-restart] recovery event handler failed', err);
  }
  if (restartFlowFinished) {
    forceDismissRestartModalIfVisible();
    return;
  }
  ensureRecoveringCompletionScheduled();
}

function finishWithError(message) {
  bumpPollGeneration();
  clearPollTimer();
  clearSuccessTransitionTimers();
  state = null;
  stableToken = '';
  stableProbeCount = 0;
  restartFlowFinished = false;
  modalHidden = false;
  storeState();
  stopElapsedTimer();
  emitRestartStatus();
  setModalContent({
    title: t('serverRestart.failedTitle'),
    hint: message || t('serverRestart.failedHint'),
    loading: false,
  });
}

function finishSuccessfully(serverInstanceToken) {
  if (!isPollingPhase() || restartFlowFinished) return;
  startRecoveringPhase(serverInstanceToken);
}

function schedulePoll(delayMs = POLL_INTERVAL_MS) {
  if (!isPollingPhase() || restartFlowFinished) return;
  clearPollTimer();
  pollTimerId = setTimeout(() => {
    pollTimerId = null;
    poll();
  }, delayMs);
}

function poll() {
  if (!isPollingPhase() || restartFlowFinished) return;
  if (isServerRestartTimedOut({
    startedAt: state.startedAt,
    timeoutMs: pollTimeoutFor(state),
  })) {
    finishWithError(t('serverRestart.timeout'));
    return;
  }
  const generation = pollGeneration;
  api.getServerHealth().then((health) => {
    if (generation !== pollGeneration || !isPollingPhase() || restartFlowFinished) return;
    const result = evaluateRestartHealth({
      health,
      previousToken: state.previousToken,
      stableToken,
      stableProbeCount,
      requiredStableProbes: STABLE_PROBE_COUNT,
    });
    stableToken = result.stableToken;
    stableProbeCount = result.stableProbeCount;
    if (result.status === 'waiting') {
      // A reply from the old instance means it is still finishing its work; no reply means the
      // old one is gone and the new one is not listening yet.
      updateWaitingHint(health?.ok ? 'stopping' : 'starting');
      schedulePoll();
      return;
    }
    noteNewInstanceLifecycle(health);
    if (result.status === 'stabilizing') {
      updateWaitingHint('newInstance');
      schedulePoll(750);
      return;
    }
    finishSuccessfully(result.stableToken);
  }).catch(() => {
    if (generation !== pollGeneration || !isPollingPhase() || restartFlowFinished) return;
    stableToken = '';
    stableProbeCount = 0;
    updateWaitingHint('starting');
    schedulePoll();
  });
}

/**
 * Called when chat/tasks confirm live connections after a coordinated server restart.
 */
export function notifyServerRestartRecoveryComplete() {
  if (restartFlowFinished) {
    forceDismissRestartModalIfVisible();
    return;
  }
  if (state?.phase !== 'recovering') {
    if (isRestartLoadingModalVisible()) {
      completeRecoveringUi();
    }
    return;
  }
  completeRecoveringUi();
}

/**
 * Best-effort recovery kick when backend responds but restart state was lost (e.g. HMR).
 */
export function kickServerRestartRecoveryIfStuck() {
  if (!isRestartLoadingModalVisible()) return;
  if (restartFlowFinished) {
    forceDismissRestartModalIfVisible();
    return;
  }
  if (state?.phase === 'recovering') {
    completeRecoveringUi();
    return;
  }
  forceDismissRestartModalIfVisible();
}

function bindRecoveringVisibilityHandler() {
  if (visibilityListenerBound || typeof document === 'undefined') return;
  visibilityListenerBound = true;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    if (restartFlowFinished) {
      forceDismissRestartModalIfVisible();
      return;
    }
    if (state?.phase !== 'recovering') return;
    const recoveringSince = Number(state.recoveringSince);
    const elapsed = Number.isFinite(recoveringSince) ? Date.now() - recoveringSince : RECOVERING_TRANSITION_MS;
    if (elapsed < RECOVERING_TRANSITION_MS) return;
    completeRecoveringUi();
  });
}

export function isServerRestartActive() {
  return isServerRestartPhaseActive(state?.phase);
}

export function shouldSuppressServerDisconnectUi() {
  return shouldSuppressDisconnectUi({
    phase: state?.phase,
    suppressUntil: suppressDisconnectUiUntil,
  });
}

export async function restartServer({ source = 'manual', mode = 'drain' } = {}) {
  initServerRestartCoordinator();
  if (source !== 'server') {
    const chosen = await chooseRestartMode(mode);
    if (!chosen) return { ok: false, cancelled: true };
    mode = chosen;
  }
  if (!canStartServerRestart(state?.phase)) {
    showWaitingModal();
    return { ok: false, busy: true, error: t('serverRestart.busy') };
  }
  bumpPollGeneration();
  clearSuccessTransitionTimers();
  resetRestartFlowFlags();
  stableToken = '';
  stableProbeCount = 0;
  state = {
    phase: 'requesting',
    source,
    previousToken: '',
    restartRequestId: '',
    startedAt: Date.now(),
  };
  startElapsedTimer();
  emitRestartStatus();
  // Closing the modal or a recovery kick can reset `state` while a request is
  // in flight; this flow then stops instead of writing into a newer (or null) state.
  const flow = state;
  const abandoned = () => state !== flow;
  showWaitingModal();
  let settings;
  try {
    settings = await api.getSettings();
  } catch {
    if (abandoned()) return { ok: false, abandoned: true };
    finishWithError(t('serverRestart.settingsUnavailable'));
    return { ok: false, error: t('serverRestart.settingsUnavailable') };
  }
  if (abandoned()) return { ok: false, abandoned: true };
  if (settings?.canRestartServer === false) {
    finishWithError(t('serverRestart.disabledHint'));
    return { ok: false, error: t('serverRestart.disabledHint') };
  }
  const previousToken = typeof settings?.serverInstanceToken === 'string'
    ? settings.serverInstanceToken.trim()
    : '';
  if (!settings?.ok || !previousToken) {
    finishWithError(t('serverRestart.missingInstanceId'));
    return { ok: false, error: t('serverRestart.missingInstanceId') };
  }
  flow.previousToken = previousToken;
  if (mode === 'fast') {
    const grace = Number(settings?.restartGraceMs);
    flow.timeoutMs = (Number.isFinite(grace) ? grace : 75000) + FAST_RESTART_BOOT_MARGIN_MS;
  }
  storeState();
  let response;
  try {
    response = await api.postDevAction('restart-server', { mode });
  } catch {
    if (abandoned()) return { ok: true, uncertain: true, abandoned: true };
    flow.phase = 'waiting';
    storeState();
    schedulePoll(500);
    return { ok: true, uncertain: true };
  }
  if (abandoned()) return response || { ok: false, abandoned: true };
  // The restart gate refuses a restart while delegations are active. Ask once
  // and retry with `force`: the shutdown flush then records every active job
  // as `interrupted` / `server_restart` (retryable once), not stop-only.
  const delegationCount = Number(response?.activeDelegations) || 0;
  const awaitingCount = Number(response?.awaitingHumanChats) || 0;
  if (response?.ok === false && response.canForce === true && (delegationCount > 0 || awaitingCount > 0)) {
    // Chats waiting for an answer lose their open question on restart; say so next to the delegations.
    const lines = [
      delegationCount > 0 ? t('serverRestart.activeDelegationsConfirm', { count: String(delegationCount) }) : '',
      awaitingCount > 0 ? t('serverRestart.awaitingHumanConfirm', { count: String(awaitingCount) }) : '',
    ].filter(Boolean);
    const confirmed = await crConfirm(lines.join('\n\n'), { danger: true });
    if (!confirmed) {
      finishWithError(response?.error || t('serverRestart.rejected'));
      return response;
    }
    try {
      response = await api.postDevAction('restart-server', { force: true, mode });
    } catch {
      if (abandoned()) return { ok: true, uncertain: true, abandoned: true };
      flow.phase = 'waiting';
      storeState();
      schedulePoll(500);
      return { ok: true, uncertain: true };
    }
  }
  if (abandoned()) return response || { ok: false, abandoned: true };
  if (!response?.ok) {
    finishWithError(response?.error || t('serverRestart.rejected'));
    return response || { ok: false };
  }
  flow.phase = 'waiting';
  flow.previousToken = response.previousServerInstanceToken || previousToken;
  flow.restartRequestId = response.restartRequestId || '';
  storeState();
  schedulePoll(500);
  return response;
}

/**
 * A restart this page did not request (agent tool, another device, operator, systemd): the
 * stopping server announced itself, so show the same status card and wait for the next instance.
 * @param {{ serverInstanceToken?: string, planned?: boolean }} detail
 */
export function observeServerRestart(detail = {}) {
  const previousToken = String(detail?.serverInstanceToken || '').trim();
  if (!previousToken || !canStartServerRestart(state?.phase)) return false;
  bumpPollGeneration();
  clearSuccessTransitionTimers();
  resetRestartFlowFlags();
  stableToken = '';
  stableProbeCount = 0;
  newInstanceBootPhase = '';
  state = {
    phase: 'waiting',
    source: 'server',
    previousToken,
    restartRequestId: '',
    startedAt: Date.now(),
    timeoutMs: OBSERVED_RESTART_TIMEOUT_MS,
  };
  startElapsedTimer();
  emitRestartStatus();
  storeState();
  setModalContent({
    title: t('serverRestart.restarting'),
    hint: t('serverRestart.hintStopping', { seconds: '0' }),
    loading: true,
  });
  schedulePoll(1000);
  return true;
}

export function initServerRestartCoordinator() {
  if (initialized) return;
  initialized = true;
  bindRecoveringVisibilityHandler();
  window.addEventListener('cretli-server-lifecycle', (event) => {
    const detail = /** @type {CustomEvent} */ (event).detail;
    if (detail?.state === 'stopping') observeServerRestart(detail);
  });
  const closeBtn = document.getElementById('restart-server-loading-close');
  if (closeBtn) closeBtn.addEventListener('click', closeModal);
  const modal = document.getElementById('restart-server-loading-modal');
  const backdrop = modal?.querySelector('.chat-settings-backdrop');
  if (backdrop) backdrop.addEventListener('click', closeModal);
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !isRestartLoadingModalVisible()) return;
    event.preventDefault();
    closeModal();
  });
  const stored = readStoredState();
  if (!stored) return;
  modalHidden = stored.modalHidden === true;
  if (isServerRestartTimedOut({
    startedAt: stored.startedAt,
    timeoutMs: pollTimeoutFor(stored),
  })) {
    state = null;
    storeState();
    return;
  }
  if (stored.phase === 'recovering') {
    restartFlowFinished = false;
    state = {
      ...stored,
      phase: 'recovering',
      recoveringSince: Number.isFinite(stored.recoveringSince) ? stored.recoveringSince : Date.now(),
    };
    startElapsedTimer();
    emitRestartStatus();
    startModalWatchdog();
    completeRecoveringUi();
    if (isRestartLoadingModalVisible()) {
      ensureRecoveringCompletionScheduled();
      scheduleRecoveringBackendPoll(0);
    }
    return;
  }
  bumpPollGeneration();
  resetRestartFlowFlags();
  modalHidden = stored.modalHidden === true;
  state = { ...stored, phase: 'waiting' };
  startElapsedTimer();
  emitRestartStatus();
  showWaitingModal();
  schedulePoll(100);
}

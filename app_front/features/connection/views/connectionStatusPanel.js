/**
 * Connection status dialog opened from the header status dot.
 * Shows live WebSocket state, server reachability, and optional server logs.
 */

import * as api from '../../../core/api/index.js';
import { restartServer } from '../../../app/serverRestartCoordinator.js';
import { getConnectionSnapshot, setStatusIndicatorClickHandler } from '../connectionStatus.js';
import { stripAnsi } from '../../chat/chatTitleParsing.js';
import { formatServerUptime } from '../../../lib/format-server-uptime.js';
import { getCurrentLang, t } from '../../../i18n/index.js';
import { cretliApiFetch } from '../../../lib/cretliApiRequest.js';
import { findTerminal, terminalState } from '../../terminal/state/terminalStore.js';
import {
  BUSY_CAUSE,
  HEALTH_TIMEOUT_MS,
  HEALTH_RECHECK_MS,
  SERVER_STATE,
  createHealthPoller,
  createHealthSession,
  isAnsweringState,
  probeServerHealth,
  resolveTerminalRowStatus,
} from '../serverHealthState.js';
import '../../../components/ui/cr-bar-button.js';
import '../../../components/ui/cr-dialog.js';

let dialogEl = null;
let serverLogWs = null;
/** Health data of the current opening only. */
const session = createHealthSession();
/** The backend-code flag currently on screen, so polling does not refetch the count. */
let shownBackendStale = false;
let lastCanRestartServer = true;
/** Guards the backend-count fetch against an out-of-order response. */
let backendCodeRowGeneration = 0;
let liveTimerId = null;
let nextHealthCheckAt = 0;
let reloadPending = false;

function getServerLogWsUrl() {
  const protocol = typeof location !== 'undefined' && location.protocol === 'https:' ? 'wss:' : 'ws:';
  const host = typeof location !== 'undefined' ? location.host : '';
  return `${protocol}//${host}/ws-server-logs`;
}

function statusLabel(status) {
  const labels = {
    connected: t('connection.connected'),
    disconnected: t('connection.disconnected'),
    connecting: t('connection.connecting'),
    reconnecting: t('connection.reconnecting'),
    notOpened: t('connectionStatus.terminalNotOpened'),
  };
  return labels[status] || t('connectionStatus.unknown');
}

function statusTone(status) {
  if (status === 'notOpened') return '';
  if (status === 'connected') return 'ok';
  if (status === 'connecting' || status === 'reconnecting') return 'warn';
  return 'err';
}

function setRowValue(id, text, tone = '') {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = text || t('connectionStatus.unknown');
  if (tone) el.setAttribute('data-tone', tone);
  else el.removeAttribute('data-tone');
}

function applyDialogCopy() {
  if (!dialogEl) return;
  dialogEl.heading = t('connectionStatus.title');
}

function renderConnectionRows() {
  const snapshot = getConnectionSnapshot();
  const terminalStatus = resolveTerminalRowStatus(findTerminal(terminalState.activeId), snapshot.terminalStatus);
  setRowValue('connection-status-terminal', statusLabel(terminalStatus), statusTone(terminalStatus));
  setRowValue('connection-status-chat', statusLabel(snapshot.chatStatus), statusTone(snapshot.chatStatus));
}

function renderOriginRow() {
  const origin = typeof location !== 'undefined' ? location.origin : '';
  setRowValue('connection-status-origin', origin);
}

function renderLanRow(lanUrl) {
  const row = document.getElementById('connection-status-lan-row');
  const hasLan = typeof lanUrl === 'string' && lanUrl.trim() !== '';
  if (row) row.hidden = !hasLan;
  if (!hasLan) return;
  setRowValue('connection-status-lan', lanUrl.trim());
}

function formatSeconds(ms) {
  return new Intl.NumberFormat(getCurrentLang(), { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(ms / 1000);
}

function serverStateLabel(probe) {
  const time = t('connectionStatus.responseTime', { ms: probe.durationMs });
  if (probe.state === SERVER_STATE.starting) {
    const label = probe.phase
      ? t('connectionStatus.serverStartingPhase', { phase: probe.phase })
      : t('connectionStatus.serverStarting');
    return `${label} · ${time}`;
  }
  if (probe.state === SERVER_STATE.stopping) return `${t('connectionStatus.serverStopping')} · ${time}`;
  // The answer time moves to the hint here: next to the stall it reads as a contradiction.
  if (probe.cause === BUSY_CAUSE.stalls) {
    return t('connectionStatus.serverStalling', { seconds: formatSeconds(probe.lagMs) });
  }
  if (probe.state === SERVER_STATE.busy) return `${t('connectionStatus.serverBusy')} · ${time}`;
  if (probe.state === SERVER_STATE.available) return `${t('connectionStatus.serverOk')} · ${time}`;
  if (probe.state === SERVER_STATE.notResponding) {
    return t('connectionStatus.serverNotResponding', { seconds: Math.round(HEALTH_TIMEOUT_MS / 1000) });
  }
  return t('connectionStatus.serverDown');
}

function serverStateTone(state) {
  if (state === SERVER_STATE.available) return 'ok';
  if (state === SERVER_STATE.unreachable) return 'err';
  return 'warn';
}

/** Draws the Server row from the last probe; failures add the last answer's age. */
function renderServerRow() {
  const { probe, answeredAt, silentSinceAt } = session;
  if (!probe) {
    const seconds = Math.max(0, Math.floor((Date.now() - (silentSinceAt || Date.now())) / 1000));
    setRowValue('connection-status-health', `${t('connectionStatus.checking')} · ${t('connectionStatus.silentFor', { seconds })}`, 'warn');
  } else {
    let label = serverStateLabel(probe);
    if (!isAnsweringState(probe.state)) {
      const seconds = Math.max(0, Math.floor((Date.now() - (silentSinceAt || Date.now())) / 1000));
      label = `${label} · ${t('connectionStatus.silentFor', { seconds })}`;
    }
    setRowValue('connection-status-health', label, serverStateTone(probe.state));
  }
  const detail = document.getElementById('connection-status-health-detail');
  if (!detail) return;
  const silent = !probe || !isAnsweringState(probe.state);
  detail.hidden = !silent;
  if (!silent) return;
  const last = answeredAt
    ? t('connectionStatus.lastAnswer', { age: formatServerUptime(answeredAt) })
    : t('connectionStatus.noAnswerYet');
  const retry = nextHealthCheckAt
    ? t('connectionStatus.nextRetry', { seconds: Math.max(0, Math.ceil((nextHealthCheckAt - Date.now()) / 1000)) })
    : t('connectionStatus.retryingNow');
  detail.textContent = `${last} · ${retry}`;
}

/** Uptime as of the last answer, so it does not keep growing while the server is silent. */
function renderUptimeRow() {
  const uptime = formatServerUptime(session.startedAt, session.answeredAt);
  setRowValue('connection-status-uptime', uptime || t('connectionStatus.unknown'));
}

function serverHintText() {
  const { probe } = session;
  if (probe?.state === SERVER_STATE.unreachable) return t('connectionStatus.disconnectedHint');
  if (probe?.cause === BUSY_CAUSE.stalls) {
    return t('connectionStatus.stallingHint', { ms: probe.durationMs });
  }
  return '';
}

function renderServerHint() {
  const hintEl = document.getElementById('connection-status-hint');
  if (!hintEl) return;
  const text = serverHintText();
  hintEl.hidden = !text;
  hintEl.textContent = text;
}

function applyHealthResult(result) {
  if (!dialogEl?.open) {
    healthPoller.stop();
    return;
  }
  session.record(result);
  nextHealthCheckAt = Date.now() + HEALTH_RECHECK_MS;
  if (isAnsweringState(session.probe.state)) renderBackendCodeRow(result.health);
  renderServerRow();
  renderUptimeRow();
  renderServerHint();
}

const healthPoller = createHealthPoller({
  probe: () => {
    nextHealthCheckAt = 0;
    renderServerRow();
    return probeServerHealth((signal) => (
      cretliApiFetch('/api/health', { cache: 'no-store', signal }).then((res) => res.json())
    ));
  },
  onResult: applyHealthResult,
});

/**
 * Discreet backend-code freshness marker: the row shows only when the server says
 * its own sources changed after it started. `unknown` (no measurement) never shows
 * an alarm, and the wording stays honest — a restart *may* be required, because a
 * lazily imported module can still pick the change up.
 *
 * The pre-auth `/api/health` carries the bare flag only; the changed-file count
 * comes from the authorized diagnostics endpoint, fetched solely when the flag is
 * up. A generation counter keeps an older response from overwriting a newer state
 * when the dialog is reopened while a fetch is still in flight.
 *
 * @param {Record<string, unknown> | null} health
 */
function renderBackendCodeRow(health) {
  const row = document.getElementById('connection-status-backend-row');
  if (!row) return;
  const stale = health?.backendCodeStale === true;
  if (stale === shownBackendStale) return;
  shownBackendStale = stale;
  const generation = ++backendCodeRowGeneration;
  if (!stale) {
    row.hidden = true;
    return;
  }
  row.hidden = false;
  setRowValue('connection-status-backend', t('connectionStatus.checking'), 'warn');
  const applyLabel = (label) => {
    if (generation !== backendCodeRowGeneration) return;
    setRowValue('connection-status-backend', label, 'warn');
  };
  api.getServerDiagnosticsSummary()
    .then((diagnostics) => {
      const count = Number(diagnostics?.codeFreshness?.changedCount);
      applyLabel(Number.isFinite(count) && count > 0
        ? t('connectionStatus.backendStale', { count })
        : t('connectionStatus.backendStaleUnknown'));
    })
    .catch(() => applyLabel(t('connectionStatus.backendStaleUnknown')));
}

function renderRestartAvailability(canRestart = lastCanRestartServer) {
  lastCanRestartServer = canRestart !== false;
  const restartBtn = document.getElementById('connection-status-restart');
  if (restartBtn) restartBtn.hidden = !lastCanRestartServer;
  const hintEl = document.getElementById('connection-status-restart-hint');
  if (!hintEl) return;
  hintEl.hidden = lastCanRestartServer;
  hintEl.textContent = lastCanRestartServer ? '' : t('serverRestart.disabledHint');
}

function refreshLiveRows() {
  if (!dialogEl || !dialogEl.open) return;
  applyDialogCopy();
  renderConnectionRows();
}

/** Health and settings render independently, so a slow one never hides the other. */
function refreshPanelData() {
  applyDialogCopy();
  renderConnectionRows();
  renderOriginRow();
  renderServerRow();
  renderUptimeRow();
  renderServerHint();
  // Recount the changed files on every open, not on every health check.
  shownBackendStale = false;
  const backendRow = document.getElementById('connection-status-backend-row');
  if (backendRow) backendRow.hidden = true;
  healthPoller.start();
  api.getSettings().then((settings) => {
    renderLanRow(settings?.lanUrl);
    renderRestartAvailability(settings?.canRestartServer !== false);
  }).catch(() => {});
}

function appendLogText(pre, text, replace) {
  const clean = stripAnsi(text);
  if (!clean) return;
  if (replace) pre.textContent = clean;
  else pre.textContent += clean;
  pre.scrollTop = pre.scrollHeight;
}

function connectServerLogWs() {
  if (serverLogWs && serverLogWs.readyState === WebSocket.OPEN) serverLogWs.close();
  serverLogWs = null;
  const pre = document.getElementById('connection-status-log-output');
  if (!pre) return;
  const ws = new WebSocket(getServerLogWsUrl());
  serverLogWs = ws;
  ws.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type !== 'output' || !msg.data) return;
      appendLogText(pre, msg.data, !!msg.catchUp);
    } catch (_) {}
  };
  ws.onclose = () => {
    if (serverLogWs === ws) serverLogWs = null;
  };
}

function disconnectServerLogWs() {
  if (!serverLogWs) return;
  serverLogWs.close();
  serverLogWs = null;
}

function onDialogClose() {
  healthPoller.stop();
  clearInterval(liveTimerId);
  liveTimerId = null;
  disconnectServerLogWs();
}

function onRestartClick() {
  if (!lastCanRestartServer) return;
  if (dialogEl) dialogEl.hide();
  void restartServer({ source: 'connection-status' });
}

async function onReloadPageClick() {
  if (reloadPending || typeof location === 'undefined' || typeof location.reload !== 'function') return;
  reloadPending = true;
  const button = /** @type {(HTMLElement & { disabled?: boolean }) | null} */ (document.getElementById('connection-status-reload'));
  const message = document.getElementById('connection-status-reload-message');
  if (button) {
    button.disabled = true;
    button.textContent = t('connectionStatus.reloading');
  }
  if (message) {
    message.hidden = false;
    message.textContent = t('connectionStatus.reloadChecking');
  }
  // Paint the busy state before an asynchronous probe or navigation can run.
  await new Promise((resolve) => setTimeout(resolve, 0));
  const result = await probeServerHealth((signal) => (
    cretliApiFetch('/api/health', { cache: 'no-store', signal }).then((res) => res.json())
  ));
  if (result.health?.ok === true && !result.timedOut) {
    if (message) message.textContent = t('connectionStatus.reloadingPage');
    await new Promise((resolve) => setTimeout(resolve, 0));
    location.reload();
    return;
  }
  if (message) message.textContent = t('connectionStatus.reloadNoAnswer');
  if (button) {
    button.disabled = false;
    button.textContent = t('connectionStatus.reloadPage');
  }
  reloadPending = false;
}

/**
 * Opens the connection status dialog and refreshes live data.
 */
export function openConnectionStatusDialog() {
  if (!dialogEl || typeof dialogEl.show !== 'function') return;
  dialogEl.show();
  session.reset();
  nextHealthCheckAt = 0;
  clearInterval(liveTimerId);
  liveTimerId = setInterval(renderServerRow, 1000);
  refreshPanelData();
  connectServerLogWs();
}

/**
 * Wires the header status dot to the connection dialog.
 */
export function initConnectionStatusPanel() {
  dialogEl = document.getElementById('connection-status-dialog');
  if (!dialogEl) return;
  applyDialogCopy();
  setStatusIndicatorClickHandler(openConnectionStatusDialog);
  dialogEl.addEventListener('cr-dialog-close', onDialogClose);
  const closeBtn = document.getElementById('connection-status-close');
  if (closeBtn) closeBtn.addEventListener('click', () => dialogEl.hide());
  const restartBtn = document.getElementById('connection-status-restart');
  if (restartBtn) restartBtn.addEventListener('click', onRestartClick);
  const reloadBtn = document.getElementById('connection-status-reload');
  if (reloadBtn) reloadBtn.addEventListener('click', onReloadPageClick);
  if (typeof window === 'undefined') return;
  window.addEventListener('cretli-connection-status', refreshLiveRows);
  window.addEventListener('cr-lang-changed', () => {
    applyDialogCopy();
    if (dialogEl.open) refreshPanelData();
  });
}

/**
 * Settings → MCP: "Logs" panel of one server — status header with a one-line
 * diagnosis, level filter, search, live tail (polling with `afterSeq`) and
 * quick Test / Refresh. Lines are already masked on the server; they are
 * still rendered as text, never as HTML.
 */

import { t } from '../../i18n/index.js';
import { getViewContextRuntimeScope } from '../../app/appShell/viewContextBridge.js';
import { formatWhen } from './mcpHistoryView.js';

/** @typedef {(path: string) => Promise<{ status: number, json: any }>} McpApi */

/** Live tail poll interval while the panel is open and "Live" is on. */
export const MCP_LOGS_POLL_MS = 2500;
/** Lines kept in the open panel; older ones are trimmed from the top. */
const MAX_VISIBLE_LINES = 500;

/**
 * @param {string} tag
 * @param {string} className
 * @param {unknown} [text]
 * @returns {HTMLElement}
 */
function node(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = String(text);
  return el;
}

/**
 * Translated one-liner for a diagnosis from the logs endpoint.
 * @param {{ code?: string, detail?: string } | null | undefined} diagnosis
 * @returns {string}
 */
export function formatDiagnosis(diagnosis) {
  const code = String(diagnosis?.code || 'unknown');
  return t(`settings.mcpDiagnosis_${code}`, { detail: String(diagnosis?.detail || '').slice(0, 300) });
}

/**
 * Status header line: open connections, pid, last connect and last error.
 * @param {Record<string, any>} state
 * @returns {string}
 */
export function formatRuntimeState(state) {
  const parts = [t('settings.mcpLogsStateConnections', { count: state?.connections || 0 })];
  if (state?.pid) parts.push(t('settings.mcpLogsStatePid', { pid: state.pid }));
  if (state?.lastConnectAt) {
    parts.push(t('settings.mcpLogsStateLastConnect', {
      when: formatWhen(state.lastConnectAt),
      ms: state.lastConnectMs != null ? state.lastConnectMs : '-',
    }));
  }
  return parts.join(' · ');
}

/** The workspace the user is looking at, for "not available here" diagnoses. */
function currentWorkspaceKey() {
  try {
    const scope = getViewContextRuntimeScope();
    return String(scope.workspaceFile || scope.workspaceFolder || '');
  } catch {
    return '';
  }
}

/**
 * One open session per panel element: closing or reopening bumps the
 * generation, so a timer or response of the previous session does nothing.
 * @type {WeakMap<HTMLElement, { gen: number, timer: number }>}
 */
const sessions = new WeakMap();
let generationCounter = 0;

/**
 * @param {HTMLElement} box
 */
function endSession(box) {
  const session = sessions.get(box);
  if (session) clearTimeout(session.timer);
  sessions.delete(box);
}

/**
 * Open or close the logs panel of one server.
 * @param {HTMLElement} box
 * @param {string} serverId
 * @param {{ api: McpApi, onTest: () => Promise<void> | void, onRefresh: () => Promise<void> | void }} deps
 */
export async function toggleLogsPanel(box, serverId, deps) {
  if (!box.hidden) {
    box.hidden = true;
    endSession(box);
    return;
  }
  box.hidden = false;
  endSession(box);
  const session = { gen: ++generationCounter, timer: 0 };
  sessions.set(box, session);
  const alive = () => sessions.get(box) === session && !box.hidden && box.isConnected;
  const filter = { level: '', q: '' };
  let lastSeq = 0;
  let live = true;

  const diagnosis = node('p', 'mcp-logs-diagnosis');
  const stateLine = node('p', 'cr-hint mcp-logs-state');
  const errorLine = node('p', 'cr-hint mcp-logs-error');
  errorLine.dataset.tone = 'warning';
  errorLine.hidden = true;

  const controls = node('div', 'cr-row mcp-logs-controls');
  const level = /** @type {any} */ (document.createElement('cr-bar-select'));
  level.setAttribute('aria-label', t('settings.mcpLogsLevel'));
  level.options = [
    { value: '', label: t('settings.mcpLogsLevelAll') },
    ...['info', 'warn', 'error'].map((value) => ({ value, label: t(`settings.mcpLogsLevel_${value}`) })),
  ];
  level.value = '';
  const search = /** @type {any} */ (document.createElement('cr-bar-input'));
  search.setAttribute('placeholder', t('settings.mcpLogsSearch'));
  search.setAttribute('aria-label', t('settings.mcpLogsSearch'));
  const liveBox = /** @type {any} */ (document.createElement('cr-checkbox'));
  liveBox.textContent = t('settings.mcpLogsLive');
  liveBox.checked = true;
  const test = node('cr-bar-button', '', t('settings.mcpTest'));
  const refresh = node('cr-bar-button', '', t('settings.mcpRefresh'));
  controls.append(level, search, liveBox, test, refresh);

  const lines = node('div', 'mcp-logs-lines');
  lines.setAttribute('role', 'log');
  lines.setAttribute('aria-live', 'off');
  box.replaceChildren(diagnosis, stateLine, errorLine, controls, lines, node('p', 'cr-hint', t('settings.mcpLogsHint')));

  /** @param {Record<string, any>[]} entries @param {boolean} reset */
  const appendLines = (entries, reset) => {
    if (reset) lines.replaceChildren();
    const stick = lines.scrollTop + lines.clientHeight >= lines.scrollHeight - 8;
    for (const entry of entries) {
      const row = node('div', 'mcp-logs-line');
      row.dataset.level = entry.level;
      row.append(
        node('span', 'mcp-logs-time', new Date(entry.at).toLocaleTimeString()),
        node('span', 'mcp-logs-level', entry.level),
        node('span', 'mcp-logs-source', entry.event || entry.source),
        node('span', 'mcp-logs-message', entry.message),
      );
      lines.append(row);
    }
    while (lines.childElementCount > MAX_VISIBLE_LINES) lines.firstElementChild?.remove();
    if (!lines.childElementCount) lines.replaceChildren(node('p', 'cr-hint', t('settings.mcpLogsEmpty')));
    if (stick || reset) lines.scrollTop = lines.scrollHeight;
  };

  /** @param {boolean} reset */
  const fetchAndRender = async (reset) => {
    if (!alive()) return;
    const params = new URLSearchParams({ limit: '200' });
    if (filter.level) params.set('level', filter.level);
    if (filter.q) params.set('q', filter.q);
    if (!reset && lastSeq) params.set('afterSeq', String(lastSeq));
    const workspace = currentWorkspaceKey();
    if (workspace) params.set('workspace', workspace);
    const res = await deps.api(`/api/mcp/servers/${encodeURIComponent(serverId)}/logs?${params}`);
    // The panel was closed or reopened meanwhile: this response belongs to an old session.
    if (!alive()) return;
    if (!res.json?.ok) {
      diagnosis.textContent = res.json?.error || t('settings.mcpLoadError');
      return;
    }
    const json = res.json;
    lastSeq = Number(json.lastSeq) || lastSeq;
    diagnosis.textContent = formatDiagnosis(json.diagnosis);
    diagnosis.dataset.tone = json.diagnosis?.code === 'ok' ? 'success' : json.diagnosis?.code === 'idle' ? '' : 'warning';
    stateLine.textContent = formatRuntimeState(json.state || {});
    const lastError = json.state?.lastError;
    errorLine.hidden = !lastError;
    if (lastError) errorLine.textContent = t('settings.mcpLogsStateLastError', { when: formatWhen(lastError.at), message: lastError.message });
    // A filtered reset keeps "no lines" visible; an incremental poll with nothing new changes nothing.
    if (reset || (Array.isArray(json.entries) && json.entries.length)) {
      const placeholder = lines.querySelector('p.cr-hint');
      if (placeholder && !reset) placeholder.remove();
      appendLines(Array.isArray(json.entries) ? json.entries : [], reset);
    }
  };

  // Loads run one after another: a poll tick and a Test/Refresh click never
  // read the same `afterSeq` and append the same lines twice.
  let chain = Promise.resolve();
  /** @param {boolean} reset */
  const load = (reset) => {
    chain = chain.then(() => fetchAndRender(reset)).catch(() => {});
    return chain;
  };

  const schedule = () => {
    clearTimeout(session.timer);
    if (!live || !alive()) return;
    session.timer = window.setTimeout(async () => {
      // Stop polling once the panel is closed, reopened or re-rendered away.
      if (!alive()) return;
      await load(false);
      schedule();
    }, MCP_LOGS_POLL_MS);
  };

  level.addEventListener('cr-change', () => {
    filter.level = String(level.value || '');
    void load(true);
  });
  let searchTimer = 0;
  search.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => {
      filter.q = String(search.value || '').trim();
      void load(true);
    }, 300);
  });
  liveBox.addEventListener('cr-change', () => {
    live = liveBox.checked === true;
    schedule();
  });
  test.addEventListener('click', async () => {
    await deps.onTest();
    await load(false);
  });
  refresh.addEventListener('click', async () => {
    await deps.onRefresh();
    await load(false);
  });
  await load(true);
  schedule();
}

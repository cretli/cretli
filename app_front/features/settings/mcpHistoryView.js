/**
 * Settings → MCP: usage line on each server card and the per-server history
 * panel (filter bar + recent calls + per-tool counters). Data comes from
 * `/api/mcp/access-log` and `/api/mcp/access-log/summary`; neither holds tool
 * arguments or results. Built with DOM nodes: every value is log data.
 */

import { t } from '../../i18n/index.js';

/** @typedef {(path: string) => Promise<{ status: number, json: any }>} McpApi */

const PERIODS = /** @type {const} */ ({ '24h': 24 * 3600e3, '7d': 7 * 24 * 3600e3, '30d': 30 * 24 * 3600e3, all: 0 });
const OUTCOMES = ['ok', 'error', 'denied', 'unavailable'];
const OUTCOME_TONE = { ok: 'success', error: 'warning', denied: 'warning', unavailable: 'muted' };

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
 * Card line, e.g. "Last used 5 min ago · 12 call(s), 1 error(s) · p50 40 ms".
 * @param {Record<string, any> | undefined} summary row of the summary endpoint for one server
 * @returns {string}
 */
export function formatUsageLine(summary) {
  if (!summary || !summary.count) return t('settings.mcpUsageNever');
  const parts = [t('settings.mcpUsageLine', {
    when: formatWhen(summary.lastAt),
    count: summary.count,
    errors: (summary.errors || 0) + (summary.denied || 0),
  })];
  if (summary.p50Ms != null) parts.push(t('settings.mcpUsageP50', { ms: summary.p50Ms }));
  return parts.join(' · ');
}

/**
 * @param {string} at ISO time
 * @param {number} [now]
 * @returns {string}
 */
export function formatWhen(at, now = Date.now()) {
  const time = Date.parse(String(at || ''));
  if (!Number.isFinite(time)) return '-';
  const minutes = Math.round((now - time) / 60000);
  if (minutes < 1) return t('settings.mcpWhenJustNow');
  if (minutes < 60) return t('settings.mcpWhenMinutes', { count: minutes });
  if (minutes < 48 * 60) return t('settings.mcpWhenHours', { count: Math.round(minutes / 60) });
  return new Date(time).toLocaleString();
}

/**
 * Query string for the access-log endpoints from the filter state.
 * @param {{ serverId: string, tool?: string, workspace?: string, chatId?: string, outcome?: string, period?: string }} filter
 * @param {number} [now]
 * @returns {string}
 */
export function historyQuery(filter, now = Date.now()) {
  const params = new URLSearchParams({ serverId: filter.serverId });
  if (filter.tool) params.set('tool', filter.tool);
  if (filter.workspace) params.set('workspace', filter.workspace);
  if (filter.chatId) params.set('chatId', filter.chatId.trim());
  if (filter.outcome) params.set('outcome', filter.outcome);
  const span = PERIODS[/** @type {keyof typeof PERIODS} */ (filter.period || 'all')] || 0;
  if (span) params.set('since', new Date(now - span).toISOString());
  return params.toString();
}

/**
 * @param {string} key filter key
 * @param {string} label
 * @param {{ value: string, label: string }[]} options
 * @param {string} value
 * @returns {HTMLElement}
 */
function selectField(key, label, options, value) {
  const field = node('div', 'mcp-history-filter');
  const select = /** @type {any} */ (document.createElement('cr-bar-select'));
  select.setAttribute('data-history-filter', key);
  select.setAttribute('aria-label', label);
  select.options = options;
  select.value = value;
  field.append(node('span', 'cr-field-label', label), select);
  return field;
}

/**
 * Open or close the history panel of one server.
 * @param {HTMLElement} box
 * @param {string} serverId
 * @param {{ api: McpApi, workspaces: { id: string, label: string }[] }} deps
 */
export async function toggleHistoryPanel(box, serverId, deps) {
  if (!box.hidden) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  const filter = { serverId, tool: '', workspace: '', chatId: '', outcome: '', period: '7d' };
  const summaryRes = await deps.api(`/api/mcp/access-log/summary?serverId=${encodeURIComponent(serverId)}`);
  const summary = (summaryRes.json?.servers || []).find((row) => row.serverId === serverId);
  const tools = (summary?.tools || []).map((row) => row.tool);

  const bar = node('div', 'mcp-history-filters');
  bar.append(
    selectField('tool', t('settings.mcpHistoryTool'), [{ value: '', label: t('settings.mcpHistoryAnyTool') }, ...tools.map((tool) => ({ value: tool, label: tool }))], ''),
    selectField('workspace', t('settings.mcpHistoryWorkspace'), [{ value: '', label: t('settings.mcpHistoryAnyWorkspace') }, ...deps.workspaces.map((row) => ({ value: row.id, label: row.label }))], ''),
    selectField('outcome', t('settings.mcpHistoryOutcome'), [{ value: '', label: t('settings.mcpHistoryAnyOutcome') }, ...OUTCOMES.map((value) => ({ value, label: t(`settings.mcpAccessOutcome_${value}`) }))], ''),
    selectField('period', t('settings.mcpHistoryPeriod'), Object.keys(PERIODS).map((value) => ({ value, label: t(`settings.mcpHistoryPeriod_${value}`) })), filter.period),
  );
  const chatField = node('div', 'mcp-history-filter');
  const chatInput = /** @type {any} */ (document.createElement('cr-bar-input'));
  chatInput.setAttribute('placeholder', t('settings.mcpHistoryChat'));
  chatInput.setAttribute('aria-label', t('settings.mcpHistoryChat'));
  chatField.append(node('span', 'cr-field-label', t('settings.mcpHistoryChat')), chatInput);
  bar.append(chatField);

  const counters = node('div', 'mcp-history-counters');
  const list = node('div', 'mcp-history-list');
  box.replaceChildren(node('p', 'cr-hint', `${t('settings.mcpAccessLogHint')} ${t('settings.mcpHistoryRetention')}`), bar, counters, list);

  let token = 0;
  const reload = async () => {
    const mine = ++token;
    list.replaceChildren(node('p', 'cr-hint', t('settings.mcpLoading')));
    const query = historyQuery(filter);
    const [entriesRes, filteredSummary] = await Promise.all([
      deps.api(`/api/mcp/access-log?${query}&limit=100`),
      deps.api(`/api/mcp/access-log/summary?${query}`),
    ]);
    if (mine !== token) return;
    renderCounters(counters, (filteredSummary.json?.servers || []).find((row) => row.serverId === serverId));
    if (!entriesRes.json?.ok) {
      list.replaceChildren(node('p', 'cr-hint', entriesRes.json?.error || t('settings.mcpLoadError')));
      return;
    }
    renderEntries(list, Array.isArray(entriesRes.json.entries) ? entriesRes.json.entries : [], deps.workspaces, (chatId) => {
      filter.chatId = chatId;
      chatInput.value = chatId;
      void reload();
    });
  };
  bar.addEventListener('cr-change', (event) => {
    const target = /** @type {any} */ (event.target);
    const key = target?.getAttribute?.('data-history-filter');
    if (!key) return;
    filter[key] = String(target.value || '');
    void reload();
  });
  let chatTimer = 0;
  chatInput.addEventListener('input', () => {
    clearTimeout(chatTimer);
    chatTimer = window.setTimeout(() => {
      filter.chatId = String(chatInput.value || '').trim();
      void reload();
    }, 300);
  });
  await reload();
}

/**
 * @param {HTMLElement} box
 * @param {Record<string, any> | undefined} summary
 */
function renderCounters(box, summary) {
  if (!summary || !summary.count) {
    box.replaceChildren();
    return;
  }
  const list = node('ul', 'mcp-history-tools');
  for (const row of summary.tools || []) {
    const item = node('li', '');
    item.append(
      node('span', 'mcp-access-tool', row.tool),
      node('span', 'mcp-access-meta', t('settings.mcpHistoryToolRow', {
        count: row.count,
        errors: (row.errors || 0) + (row.denied || 0),
        p50: row.p50Ms != null ? `${row.p50Ms} ms` : '-',
        max: row.maxMs != null ? `${row.maxMs} ms` : '-',
      })),
      node('span', 'mcp-access-time', formatWhen(row.lastAt)),
    );
    list.append(item);
  }
  box.replaceChildren(list);
}

/**
 * @param {HTMLElement} box
 * @param {Record<string, any>[]} entries
 * @param {{ id: string, label: string }[]} workspaces
 * @param {(chatId: string) => void} filterByChat
 */
function renderEntries(box, entries, workspaces, filterByChat) {
  if (!entries.length) {
    box.replaceChildren(node('p', 'cr-hint', t('settings.mcpAccessLogEmpty')));
    return;
  }
  const list = node('ul', 'mcp-access-list');
  for (const row of entries) {
    const badge = node('span', 'mcp-badge', t(`settings.mcpAccessOutcome_${row.outcome}`));
    badge.dataset.tone = OUTCOME_TONE[row.outcome] || 'muted';
    const workspace = row.workspace ? (workspaces.find((w) => w.id === row.workspace)?.label || String(row.workspace).split('/').pop()) : '';
    const item = node('li', '');
    item.append(
      node('span', 'mcp-access-time', new Date(row.at).toLocaleString()),
      node('span', 'mcp-access-tool', row.tool),
      badge,
      node('span', 'mcp-access-meta', [row.harness, row.mode, workspace, row.ms != null ? `${row.ms} ms` : ''].filter(Boolean).join(' · ')),
    );
    if (row.chatId) {
      const link = /** @type {HTMLAnchorElement} */ (node('a', 'mcp-access-chat', t('settings.mcpHistoryOpenChat')));
      link.href = `/?panel=chat&chat=${encodeURIComponent(row.chatId)}`;
      link.title = row.chatId;
      const only = node('cr-bar-button', 'mcp-access-chat-filter', t('settings.mcpHistoryOnlyChat'));
      only.addEventListener('click', () => filterByChat(String(row.chatId)));
      item.append(link, only);
    }
    if (row.reason) item.append(node('span', 'mcp-access-reason', row.reason));
    list.append(item);
  }
  box.replaceChildren(list);
}

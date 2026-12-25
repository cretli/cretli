import { LitElement, html, nothing } from 'lit';
import { t } from '../../i18n/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import '../../components/ui/index.js';
import './tempFilesSettings.js';

// Tool histogram rows are labelled `<route>:<tool>` on the shared MCP bridge route.
const TOOL_ROUTE_PREFIX = 'POST /api/mcp/bridge/call:';
const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);

/**
 * Normalize the MCP tool fields of a performance report. A field the server does not
 * send (older payload) is `null`, so the panel can tell "not reported" from "no data".
 * Loop blocks come from the recent ring buffer and do not follow the time window.
 * @param {any} report
 * @param {string} window
 */
export function performanceToolRows(report, window) {
  const blocks = Array.isArray(report?.loop_blocks_by_tool)
    ? report.loop_blocks_by_tool.filter((row) => row && typeof row.label === 'string')
      .map((row) => ({ label: row.label, totalMs: num(row.totalMs), count: num(row.count), maxMs: num(row.maxMs) }))
    : null;
  const latency = Array.isArray(report?.tools)
    ? report.tools.filter((row) => row && typeof row.route === 'string' && row.windows?.[window] && num(row.windows[window].count) > 0)
      .map((row) => {
        const w = row.windows[window];
        const label = row.route.startsWith(TOOL_ROUTE_PREFIX) ? row.route.slice(TOOL_ROUTE_PREFIX.length) : row.route;
        return { label, count: num(w.count), p50: num(w.p50), p95: num(w.p95) };
      })
    : null;
  return { blocks, latency };
}

/** "MCP tools" section: top tools by blocked time, then latency p50/p95 per tool. */
export function renderPerformanceTools(report, window) {
  const { blocks, latency } = performanceToolRows(report, window);
  const empty = (rows) => html`<p class="cr-hint">${rows ? t('performance.toolsEmpty') : t('performance.toolsUnavailable')}</p>`;
  return html`<div class="cr-divider"><h3 class="cr-section-title">${t('performance.tools')}</h3>
    <h4 class="cr-field-label">${t('performance.toolBlocks')}</h4>
    ${blocks?.length ? html`<div class="cr-table-wrap"><table><thead><tr><th>${t('performance.tool')}</th><th>${t('performance.blockedMs')}</th><th>${t('performance.blockCount')}</th><th>${t('performance.maxMs')}</th></tr></thead>
    <tbody>${blocks.map((row) => html`<tr><td>${row.label}</td><td>${Math.round(row.totalMs)}</td><td>${row.count}</td><td>${Math.round(row.maxMs)}</td></tr>`)}</tbody></table></div>` : empty(blocks)}
    <h4 class="cr-field-label">${t('performance.toolLatency')}</h4>
    ${latency?.length ? html`<div class="cr-table-wrap"><table><thead><tr><th>${t('performance.tool')}</th><th>${t('performance.calls')}</th><th>${t('performance.p50')}</th><th>${t('performance.p95')}</th></tr></thead>
    <tbody>${latency.map((row) => html`<tr><td>${row.label}</td><td>${row.count}</td><td>${row.p50}</td><td>${row.p95}</td></tr>`)}</tbody></table></div>` : empty(latency)}</div>`;
}

class CrPerformanceSettings extends LitElement {
  static properties = { report: { state: true }, error: { state: true }, loading: { state: true }, window: { state: true } };
  createRenderRoot() { return this; }
  constructor() { super(); this.report = null; this.error = false; this.loading = false; this.window = '1m'; }
  async refresh() {
    if (this.loading) return;
    this.loading = true;
    try {
      const res = await cretliApiFetch('/api/diagnostics/performance');
      if (!res.ok) throw new Error('load');
      this.report = await res.json();
      this.error = false;
    } catch { this.error = true; }
    finally { this.loading = false; }
  }
  render() {
    const r = this.report;
    const slo = r?.slo;
    return html`<div class="cr-card cr-settings-card cr-form">
      <div class="cr-card-head">
        <h3 class="cr-section-title">${t('performance.title')}</h3>
        <div class="cr-row">
          <cr-bar-select .value=${this.window} @cr-change=${e => { this.window = e.detail.value; }} .options=${['1m', '5m', '15m', '24h'].map(w => ({ value: w, label: w }))} aria-label=${t('performance.window')}></cr-bar-select>
          <cr-bar-button ?disabled=${this.loading} @click=${() => this.refresh()}>${t('performance.refresh')}</cr-bar-button>
        </div>
      </div>
      ${this.error ? html`<p class="cr-alert" data-tone="error" role="alert">${t('performance.error')}</p>` : nothing}
      ${r ? html`
        <p class="cr-status-bar" data-status-tone=${r.loop_blocks.incidents > 0 ? 'warn' : 'success'}>${t('performance.memory')}: ${(r.heapUsedBytes / 1048576).toFixed(1)} / ${(r.rssBytes / 1048576).toFixed(1)} MiB</p>
        <div class="cr-divider">
          <h3 class="cr-section-title">${t('performance.routes')}</h3>
          <p class="cr-hint">${t('performance.slo', { p95: slo.interactiveP95Ms, p99: slo.interactiveP99Ms, health: slo.healthMs })}</p>
          <div class="cr-table-wrap"><table><thead><tr><th>${t('performance.route')}</th><th>${t('performance.count')}</th><th>${t('performance.p95')}</th><th>${t('performance.p99')}</th><th>${t('performance.errors5xx')}</th></tr></thead>
          <tbody>${r.routes.map(row => { const w = row.windows[this.window]; const health = row.route === 'GET /api/health'; return html`<tr><td>${row.route}</td><td>${w.count}</td><td class=${row.interactive && w.p95 >= (health ? slo.healthMs : slo.interactiveP95Ms) ? 'cr-status' : ''} data-tone=${row.interactive && w.p95 >= (health ? slo.healthMs : slo.interactiveP95Ms) ? 'error' : ''}>${w.p95}</td><td class=${row.interactive && w.p99 >= (health ? slo.healthMs : slo.interactiveP99Ms) ? 'cr-status' : ''} data-tone=${row.interactive && w.p99 >= (health ? slo.healthMs : slo.interactiveP99Ms) ? 'error' : ''}>${w.p99}</td><td>${w.errors5xx}</td></tr>`; })}</tbody></table></div>
        </div>
        <div class="cr-divider">
          <h3 class="cr-section-title">${t('performance.blocks')} (${r.loop_blocks.incidents} ${t('performance.incidents')})</h3>
          ${r.loop_blocks.recent.length ? html`<ul class="cr-list">${r.loop_blocks.recent.slice(-20).reverse().map(b => html`<li class="cr-list-item"><div class="cr-list-item-main"><span>${new Date(b.at).toLocaleString()} · ${Math.round(b.durationMs)} ms · ${b.attribution}</span>${b.stack ? html`<pre class="cr-meta-text">${JSON.stringify(b.stack, null, 2)}</pre>` : nothing}</div></li>`)}</ul>` : html`<p class="cr-hint">${t('performance.toolsEmpty')}</p>`}
        </div>
        ${renderPerformanceTools(r, this.window)}
        <div class="cr-divider">
          <h3 class="cr-section-title">${t('performance.queue')}</h3>
          <p class="cr-hint">${t('performance.queueWindow')}</p>
          <div class="cr-table-wrap"><table><thead><tr><th>${t('performance.priority')}</th><th>${t('performance.depth')}</th><th>${t('performance.p95')}</th><th>${t('performance.expired')}</th><th>${t('performance.retried')}</th></tr></thead><tbody>
          ${Object.entries(r.storage_queue).map(([priority, q]) => { const w = q.windows[this.window === '24h' ? '15m' : this.window]; return html`<tr><td>${priority}</td><td>${q.depth}</td><td>${w.p95}</td><td>${w.expired}</td><td>${w.expiryRetried}</td></tr>`; })}
          </tbody></table></div>
        </div>
      ` : html`<p class="cr-hint">${t('performance.empty')}</p>`}
    </div>`;
  }
}
if (!customElements.get('cr-performance-settings')) customElements.define('cr-performance-settings', CrPerformanceSettings);
export function initPerformanceSettings() {
  const section = document.querySelector('.settings-section[data-settings-tab="diagnostics-performance"]');
  if (!section || section.querySelector('cr-performance-settings')) return;
  section.append(document.createElement('cr-performance-settings'), document.createElement('cr-temp-files-settings'));
}
let initialReport = Promise.resolve();

export function refreshPerformanceSettings() {
  initPerformanceSettings();
  const panel = /** @type {CrPerformanceSettings | null} */ (
    document.querySelector('.settings-section[data-settings-tab="diagnostics-performance"] cr-performance-settings')
  );
  if (panel && !panel.report && !panel.loading) initialReport = panel.refresh();
  const temp = /** @type {any} */ (document.querySelector('cr-temp-files-settings'));
  if (temp) void temp.refresh();
}

// The report above the cleanup card changes its vertical position on first load.
export async function tempFilesSearchTarget() {
  await initialReport;
  const panel = /** @type {CrPerformanceSettings | null} */ (document.querySelector('cr-performance-settings'));
  await panel?.updateComplete;
  return /** @type {HTMLElement | null} */ (document.querySelector('cr-temp-files-settings'));
}

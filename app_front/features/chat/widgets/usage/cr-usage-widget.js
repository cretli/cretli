import { t } from '../../../../i18n/index.js';
import { renderKeyReport } from './keyReportView.js';
import { cardContentStyles } from '../../../../components/ui/cr-card.js';
import '../../../../components/ui/cr-alert.js';
import '../../../../components/ui/cr-meter.js';
import { LitElement, css, html, nothing } from 'lit';
import { cretliApiFetch } from '../../../../lib/cretliApiRequest.js';
import '../../../../components/ui/cr-bar-button.js';
import { disclosureStyles } from '../../../../components/ui/cr-disclosure.js';
import { buildUsageWidgetModel, usageWidgetSummaryQuery } from '../../../../../lib/chat-widgets/types/usage.js';
import { renderUsageWidgetBody } from './usageWidgetView.js';

/**
 * Read-only `usage` chat widget: 7-day totals (optionally of one chat) and plan limits, read from
 * the same routes as Settings → Usage (`GET /api/usage/summary`, `GET /api/usage/plan-limits`),
 * the data behind `usage_summary` / `usage_plan_limits`. There is no WebSocket frame for usage
 * totals, so the widget reads once when shown and again on the human's Refresh click; it never polls.
 */
export class CrUsageWidget extends LitElement {
  static properties = {
    chatId: { type: String, attribute: 'chat-id' },
    _keys: { state: true },
    _model: { state: true },
    _loading: { state: true },
  };

  static styles = [disclosureStyles, css`
    ${cardContentStyles}
    :host { display: block; min-width: 0; font-size: var(--cr-font-size-md, 0.85rem); color: var(--cr-text); }
    :host { font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
    small, .muted { display: block; color: var(--cr-text-muted); font-size: var(--cr-font-size-sm); }
    .totals, .line, .share { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: var(--cr-space-2); }
    .totals { align-items: end; padding-block: var(--cr-space-3); }
    .totals small { margin-bottom: var(--cr-space-1); }
    .amount { font-size: var(--cr-font-size-xl); color: var(--cr-text-strong); }
    .keys .head { margin-bottom: var(--cr-space-2); }
    details, .entry { border-top: 1px solid var(--cr-border); }
    .summary-main { flex: 1; min-width: 0; }
    details.cr-disclosure[open] { padding-bottom: var(--cr-space-2); }
    .share { align-items: center; flex-wrap: nowrap; margin-top: var(--cr-space-1); }
    .share cr-meter { flex: 1; }
    .warning { color: var(--cr-warn); }
    .entry { padding-block: var(--cr-space-2); }
    .entry div { flex: 1 1 8rem; }
    .entry strong { margin-inline-start: auto; }
    .usage { display: flex; flex-direction: column; gap: var(--cr-space-2); min-width: 0; }
    .head { justify-content: space-between; }
    .usage { line-height: 1.4; padding-bottom: var(--cr-space-2); }
    .usage small, .kpis thead, .kpis td[colspan] {
      color: color-mix(in srgb, var(--cr-text) 65%, var(--cr-text-muted));
      font-size: var(--cr-font-size-sm);
    }
    .kpis { border-collapse: collapse; width: 100%; table-layout: fixed; }
    .kpis caption, h4 {
      text-align: start; font-size: var(--cr-font-size-md); font-weight: 600;
      margin: var(--cr-space-2) 0; color: var(--cr-text-strong);
    }
    .kpis th, .kpis td { text-align: end; padding: 0; vertical-align: baseline; }
    .kpis th:first-child { text-align: start; width: 36%; }
    .kpis thead th { padding-bottom: var(--cr-space-1); font-weight: normal; hyphens: auto; }
    .kpis tbody { border-top: 1px solid var(--cr-border); }
    .kpis tbody th, .kpis tbody td:not([colspan]) { padding-top: var(--cr-space-2); font-weight: 600; }
    .kpis td[colspan] { padding-block: var(--cr-space-1) var(--cr-space-2); }
    .limits { margin: 0; padding: 0; list-style: none; }
    .limits li { display: grid; gap: var(--cr-space-1); padding-block: var(--cr-space-2); border-top: 1px solid var(--cr-border); }
    .limit-heading { display: flex; align-items: baseline; justify-content: space-between; gap: var(--cr-space-2); }
    .limit-heading strong:last-child { white-space: nowrap; }
    .limits small.warning, strong[data-level='mid'] { color: var(--cr-warn); }
    strong[data-level='high'] { color: var(--cr-error); }
    .limits cr-meter { margin-block: var(--cr-space-1); }
    .chat-context-quota-bar {
      position: relative; isolation: isolate; overflow: hidden; height: .6rem;
      background: var(--cr-border-strong); border-radius: var(--cr-radius-sm); margin-block: var(--cr-space-1);
    }
    .chat-context-quota-bar > * { position: absolute; inset: 0 auto 0 0; }
    .chat-context-quota-bar i { width: 2px; background: var(--cr-bg); z-index: 2; }
    .chat-context-quota-bar span { background: var(--cr-success); }
    .chat-context-quota-bar b { background: color-mix(in srgb, var(--cr-success) 60%, var(--cr-bg)); }
    .chat-context-quota-bar[data-pace='behind'] b { background: color-mix(in srgb, var(--cr-error) 55%, var(--cr-bg)); }
    .chat-context-quota-bar[data-pace='even'] span { background: var(--cr-accent); }
    .chat-context-quota-pace { font-size: var(--cr-font-size-sm); margin: 0; }
    .chat-context-quota-pace[data-pace='ahead'] { color: var(--cr-success); }
    .chat-context-quota-pace[data-pace='behind'] { color: var(--cr-error); }
    .error { color: var(--cr-error); }
  `];

  constructor() {
    super();
    this.chatId = '';
    /** @type {ReturnType<typeof buildUsageWidgetModel> | null} */
    this._model = null;
    this._loading = false;
    this._loadSeq = 0;
  }

  connectedCallback() {
    super.connectedCallback();
    void this.load();
  }

  async load() {
    const seq = ++this._loadSeq;
    this._loading = true;
    const read = async (/** @type {string} */ url) => {
      try {
        const response = await cretliApiFetch(url, { cache: 'no-store' });
        if (!response.ok) return null;
        return await response.json();
      } catch { return null; }
    };
    const keys = this.chatId ? null : read('/api/usage/api-key-costs').then(data => {
        if (seq === this._loadSeq) this._keys = data?.ok && Array.isArray(data.rows) ? data : null;
    });
    const query = new URLSearchParams(usageWidgetSummaryQuery({ chatId: this.chatId }));
    const [summary, limits] = await Promise.all([read(`/api/usage/summary?${query}`), read('/api/usage/plan-limits'), keys]);
    if (seq !== this._loadSeq) return;
    this._model = buildUsageWidgetModel(summary, limits);
    this._loading = false;
  }

  render() {
    const refresh = () => { void this.load(); };
    const body = renderUsageWidgetBody({ model: this._model, loading: this._loading,
      chatId: this.chatId, onRefresh: refresh, embedded: !this.chatId });
    if (this.chatId) return body;
    const full = this._model?.limits.filter(limit => limit.utilization === 100).length;
    return html`
      <div class="head"><strong class="title">${t('usage.keyCosts')}</strong>
        <cr-bar-button size="small" data-action="refresh" ?disabled=${this._loading} @click=${refresh}>
          ${t(this._loading ? 'chatWidgets.loading' : 'chatWidgets.usage.refresh')}
        </cr-bar-button>
      </div>
      ${this._keys === undefined ? nothing : renderKeyReport(this._keys)}
      <details class="cr-disclosure">
        <summary><span class="summary-main">${t('usage.keyAll')}
          ${full ? html`<small class="warning">${t('usage.keyFull', { count: full })}</small>` : nothing}
        </span></summary>
        ${body}
      </details>`;
  }
}

if (!customElements.get('cr-usage-widget')) customElements.define('cr-usage-widget', CrUsageWidget);

import { LitElement, css } from 'lit';
import { cretliApiFetch } from '../../../../lib/cretliApiRequest.js';
import '../../../../components/ui/cr-bar-button.js';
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
    _model: { state: true },
    _loading: { state: true },
  };

  static styles = css`
    :host { display: block; min-width: 0; font-size: var(--cr-font-size-md, 0.85rem); color: var(--cr-text); }
    .usage { display: flex; flex-direction: column; gap: var(--cr-space-2); min-width: 0; }
    .head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--cr-space-2); }
    .kpis { display: flex; flex-direction: column; gap: var(--cr-space-1); }
    .kpi, .limits li { display: flex; flex-wrap: wrap; align-items: center; gap: var(--cr-space-1) var(--cr-space-2); min-width: 0; }
    .label { min-width: 6rem; color: var(--cr-text); overflow-wrap: anywhere; }
    .value { font-variant-numeric: tabular-nums; }
    h4 { margin: var(--cr-space-2) 0 0; font-size: var(--cr-font-size-sm, 0.8rem); color: var(--cr-text-muted); }
    .limits { display: flex; flex-direction: column; gap: var(--cr-space-1); margin: 0; padding: 0; list-style: none; }
    .bar { display: inline-block; width: 6rem; height: 0.5rem; border-radius: var(--cr-radius-sm); background: var(--cr-border-strong); overflow: hidden; }
    .fill { display: block; height: 100%; background: var(--cr-success); }
    .fill[data-level='mid'] { background: var(--cr-warn); }
    .fill[data-level='high'] { background: var(--cr-error); }
    .muted { color: var(--cr-text-muted); }
    .error { color: var(--cr-error); }
  `;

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
    const query = new URLSearchParams(usageWidgetSummaryQuery({ chatId: this.chatId }));
    const [summary, limits] = await Promise.all([read(`/api/usage/summary?${query}`), read('/api/usage/plan-limits')]);
    if (seq !== this._loadSeq) return;
    this._model = buildUsageWidgetModel(summary, limits);
    this._loading = false;
  }

  render() {
    return renderUsageWidgetBody({ model: this._model, loading: this._loading, chatId: this.chatId, onRefresh: () => { void this.load(); } });
  }
}

if (!customElements.get('cr-usage-widget')) customElements.define('cr-usage-widget', CrUsageWidget);

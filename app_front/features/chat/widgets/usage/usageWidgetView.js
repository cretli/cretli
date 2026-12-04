/**
 * Lit templates of the read-only `usage` chat widget. Stateless: the view model comes from
 * lib/chat-widgets/types/usage.js, so the states render the same way in node tests and the browser.
 */
import { html, nothing } from 'lit';
import { styleMap } from 'lit/directives/style-map.js';
import { t } from '../../../../i18n/index.js';
import { resolvePlanWindowTypeLabel } from '../../../usage/planLimitsView.js';

/** @param {number} value */
function formatTokens(value) {
  try { return new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(value); } catch { return String(value); }
}

/** @param {number} value */
function formatUsd(value) {
  return `$${value.toFixed(2)}`;
}

/** @param {string} iso */
function defaultFormatTime(iso) {
  const date = new Date(iso);
  if (!iso || Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });
}

/**
 * @param {{ tokens: number, usd: number, estimatedUsd: number, runs: number }} row
 * @param {string} labelKey
 */
function kpiRow(row, labelKey) {
  return html`<div class="kpi" data-usage-kpi=${labelKey}>
    <span class="label">${t(labelKey)}</span>
    <span class="value">${t('chatWidgets.usage.tokens', { tokens: formatTokens(row.tokens) })}</span>
    <span class="value">${t('chatWidgets.usage.cost', { usd: formatUsd(row.usd), estimated: formatUsd(row.estimatedUsd) })}</span>
    <span class="muted">${t('chatWidgets.usage.runs', { runs: row.runs })}</span>
  </div>`;
}

/**
 * @param {{
 *   model: ReturnType<typeof import('../../../../../lib/chat-widgets/types/usage.js').buildUsageWidgetModel> | null,
 *   loading?: boolean,
 *   chatId?: string,
 *   onRefresh?: () => void,
 *   formatTime?: (iso: string) => string,
 * }} input
 */
export function renderUsageWidgetBody({ model, loading = false, chatId = '', onRefresh, formatTime = defaultFormatTime }) {
  const refresh = html`<cr-bar-button data-action="refresh" ?disabled=${loading} @click=${() => onRefresh?.()}>${t('chatWidgets.usage.refresh')}</cr-bar-button>`;
  if (!model) return html`<div class="muted">${t('chatWidgets.loading')}</div>`;
  return html`<section class="usage" data-usage-scope=${chatId ? 'chat' : 'all'}>
    <div class="head"><strong>${t(chatId ? 'chatWidgets.usage.titleChat' : 'chatWidgets.usage.title')}</strong>${refresh}</div>
    ${model.summaryAvailable && model.total ? html`<div class="kpis">
      ${kpiRow(model.total, 'chatWidgets.usage.range7d')}
      ${model.today ? kpiRow(model.today, 'chatWidgets.usage.today') : nothing}
      ${model.month ? kpiRow(model.month, 'chatWidgets.usage.month') : nothing}
    </div>` : html`<div class="error" data-usage-part="summary">${t('chatWidgets.usage.summaryUnavailable')}</div>`}
    <h4>${t('chatWidgets.usage.limits')}</h4>
    ${!model.limitsAvailable ? html`<div class="error" data-usage-part="limits">${t('chatWidgets.usage.limitsUnavailable')}</div>`
    : model.limits.length ? html`<ul class="limits">${model.limits.map((limit) => html`<li data-harness=${limit.harness}>
      <span class="label">${limit.harness} · ${resolvePlanWindowTypeLabel(limit.window, t)}</span>
      ${limit.utilization == null ? html`<span class="muted">${t('chatWidgets.usage.unknownPercent')}</span>` : html`<span class="bar" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow=${String(Math.round(limit.utilization))}><span class="fill" data-level=${limit.utilization >= 90 ? 'high' : limit.utilization >= 70 ? 'mid' : 'low'} style=${styleMap({ width: `${limit.utilization}%` })}></span></span><span>${t('chatWidgets.usage.used', { percent: Math.round(limit.utilization) })}</span>`}
      ${limit.resetsAt ? html`<span class="muted">${t('chatWidgets.usage.resets', { time: formatTime(limit.resetsAt) })}</span>` : nothing}
      ${limit.expired ? html`<span class="muted">${t('chatWidgets.usage.expired')}</span>` : nothing}
    </li>`)}</ul>` : html`<div class="muted">${t('chatWidgets.usage.noLimits')}</div>`}
    ${model.lockouts.length ? html`<h4>${t('chatWidgets.usage.lockouts')}</h4><ul class="limits">${model.lockouts.map((lockout) => html`<li data-lockout=${lockout.harness}>
      <span class="label">${lockout.harness}${lockout.model ? ` / ${lockout.model}` : ''}</span>
      ${lockout.resetAt ? html`<span class="muted">${t('chatWidgets.usage.lockedUntil', { time: formatTime(lockout.resetAt) })}</span>` : nothing}
    </li>`)}</ul>` : nothing}
  </section>`;
}

/**
 * Lit templates of the read-only `usage` chat widget. Stateless: the view model comes from
 * lib/chat-widgets/types/usage.js, so the states render the same way in node tests and the browser.
 */
import { html, nothing } from 'lit';
import { t, getCurrentLang } from '../../../../i18n/index.js';
import { computePace } from '../../../usage/planPace.js';
import { renderPace, resolvePlanWindowTypeLabel } from '../../../usage/planLimitsView.js';

/** @param {number} value */
function formatTokens(value) {
  try { return new Intl.NumberFormat(getCurrentLang(), { notation: 'compact', maximumFractionDigits: 1 }).format(value); } catch { return String(value); }
}

/** @param {number} value */
function formatUsd(value) {
  return value.toLocaleString(getCurrentLang(), { minimumFractionDigits: 2, maximumFractionDigits: value > 0 && value < 0.01 ? 6 : 2 });
}

/** @param {string} iso */
function defaultFormatTime(iso) {
  const date = new Date(iso);
  if (!iso || Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(getCurrentLang(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/**
 * @param {{ tokens: number, usd: number, estimatedUsd: number, runs: number }} row
 * @param {string} labelKey
 */
function kpiRow(row, labelKey) {
  return html`<tbody data-usage-kpi=${labelKey}>
    <tr>
      <th scope="row">${t(labelKey)}</th>
      <td>${formatUsd(row.usd)}</td>
      <td>${formatUsd(row.estimatedUsd)}</td>
    </tr>
    <tr><td colspan="3"><div class="head">
      <span>${t('chatWidgets.usage.tokens', { tokens: formatTokens(row.tokens) })}</span>
      <span>${t('chatWidgets.usage.runs', { runs: row.runs.toLocaleString(getCurrentLang()) })}</span>
    </div></td></tr>
  </tbody>`;
}

function limitRow(limit, formatTime, now) {
  const value = limit.utilization;
  const resetMs = Date.parse(limit.resetsAt);
  const pace = value != null && !limit.stale && resetMs > now
    ? computePace({ type: limit.window, resetMs, now, used: value }) : null;
  const weekly = pace?.ticks === 7 && pace.elapsed > 0;
  const remaining = value == null ? 0 : Number((100 - value).toFixed(6));
  const level = value >= 90 ? 'high' : value >= 70 ? 'mid' : 'low';
  const windowLabel = resolvePlanWindowTypeLabel(limit.window, t);
  const name = limit.harness.charAt(0).toUpperCase() + limit.harness.slice(1);
  const percent = value == null ? null : value >= 99.5 && value < 100 ? 99 : Math.round(value);
  return html`<li data-harness=${limit.harness}>
    <div class="limit-heading">
      <strong>${name}</strong>
      ${value == null ? html`<small>${t('chatWidgets.usage.unknownPercent')}</small>`
        : html`<strong data-level=${level}>${t('chatWidgets.usage.used', { percent })}</strong>`}
    </div>
    <div class="head"><span>${windowLabel}</span>
      ${weekly ? html`<strong>${t('usage.planRemaining', { percent:
        (remaining / 100).toLocaleString(getCurrentLang(), { style: 'percent', maximumFractionDigits: 1 }) })}</strong>` : nothing}
    </div>
    ${weekly ? renderPace(remaining, pace, t, getCurrentLang()) : value == null ? nothing : html`
      <cr-meter .value=${percent} .label=${name + ' · ' + windowLabel}></cr-meter>`}
    ${limit.resetsAt ? html`<small>${t('chatWidgets.usage.resets', { time: formatTime(limit.resetsAt) })}</small>` : nothing}
    ${limit.expired || limit.stale ? html`<small class="warning">${t(limit.expired ? 'chatWidgets.usage.expired' : 'chatWidgets.usage.stale')}</small>` : nothing}
  </li>`;
}

/**
 * @param {{
 *   model: ReturnType<typeof import('../../../../../lib/chat-widgets/types/usage.js').buildUsageWidgetModel> | null,
 *   loading?: boolean,
 *   embedded?: boolean,
 *   now?: number,
 *   chatId?: string,
 *   onRefresh?: () => void,
 *   formatTime?: (iso: string) => string,
 * }} input
 */
export function renderUsageWidgetBody({ model, now = Date.now(), embedded = false, loading = false, chatId = '', onRefresh, formatTime = defaultFormatTime }) {
  const refresh = html`<cr-bar-button size="small" data-action="refresh" ?disabled=${loading} @click=${() => onRefresh?.()}>${t('chatWidgets.usage.refresh')}</cr-bar-button>`;
  if (!model) return html`<div class="muted">${t('chatWidgets.loading')}</div>`;
  const known = model.limits.filter(row => row.utilization != null)
    .sort((a, b) => b.utilization - a.utilization);
  const unknown = model.limits.filter(row => row.utilization == null);
  return html`<section class="usage" data-usage-scope=${chatId ? 'chat' : 'all'}>
    ${embedded ? nothing : html`<div class="head"><strong class="title">${t(chatId ? 'chatWidgets.usage.titleChat' : 'chatWidgets.usage.title')}</strong>${refresh}</div>`}
    ${model.summaryAvailable && model.total ? html`<table class="kpis">
      <caption>${t('chatWidgets.usage.currency')}</caption>
      <thead><tr>
        <th scope="col">${t('chatWidgets.usage.period')}</th>
        <th scope="col">${t('chatWidgets.usage.measured')}</th>
        <th scope="col">${t('chatWidgets.usage.estimated')}</th>
      </tr></thead>
      ${model.today ? kpiRow(model.today, 'chatWidgets.usage.today') : nothing}
      ${kpiRow(model.total, 'chatWidgets.usage.range7d')}
      ${model.month ? kpiRow(model.month, 'chatWidgets.usage.month') : nothing}
    </table>` : html`<div class="error" data-usage-part="summary">${t('chatWidgets.usage.summaryUnavailable')}</div>`}
    <h4>${t('chatWidgets.usage.limits')}</h4>
    ${!model.limitsAvailable ? html`<div class="error" data-usage-part="limits">${t('chatWidgets.usage.limitsUnavailable')}</div>`
      : !model.limits.length ? html`<div class="muted">${t('chatWidgets.usage.noLimits')}</div>` : nothing}
    ${known.length ? html`<ul class="limits">${known.map(limit => limitRow(limit, formatTime, now))}</ul>` : nothing}
    ${unknown.length ? html`<details class="cr-disclosure unavailable">
      <summary>${t('chatWidgets.usage.unavailable', { count: unknown.length })}</summary>
      <ul class="limits">${unknown.map(limit => limitRow(limit, formatTime, now))}</ul>
    </details>` : nothing}
    ${model.lockouts.length ? html`<h4>${t('chatWidgets.usage.lockouts')}</h4><ul class="limits">${model.lockouts.map((lockout) => html`<li data-lockout=${lockout.harness}>
      <span class="label">${lockout.harness}${lockout.model ? ` / ${lockout.model}` : ''}</span>
      ${lockout.resetAt ? html`<span class="muted">${t('chatWidgets.usage.lockedUntil', { time: formatTime(lockout.resetAt) })}</span>` : nothing}
    </li>`)}</ul>` : nothing}
  </section>`;
}

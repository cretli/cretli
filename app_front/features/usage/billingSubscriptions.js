/**
 * Settings → Usage: subscriptions section of the billing view.
 *
 * Pure rendering and input building (no DOM, no network) so it is unit-testable.
 * A planned payment is always labelled "planned"; only a confirmed payment is
 * shown as paid. Quota reset is the provider's reading and is shown apart from
 * the payment date. Nothing here buys, renews or cancels at a provider.
 */

import { html, nothing } from 'lit';
import { resolvePlanWindowTypeLabel } from './planLimitsView.js';

export const SUBSCRIPTION_STATES = ['active', 'paused', 'past_due', 'cancelled', 'ended'];

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const CURRENCY_RE = /^[A-Z0-9_]{2,16}$/;

const INCLUDE_CREDIT_RE = /^(\d+(?:[.,]\d+)?)\s*([A-Za-z]{3})\b\s*(.*)$/;

/**
 * Parse the "Includes" text field: items separated by `;`. An item that starts
 * with an amount and a currency ("200 USD API credit") becomes a credit benefit,
 * anything else a plain perk label.
 *
 * @param {unknown} raw
 * @returns {Array<{ label: string, credit?: { amount: string, currency: string } }>}
 */
export function parseIncludesText(raw) {
  return String(raw || '').split(';').map((part) => part.trim()).filter(Boolean).slice(0, 12).map((part) => {
    const match = INCLUDE_CREDIT_RE.exec(part);
    if (!match) return { label: part.slice(0, 200) };
    const rest = match[3].trim();
    return {
      label: (rest || part).slice(0, 200),
      credit: { amount: match[1].replace(',', '.'), currency: match[2].toUpperCase() },
    };
  });
}

/**
 * @param {Record<string, string>} form
 * @returns {{ ok: boolean, input?: any, errors?: string[] }}
 */
export function buildSubscriptionInput(form) {
  const errors = [];
  const label = String(form.label || '').trim();
  const provider = String(form.provider || '').trim();
  const plan = String(form.plan || '').trim();
  const currency = String(form.currency || '').trim().toUpperCase();
  const anchorDate = String(form.anchorDate || '').trim();
  if (!label) errors.push('label_required');
  if (!provider) errors.push('provider_required');
  if (!plan) errors.push('plan_required');
  if (!/^\d+(\.\d+)?$/.test(String(form.amount || '').trim())) errors.push('price_amount_invalid');
  if (!CURRENCY_RE.test(currency)) errors.push('price_currency_invalid');
  if (!DAY_RE.test(anchorDate)) errors.push('anchor_date_invalid');
  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    input: {
      label, provider, plan,
      price: { amount: String(form.amount).trim(), currency },
      cycle: { interval: form.interval === 'year' ? 'year' : 'month', anchorDate },
      harness: String(form.harness || '').trim() || undefined,
      ...(String(form.includes || '').trim() ? { includes: parseIncludesText(form.includes) } : {}),
      source: String(form.source || 'manual').trim() || 'manual',
    },
  };
}

/**
 * @param {Record<string, string>} form
 * @returns {{ ok: boolean, input?: any, errors?: string[] }}
 */
export function buildPaymentInput(form) {
  const errors = [];
  const currency = String(form.currency || '').trim().toUpperCase();
  const evidence = String(form.providerTransactionId || '').trim();
  if (!DAY_RE.test(String(form.dueDate || ''))) errors.push('due_date_invalid');
  if (!DAY_RE.test(String(form.paidAt || ''))) errors.push('paid_at_invalid');
  if (!/^\d+(\.\d+)?$/.test(String(form.amount || '').trim())) errors.push('paid_amount_invalid');
  if (!CURRENCY_RE.test(currency)) errors.push('paid_currency_invalid');
  if (!evidence) errors.push('payment_evidence_required');
  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    input: {
      dueDate: form.dueDate, paidAt: form.paidAt, paid: { amount: String(form.amount).trim(), currency },
      providerTransactionId: evidence, source: 'manual',
    },
  };
}

/** @param {any} limit */
function limitView(limit, t) {
  const known = limit.utilization != null && Number.isFinite(Number(limit.utilization));
  const pct = known ? `${limit.utilization}%` : t('billing.subLimitUnknown');
  const reset = limit.resetsAt
    ? t(limit.resetElapsed ? 'billing.subLimitResetElapsed' : 'billing.subLimitResets', { at: String(limit.resetsAt).slice(0, 16).replace('T', ' ') })
    : t('billing.subLimitNoReset');
  const label = resolvePlanWindowTypeLabel(limit.rateLimitType, t);
  return html`<li class="billing-plan-limit">
    <div class="billing-plan-limit-head"><span class="billing-plan-limit-label">${label}</span><span class="billing-plan-limit-left">${pct}</span></div>
    ${known ? html`<cr-meter value=${Number(limit.utilization)} label=${`${label}: ${pct}`}></cr-meter>` : nothing}
    <div class="cr-hint">${reset}</div>
  </li>`;
}

/** @param {string} state */
function stateTone(state) {
  if (state === 'active') return 'ok';
  if (state === 'past_due') return 'error';
  if (state === 'paused') return 'warn';
  return 'muted';
}

/**
 * @param {{ subscriptions?: any[], cash?: any, suggestions?: any[] }} data
 * @param {{ t: (key: string, vars?: any) => string }} deps
 * @returns {import('lit').TemplateResult}
 */
export function renderSubscriptionsView(data, { t }) {
  const subs = Array.isArray(data?.subscriptions) ? data.subscriptions : [];
  const suggestions = Array.isArray(data?.suggestions) ? data.suggestions : [];
  const cash = Object.entries(data?.cash || {});
  const rows = subs.map((s) => {
    const next = s.nextPayment
      ? t('billing.subNextPlanned', { date: s.nextPayment.dueDate })
      : t('billing.subNoNext');
    const awaiting = s.awaitingConfirmation
      ? html`<p class="billing-plan-next" data-tone="warn"><span class="mdi mdi-alert-circle-outline" aria-hidden="true"></span>${t('billing.subAwaiting', { date: s.awaitingConfirmation.dueDate })}</p>` : nothing;
    const limits = (s.limits || []).length
      ? html`<ul class="billing-plan-limits">${s.limits.map((l) => limitView(l, t))}</ul>`
      : html`<p class="cr-hint">${t('billing.subNoLimits')}</p>`;
    return html`<article class="cr-card billing-plan-card billing-subscription" data-sub-id=${s.id}>
      <header class="billing-plan-head">
        <div class="billing-plan-name">
          <strong>${s.label}</strong>
          <span class="cr-hint">${s.provider} · ${s.plan}</span>
        </div>
        <span class="usage-badge" data-tone=${stateTone(s.state)}>${t(`billing.subState_${s.state}`)}</span>
      </header>
      <p class="billing-plan-next"><span class="mdi mdi-cash" aria-hidden="true"></span><strong>${s.price.value} ${s.price.currency}</strong> / ${t(`billing.subInterval_${s.cycle.interval}`)}</p>
      <p class="billing-plan-next"><span class="mdi mdi-calendar-blank-outline" aria-hidden="true"></span>${next}</p>${awaiting}
      ${(s.includes || []).length ? html`<div class="billing-plan-section">
        <span class="billing-plan-section-title">${t('billing.summaryColIncludes')}</span>
        <ul class="billing-plan-includes">${s.includes.map((inc) => html`<li>${inc.credit ? `${inc.label} (${inc.credit.value} ${inc.credit.currency})` : inc.label}</li>`)}</ul>
      </div>` : nothing}
      <div class="billing-plan-section">${limits}</div>
      <div class="billing-plan-actions">
        <cr-bar-button data-billing-action="sub-confirm" data-sub-id=${s.id}>${t('billing.subConfirmPayment')}</cr-bar-button>
        <cr-bar-button data-billing-action="sub-state" data-sub-id=${s.id}>${t('billing.subRecordState')}</cr-bar-button>
      </div></article>`;
  });
  const cashView = cash.length
    ? html`<p class="cr-hint">${t('billing.subCash', { totals: cash.map(([c, v]) => `${v} ${c}`).join(', ') })}</p>` : nothing;
  const hints = suggestions.length
    ? html`<p class="cr-hint">${t('billing.subSuggest', { services: suggestions.map((x) => x.service).join(', ') })}</p>` : nothing;
  return html`<h5 class="usage-group-title">${t('billing.subTitle')}<span class="usage-group-count">${rows.length}</span></h5>
    <p class="cr-hint">${t('billing.subHint')}</p>
    ${rows.length ? html`<div class="billing-card-grid">${rows}</div>` : html`<p class="cr-hint">${t('billing.subEmpty')}</p>`}${cashView}${hints}`;
}

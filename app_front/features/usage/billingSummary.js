/**
 * Settings → Usage → Billing: one-glance summary at the top of the tab.
 *
 * Shows what the active subscriptions cost per month (per currency, never
 * converted), what each plan bundles (e.g. monthly API credit), and every
 * prepaid wallet with its balance and the grants that expire, with the share
 * estimated to remain (earliest-expiring credit is assumed to be spent first).
 * Each plan row also shows the quota windows of the harness it powers, so
 * money, credits and plan limits read as one "packages" view.
 * Pure rendering: data comes from `GET /api/credit-ledger/summary`.
 */

import { html, nothing } from 'lit';
import { resolvePlanWindowTypeLabel } from './planLimitsView.js';
import { billingLinksFor, renderBillingLinkList } from '../settings/harnessBillingLinks.js';

/**
 * @param {Record<string, string> | undefined} totals
 * @returns {string}
 */
export function formatCurrencyTotals(totals) {
  const entries = Object.entries(totals || {}).filter(([, v]) => v !== undefined && v !== null);
  return entries.map(([cur, v]) => `${v} ${cur}`).join(' + ');
}

/**
 * @param {any} include
 * @param {(key: string, vars?: any) => string} t
 */
function includeLabel(include, t) {
  if (!include?.credit) return include?.label || '';
  return t('billing.summaryIncludeCredit', {
    label: include.label,
    amount: `${include.credit.value} ${include.credit.currency}`,
  });
}

/**
 * Plan quota windows of the harness the subscription powers (Usage → Limits data).
 *
 * @param {any[]} windows
 * @param {(key: string, vars?: any) => string} t
 */
function planWindowsCell(windows, t) {
  if (!windows.length) return html`<p class="cr-hint">${t('billing.summaryLimitsNone')}</p>`;
  return html`<ul class="billing-plan-limits">${windows.map((w) => {
    const label = resolvePlanWindowTypeLabel(w.rateLimitType, t);
    const known = typeof w.remainingPercent === 'number' && Number.isFinite(w.remainingPercent);
    const left = known
      ? t('billing.summaryLimitLeft', { percent: Math.round(w.remainingPercent) })
      : t('billing.summaryLimitUnknown');
    const low = known && w.remainingPercent <= 20;
    return html`<li class="billing-plan-limit">
      <div class="billing-plan-limit-head">
        <span class="billing-plan-limit-label">${label}</span>
        <span class=${low ? 'billing-summary-soon' : 'billing-plan-limit-left'}>${left}</span>
      </div>
      ${known ? html`<cr-meter value=${100 - w.remainingPercent} label=${`${label}: ${left}`}></cr-meter>` : nothing}
      ${w.resetsAt || w.stale ? html`<div class="cr-hint">${w.resetsAt
        ? t('billing.summaryLimitReset', { date: String(w.resetsAt).slice(0, 16).replace('T', ' ') })
        : nothing}${w.stale ? html` · ${t('billing.summaryLimitStale')}` : nothing}</div>` : nothing}
    </li>`;
  })}</ul>`;
}

/**
 * One plan as a card: name and price first, then what it bundles and how much
 * of its quota windows is left. Cards wrap on a phone where the old five-column
 * table was cut off.
 *
 * @param {any} row
 * @param {(key: string, vars?: any) => string} t
 */
function subscriptionCard(row, t) {
  const includes = Array.isArray(row.includes) ? row.includes : [];
  const windows = Array.isArray(row.planWindows) ? row.planWindows : [];
  const links = billingLinksFor(row.harness);
  return html`<article class="cr-card billing-plan-card" data-summary-sub=${row.id}>
    <header class="billing-plan-head">
      <div class="billing-plan-name">
        <strong>${row.label}</strong>
        <span class="cr-hint">${row.provider}${row.plan ? ` · ${row.plan}` : ''}</span>
      </div>
      <div class="billing-plan-price">
        <strong>${row.price.value} ${row.price.currency}</strong>
        <span class="cr-hint">${t(`billing.subInterval_${row.interval}`)}</span>
      </div>
    </header>
    <p class="billing-plan-next"><span class="mdi mdi-calendar-blank-outline" aria-hidden="true"></span>${t('billing.summaryColNextPayment')}: <strong>${row.nextPaymentDate || '—'}</strong></p>
    <div class="billing-plan-section">
      <span class="billing-plan-section-title">${t('billing.summaryColIncludes')}</span>
      ${includes.length
        ? html`<ul class="billing-plan-includes">${includes.map((inc) => html`<li>${includeLabel(inc, t)}</li>`)}</ul>`
        : html`<p class="cr-hint">${t('billing.summaryIncludesNone')}</p>`}
    </div>
    <div class="billing-plan-section">
      <span class="billing-plan-section-title">${t('billing.summaryColLimits')}</span>
      ${planWindowsCell(windows, t)}
    </div>
    ${links.length
      ? html`<details class="billing-summary-links cr-disclosure"><summary>${t('billingLinks.title')}</summary>${renderBillingLinkList(links, t)}</details>`
      : nothing}
  </article>`;
}

/**
 * Admin API cost error; an unknown code falls back to a generic line instead
 * of the raw key or an empty paragraph.
 *
 * @param {string} code
 * @param {(key: string, vars?: any) => string} t
 * @returns {string}
 */
function costErrorText(code, t) {
  const key = `billing.costError_${code}`;
  const text = t(key);
  return text && text !== key ? text : t('billing.costError_unknown');
}

/**
 * @param {any} wallet
 * @param {(key: string, vars?: any) => string} t
 * @param {number} soonDays
 */
function walletCard(wallet, t, soonDays) {
  const expiring = (wallet.expiring || []).filter((e) => Number(e.estimatedRemaining) > 0);
  const next = wallet.nextExpiry;
  const soon = next && next.daysLeft <= soonDays;
  return html`<article class="cr-card billing-wallet-card" data-summary-wallet=${wallet.accountId}>
    <header class="billing-plan-head">
      <div class="billing-plan-name">
        <strong>${wallet.label || wallet.accountId}</strong>
        <span class="cr-hint">${wallet.observedAt
          ? t('billing.summaryBalanceObserved', { at: String(wallet.observedAt).slice(0, 10) })
          : t('billing.summaryBalanceBooked')}</span>
      </div>
      <div class="billing-plan-price">
        <strong>${wallet.projectedBalance ?? wallet.balance} ${wallet.currency}</strong>
      </div>
    </header>
    ${wallet.projectedBalance ? html`<p class="cr-hint">${t('billing.summaryProjected', {
      reading: `${wallet.balance} ${wallet.currency}`, spent: `${wallet.providerCost.approximate ? '~' : ''}${wallet.providerCost.spentSinceReading} ${wallet.currency}`,
    })}</p>` : nothing}
    ${wallet.providerCost?.error ? html`<p class="cr-hint">${costErrorText(wallet.providerCost.error, t)}</p>` : nothing}
    <p class="billing-plan-next"><span class="mdi mdi-timer-sand" aria-hidden="true"></span>${next
      ? html`<span class=${soon ? 'billing-summary-soon' : ''}>${t(next.remainingSource === 'reading' ? 'billing.summaryExpiryRead' : 'billing.summaryExpiry', {
        amount: `${next.estimatedRemaining} ${wallet.currency}`, date: String(next.expiresAt).slice(0, 10), days: next.daysLeft,
      })}</span>${expiring.length > 1
        ? html` <span class="cr-hint">${t('billing.summaryMoreExpiries', { count: expiring.length - 1 })}</span>` : nothing}`
      : html`<span class="cr-hint">${t('billing.summaryNoExpiry')}</span>`}</p>
  </article>`;
}

/**
 * @param {any} data `GET /api/credit-ledger/summary` payload
 * @param {{ t: (key: string, vars?: any) => string }} deps
 * @returns {import('lit').TemplateResult}
 */
export function renderBillingSummary(data, { t }) {
  const subs = data?.subscriptions || {};
  const credits = data?.credits || {};
  const subRows = Array.isArray(subs.rows) ? subs.rows : [];
  const wallets = Array.isArray(credits.wallets) ? credits.wallets : [];
  const soonDays = Number(data?.expiringSoonDays) || 30;
  const monthly = formatCurrencyTotals(subs.monthlyTotals);
  const yearly = formatCurrencyTotals(subs.yearlyTotals);
  const included = formatCurrencyTotals(subs.includedCreditPerCycle);
  const balance = formatCurrencyTotals(credits.totals);
  const expiringSoon = formatCurrencyTotals(credits.expiringSoon);
  return html`<section class="billing-summary" aria-labelledby="billing-summary-title">
    <h5 id="billing-summary-title" class="cr-section-title">${t('billing.summaryTitle')}</h5>
    <div class="billing-summary-kpis">
      <div class="cr-card billing-summary-kpi">
        <span class="cr-hint">${t('billing.summarySubscriptionsMonthly')}</span>
        <strong>${monthly || '0'}</strong>
        ${yearly ? html`<span class="cr-hint">${t('billing.summaryYearlyToo', { totals: yearly })}</span>` : nothing}
      </div>
      <div class="cr-card billing-summary-kpi">
        <span class="cr-hint">${t('billing.summaryIncludedCredit')}</span>
        <strong>${included || '—'}</strong>
      </div>
      <div class="cr-card billing-summary-kpi">
        <span class="cr-hint">${t('billing.summaryCreditsLeft')}</span>
        <strong>${balance || '0'}</strong>
      </div>
      <div class="cr-card billing-summary-kpi">
        <span class="cr-hint">${t('billing.summaryExpiringSoon', { days: soonDays })}</span>
        <strong class=${expiringSoon ? 'billing-summary-soon' : ''}>${expiringSoon || '—'}</strong>
      </div>
    </div>
    <h5 class="usage-group-title">${t('billing.summaryColPlan')}<span class="usage-group-count">${subRows.length}</span></h5>
    ${subRows.length
      ? html`<div class="billing-card-grid">${subRows.map((row) => subscriptionCard(row, t))}</div>`
      : html`<p class="cr-hint">${t('billing.subEmpty')}</p>`}
    ${wallets.length ? html`<h5 class="usage-group-title">${t('billing.summaryColWallet')}<span class="usage-group-count">${wallets.length}</span></h5>
      <div class="billing-card-grid">${wallets.map((w) => walletCard(w, t, soonDays))}</div>` : nothing}
    <p class="cr-hint">${t('billing.summaryEstimateHint')}</p>
  </section>`;
}

import { html, nothing } from 'lit';
import { t, getCurrentLang } from '../../../../i18n/index.js';
import { apiKeyCycle } from '../../../usage/apiKeyCycle.js';
import { keyPanels, providerName, featureName } from '../../../usage/apiKeyReport.js';

export function renderKeyReport(data) {
  if (!data) return html`<div class="error">${t('usage.keyCosts')} · ${t('usage.loadFailed')}</div>`;
  const currency = new Intl.NumberFormat(getCurrentLang(), { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
  const price = (micros, missing = 0) => missing && !micros ? '—' : currency.format(micros / 1e6);
  const rows = data.rows.filter(row => row.day.startsWith(data.today.slice(0, 7)));
  const missing = rows.reduce((sum, row) => sum + row.missing, 0);
  const total = rows.reduce((sum, row) => sum + row.micros, 0);
  const today = rows.filter(row => row.day === data.today);
  const dates = new Intl.DateTimeFormat(getCurrentLang(), { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const date = day => dates.format(new Date(day));
  const panels = keyPanels(data).map(panel => ({
    ...panel, month: apiKeyCycle(data.today, rows.filter(row => row.provider === panel.provider), 1, 0),
  })).filter(p => p.budget || p.month.keys.length)
    .sort((a, b) => b.month.micros - a.month.micros);
  return html`<section class="keys">
    <div class="totals">
      <div><small>${t('usage.keyMonth')}</small>
        <strong class="amount">${price(total, missing)}</strong></div>
      <div><small>${t('usage.keyToday')}</small>
        <strong>${price(today.reduce((sum, row) => sum + row.micros, 0), today.some(row => row.missing) ? 1 : 0)}</strong></div>
    </div>
    <div class="head"><small>${date(data.today.slice(0, 8) + '01')} – ${date(data.today)} UTC</small>
      <small>${t('usage.keyCount', { count: new Set(rows.map(row => row.keyTag)).size })}</small></div>
    ${missing ? html`<small class="warning">${t('usage.keyMissing', { count: missing })}</small>` : nothing}
    ${!panels.length ? html`<small>${t('usage.keyEmpty')}</small>` : nothing}
    ${panels.map(({ provider, cycle, month, budget }) => {
      const level = cycle.percent >= 100 ? 'error' : cycle.percent >= 80 ? 'warning' : '';
      const share = total ? month.micros / total : 0;
      return html`<details class="cr-disclosure">
        <summary><div class="summary-main">
          <span class="line"><strong>${providerName(provider)}</strong><strong>${price(month.micros, month.missing)}</strong></span>
          ${total && (month.micros || !month.missing) ? html`<span class="share">
            <cr-meter tone="accent" .value=${share * 100} .label=${t('usage.keyShare')}></cr-meter>
            <small>${share.toLocaleString(getCurrentLang(), { style: 'percent', maximumFractionDigits: 1 })}</small>
          </span>` : nothing}
          ${budget ? html`<small class=${level}>${t('usage.keyPool', { date: date(cycle.start) })} ·
            ${price(cycle.micros, cycle.missing)} / ${currency.format(budget)} · ${cycle.percent}%</small>
            ${cycle.missing ? html`<small class="warning">${t('usage.keyMissing', { count: cycle.missing })}</small>` : nothing}` : nothing}
        </div></summary>
        ${month.keys.map(key => html`
          <div class="head"><code>${key.tag}</code><strong>${price(key.micros, Number(key.rows.some(r => r.missing)))}</strong></div>
          ${key.rows.map(row => html`<div class="head"><small>${row.model} · ${featureName(row)}</small>
            <span>${price(row.micros, row.missing)}</span></div>`)}
        `)}
      </details>`;
    })}
    ${data.recent?.length ? html`<details class="cr-disclosure">
      <summary><span class="line summary-main">${t('usage.keyHistory')}<small>${data.recent.length}</small></span></summary>
      ${data.recent.map(call => html`<div class="line entry">
        <div>${featureName(call)}<small>${providerName(call.provider)} · ${call.model} · ${call.keyTag}</small>
          <small>${new Date(call.at).toLocaleString(getCurrentLang(), { dateStyle: 'short', timeStyle: 'short' })}</small></div>
        <strong>${Number.isFinite(call.usd) ? currency.format(call.usd) : '—'}</strong>
      </div>`)}
    </details>` : nothing}
  </section>`;
}

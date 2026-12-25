import { html, nothing } from 'lit';
import { getApiKeyCosts } from '../../core/api/usage.js';
import { t, getCurrentLang } from '../../i18n/index.js';
import { renderUsage } from './usageDom.js';
import { apiKeyCycle } from './apiKeyCycle.js';

import { providerName, featureName, keyPanels } from './apiKeyReport.js';

let revision = 0;

export async function refreshApiKeyCosts(host, compact = false) {
  if (!host) return;
  const current = ++revision;
  const reload = () => refreshApiKeyCosts(host, compact);
  renderUsage(host, html`<p class="settings-hint" role="status">${t('usage.loading')}</p>`);
  const data = await getApiKeyCosts().catch(() => null);
  if (current !== revision) return;
  if (!data?.ok) {
    renderUsage(host, html`<p class="settings-hint">${t('usage.keyCosts')} · ${t('usage.loadFailed')}</p>
      <cr-bar-button @click=${reload}>${t('usage.retry')}</cr-bar-button>`);
    return;
  }
  const currency = new Intl.NumberFormat(getCurrentLang(), { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
  const usd = micros => currency.format(micros / 1e6);
  const panels = keyPanels(data);
  const dates = new Intl.DateTimeFormat(getCurrentLang(), { day: 'numeric', month: 'short', timeZone: 'UTC' });
  const date = day => dates.format(new Date(day));
  const recent = data.recent || [];
  const total = data.rows.filter(row => row.day.startsWith(data.today.slice(0, 7)));
  const missing = total.reduce((sum, row) => sum + row.missing, 0);
  const amount = (micros, unknown) => unknown && !micros ? '—' : usd(micros);
  const warning = count => count ? html`<small class="key-warning">${t('usage.keyMissing', { count })}</small>` : nothing;
  let expanded = false;

  function paint() {
    renderUsage(host, html`
      <div class="key-line">
        <h3>${t('usage.keyCosts')}</h3>
        <cr-bar-button @click=${reload} aria-label=${t('usage.keyReload')} title=${t('usage.keyReload')}>
          <span class="mdi mdi-refresh" aria-hidden="true"></span>
        </cr-bar-button>
      </div>
      <div class="key-line key-total">
        <div><small>${t('usage.keyMonth')} · ${date(data.today.slice(0, 8) + '01')} – ${date(data.today)} UTC</small>
          <strong>${amount(total.reduce((sum, row) => sum + row.micros, 0), missing)}</strong>
          ${warning(missing)}
        </div>
        <cr-badge tone="info">${t('usage.keyCount', { count: new Set(total.map(row => row.keyTag)).size })}</cr-badge>
      </div>
      ${compact ? nothing : html`<p class="settings-hint">${t('usage.keyHint')}</p>`}
      <div class="key-grid">
      ${panels.map(panel => {
        const { provider, cycle, day, budget } = panel;
        const save = event => {
          const box = event.currentTarget.closest('details');
          const [amount, reset] = box.querySelectorAll('cr-bar-input');
          const next = { budget: Number(amount.value), day: Number(reset.value) };
          const error = box.querySelector('[role=status]');
          if (amount.value === '' || !Number.isInteger(next.day) || next.day < 1 || next.day > 31 ||
              !Number.isFinite(next.budget) || (next.budget !== 0 && next.budget < 0.01)) {
            error.textContent = t('usage.keyInvalid');
            return;
          }
          try { localStorage.setItem(panel.storage, JSON.stringify(next)); }
          catch { error.textContent = t('usage.keyFailed'); return; }
          Object.assign(panel, next);
          panel.cycle = apiKeyCycle(data.today, data.rows.filter(row => row.provider === provider), next.day, next.budget);
          paint();
          error.textContent = t('usage.keySaved');
        };
        return html`
          <article class="settings-usage-kpi">
            <div class="key-line"><strong>${providerName(provider)}</strong>
              <small>${date(cycle.start)} – ${date(data.today)}</small></div>
            <div class="key-line">
              <strong class="key-value">${amount(cycle.micros, cycle.missing)}</strong>
              <small>${budget ? html`/ ${currency.format(budget)} · ${cycle.percent}%` : t('usage.keyNoBudget')}</small>
            </div>
            ${budget ? html`
              <progress max="100" value=${Math.min(100, cycle.percent)} aria-label=${providerName(provider)}
                class=${cycle.percent >= 100 ? 'key-over' : cycle.percent >= 80 ? 'key-warning' : ''}></progress>
              ${cycle.percent >= 80 ? html`<strong role="alert" class=${cycle.percent >= 100 ? 'key-over' : 'key-warning'}>
                ${t(cycle.percent >= 100 ? 'usage.keyExceeded' : 'usage.keyWarning', { percent: cycle.percent })}
              </strong>` : nothing}` : nothing}
            ${warning(cycle.missing)}
            ${compact ? nothing : html`
              <details class="cr-disclosure">
                <summary>${t(budget ? 'usage.keyEdit' : 'usage.keySet')}</summary>
                <div class="key-fields">
                  <label>${t('usage.keyBudget')}<cr-bar-input type="number" min="0" step="0.01"
                    aria-label=${t('usage.keyBudget')} .value=${String(budget)}></cr-bar-input></label>
                  <label>${t('usage.keyDay')}<cr-bar-input type="number" min="1" max="31"
                    aria-label=${t('usage.keyDay')} .value=${String(day)}></cr-bar-input></label>
                </div>
                <div class="key-line">
                  <cr-bar-button variant="primary" @click=${save}>${t('usage.keySave')}</cr-bar-button>
                  <span role="status"></span>
                </div>
              </details>
              ${cycle.keys.length ? cycle.keys.map(key => html`
                <details class="cr-disclosure">
                  <summary><span class="mdi mdi-key-outline" aria-hidden="true"></span><span>
                    <code>${key.tag}</code> · ${amount(key.micros, key.rows.some(row => row.missing))}</span></summary>
                  ${key.rows.map(row => html`
                    <div class="key-line key-record">
                      <div>${row.model}<small>${featureName(row)} · ${t('usage.keyTokens', { count: row.tokens.toLocaleString(getCurrentLang()) })}</small>
                      ${warning(row.missing)}</div>
                      <strong>${amount(row.micros, row.missing)}</strong>
                    </div>`)}
                </details>`) : html`<small>${t('usage.keyEmpty')}</small>`}
            `}
          </article>`;
      })}
      </div>
      ${compact ? nothing : html`
        <h4>${t('quickReplies.recentCosts')}</h4>
        ${recent.length ? recent.slice(0, expanded ? recent.length : 5).map(call => html`
          <div class="key-line key-record">
            <div><strong>${featureName(call)}</strong>
              <small>${providerName(call.provider)} · ${call.model} · <code>${call.keyTag}</code></small></div>
            <div class="key-price"><strong>${Number.isFinite(call.usd) ? currency.format(call.usd) : '—'}</strong>
              <small>${new Date(call.at).toLocaleString(getCurrentLang(), { dateStyle: 'short', timeStyle: 'short' })}</small></div>
          </div>`) : html`<small>${t('usage.keyEmpty')}</small>`}
        ${recent.length > 5 ? html`<cr-bar-button @click=${() => { expanded = !expanded; paint(); }}>
          ${t(expanded ? 'usage.keyLess' : 'usage.keyMore', { count: recent.length })}
        </cr-bar-button>` : nothing}
      `}
    `);
  }
  paint();
}

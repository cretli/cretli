/**
 * Settings → Usage → Limits: load, add and close offers with a deadline and
 * show the weekly quota that went unused.
 */

import { html } from 'lit';
import { addUsageLimitOffer, getUsageLimitOffers, setUsageLimitOfferStatus } from '../../../core/api/index.js';
import { getCurrentLang, t } from '../../../i18n/index.js';
import { fromLocalInputValue } from '../../wakeups/scheduledModel.js';
import { clearUsageContent, renderUsage } from '../usageDom.js';
import { feedErrorText, offerErrorText, renderOffersView, renderUnusedWeeksView } from '../limitOffersView.js';

/** @param {string} id @returns {any} */
const byId = (id) => document.getElementById(id);

/** @type {{ offers: any[], unusedWeeks: any[], feed: any, busyId: string }} */
const state = { offers: [], unusedWeeks: [], feed: null, busyId: '' };
let loadId = 0;

/** @param {string} message @param {'error'|''} [tone] */
function setStatus(message, tone = '') {
  const el = byId('usage-offers-status');
  if (!el) return;
  el.textContent = message;
  el.setAttribute('data-tone', tone);
}

function draw() {
  const lang = getCurrentLang();
  renderUsage(byId('usage-offers-list'), renderOffersView(state.offers, { t, lang, onStatus: changeStatus, busyId: state.busyId }));
  renderUsage(byId('usage-unused-weeks'), renderUnusedWeeksView(state.unusedWeeks, { t, lang }));
}

/** @returns {Promise<void>} */
export async function refreshLimitOffersPanel() {
  if (typeof document === 'undefined' || !byId('usage-offers-list')) return;
  const add = byId('usage-offers-add');
  if (add) add.onclick = openLimitOfferDialog;
  const id = ++loadId;
  try {
    const result = await getUsageLimitOffers();
    if (id !== loadId) return;
    if (!result?.ok) throw new Error(result?.error || 'load failed');
    Object.assign(state, { offers: result.offers || [], unusedWeeks: result.unusedWeeks || [], feed: result.feed || null });
    draw();
    setStatus(state.feed?.error ? t('usage.offers.feedProblem', { reason: feedErrorText(state.feed.error, t) }) : '', state.feed?.error ? 'error' : '');
  } catch (error) {
    if (id !== loadId) return;
    console.warn('[usage] offers load failed:', error);
    setStatus(t('usage.offers.loadFailed'), 'error');
  }
}

/** @param {string} id @param {string} status */
async function changeStatus(id, status) {
  if (state.busyId) return;
  state.busyId = id;
  draw();
  let failure = '';
  try {
    const result = await setUsageLimitOfferStatus(id, status);
    if (!result?.ok) failure = offerErrorText(result?.error, t);
  } catch (error) {
    console.warn('[usage] offer status failed:', error);
    failure = t('usage.offers.saveFailed');
  }
  state.busyId = '';
  await refreshLimitOffersPanel();
  draw();
  if (failure) setStatus(failure, 'error');
}

/**
 * @param {string} field
 * @param {string} label
 * @param {{ type?: string, hint?: string, maxLength?: number }} [options]
 */
function formField(field, label, options = {}) {
  const id = `usage-offer-${field}`;
  return html`<cr-form-field>
    <label slot="label" for=${id}>${label}</label>
    <cr-bar-input id=${id} data-field=${field} type=${options.type || 'text'} maxlength=${options.maxLength || 500} aria-label=${label}></cr-bar-input>
    ${options.hint ? html`<span slot="hint">${options.hint}</span>` : ''}
  </cr-form-field>`;
}

/** Date fields use the browser's time zone and are sent as UTC instants. */
function openLimitOfferDialog() {
  const host = byId('usage-offers-dialog-host');
  if (!host) return;
  const close = () => { clearUsageContent(host); };
  let saving = false;
  const save = async () => {
    if (saving) return;
    /** @type {Record<string, string>} */
    const values = {};
    for (const el of host.querySelectorAll('[data-field]')) {
      values[el.getAttribute('data-field') || ''] = String(/** @type {HTMLInputElement} */ (el).value ?? '').trim();
    }
    const status = host.querySelector('[data-dialog-status]');
    const fail = (/** @type {string} */ message) => { if (status) status.textContent = message; };
    saving = true;
    fail('');
    try {
      const result = await addUsageLimitOffer({
        name: values.name || '', provider: values.provider || '', account: values.account || '', url: values.url || '',
        startsAt: fromLocalInputValue(values.startsAt),
        endsAt: fromLocalInputValue(values.endsAt),
      });
      if (!result?.ok) return fail(offerErrorText(result?.error, t));
      close();
      await refreshLimitOffersPanel();
    } catch (error) {
      console.warn('[usage] offer save failed:', error);
      fail(t('usage.offers.saveFailed'));
    } finally {
      saving = false;
    }
  };
  renderUsage(host, html`<cr-dialog size="form" heading=${t('usage.offers.add')} open @cr-dialog-close=${close}>
    ${formField('name', t('usage.offers.name'), { maxLength: 120 })}
    ${formField('provider', t('usage.offers.provider'), { maxLength: 60, hint: t('usage.offers.providerHint') })}
    ${formField('account', t('usage.offers.accountOptional'), { maxLength: 100 })}
    ${formField('startsAt', t('usage.offers.startsAtOptional'), { type: 'datetime-local' })}
    ${formField('endsAt', t('usage.offers.endsAt'), { type: 'datetime-local', hint: t('usage.offers.zoneHint') })}
    ${formField('url', t('usage.offers.urlOptional'))}
    <p class="cr-status" data-dialog-status data-tone="error" role="alert"></p>
    <div slot="actions" class="cr-row">
      <cr-bar-button @click=${close}>${t('usage.offers.cancel')}</cr-bar-button>
      <cr-bar-button variant="primary" @click=${save}>${t('usage.save')}</cr-bar-button>
    </div>
  </cr-dialog>`);
}

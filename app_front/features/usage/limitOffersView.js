/**
 * Settings → Usage → Limits: offers with a deadline and the weekly quota that
 * went unused. Pure templates; loading and saving live in
 * `services/limitOffersPanel.js`. Offer text comes from outside and is only
 * ever rendered as text.
 */

import { html, nothing } from 'lit';
import { formatPercent } from './usageCharts.js';
import { resolvePlanWindowTypeLabel } from './planLimitsView.js';

/** @typedef {(key: string, vars?: object) => string} Translate */

const STATUSES = Object.freeze(['active', 'used', 'skipped', 'expired']);
/** Badge tone per offer status. */
const STATUS_TONE = Object.freeze({ active: 'warn', used: 'ok' });
/** Server error codes with their own message. */
const OFFER_ERRORS = Object.freeze([
  'offer_name_required', 'offer_provider_required', 'offer_end_invalid', 'offer_start_invalid', 'offer_start_after_end',
  'offer_url_invalid', 'offer_already_ended', 'offer_limit_reached', 'offer_not_found', 'offer_status_invalid',
]);
const FEED_ERRORS = Object.freeze([
  'feed_redirect', 'feed_http_error', 'feed_too_large', 'feed_invalid', 'feed_too_many_items', 'feed_timeout',
  'feed_unreachable', 'feed_item_invalid', 'offer_limit_reached',
]);

/** @param {unknown} iso @param {string} lang */
function formatInstant(iso, lang) {
  const ms = Date.parse(String(iso || ''));
  if (!Number.isFinite(ms)) return '—';
  return new Date(ms).toLocaleString(lang || undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/** @param {unknown} code @param {Translate} t */
export function offerErrorText(code, t) {
  return OFFER_ERRORS.includes(String(code)) ? t(`usage.offers.error.${code}`) : t('usage.offers.saveFailed');
}

/** @param {unknown} code @param {Translate} t */
export function feedErrorText(code, t) {
  return t(`usage.offers.error.${FEED_ERRORS.includes(String(code)) ? code : 'feed_unreachable'}`);
}

/** Only web links become clickable, whatever the store contains. @param {unknown} value */
function safeLink(value) {
  try {
    const url = new URL(String(value || ''));
    return ['http:', 'https:'].includes(url.protocol) ? url.href : '';
  } catch {
    return '';
  }
}

/** Claude's free reset is a button on claude.ai. @param {any} offer */
function isClaudeReset(offer) {
  return /claude|anthropic/i.test(String(offer.provider)) && /reset/i.test(String(offer.name));
}

/**
 * @param {any} offer
 * @param {{ t: Translate, lang: string, onStatus: (id: string, status: string) => void, busyId?: string }} ctx
 */
function renderOffer(offer, ctx) {
  const { t, lang, onStatus } = ctx;
  const status = STATUSES.includes(offer.status) ? offer.status : 'expired';
  const link = safeLink(offer.url);
  const busy = ctx.busyId === offer.id;
  const ended = Date.parse(offer.endsAt) <= Date.now();
  return html`<li class="usage-resume-item" data-offer-id=${offer.id}>
    <div class="usage-resume-item-head">
      <span class="usage-resume-item-target">${offer.name}</span>
      <span class="usage-badge" data-tone=${STATUS_TONE[status] || 'muted'}>${t(`usage.offers.status.${status}`)}</span>
    </div>
    <dl class="settings-usage-card-stats">
      <div><dt>${t('usage.offers.provider')}</dt><dd>${offer.provider}</dd></div>
      ${offer.account ? html`<div><dt>${t('usage.offers.account')}</dt><dd>${offer.account}</dd></div>` : nothing}
      ${offer.startsAt ? html`<div><dt>${t('usage.offers.startsAt')}</dt><dd>${formatInstant(offer.startsAt, lang)}</dd></div>` : nothing}
      <div><dt>${t('usage.offers.endsAt')}</dt><dd>${formatInstant(offer.endsAt, lang)}</dd></div>
    </dl>
    ${status === 'active' && isClaudeReset(offer) ? html`<p class="cr-hint">${t('usage.offers.claudeHint')}</p>` : nothing}
    <div class="usage-offer-actions">
      ${link ? html`<a class="usage-link" href=${link} target="_blank" rel="noopener noreferrer">${t('usage.offers.openLink')}</a>` : nothing}
      ${status === 'active' ? html`
        <cr-bar-button size="small" ?disabled=${busy} @click=${() => onStatus(offer.id, 'used')}>${t('usage.offers.markUsed')}</cr-bar-button>
        <cr-bar-button size="small" ?disabled=${busy} @click=${() => onStatus(offer.id, 'skipped')}>${t('usage.offers.markSkipped')}</cr-bar-button>` : nothing}
      ${(status === 'used' || status === 'skipped') && !ended ? html`
        <cr-bar-button size="small" ?disabled=${busy} @click=${() => onStatus(offer.id, 'active')}>${t('usage.offers.markActive')}</cr-bar-button>` : nothing}
    </div>
  </li>`;
}

/**
 * @param {any[]} offers
 * @param {{ t: Translate, lang: string, onStatus: (id: string, status: string) => void, busyId?: string }} ctx
 */
export function renderOffersView(offers, ctx) {
  const list = Array.isArray(offers) ? offers : [];
  const active = list.filter((offer) => offer.status === 'active');
  const closed = list.filter((offer) => offer.status !== 'active');
  return html`
    ${active.length
    ? html`<ul class="usage-resume-list">${active.map((offer) => renderOffer(offer, ctx))}</ul>`
    : html`<p class="cr-hint">${ctx.t('usage.offers.empty')}</p>`}
    ${closed.length ? html`<details class="cr-disclosure">
      <summary>${ctx.t('usage.offers.closed', { count: closed.length })}</summary>
      <ul class="usage-resume-list">${closed.map((offer) => renderOffer(offer, ctx))}</ul>
    </details>` : nothing}`;
}

/** @param {any} week @param {Translate} t */
function weekAccount(week, t) {
  const label = String(week.accountLabel || '');
  return label || (week.isLocal ? t('usage.offers.defaultAccount') : '—');
}

/**
 * Finished weeks, newest first.
 *
 * @param {any[]} weeks
 * @param {{ t: Translate, lang: string }} ctx
 */
export function renderUnusedWeeksView(weeks, { t, lang }) {
  const list = Array.isArray(weeks) ? weeks : [];
  if (!list.length) return html`<p class="cr-hint">${t('usage.unusedWeeks.empty')}</p>`;
  return html`<div class="settings-usage-table-scroll"><table class="settings-usage-table">
    <thead><tr>
      <th>${t('usage.unusedWeeks.reset')}</th><th>${t('usage.offers.account')}</th>
      <th>${t('usage.unusedWeeks.window')}</th><th>${t('usage.unusedWeeks.unused')}</th><th>${t('usage.unusedWeeks.lastReading')}</th>
    </tr></thead>
    <tbody>${list.map((week) => html`<tr>
      <td>${formatInstant(week.resetsAt, lang)}</td>
      <td>${week.harness} · ${weekAccount(week, t)}</td>
      <td>${resolvePlanWindowTypeLabel(week.rateLimitType, t)}</td>
      <td>${formatPercent(Number(week.unusedPercent) / 100, lang)}</td>
      <td>${formatInstant(week.observedAt, lang)}</td>
    </tr>`)}</tbody>
  </table></div>`;
}

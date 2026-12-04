import { html, nothing } from 'lit';
import { formatPercent } from './usageCharts.js';
import { formatErrorTime } from '../harness-health/harnessHealthModel.js';

/**
 * One provider rate-limit window from `payload.planLimits`.
 * @typedef {{
 *   harness?: string,
 *   rateLimitType?: string,
 *   status?: string,
 *   expired?: boolean,
 *   stale?: boolean,
 *   scopeMismatch?: boolean,
 *   utilization?: number | null,
 *   remainingPercent?: number | null,
 *   resetsAt?: string | number | null,
 *   resetInMs?: number | null,
 *   observedAt?: string,
 *   utilizationObservedAt?: string,
 *   source?: string,
 *   forecast?: { beforeReset?: boolean, exhaustsAt?: string | number | null } | null,
 * }} PlanLimitRow
 */

/**
 * One model lockout from `payload.lockouts`.
 * @typedef {{
 *   harness?: string,
 *   model?: string,
 *   rateLimitType?: string,
 *   resetAt?: string | number | null,
 *   resetSource?: string,
 * }} PlanLockoutRow
 */

/** @type {Record<string, string>} */
const WINDOW_TYPE_I18N = Object.freeze({
  five_hour: 'harnessHealth.windowFiveHour',
  seven_day: 'harnessHealth.windowSevenDay',
  seven_day_opus: 'harnessHealth.windowSevenDayOpus',
  seven_day_sonnet: 'harnessHealth.windowSevenDaySonnet',
  seven_day_overage_included: 'harnessHealth.windowSevenDay',
  session: 'harnessHealth.windowSession',
  overage: 'harnessHealth.windowOverage',
});

/** Model pools that share one quota (Antigravity `agy /usage`). */
/** @type {Record<string, string>} */
const PLAN_POOL_I18N = Object.freeze({
  gemini: 'usage.planPoolGemini',
  claude_gpt: 'usage.planPoolClaudeGpt',
});

/** @type {Record<string, string>} */
const STATUS_I18N = Object.freeze({
  allowed: 'harnessHealth.windowAllowed',
  allowed_warning: 'harnessHealth.windowWarning',
  rejected: 'harnessHealth.windowRejected',
});

/** @type {Record<string, string>} */
const SOURCE_I18N = Object.freeze({
  'claude-sdk-rate-limit-event': 'usage.planSourceSdkRateLimit',
  'rate-limit-event': 'usage.planSourceSdkRateLimit',
  'claude-sdk-usage': 'usage.planSourceClaudeUsage',
  'codex-app-server': 'usage.planSourceCodex',
  'antigravity-cli-usage': 'usage.planSourceAntigravityCli',
  'error-text': 'usage.planSourceErrorText',
});

/**
 * @param {unknown} rateLimitType
 * @param {(key: string, vars?: object) => string} t
 * @returns {string}
 */
export function resolvePlanWindowTypeLabel(rateLimitType, t) {
  const raw = String(rateLimitType || '').trim();
  if (!raw) return t('usage.planWindowUnspecified');
  const key = WINDOW_TYPE_I18N[raw];
  if (key) return t(key);
  // `<pool>:<window>` (Antigravity model pools, Codex limit ids): label both parts.
  const sep = raw.lastIndexOf(':');
  if (sep > 0) {
    const windowKey = WINDOW_TYPE_I18N[raw.slice(sep + 1)];
    if (windowKey) {
      const pool = raw.slice(0, sep);
      const poolKey = PLAN_POOL_I18N[pool];
      return `${poolKey ? t(poolKey) : pool} · ${t(windowKey)}`;
    }
  }
  return t('usage.planWindowUnknown', { type: raw });
}

/**
 * @param {unknown} source
 * @param {(key: string, vars?: object) => string} t
 * @returns {string}
 */
function resolvePlanSourceLabel(source, t) {
  const raw = String(source || '').trim();
  if (!raw) return '';
  const key = SOURCE_I18N[raw];
  return key ? t(key) : t('usage.planSourceOther', { source: raw });
}

/**
 * Provider-confirmed resets only; TTL fallbacks and legacy rows without
 * provenance stay unconfirmed (see harness health card).
 *
 * @param {unknown} resetSource
 * @returns {boolean}
 */
export function isPlanLockoutResetConfirmed(resetSource) {
  const source = String(resetSource || '').trim();
  return source === 'provider' || source === 'provider-message';
}

/**
 * @param {PlanLimitRow} row
 * @param {(key: string, vars?: object) => string} t
 * @returns {string}
 */
function resolvePlanStatusLabel(row, t) {
  if (row.expired === true) return t('harnessHealth.windowExpired');
  const status = String(row.status || '').trim();
  const key = STATUS_I18N[status];
  return key ? t(key) : status;
}

/**
 * Time left until a reset as a short human duration (`45 min`, `5 h 10 min`,
 * `6 d 18 h`). Units come from i18n.
 *
 * @param {unknown} ms
 * @param {(key: string, vars?: object) => string} t
 * @returns {string}
 */
export function formatPlanDuration(ms, t) {
  const total = Number(ms);
  if (!Number.isFinite(total) || total <= 0) return '';
  const minutes = Math.max(1, Math.ceil(total / 60000));
  if (minutes < 60) return t('usage.durationMinutes', { m: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 48) {
    const rest = minutes % 60;
    return rest ? t('usage.durationHours', { h: hours, m: rest }) : t('usage.durationHoursOnly', { h: hours });
  }
  return t('usage.durationDays', { d: Math.floor(hours / 24), h: hours % 24 });
}

/**
 * Severity of a status badge; plain "allowed" is the quiet default and gets none.
 *
 * @param {PlanLimitRow} row
 * @returns {'error'|'warn'|'muted'|''}
 */
function planStatusTone(row) {
  if (row.expired === true) return 'muted';
  const status = String(row.status || '').trim();
  if (status === 'rejected') return 'error';
  if (status === 'allowed_warning') return 'warn';
  if (status && status !== 'allowed') return 'muted';
  return '';
}

/**
 * @param {PlanLimitRow} row
 * @param {(value: unknown) => string} time
 * @param {(key: string, vars?: object) => string} t
 * @param {string} lang
 * @returns {import('lit').TemplateResult}
 */
function renderPlanLimitCard(row, time, t, lang) {
  const notes = [];
  if (row.scopeMismatch === true) notes.push({ tone: 'warn', text: t('usage.planScopeMismatch') });
  if (row.expired) notes.push({ tone: 'muted', text: t('usage.planExpired') });
  else {
    if (!row.resetsAt && row.status === 'rejected') notes.push({ tone: 'error', text: t('usage.planNoReset') });
    if (row.stale) notes.push({ tone: 'warn', text: t('harnessHealth.planLimitStaleShort') });
    else if (row.forecast) {
      notes.push(row.forecast.beforeReset
        ? { tone: 'warn', icon: 'mdi-trending-up', text: t('usage.planForecast', { time: time(row.forecast.exhaustsAt) }) }
        : { tone: 'ok', icon: 'mdi-check-circle-outline', text: t('usage.planSafeForecast') });
    }
  }
  const utilizationObservedAt = String(row.utilizationObservedAt || '').trim();
  const observedAt = String(row.observedAt || '').trim();
  const meta = [t('usage.planObserved', { time: time(row.observedAt) })];
  if (utilizationObservedAt && utilizationObservedAt !== observedAt) {
    meta.push(t('usage.planUtilizationObserved', { time: time(utilizationObservedAt) }));
  }
  const sourceLabel = resolvePlanSourceLabel(row.source, t);
  const known = !row.expired && row.utilization != null && Number.isFinite(Number(row.utilization));
  const percent = known ? Math.max(0, Math.min(100, Number(row.utilization))) : null;
  const percentText = percent == null ? '' : formatPercent(percent / 100, lang);
  const windowLabel = resolvePlanWindowTypeLabel(row.rateLimitType, t);
  const statusTone = planStatusTone(row);
  const statusLabel = statusTone ? resolvePlanStatusLabel(row, t) : '';
  const tone = row.expired ? 'muted' : (row.status === 'rejected' ? 'error' : '');
  const resetIn = !row.expired && row.resetsAt ? formatPlanDuration(row.resetInMs, t) : '';
  return html`<article class="usage-limit-card" data-tone=${tone}>
    <header class="usage-limit-card-head">
      <h6 class="usage-limit-card-title">${windowLabel}</h6>
      ${statusLabel ? html`<span class="usage-badge" data-tone=${statusTone}>${statusLabel}</span>` : nothing}
    </header>
    ${percent == null
      ? (row.expired === true ? nothing : html`<p class="usage-limit-unknown">${t('harnessHealth.planNoPercentage')}</p>`)
      : html`<div class="usage-limit-figure">
          <span class="usage-limit-percent">${percentText}</span>
          <span class="usage-limit-percent-label">${t('usage.planUsedLabel')}</span>
          ${row.remainingPercent == null ? nothing : html`<span class="usage-limit-left">${t('usage.planRemaining', { percent: formatPercent(row.remainingPercent / 100, lang) })}</span>`}
        </div>
        <cr-meter size="lg" value=${percent} label=${t('usage.planUtilization', { percent: percentText })}></cr-meter>`}
    ${!row.expired && row.resetsAt ? html`<p class="usage-limit-reset"><span class="mdi mdi-timer-refresh-outline" aria-hidden="true"></span>${resetIn
      ? t('usage.planResetIn', { duration: resetIn, time: time(row.resetsAt) })
      : t('usage.planResetAt', { time: time(row.resetsAt) })}</p>` : nothing}
    ${notes.map((note) => html`<p class="usage-limit-note" data-tone=${note.tone}>${note.icon ? html`<span class="mdi ${note.icon}" aria-hidden="true"></span>` : nothing}${note.text}</p>`)}
    <footer class="usage-limit-meta">${meta.join(' · ')}${sourceLabel ? html` · <span title=${t('usage.planSource', { label: sourceLabel })}>${sourceLabel}</span>` : nothing}</footer>
  </article>`;
}

/**
 * @param {PlanLockoutRow} lock
 * @param {(value: unknown) => string} time
 * @param {(key: string, vars?: object) => string} t
 * @returns {import('lit').TemplateResult}
 */
function renderLockoutCard(lock, time, t) {
  const model = lock.model || '—';
  const resetConfirmed = isPlanLockoutResetConfirmed(lock.resetSource);
  const title = lock.rateLimitType ? resolvePlanWindowTypeLabel(lock.rateLimitType, t) : t('usage.planLockoutTitle');
  const body = resetConfirmed && lock.resetAt
    ? t('usage.planLocked', { model, time: time(lock.resetAt) })
    : t('usage.planLockedUnconfirmed', { model });
  return html`<article class="usage-limit-card" data-tone="error">
    <header class="usage-limit-card-head">
      <h6 class="usage-limit-card-title">${title}</h6>
      <span class="usage-badge" data-tone="error">${t('usage.planLockoutBadge')}</span>
    </header>
    <p class="usage-limit-note" data-tone="error"><span class="mdi mdi-lock-outline" aria-hidden="true"></span>${body}</p>
  </article>`;
}

/**
 * @param {string} harness
 * @param {import('lit').TemplateResult[]} cards
 * @returns {import('lit').TemplateResult}
 */
function renderHarnessGroup(harness, cards) {
  return html`<section class="usage-limit-group">
    <h5 class="usage-group-title">${harness}<span class="usage-group-count">${cards.length}</span></h5>
    <div class="usage-limit-grid">${cards}</div>
  </section>`;
}

/**
 * Latest plan state is independent of the selected ledger date range. Windows,
 * lockouts and Codex credits are grouped per harness so the harness name is
 * read once instead of on every card.
 */
export function renderPlanLimitsView(payload, { t, lang = 'en' }) {
  const time = (value) => formatErrorTime(value, { lang }) || '—';
  const rows = Array.isArray(payload?.planLimits) ? payload.planLimits : [];
  const locks = Array.isArray(payload?.lockouts) ? payload.lockouts : [];
  /** @type {Map<string, import('lit').TemplateResult[]>} */
  const groups = new Map();
  const push = (harness, card) => {
    const key = String(harness || '').trim() || '—';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(card);
  };
  for (const row of rows) push(row.harness, renderPlanLimitCard(row, time, t, lang));
  for (const lock of locks) push(lock.harness, renderLockoutCard(lock, time, t));
  const trailing = [];
  if (payload?.codex?.available) {
    const codex = payload.codex;
    const details = [];
    if (codex.credits?.balance != null) details.push(t('usage.planCodexCredits', { balance: codex.credits.balance }));
    if (codex.resetCreditsAvailable != null) details.push(t('usage.planCodexResets', { count: codex.resetCreditsAvailable }));
    if (details.length) {
      push('codex', html`<article class="usage-limit-card">
        <header class="usage-limit-card-head"><h6 class="usage-limit-card-title">${t('usage.planCodexCreditsTitle')}</h6></header>
        ${details.map((text) => html`<p class="usage-limit-note">${text}</p>`)}
      </article>`);
    }
  } else if (payload?.codex?.reason === 'read-failed') {
    trailing.push(html`<p class="settings-hint">${t('usage.planCodexReadFailed')}</p>`);
  }
  if (!groups.size && !trailing.length) return html`<p class="settings-hint">${t('usage.planEmpty')}</p>`;
  return html`${[...groups].map(([harness, cards]) => renderHarnessGroup(harness, cards))}${trailing}`;
}

import { computePace, paceState, paceText } from './planPace.js';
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
 *   quotaPool?: string,
 *   rateLimitType?: string,
 *   resetAt?: string | number | null,
 *   resetSource?: string,
 * }} PlanLockoutRow
 */

/** @type {Record<string, string>} */
const WINDOW_TYPE_I18N = Object.freeze({
  five_hour: 'harnessHealth.windowFiveHour',
  seven_day: 'harnessHealth.windowSevenDay',
  seven_day_oauth_apps: 'usage.planOauthApps',
  seven_day_opus: 'harnessHealth.windowSevenDayOpus',
  seven_day_sonnet: 'harnessHealth.windowSevenDaySonnet',
  seven_day_overage_included: 'usage.planOverageIncluded',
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

export function renderPace(remaining, pace, t, lang) {
  const timeLeft = 100 - pace.elapsed;
  const state = paceState(pace);
  const label = t('usage.planRemaining', { percent: formatPercent(remaining / 100, lang) });
  return html`<div class="chat-context-quota-bar" data-pace=${state} role="progressbar"
    aria-valuemin="0" aria-valuemax="100" aria-valuenow=${remaining} aria-label=${label}>
    <b style="width:${timeLeft}%;z-index:${timeLeft > remaining ? 0 : 1}"></b>
    <span style="width:${remaining}%;z-index:${timeLeft > remaining ? 1 : 0}"></span>
    ${Array.from({ length: pace.ticks - 1 }, (_, i) => html`<i style="left:${100 * (i + 1) / pace.ticks}%"></i>`)}
  </div>
  <p class="chat-context-quota-pace" data-pace=${state}>${paceText(pace, { t, lang })}</p>`;
}

/**
 * @param {PlanLimitRow} row
 * @param {(value: unknown) => string} time
 * @param {(key: string, vars?: object) => string} t
 * @param {string} lang
 * @param {number} now
 * @returns {import('lit').TemplateResult}
 */
function renderPlanLimitCard(row, time, t, lang, now) {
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
  const known = !row.expired && !row.scopeMismatch && typeof row.utilization === 'number' && row.utilization >= 0 && row.utilization <= 100;
  const percent = known ? Number(row.utilization) : null;
  const remaining = percent == null ? null : Number((100 - percent).toFixed(6));
  const remainingText = remaining == null ? '' : t('usage.planRemaining', { percent: formatPercent(remaining / 100, lang) });
  const resetMs = new Date(row.resetsAt ?? NaN).getTime();
  const pace = percent != null && !row.stale && resetMs > now
    ? computePace({ type: row.rateLimitType, resetMs, now, used: percent }) : null;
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
          <span class="usage-limit-percent">${remainingText}</span>
          <span class="usage-limit-left">${t('usage.planUtilization', { percent: percentText })}</span>
        </div>
        ${pace ? renderPace(remaining, pace, t, lang)
          : html`<cr-meter size="lg" tone=${row.stale ? 'muted' : 'accent'} value=${remaining} label=${remainingText}></cr-meter>`}`}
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
  const model = lock.model || lock.quotaPool || '—';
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

function renderLoadingStatus(message) {
  return html`<div class="usage-limit-status" role="status">${message}</div>`;
}

export function renderPlanLoading(t) {
  return html`<div class="usage-limit-loading">
    ${renderLoadingStatus(t('usage.planLoading'))}
    <div class="usage-limit-grid">
      <cr-skeleton variant="card" lines="5"></cr-skeleton>
      <cr-skeleton variant="card" lines="5"></cr-skeleton>
    </div>
  </div>`;
}

function renderHarnessGroup(harness, cards, label, rows, status, account, t, onRefresh, showHourly) {
  const loading = status === 'loading';
  const canRefresh = onRefresh && (account ? ['claude', 'codex'] : ['claude', 'codex', 'antigravity']).includes(harness);
  // Window cards precede lockouts and credits. Only fold old telemetry when
  // a current reading exists, keeping active lockouts visible independently.
  const current = rows.some(row => !row.stale && !row.expired && !row.scopeMismatch && row.utilization != null);
  const old = row => current && row && (row.expired || row.stale || row.scopeMismatch);
  const previous = cards.filter((_, index) => old(rows[index]));
  const visible = cards.filter((_, index) => !old(rows[index]));
  const incomplete = rows.some(row => !old(row) && (row.stale || row.expired || row.scopeMismatch || row.utilization == null));
  const weeklyOnly = showHourly && harness === 'claude' && rows.some(row => !old(row) && row.rateLimitType === 'seven_day')
    && !rows.some(row => !old(row) && row.rateLimitType === 'five_hour');
  const hint = status === 'busy' ? 'usage.planBusy'
    : status === 'login-required' ? 'usage.planLogin'
    : status === 'unavailable' ? 'usage.planUnavailable'
    : status === 'api-key' ? 'chat.contextPlanLimitsApiKey'
    : status === 'ok' && incomplete ? 'usage.planPartial'
    : status === 'ok' && current && weeklyOnly ? 'usage.planClaudeWeeklyOnly'
    : status === 'ok' && current ? 'usage.planCurrent'
    : !loading && !cards.length ? (showHourly ? 'usage.planEmpty' : 'usage.planNoWeekly') : '';
  return html`<section class="usage-limit-group" aria-busy=${String(loading)}>
    <div class="usage-limit-heading">
      <h5 class="usage-group-title">${harness}${label ? html`<span class="usage-account-label">${label}</span>` : nothing}
        ${visible.length ? html`<span class="usage-group-count">${visible.length}</span>` : nothing}
      </h5>
      ${canRefresh ? html`<cr-bar-button size="small" class="usage-account-refresh" ?disabled=${loading}
        aria-label=${[t('usage.planRefresh'), harness, label].filter(Boolean).join(' · ')}
        @click=${() => onRefresh(harness, account)}>
        <span class="mdi mdi-refresh" aria-hidden="true"></span>
        ${loading ? t('usage.planRefreshing') : t('usage.planRetry')}
      </cr-bar-button>` : nothing}
    </div>
    ${hint ? html`<p class="settings-hint">${t(hint)}</p>` : nothing}
    ${loading ? renderLoadingStatus(t(rows.length ? 'usage.planRefreshingSaved' : 'usage.planLoading')) : nothing}
    ${loading && rows.length ? html`<cr-skeleton lines="1"></cr-skeleton>` : nothing}
    <div class="usage-limit-grid">
      ${loading && !rows.length ? html`<cr-skeleton variant="card" lines="5"></cr-skeleton>` : nothing}
      ${visible}
    </div>
    ${previous.length ? html`<details class="usage-howto usage-limit-previous cr-disclosure">
      <summary>${t('usage.planPrevious', { count: previous.length })}</summary>
      <div class="usage-limit-grid">${previous}</div>
    </details>` : nothing}
  </section>`;
}

function renderCredits(codex, t) {
  if (codex?.available) {
    const details = [];
    if (codex.credits?.balance != null) details.push(t('usage.planCodexCredits', { balance: codex.credits.balance }));
    if (codex.resetCreditsAvailable != null) details.push(t('usage.planCodexResets', { count: codex.resetCreditsAvailable }));
    if (details.length) {
      return html`<article class="usage-limit-card">
        <header class="usage-limit-card-head"><h6 class="usage-limit-card-title">${t('usage.planCodexCreditsTitle')}</h6></header>
        ${details.map((text) => html`<p class="usage-limit-note">${text}</p>`)}
      </article>`;
    }
  }
  return null;
}

/**
 * Latest plan state is independent of the selected ledger date range. Windows,
 * lockouts and Codex credits are grouped per harness so the harness name is
 * read once instead of on every card.
 */
export function renderPlanLimitsView(payload, { t, lang = 'en', now = Date.now(), onRefresh = null, showHourly = false, onToggleHourly = null }) {
  const visibleWindows = windows => showHourly ? windows
    : windows.filter(row => /(?:^|:)seven_day(?:_|$)/.test(row.rateLimitType || ''));
  const time = (value) => formatErrorTime(value, { lang }) || '—';
  const allRows = Array.isArray(payload?.planLimits) ? payload.planLimits : [];
  const rows = visibleWindows(allRows);
  const locks = Array.isArray(payload?.lockouts) ? payload.lockouts : [];
  /** @type {Map<string, import('lit').TemplateResult[]>} */
  const groups = new Map();
  const push = (harness, card) => {
    const key = String(harness || '').trim() || '—';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(card);
  };
  for (const row of allRows) {
    if (row.harness && !groups.has(row.harness)) groups.set(row.harness, []);
  }
  for (const row of rows) push(row.harness, renderPlanLimitCard(row, time, t, lang, now));
  for (const lock of locks) push(lock.harness, renderLockoutCard(lock, time, t));
  const trailing = [];
  const credits = renderCredits(payload?.codex, t);
  if (credits) push('codex', credits);
  if (payload?.codex?.reason === 'read-failed') trailing.push(html`<p class="settings-hint">${t('usage.planCodexReadFailed')}</p>`);
  if (payload?.localLabels?.claude && !groups.has('claude')) groups.set('claude', []);
  const accounts = payload?.accounts || [];
  const sections = [];
  const harnesses = new Set([...accounts.map(account => account.harness), ...groups.keys()]);
  for (const harness of harnesses) {
    const matching = accounts.filter(account => account.harness === harness);
    const local = groups.get(harness);
    if (local) sections.push(renderHarnessGroup(harness, local,
      payload.localLabels?.[harness] || (matching.length ? t('usage.planLocal') : ''),
      rows.filter(row => row.harness === harness), payload.refreshing ? 'loading' : payload.statuses?.[harness],
      null, t, onRefresh, showHourly));
    for (const account of matching) {
      const accountRows = visibleWindows(account.planLimits);
      const cards = [
        ...accountRows.map(row => renderPlanLimitCard(row, time, t, lang, now)),
        ...account.lockouts.map(lock => renderLockoutCard(lock, time, t)),
      ];
      const accountCredits = renderCredits(account.codex, t);
      if (accountCredits) cards.push(accountCredits);
      const label = account.label + (account.isDefault ? ' · ' + t('usage.planDefault') : '');
      sections.push(renderHarnessGroup(harness, cards, label, accountRows, account.status, account, t, onRefresh, showHourly));
    }
  }
  if (payload?.refreshing && !groups.size) trailing.push(renderPlanLoading(t));
  if (payload?.failed) trailing.push(html`<p class="settings-hint">${t('usage.sectionLoadFailed')}</p>`);
  if (!sections.length && !trailing.length) return html`<p class="settings-hint">${t('usage.planEmpty')}</p>`;
  return html`${onToggleHourly ? html`<cr-switch id="usage-show-hourly" .checked=${showHourly}
    @cr-change=${event => onToggleHourly(event.detail.checked)}>${t('usage.planShowHourly')}</cr-switch>` : nothing}
    ${sections}${trailing}`;
}

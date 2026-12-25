/**
 * Settings → Background jobs: pure view-model helpers and Lit templates (no
 * DOM access, no fetch) shared by `backgroundJobsSettings.js` and the unit tests.
 */

import { html, nothing } from 'lit';

/**
 * Row of `GET /api/periodic-jobs` (`jobs[]` or `measurements[]`).
 * @typedef {{
 *   id?: string, label?: string, intervalMs?: number|null, settingKey?: string,
 *   enabled?: boolean, running?: boolean, lastRunAt?: string|null,
 *   lastDurationMs?: number|null, maxDurationMs?: number, runs?: number, skipped?: number,
 *   lastError?: string|null, lastResult?: unknown, canRun?: boolean, canToggle?: boolean,
 * }} BackgroundJob
 */

/** Polling period while the tab is visible. */
export const BACKGROUND_JOBS_POLL_MS = 10_000;

/**
 * Settings tab that owns a job's configuration. Only existing tabs; a job
 * without an entry has no dedicated card.
 */
export const JOB_SETTINGS_TABS = Object.freeze({
  chat_auto_archive: 'chat-archive',
  uploads_retention: 'chat-attachments',
  temp_files: 'diagnostics-performance',
  apps_monitor: 'connection-network',
  apps_auto_start: 'connection-network',
  port_exposure_reconcile: 'connection-network',
});

/**
 * @param {unknown} iso
 * @param {string} [locale]
 * @returns {string}
 */
export function formatJobTime(iso, locale) {
  const ms = Date.parse(String(iso || ''));
  if (!Number.isFinite(ms)) return '—';
  return new Date(ms).toLocaleString(locale || undefined, { dateStyle: 'short', timeStyle: 'medium' });
}

/**
 * @param {unknown} value milliseconds
 * @param {(key: string, vars?: object) => string} t
 * @returns {string} short human duration (ms, s, min, h); a dash when missing
 */
export function formatJobDuration(value, t) {
  const ms = Number(value);
  if (value === null || value === undefined || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return t('backgroundJobs.durationMs', { count: Math.round(ms) });
  if (ms < 60_000) return t('backgroundJobs.durationS', { count: Math.round(ms / 100) / 10 });
  if (ms < 3_600_000) return t('backgroundJobs.durationMin', { count: Math.round(ms / 6000) / 10 });
  return t('backgroundJobs.durationH', { count: Math.round(ms / 360_000) / 10 });
}

/**
 * @param {unknown} result bounded `lastResult` from the API
 * @returns {string} compact single-line text
 */
export function formatJobResult(result) {
  if (result === null || result === undefined) return '—';
  if (typeof result === 'object' && /** @type {any} */ (result).truncated === true) {
    return String(/** @type {any} */ (result).preview || '…');
  }
  try {
    const text = typeof result === 'string' ? result : JSON.stringify(result);
    return text.length > 300 ? `${text.slice(0, 300)}…` : text;
  } catch {
    return '—';
  }
}

/**
 * @param {BackgroundJob|null|undefined} job API job row
 * @returns {'running'|'disabled'|'error'|'ok'|'idle'}
 */
export function jobStatus(job) {
  if (job?.running) return 'running';
  if (!job?.enabled) return 'disabled';
  if (job?.lastError) return 'error';
  if (Number(job?.runs) > 0) return 'ok';
  return 'idle';
}

/**
 * Display model of one job; values stay raw (escaping happens in render).
 *
 * @param {BackgroundJob|null|undefined} job
 * @param {(key: string, vars?: object) => string} t
 * @param {string} [locale]
 * @param {{ busy?: Set<string>|string[] }} [options] ids with an action in flight
 */
export function buildJobRowModel(job, t, locale, options = {}) {
  const id = String(job?.id || '');
  const busy = options.busy instanceof Set ? options.busy : new Set(options.busy || []);
  const status = jobStatus(job);
  const isBusy = busy.has(id);
  return {
    id,
    label: String(job?.label || id || '—'),
    status,
    statusLabel: t(`backgroundJobs.status_${status}`),
    interval: formatJobDuration(job?.intervalMs, t),
    lastRunAt: formatJobTime(job?.lastRunAt, locale),
    lastDuration: formatJobDuration(job?.lastDurationMs, t),
    runs: String(Number(job?.runs) || 0),
    skipped: Number(job?.skipped) || 0,
    lastError: job?.lastError ? String(job.lastError) : '',
    lastResult: formatJobResult(job?.lastResult),
    enabled: job?.enabled === true,
    // A manual run respects the enabled gate; offer it only where it can run.
    canRun: job?.canRun !== false && job?.enabled === true && job?.running !== true && !isBusy,
    canToggle: job?.canToggle === true,
    toggleDisabled: isBusy,
    settingsTab: Object.hasOwn(JOB_SETTINGS_TABS, id) ? JOB_SETTINGS_TABS[id] : '',
  };
}

const COLUMNS = Object.freeze(['colJob', 'colStatus', 'colInterval', 'colLastRun', 'colDuration', 'colRuns', 'colResult', 'colActions']);

/**
 * @param {(key: string, vars?: object) => string} t
 * @returns {import('lit').TemplateResult}
 */
export function renderJobsLoading(t) {
  return html`<p class="settings-hint" aria-busy="true">${t('backgroundJobs.loading')}</p>`;
}

/**
 * @param {(key: string, vars?: object) => string} t
 * @returns {import('lit').TemplateResult}
 */
export function renderJobsLoadFailed(t) {
  return html`<p class="settings-hint background-jobs-error" role="alert">${t('backgroundJobs.loadFailed')}</p>`;
}

/**
 * @param {ReturnType<typeof buildJobRowModel>} m
 * @param {(key: string, vars?: object) => string} t
 */
function renderJobRow(m, t) {
  const toggle = m.canToggle
    ? html`<label class="cr-check"><input type="checkbox" data-background-job-toggle=${m.id} .checked=${m.enabled} ?disabled=${m.toggleDisabled} aria-label=${t('backgroundJobs.toggleAria', { label: m.label })}> ${t('backgroundJobs.enabled')}</label>`
    : html`<span class="settings-hint">${t(m.enabled ? 'backgroundJobs.enabledReadOnly' : 'backgroundJobs.disabledReadOnly')}</span>`;
  const link = m.settingsTab
    ? html`<a href="#" class="background-jobs-link" data-background-job-settings=${m.settingsTab}>${t('backgroundJobs.openSettings')}</a>`
    : nothing;
  const result = m.lastError
    ? html`<span class="background-jobs-error" role="note">${t('backgroundJobs.error')}: ${m.lastError}</span>`
    : html`<code class="background-jobs-result">${m.lastResult}</code>`;
  const skipped = m.skipped > 0
    ? html` <span class="settings-hint">(${t('backgroundJobs.skipped', { count: m.skipped })})</span>`
    : nothing;
  return html`<tr data-background-job=${m.id} data-status=${m.status}>
    <td><strong>${m.label}</strong><div class="settings-hint"><code>${m.id}</code></div></td>
    <td><span class="background-jobs-status background-jobs-status--${m.status}">${m.statusLabel}</span></td>
    <td>${m.interval}</td>
    <td>${m.lastRunAt}</td>
    <td>${m.lastDuration}</td>
    <td>${m.runs}${skipped}</td>
    <td class="background-jobs-result-cell">${result}</td>
    <td class="background-jobs-actions"><cr-bar-button data-background-job-run=${m.id} ?disabled=${!m.canRun} aria-label=${t('backgroundJobs.runAria', { label: m.label })}>${t('backgroundJobs.runNow')}</cr-bar-button>${toggle}${link}</td>
  </tr>`;
}

/**
 * Job table (or the empty-state hint), rendered with Lit: every value is a
 * text or attribute binding, so nothing from the API is parsed as markup.
 *
 * @param {Array<BackgroundJob>|null|undefined} jobs
 * @param {(key: string, vars?: object) => string} t
 * @param {string} [locale]
 * @param {{ busy?: Set<string>|string[] }} [options]
 * @returns {import('lit').TemplateResult}
 */
export function renderJobsTable(jobs, t, locale, options = {}) {
  if (!Array.isArray(jobs) || !jobs.length) {
    return html`<p class="settings-hint" data-background-jobs-empty>${t('backgroundJobs.empty')}</p>`;
  }
  const rows = jobs.map((job) => renderJobRow(buildJobRowModel(job, t, locale, options), t));
  return html`<div class="settings-usage-table-scroll"><table class="settings-usage-table background-jobs-table">
    <thead><tr>${COLUMNS.map((key) => html`<th scope="col">${t(`backgroundJobs.${key}`)}</th>`)}</tr></thead>
    <tbody>${rows}</tbody>
  </table></div>`;
}

/**
 * Read-only timing samples of work that is not driven by the runner (for
 * example the Workspace Watcher ticks). No actions are offered.
 *
 * @param {Array<BackgroundJob>|null|undefined} rows
 * @param {(key: string, vars?: object) => string} t
 * @param {string} [locale]
 * @returns {import('lit').TemplateResult|typeof nothing} `nothing` when there are no samples
 */
export function renderMeasurements(rows, t, locale) {
  if (!Array.isArray(rows) || !rows.length) return nothing;
  const items = rows.map((row) => html`<li><code>${String(row?.id || '')}</code> — ${t('backgroundJobs.colLastRun')}: ${formatJobTime(row?.lastRunAt, locale)}, ${t('backgroundJobs.colDuration')}: ${formatJobDuration(row?.lastDurationMs, t)}, ${t('backgroundJobs.colRuns')}: ${String(Number(row?.runs) || 0)}</li>`);
  return html`<h4 class="cr-section-title">${t('backgroundJobs.measurementsTitle')}</h4>
    <p class="settings-hint">${t('backgroundJobs.measurementsHint')}</p><ul class="settings-hint">${items}</ul>`;
}

/**
 * Status line for a POST /run response.
 *
 * @param {{ ok?: boolean, status?: string, code?: string, error?: string }|null|undefined} result
 * @param {(key: string, vars?: object) => string} t
 * @param {string} label job label
 * @returns {string}
 */
export function describeRunResult(result, t, label) {
  if (result?.ok && result.status === 'running') return t('backgroundJobs.runStarted', { label });
  if (result?.ok) return t('backgroundJobs.runDone', { label });
  switch (result?.code) {
    case 'disabled': return t('backgroundJobs.runDisabled', { label });
    case 'already_running': return t('backgroundJobs.runAlreadyRunning', { label });
    case 'not_found': return t('backgroundJobs.runNotFound', { label });
    case 'forbidden': return t('backgroundJobs.forbidden');
    case 'job_failed': return t('backgroundJobs.runFailed', { label, error: String(result?.error || '') });
    default: return t('backgroundJobs.actionFailed');
  }
}

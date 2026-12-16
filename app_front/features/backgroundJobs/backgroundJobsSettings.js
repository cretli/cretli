/**
 * Settings → Background jobs: lists the periodic job runner, runs a job now
 * and flips allowlisted jobs on/off. Lit templates come from `backgroundJobsView.js`.
 *
 * Polling only runs while the section is visible: every tick checks the
 * section and stops itself once the tab (or the whole Settings panel) is left.
 */

import { getPeriodicJobs, runPeriodicJobNow, setPeriodicJobEnabled } from '../../core/api/index.js';
import { t, getCurrentLang } from '../../i18n/index.js';
import { nothing, render as renderLit } from 'lit';
import {
  BACKGROUND_JOBS_POLL_MS,
  describeRunResult,
  renderJobsLoadFailed,
  renderJobsLoading,
  renderJobsTable,
  renderMeasurements,
} from './backgroundJobsView.js';
import './background-jobs-settings.scss';

const SECTION_ID = 'settings-jobs-section';

let wired = false;
let pollTimer = null;
let loading = false;
/** @typedef {import('./backgroundJobsView.js').BackgroundJob} BackgroundJob */
/** @type {BackgroundJob[]} */
let lastJobs = [];
/** @type {BackgroundJob[]} */
let lastMeasurements = [];
/** Job ids with a run/toggle request in flight (double-click protection). */
const busy = new Set();

const byId = (id) => document.getElementById(id);

function setMessage(text) {
  const el = byId('background-jobs-message');
  if (el) el.textContent = text;
}

function isSectionVisible() {
  const section = byId(SECTION_ID);
  if (!section || !section.isConnected || section.hidden) return false;
  const panel = byId('settings-panel');
  return !panel || panel.classList.contains('active');
}

export function stopBackgroundJobsPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
}

function startPolling() {
  stopBackgroundJobsPolling();
  pollTimer = setInterval(() => {
    if (!isSectionVisible()) {
      stopBackgroundJobsPolling();
      return;
    }
    void loadJobs({ quiet: true });
  }, BACKGROUND_JOBS_POLL_MS);
}

function labelOf(id) {
  const job = lastJobs.find((item) => item.id === id);
  return String(job?.label || id);
}

function render(jobs, measurements) {
  const listEl = byId('background-jobs-list');
  if (listEl) renderLit(renderJobsTable(jobs, t, getCurrentLang(), { busy }), listEl);
  const measuresEl = byId('background-jobs-measurements');
  if (measuresEl) {
    const template = renderMeasurements(measurements, t, getCurrentLang());
    renderLit(template, measuresEl);
    measuresEl.hidden = template === nothing;
  }
}

/** @param {{ quiet?: boolean }} [options] quiet = background poll, keep the current view on failure */
async function loadJobs(options = {}) {
  const listEl = byId('background-jobs-list');
  if (!listEl || loading) return;
  loading = true;
  if (!options.quiet && !lastJobs.length) {
    renderLit(renderJobsLoading(t), listEl);
  }
  try {
    const result = await getPeriodicJobs();
    if (!result?.ok) throw new Error(result?.error || 'load failed');
    lastJobs = Array.isArray(result.jobs) ? result.jobs : [];
    lastMeasurements = Array.isArray(result.measurements) ? result.measurements : [];
    render(lastJobs, lastMeasurements);
    const unavailable = byId('background-jobs-unavailable');
    if (unavailable) unavailable.hidden = result.available !== false;
  } catch (error) {
    console.warn('[background-jobs] load failed:', error);
    if (!options.quiet || !lastJobs.length) {
      renderLit(renderJobsLoadFailed(t), listEl);
    }
  } finally {
    loading = false;
  }
}

/** Loads the section and (re)starts polling; called whenever the tab opens. */
export async function refreshBackgroundJobsSettings() {
  if (typeof document === 'undefined') return;
  setMessage('');
  await loadJobs();
  if (isSectionVisible()) startPolling();
}

async function runJob(id) {
  if (!id || busy.has(id)) return;
  busy.add(id);
  render(lastJobs, lastMeasurements);
  setMessage(t('backgroundJobs.running', { label: labelOf(id) }));
  try {
    const result = await runPeriodicJobNow(id);
    setMessage(describeRunResult(result, t, labelOf(id)));
  } catch (error) {
    console.warn('[background-jobs] run failed:', error);
    setMessage(t('backgroundJobs.actionFailed'));
  } finally {
    busy.delete(id);
    await loadJobs({ quiet: true });
  }
}

async function toggleJob(id, enabled) {
  if (!id || busy.has(id)) return;
  busy.add(id);
  setMessage('');
  try {
    const result = await setPeriodicJobEnabled(id, enabled);
    if (!result?.ok) throw new Error(result?.code || result?.error || 'toggle failed');
    setMessage(t(enabled ? 'backgroundJobs.enabledDone' : 'backgroundJobs.disabledDone', { label: labelOf(id) }));
  } catch (error) {
    console.warn('[background-jobs] toggle failed:', error);
    setMessage(t('backgroundJobs.actionFailed'));
  } finally {
    busy.delete(id);
    await loadJobs({ quiet: true });
  }
}

function openSettingsTab(tabId) {
  if (!tabId) return;
  stopBackgroundJobsPolling();
  /** @type {HTMLElement|null} */ (document.querySelector(`.settings-tab[data-settings-tab="${CSS.escape(tabId)}"]`))?.click();
}

/** Wires actions once; the first paint happens on tab open. */
export function initBackgroundJobsSettings() {
  if (typeof window === 'undefined' || wired) return;
  wired = true;
  byId('background-jobs-refresh')?.addEventListener('click', () => { void loadJobs(); });
  byId('background-jobs-open-watcher')?.addEventListener('click', (event) => {
    event.preventDefault();
    openSettingsTab('watcher');
  });
  const listEl = byId('background-jobs-list');
  listEl?.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const run = target?.closest('[data-background-job-run]');
    if (run) {
      if (run.hasAttribute('disabled')) return;
      void runJob(run.getAttribute('data-background-job-run') || '');
      return;
    }
    const link = target?.closest('[data-background-job-settings]');
    if (link) {
      event.preventDefault();
      openSettingsTab(link.getAttribute('data-background-job-settings') || '');
    }
  });
  listEl?.addEventListener('change', (event) => {
    const input = event.target instanceof HTMLInputElement ? event.target : null;
    if (!input?.matches('[data-background-job-toggle]')) return;
    void toggleJob(input.getAttribute('data-background-job-toggle') || '', input.checked);
  });
}

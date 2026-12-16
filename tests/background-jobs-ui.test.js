import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  JOB_SETTINGS_TABS,
  buildJobRowModel,
  describeRunResult,
  formatJobDuration,
  formatJobResult,
  jobStatus,
  renderJobsLoadFailed,
  renderJobsLoading,
  renderJobsTable,
  renderMeasurements,
} from '../app_front/features/backgroundJobs/backgroundJobsView.js';
import { templateToString } from './helpers/lit-template-string.js';
import { SETTINGS_CATEGORIES, settingsCategoryForTab } from '../app_front/features/settings/settingsCategories.js';
import { resolveSettingsNodeIcon } from '../app_front/features/settings/settingsTreeIcons.js';
import { en } from '../app_front/i18n/en.js';
import { pl } from '../app_front/i18n/pl.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const t = (key, vars) => (vars ? `${key}:${JSON.stringify(vars)}` : key);

const renderJobsTableHtml = (...args) => templateToString(renderJobsTable(...args));
const renderMeasurementsHtml = (...args) => templateToString(renderMeasurements(...args));

const job = (over = {}) => ({
  id: 'chat_auto_archive', label: 'Idle chat auto-archive', intervalMs: 3_600_000, settingKey: 'chatAutoArchive',
  enabled: true, running: false, lastRunAt: '2026-01-01T00:00:00.000Z', lastDurationMs: 120, maxDurationMs: 300,
  runs: 2, skipped: 0, lastError: null, lastResult: { archived: 1 }, canRun: true, canToggle: true, ...over,
});

test('category, icon and routes are registered', () => {
  const category = SETTINGS_CATEGORIES.find((c) => c.id === 'jobs');
  assert.ok(category, 'jobs category exists');
  assert.equal(category.labelKey, 'settings.category.jobs');
  assert.deepEqual(category.scopes, ['global']);
  assert.equal(settingsCategoryForTab('jobs').id, 'jobs');
  assert.deepEqual(resolveSettingsNodeIcon(category), { kind: 'mdi', cls: 'mdi-timer-cog-outline' });
  assert.deepEqual(resolveSettingsNodeIcon({ id: 'jobs' }), { kind: 'mdi', cls: 'mdi-timer-cog-outline' });
  const html = read('public/index.html');
  assert.match(html, /data-settings-tab="jobs"><span data-i18n="settings.category.jobs"/);
  assert.match(html, /id="settings-jobs-section" data-settings-tab="jobs" hidden role="tabpanel" data-settings-scope="global"/);
  for (const id of ['background-jobs-list', 'background-jobs-refresh', 'background-jobs-message', 'background-jobs-open-watcher']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.match(read('lib/spa-routes.js'), /'jobs'/);
  assert.match(read('public/sw-routes.js'), /'jobs'/);
  const deferred = read('app_front/app/appShell/settingsDeferred.js');
  assert.match(deferred, /refreshBackgroundJobsSettings/);
  assert.match(deferred, /stopBackgroundJobsPolling/);
});

test('i18n: en and pl carry the same backgroundJobs keys and every key used by the view', () => {
  assert.deepEqual(Object.keys(pl.backgroundJobs).sort(), Object.keys(en.backgroundJobs).sort());
  assert.ok(en.settings.category.jobs && pl.settings.category.jobs);
  const sources = read('app_front/features/backgroundJobs/backgroundJobsView.js')
    + read('app_front/features/backgroundJobs/backgroundJobsSettings.js')
    + read('public/index.html');
  const used = new Set([...sources.matchAll(/backgroundJobs\.([A-Za-z_]+)/g)].map((m) => m[1]));
  for (const status of ['running', 'disabled', 'error', 'ok', 'idle']) used.add(`status_${status}`);
  for (const key of ['colJob', 'colStatus', 'colInterval', 'colLastRun', 'colDuration', 'colRuns', 'colResult', 'colActions']) used.add(key);
  used.delete('status_');
  for (const key of used) {
    assert.ok(en.backgroundJobs[key], `en backgroundJobs.${key}`);
    assert.ok(pl.backgroundJobs[key], `pl backgroundJobs.${key}`);
  }
});

test('job status covers running, disabled, error, ok and idle', () => {
  assert.equal(jobStatus(job({ running: true })), 'running');
  assert.equal(jobStatus(job({ enabled: false })), 'disabled');
  assert.equal(jobStatus(job({ lastError: 'boom' })), 'error');
  assert.equal(jobStatus(job()), 'ok');
  assert.equal(jobStatus(job({ runs: 0 })), 'idle');
});

test('empty list renders an empty-state hint', () => {
  assert.match(renderJobsTableHtml([], t), /backgroundJobs\.empty/);
  assert.match(renderJobsTableHtml(undefined, t), /data-background-jobs-empty/);
  assert.equal(renderMeasurementsHtml([], t), '');
  assert.match(templateToString(renderJobsLoading(t)), /aria-busy="true">backgroundJobs\.loading/);
  assert.match(templateToString(renderJobsLoadFailed(t)), /role="alert">backgroundJobs\.loadFailed/);
});

test('Run now is enabled only for an enabled, idle, not busy job', () => {
  assert.equal(buildJobRowModel(job(), t).canRun, true);
  assert.equal(buildJobRowModel(job({ enabled: false }), t).canRun, false);
  assert.equal(buildJobRowModel(job({ running: true }), t).canRun, false);
  assert.equal(buildJobRowModel(job(), t, 'en', { busy: new Set(['chat_auto_archive']) }).canRun, false, 'double-click protection');
  assert.equal(buildJobRowModel(job(), t, 'en', { busy: ['chat_auto_archive'] }).toggleDisabled, true);
  const html = renderJobsTableHtml([job({ enabled: false })], t);
  assert.match(html, /data-background-job-run="chat_auto_archive" \?disabled="true"/);
  assert.match(renderJobsTableHtml([job()], t), /data-background-job-run="chat_auto_archive" \?disabled=""/);
});

test('toggle only for canToggle jobs; others are read-only with a settings link when one exists', () => {
  const html = renderJobsTableHtml([
    job(),
    job({ id: 'decision_stale_archive', label: 'Stale', canToggle: false, settingKey: '' }),
    job({ id: 'apps_monitor', label: 'Apps', canToggle: false }),
  ], t);
  assert.equal((html.match(/data-background-job-toggle=/g) || []).length, 1);
  assert.match(html, /data-background-job-toggle="chat_auto_archive" \.checked="true"/);
  assert.match(html, /data-background-job-settings="chat-archive"/);
  assert.match(html, /data-background-job-settings="connection-network"/);
  assert.match(html, /backgroundJobs\.enabledReadOnly/);
  for (const tab of Object.values(JOB_SETTINGS_TABS)) {
    assert.match(read('public/index.html'), new RegExp(`data-settings-tab="${tab}"`), `${tab} is a real settings tab`);
  }
});

test('labels, ids, errors and results are escaped', () => {
  const html = renderJobsTableHtml([job({ id: 'x"><i>', label: '<script>', lastError: '<b>bad</b>' })], t);
  assert.ok(!html.includes('<script>') && !html.includes('<i>') && !html.includes('<b>'));
  assert.match(html, /backgroundJobs\.error/);
  const measured = renderMeasurementsHtml([{ id: '<x>', runs: 1, lastRunAt: null, lastDurationMs: 3 }], t);
  assert.ok(!measured.includes('<x>'));
  assert.match(measured, /backgroundJobs\.measurementsTitle/);
  assert.ok(!measured.includes('data-background-job-run'), 'measurements offer no actions');
});

test('durations, results and run outcomes are formatted', () => {
  assert.equal(formatJobDuration(null, t), '—');
  assert.match(formatJobDuration(250, t), /durationMs.*250/);
  assert.match(formatJobDuration(1500, t), /durationS.*1\.5/);
  assert.match(formatJobDuration(120_000, t), /durationMin.*2/);
  assert.match(formatJobDuration(7_200_000, t), /durationH.*2/);
  assert.equal(formatJobResult(null), '—');
  assert.equal(formatJobResult({ truncated: true, preview: 'abc…' }), 'abc…');
  assert.equal(formatJobResult({ a: 1 }), '{"a":1}');
  assert.match(describeRunResult({ ok: true, status: 'ok' }, t, 'J'), /runDone/);
  assert.match(describeRunResult({ ok: true, status: 'running' }, t, 'J'), /runStarted/);
  assert.match(describeRunResult({ ok: false, code: 'disabled' }, t, 'J'), /runDisabled/);
  assert.match(describeRunResult({ ok: false, code: 'already_running' }, t, 'J'), /runAlreadyRunning/);
  assert.match(describeRunResult({ ok: false, code: 'not_found' }, t, 'J'), /runNotFound/);
  assert.match(describeRunResult({ ok: false, code: 'forbidden' }, t, 'J'), /forbidden/);
  assert.match(describeRunResult({ ok: false, code: 'job_failed', error: 'kaput' }, t, 'J'), /runFailed.*kaput/);
  assert.match(describeRunResult(null, t, 'J'), /actionFailed/);
});

test('settings module stops polling when the section is not visible and guards double clicks', () => {
  const src = read('app_front/features/backgroundJobs/backgroundJobsSettings.js');
  for (const file of ['backgroundJobsSettings.js', 'backgroundJobsView.js']) {
    assert.doesNotMatch(read(`app_front/features/backgroundJobs/${file}`), /\.innerHTML\b/, `${file} renders through Lit, not innerHTML`);
  }
  assert.match(src, /renderLit\(renderJobsTable\(/);
  assert.match(src, /if \(!isSectionVisible\(\)\) \{\s*stopBackgroundJobsPolling\(\);/);
  assert.match(src, /if \(!id \|\| busy\.has\(id\)\) return;/);
  assert.match(src, /clearInterval\(pollTimer\)/);
});

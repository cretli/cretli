import assert from 'node:assert/strict';
import test from 'node:test';
import { formatPlanDuration, renderPlanLimitsView as _renderPlanLimitsView } from '../app_front/features/usage/planLimitsView.js';
import { templateToString as _str } from './helpers/lit-template-string.js';
const renderPlanLimitsHtml = (payload, options) => _str(_renderPlanLimitsView(payload, { showHourly: true, ...options }));

const t = (key, vars = {}) => `${key} ${Object.values(vars).join(' ')}`;

test('missing percentages, expired windows and lockouts do not invent a progress bar', () => {
  assert.match(renderPlanLimitsHtml({}, { t }), /usage.planEmpty/);
  const html = renderPlanLimitsHtml({ planLimits: [
    { harness: 'qwen', status: 'allowed' },
    { harness: 'sdk', utilization: 95, remainingPercent: null, expired: true },
  ], lockouts: [{ harness: 'codex', model: '<script>', resetAt: '2026-10-02T20:00:00Z' }] }, { t });
  assert.doesNotMatch(html, /<cr-meter/);
  assert.match(html, /usage.planExpired/);
  assert.match(html, /usage.planLockedUnconfirmed/);
  assert.doesNotMatch(html, /<script>/);
});

test('window labels, source, scope mismatch and confirmed lockout reset', () => {
  const row = {
    harness: 'claude',
    rateLimitType: 'five_hour',
    status: 'allowed_warning',
    utilization: 55,
    remainingPercent: 45,
    resetsAt: '2026-10-02T20:00:00Z',
    resetInMs: 3600000,
    observedAt: '2026-10-02T19:00:00Z',
    utilizationObservedAt: '2026-10-02T18:30:00Z',
    source: 'claude-sdk-rate-limit-event',
  };
  const html = renderPlanLimitsHtml({ planLimits: [row] }, { t, lang: 'en' });
  assert.match(html, /harnessHealth\.windowFiveHour/);
  assert.match(html, /harnessHealth\.windowWarning/);
  assert.match(html, /usage\.planSourceSdkRateLimit/);
  assert.match(html, /usage\.planUtilizationObserved/);
  const unknownWindow = renderPlanLimitsHtml({ planLimits: [{
    harness: 'claude', rateLimitType: 'custom_meter', status: 'allowed', observedAt: '2026-10-02T19:00:00Z',
  }] }, { t, lang: 'en' });
  assert.match(unknownWindow, /usage\.planWindowUnknown custom_meter/);
  const scope = renderPlanLimitsHtml({ planLimits: [{
    harness: 'claude', scopeMismatch: true, stale: true, observedAt: '2026-10-02T19:00:00Z',
  }] }, { t, lang: 'en' });
  assert.match(scope, /usage\.planScopeMismatch/);
  const lock = renderPlanLimitsHtml({ lockouts: [{
    harness: 'claude', model: 'opus', resetAt: '2026-10-02T20:00:00Z', resetSource: 'provider', rateLimitType: 'five_hour',
  }] }, { t, lang: 'en' });
  assert.match(lock, /usage\.planLocked/);
  assert.doesNotMatch(lock, /usage\.planLockedUnconfirmed/);
});

test('measured percentage and forecast are separate and stale data has no forecast text', () => {
  const row = { harness: 'claude', utilization: 82.5, remainingPercent: 17.5,
    resetsAt: '2026-10-02T20:00:00Z', resetInMs: 3600000,
    observedAt: '2026-10-02T19:00:00Z',
    forecast: { beforeReset: true, exhaustsAt: '2026-10-02T19:30:00Z' } };
  const html = renderPlanLimitsHtml({ planLimits: [row] }, { t });
  assert.match(html, /value="17.5"/);
  assert.match(html, /usage.planRemaining 17.5%/);
  assert.match(html, /usage.planForecast/);
  assert.match(html, /usage\.planResetIn usage\.durationHoursOnly 1/);
  assert.match(html, /<cr-meter[^>]*value="17.5"/);
  const stale = renderPlanLimitsHtml({ planLimits: [{ ...row, stale: true }] }, { t });
  assert.match(stale, /harnessHealth.planLimitStaleShort/);
  assert.doesNotMatch(stale, /usage.planForecast/);
});

test('utilization percent is visible in HTML when measured and absent when unknown', () => {
  const measured = renderPlanLimitsHtml({ planLimits: [{
    harness: 'claude', utilization: 82.5, remainingPercent: 17.5,
    resetsAt: '2026-10-02T20:00:00Z', resetInMs: 3600000,
    observedAt: '2026-10-02T19:00:00Z',
  }] }, { t, lang: 'en' });
  assert.match(measured, /usage\.planUtilization 82\.5%/);
  assert.match(measured, /value="17\.5"/);
  const unknown = renderPlanLimitsHtml({ planLimits: [
    { harness: 'qwen', status: 'allowed', observedAt: '2026-10-02T19:00:00Z' },
    { harness: 'sdk', expired: true, observedAt: '2026-10-02T19:00:00Z' },
  ] }, { t, lang: 'en' });
  assert.doesNotMatch(unknown, /usage\.planUtilization/);
  assert.doesNotMatch(unknown, /<cr-meter/);
});

test('reset countdown reads as minutes, hours or days and windows are grouped per harness', () => {
  assert.equal(formatPlanDuration(0, t), '');
  assert.equal(formatPlanDuration(45 * 60000, t), 'usage.durationMinutes 45');
  assert.equal(formatPlanDuration(300 * 60000, t), 'usage.durationHoursOnly 5');
  assert.equal(formatPlanDuration(9731 * 60000, t), 'usage.durationDays 6 18');
  const html = renderPlanLimitsHtml({ planLimits: [
    { harness: 'agy', rateLimitType: 'gemini:seven_day', utilization: 6 },
    { harness: 'agy', rateLimitType: 'gemini:five_hour', utilization: 0 },
    { harness: 'claude', rateLimitType: 'five_hour', utilization: 95 },
  ] }, { t, lang: 'en' });
  assert.equal(html.match(/class="usage-limit-group"/g).length, 2);
  assert.equal(html.match(/class="usage-limit-card"/g).length, 3);
});

test('dashboard uses the modal pace scale and never extrapolates a stale percentage', () => {
  const now = Date.parse('2026-10-15T12:00:00Z');
  const row = { harness: 'claude', rateLimitType: 'seven_day_sonnet', utilization: 80, resetsAt: now + 5 * 86400000 };
  const render = patch => renderPlanLimitsHtml({ planLimits: [{ ...row, ...patch }] }, { t, now });
  assert.match(render({}), /aria-valuenow="20"/);
  assert.match(render({}), /contextPlanPace_behind 51.4/);
  assert.equal(render({}).match(/<i /g).length, 6);
  assert.doesNotMatch(render({ stale: true }), /contextPlanPace/);
  assert.doesNotMatch(render({ scopeMismatch: true }), /progressbar|cr-meter/);
  assert.match(render({ resetsAt: null, utilization: 0 }), /value="100"/);
});

test('Claude weekly refresh distinguishes a missing five-hour reading from zero usage', () => {
  const render = expired => renderPlanLimitsHtml({ statuses: { claude: 'ok' }, planLimits: [
    { harness: 'claude', rateLimitType: 'seven_day', utilization: 28 },
    { harness: 'claude', rateLimitType: 'five_hour', expired, utilization: expired ? undefined : 0 },
  ] }, { t });
  assert.match(render(true), /planClaudeWeeklyOnly/);
  assert.match(render(true), /planPrevious/);
  assert.doesNotMatch(render(true), /planPartial/);
  assert.match(render(false), /planCurrent/);
  assert.doesNotMatch(render(false), /planClaudeWeeklyOnly/);
});

test('weekly default filters local and managed windows without hiding lockouts or mutating readings', () => {
  const payload = {
    planLimits: [
      { harness: 'codex', rateLimitType: 'other:five_hour', utilization: 11 },
      { harness: 'codex', rateLimitType: 'other:seven_day', utilization: 22 },
    ],
    accounts: [{ harness: 'claude', label: 'Work', status: 'ok', lockouts: [], planLimits: [
      { harness: 'claude', rateLimitType: 'seven_day_sonnet', utilization: 33 },
      { harness: 'claude', rateLimitType: 'five_hour', utilization: 44 },
    ] }],
    lockouts: [{ harness: 'codex', model: 'locked-model' }],
  };
  const weekly = _str(_renderPlanLimitsView(payload, { t, onToggleHourly: () => {} }));
  assert.match(weekly, /usage.planShowHourly/);
  assert.match(weekly, /locked-model/);
  assert.match(weekly, /usage.planUtilization 22%/);
  assert.match(weekly, /usage.planUtilization 33%/);
  assert.doesNotMatch(weekly, /usage.planUtilization (11|44)%|planClaudeWeeklyOnly/);
  const expanded = renderPlanLimitsHtml(payload, { t, showHourly: true });
  assert.match(expanded, /usage.planUtilization 11%/);
  assert.match(expanded, /usage.planUtilization 44%/);
});

test('pending accounts distinguish cached quotas from empty windows and keep lockouts visible', () => {
  const account = { harness: 'claude', label: 'Work', lockouts: [], status: 'loading',
    planLimits: [{ harness: 'claude', rateLimitType: 'seven_day', utilization: 28 }] };
  const render = patch => renderPlanLimitsHtml({ accounts: [{ ...account, ...patch }] }, { t });
  const pending = render({});
  assert.match(pending, /role="status".*usage.planRefreshingSaved/);
  assert.match(pending, /usage.planUtilization 28%/);
  assert.match(pending, /cr-skeleton lines="1"/);
  const empty = render({ planLimits: [], lockouts: [{ harness: 'claude', model: 'locked-model' }] });
  assert.match(empty, /usage.planLoading/);
  assert.match(empty, /cr-skeleton variant="card"/);
  assert.match(empty, /locked-model/);
  for (const status of ['ok', 'unavailable']) {
    assert.doesNotMatch(render({ status }), /usage-limit-status|cr-skeleton/);
  }
});

import { ISOLATED_DATA_DIR } from './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { noteHarnessPlanLimit } from '../lib/usage/harness-health.ts';
import {
  isAccountWeeklyWindow, planUnusedStage, projectPlanUnused, readPlanUnusedHistory,
  refreshStalePlanAccounts, trackPlanUnusedWindows,
} from '../lib/usage/plan-unused.ts';
import { buildUsageAlertNotification, buildUsageAlertPushPayload, dispatchUsageAlerts, evaluatePlanUnusedAlerts } from '../lib/usage/usage-alerts.ts';
import { runUsageAlertsMaintenance } from '../lib/usage/usage-maintenance.ts';
import { accountDisplayName, planUnusedText } from '../lib/usage/limit-reminder-text.ts';

process.env.CRETLI_CLAUDE_AUTH_MODE = 'subscription';

const HOUR = 3_600_000;
const RESET = Date.parse('2026-12-27T15:00:00.000Z');
const SETTINGS = { alerts: { planUnused: true, planUnusedThresholdPercent: 20 } };
const at = (hoursBefore) => RESET - hoursBefore * HOUR;
const iso = (ms) => new Date(ms).toISOString();
const newDir = () => mkdtempSync(path.join(tmpdir(), 'plan-unused-'));

function note(dataDir, utilization, observedMs, extra = {}) {
  return noteHarnessPlanLimit({
    dataDir, harness: 'claude', authMode: 'subscription', source: 'claude-sdk-usage', rateLimitType: 'seven_day',
    utilization, observedAt: iso(observedMs), resetsAt: iso(RESET), ...extra,
  });
}

function collector() {
  const sent = [];
  return {
    sent,
    deps: {
      notify: async (payload) => { sent.push(payload); },
      publishNotification: async () => {},
      readWork: async () => ({ readyTodos: 7, autopilots: 0 }),
    },
  };
}

test('readings of 25 December project about 27-29 pp unused', () => {
  const row = (percentPerHour) => ({ utilization: 39, observedAt: iso(at(51)), resetsAt: iso(RESET), forecast: { percentPerHour } });
  assert.ok(Math.abs(projectPlanUnused(row(0.66), at(51)).unusedPercent - 27.34) < 0.01);
  assert.ok(Math.abs(projectPlanUnused(row(0.62), at(51)).unusedPercent - 29.38) < 0.01);
  assert.equal(planUnusedStage(RESET, at(51)), null);
  assert.equal(planUnusedStage(RESET, at(48)), 48);
  assert.equal(planUnusedStage(RESET, at(12)), 12);
  assert.equal(planUnusedStage(RESET, RESET), null);
});

test('without a forecast the rate is the average since the window opened', () => {
  // 60% over 120 h = 0.5 pp/h, 48 h left -> 84% used.
  const quota = projectPlanUnused({ utilization: 60, observedAt: iso(at(48)), resetsAt: iso(RESET), forecast: null }, at(48));
  assert.ok(Math.abs(quota.unusedPercent - 16) < 0.01);
  assert.equal(projectPlanUnused({ utilization: null, observedAt: iso(at(48)), resetsAt: iso(RESET) }, at(48)), null);
  assert.equal(projectPlanUnused({ utilization: 10, observedAt: iso(at(48)), resetsAt: iso(RESET) }, RESET), null);
});

test('only account-wide weekly windows count', () => {
  for (const type of ['seven_day', 'codex:seven_day', 'gemini:seven_day']) assert.equal(isAccountWeeklyWindow(type), true, type);
  for (const type of ['five_hour', 'seven_day_opus', 'gpt-5-mini:seven_day', '']) assert.equal(isAccountWeeklyWindow(type), false, type);
});

test('alert appears inside 48 h, once per stage, also after a restart and a jittered reset', async () => {
  const dataDir = newDir();
  const { sent, deps } = collector();
  const run = (now) => dispatchUsageAlerts({ dataDir, now, settings: SETTINGS, ...deps });
  note(dataDir, 30, at(65));
  note(dataDir, 39, at(51));
  assert.deepEqual((await run(at(51))).notified, []);
  assert.deepEqual((await run(at(47.9))).notified, ['plan-unused']);
  assert.match(sent[0].body, /Claude, default account: about \d+% of the weekly limit/);
  assert.match(sent[0].body, /Ready todos: 7/);
  // Every call reads the state from disk, exactly like a restarted server.
  assert.deepEqual((await run(at(40))).notified, []);
  note(dataDir, 41, at(39), { resetsAt: iso(RESET + 1000) });
  assert.deepEqual((await run(at(38))).notified, []);
  assert.deepEqual((await run(at(11))).notified, ['plan-unused']);
  assert.deepEqual((await run(at(5))).notified, []);
  assert.equal(sent.length, 2);
});

test('90% used and a reset in 10 h stays silent', async () => {
  const dataDir = newDir();
  const { sent, deps } = collector();
  note(dataDir, 90, at(10));
  await dispatchUsageAlerts({ dataDir, now: at(10), settings: SETTINGS, ...deps });
  assert.equal(sent.length, 0);
});

test('off by default', async () => {
  const dataDir = newDir();
  const { sent, deps } = collector();
  note(dataDir, 10, at(20));
  await dispatchUsageAlerts({ dataDir, now: at(20), settings: {}, ...deps });
  assert.equal(sent.length, 0);
});

test('two accounts alert independently, with separate push tags and fingerprints', async () => {
  const windows = ['claude:local', 'claude:profile:b@1'].map((accountKey, index) => ({
    accountKey, harness: 'claude', accountLabel: index ? 'Work' : '', isLocal: !index, rateLimitType: 'seven_day',
    windowId: iso(RESET), resetsAt: iso(RESET), observedAt: iso(at(20)), utilization: 10, unusedPercent: 70,
  }));
  const alerts = evaluatePlanUnusedAlerts(windows, { thresholdPercent: 20, now: at(20) });
  assert.equal(alerts.length, 2);
  assert.notEqual(buildUsageAlertPushPayload(alerts[0]).tag, buildUsageAlertPushPayload(alerts[1]).tag);
  assert.notEqual(buildUsageAlertNotification(alerts[0]).fingerprint, buildUsageAlertNotification(alerts[1]).fingerprint);
  const { sent, deps } = collector();
  const dataDir = newDir();
  await dispatchUsageAlerts({ dataDir, now: at(20), settings: SETTINGS, signals: { unusedWindows: windows }, ...deps });
  assert.equal(sent.length, 2);
  await dispatchUsageAlerts({ dataDir, now: at(20), settings: SETTINGS, signals: { unusedWindows: windows }, ...deps });
  assert.equal(sent.length, 2);
});

test('a stale reading is refreshed once an hour and the alert names its time', async () => {
  const dataDir = newDir();
  const { sent, deps } = collector();
  note(dataDir, 20, at(40));
  const calls = [];
  const refresh = async (account) => { calls.push(account.key); throw new Error('offline'); };
  assert.deepEqual(await refreshStalePlanAccounts({ dataDir, now: at(35), refresh }), []);
  assert.deepEqual(await refreshStalePlanAccounts({ dataDir, now: at(30), refresh }), ['claude:local']);
  assert.deepEqual(await refreshStalePlanAccounts({ dataDir, now: at(29.5), refresh }), []);
  await dispatchUsageAlerts({ dataDir, now: at(29.5), settings: SETTINGS, ...deps });
  assert.match(sent[0].body, /Based on data from .*2026/);
  assert.deepEqual(await refreshStalePlanAccounts({ dataDir, now: at(28.9), refresh }), ['claude:local']);
  assert.equal(calls.length, 2);
});

test('a finished week is recorded once, also with the alert off', async () => {
  const dataDir = newDir();
  note(dataDir, 62, at(3));
  let refreshed = 0;
  const run = (now) => runUsageAlertsMaintenance({ dataDir, now, settings: {}, refreshAccounts: async () => { refreshed += 1; return []; } });
  await run(at(2));
  assert.deepEqual(readPlanUnusedHistory({ dataDir, now: at(2) }), []);
  await run(RESET + HOUR);
  await run(RESET + 2 * HOUR);
  const weeks = readPlanUnusedHistory({ dataDir, now: RESET + 2 * HOUR });
  assert.equal(weeks.length, 1);
  assert.equal(weeks[0].unusedPercent, 38);
  assert.equal(refreshed, 0);
  // The next window replaces the reading; the finished week stays for eight weeks.
  note(dataDir, 5, RESET + 3 * HOUR, { resetsAt: iso(RESET + 168 * HOUR) });
  assert.equal(trackPlanUnusedWindows({ dataDir, now: RESET + 3 * HOUR }).length, 1);
  assert.equal(readPlanUnusedHistory({ dataDir, now: RESET + 3 * HOUR }).length, 1);
  assert.equal(readPlanUnusedHistory({ dataDir, now: RESET + 57 * 24 * HOUR }).length, 0);
});

test('an old last reading does not become history', () => {
  const dataDir = newDir();
  note(dataDir, 10, at(100));
  trackPlanUnusedWindows({ dataDir, now: at(99) });
  trackPlanUnusedWindows({ dataDir, now: RESET + HOUR });
  assert.deepEqual(readPlanUnusedHistory({ dataDir, now: RESET + HOUR }), []);
});

test('overlapping maintenance runs do not refresh twice', async () => {
  const dataDir = newDir();
  let release;
  let calls = 0;
  const refreshAccounts = () => { calls += 1; return new Promise((resolve) => { release = () => resolve([]); }); };
  const first = runUsageAlertsMaintenance({ dataDir, now: at(60), settings: SETTINGS, refreshAccounts });
  assert.equal(await runUsageAlertsMaintenance({ dataDir, now: at(60), settings: SETTINGS, refreshAccounts }), null);
  release();
  assert.ok(await first);
  assert.equal(calls, 1);
});

test('Polish text uses the settings name, never an e-mail address', () => {
  const alert = {
    harness: 'claude', accountKey: 'claude:profile:abcd1234@1', accountLabel: '', isLocal: true, rateLimitType: 'seven_day',
    resetsAt: iso(RESET), observedAt: iso(at(47)), unusedPercent: 27.3, work: { readyTodos: 3, autopilots: 2 },
  };
  const { title, body } = planUnusedText(alert, 'pl', 'Europe/Warsaw');
  assert.equal(title, 'Wolny limit Claude przepadnie');
  assert.match(body, /^Claude, konto domyślne: ok\. 27% limitu tygodniowego przepadnie w niedzielę o 16:00 CET\./);
  assert.match(body, /Gotowe todo: 3\. Projekty z włączonym autopilotem Watchera: 2\./);
  assert.match(planUnusedText(alert, 'pl', 'America/New_York').body, /o 10:00/);
  const mail = accountDisplayName({ ...alert, isLocal: false, accountLabel: 'someone@example.com' }, 'pl');
  assert.equal(mail, 'dodatkowe konto …1234');
  assert.equal(accountDisplayName({ ...alert, accountLabel: 'Praca' }, 'pl'), 'Praca');
  assert.ok(ISOLATED_DATA_DIR);
});

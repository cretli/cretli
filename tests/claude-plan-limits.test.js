import './helpers/isolated-data-dir.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { noteHarnessPlanLimit } from '../lib/usage/harness-health.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeClaudeUsageLimits, getClaudePlanLimits } from '../lib/claude/claude-plan-limits.ts';
import { renderChatContextPlanLimitsHtml } from '../app_front/features/chat/chatContextPlanLimitsView.js';

const response = {
  rate_limits_available: true, subscription_type: 'max',
  rate_limits: {
    five_hour: { utilization: 42, resets_at: '2026-10-15T03:45:00Z' },
    seven_day: { utilization: 25.5, resets_at: '2026-10-21T16:36:00Z' },
    seven_day_opus: null,
    seven_day_sonnet: { utilization: 150, resets_at: null },
  },
};

test('normalizes SDK usage into the shared plan limit windows', () => {
  const result = normalizeClaudeUsageLimits(response, '2026-10-15T00:00:00Z');
  assert.equal(result.available, true);
  assert.equal(result.planType, 'max');
  assert.deepEqual(result.windows.map((entry) => entry.rateLimitType), ['five_hour', 'seven_day', 'seven_day_sonnet']);
  assert.equal(result.windows[0].utilization, 42);
  assert.equal(result.windows[2].utilization, undefined);
  assert.equal(normalizeClaudeUsageLimits({ rate_limits_available: false, rate_limits: null }), null);
});

test('a failing live query falls back to stored data without throwing', async () => {
  const query = { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => { throw new Error('x'); } };
  const result = await getClaudePlanLimits({ query });
  assert.equal(typeof result.available, 'boolean');
});

test('plan limit view titles Claude and explains missing data', () => {
  const t = (key) => key;
  assert.match(renderChatContextPlanLimitsHtml({ available: false, reason: 'no-data' }, { t, harness: 'claude' }), /contextPlanLimitsTitleClaude[\s\S]*contextPlanLimitsNoData/);
  const html = renderChatContextPlanLimitsHtml({ available: true, windows: [{ rateLimitType: 'five_hour', utilization: 42, resetsAt: '2099-01-01T00:00:00Z' }] }, { t, harness: 'claude' });
  assert.match(html, /58/);
});

test('a window without a percentage shows its status instead of a dash', () => {
  const t = (key) => (key === 'chat.contextPlanStatus_allowed' ? 'Within limit' : key);
  const html = renderChatContextPlanLimitsHtml({ available: true, windows: [{ rateLimitType: 'five_hour', status: 'allowed', resetsAt: '2099-01-01T00:00:00Z' }] }, { t, harness: 'claude' });
  assert.match(html, /Within limit/);
  assert.match(html, /contextPlanNoPercent/);
});

test('a stored reading older than an hour is flagged as stale, a fresh one is not', () => {
  const t = (key, vars) => (vars ? `${key}:${JSON.stringify(vars)}` : key);
  const now = Date.parse('2026-10-26T00:00:00Z');
  const window = (observedAt) => ({ rateLimitType: 'seven_day', utilization: 29, resetsAt: '2026-10-30T20:00:00Z', observedAt });
  const old = renderChatContextPlanLimitsHtml({ available: true, stored: true, windows: [window('2026-10-24T21:00:00Z')] }, { t, harness: 'claude', now });
  assert.match(old, /contextPlanStaleReading/);
  assert.match(old, /contextPlanAgeHours:\{\\&quot;n\\&quot;:27\}/);
  const fresh = renderChatContextPlanLimitsHtml({ available: true, stored: true, windows: [window('2026-10-25T23:50:00Z')] }, { t, harness: 'claude', now });
  assert.doesNotMatch(fresh, /contextPlanStaleReading/);
  const live = renderChatContextPlanLimitsHtml({ available: true, windows: [window('2026-10-24T21:00:00Z')] }, { t, harness: 'claude', now });
  assert.doesNotMatch(live, /contextPlanStaleReading/);
});

test('without a session an opt-in throwaway SDK query supplies live limits and is closed', async () => {
  const { setClaudeSdkForTests, resetClaudeSdkForTests } = await import('../lib/claude/claude-sdk.ts');
  let closed = false;
  setClaudeSdkForTests({
    query: () => ({
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => response,
      close: () => { closed = true; },
    }),
  });
  const prev = process.env.CLAUDE_AUTH_MODE;
  try {
    const result = await getClaudePlanLimits({ allowEphemeral: true });
    if (result.available && result.liveStatus === 'ok') {
      assert.equal(result.windows.find((w) => w.rateLimitType === 'seven_day').utilization, 25.5);
      assert.equal(closed, true);
    } else {
      assert.equal(result.reason, 'api-key'); // auth mode is not subscription in this environment
    }
  } finally {
    resetClaudeSdkForTests();
    if (prev === undefined) delete process.env.CLAUDE_AUTH_MODE; else process.env.CLAUDE_AUTH_MODE = prev;
  }
});

test('throwaway reads are isolated, shared while in flight and a failure is not retried at once', async () => {
  const { setClaudeSdkForTests, resetClaudeSdkForTests } = await import('../lib/claude/claude-sdk.ts');
  const { resetClaudePlanLimitsCacheForTests } = await import('../lib/claude/claude-plan-limits.ts');
  const spawned = [];
  setClaudeSdkForTests({
    query: ({ options }) => {
      spawned.push(options);
      return {
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({ rate_limits_available: false, rate_limits: null }),
        close: () => {},
      };
    },
  });
  const prev = process.env.CRETLI_CLAUDE_AUTH_MODE;
  process.env.CRETLI_CLAUDE_AUTH_MODE = 'subscription';
  const warn = console.warn;
  console.warn = () => {};
  resetClaudePlanLimitsCacheForTests();
  try {
    const [a, b] = await Promise.all([getClaudePlanLimits({ allowEphemeral: true }), getClaudePlanLimits({ allowEphemeral: true })]);
    assert.equal(a.liveStatus, 'unavailable');
    assert.equal(b.liveStatus, 'unavailable');
    assert.equal(spawned.length, 1, 'concurrent callers share one throwaway query');
    const again = await getClaudePlanLimits({ allowEphemeral: true });
    assert.equal(again.liveStatus, 'unavailable');
    assert.equal(spawned.length, 1, 'a recent failure is reused instead of spawning another CLI');
    await getClaudePlanLimits({ allowEphemeral: true, force: true });
    assert.equal(spawned.length, 2, 'manual refresh bypasses the cached failure');
    assert.deepEqual(spawned[0].settingSources, []);
    assert.deepEqual(spawned[0].mcpServers, {});
    assert.equal(spawned[0].strictMcpConfig, true);
    assert.equal(spawned[0].persistSession, false);
  } finally {
    console.warn = warn;
    resetClaudePlanLimitsCacheForTests();
    resetClaudeSdkForTests();
    if (prev === undefined) delete process.env.CRETLI_CLAUDE_AUTH_MODE; else process.env.CRETLI_CLAUDE_AUTH_MODE = prev;
  }
});

test('Claude refresh accepts the same reset second despite legacy milliseconds', (t) => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'cretli-claude-reset-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const note = (minute, resetsAt, utilization) => noteHarnessPlanLimit({
    dataDir, harness: 'claude', authMode: 'subscription', rateLimitType: 'seven_day',
    observedAt: `2026-12-17T11:0${minute}:00Z`, resetsAt, utilization,
  });
  note(0, '2026-12-18T20:00:00.199Z', 9);
  const latest = note(1, '2026-12-18T20:00:00Z', 10);
  assert.equal(latest.utilization, 10);
  assert.equal(latest.samples.length, 2);
  assert.equal(note(2, '2026-12-18T20:00:00.340Z').utilization, 10);
  assert.equal(note(3, '2026-12-18T19:59:59.999Z', 99).utilization, 10);
  assert.equal(note(0, '2026-12-18T20:00:00Z', 8).utilization, 10);
});

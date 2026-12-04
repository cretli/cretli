import '../../../tests/helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ANTIGRAVITY_USAGE_SOURCE,
  getAntigravityPlanLimits,
  parseAntigravityUsage,
  refreshAntigravityPlanLimits,
  resetAntigravityUsageCacheForTests,
} from '../antigravity-plan-limits.js';
import { readHarnessPlanLimits } from '../../../lib/usage/harness-health.ts';

const USAGE_OUTPUT = [
  'Gemini Models\tWeekly Limit Remaining\t94%\t2099-12-04T18:45:41Z',
  'Gemini Models\tFive Hour Limit Remaining\t100%\t2099-11-28T04:45:41Z',
  'Claude and GPT models\tWeekly Limit Remaining\t99%\t2099-12-04T19:36:07Z',
  'Claude and GPT models\tFive Hour Limit Remaining\t97%\t2099-11-28T00:36:07Z',
  'Shell cwd was reset to /tmp',
].join('\n');

test('parseAntigravityUsage maps CLI /usage rows to plan-limit windows', () => {
  const rows = parseAntigravityUsage(USAGE_OUTPUT);
  assert.deepEqual(rows.map((r) => [r.rateLimitType, r.remainingPercent, r.utilization]), [
    ['gemini:seven_day', 94, 6],
    ['gemini:five_hour', 100, 0],
    ['claude_gpt:seven_day', 99, 1],
    ['claude_gpt:five_hour', 97, 3],
  ]);
  assert.equal(rows[0].resetsAt, '2099-12-04T18:45:41.000Z');
  assert.deepEqual(parseAntigravityUsage('garbage\nA\tB\tnot-a-percent\n'), []);
});

test('refreshAntigravityPlanLimits stores readings once per cache window and surfaces them', async (t) => {
  if (!(await import('../antigravity-config.js')).isAntigravityCliFound()) {
    t.skip('agy CLI not installed');
    return;
  }
  resetAntigravityUsageCacheForTests();
  let calls = 0;
  const run = async () => { calls += 1; return USAGE_OUTPUT; };
  const first = await refreshAntigravityPlanLimits({ run, force: true });
  assert.equal(first.available, true);
  await refreshAntigravityPlanLimits({ run });
  assert.equal(calls, 1, 'second read within the cache window reuses the first');

  const stored = readHarnessPlanLimits('antigravity').filter((r) => r.source === ANTIGRAVITY_USAGE_SOURCE);
  const weekly = stored.find((r) => r.rateLimitType === 'gemini:seven_day');
  assert.equal(weekly.utilization, 6);
  assert.equal(weekly.remainingPercent, 94);

  const view = getAntigravityPlanLimits({ cliFound: true });
  assert.equal(view.quotaViaCliOnly, false);
  assert.ok(view.windows.some((w) => w.rateLimitType === 'claude_gpt:five_hour' && w.utilization === 3));

  resetAntigravityUsageCacheForTests();
  const failed = await refreshAntigravityPlanLimits({ run: async () => { throw new Error('boom'); }, force: true });
  assert.equal(failed.available, false);
  assert.equal(failed.reason, 'read-failed');
});

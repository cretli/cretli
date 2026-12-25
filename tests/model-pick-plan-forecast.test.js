import { removeIsolatedDataDir } from './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PLAN_LIMIT_GROWTH_MAX_PERCENT_PER_HOUR,
  PLAN_LIMIT_GROWTH_WARN_PERCENT_PER_HOUR,
  PLAN_LIMIT_PENALTY,
  PLAN_LIMIT_PENALTY_MAX,
  PLAN_LIMIT_TYPICAL_TASK_MS,
  PLAN_LIMIT_UTILIZATION,
  PLAN_LIMIT_WARN_UTILIZATION,
  selectModelPick,
} from '../lib/model-role-profiles.js';
import { noteHarnessPlanLimit, readHarnessPlanLimits } from '../lib/usage/harness-health.ts';

// Focused contract for the proportional plan-limit penalty consumed by
// `selectModelPick`: it must read the forecast before utilization reaches 90%
// while keeping the no-data behavior and the hard 90% floor intact.

const harness = { id: 'a', enabled: true, ready: true, can_delegate: true };
const models = {
  a: {
    favorites_configured: true,
    items: [{ id: 'a-model', roles: ['implement'], cost_tier: 2, quality_tier: 4, speed_tier: 3 }],
  },
};
const NOW = Date.parse('2026-01-01T00:00:00Z');
const FUTURE = '2099-01-01T00:00:00Z';

// The default scoped plan-window mode drops rows without a recognized window
// type, so every fixture row needs one to reach the forecast penalty.
const WINDOW_TYPE = 'seven_day';

/**
 * @param {object[]} planLimits
 * @returns {object[]}
 */
function withWindowType(planLimits) {
  return planLimits.map((row) => ({ rateLimitType: WINDOW_TYPE, ...row }));
}

/**
 * @param {object[]} planLimits
 * @returns {number}
 */
function penaltyFor(planLimits) {
  const result = selectModelPick({
    role: 'implement',
    harnesses: [harness],
    modelsByHarness: models,
    rotation: 'balanced',
    explore: false,
    now: NOW,
    history: { planLimits: withWindowType(planLimits) },
  });
  assert.equal(result.ok, true, 'a plan penalty never removes the only candidate');
  assert.equal(result.candidates[0].harness, 'a');
  return result.candidates[0].plan_limit_penalty;
}

/**
 * @param {object} [overrides]
 * @returns {object}
 */
function forecast(overrides = {}) {
  return {
    exhaustsAt: FUTURE,
    beforeReset: false,
    percentPerHour: 0,
    remainingMs: 6 * 60 * 60 * 1000,
    ...overrides,
  };
}

/**
 * @param {number[]} values
 * @param {string} label
 * @returns {void}
 */
function assertNonDecreasing(values, label) {
  for (let i = 1; i < values.length; i += 1) {
    assert.ok(values[i] >= values[i - 1] - 1e-9, `${label} must be monotonic: ${JSON.stringify(values)}`);
  }
}

// (a) A near-exhaustion forecast penalises a window below 90% utilization.
const nearExhaustion = penaltyFor([{
  harness: 'a',
  utilization: 50,
  resetsAt: FUTURE,
  confidence: 'high',
  forecast: forecast({ beforeReset: true, percentPerHour: 40, remainingMs: 0 }),
}]);
assert.ok(nearExhaustion > 0, 'a near-exhaustion forecast penalises below 90%');
assert.equal(nearExhaustion, PLAN_LIMIT_PENALTY_MAX, 'imminent exhaustion reaches the cap');

// (b) A healthy window with a real forecast is free.
assert.equal(penaltyFor([{
  harness: 'a',
  utilization: 20,
  resetsAt: FUTURE,
  confidence: 'high',
  forecast: forecast({ percentPerHour: 2 }),
}]), 0, 'a healthy window is not penalised');

// (c) No forecast / no confidence / missing utilization => no-data penalty.
assert.equal(penaltyFor([{ harness: 'a', utilization: 80, resetsAt: FUTURE }]), 0,
  'no forecast and utilization < 90 stays at 0');
assert.equal(penaltyFor([{ harness: 'a', utilization: 80, resetsAt: FUTURE, confidence: 'none', forecast: null }]), 0,
  'confidence none stays at 0');
assert.equal(penaltyFor([{
  harness: 'a',
  utilization: 50,
  resetsAt: FUTURE,
  confidence: 'none',
  forecast: forecast({ beforeReset: true, remainingMs: 0 }),
}]), 0, 'a forecast without confidence is not consumed');
assert.equal(penaltyFor([{
  harness: 'a',
  utilization: 50,
  resetsAt: FUTURE,
  forecast: forecast({ beforeReset: true, remainingMs: 0 }),
}]), 0, 'a forecast without a confidence level is not consumed');
assert.equal(penaltyFor([{
  harness: 'a',
  utilization: null,
  resetsAt: FUTURE,
  confidence: 'high',
  forecast: forecast({ beforeReset: true, remainingMs: 0 }),
}]), 0, 'missing utilization stays at 0');

// (d) Stale / expired / reset-in-the-past rows never penalise.
assert.equal(penaltyFor([{
  harness: 'a',
  utilization: 95,
  resetsAt: FUTURE,
  stale: true,
  confidence: 'high',
  forecast: forecast({ beforeReset: true, remainingMs: 0 }),
}]), 0, 'a stale row keeps the no-data penalty');
assert.equal(penaltyFor([{
  harness: 'a',
  utilization: 95,
  resetsAt: FUTURE,
  expired: true,
  confidence: 'high',
  forecast: forecast({ beforeReset: true, remainingMs: 0 }),
}]), 0, 'an expired row keeps the no-data penalty');
assert.equal(penaltyFor([{
  harness: 'a',
  utilization: 95,
  resetsAt: '2000-01-01T00:00:00Z',
  confidence: 'high',
  forecast: forecast({ beforeReset: true, remainingMs: 0 }),
}]), 0, 'a reset already in the past keeps the no-data penalty');

// (e) The historical 90% floor is preserved with and without a forecast.
assert.equal(penaltyFor([{ harness: 'a', utilization: PLAN_LIMIT_UTILIZATION, resetsAt: FUTURE }]),
  PLAN_LIMIT_PENALTY, 'utilization at the threshold keeps the floor without a forecast');
assert.equal(penaltyFor([{ harness: 'a', utilization: 100, resetsAt: FUTURE }]),
  PLAN_LIMIT_PENALTY, 'full utilization keeps at least the floor');
assert.ok(penaltyFor([{
  harness: 'a',
  utilization: 95,
  resetsAt: FUTURE,
  confidence: 'high',
  forecast: forecast({ beforeReset: true, remainingMs: 0 }),
}]) >= PLAN_LIMIT_PENALTY, 'a forecast cannot lower the 90% floor');

// The proportional utilization ramp starts exactly at the warning threshold.
assert.equal(penaltyFor([{
  harness: 'a',
  utilization: PLAN_LIMIT_WARN_UTILIZATION,
  resetsAt: FUTURE,
  confidence: 'high',
  forecast: forecast(),
}]), 0, 'the ramp starts at the warning threshold');
assert.ok(penaltyFor([{
  harness: 'a',
  utilization: PLAN_LIMIT_WARN_UTILIZATION + 10,
  resetsAt: FUTURE,
  confidence: 'high',
  forecast: forecast(),
}]) > 0, 'the ramp grows above the warning threshold');

// (f) Monotonicity: less margin / more utilization / faster growth never lowers
// the penalty. Forecast fields drive the low-utilization cases.
assertNonDecreasing(
  [0.8, 1, 12, 50, PLAN_LIMIT_WARN_UTILIZATION, 80, 89.9, 90, 95, 100]
    .map((utilization) => penaltyFor([{ harness: 'a', utilization, resetsAt: FUTURE }])),
  'utilization',
);
assertNonDecreasing(
  [PLAN_LIMIT_TYPICAL_TASK_MS * 2, PLAN_LIMIT_TYPICAL_TASK_MS, PLAN_LIMIT_TYPICAL_TASK_MS / 2, 0]
    .map((remainingMs) => penaltyFor([{
      harness: 'a',
      utilization: 50,
      resetsAt: FUTURE,
      confidence: 'high',
      forecast: forecast({ beforeReset: true, remainingMs }),
    }])),
  'remaining margin',
);
assertNonDecreasing(
  [0, 8, 15, 32, 100]
    .map((percentPerHour) => penaltyFor([{
      harness: 'a',
      utilization: 50,
      resetsAt: FUTURE,
      confidence: 'high',
      forecast: forecast({ percentPerHour }),
    }])),
  'growth rate',
);

// The strongest matching window wins and the total stays finite and bounded.
const strongestWindow = penaltyFor([
  {
    harness: 'a',
    utilization: 50,
    resetsAt: FUTURE,
    confidence: 'high',
    forecast: forecast({ percentPerHour: 2 }),
  },
  {
    harness: 'a',
    utilization: 50,
    resetsAt: FUTURE,
    confidence: 'high',
    forecast: forecast({ beforeReset: true, percentPerHour: 40, remainingMs: 0 }),
  },
]);
assert.equal(strongestWindow, PLAN_LIMIT_PENALTY_MAX, 'the strongest window drives the harness penalty');
const extreme = penaltyFor([{
  harness: 'a',
  utilization: 100,
  resetsAt: FUTURE,
  confidence: 'high',
  forecast: forecast({ beforeReset: true, percentPerHour: 1000, remainingMs: 0 }),
}]);
assert.ok(Number.isFinite(extreme) && extreme <= PLAN_LIMIT_PENALTY_MAX, 'the total penalty stays capped');

// (g) The acceptance case: A with a near-exhaustion forecast loses to a
// same-quality B with a healthy window.
const tieHarnesses = ['a', 'b'].map((id) => ({ id, enabled: true, ready: true, can_delegate: true }));
const tieModels = Object.fromEntries(['a', 'b'].map((id) => [id, {
  favorites_configured: true,
  items: [{ id: `${id}-model`, roles: ['implement'], cost_tier: 2, quality_tier: 4, speed_tier: 3 }],
}]));
const tiePick = selectModelPick({
  role: 'implement',
  harnesses: tieHarnesses,
  modelsByHarness: tieModels,
  rotation: 'balanced',
  explore: false,
  now: NOW,
  history: {
    planLimits: withWindowType([
      {
        harness: 'a',
        utilization: 72,
        resetsAt: FUTURE,
        confidence: 'high',
        forecast: forecast({ beforeReset: true, percentPerHour: 40, remainingMs: 60_000 }),
      },
      {
        harness: 'b',
        utilization: 10,
        resetsAt: FUTURE,
        confidence: 'high',
        forecast: forecast({ percentPerHour: 1 }),
      },
    ]),
  },
});
assert.equal(tiePick.pick.harness, 'b', 'A with a near-exhaustion forecast loses to a healthy B');
assert.ok(tiePick.candidates.find((row) => row.harness === 'a').plan_limit_penalty > 0);
assert.equal(tiePick.candidates.find((row) => row.harness === 'b').plan_limit_penalty, 0);

// (h) Each ramp is load-bearing on its own: growth alone, margin alone.
assert.equal(
  penaltyFor([{
    harness: 'a',
    utilization: 50,
    resetsAt: FUTURE,
    confidence: 'high',
    forecast: forecast({ percentPerHour: 20 }),
  }]),
  PLAN_LIMIT_PENALTY_MAX * 0.5,
  `growth-only: (${20} - ${PLAN_LIMIT_GROWTH_WARN_PERCENT_PER_HOUR}) / (${PLAN_LIMIT_GROWTH_MAX_PERCENT_PER_HOUR} - ${PLAN_LIMIT_GROWTH_WARN_PERCENT_PER_HOUR}) = 0.5`,
);
assert.equal(
  penaltyFor([{
    harness: 'a',
    utilization: 50,
    resetsAt: FUTURE,
    confidence: 'high',
    forecast: forecast({
      beforeReset: false,
      percentPerHour: 2,
      remainingMs: PLAN_LIMIT_TYPICAL_TASK_MS / 4,
    }),
  }]),
  PLAN_LIMIT_PENALTY_MAX * 0.75,
  'margin-only: remainingMs at one quarter of typical task → marginRisk 0.75',
);

// (i) Full path from stored readings to the pick: one rounded weekly step must
// not penalise the harness, real fast use must.
/**
 * @param {[string, number][]} pairs `[observedAt, utilization]`
 * @param {string} nowIso
 * @returns {Record<string, any>}
 */
function weeklyCandidate(pairs, nowIso) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-pick-weekly-'));
  const now = Date.parse(nowIso);
  try {
    for (const [observedAt, utilization] of pairs) {
      noteHarnessPlanLimit({
        dataDir, harness: 'claude', authMode: 'subscription', rateLimitType: 'seven_day',
        observedAt, utilization, resetsAt: '2026-12-27T15:00:00Z',
      });
    }
    return selectModelPick({
      role: 'implement',
      harnesses: [{ ...harness, id: 'claude' }],
      modelsByHarness: { claude: { ...models.a, items: [{ ...models.a.items[0], id: 'claude-sonnet-5-6' }] } },
      rotation: 'balanced',
      explore: false,
      now,
      history: { planLimits: readHarnessPlanLimits('claude', { dataDir, now, authMode: 'subscription' }) },
    }).candidates[0];
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}
/** @type {[string, number][]} */
const slowWeek = [
  ['2026-12-24T12:54:03Z', 24], ['2026-12-24T23:43:36Z', 30],
  ['2026-12-25T11:13:10Z', 38], ['2026-12-25T11:35:19Z', 39],
];
assert.equal(weeklyCandidate(slowWeek, '2026-12-25T11:36:00Z').plan_limit_penalty, 0,
  'a single 1 pp weekly step is not penalised');
// Past 70% of the window the unused reserve counts again.
const spare = weeklyCandidate([
  ['2026-12-24T12:54:03Z', 24], ['2026-12-24T23:43:36Z', 30],
  ['2026-12-25T12:33:00Z', 38], ['2026-12-25T12:55:00Z', 39],
], '2026-12-25T13:00:00Z');
assert.equal(spare.plan_limit_penalty, 0);
assert.equal(spare.plan_pace_level, 1, 'the wasted-reserve bonus is no longer voided');
assert.ok(weeklyCandidate([
  ['2026-12-25T00:00:00Z', 40], ['2026-12-25T06:00:00Z', 52], ['2026-12-25T12:00:00Z', 64],
], '2026-12-25T12:01:00Z').plan_limit_penalty > 0, 'real fast weekly use is still penalised');

removeIsolatedDataDir();
console.log('model-pick-plan-forecast.test.js OK');

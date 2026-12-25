import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregateTrials, comparable, parseTrials, percentile } from './fixtures/gui-use/aggregate.mjs';

// Synthetic values for the helper itself; these are not measurements.
const trial = (i, extra = {}) => ({
  scenario: 'S1', platform: 'chrome', path: 'old', trialId: `synthetic-${extra.path || 'old'}-${i}`, profile: 'synthetic', outcome: 'completed',
  durationMs: i * 100, wrongInputs: 0, mcpCalls: 2, screenshotCalls: 1, fleetCalls: 0, adbProcesses: 3, mcpResultBytes: 10, ...extra,
});

test('percentile uses nearest rank', () => {
  const values = Array.from({ length: 20 }, (_, i) => 20 - i);
  assert.equal(percentile(values, 50), 10);
  assert.equal(percentile(values, 95), 19);
  assert.equal(percentile([5], 95), 5);
  assert.equal(percentile([], 50), null);
});

test('timeouts and failures stay in the denominator but not in the times', () => {
  const trials = Array.from({ length: 20 }, (_, i) => trial(i + 1, i < 2 ? { outcome: i ? 'failed' : 'timeout', durationMs: 60000, wrongInputs: i } : {}));
  const [group] = aggregateTrials(trials);
  assert.deepEqual([group.trials, group.completed, group.failed, group.timeouts, group.enough], [20, 18, 1, 1, true]);
  assert.equal(group.medianMs, 1100);
  assert.equal(group.counters.mcpCalls.total, 40);
  assert.equal(group.counters.wrongInputs.total, 1);
});

test('N/A is only for the old path and is not measured', () => {
  const [group] = aggregateTrials([trial(1, { scenario: 'S4', outcome: 'n-a', naReason: 'no refs in the old API' })]);
  assert.deepEqual([group.trials, group.notApplicable, group.medianMs, group.enough], [0, 1, null, false]);
  assert.throws(() => aggregateTrials([trial(1, { path: 'new', outcome: 'n-a', naReason: 'x' })]), /outcome/);
  assert.throws(() => aggregateTrials([trial(1, { outcome: 'n-a' })]), /naReason/);
});

test('comparison needs 20 trials per path on one profile', () => {
  const run = (path, profile = 'synthetic') => aggregateTrials(Array.from({ length: 20 }, (_, i) => trial(i + 1, { path, profile, trialId: `${path}-${i}` })))[0];
  assert.equal(comparable(run('old'), run('new')), true);
  assert.equal(comparable(run('old'), run('new', 'other')), false);
  assert.equal(comparable(aggregateTrials([trial(1)])[0], run('new')), false);
});

test('invalid records are refused', () => {
  assert.throws(() => aggregateTrials([trial(1), trial(1)]), /duplicate trialId/);
  assert.throws(() => aggregateTrials([trial(1, { durationMs: 60001 })]), /durationMs/);
  assert.throws(() => aggregateTrials([trial(1, { adbProcesses: undefined })]), /adbProcesses/);
  assert.deepEqual(parseTrials('{"a":1}\n\n{"a":2}\n'), [{ a: 1 }, { a: 2 }]);
});

/**
 * A pair whose every measured job failed (n below the high-infra gate) must not
 * win the rotation band on "least used" alone: a review once picked a model
 * with 1/1 infra failures over proven reviewers because its harness was idle.
 */
import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { selectModelPick } from '../lib/model-role-profiles.js';

const harnesses = [
  { id: 'ha', enabled: true, ready: true, can_delegate: true },
  { id: 'hb', enabled: true, ready: true, can_delegate: true },
];
const item = (id) => ({ id, roles: ['review'], cost_tier: 3, quality_tier: 4, speed_tier: 3 });
const modelsByHarness = {
  ha: { favorites_configured: true, items: [item('model-a')] },
  hb: { favorites_configured: true, items: [item('model-b')] },
};
const busyB = { harnessUses7d: { hb: 300 }, modelUses7d: { 'hb/model-b': 60 } };

test('least-used harness wins the band when its record is clean', () => {
  const picked = selectModelPick({
    role: 'review',
    harnesses,
    modelsByHarness,
    adaptive: false,
    history: busyB,
  });
  assert.equal(picked.pick.harness, 'ha');
});

test('an all-failed pair loses the band even when its harness is least used', () => {
  const picked = selectModelPick({
    role: 'review',
    harnesses,
    modelsByHarness,
    adaptive: false,
    history: {
      ...busyB,
      observed: {
        'ha/model-a': { n: 1, pass_rate: 0, completion_rate: 0, infra_fail_rate: 1, quality: 0 },
        'hb/model-b': { n: 50, pass_rate: 0.8, completion_rate: 1, infra_fail_rate: 0, quality: 4 },
      },
    },
  });
  assert.equal(picked.pick.harness, 'hb');
  assert.match(String(picked.pick.reason || ''), /every measured job failed/);
});

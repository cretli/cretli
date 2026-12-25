import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeDelegationOutcomes, rowExecutor } from '../lib/model-pick-history.js';
import { assertReviewAdapterAllowed } from '../lib/delegation-adapter-capabilities.js';
import { listRolesForModel, normalizeModelRoleProfiles } from '../lib/model-role-profiles.js';

test('legacy Antigravity efforts share model statistics without conflating rotation variants', () => {
  const rows = ['gemini-4-neon-medium', 'gemini-4-neon::effort=high', 'gemini-4-carbon-medium'].map((model, i) => ({
    id: String(i), executor: { transport: 'antigravity', model },
    assignment: 'review', createdAt: new Date().toISOString(), status: 'failed',
  }));
  assert.equal(rowExecutor(rows[0]).model, 'gemini-4-neon::effort=medium');
  assert.equal(rowExecutor(rows[1]).model, 'gemini-4-neon::effort=high');
  assert.equal(rowExecutor({ executor: { transport: 'other', model: 'custom-high' } }).model, 'custom-high');
  const { roles } = summarizeDelegationOutcomes({ rows });
  assert.equal(roles.review['antigravity/gemini-4-neon'].n, 2);
  assert.equal(roles.review['antigravity/gemini-4-carbon'].n, 1);
});

test('Gemini review respects opt-out and the independent adapter gate', () => {
  const id = 'gemini-4-neon::effort=medium';
  const profiles = normalizeModelRoleProfiles({ rolesDelta: { review: { remove: ['gemini'] } } });
  assert.ok(!listRolesForModel(id, profiles).includes('review'));
  const check = (value) => assertReviewAdapterAllowed('antigravity', {
    env: { CRETLI_DELEGATION_REVIEW_ALLOW_UNCERTIFIED: value },
  });
  assert.equal(check('0').code, 'review_uncertified');
  assert.equal(check('1').ok, true);
  assert.equal(check('1').reviewUncertified, true);
});

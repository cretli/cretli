import test from 'node:test';
import assert from 'node:assert/strict';
import { completionCheckWaitMs, completionDialogActions, completionFollowupsPayload, completionReason } from '../app_front/features/chat/services/chatCompletionCheck.js';

test('completed permits only explicit archive and leave', () => {
  assert.deepEqual(completionDialogActions({ verdict: 'completed' }), ['archive', 'leave']);
});
test('needs_action requires open items before offering TODO creation', () => {
  assert.deepEqual(completionDialogActions({ verdict: 'needs_action', openItems: [{ title: 'Fix' }] }), ['followups', 'leave']);
  assert.deepEqual(completionDialogActions({ verdict: 'needs_action', openItems: [] }), ['leave']);
});
test('uncertain, errors and unknown verdicts never authorize archive', () => {
  for (const assessment of [null, {}, { verdict: 'uncertain' }, { verdict: 'error' }, { verdict: 'other' }]) {
    assert.deepEqual(completionDialogActions(assessment), ['leave']);
  }
});
test('retry payload retains original selection and titles after editable state changes', () => {
  const items = [{ index: 0, title: ' First ', checked: true }, { index: 1, title: 'Skip', checked: false }, { index: 2, title: 'Last', checked: true }];
  const payload = completionFollowupsPayload('assessment', items);
  const original = JSON.stringify(payload);
  items[0].title = 'Changed'; items[1].checked = true; items.reverse();
  assert.equal(JSON.stringify(payload), original);
  assert.deepEqual(payload, { assessmentId: 'assessment', items: [{ index: 0, title: 'First' }, { index: 2, title: 'Last' }], confirm: true });
});

test('refusal codes map to keys with variables; a numeric timeout code never becomes a key', () => {
  assert.deepEqual(completionReason('family_recent', { retryAfterMs: 61000 }), { key: 'settings.archivistReason_family_recent', vars: { minutes: 2, count: 0, max: 0 } });
  assert.deepEqual(completionReason('family_too_large', { count: 12, max: 10 }).vars, { minutes: 1, count: 12, max: 10 });
  for (const code of [20, undefined, null, 'Free text from the model.']) assert.equal(completionReason(code).key, '');
});
test('menu wait mirrors the manual grace window', () => {
  const now = Date.parse('2026-11-25T12:00:00Z');
  assert.equal(completionCheckWaitMs({ updatedAt: new Date(now - 5 * 60000).toISOString() }, now), 10 * 60000);
  assert.equal(completionCheckWaitMs({ updatedAt: new Date(now - 20 * 60000).toISOString() }, now), 0);
  assert.equal(completionCheckWaitMs({}, now), 0);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { applyThumbReachDelta } from '../app_front/features/sidebar/sidebarThumbReach.js';

const base = { offset: 0, scrollTop: 0, deltaY: 0, max: 400 };

test('pulling down past the top adds space up to the limit', () => {
  assert.deepEqual(applyThumbReachDelta({ ...base, deltaY: 90 }), { offset: 90, scrollTop: 0 });
  assert.deepEqual(applyThumbReachDelta({ ...base, offset: 350, deltaY: 90 }), { offset: 400, scrollTop: 0 });
});

test('pushing up removes the space first and scrolls with the rest', () => {
  assert.deepEqual(applyThumbReachDelta({ ...base, offset: 100, deltaY: -40 }), { offset: 60, scrollTop: 0 });
  assert.deepEqual(applyThumbReachDelta({ ...base, offset: 100, deltaY: -130 }), { offset: 0, scrollTop: 30 });
});

test('pulling down returns the list to its top before adding space', () => {
  assert.deepEqual(applyThumbReachDelta({ ...base, scrollTop: 30, deltaY: 50 }), { offset: 20, scrollTop: 0 });
});

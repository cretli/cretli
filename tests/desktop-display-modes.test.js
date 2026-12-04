import test from 'node:test';
import assert from 'node:assert/strict';
import { nearestDisplayMode } from '../app_front/features/devices/desktopDisplayModes.js';

test('phone matching prefers the correct aspect ratio over a nearby landscape area', () => {
  const portrait = { width: 604, height: 1252 };
  assert.equal(nearestDisplayMode([{ width: 1280, height: 720 }, portrait, { width: 1024, height: 768 }], 390, 844), portrait);
  assert.equal(nearestDisplayMode([], 390, 844), null);
  assert.equal(nearestDisplayMode([portrait], 0, 844), null);
});

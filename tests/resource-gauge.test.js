import test from 'node:test';
import assert from 'node:assert/strict';
import { gaugeAngle, gaugeColor, gaugeReading } from '../app_front/app/appShell/resourceGauge.js';
import { pressureLevel } from '../lib/host-pressure.js';

const GiB = 1024 ** 3;
const reading = (free, extra = {}) => gaugeReading({
  level: 0, totalBytes: 64 * GiB, availableBytes: free * GiB, psi: 0, load: 0, cores: 8, ...extra,
});

test('needle rises as memory runs out and agrees with the server level', () => {
  let previous = -1;
  for (const free of [64, 40, 20, 16, 12, 10, 8, 6, 3, 0]) {
    const level = pressureLevel({ totalBytes: 64 * GiB, availableBytes: free * GiB, psi: 0, swapRatio: 0 });
    const { value } = reading(free, { level });
    assert.ok(value > previous, `${free} GiB`);
    previous = value;
  }
  assert.equal(previous, 1);
});

test('a held level keeps the needle in its zone after memory recovers', () => {
  assert.equal(reading(60, { level: 3 }).value, 0.85);
  assert.equal(reading(2, { level: 0 }).value, 0.5);
});

test('CPU moves the needle but never into the critical zone', () => {
  assert.ok(reading(60, { load: 8 }).value > reading(60, { load: 2 }).value);
  assert.ok(reading(60, { load: 800 }).value < 0.85);
});

test('missing measurements fall back to the level', () => {
  assert.deepEqual(gaugeReading({ level: 0 }), {
    value: 0, memory: null, cpu: null, parts: { memory: 0, psi: 0, cpu: 0 },
  });
  assert.equal(gaugeReading({ level: 2, availableBytes: null }).value, 0.7);
});

test('angle spans the dial and colour runs green, yellow, red', () => {
  assert.deepEqual([0, 0.5, 1].map(gaugeAngle), [-135, 0, 135]);
  assert.equal(gaugeColor(0), 'color-mix(in srgb, var(--cr-warn) 0%, var(--cr-success))');
  assert.equal(gaugeColor(0.55), 'color-mix(in srgb, var(--cr-error) 0%, var(--cr-warn))');
  assert.equal(gaugeColor(1), 'color-mix(in srgb, var(--cr-error) 100%, var(--cr-warn))');
});

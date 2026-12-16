/** Agent-activity glow of the Cretli Chrome extension: idle timer and best-effort painting. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createGlowController, paintGlow } from '../extensions/cretli-chrome/glow.js';

function fakeTimers() {
  const pending = new Map();
  let next = 1;
  return {
    setTimeoutFn: (fn) => { const id = next++; pending.set(id, fn); return id; },
    clearTimeoutFn: (id) => { pending.delete(id); },
    fireAll: () => { const fns = [...pending.values()]; pending.clear(); fns.forEach((fn) => fn()); },
    size: () => pending.size,
  };
}

test('touch paints the glow, repeated touches keep one idle timer, idle removes it', async () => {
  const calls = [];
  const timers = fakeTimers();
  const glow = createGlowController({ execute: async (tabId, on) => { calls.push([tabId, on]); }, ...timers });
  await glow.touch(7);
  await glow.touch(7);
  assert.equal(timers.size(), 1);
  assert.deepEqual(glow.active(), [7]);
  timers.fireAll();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [[7, true], [7, true], [7, false]]);
  assert.deepEqual(glow.active(), []);
});

test('a failing injection never throws and clear only removes a live glow', async () => {
  const timers = fakeTimers();
  const calls = [];
  const glow = createGlowController({ execute: async (tabId, on) => { calls.push(on); throw new Error('no access'); }, ...timers });
  await glow.touch(3);
  await glow.clear(3);
  await glow.clear(3);
  await glow.touch('x');
  assert.deepEqual(calls, [true, false]);
  assert.equal(timers.size(), 0);
});

test('the painter is self-contained and never captures pointer events', () => {
  const source = paintGlow.toString();
  assert.match(source, /pointer-events:none/);
  assert.match(source, /mode: 'closed'/);
  assert.doesNotMatch(source, /\bimport\b|chrome\./);
  const worker = readFileSync(new URL('../extensions/cretli-chrome/service-worker.js', import.meta.url), 'utf8');
  assert.match(worker, /func: paintGlow/);
  const packager = readFileSync(new URL('../scripts/package-chrome-extension.py', import.meta.url), 'utf8');
  assert.match(packager, /'glow\.js'/);
});

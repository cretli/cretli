import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBootTaskQueue, resolveBootDeferMs, BOOT_DEFER_DEFAULT_MS } from '../lib/boot-deferred-tasks.js';
import { createPeriodicJobRunner } from '../lib/periodic-job-runner.js';
import { loopBlocks, startLoopBlockAttribution, withPerformanceContext } from '../lib/server-health/loop-blocks.js';

function fakeTimers() {
  const pending = [];
  return {
    pending,
    setTimeoutFn: (fn, ms) => { const handle = { fn, ms }; pending.push(handle); return handle; },
    clearTimeoutFn: (handle) => { pending.splice(pending.indexOf(handle), 1); },
    async fire() { await pending.shift().fn(); },
  };
}

test('deferred boot tasks wait, run one at a time and survive a failure', async () => {
  const timers = fakeTimers();
  const log = [];
  const queue = createBootTaskQueue({
    delayMs: 60_000, gapMs: 5_000, ...timers,
    onPhase: (name) => log.push(name), onError: (name) => log.push(`failed-${name}`),
  });
  queue.add('a', async () => { throw new Error('boom'); });
  queue.add('b', () => {});
  queue.start();
  assert.deepEqual(timers.pending.map((t) => t.ms), [60_000]);
  await timers.fire();
  assert.deepEqual(log, ['failed-a']);
  assert.deepEqual(timers.pending.map((t) => t.ms), [5_000]);
  await timers.fire();
  assert.deepEqual(log, ['failed-a', 'deferred-b']);
  assert.equal(timers.pending.length, 0);
});

test('stop drops the tasks that have not run', () => {
  const timers = fakeTimers();
  const queue = createBootTaskQueue({ delayMs: 10, ...timers });
  queue.add('a', () => assert.fail('must not run'));
  queue.start();
  queue.stop();
  assert.equal(timers.pending.length, 0);
});

test('CRETLI_BOOT_DEFER_MS overrides the quiet window', () => {
  assert.equal(resolveBootDeferMs({}), BOOT_DEFER_DEFAULT_MS);
  assert.equal(resolveBootDeferMs({ CRETLI_BOOT_DEFER_MS: '0' }), 0);
  assert.equal(resolveBootDeferMs({ CRETLI_BOOT_DEFER_MS: 'x' }), BOOT_DEFER_DEFAULT_MS);
});

test('periodic boot runs are delayed and spaced, also after re-registration', () => {
  const timers = fakeTimers();
  const runner = createPeriodicJobRunner({
    now: () => 1000, ...timers, setIntervalFn: () => ({}), clearIntervalFn: () => {},
  });
  const job = (id) => ({ id, intervalMs: 1000, runOnStart: true, isEnabled: () => true, run: () => {} });
  runner.register(job('a'));
  runner.register(job('b'));
  runner.start({ bootDelayMs: 60_000, bootStaggerMs: 5_000 });
  assert.deepEqual(timers.pending.map((t) => t.ms), [60_000, 65_000]);
  runner.register(job('b'));
  assert.deepEqual(timers.pending.map((t) => t.ms), [60_000, 65_000]);
});

test('a deferred task and a periodic job name the event-loop blocks they cause', async () => {
  startLoopBlockAttribution();
  const spin = () => { const end = performance.now() + 260; while (performance.now() < end) { /* synthetic load */ } };
  const later = () => new Promise((resolve) => { setImmediate(() => { spin(); resolve(undefined); }); });
  const timers = fakeTimers();
  const queue = createBootTaskQueue({ delayMs: 10, ...timers, onPhase: () => {} });
  queue.add('repair', later);
  queue.start();
  await withPerformanceContext('delegation boot', () => timers.fire());
  const runner = createPeriodicJobRunner(timers);
  runner.register({ id: 'cleanup', intervalMs: 1000, isEnabled: () => true, run: later });
  await withPerformanceContext('delegation boot', () => runner.runNow('cleanup'));
  const names = loopBlocks.snapshot().recent.map((row) => row.attribution);
  assert.ok(names.includes('boot: repair'), names.join());
  assert.ok(names.includes('job: cleanup'), names.join());
});

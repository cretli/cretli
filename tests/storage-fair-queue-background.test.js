import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createFairQueue,
  defaultStoragePriority,
  DEFAULT_AGING_MS,
  DEFAULT_BACKGROUND_MAX_DEPTH,
  DEFAULT_BYPASS_EVERY,
  runAsStorageBackground,
  STORAGE_CLASSES,
  STORAGE_PRIORITIES,
} from '../lib/storage/fair-queue.js';
import { StorageError } from '../lib/storage/errors.js';

function createClock(start = 1000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

let nextId = 0;
function req(priority, extra = {}) {
  nextId += 1;
  return { id: `bg${nextId}`, priority, sizeBytes: 10, ...extra };
}

describe('storage queue background class', () => {
  it('sits below normal and keeps the foreground list unchanged', () => {
    assert.deepEqual(STORAGE_CLASSES, [...STORAGE_PRIORITIES, 'background']);
    assert.equal(STORAGE_PRIORITIES.includes('background'), false);
  });

  it('serves a normal request queued behind 10 background jobs first', () => {
    const clock = createClock();
    const queue = createFairQueue({ now: clock.now });
    for (let i = 0; i < 10; i += 1) {
      queue.push(req('background', { tag: `b${i}` }));
      clock.advance(1);
    }
    queue.push(req('normal', { tag: 'normal' }));
    const served = [];
    for (let entry = queue.shift(); entry; entry = queue.shift()) served.push(entry.tag);
    assert.equal(served[0], 'normal');
    assert.deepEqual(served.slice(1), Array.from({ length: 10 }, (_, i) => `b${i}`));
  });

  it('serves an aged background job within K + 1 dispatches under a constant normal stream', () => {
    const clock = createClock(0);
    const queue = createFairQueue({ now: clock.now, maxDepth: 100000 });
    queue.push(req('background', { tag: 'background' }));
    // Keep the normal class non-empty for the whole run: strict priority alone would starve the background job.
    for (let i = 0; i < 4; i += 1) queue.push(req('normal'));
    let dispatchesAfterAging = null;
    let served = false;
    for (let step = 0; step < 5000 && !served; step += 1) {
      queue.push(req('normal'));
      const aged = clock.now() >= DEFAULT_AGING_MS;
      if (aged && dispatchesAfterAging === null) dispatchesAfterAging = 0;
      const entry = queue.shift();
      if (dispatchesAfterAging !== null) dispatchesAfterAging += 1;
      if (entry.tag === 'background') served = true;
      clock.advance(1);
    }
    assert.ok(served, 'background job starved');
    assert.ok(dispatchesAfterAging <= DEFAULT_BYPASS_EVERY + 1, `served after ${dispatchesAfterAging} dispatches past aging`);
  });

  it('keeps stop within one bypass while aged background work is pending', () => {
    const clock = createClock(0);
    const queue = createFairQueue({ now: clock.now, maxDepth: 100000 });
    for (let i = 0; i < DEFAULT_BACKGROUND_MAX_DEPTH; i += 1) queue.push(req('background'));
    clock.advance(DEFAULT_AGING_MS + 1);
    let others = 0;
    let maxOthers = 0;
    for (let step = 0; step < 200; step += 1) {
      queue.push(req('stop', { tag: 'stop' }));
      queue.push(req('stop', { tag: 'stop' }));
      const entry = queue.shift();
      if (entry.tag === 'stop') others = 0;
      else maxOthers = Math.max(maxOthers, (others += 1));
      clock.advance(1);
    }
    assert.equal(maxOthers, 1);
  });

  it('caps queued background requests with a retryable busy and leaves room for normal', () => {
    const queue = createFairQueue({ now: createClock().now, classLimits: { background: 3 } });
    for (let i = 0; i < 3; i += 1) queue.push(req('background'));
    assert.throws(() => queue.push(req('background')), (err) => {
      assert.ok(err instanceof StorageError);
      assert.equal(err.code, 'busy');
      assert.equal(err.retryable, true);
      assert.equal(err.details.operation, 'class_depth');
      return true;
    });
    queue.push(req('normal'));
    assert.equal(queue.size, 4);
    assert.equal(queue.metrics().classLimits.background, 3);
    assert.equal(queue.metrics().counters.rejectedBusy, 1);
  });

  it('defaults the background cap and rejects a cap for an unknown class', () => {
    assert.equal(createFairQueue().metrics().classLimits.background, DEFAULT_BACKGROUND_MAX_DEPTH);
    assert.deepEqual(createFairQueue({ priorities: ['a', 'b'] }).metrics().classLimits, {});
    assert.throws(() => createFairQueue({ classLimits: { nope: 1 } }), TypeError);
    assert.throws(() => createFairQueue({ classLimits: { background: 0 } }), TypeError);
  });

  it('uses background as the default class only inside runAsStorageBackground, across awaits', async () => {
    assert.equal(defaultStoragePriority(), 'normal');
    const seen = await runAsStorageBackground(async () => {
      const before = defaultStoragePriority();
      await new Promise((resolve) => setImmediate(resolve));
      return [before, defaultStoragePriority()];
    });
    assert.deepEqual(seen, ['background', 'background']);
    assert.equal(defaultStoragePriority(), 'normal');
  });
});

describe('storage worker host background class', () => {
  it('queues requests issued inside runAsStorageBackground as background, explicit priorities unchanged', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const { createStorageWorkerHost } = await import('../lib/storage/worker-host.js');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-storage-bg-'));
    const host = createStorageWorkerHost({
      dbDir: root,
      handlersPath: fileURLToPath(new URL('./fixtures/storage-worker-handlers.js', import.meta.url)),
    });
    try {
      await host.start();
      await host.command('setup', {});
      await runAsStorageBackground(async () => {
        await host.command('put', { k: 'bg', v: '1' });
        await host.command('put', { k: 'final', v: '1' }, { priority: 'final' });
      });
      await host.command('put', { k: 'fg', v: '1' });
      const { byPriority } = host.getMetrics();
      assert.equal(byPriority.background.dispatched, 1);
      assert.equal(byPriority.final.dispatched, 1);
      assert.equal(byPriority.normal.dispatched, 2, 'setup + fg stay normal');
      await assert.rejects(host.command('put', { k: 'x', v: '1' }, { priority: 'idle' }), /Unknown storage priority/);
    } finally {
      await host.close({ timeoutMs: 1000 }).catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

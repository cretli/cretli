import './helpers/isolated-data-dir.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createPressureMonitor, pressureLevel } from '../lib/host-pressure.js';
import { startChatSearchService, closeChatSearchService, getChatSearchIndexer } from '../lib/chat-search/chat-search-service.js';

const sample = (free, psi = 0) => ({ totalBytes: 64 * 2 ** 30, availableBytes: free * 2 ** 30, psi, swapRatio: 1 });

test('swap alone never holds starts, PSI and headroom limit them independently', () => {
  assert.deepEqual([16, 15, 10, 9, 6, 5].map(x => pressureLevel(sample(x))), [0, 1, 1, 2, 2, 3]);
  assert.deepEqual([0, 0.6, 5, 20].map(x => pressureLevel(sample(32, x))), [0, 1, 2, 3]);
  assert.equal(pressureLevel({ totalBytes: null, availableBytes: null, psi: 0, swapRatio: 0 }), 0);
});

test('hold a critical reading for 15 seconds before resuming', () => {
  let now = 0;
  const read = createPressureMonitor(() => sample(now ? 20 : 2), () => now);
  assert.equal(read().level, 3);
  now = 14000;
  assert.equal(read().level, 3);
  now = 15000;
  assert.equal(read().level, 0);
});

test('replace an exited search worker and keep the replacement usable', async t => {
  const root = mkdtempSync(join(tmpdir(), 'search-recovery-'));
  t.after(async () => {
    await closeChatSearchService();
    rmSync(root, { recursive: true, force: true });
  });
  const first = await startChatSearchService({ dataDir: join(root, 'data'), controlDir: join(root, 'control'),
    backendKind: () => 'legacy', loadChatRows: async () => [] });
  await first.indexer.idle();
  await first.runtime.worker.terminate();
  for (let i = 0; i < 100; i++) {
    await sleep(100);
    const next = getChatSearchIndexer();
    if (next && next !== first.indexer) {
      await next.status();
      return;
    }
  }
  assert.fail('worker was not replaced');
});

test('Gradle queue respects pressure, cancellation and FIFO recovery', async t => {
  const { createGradleQueue } = await import('../lib/android/gradle-queue.js');
  let level = 2;
  const queue = createGradleQueue({ maxConcurrency: 4, maxQueue: 5, getSettings: () => ({}), pressure: () => level });
  t.after(() => queue.dispose());
  const runs = [];
  const abort = new AbortController();
  const first = queue.run(async () => runs.push(1));
  const cancelled = queue.run(async () => runs.push(2), { signal: abort.signal });
  const third = queue.run(async () => runs.push(3));
  assert.equal(queue.stats().queued, 3);
  abort.abort();
  await assert.rejects(cancelled, { code: 'build-cancelled' });
  assert.deepEqual(runs, []);
  level = 1;
  queue.pump();
  assert.equal(queue.stats().active, 1);
  await Promise.all([first, third]);
  assert.deepEqual(runs, [1, 3]);
  level = 0;
  assert.equal(queue.stats().maxConcurrency, 2);
});

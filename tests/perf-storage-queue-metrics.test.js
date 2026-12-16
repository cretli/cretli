import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStorageWorkerHost } from '../lib/storage/worker-host.js';
import { readServerMetrics } from '../lib/server-health/server-metrics.js';

test('live worker queue reports depth, wait, expiration and protected retry windows', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-storage-'));
  const host = createStorageWorkerHost({ dbDir: root, handlersPath: fileURLToPath(new URL('./fixtures/storage-worker-handlers.js', import.meta.url)), protectedExpiryRetries: 1 });
  try {
    await host.start(); await host.command('setup', {});
    const before = readServerMetrics().storage_queue.normal.windows['1m'].expired;
    const blocker = host.command('spin', { ms: 350 });
    const expired = assert.rejects(host.command('put', { k: 'x', v: 'x' }, { deadlineMs: 30 }), err => err.code === 'busy');
    const retry = assert.rejects(host.command('put', { k: 'y', v: 'y' }, { priority: 'claim', deadlineMs: 30 }), err => err.code === 'busy');
    assert.ok(readServerMetrics().storage_queue.normal.depth >= 1);
    await Promise.all([expired, retry, blocker]);
    const m = readServerMetrics().storage_queue;
    for (const w of ['1m', '5m', '15m']) {
      assert.equal(m.normal.windows[w].expired, before + 1);
      assert.equal(m.claim.windows[w].expiryRetried, 1);
      assert.equal(m.claim.windows[w].expired, 1);
      assert.ok(m.normal.windows[w].count >= 2);
      assert.ok(m.normal.windows[w].p95 >= 0);
    }
    assert.equal(m.normal.depth, 0);
  } finally { await host.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

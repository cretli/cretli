import test from 'node:test';
import assert from 'node:assert/strict';
import { createChatArchiveBatch } from '../app_front/features/chat/chatArchiveBatch.js';

function harness() {
  const timers = new Map();
  let id = 0;
  let revision = 0;
  const batch = createChatArchiveBatch({
    invalidateList: () => { revision += 1; },
    setTimeoutFn: (fn) => { timers.set(++id, fn); return id; },
    clearTimeoutFn: (key) => timers.delete(key),
  });
  return {
    batch, timers, revision: () => revision,
    async flush() {
      const callbacks = [...timers.values()];
      timers.clear();
      callbacks.forEach((fn) => fn());
      await Promise.resolve();
    },
  };
}

test('a burst waits for all writes and reconciles once, including out-of-order responses', async () => {
  const h = harness();
  let reloads = 0;
  const first = h.batch.begin();
  const second = h.batch.begin();
  h.batch.scheduleReload(() => { reloads += 1; });
  second();
  assert.equal(h.batch.isPending(), true);
  assert.equal(h.timers.size, 0);
  first();
  assert.equal(h.batch.isPending(), false);
  assert.equal(h.timers.size, 1);
  first();
  assert.equal(h.revision(), 5, 'write boundaries and the queued reconciliation invalidate older reads');
  await h.flush();
  assert.equal(reloads, 1);
});

test('another swipe cancels the pending refresh until its own write settles', async () => {
  const h = harness();
  let reloads = 0;
  h.batch.begin()();
  h.batch.scheduleReload(() => { reloads += 1; });
  const settle = h.batch.begin();
  await h.flush();
  assert.equal(reloads, 0);
  settle();
  await h.flush();
  assert.equal(reloads, 1, 'the queued reconciliation survives the next gesture');
});

test('a new archive during reconciliation queues another refresh and invalidates the old read', async () => {
  const h = harness();
  let resolveReload;
  h.batch.scheduleReload(() => new Promise((resolve) => { resolveReload = resolve; }));
  await h.flush();
  const revision = h.revision();
  const settle = h.batch.begin();
  assert.ok(h.revision() > revision);
  let reloads = 0;
  h.batch.scheduleReload(() => { reloads += 1; });
  resolveReload();
  assert.equal(h.timers.size, 0);
  settle();
  await h.flush();
  assert.equal(reloads, 1);
});

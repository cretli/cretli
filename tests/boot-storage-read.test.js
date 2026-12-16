import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { StorageError } from '../lib/storage/errors.js';
import { readBootSnapshot } from '../lib/delegation-runtime-boot.js';
import { setDelegationLifecycleState, resetDelegationLifecycleForTest } from '../lib/delegation-lifecycle.js';

test.beforeEach(() => setDelegationLifecycleState('initializing'));
test.afterEach(() => resetDelegationLifecycleForTest());

test('a wrapped worker deadline can recover on the last boot attempt', async () => {
  const cause = new StorageError('busy', 'Storage request expired in queue', {
    details: { operation: 'deadline', commitState: 'not_committed' },
  });
  let calls = 0;
  const rows = await readBootSnapshot('search-chat-rows', async () => {
    if (++calls < 3) throw new Error('Could not load rows', { cause });
    return [{ id: 'a' }];
  });
  assert.equal(calls, 3);
  assert.deepEqual(rows, [{ id: 'a' }]);
});

test('a permanent failure stops boot reads even with the queue expiry message', async () => {
  const error = new StorageError('busy', 'Storage request expired in queue', {
    retryable: false, details: { commitState: 'not_committed' },
  });
  let calls = 0;
  await assert.rejects(readBootSnapshot('history-heads', async () => {
    calls++;
    throw error;
  }), (err) => err === error);
  assert.equal(calls, 1);
});

test('shutdown discards a snapshot returned by an in-flight read', async () => {
  const pending = readBootSnapshot('chat-rows', async () => []);
  setDelegationLifecycleState('shutting_down');
  await assert.rejects(pending, /Shutdown during boot snapshot/);
});

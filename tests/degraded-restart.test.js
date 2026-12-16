import { ISOLATED_DATA_DIR } from './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { StorageError } from '../lib/storage/errors.js';
import { markDeferredBootFailed, prepareDegradedRestartStore, readBootSnapshot, shutdownDelegationRuntime } from '../lib/delegation-runtime-boot.js';
import { getDelegationLifecycleState, setDelegationLifecycleState } from '../lib/delegation-lifecycle.js';
import { getRecoveryStoreDatabase } from '../lib/recovery/recovery-store.ts';
import { createFastRestartRunner } from '../lib/restart-fast-runtime.js';
import { readFastRestartParticipants } from '../lib/restart-fast.js';

const refusal = new StorageError('busy', 'Storage request expired in queue', {
  retryable: true, details: { operation: 'deadline', commitState: 'not_committed' },
});

test('boot retries the rejected snapshot and returns only the successful read', async () => {
  setDelegationLifecycleState('initializing');
  let calls = 0;
  const heads = await readBootSnapshot('history-heads', async () => {
    if (++calls === 1) throw refusal;
    return { a: 12 };
  });
  assert.equal(calls, 2);
  assert.deepEqual(heads, { a: 12 });
  assert.equal(getDelegationLifecycleState(), 'initializing');
});

test('unknown outcome is not retried and shutdown prevents the next attempt', async () => {
  let calls = 0;
  const unknown = { ...refusal, details: { commitState: 'unknown' } };
  await assert.rejects(readBootSnapshot('chat-rows', async () => {
    calls++;
    throw unknown;
  }), (err) => err === unknown);
  await assert.rejects(readBootSnapshot('chat-rows', async () => {
    calls++;
    setDelegationLifecycleState('shutting_down');
    throw refusal;
  }), /Shutdown during boot/);
  assert.equal(calls, 2);
});

test('failed restart preparation leaves live chats and Watchers alone', async () => {
  const events = [];
  const runner = createFastRestartRunner({ dataDir: ISOLATED_DATA_DIR, deps: {
    prepareStore: () => { throw new Error('store unavailable'); },
    loadWatchers: () => { events.push('watchers'); return []; },
    listLive: () => { events.push('chats'); return []; },
  } });
  await assert.rejects(runner({ trigger: () => events.push('restart') }), /store unavailable/);
  assert.deepEqual(events, []);
});

test('exhausted history seed permits a durable restart without enabling delegation', async () => {
  setDelegationLifecycleState('initializing');
  prepareDegradedRestartStore();
  assert.throws(() => getRecoveryStoreDatabase(), { code: 'store_not_open' });
  let calls = 0;
  await assert.rejects(readBootSnapshot('history-heads', async () => {
    calls++;
    throw refusal;
  }), (err) => err === refusal);
  assert.equal(calls, 3);
  markDeferredBootFailed(refusal);
  const events = [];
  const runner = createFastRestartRunner({ dataDir: ISOLATED_DATA_DIR, deps: {
    prepareStore: prepareDegradedRestartStore,
    loadSettings: () => ({}),
    loadWatchers: () => [],
    listLive: () => [{ chatId: 'a', transport: 'codex', sessionId: 'session', busy: true, canSteer: false }],
    interrupt: () => {
      assert.equal(readFastRestartParticipants(getRecoveryStoreDatabase()).participants[0].chatId, 'a');
      events.push('interrupt');
      return 'clean';
    },
  } });
  try {
    await runner({ graceMs: 0, trigger: () => events.push('restart') });
    assert.deepEqual(events, ['interrupt', 'restart']);
    assert.equal(getDelegationLifecycleState(), 'degraded');
    const db = getRecoveryStoreDatabase();
    prepareDegradedRestartStore();
    assert.equal(getRecoveryStoreDatabase(), db);
  } finally {
    await shutdownDelegationRuntime();
  }
  assert.throws(() => getRecoveryStoreDatabase(), { code: 'store_not_open' });
});

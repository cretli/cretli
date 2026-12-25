import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createDelegationRecord,
  delegationLoadStats,
  loadDelegationsReadonly,
  pendingDelegationWarmup,
  updateDelegationRecord,
  warmDelegationsReadonly,
} from '../lib/persist/delegations-persist.js';
import { closeDelegationSqlite } from '../lib/persist/delegation-sqlite.js';
import { setDelegationStoreBackend } from '../lib/persist/delegation-store-backend.js';

const create = (n) => createDelegationRecord({ parentChatId: `p${n}`, childChatId: `c${n}`, workspaceFolder: '/tmp/warm' });

test('warm-up normalizes every row in slices; the full load then normalizes nothing', async () => {
  setDelegationStoreBackend('sqlite');
  const ids = Array.from({ length: 40 }, (_, n) => create(n).id);
  closeDelegationSqlite();
  const run = warmDelegationsReadonly({ sliceMs: 0 });
  assert.ok(pendingDelegationWarmup(), 'async readers can wait for it');
  // A write between slices must not be hidden by the row read before it.
  await new Promise((resolve) => { setImmediate(resolve); });
  updateDelegationRecord(ids.at(-1), { reportSummary: 'written-during-warmup' });
  const result = await run;
  assert.equal(result.rows, 40);
  assert.ok(result.slices >= 5, 'yields between batches');
  await pendingDelegationWarmup();
  assert.equal(pendingDelegationWarmup(), null);
  const before = delegationLoadStats.rowsNormalized;
  const rows = loadDelegationsReadonly();
  assert.deepEqual(rows.map((row) => row.id), ids, 'store order is unchanged');
  assert.equal(rows.at(-1).reportSummary, 'written-during-warmup');
  assert.ok(delegationLoadStats.rowsNormalized - before <= 1, 'only the row written meanwhile');
});

test('warm-up stops when the store closes, and never leaves readers waiting on a failure', async () => {
  closeDelegationSqlite();
  const run = warmDelegationsReadonly({ sliceMs: 0 });
  await new Promise((resolve) => { setImmediate(resolve); });
  closeDelegationSqlite();
  assert.ok((await run).rows < 40);
  assert.equal(loadDelegationsReadonly().length, 40);

  const failed = warmDelegationsReadonly({ after: Promise.reject(new Error('prefetch')) });
  await assert.rejects(failed, /prefetch/);
  await pendingDelegationWarmup();
  assert.equal(pendingDelegationWarmup(), null);
});

test('the JSON store needs no warm-up', async () => {
  setDelegationStoreBackend('json');
  assert.deepEqual(await warmDelegationsReadonly(), { rows: 0, slices: 0 });
});

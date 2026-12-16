import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import './helpers/isolated-data-dir.js';
import { prefetchDelegationSqliteFile } from '../lib/persist/delegation-sqlite.js';

test('prefetch reads the database and its WAL once per path', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-deleg-prefetch-'));
  try {
    fs.writeFileSync(path.join(dataDir, 'delegations.sqlite'), Buffer.alloc(5 * 1024 * 1024 + 7));
    fs.writeFileSync(path.join(dataDir, 'delegations.sqlite-wal'), Buffer.alloc(1000));
    const first = prefetchDelegationSqliteFile({ dataDir });
    assert.equal(prefetchDelegationSqliteFile({ dataDir }), first, 'one read per path and process');
    const result = await first;
    assert.equal(result.bytes, 5 * 1024 * 1024 + 7 + 1000);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('prefetch resolves without throwing when the store does not exist', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-deleg-prefetch-none-'));
  try {
    assert.deepEqual((await prefetchDelegationSqliteFile({ dataDir })).bytes, 0);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

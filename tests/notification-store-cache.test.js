/**
 * Notification store read cache + compact writes: reads reuse the parsed document while the file signature is
 * unchanged, every external change (rewrite, deletion) is seen, and writes stay synchronous.
 */
import { ISOLATED_DATA_DIR } from './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  __resetNotificationStoreQueueForTest,
  listNotifications,
  publishNotification,
  readNotificationStoreSync,
} from '../lib/notifications/notification-store.ts';

const storePath = path.join(ISOLATED_DATA_DIR, 'notification-center-cache.json');

function fresh() {
  __resetNotificationStoreQueueForTest();
  fs.rmSync(storePath, { force: true });
}

/** @param {() => void} fn */
function countReads(fn) {
  const original = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = /** @type {any} */ ((file, ...rest) => {
    if (String(file) === storePath) reads += 1;
    return original.call(fs, file, ...rest);
  });
  try {
    fn();
  } finally {
    fs.readFileSync = original;
  }
  return reads;
}

const input = (fingerprint) => ({ category: 'system', severity: 'info', title: `T ${fingerprint}`, fingerprint });

test('a write is durable at once, compact, and the following reads do not re-parse the file', async () => {
  fresh();
  const created = await publishNotification(input('fp-1'), { storePath, broadcast: false });
  assert.equal(created.created, true);
  const text = fs.readFileSync(storePath, 'utf8');
  assert.equal(JSON.parse(text).items.length, 1, 'written synchronously');
  assert.ok(!text.includes('\n'), 'compact JSON');
  const reads = countReads(() => {
    assert.equal(listNotifications({}, { storePath }).items.length, 1);
    assert.equal(readNotificationStoreSync({ storePath }).revision, created.revision);
  });
  assert.equal(reads, 0);
  // Control: a cold cache does read the file (so the counter above is live).
  __resetNotificationStoreQueueForTest();
  assert.equal(countReads(() => readNotificationStoreSync({ storePath })), 1);
  // A deduped publish is still a no-op and needs no file read either.
  assert.equal((await publishNotification(input('fp-1'), { storePath, broadcast: false })).created, false);
});

test('callers cannot change the cached document', async () => {
  fresh();
  await publishNotification(input('fp-2'), { storePath, broadcast: false });
  const doc = readNotificationStoreSync({ storePath });
  doc.items.length = 0;
  doc.tombstones.push({ fingerprint: 'x', createdAt: '' });
  const again = readNotificationStoreSync({ storePath });
  assert.equal(again.items.length, 1);
  assert.equal(again.tombstones.length, 0);
});

test('an external rewrite or deletion is always seen', async () => {
  fresh();
  await publishNotification(input('fp-3'), { storePath, broadcast: false });
  const doc = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  doc.items[0].title = 'Changed elsewhere';
  fs.writeFileSync(`${storePath}.tmp`, JSON.stringify(doc));
  fs.renameSync(`${storePath}.tmp`, storePath);
  assert.equal(listNotifications({}, { storePath }).items[0].title, 'Changed elsewhere');
  fs.rmSync(storePath);
  assert.equal(readNotificationStoreSync({ storePath }).items.length, 0);
  assert.equal((await publishNotification(input('fp-3'), { storePath, broadcast: false })).created, true);
});

test('fields the reader drops are not served from the cache either', async () => {
  fresh();
  await publishNotification({ ...input('fp-4'), undo: { kind: 'archiveChat', chatId: 'c1' } }, { storePath, broadcast: false });
  const cached = readNotificationStoreSync({ storePath }).items[0];
  __resetNotificationStoreQueueForTest();
  const parsed = readNotificationStoreSync({ storePath }).items[0];
  assert.deepEqual(cached, parsed);
});

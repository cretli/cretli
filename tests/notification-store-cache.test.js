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
  NOTIFICATION_MAX_AGE_MS,
  NOTIFICATION_MAX_RECORDS,
  __resetNotificationStoreQueueForTest,
  listNotifications,
  pruneNotificationStore,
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

test('evicted rows are added to the retained tombstones exactly as a full prune would do it', async () => {
  fresh();
  const start = Date.UTC(2026, 0, 1);
  const day = 24 * 60 * 60 * 1000;
  const total = NOTIFICATION_MAX_RECORDS + 40;
  /** @type {any} */
  let expected = { items: [], tombstones: [] };
  for (let i = 0; i < total; i += 1) {
    const now = start + i * 60_000;
    const result = await publishNotification(input(`run "${i}" ż`), { storePath, broadcast: false, now: () => now });
    const doc = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    expected = pruneNotificationStore([doc.items.find((row) => row.id === result.id), ...expected.items], expected.tombstones, now);
    if (i % 90 === 0 || i > NOTIFICATION_MAX_RECORDS - 3) {
      assert.deepEqual({ items: doc.items, tombstones: doc.tombstones }, expected);
      assert.deepEqual(readNotificationStoreSync({ storePath }), doc);
    }
  }
  assert.equal(expected.tombstones.length, 40);
  // The dedupe answer is the same from the running index and from a cold read of the file.
  const replay = () => publishNotification(input('run "3" ż'), { storePath, broadcast: false, now: () => start + total * 60_000 });
  assert.equal((await replay()).created, false);
  __resetNotificationStoreQueueForTest();
  assert.equal((await replay()).created, false);

  // Retention still ends: everything is past the window, so the old occurrence may appear again.
  const later = start + NOTIFICATION_MAX_AGE_MS + 2 * day;
  await publishNotification(input('later'), { storePath, broadcast: false, now: () => later });
  const pruned = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  assert.deepEqual([pruned.items.length, pruned.tombstones.length], [1, 0]);
  assert.equal((await publishNotification(input('run "3" ż'), { storePath, broadcast: false, now: () => later })).created, true);
});

test('a failed write does not leave a fingerprint marked as known', async (t) => {
  fresh();
  await publishNotification(input('kept'), { storePath, broadcast: false });
  t.mock.method(fs, 'renameSync', () => { throw new Error('disk full'); }, { times: 1 });
  await assert.rejects(publishNotification(input('lost'), { storePath, broadcast: false }), /disk full/);
  assert.equal((await publishNotification(input('lost'), { storePath, broadcast: false })).created, true);
  assert.equal(readNotificationStoreSync({ storePath }).items.length, 2);
});

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import test from 'node:test';

// The budget is read at import time, so set a small one before loading the module.
process.env.CRETLI_USAGE_DAY_CACHE_MB = '1';
const {
  appendUsageEvent,
  getDayFileCacheStats,
  MAX_CACHED_DAY_FILE_BYTES,
  readUsageDiagnostics,
  readUsageEvents,
  resetUsageLedgerCache,
  usageDayPath,
  warmUsageEvents,
} = await import('../lib/persist/usage-persist.js');

test('a window larger than the cache budget still hits the newest days on reread', () => {
  assert.equal(MAX_CACHED_DAY_FILE_BYTES, 1024 * 1024);
  const dataDir = mkdtempSync(path.join(tmpdir(), 'cretli-usage-scan-'));
  resetUsageLedgerCache();
  const days = ['2026-08-20', '2026-08-21', '2026-08-22', '2026-08-23', '2026-08-24'];
  const pad = 'x'.repeat(Math.floor(MAX_CACHED_DAY_FILE_BYTES / 3));
  for (const day of days) {
    appendUsageEvent({ at: `${day}T10:00:00.000Z`, model: day }, { dataDir });
    writeFileSync(usageDayPath(dataDir, day), `${JSON.stringify({ at: `${day}T10:00:00.000Z`, model: day, pad })}\n`, 'utf8');
  }
  const first = readUsageEvents({ from: days[0], to: days[4], dataDir });
  assert.deepEqual(first.map((event) => event.model), days);
  const afterFirst = getDayFileCacheStats();
  assert.ok(afterFirst.bytes <= MAX_CACHED_DAY_FILE_BYTES);

  // LRU eviction would thrash here (zero hits); oldest-day eviction keeps the
  // newest days, so a reread of the recent part of the window hits the cache.
  const recent = readUsageEvents({ from: days[3], to: days[4], dataDir });
  assert.deepEqual(recent.map((event) => event.model), days.slice(3));
  const afterRecent = getDayFileCacheStats();
  assert.equal(afterRecent.parses, afterFirst.parses, 'recent days were served from the cache');
  assert.equal(afterRecent.hits - afterFirst.hits, 2);
});

test('warming a window parses its days ahead and never more than the cache holds', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'cretli-usage-warm-'));
  resetUsageLedgerCache();
  const days = ['2026-08-20', '2026-08-21', '2026-08-22', '2026-08-23', '2026-08-24'];
  const pad = 'x'.repeat(Math.floor(MAX_CACHED_DAY_FILE_BYTES / 3));
  mkdirSync(path.dirname(usageDayPath(dataDir, days[0])), { recursive: true });
  for (const day of days) {
    writeFileSync(usageDayPath(dataDir, day), `${JSON.stringify({ at: `${day}T10:00:00.000Z`, model: day, pad })}\n`, 'utf8');
  }
  await warmUsageEvents({ from: days[0], to: days[4], dataDir });
  const warmed = getDayFileCacheStats();
  assert.equal(warmed.parses, 2, 'only the newest days that fit are parsed');
  const events = readUsageEvents({ from: days[3], to: days[4], dataDir, shared: true });
  assert.deepEqual(events.map((event) => event.model), days.slice(3));
  assert.equal(getDayFileCacheStats().parses, warmed.parses, 'the read finds the days ready');
});

test('a day parsed again after eviction still reports a record damaged in the meantime', () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'cretli-usage-verified-'));
  resetUsageLedgerCache();
  const day = '2026-08-20';
  appendUsageEvent({ at: `${day}T10:00:00.000Z`, model: 'model-a' }, { dataDir });
  const range = { from: day, to: day };
  assert.equal(readUsageEvents({ ...range, dataDir })[0].model, 'model-a');
  const evict = () => {
    // One newer file as large as the whole budget pushes the older day out.
    const other = mkdtempSync(path.join(tmpdir(), 'cretli-usage-evict-'));
    const pad = 'x'.repeat(MAX_CACHED_DAY_FILE_BYTES - 200);
    mkdirSync(path.dirname(usageDayPath(other, day)), { recursive: true });
    writeFileSync(usageDayPath(other, '2026-08-29'), `${JSON.stringify({ at: '2026-08-29T10:00:00.000Z', model: 'big', pad })}\n`, 'utf8');
    readUsageEvents({ from: '2026-08-29', to: '2026-08-29', dataDir: other });
  };
  evict();
  const before = getDayFileCacheStats().parses;
  assert.equal(readUsageDiagnostics({ ...range, dataDir }).corrupt, 0);
  assert.equal(getDayFileCacheStats().parses, before + 1, 'the day was evicted and parsed again');
  evict();
  const file = usageDayPath(dataDir, day);
  writeFileSync(file, readFileSync(file, 'utf8').replace('model-a', 'model-b'), 'utf8');
  assert.equal(readUsageDiagnostics({ ...range, dataDir }).corrupt, 1);
  assert.equal(readUsageDiagnostics({ ...range, dataDir }).corrupt, 1);
});

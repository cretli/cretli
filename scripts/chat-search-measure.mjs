#!/usr/bin/env node
/**
 * Measure a full chat search backfill against a COPY of a real history store (docs/chat-search.md, "Measuring on
 * live data"). Reports backfill time, index size (budget 1.5 GB) and the worst main-thread event-loop delay.
 *
 * The index is built in a fresh temporary directory; the history store is only opened read-only. Point `--store`
 * at a copy (for example `sqlite3 data/storage/cretli-store.sqlite ".backup /tmp/store-copy.sqlite"`), never at the
 * live file of a running server you do not want to load.
 *
 * Usage: node scripts/chat-search-measure.mjs --store /tmp/store-copy.sqlite [--legacy-dir <dir>] [--keep]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { openChatSearchRuntime } from '../lib/persist/chat-search-runtime.js';
import { createChatSearchIndexer } from '../lib/chat-search/indexer.js';
import { WRITE_GATE_TEST_EXEMPTION } from '../lib/storage/maintenance-coordinator.js';

const BUDGET_BYTES = 1.5 * 1024 ** 3;

/** @param {string} name */
function arg(name) {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

const store = arg('--store');
if (!store || !fs.existsSync(store)) {
  console.error('usage: node scripts/chat-search-measure.mjs --store <copy of cretli-store.sqlite> [--legacy-dir <dir>] [--keep]');
  process.exit(2);
}
const legacyDir = arg('--legacy-dir') ?? null;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-chat-search-measure-'));
const dataDir = path.join(root, 'data');

const rt = await openChatSearchRuntime({
  dataDir, controlDir: path.join(root, 'control'), writeGate: WRITE_GATE_TEST_EXEMPTION,
  sourceFile: path.resolve(store), legacyDir, requestTimeoutMs: 10 * 60 * 1000,
});
const indexer = createChatSearchIndexer({ store: rt.store, installHook: false, legacyDir, log: (m) => console.warn(m) });
const histogram = monitorEventLoopDelay({ resolution: 10 });
histogram.enable();
const started = process.hrtime.bigint();
const progress = setInterval(() => {
  void indexer.status().then((s) => console.error(`backfill ${s.backfill_pct}% chats=${s.chats} db=${(Number(s.db_bytes) / 1024 ** 2).toFixed(0)} MB`));
}, 10_000);
try {
  await indexer.start();
  await indexer.idle();
} finally {
  clearInterval(progress);
  histogram.disable();
}
const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
const status = await indexer.status();
await indexer.close();
await rt.close();
const fileBytes = ['', '-wal', '-shm'].reduce((sum, suffix) => {
  try { return sum + fs.statSync(path.join(dataDir, 'storage', `chat-search.sqlite${suffix}`)).size; } catch { return sum; }
}, 0);
const report = {
  backfill_ms: Math.round(elapsedMs),
  chats: status.chats,
  archived_docs: status.archived_docs,
  legacy_import: status.legacy_import,
  index_bytes: fileBytes,
  within_budget: fileBytes <= BUDGET_BYTES,
  event_loop_max_ms: Number((histogram.max / 1e6).toFixed(1)),
  event_loop_p99_ms: Number((histogram.percentile(99) / 1e6).toFixed(1)),
  last_error: status.last_error,
};
console.log(JSON.stringify(report, null, 2));
if (process.argv.includes('--keep')) console.error(`index kept in ${dataDir}`);
else fs.rmSync(root, { recursive: true, force: true });

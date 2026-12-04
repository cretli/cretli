/**
 * Retention of `command_receipts` (A3a, protocol: lib/storage/receipts.md "Retention").
 *
 * Three pieces, split by thread:
 *
 * - worker thread: `pruneReceiptBatch()` deletes ONE small batch of expired receipts inside the storage worker's
 *   own write transaction (control op `receipts.prune`). One batch is one request, so the host queue interleaves
 *   normal commands between batches (the yield) and a batch stays far below the execution watchdog.
 * - an ephemeral worker thread: `planReceiptsPrune()` and `backupBeforePrune()` run on separate connections
 *   (WAL readers) because a `VACUUM INTO` of a multi-GB store would trip the storage worker's execution watchdog
 *   and block its queue. Nothing here ever runs on the main thread except the scheduler timers.
 * - main thread: `createReceiptsRetention()` schedules the periodic run (first run after a delay) and drives
 *   plan -> backup -> batches.
 *
 * Safety rule: if a run would remove more than `BACKUP_ROW_FRACTION` of the rows, a verified consistent copy
 * must exist in the backup dir first; without it nothing is deleted. Copies are never deleted automatically.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { StorageError, STORAGE_ERROR_CODES } from './errors.js';
import { assertWriteAllowed } from './maintenance-coordinator.js';

/**
 * Retry window kept in the store. A receipt is only read to deduplicate a retry of the same commandId or to
 * reconcile an `unknown_commit` (`resolveUnknown`); both happen within seconds to minutes of the original call
 * (callers persist pending commands for at most a day, retry tokens are single-session). 7 days leaves a wide
 * margin for a server that was down over a long weekend with pending work.
 */
export const RECEIPT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Rows deleted per worker transaction. */
export const DEFAULT_PRUNE_BATCH_ROWS = 5000;
/** A run removing more than this fraction of the rows needs the pre-prune copy first. */
export const BACKUP_ROW_FRACTION = 0.1;
/** Infix of the copy file name: `<store file>-pre-receipts-prune-<ts>.sqlite`. */
export const PRUNE_BACKUP_INFIX = '-pre-receipts-prune-';
/** Pages released per batch when the file uses `auto_vacuum = INCREMENTAL`. */
const INCREMENTAL_VACUUM_PAGES = 1000;
const DEFAULT_INTERVAL_MS = 60 * 60 * 1000;
const DEFAULT_START_DELAY_MS = 2 * 60 * 1000;
const JOB_KEY = 'cretliReceiptsRetentionJob';
/**
 * Space reclamation (control op `receipts.compact`, see lib/storage/receipts.md "Disk space"). A file below this
 * size is never compacted: the free pages are simply reused.
 */
export const COMPACT_MIN_FILE_BYTES = 256 * 1024 * 1024;
/** Compact only when at least this fraction of the file is free pages. */
export const COMPACT_MIN_FREE_RATIO = 0.5;
/**
 * A full `VACUUM` costs roughly O(live data), not O(file): 84 MB of live pages in a 7.3 GB file took ~1.6 s.
 * Above this live size the one-time conversion is left to an offline `VACUUM`, so the storage worker's
 * execution watchdog (30 s) and its queue are never at risk.
 */
export const COMPACT_MAX_LIVE_BYTES = 256 * 1024 * 1024;
/** Pages released per compact request when the file already uses `auto_vacuum = INCREMENTAL` (~100 MB at 4 KiB). */
const COMPACT_INCREMENTAL_PAGES = 25000;
/** Upper bound of compact requests per retention run. */
const COMPACT_MAX_STEPS = 40;

/** @param {string} backupDir @param {string} filename @returns {string[]} verified copies of this store file */
export function findPruneBackups(backupDir, filename) {
  const prefix = `${filename}${PRUNE_BACKUP_INFIX}`;
  try {
    return fs.readdirSync(backupDir).filter((name) => name.startsWith(prefix) && name.endsWith('.sqlite')).sort();
  } catch {
    return [];
  }
}

/**
 * Worker side: delete up to `batchRows` receipts older than `cutoff` in one write transaction. Walks the
 * `(dataset_generation, created_at)` index per generation. The generations come from the run's plan (computed once
 * per run); without them the batch falls back to one `SELECT DISTINCT` index scan, which is O(table).
 *
 * @param {DatabaseSync} db
 * @param {{ cutoff: number, batchRows?: number, generations?: string[], requireBackup?: { dir: string, filename: string } | null }} params
 * @param {() => void} [beforeWrite] fence check, runs right after BEGIN IMMEDIATE
 * @returns {{ deleted: number, more: boolean, freelistPages: number }}
 */
export function pruneReceiptBatch(db, params, beforeWrite) {
  const cutoff = Number(params?.cutoff);
  const batchRows = params?.batchRows ?? DEFAULT_PRUNE_BATCH_ROWS;
  if (!Number.isSafeInteger(cutoff) || cutoff < 0 || !Number.isSafeInteger(batchRows) || batchRows < 1 || batchRows > 100000) {
    throw new StorageError(STORAGE_ERROR_CODES.IO, 'Invalid receipts prune parameters', {
      retryable: false, details: { operation: 'receipts_prune', commitState: 'not_committed' },
    });
  }
  const req = params.requireBackup;
  if (req && findPruneBackups(req.dir, req.filename).length === 0) {
    throw new StorageError(STORAGE_ERROR_CODES.CONFLICT, 'Receipts prune needs a verified pre-prune copy first', {
      retryable: false, details: { operation: 'receipts_prune', conflictKind: 'receipts_backup_missing', commitState: 'not_committed' },
    });
  }
  let deleted = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    beforeWrite?.();
    const generations = Array.isArray(params.generations) && params.generations.every((g) => typeof g === 'string')
      ? params.generations
      : db.prepare('SELECT DISTINCT dataset_generation AS g FROM command_receipts').all().map((r) => String(r.g));
    const del = db.prepare(`DELETE FROM command_receipts WHERE dataset_generation = ? AND command_id IN (
      SELECT command_id FROM command_receipts WHERE dataset_generation = ? AND created_at < ? LIMIT ?)`);
    for (const g of generations) {
      if (deleted >= batchRows) break;
      deleted += Number(del.run(g, g, cutoff, batchRows - deleted).changes);
    }
    db.exec('COMMIT');
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw err;
  }
  // Free pages are reused by later receipts; the file only shrinks when the database uses INCREMENTAL auto_vacuum.
  if (deleted > 0 && Number(db.prepare('PRAGMA auto_vacuum').get().auto_vacuum) === 2) {
    db.exec(`PRAGMA incremental_vacuum(${INCREMENTAL_VACUUM_PAGES})`);
  }
  return {
    deleted,
    more: deleted >= batchRows,
    freelistPages: Number(db.prepare('PRAGMA freelist_count').get().freelist_count),
  };
}

/** @param {DatabaseSync} db @param {string} pragma @returns {number} */
function pragmaNumber(db, pragma) {
  return Number(Object.values(/** @type {Record<string, unknown>} */ (db.prepare(`PRAGMA ${pragma}`).get()))[0]);
}

/**
 * Worker side: give the free pages left by pruned receipts back to the file system. Without it a store that
 * once held millions of receipts keeps its peak size forever (decisions.sqlite: 7.3 GB with 98.8% free pages),
 * and every O(size) open check after an unclean exit reads all of it.
 *
 * - `auto_vacuum = INCREMENTAL`: one bounded `PRAGMA incremental_vacuum(N)`; the caller repeats while `more`.
 * - `auto_vacuum = NONE`: a one-time `VACUUM` that also switches the file to INCREMENTAL, so later prune batches
 *   shrink it as they go. Only when the file is large, mostly free and its live data is small (bounded cost)
 *   and the file system has room for the rewrite; otherwise nothing happens (`reason` says why).
 *
 * `VACUUM` is one transaction: a crash or error leaves the file as it was. It never changes rows.
 *
 * @param {DatabaseSync} db
 * @param {{ dbPath?: string, minFileBytes?: number, minFreeRatio?: number, maxLiveBytes?: number, incrementalPages?: number }} [params]
 * @param {() => void} [beforeWrite] fence check, runs right after BEGIN IMMEDIATE
 * @returns {{ action: 'none' | 'vacuum' | 'incremental', reason: string, more: boolean, beforeBytes: number, afterBytes: number, freelistPages: number, autoVacuum: number }}
 */
export function compactReceiptsStore(db, params = {}, beforeWrite) {
  const minFileBytes = params.minFileBytes ?? COMPACT_MIN_FILE_BYTES;
  const minFreeRatio = params.minFreeRatio ?? COMPACT_MIN_FREE_RATIO;
  const maxLiveBytes = params.maxLiveBytes ?? COMPACT_MAX_LIVE_BYTES;
  const incrementalPages = params.incrementalPages ?? COMPACT_INCREMENTAL_PAGES;
  if (![minFileBytes, maxLiveBytes, incrementalPages].every((n) => Number.isSafeInteger(n) && n >= 0)
    || !(minFreeRatio >= 0 && minFreeRatio <= 1)) {
    throw new StorageError(STORAGE_ERROR_CODES.IO, 'Invalid receipts compact parameters', {
      retryable: false, details: { operation: 'receipts_compact', commitState: 'not_committed' },
    });
  }
  const pageSize = pragmaNumber(db, 'page_size');
  const stats = () => {
    const pages = pragmaNumber(db, 'page_count');
    const free = pragmaNumber(db, 'freelist_count');
    return { bytes: pages * pageSize, free, liveBytes: (pages - free) * pageSize, ratio: pages > 0 ? free / pages : 0 };
  };
  const before = stats();
  const autoVacuum = pragmaNumber(db, 'auto_vacuum');
  const result = (/** @type {'none' | 'vacuum' | 'incremental'} */ action, reason) => {
    const after = action === 'none' ? before : stats();
    return {
      action, reason, more: action === 'incremental' && after.free > 0 && after.free < before.free,
      beforeBytes: before.bytes, afterBytes: after.bytes, freelistPages: after.free,
      autoVacuum: action === 'vacuum' ? pragmaNumber(db, 'auto_vacuum') : autoVacuum,
    };
  };
  if (before.bytes < minFileBytes) return result('none', 'small_file');
  if (before.ratio < minFreeRatio) return result('none', 'few_free_pages');
  if (autoVacuum === 1) return result('none', 'auto_vacuum_full');
  if (autoVacuum !== 2) {
    if (before.liveBytes > maxLiveBytes) return result('none', 'live_data_too_large');
    // The rewrite needs room for a temp copy of the live data plus the same amount in the WAL.
    if (params.dbPath) {
      const fsStat = fs.statfsSync(path.dirname(params.dbPath));
      if (Number(fsStat.bavail) * Number(fsStat.bsize) < before.liveBytes * 3) return result('none', 'disk_space');
    }
  }
  // Fence check in its own tiny write transaction: a fenced (zombie) owner must not rewrite the file.
  db.exec('BEGIN IMMEDIATE');
  try {
    beforeWrite?.();
    db.exec('COMMIT');
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw err;
  }
  if (autoVacuum === 2) {
    db.exec(`PRAGMA incremental_vacuum(${incrementalPages})`);
    return result('incremental', 'ok');
  }
  db.exec('PRAGMA auto_vacuum = INCREMENTAL');
  db.exec('VACUUM');
  return result('vacuum', 'ok');
}

/**
 * Read-only plan of a run (separate connection): how many rows exist and how many are expired.
 *
 * @param {{ dbPath: string, cutoff: number }} args
 * @returns {{ total: number, expired: number, needsBackup: boolean, generations: string[] }}
 */
export function planReceiptsPrune({ dbPath, cutoff }) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const total = Number(db.prepare('SELECT count(*) AS n FROM command_receipts').get().n);
    let expired = 0;
    const count = db.prepare('SELECT count(*) AS n FROM command_receipts WHERE dataset_generation = ? AND created_at < ?');
    const generations = db.prepare('SELECT DISTINCT dataset_generation AS g FROM command_receipts').all().map((r) => String(r.g));
    for (const g of generations) expired += Number(count.get(g, cutoff).n);
    return { total, expired, generations, needsBackup: expired > 0 && expired > total * BACKUP_ROW_FRACTION };
  } finally {
    db.close();
  }
}

/** @param {DatabaseSync} db @returns {Record<string, number>} row counts of every table except receipts and sqlite internals */
function domainCounts(db) {
  /** @type {Record<string, number>} */
  const out = {};
  for (const t of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'command_receipts' ORDER BY name").all()) {
    out[String(t.name)] = Number(db.prepare(`SELECT count(*) AS n FROM "${String(t.name).replaceAll('"', '""')}"`).get().n);
  }
  return out;
}

/**
 * Consistent copy via `VACUUM INTO` on a separate read connection, written under a temp name, opened again and
 * compared (row counts of every non-receipt table, e.g. the decisions) and only then renamed to its final name.
 * Throws on any failure and leaves no final file, so a failed backup means no prune.
 *
 * @param {{ dbPath: string, backupDir: string, filename: string, now?: number }} args
 * @returns {{ path: string, tables: Record<string, number> }}
 */
export function backupBeforePrune({ dbPath, backupDir, filename, now = Date.now() }) {
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  const finalPath = path.join(backupDir, `${filename}${PRUNE_BACKUP_INFIX}${stamp}.sqlite`);
  const tmpPath = `${finalPath}.tmp`;
  fs.rmSync(tmpPath, { force: true });
  // VACUUM INTO needs roughly the live size; refuse early instead of filling the disk.
  const need = fs.statSync(dbPath).size;
  const stat = fs.statfsSync(backupDir);
  if (Number(stat.bavail) * Number(stat.bsize) < need * 1.1) throw new Error('not enough free space for the pre-prune copy');
  const src = new DatabaseSync(dbPath, { readOnly: true });
  try {
    src.exec('PRAGMA busy_timeout = 5000');
    const before = domainCounts(src);
    src.prepare('VACUUM INTO ?').run(tmpPath);
    const after = domainCounts(src);
    const copy = new DatabaseSync(tmpPath, { readOnly: true });
    try {
      const copied = domainCounts(copy);
      // The source keeps serving writes; accept a copy equal to the state before or after the copy ran.
      const same = (a) => JSON.stringify(a) === JSON.stringify(copied);
      if (!same(before) && !same(after)) throw new Error('backup copy row counts differ from the source');
      fs.renameSync(tmpPath, finalPath);
      return { path: finalPath, tables: copied };
    } finally {
      copy.close();
    }
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  } finally {
    src.close();
  }
}

/** Ephemeral worker entry: runs one job off the main and storage threads. */
if (!isMainThread && workerData?.[JOB_KEY]) {
  const job = workerData[JOB_KEY];
  try {
    const result = job.kind === 'plan' ? planReceiptsPrune(job) : backupBeforePrune(job);
    parentPort?.postMessage({ ok: true, result });
  } catch (err) {
    parentPort?.postMessage({ ok: false, error: String(/** @type {any} */ (err)?.message ?? err) });
  }
}

/**
 * @param {Record<string, unknown>} job
 * @returns {Promise<any>}
 */
function runJob(job) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(fileURLToPath(import.meta.url), { workerData: { [JOB_KEY]: job } });
    worker.once('message', (msg) => (msg.ok ? resolve(msg.result) : reject(new Error(msg.error))));
    worker.once('error', reject);
    // A no-op after resolve/reject; covers a worker that exits (even with 0) without answering.
    worker.once('exit', (code) => reject(new Error(`receipts retention worker exited with ${code} without a result`)));
  });
}

/**
 * Scheduler for one store. `runOnce()` is also the manual / test entry point.
 *
 * @param {{
 *   host: { control: Function },
 *   dbPath: string,
 *   backupDir: string,
 *   writeGate?: any,
 *   retentionMs?: number,
 *   batchRows?: number,
 *   intervalMs?: number,
 *   startDelayMs?: number,
 *   now?: () => number,
 *   log?: (line: string) => void,
 *   compact?: boolean,
 *   compactParams?: { minFileBytes?: number, minFreeRatio?: number, maxLiveBytes?: number, incrementalPages?: number },
 * }} options `compact: false` skips the space reclamation step; `compactParams` overrides its thresholds (tests)
 */
export function createReceiptsRetention(options) {
  const { host, dbPath, backupDir } = options;
  const filename = path.basename(dbPath);
  const retentionMs = options.retentionMs ?? RECEIPT_RETENTION_MS;
  const batchRows = options.batchRows ?? DEFAULT_PRUNE_BATCH_ROWS;
  const now = options.now ?? Date.now;
  const log = options.log ?? ((line) => console.log(line));
  /** @type {NodeJS.Timeout | null} */
  let timer = null;
  let stopped = false;
  let running = false;

  async function runOnce() {
    if (running) return { skipped: 'running' };
    running = true;
    try {
      assertWriteAllowed(options.writeGate);
      const cutoff = now() - retentionMs;
      const plan = await runJob({ kind: 'plan', dbPath, cutoff });
      if (plan.expired === 0) return { deleted: 0, plan, compact: await compact() };
      let requireBackup = null;
      if (plan.needsBackup && findPruneBackups(backupDir, filename).length === 0) {
        const copy = await runJob({ kind: 'backup', dbPath, backupDir, filename, now: now() });
        log(`[receipts-retention] backup ${copy.path}`);
      }
      if (plan.needsBackup) requireBackup = { dir: backupDir, filename };
      let deleted = 0;
      for (;;) {
        if (stopped) break;
        assertWriteAllowed(options.writeGate);
        const batch = await host.control('receipts.prune', {}, { cutoff, batchRows, generations: plan.generations, requireBackup });
        deleted += batch.deleted;
        if (!batch.more) break;
        // Yield to the event loop so queued commands and timers run between batches.
        await new Promise((resolve) => setImmediate(resolve));
      }
      log(`[receipts-retention] ${filename}: deleted ${deleted} of ${plan.total}`);
      return { deleted, plan, compact: await compact() };
    } finally {
      running = false;
    }
  }

  /**
   * Reclaim free pages after the prune (one storage-worker request per step, yielding in between). A failure is
   * logged and never fails the prune run: the free pages are still reused by later receipts.
   */
  async function compact() {
    if (options.compact === false) return null;
    /** @type {any} */
    let last = null;
    try {
      for (let step = 0; step < COMPACT_MAX_STEPS && !stopped; step += 1) {
        assertWriteAllowed(options.writeGate);
        const started = now();
        const res = await host.control('receipts.compact', {}, { dbPath, ...options.compactParams });
        if (res.action !== 'none') {
          log(`[receipts-retention] ${filename}: ${res.action} ${Math.round(res.beforeBytes / 1048576)} MB -> ${Math.round(res.afterBytes / 1048576)} MB in ${now() - started} ms`);
        }
        last = res;
        if (res.action === 'none' || !res.more) break;
        await new Promise((resolve) => setImmediate(resolve));
      }
    } catch (err) {
      log(`[receipts-retention] ${filename}: compact failed: ${/** @type {any} */ (err)?.message ?? err}`);
    }
    return last;
  }

  function schedule(delay) {
    if (stopped) return;
    timer = setTimeout(() => {
      runOnce().catch((err) => log(`[receipts-retention] ${filename} failed: ${err?.message ?? err}`)).finally(() => schedule(options.intervalMs ?? DEFAULT_INTERVAL_MS));
    }, delay);
    timer.unref?.();
  }

  return Object.freeze({
    runOnce,
    start() { schedule(options.startDelayMs ?? DEFAULT_START_DELAY_MS); },
    stop() { stopped = true; if (timer) clearTimeout(timer); },
  });
}

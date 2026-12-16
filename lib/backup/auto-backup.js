import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { enumerateManaged, isSqliteMain } from './offline/managed-files.js';
import { removeTreeOffThread, runBackgroundJob, yieldToLoop } from '../periodic-job-runner.js';

const HOURLY_MS = 60 * 60 * 1000;
const DAILY_MS = 24 * HOURLY_MS;
let activeStatus = { lastSuccessAt: null, lastError: null };
let activeService = null;
export function getAutoBackupStatus() { return activeService?.status() || { ...activeStatus, available: false, running: false }; }

/** Requests the same serialized backup job used by the hourly timer. */
export function requestAutoBackup() {
  if (!activeService) return false;
  void activeService.run();
  return true;
}

/**
 * JSON files larger than this are not parsed for a record count: the parse runs on the main thread and must
 * stay well inside one background slice (a 5 MB parse took tens of milliseconds).
 */
const RECORD_COUNT_MAX_BYTES = 1024 * 1024;
/** Backups that keep their SQLite copies; older ones keep only the JSON state. */
const SQLITE_COPIES_KEPT = 2;

async function recordCount(rel, file) {
  if (!rel.endsWith('.json')) return null;
  try { if ((await fs.promises.stat(file)).size > RECORD_COUNT_MAX_BYTES) return null; } catch { return null; }
  try {
    const parsed = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    if (Array.isArray(parsed)) return parsed.length;
    for (const key of ['chats', 'items', 'todos', 'events', 'entries']) if (Array.isArray(parsed?.[key])) return parsed[key].length;
  } catch {}
  return null;
}

export async function sha256(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export async function createAutoBackup({ dataDir, now = new Date(), includeSqlite = false }) {
  const root = path.join(dataDir, 'backups', 'auto');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  fs.chmodSync(root, 0o700);
  const timestamp = now.toISOString().replace(/[:.]/g, '-');
  const partial = path.join(root, `.${timestamp}.tmp`);
  const target = path.join(root, timestamp);
  fs.mkdirSync(partial, { mode: 0o700 });
  const entries = [];
  const errors = [];
  try {
    for (const { rel } of enumerateManaged(dataDir).files.filter(({ rel }) => !/(?:-wal|-shm|-journal)$/.test(rel))) {
      // One file per slice: copies and hashes are async, the yield keeps the per-file sync steps apart.
      await yieldToLoop();
      const src = path.join(dataDir, rel);
      if (isSqliteMain(rel) && !includeSqlite) continue;
      if (isSqliteMain(rel) && !hasRoomFor(src, root)) {
        errors.push({ path: rel, message: 'not enough free disk space for the SQLite copy' });
        continue;
      }
      const dest = path.join(partial, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      let sqliteMetadata = null;
      try {
      if (isSqliteMain(rel)) {
        sqliteMetadata = await backupSqliteInWorker(src, dest);
      } else {
        await fs.promises.copyFile(src, dest);
      }
      await fs.promises.chmod(dest, 0o600);
      entries.push({ path: rel, size: sqliteMetadata?.size ?? (await fs.promises.stat(dest)).size, sha256: sqliteMetadata?.sha256 ?? await sha256(dest), records: await recordCount(rel, dest) });
      } catch (error) {
        if (!isSqliteMain(rel)) throw error;
        fs.rmSync(dest, { force: true });
        errors.push({ path: rel, message: String(error?.message || error) });
      }
    }
    const manifest = { format: 'cretli-auto-backup/1', createdAt: now.toISOString(), entries, errors };
    const mf = path.join(partial, 'manifest.json');
    fs.writeFileSync(mf, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    fs.renameSync(partial, target);
    // Pruning deletes whole backup trees (and multi-GB SQLite copies): remove them asynchronously.
    for (const dir of planAutoBackupPrune(root, now.getTime())) await removeTreeOffThread(dir);
    for (const file of planSqliteCopyPrune(root)) await fs.promises.rm(file, { force: true });
    return { path: target, manifest, errors };
  } catch (error) {
    await removeTreeOffThread(partial);
    throw error;
  }
}

/** Free space for a copy of `file` with a 2x margin. */
function hasRoomFor(file, dir) {
  try {
    const stat = fs.statfsSync(dir);
    return Number(stat.bavail) * Number(stat.bsize) > fs.statSync(file).size * 2;
  } catch {
    return false;
  }
}

/**
 * SQLite copies to drop: all but the newest SQLITE_COPIES_KEPT backups that have them (multi-GB each).
 *
 * @param {string} root
 * @returns {string[]} absolute file paths
 */
function planSqliteCopyPrune(root) {
  /** @type {string[]} */
  const files = [];
  const dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.'))
    .map((d) => d.name).sort().reverse();
  let withSqlite = 0;
  for (const name of dirs) {
    const dir = path.join(root, name);
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')); } catch { continue; }
    const sqlite = (manifest.entries || []).filter((entry) => isSqliteMain(entry.path));
    if (!sqlite.length || sqlite.every((entry) => !fs.existsSync(path.join(dir, entry.path)))) continue;
    withSqlite += 1;
    if (withSqlite <= SQLITE_COPIES_KEPT) continue;
    for (const entry of sqlite) files.push(path.join(dir, entry.path));
  }
  return files;
}

function backupSqliteInWorker(source, destination) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./auto-backup-sqlite-worker.js', import.meta.url), { workerData: { source, destination } });
    worker.once('message', (message) => message.ok ? resolve(message) : reject(new Error(message.error)));
    worker.once('error', reject);
    worker.once('exit', (code) => { if (code !== 0) reject(new Error(`SQLite backup worker exited with ${code}`)); });
  });
}

/**
 * Backup directories outside the retention buckets (24 hourly, 7 daily, 4 weekly).
 *
 * @param {string} root
 * @param {number} [now]
 * @returns {string[]} absolute directory paths
 */
function planAutoBackupPrune(root, now = Date.now()) {
  const rows = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.'))
    .map((d) => ({ name: d.name, time: Date.parse(d.name.replace(/-(\d{2})-(\d{2})-(\d{2})Z$/, 'T$1:$2:$3Z')) || fs.statSync(path.join(root, d.name)).mtimeMs }))
    .sort((a, b) => b.time - a.time);
  const keep = new Set();
  const buckets = new Map();
  for (const row of rows) {
    const age = Math.max(0, now - row.time);
    const group = age < DAILY_MS ? 'hour' : age < 7 * DAILY_MS ? 'day' : age < 28 * DAILY_MS ? 'week' : 'expired';
    if (group === 'expired') continue;
    const limit = group === 'hour' ? 24 : group === 'day' ? 7 : 4;
    const n = buckets.get(group) || 0;
    if (n < limit) { keep.add(row.name); buckets.set(group, n + 1); }
  }
  return rows.filter((row) => !keep.has(row.name)).map((row) => path.join(root, row.name));
}

/**
 * Synchronous prune (kept for callers and tests); the backup job itself prunes asynchronously.
 *
 * @param {string} root
 * @param {number} [now]
 * @returns {number} directories removed
 */
export function pruneAutoBackups(root, now = Date.now()) {
  const doomed = planAutoBackupPrune(root, now);
  for (const dir of doomed) fs.rmSync(dir, { recursive: true, force: true });
  return doomed.length;
}

/** Time of the newest backup that still holds SQLite copies (survives restarts), or 0. */
export function lastSqliteBackupAt(dataDir) {
  const root = path.join(dataDir, 'backups', 'auto');
  let newest = 0;
  try {
    for (const d of fs.readdirSync(root, { withFileTypes: true })) {
      if (!d.isDirectory() || d.name.startsWith('.')) continue;
      try {
        const manifest = JSON.parse(fs.readFileSync(path.join(root, d.name, 'manifest.json'), 'utf8'));
        const sqlite = (manifest.entries || []).filter((entry) => isSqliteMain(entry.path));
        if (!sqlite.length || (manifest.errors || []).some((entry) => isSqliteMain(entry.path))) continue;
        if (!sqlite.every((entry) => fs.existsSync(path.join(root, d.name, entry.path)))) continue;
        newest = Math.max(newest, Date.parse(manifest.createdAt) || 0);
      } catch { /* an unreadable backup does not count */ }
    }
  } catch { /* no backups yet */ }
  return newest;
}

/** First run after start: restarts are frequent, so a boot never starts a multi-GB copy at once. */
const FIRST_RUN_DELAY_MS = 10 * 60 * 1000;

export function startAutoBackupService({ dataDir, logger = console, setIntervalFn = setInterval, setTimeoutFn = setTimeout, firstRunDelayMs = FIRST_RUN_DELAY_MS }) {
  let lastSuccessAt = null;
  let lastError = null;
  let lastSqliteAt = lastSqliteBackupAt(dataDir);
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const includeSqlite = Date.now() - lastSqliteAt >= DAILY_MS;
      const result = await runBackgroundJob(() => createAutoBackup({ dataDir, includeSqlite }));
      if (includeSqlite && !result.errors.length) lastSqliteAt = Date.now();
      lastSuccessAt = new Date().toISOString();
      lastError = result.errors.length ? result.errors.map((entry) => `${entry.path}: ${entry.message}`).join('; ') : null;
    } catch (error) {
      lastError = String(error?.message || error);
      logger.error?.('[backup] automatic backup failed:', lastError);
    } finally { activeStatus = { lastSuccessAt, lastError }; running = false; }
  };
  const first = setTimeoutFn(() => { void run(); }, firstRunDelayMs);
  first.unref?.();
  const timer = setIntervalFn(run, HOURLY_MS);
  timer.unref?.();
  const service = {
    run,
    stop: () => {
      clearTimeout(first); clearInterval(timer);
      if (activeService === service) activeService = null;
    },
    status: () => ({ available: true, running, lastSuccessAt, lastError }),
  };
  activeService = service;
  return service;
}

import fs from 'node:fs/promises';
import path from 'node:path';
import { assertSafeRel, isSqliteMain } from './offline/managed-files.js';

const ID = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/;
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
export const LOCAL_BACKUP_PAGE_SIZE = 50;

function refuse(code, status = 400) {
  throw Object.assign(new Error(code), { code, status });
}

/** Reject symlinks in every component, including the backup root. */
async function safePath(root, rel) {
  let current = root;
  for (const segment of ['', ...rel.split('/')]) {
    if (segment) current = path.join(current, segment);
    const stat = await fs.lstat(current);
    if (stat.isSymbolicLink()) refuse('UNSAFE_BACKUP', 400);
  }
  return current;
}

async function readManifest(dataDir, id) {
  if (!ID.test(String(id))) refuse('INVALID_BACKUP');
  try {
    const root = await safePath(dataDir, `backups/auto/${id}`);
    const file = await safePath(root, 'manifest.json');
    if ((await fs.stat(file)).size > MAX_MANIFEST_BYTES) refuse('INVALID_MANIFEST');
    const manifest = JSON.parse(await fs.readFile(file, 'utf8'));
    if (manifest.format !== 'cretli-auto-backup/1' || !Array.isArray(manifest.entries)
      || manifest.entries.length > 50000 || !Number.isFinite(Date.parse(manifest.createdAt))) refuse('INVALID_MANIFEST');
    const paths = new Set();
    for (const entry of manifest.entries) {
      if (!entry || typeof entry.path !== 'string') refuse('INVALID_MANIFEST');
      try { assertSafeRel(entry.path); } catch { refuse('UNSAFE_BACKUP'); }
      if (paths.has(entry.path) || !Number.isSafeInteger(entry.size) || entry.size < 0
        || !/^[a-f0-9]{64}$/.test(entry.sha256)) refuse('INVALID_MANIFEST');
      paths.add(entry.path);
    }
    return { root, manifest };
  } catch (error) {
    if (error.code === 'ENOENT') refuse('BACKUP_NOT_FOUND', 404);
    if (error instanceof SyntaxError) refuse('INVALID_MANIFEST');
    throw error;
  }
}

async function summarize(id, root, manifest) {
  const sqlite = manifest.entries.filter((entry) => isSqliteMain(entry.path));
  const retained = new Set();
  for (const entry of sqlite) {
    try { await safePath(root, entry.path); retained.add(entry.path); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const available = manifest.entries.filter((entry) => !isSqliteMain(entry.path) || retained.has(entry.path));
  return {
    id, createdAt: manifest.createdAt, fileCount: available.length,
    totalBytes: available.reduce((sum, entry) => sum + entry.size, 0),
    sqliteCount: retained.size, prunedSqliteCount: sqlite.length - retained.size,
    warningCount: Array.isArray(manifest.errors) ? manifest.errors.length : 0,
  };
}

/** Lists published snapshots only; unfinished directories never masquerade as successful copies. */
export async function listLocalBackups(dataDir) {
  let dirs;
  try { dirs = await fs.readdir(await safePath(dataDir, 'backups/auto'), { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return { snapshots: [], invalidCount: 0, unfinishedCount: 0 }; throw error; }
  const snapshots = [];
  let invalidCount = 0;
  for (const dir of dirs.filter((item) => ID.test(item.name)).sort((a, b) => b.name.localeCompare(a.name))) {
    try {
      const { root, manifest } = await readManifest(dataDir, dir.name);
      snapshots.push(await summarize(dir.name, root, manifest));
    } catch { invalidCount += 1; }
  }
  return {
    snapshots, invalidCount,
    unfinishedCount: dirs.filter((item) => item.isDirectory() && item.name.startsWith('.') && item.name.endsWith('.tmp')).length,
  };
}

/** One bounded file page. Missing SQLite payloads are expected after retention pruning. */
export async function readLocalBackupPage(dataDir, id, offset = 0) {
  if (!Number.isSafeInteger(offset) || offset < 0) refuse('INVALID_OFFSET');
  const { root, manifest } = await readManifest(dataDir, id);
  const entries = [...manifest.entries].sort((a, b) => (a.path === 'chats.json' ? -1 : b.path === 'chats.json' ? 1 : a.path.localeCompare(b.path)));
  const files = [];
  for (const entry of entries.slice(offset, offset + LOCAL_BACKUP_PAGE_SIZE)) {
    let available = true;
    try { await safePath(root, entry.path); } catch (error) { if (error.code === 'ENOENT') available = false; else throw error; }
    files.push({ path: entry.path, size: entry.size, sha256: entry.sha256, records: entry.records ?? null, available });
  }
  return {
    snapshot: await summarize(id, root, manifest), files, offset,
    nextOffset: offset + files.length < entries.length ? offset + files.length : null,
    totalFiles: entries.length,
  };
}

/** Downloads are restricted to manifest members; a user-supplied path is never a filesystem capability. */
export async function resolveLocalBackupFile(dataDir, id, rel) {
  const { root, manifest } = await readManifest(dataDir, id);
  if (typeof rel !== 'string' || !manifest.entries.some((entry) => entry.path === rel)) refuse('FILE_NOT_FOUND', 404);
  try {
    const file = await safePath(root, rel);
    if (!(await fs.stat(file)).isFile()) refuse('FILE_NOT_FOUND', 404);
    return file;
  } catch (error) { if (error.code === 'ENOENT') refuse('FILE_NOT_FOUND', 404); throw error; }
}

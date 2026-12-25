/**
 * Transactional SQLite backend for delegations (Node.js node:sqlite).
 * Target: one host, WAL, busy timeout. Not a multi-region store.
 */

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { resolveDataPath } from '../runtime-paths.js';
import {
  DELEGATION_SQLITE_SCHEMA_VERSION,
  assertSqliteSchemaVersion,
} from './delegation-schema.js';
import { compactJsonValue } from './compact-json.js';
import { computeDelegationIndexFields } from './delegation-index-fields.js';

const SQLITE_BUSY_TIMEOUT_MS = 8000;

const DDL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS delegations (
  id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL,
  status TEXT NOT NULL,
  parent_chat_id TEXT NOT NULL,
  controller_chat_id TEXT NOT NULL DEFAULT '',
  child_chat_id TEXT NOT NULL DEFAULT '',
  workspace_folder TEXT NOT NULL DEFAULT '',
  idempotency_key TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  archived_at TEXT NOT NULL DEFAULT '',
  json TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_delegations_idempotency
  ON delegations(idempotency_key) WHERE idempotency_key != '';
CREATE INDEX IF NOT EXISTS idx_delegations_parent_status
  ON delegations(parent_chat_id, status);
CREATE INDEX IF NOT EXISTS idx_delegations_queued_created
  ON delegations(created_at) WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS idx_delegations_created
  ON delegations(created_at);
CREATE TABLE IF NOT EXISTS attempts (
  id TEXT PRIMARY KEY,
  delegation_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attempts_delegation ON attempts(delegation_id);
CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY,
  delegation_id TEXT NOT NULL,
  delivered_at TEXT NOT NULL DEFAULT '',
  next_attempt_at TEXT NOT NULL DEFAULT '',
  json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outbox_delegation ON outbox(delegation_id, next_attempt_at);
CREATE TABLE IF NOT EXISTS mailbox (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  to_chat_id TEXT NOT NULL,
  from_chat_id TEXT NOT NULL DEFAULT '',
  delegation_id TEXT NOT NULL DEFAULT '',
  idempotency_key TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  json TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_mailbox_idempotency
  ON mailbox(idempotency_key) WHERE idempotency_key != '';
CREATE INDEX IF NOT EXISTS idx_mailbox_to_status ON mailbox(to_chat_id, status);
CREATE INDEX IF NOT EXISTS idx_mailbox_status_created ON mailbox(status, created_at);
CREATE INDEX IF NOT EXISTS idx_mailbox_from ON mailbox(from_chat_id);
CREATE INDEX IF NOT EXISTS idx_mailbox_delegation ON mailbox(delegation_id);
CREATE TABLE IF NOT EXISTS idempotency_tombstones (
  key TEXT PRIMARY KEY,
  delegation_id TEXT NOT NULL,
  until_at TEXT NOT NULL
);
`;

/** @type {DatabaseSync | null} */
let db = null;
let dbPath = '';

/**
 * Parsed delegation rows of the open database keyed by id. A hit needs the
 * stored revision to match, and every upsert through this module drops its
 * entry, so only an out-of-process writer could make it stale; the owner lock
 * keeps that writer out while the server runs. Rows are shared: callers wrap
 * them in a defaulted copy and must not mutate nested objects.
 *
 * @type {Map<string, { revision: number, row: Record<string, any> }>}
 */
const parsedRowCache = new Map();
const PARSE_CHUNK = 500;

/**
 * Whole-table list memo for `loadDelegationsSqliteCached`. Valid while neither
 * this module (`localWriteVersion`) nor another connection (`PRAGMA
 * data_version`) has written; callers receive a shallow copy of the array.
 *
 * @type {{ key: string, rows: Record<string, any>[] } | null}
 */
let listMemo = null;
// Only the latest large presence query. Small, unrelated lookups must not evict it.
let presenceMemo = null;
/** @type {{ version: string, rows: Map<string, Record<string, any>[]> }} */
let workspaceMemo = { version: '', rows: new Map() };
let localWriteVersion = 0;

function invalidateListMemo() {
  presenceMemo = null;
  workspaceMemo = { version: '', rows: new Map() };
  localWriteVersion += 1;
  listMemo = null;
}

/**
 * @param {Record<string, any>} [options]
 * @returns {string}
 */
export function getDelegationSqlitePath(options = {}) {
  const dir = String(options.dataDir || '').trim() || resolveDataPath();
  return path.join(dir, 'delegations.sqlite');
}

const PREFETCH_CHUNK_BYTES = 4 * 1024 * 1024;
/** @type {Map<string, Promise<{ bytes: number, ms: number }>>} */
const prefetchByPath = new Map();

/**
 * Warm the OS page cache with the delegation database before the first full load. That load reads every row
 * synchronously on the main thread, and SQLite reads 4 KiB pages scattered across overflow chains: from a cold
 * cache on a slow virtual disk (WSL vhdx: ~4 MB/s for 4 KiB reads, ~55 MB/s sequential) a store of a few hundred
 * MB blocked the event loop for ~40 s at boot. A sequential, asynchronous read of the same bytes takes seconds and
 * never blocks the loop. Best effort: a missing file or a read error resolves without throwing. One read per path
 * and process.
 *
 * @param {Record<string, any>} [options]
 * @returns {Promise<{ bytes: number, ms: number }>}
 */
export function prefetchDelegationSqliteFile(options = {}) {
  const dbPath = getDelegationSqlitePath(options);
  let pending = prefetchByPath.get(dbPath);
  if (!pending) {
    pending = (async () => {
      const started = Date.now();
      let bytes = 0;
      const buffer = Buffer.allocUnsafe(PREFETCH_CHUNK_BYTES);
      for (const file of [dbPath, `${dbPath}-wal`]) {
        /** @type {import('node:fs/promises').FileHandle | null} */
        let handle = null;
        try {
          handle = await fs.promises.open(file, 'r');
          for (;;) {
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
            if (!bytesRead) break;
            bytes += bytesRead;
          }
        } catch {
          // Missing WAL or unreadable file: nothing to warm.
        } finally {
          await handle?.close().catch(() => {});
        }
      }
      return { bytes, ms: Date.now() - started };
    })();
    prefetchByPath.set(dbPath, pending);
  }
  return pending;
}

/**
 * @param {string} filePath
 * @returns {DatabaseSync}
 */
function openSqliteDatabase(filePath) {
  const startedAt = Date.now();
  let lastError = null;
  while (Date.now() - startedAt < SQLITE_BUSY_TIMEOUT_MS) {
    try {
      return new DatabaseSync(filePath, { timeout: SQLITE_BUSY_TIMEOUT_MS });
    } catch (err) {
      lastError = err;
      const busy = err?.errcode === 5 || /database is locked/i.test(String(err?.message || ''));
      if (!busy) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  throw lastError || new Error('SQLite database is locked');
}

/**
 * @param {DatabaseSync} database
 * @returns {number}
 */
function readUserVersion(database) {
  try {
    const row = database.prepare('PRAGMA user_version').get();
    return Number(row?.user_version) || 0;
  } catch {
    return 0;
  }
}

/**
 * Read the schema version without creating tables or changing journal mode.
 *
 * @param {string} filePath
 * @returns {number}
 */
function probeSqliteSchemaVersion(filePath) {
  if (!fs.existsSync(filePath)) return 0;
  try {
    if (fs.statSync(filePath).size <= 0) return 0;
  } catch {
    return 0;
  }
  const probe = new DatabaseSync(filePath, {
    readOnly: true,
    timeout: SQLITE_BUSY_TIMEOUT_MS,
  });
  try {
    const userVersion = readUserVersion(probe);
    if (userVersion > 0) return userVersion;
    try {
      return readSqliteSchemaVersion(probe);
    } catch {
      return 0;
    }
  } finally {
    probe.close();
  }
}

/**
 * Schema version of the store file without opening it for writing (0 when
 * absent). Tools use it to avoid upgrading a file as a side effect.
 *
 * @param {Record<string, any>} [options]
 * @returns {number}
 */
export function probeDelegationSqliteSchemaVersion(options = {}) {
  return probeSqliteSchemaVersion(getDelegationSqlitePath(options));
}

/**
 * @param {DatabaseSync} database
 * @param {number} version
 */
function writeSqliteSchemaVersion(database, version) {
  const normalized = Math.floor(Number(version) || 0);
  database.prepare(`
    INSERT INTO meta(key, value) VALUES(?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value
  `).run('schemaVersion', String(normalized));
  database.exec(`PRAGMA user_version = ${normalized}`);
}

/**
 * @param {Record<string, any>} [options]
 * @returns {DatabaseSync}
 */
export function openDelegationSqlite(options = {}) {
  const filePath = getDelegationSqlitePath(options);
  if (db && dbPath === filePath) return db;
  closeDelegationSqlite();
  const existingVersion = probeSqliteSchemaVersion(filePath);
  if (existingVersion > 0) {
    assertSqliteSchemaVersion(existingVersion);
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  db = openSqliteDatabase(filePath);
  dbPath = filePath;
  db.exec(`PRAGMA journal_mode = WAL;`);
  db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};`);
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(DDL);
  const delegationColumns = db.prepare('PRAGMA table_info(delegations)').all();
  if (!delegationColumns.some((column) => column.name === 'controller_chat_id')) {
    db.exec("ALTER TABLE delegations ADD COLUMN controller_chat_id TEXT NOT NULL DEFAULT ''");
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_delegations_controller_status ON delegations(controller_chat_id, status)');
  ensureLookupColumns(db);
  const version = db.prepare('SELECT value FROM meta WHERE key = ?').get('schemaVersion');
  if (!version || Number(version.value) < DELEGATION_SQLITE_SCHEMA_VERSION) {
    writeSqliteSchemaVersion(db, DELEGATION_SQLITE_SCHEMA_VERSION);
  }
  return db;
}

const LOOKUP_COLUMNS = Object.freeze([
  ['root_chat_id', "TEXT NOT NULL DEFAULT ''"],
  ['root_delegation_id', "TEXT NOT NULL DEFAULT ''"],
  ['tick_relevant', 'INTEGER NOT NULL DEFAULT 0'],
  ['leaf_id', "TEXT NOT NULL DEFAULT ''"],
]);

/**
 * Adds the derived lookup columns and backfills them for rows written by an older
 * build, in one transaction. Columns only ever derive from the stored JSON,
 * so re-running the backfill is harmless.
 *
 * @param {DatabaseSync} database
 */
function ensureLookupColumns(database) {
  const present = new Set(database.prepare('PRAGMA table_info(delegations)').all().map((column) => column.name));
  const missing = LOOKUP_COLUMNS.filter(([name]) => !present.has(name));
  if (missing.length > 0) {
    withDelegationSqliteTransaction(database, () => {
      for (const [name, type] of missing) database.exec(`ALTER TABLE delegations ADD COLUMN ${name} ${type}`);
      const update = database.prepare(`
        UPDATE delegations SET controller_chat_id = ?, root_chat_id = ?, root_delegation_id = ?, tick_relevant = ?, leaf_id = ?
        WHERE id = ?
      `);
      for (const raw of database.prepare('SELECT id, json FROM delegations').all()) {
        const fields = computeDelegationIndexFields(JSON.parse(String(raw.json)));
        update.run(fields.controllerChatId, fields.rootChatId, fields.rootDelegationId, fields.tickRelevant ? 1 : 0, fields.leafId, raw.id);
      }
    });
  }
  database.exec(`
    CREATE INDEX IF NOT EXISTS idx_delegations_child ON delegations(child_chat_id);
    CREATE INDEX IF NOT EXISTS idx_delegations_root_chat ON delegations(root_chat_id);
    CREATE INDEX IF NOT EXISTS idx_delegations_root_delegation ON delegations(root_delegation_id);
    CREATE INDEX IF NOT EXISTS idx_delegations_workspace_folder ON delegations(workspace_folder);
    CREATE INDEX IF NOT EXISTS idx_delegations_leaf ON delegations(leaf_id);
    CREATE INDEX IF NOT EXISTS idx_delegations_tick ON delegations(tick_relevant) WHERE tick_relevant = 1;
  `);
}

export function closeDelegationSqlite() {
  parsedRowCache.clear();
  invalidateListMemo();
  if (!db) return;
  try {
    db.close();
  } catch {
    // Ignore double-close in tests.
  }
  db = null;
  dbPath = '';
}

/**
 * @param {DatabaseSync} database
 * @param {() => T} work
 * @returns {T}
 * @template T
 */
export function withDelegationSqliteTransaction(database, work) {
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    database.exec('COMMIT');
    invalidateListMemo();
    return result;
  } catch (err) {
    invalidateListMemo();
    try {
      database.exec('ROLLBACK');
    } catch {
      // Rollback may fail if the transaction never started.
    }
    throw err;
  }
}

/**
 * @param {Record<string, any>} row
 */
function nextAttemptAt(row) {
  const items = Array.isArray(row?.outbox) ? row.outbox : [];
  const pending = items
    .filter((item) => !String(item.deliveredAt || '').trim())
    .map((item) => String(item.nextAttemptAt || ''))
    .filter(Boolean)
    .sort();
  return pending[0] || '';
}

/**
 * @param {DatabaseSync} database
 * @param {Record<string, any>} row
 */
export function upsertDelegationSqlite(database, row) {
  if (!row?.id) return;
  parsedRowCache.delete(String(row.id));
  invalidateListMemo();
  const fields = computeDelegationIndexFields(row);
  database.prepare(`
    INSERT INTO delegations(id, revision, status, parent_chat_id, controller_chat_id, child_chat_id, workspace_folder, idempotency_key, created_at, archived_at,
      root_chat_id, root_delegation_id, tick_relevant, leaf_id, json)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      revision=excluded.revision,
      status=excluded.status,
      parent_chat_id=excluded.parent_chat_id,
      controller_chat_id=excluded.controller_chat_id,
      child_chat_id=excluded.child_chat_id,
      workspace_folder=excluded.workspace_folder,
      idempotency_key=excluded.idempotency_key,
      created_at=excluded.created_at,
      archived_at=excluded.archived_at,
      root_chat_id=excluded.root_chat_id,
      root_delegation_id=excluded.root_delegation_id,
      tick_relevant=excluded.tick_relevant,
      leaf_id=excluded.leaf_id,
      json=excluded.json
  `).run(
    row.id,
    Number(row.revision) || 1,
    String(row.status || ''),
    String(row.parentChatId || ''),
    fields.controllerChatId,
    String(row.childChatId || ''),
    String(row.workspaceFolder || ''),
    String(row.idempotencyKey || ''),
    String(row.createdAt || ''),
    String(row.archivedAt || ''),
    fields.rootChatId,
    fields.rootDelegationId,
    fields.tickRelevant ? 1 : 0,
    fields.leafId,
    JSON.stringify(row),
  );
  database.prepare('DELETE FROM attempts WHERE delegation_id = ?').run(row.id);
  database.prepare('DELETE FROM outbox WHERE delegation_id = ?').run(row.id);
  const attempts = Array.isArray(row.attempts) ? row.attempts : [];
  const insertAttempt = database.prepare('INSERT INTO attempts(id, delegation_id, created_at, json) VALUES(?, ?, ?, ?)');
  for (const attempt of attempts) {
    const id = String(attempt.attemptId || attempt.id || '').trim();
    if (!id) continue;
    insertAttempt.run(id, row.id, String(attempt.startedAt || attempt.createdAt || row.createdAt || ''), JSON.stringify(attempt));
  }
  const insertOutbox = database.prepare(
    'INSERT INTO outbox(id, delegation_id, delivered_at, next_attempt_at, json) VALUES(?, ?, ?, ?, ?)',
  );
  for (const item of Array.isArray(row.outbox) ? row.outbox : []) {
    const id = String(item.id || '').trim();
    if (!id) continue;
    insertOutbox.run(
      id,
      row.id,
      String(item.deliveredAt || ''),
      String(item.nextAttemptAt || nextAttemptAt({ outbox: [item] })),
      JSON.stringify(item),
    );
  }
  const tombstone = String(row.tombstoneUntil || '').trim();
  const key = String(row.idempotencyKey || '').trim();
  if (key && tombstone) {
    database.prepare(`
      INSERT INTO idempotency_tombstones(key, delegation_id, until_at) VALUES(?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET delegation_id=excluded.delegation_id, until_at=excluded.until_at
    `).run(key, row.id, tombstone);
  }
}

/**
 * @param {DatabaseSync} database
 * @param {Record<string, any>} row
 */
export function upsertMailboxSqlite(database, row) {
  if (!row?.id) return;
  database.prepare(`
    INSERT INTO mailbox(id, status, to_chat_id, from_chat_id, delegation_id, idempotency_key, created_at, json)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      status=excluded.status,
      to_chat_id=excluded.to_chat_id,
      from_chat_id=excluded.from_chat_id,
      delegation_id=excluded.delegation_id,
      idempotency_key=excluded.idempotency_key,
      created_at=excluded.created_at,
      json=excluded.json
  `).run(
    row.id,
    String(row.status || ''),
    String(row.toChatId || ''),
    String(row.fromChatId || ''),
    String(row.delegationId || ''),
    String(row.idempotencyKey || ''),
    String(row.createdAt || ''),
    JSON.stringify(row),
  );
}

/**
 * @param {DatabaseSync} database
 * @param {string} id
 * @returns {Record<string, any> | null}
 */
export function getDelegationSqliteById(database, id) {
  const normalized = String(id || '').trim();
  if (!normalized) return null;
  const row = database.prepare('SELECT json FROM delegations WHERE id = ?').get(normalized);
  return row ? JSON.parse(String(row.json)) : null;
}

/**
 * @param {DatabaseSync} database
 * @param {string} id
 * @returns {Record<string, any> | null}
 */
export function getMailboxSqliteById(database, id) {
  const normalized = String(id || '').trim();
  if (!normalized) return null;
  const row = database.prepare('SELECT json FROM mailbox WHERE id = ?').get(normalized);
  return row ? JSON.parse(String(row.json)) : null;
}

/**
 * @param {DatabaseSync} database
 * @returns {Record<string, any>[]}
 */
export function loadDelegationsSqlite(database) {
  return database.prepare('SELECT json FROM delegations ORDER BY created_at ASC, rowid ASC').all()
    .map((row) => JSON.parse(String(row.json)));
}

/**
 * Rows matching an indexed WHERE clause, in the same order as
 * `loadDelegationsSqlite`. `where` must only reference indexed columns and
 * bind parameters; it is never built from caller input.
 *
 * @param {DatabaseSync} database
 * @param {string} where
 * @param {unknown[]} params
 * @returns {Record<string, any>[]}
 */
export function queryDelegationsSqlite(database, where, params = []) {
  const keys = database.prepare(`SELECT id, revision FROM delegations WHERE ${where} ORDER BY created_at ASC, rowid ASC`).all(...params);
  return resolveCachedRows(database, keys);
}

/**
 * A sidebar refresh can pass tens of thousands of ids to all three indexes. Reuse the
 * exact match set only while neither this connection nor any external writer has changed it.
 * @param {DatabaseSync} database
 * @param {string[]} ids
 */
export function queryChatDelegationsSqlite(database, ids) {
  const json = JSON.stringify(ids);
  const reusable = database === db && ids.length >= 100 && json.length <= 2_000_000;
  const version = reusable ? database.prepare('PRAGMA data_version').get()?.data_version : null;
  if (reusable && presenceMemo?.version === version && presenceMemo.json === json) return presenceMemo.rows.slice();
  const idSet = 'SELECT value FROM json_each(?)';
  const rows = queryDelegationsSqlite(database,
    `controller_chat_id IN (${idSet}) OR parent_chat_id IN (${idSet}) OR child_chat_id IN (${idSet})`,
    [json, json, json]);
  if (reusable) presenceMemo = { json, version, rows: rows.slice() };
  return rows;
}

/**
 * Rows of the given stored workspace folders. Polls ask for the same folders again and
 * again, so the match set is kept until this connection or another writer changes the store.
 *
 * @param {DatabaseSync} database
 * @param {string[]} folders
 * @returns {Record<string, any>[]}
 */
export function queryWorkspaceDelegationsSqlite(database, folders) {
  const json = JSON.stringify(folders);
  const where = 'workspace_folder IN (SELECT value FROM json_each(?))';
  if (database !== db) return queryDelegationsSqlite(database, where, [json]);
  const version = `${localWriteVersion}:${database.prepare('PRAGMA data_version').get()?.data_version}`;
  if (workspaceMemo.version !== version) workspaceMemo = { version, rows: new Map() };
  let rows = workspaceMemo.rows.get(json);
  if (!rows) {
    rows = queryDelegationsSqlite(database, where, [json]);
    workspaceMemo.rows.set(json, rows);
  }
  return rows.slice();
}

/**
 * True for the module connection, the only one whose rows go through the parsed-row cache.
 *
 * @param {DatabaseSync} database
 * @returns {boolean}
 */
export function isModuleDelegationSqlite(database) {
  return Boolean(database) && database === db;
}

/**
 * Every row in store order through the parsed-row cache. Runtime readers use
 * it; migration and verification keep `loadDelegationsSqlite` (fresh parse).
 *
 * @param {DatabaseSync} database
 * @returns {Record<string, any>[]}
 */
export function loadDelegationsSqliteCached(database) {
  if (database !== db) {
    const keys = database.prepare('SELECT id, revision FROM delegations ORDER BY created_at ASC, rowid ASC').all();
    return resolveCachedRows(database, keys);
  }
  const dataVersion = database.prepare('PRAGMA data_version').get()?.data_version;
  const key = `${localWriteVersion}:${dataVersion}`;
  if (!listMemo || listMemo.key !== key) {
    const keys = /** @type {{ id: unknown, revision: unknown }[]} */ (/** @type {unknown} */ (
      database.prepare('SELECT id, revision FROM delegations ORDER BY created_at ASC, rowid ASC').all()));
    listMemo = { key, rows: resolveCachedRows(database, keys) };
  }
  return listMemo.rows.slice();
}

/**
 * Ids whose current revision is not in the parsed-row cache, newest first (boot readers ask for recent jobs).
 *
 * @param {DatabaseSync} database the module connection
 * @returns {string[]}
 */
export function listUncachedDelegationIds(database) {
  return database.prepare('SELECT id, revision FROM delegations ORDER BY created_at DESC, rowid DESC').all()
    .filter((key) => parsedRowCache.get(String(key.id))?.revision !== Number(key.revision))
    .map((key) => String(key.id));
}

/**
 * Put a few rows into the parsed-row cache and return them, so a warm-up can spread the first full load.
 *
 * @param {DatabaseSync} database the module connection
 * @param {string[]} ids
 * @returns {Record<string, any>[]}
 */
export function cacheDelegationRowsById(database, ids) {
  if (!ids.length) return [];
  return queryDelegationsSqlite(database, 'id IN (SELECT value FROM json_each(?))', [JSON.stringify(ids)]);
}

/**
 * Parses only rows missing from the cache or written since.
 *
 * @param {DatabaseSync} database
 * @param {Array<{ id: unknown, revision: unknown }>} keys
 * @returns {Record<string, any>[]}
 */
function resolveCachedRows(database, keys) {
  if (database !== db) {
    // A connection other than the module one (tests, tools) bypasses the cache.
    return keys.map((key) => getDelegationSqliteById(database, String(key.id))).filter(Boolean);
  }
  const misses = [];
  const rowsOut = [];
  for (const key of keys) {
    const id = String(key.id);
    const hit = parsedRowCache.get(id);
    if (hit && hit.revision === Number(key.revision)) rowsOut.push(hit.row);
    else {
      misses.push(id);
      rowsOut.push(null);
    }
  }
  if (!misses.length) return rowsOut;
  for (let i = 0; i < misses.length; i += PARSE_CHUNK) {
    const chunk = misses.slice(i, i + PARSE_CHUNK);
    const rows = database.prepare(`SELECT id, revision, json FROM delegations WHERE id IN (${chunk.map(() => '?').join(', ')})`).all(...chunk);
    for (const raw of rows) {
      parsedRowCache.set(String(raw.id), { revision: Number(raw.revision), row: compactJsonValue(JSON.parse(String(raw.json))) });
    }
  }
  return keys.map((key) => parsedRowCache.get(String(key.id))?.row).filter(Boolean);
}

/**
 * @param {DatabaseSync} database
 * @returns {Record<string, any>[]}
 */
export function loadMailboxSqlite(database) {
  return database.prepare('SELECT json FROM mailbox ORDER BY created_at ASC, rowid ASC').all()
    .map((row) => JSON.parse(String(row.json)));
}

/**
 * Mailbox rows matching an indexed WHERE clause, in `loadMailboxSqlite`
 * order. `where` is a fixed clause from this codebase, never caller input.
 *
 * @param {DatabaseSync} database
 * @param {string} where
 * @param {unknown[]} params
 * @returns {Record<string, any>[]}
 */
export function queryMailboxSqlite(database, where, params = []) {
  return database.prepare(`SELECT json FROM mailbox WHERE ${where} ORDER BY created_at ASC, rowid ASC`).all(...params)
    .map((row) => JSON.parse(String(row.json)));
}

/**
 * @param {DatabaseSync} database
 * @param {Record<string, any>[]} items
 */
export function replaceDelegationsSqlite(database, items) {
  parsedRowCache.clear();
  withDelegationSqliteTransaction(database, () => {
    database.exec('DELETE FROM outbox');
    database.exec('DELETE FROM attempts');
    database.exec('DELETE FROM delegations');
    for (const row of items) upsertDelegationSqlite(database, row);
  });
}

/**
 * @param {DatabaseSync} database
 * @param {Record<string, any>[]} items
 */
export function replaceMailboxSqlite(database, items) {
  withDelegationSqliteTransaction(database, () => {
    database.exec('DELETE FROM mailbox');
    for (const row of items) upsertMailboxSqlite(database, row);
  });
}

/**
 * Upsert without deleting existing rows. Used to resume a migration.
 *
 * @param {DatabaseSync} database
 * @param {Record<string, any>[]} items
 */
export function importDelegationsSqlite(database, items) {
  withDelegationSqliteTransaction(database, () => {
    for (const row of items) upsertDelegationSqlite(database, row);
  });
}

/**
 * @param {DatabaseSync} database
 * @param {Record<string, any>[]} items
 */
export function importMailboxSqlite(database, items) {
  withDelegationSqliteTransaction(database, () => {
    for (const row of items) upsertMailboxSqlite(database, row);
  });
}

/**
 * @param {DatabaseSync} database
 * @returns {number}
 */
export function readSqliteSchemaVersion(database) {
  const row = database.prepare('SELECT value FROM meta WHERE key = ?').get('schemaVersion');
  return Number(row?.value) || 0;
}

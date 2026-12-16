/**
 * Schema and migrations of the derived chat search index `data/storage/chat-search.sqlite`.
 *
 *  - `chat_doc`  canonical documents (one row per chat, seq, role); the only source the FTS projections are built from.
 *  - `chat_fts`  contentless FTS5 (unicode61) over the five role columns; rowid = chat_doc.rowid.
 *  - `chat_tri`  contentless FTS5 (trigram) for substring search over title/user/assistant; rowid = chat_doc.rowid.
 *  - `chat_meta` per-chat filters and the source state token (generation, epoch, revision, next seq, trimmed-through).
 *  - `index_meta` singleton: dataset/control generation, schema version, backfill and sweep state.
 *
 * Both FTS tables use `contentless_delete=1`, so a row can be deleted by rowid without re-supplying its text.
 * Migrations are tracked by `PRAGMA user_version`; a database newer than this code is refused, never downgraded.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const CHAT_SEARCH_SCHEMA_VERSION = 3;
export const CHAT_SEARCH_STORE_RELATIVE = path.join('storage', 'chat-search.sqlite');

/** Ordered migrations; index i migrates user_version i -> i + 1. Each runs inside one IMMEDIATE transaction. */
export const CHAT_SEARCH_MIGRATIONS = Object.freeze([
  `
CREATE TABLE chat_doc (
  rowid INTEGER PRIMARY KEY,
  chat_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq >= 0),
  generation TEXT NOT NULL DEFAULT '',
  epoch TEXT NOT NULL DEFAULT '',
  src_revision INTEGER NOT NULL DEFAULT 0,
  role TEXT NOT NULL CHECK (role IN ('title','user','assistant','thinking','tool')),
  created_at TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 8192),
  archived_tier INTEGER NOT NULL DEFAULT 0 CHECK (archived_tier IN (0,1)),
  UNIQUE (chat_id, seq, role)
);
CREATE INDEX chat_doc_by_chat ON chat_doc(chat_id, seq);
CREATE VIRTUAL TABLE chat_fts USING fts5(title, user, assistant, thinking, tool, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 2');
CREATE VIRTUAL TABLE chat_tri USING fts5(text, content='', contentless_delete=1, tokenize='trigram');
CREATE TABLE chat_meta (
  chat_id TEXT PRIMARY KEY,
  workspace_key TEXT NOT NULL DEFAULT '',
  archived INTEGER NOT NULL DEFAULT 0,
  harness TEXT NOT NULL DEFAULT '',
  parent_id TEXT NOT NULL DEFAULT '',
  root_id TEXT NOT NULL DEFAULT '',
  todo_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  last_activity_at TEXT NOT NULL DEFAULT '',
  src_generation TEXT NOT NULL DEFAULT '',
  src_epoch TEXT NOT NULL DEFAULT '',
  src_revision INTEGER NOT NULL DEFAULT 0,
  src_next_seq INTEGER NOT NULL DEFAULT 1,
  src_trimmed_through INTEGER NOT NULL DEFAULT 0,
  live_doc_count INTEGER NOT NULL DEFAULT 0,
  dirty INTEGER NOT NULL DEFAULT 0
) STRICT, WITHOUT ROWID;
CREATE TABLE index_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  dataset_generation TEXT NOT NULL DEFAULT '',
  control_generation TEXT NOT NULL DEFAULT '',
  schema_version INTEGER NOT NULL DEFAULT 1,
  backfill_cursor TEXT NOT NULL DEFAULT '',
  backfill_state TEXT NOT NULL DEFAULT 'idle',
  last_sweep_at TEXT NOT NULL DEFAULT '',
  legacy_import_state TEXT NOT NULL DEFAULT ''
) STRICT;
INSERT INTO index_meta(id) VALUES (1);
`,
  // v2 (leaf 2): cheap archive-size metric and dirty-chat scans for the sweep after a restore.
  `
CREATE INDEX chat_doc_archived ON chat_doc(chat_id) WHERE archived_tier = 1;
CREATE INDEX chat_meta_dirty ON chat_meta(chat_id) WHERE dirty = 1;
`,
  // v3 (leaf 3): the query engine walks families (excludeChatId descendants) through parent_id / root_id.
  `
CREATE INDEX chat_meta_parent ON chat_meta(parent_id);
CREATE INDEX chat_meta_root ON chat_meta(root_id);
`,
]);

/** @param {string} dataDir */
export function resolveChatSearchPath(dataDir) {
  return path.join(dataDir, CHAT_SEARCH_STORE_RELATIVE);
}

/** @param {string} code @param {string} message @param {Record<string, unknown>} [details] */
function chatSearchError(code, message, details = {}) {
  return Object.assign(new Error(message), { code, details });
}

/**
 * Apply pending migrations. Refuses a database whose schema is newer than this code.
 *
 * @param {DatabaseSync} db
 */
export function migrateChatSearchDatabase(db) {
  const current = Number(/** @type {any} */ (db.prepare('PRAGMA user_version').get()).user_version) || 0;
  if (current > CHAT_SEARCH_MIGRATIONS.length) {
    throw chatSearchError('CHAT_SEARCH_SCHEMA_TOO_NEW', `chat search schema ${current} is newer than supported ${CHAT_SEARCH_MIGRATIONS.length}`, { current });
  }
  for (let version = current; version < CHAT_SEARCH_MIGRATIONS.length; version += 1) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(CHAT_SEARCH_MIGRATIONS[version]);
      db.prepare('UPDATE index_meta SET schema_version = ? WHERE id = 1').run(version + 1);
      db.exec(`PRAGMA user_version = ${version + 1}`);
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }
}

/**
 * Open (and migrate) the index. `create: false` refuses a missing file instead of silently creating an empty one;
 * `datasetGeneration` binds a fresh database and verifies an existing one.
 *
 * @param {string} filePath
 * @param {{ create?: boolean, datasetGeneration?: string, controlGeneration?: string | null }} [options]
 * @returns {DatabaseSync}
 */
export function openChatSearchDatabase(filePath, options = {}) {
  const { create = false, datasetGeneration, controlGeneration = null } = options;
  if (!create && !fs.existsSync(filePath)) {
    throw chatSearchError('CHAT_SEARCH_STORE_MISSING', 'chat search database is missing', { file: filePath });
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(filePath);
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;');
    migrateChatSearchDatabase(db);
    if (datasetGeneration) {
      const meta = /** @type {any} */ (db.prepare('SELECT dataset_generation FROM index_meta WHERE id = 1').get());
      if (!meta.dataset_generation && create) {
        db.prepare('UPDATE index_meta SET dataset_generation = ?, control_generation = ? WHERE id = 1').run(datasetGeneration, controlGeneration ?? '');
      } else if (meta.dataset_generation !== datasetGeneration) {
        throw chatSearchError('CHAT_SEARCH_DATASET_MISMATCH', `chat search dataset is ${meta.dataset_generation || '(unbound)'}, expected ${datasetGeneration}`);
      }
    }
    try { fs.chmodSync(filePath, 0o600); } catch { /* Permissions may be managed by the host filesystem. */ }
    return db;
  } catch (error) {
    try { db.close(); } catch { /* Already closed. */ }
    throw error;
  }
}

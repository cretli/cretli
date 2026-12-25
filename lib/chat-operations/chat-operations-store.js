/**
 * Durable registry of client chat operations (`data/chat-operations.sqlite`).
 *
 * One row per `(principal, operation_id)`. The primary key is the deduplication
 * guarantee; `synchronous=FULL` makes every committed state survive a crash, so
 * an HTTP acknowledgement is never backed by process memory alone. No message
 * text is stored, only a digest of the request.
 */

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { resolveDataPath } from '../runtime-paths.js';

export const CHAT_OPERATIONS_DB_FILENAME = 'chat-operations.sqlite';

/** @type {Map<string, DatabaseSync>} */
const databases = new Map();

const COLUMNS = {
  principal: 'principal',
  operationId: 'operation_id',
  kind: 'kind',
  digest: 'digest',
  state: 'state',
  chatId: 'chat_id',
  runId: 'run_id',
  errorCode: 'error_code',
  hasMessage: 'has_message',
  reused: 'reused',
  createdAt: 'created_at',
  updatedAt: 'updated_at',
};

const PATCHABLE = ['state', 'chatId', 'runId', 'errorCode', 'reused'];

function openDatabase() {
  const file = path.resolve(resolveDataPath(CHAT_OPERATIONS_DB_FILENAME));
  const cached = databases.get(file);
  if (cached && fs.existsSync(file)) return cached;
  if (cached) {
    try { cached.close(); } catch { /* the file is gone (restore or test reset) */ }
    databases.delete(file);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file, { timeout: 5000 });
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = FULL');
  db.exec(`CREATE TABLE IF NOT EXISTS chat_operations (
    principal TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    digest TEXT NOT NULL,
    state TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    run_id TEXT NOT NULL DEFAULT '',
    error_code TEXT NOT NULL DEFAULT '',
    reused INTEGER NOT NULL DEFAULT 0,
    has_message INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (principal, operation_id)
  )`);
  db.exec('CREATE TABLE IF NOT EXISTS chat_operations_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  databases.set(file, db);
  return db;
}

/**
 * Random identifier of this data directory. It survives restarts, so the scope
 * derived from it stays valid for retries after a server restart.
 */
export function readInstallationId() {
  const db = openDatabase();
  db.prepare("INSERT INTO chat_operations_meta (key, value) VALUES ('installation_id', ?) ON CONFLICT (key) DO NOTHING")
    .run(randomBytes(16).toString('hex'));
  return String(db.prepare("SELECT value FROM chat_operations_meta WHERE key = 'installation_id'").get().value);
}

/**
 * Finalizes unfinished operations of a chat that is being removed, so a retry
 * cannot create it again after a crash left the record behind the chat write.
 *
 * @param {string} chatId
 */
export function rejectOperationsForRemovedChat(chatId) {
  if (!fs.existsSync(resolveDataPath(CHAT_OPERATIONS_DB_FILENAME))) return;
  openDatabase()
    .prepare(`UPDATE chat_operations SET state = 'rejected', error_code = 'chat_not_found', updated_at = ?
      WHERE chat_id = ? AND state IN ('pending', 'chat_created')`)
    .run(Date.now(), chatId);
}

/** @param {Record<string, any> | undefined} row */
function fromRow(row) {
  if (!row) return null;
  /** @type {Record<string, any>} */
  const out = {};
  for (const [key, column] of Object.entries(COLUMNS)) out[key] = row[column];
  out.reused = out.reused === 1;
  out.hasMessage = out.hasMessage === 1;
  return out;
}

/**
 * @param {string} principal
 * @param {string} operationId
 */
export function readChatOperation(principal, operationId) {
  const row = openDatabase()
    .prepare('SELECT * FROM chat_operations WHERE principal = ? AND operation_id = ?')
    .get(principal, operationId);
  return fromRow(row);
}

/**
 * Inserts the operation unless its key exists. Returns the stored row either way.
 *
 * @param {{ principal: string, operationId: string, kind: string, digest: string, state: string, chatId: string, hasMessage: boolean, now: number }} input
 */
export function reserveChatOperation(input) {
  openDatabase()
    .prepare(`INSERT INTO chat_operations
      (principal, operation_id, kind, digest, state, chat_id, has_message, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (principal, operation_id) DO NOTHING`)
    .run(input.principal, input.operationId, input.kind, input.digest, input.state, input.chatId, Number(input.hasMessage), input.now, input.now);
  return /** @type {Record<string, any>} */ (readChatOperation(input.principal, input.operationId));
}

/**
 * @param {string} principal
 * @param {string} operationId
 * @param {{ state?: string, chatId?: string, runId?: string, errorCode?: string, reused?: boolean }} patch
 */
export function updateChatOperation(principal, operationId, patch) {
  const keys = PATCHABLE.filter((key) => patch[key] !== undefined);
  const assignments = [...keys.map((key) => `${COLUMNS[key]} = ?`), 'updated_at = ?'].join(', ');
  const values = keys.map((key) => (key === 'reused' ? Number(patch.reused === true) : String(patch[key])));
  openDatabase()
    .prepare(`UPDATE chat_operations SET ${assignments} WHERE principal = ? AND operation_id = ?`)
    .run(...values, Date.now(), principal, operationId);
  return /** @type {Record<string, any>} */ (readChatOperation(principal, operationId));
}

/**
 * @param {number} cutoffMs rows created before this instant are removed
 */
export function pruneChatOperations(cutoffMs) {
  return Number(openDatabase().prepare('DELETE FROM chat_operations WHERE created_at < ?').run(cutoffMs).changes);
}

/** Closes cached handles (tests simulate a process restart with this). */
export function closeChatOperationStores() {
  for (const db of databases.values()) {
    try { db.close(); } catch { /* already closed */ }
  }
  databases.clear();
}

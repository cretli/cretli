/**
 * Synchronous data access for the chat search index. Runs only inside the owning worker thread
 * (lib/chat-search/sqlite-worker.js); the main thread reaches it through lib/persist/chat-search-runtime.js,
 * which enforces the write gate before dispatch.
 *
 * Every mutation is one IMMEDIATE transaction that changes `chat_doc` and both contentless FTS projections
 * together, so the projections can never drift from the canonical rows inside a committed state.
 */
import { CHAT_SEARCH_ROLES } from './extract.js';

/** Roles mirrored into the trigram table (substring search). Thinking and tool text stay word-indexed only. */
const TRIGRAM_ROLES = new Set(['title', 'user', 'assistant']);

const META_KEYS = Object.freeze([
  'chat_id', 'workspace_key', 'archived', 'harness', 'parent_id', 'root_id', 'todo_id', 'title', 'last_activity_at',
  'src_generation', 'src_epoch', 'src_revision', 'src_next_seq', 'src_trimmed_through', 'live_doc_count', 'dirty',
]);
const META_INT_KEYS = new Set(['archived', 'src_revision', 'src_next_seq', 'src_trimmed_through', 'live_doc_count', 'dirty']);
const META_DEFAULTS = Object.freeze({ src_next_seq: 1 });
const INDEX_META_KEYS = Object.freeze(['control_generation', 'backfill_cursor', 'backfill_state', 'last_sweep_at', 'legacy_import_state']);

/** @param {string} message @returns {Error} */
const invalid = (message) => Object.assign(new Error(message), { code: 'CHAT_SEARCH_INVALID' });

/** @param {any} doc */
function normalizeDoc(doc) {
  const chatId = typeof doc?.chatId === 'string' ? doc.chatId : '';
  if (!chatId) throw invalid('chat search document needs a chatId');
  const seq = Number(doc.seq);
  if (!Number.isSafeInteger(seq) || seq < 0) throw invalid('chat search document needs a non-negative integer seq');
  if (!CHAT_SEARCH_ROLES.includes(doc.role)) throw invalid(`unknown chat search role ${String(doc.role)}`);
  if (typeof doc.text !== 'string' || !doc.text) throw invalid('chat search document needs text');
  return {
    chatId, seq, role: doc.role, text: doc.text,
    generation: String(doc.generation ?? ''), epoch: String(doc.epoch ?? ''), srcRevision: Number(doc.srcRevision) || 0,
    createdAt: String(doc.createdAt ?? ''),
  };
}

/** @param {import('node:sqlite').DatabaseSync} db */
export function createChatSearchIndexStore(db) {
  const selectDoc = db.prepare('SELECT rowid FROM chat_doc WHERE chat_id = ? AND seq = ? AND role = ?');
  const insertDoc = db.prepare(`INSERT INTO chat_doc(chat_id, seq, generation, epoch, src_revision, role, created_at, text, archived_tier)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING rowid`);
  const deleteDoc = db.prepare('DELETE FROM chat_doc WHERE rowid = ?');
  const insertFts = db.prepare('INSERT INTO chat_fts(rowid, title, user, assistant, thinking, tool) VALUES (?, ?, ?, ?, ?, ?)');
  const insertTri = db.prepare('INSERT INTO chat_tri(rowid, text) VALUES (?, ?)');
  const deleteFts = db.prepare('DELETE FROM chat_fts WHERE rowid = ?');
  const deleteTri = db.prepare('DELETE FROM chat_tri WHERE rowid = ?');
  const selectChatRows = db.prepare('SELECT rowid, seq FROM chat_doc WHERE chat_id = ?');
  const deleteMeta = db.prepare('DELETE FROM chat_meta WHERE chat_id = ?');
  const upsertMeta = db.prepare(`INSERT INTO chat_meta(${META_KEYS.join(', ')}) VALUES (${META_KEYS.map(() => '?').join(', ')})
    ON CONFLICT(chat_id) DO UPDATE SET ${META_KEYS.slice(1).map((k) => `${k} = excluded.${k}`).join(', ')}`);

  /** @template T @param {() => T} fn @returns {T} */
  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }

  /** @param {number | bigint} rowid @param {string} role @param {string} text */
  function project(rowid, role, text) {
    insertFts.run(rowid, ...CHAT_SEARCH_ROLES.map((r) => (r === role ? text : null)));
    if (TRIGRAM_ROLES.has(role)) insertTri.run(rowid, text);
  }

  /** @param {number | bigint} rowid */
  function removeRow(rowid) {
    deleteFts.run(rowid);
    deleteTri.run(rowid);
    deleteDoc.run(rowid);
  }

  /**
   * Building blocks for callers that compose several steps into their own transaction (lib/chat-search/reconcile.js).
   * Not dispatchable through the worker: only the names in CHAT_SEARCH_MUTATIONS / CHAT_SEARCH_QUERIES are.
   */
  const primitives = Object.freeze({
    tx,
    removeRow,
    /** Insert one already-validated document without a transaction of its own. @param {any} doc @param {0 | 1} tier */
    insert(doc, tier) {
      const d = normalizeDoc(doc);
      const prior = /** @type {any} */ (selectDoc.get(d.chatId, d.seq, d.role));
      if (prior) removeRow(prior.rowid);
      const { rowid } = /** @type {any} */ (insertDoc.get(d.chatId, d.seq, d.generation, d.epoch, d.srcRevision, d.role, d.createdAt, d.text, tier));
      project(rowid, d.role, d.text);
    },
  });

  return {
    primitives,
    /**
     * Insert or replace documents keyed by (chatId, seq, role). A replaced row gets a new rowid so the
     * contentless projections never carry the old tokens.
     * @param {any[]} docs @param {{ archivedTier?: 0 | 1 }} [options]
     */
    upsertDocs(docs, options = {}) {
      if (!Array.isArray(docs)) throw invalid('upsertDocs expects an array');
      const rows = docs.map(normalizeDoc);
      const tier = options.archivedTier === 1 ? 1 : 0;
      return tx(() => {
        for (const d of rows) {
          const prior = /** @type {any} */ (selectDoc.get(d.chatId, d.seq, d.role));
          if (prior) removeRow(prior.rowid);
          const { rowid } = /** @type {any} */ (insertDoc.get(d.chatId, d.seq, d.generation, d.epoch, d.srcRevision, d.role, d.createdAt, d.text, tier));
          project(rowid, d.role, d.text);
        }
        return rows.length;
      });
    },

    /**
     * Delete documents of one chat. Without a range every document goes; `fromSeq` / `throughSeq` bound the
     * deleted seq range (inclusive) for tail rewrites and head trims. Plain data only: it crosses the worker boundary.
     * @param {string} chatId @param {{ fromSeq?: number, throughSeq?: number }} [range]
     */
    deleteDocs(chatId, range = {}) {
      const from = Number.isSafeInteger(range.fromSeq) ? range.fromSeq : -Infinity;
      const through = Number.isSafeInteger(range.throughSeq) ? range.throughSeq : Infinity;
      return tx(() => {
        const rows = /** @type {any[]} */ (selectChatRows.all(String(chatId))).filter((r) => r.seq >= from && r.seq <= through);
        for (const r of rows) removeRow(r.rowid);
        return rows.length;
      });
    },

    /** Remove a chat entirely: documents, projections and its meta row. @param {string} chatId */
    deleteChat(chatId) {
      return tx(() => {
        const rows = /** @type {any[]} */ (selectChatRows.all(String(chatId)));
        for (const r of rows) removeRow(r.rowid);
        deleteMeta.run(String(chatId));
        return rows.length;
      });
    },

    /** Rebuild both projections from `chat_doc` in one transaction. */
    rebuild() {
      return tx(() => {
        db.exec("INSERT INTO chat_fts(chat_fts) VALUES ('delete-all'); INSERT INTO chat_tri(chat_tri) VALUES ('delete-all');");
        let count = 0;
        for (const row of /** @type {any[]} */ (db.prepare('SELECT rowid, role, text FROM chat_doc').all())) {
          project(row.rowid, row.role, row.text);
          count += 1;
        }
        return count;
      });
    },

    /** @param {string} chatId */
    getMeta(chatId) {
      return db.prepare('SELECT * FROM chat_meta WHERE chat_id = ?').get(String(chatId)) ?? null;
    },

    /** @param {Record<string, unknown>} meta */
    setMeta(meta) {
      if (typeof meta?.chat_id !== 'string' || !meta.chat_id) throw invalid('setMeta needs chat_id');
      const values = META_KEYS.map((k) => {
        const v = meta[k] ?? META_DEFAULTS[k];
        if (META_INT_KEYS.has(k)) return Number.isSafeInteger(Number(v)) ? Number(v) : 0;
        return v == null ? '' : String(v);
      });
      return tx(() => { upsertMeta.run(...values); return true; });
    },

    getIndexMeta() {
      return db.prepare('SELECT * FROM index_meta WHERE id = 1').get();
    },

    /** @param {Record<string, unknown>} patch */
    setIndexMeta(patch) {
      const fields = Object.keys(patch || {}).filter((k) => INDEX_META_KEYS.includes(k));
      if (!fields.length) return false;
      return tx(() => {
        db.prepare(`UPDATE index_meta SET ${fields.map((k) => `${k} = ?`).join(', ')} WHERE id = 1`).run(...fields.map((k) => String(patch[k] ?? '')));
        return true;
      });
    },

    /** Word query against the unicode61 projection; returns matching documents. Read-only. @param {string} match @param {number} [limit] */
    searchWords(match, limit = 50) {
      return db.prepare(`SELECT d.chat_id, d.seq, d.role, d.text FROM chat_fts f JOIN chat_doc d ON d.rowid = f.rowid
        WHERE chat_fts MATCH ? ORDER BY rank LIMIT ?`).all(String(match), Math.min(Math.max(1, Number(limit) || 50), 500));
    },

    /** Substring query against the trigram projection. Read-only. @param {string} match @param {number} [limit] */
    searchSubstring(match, limit = 50) {
      return db.prepare(`SELECT d.chat_id, d.seq, d.role, d.text FROM chat_tri t JOIN chat_doc d ON d.rowid = t.rowid
        WHERE chat_tri MATCH ? ORDER BY rank LIMIT ?`).all(String(match), Math.min(Math.max(1, Number(limit) || 50), 500));
    },
  };
}

/**
 * Method names that change the database; the runtime gates exactly these. The second group is implemented by the
 * reconciler (lib/chat-search/reconcile.js), which the worker merges into the same dispatch table.
 */
export const CHAT_SEARCH_MUTATIONS = Object.freeze([
  'upsertDocs', 'deleteDocs', 'deleteChat', 'rebuild', 'setMeta', 'setIndexMeta',
  'reconcileChat', 'syncChatMetaBatch', 'importLegacyChat', 'syncControlGeneration', 'markRebuild', 'wipeIndex',
]);
/** Read-only method names (the second group is the reconciler's, `search` is the query engine's: lib/chat-search/query.js). */
export const CHAT_SEARCH_QUERIES = Object.freeze([
  'getMeta', 'getIndexMeta', 'searchWords', 'searchSubstring',
  'sweepPage', 'indexStats',
  'search',
]);

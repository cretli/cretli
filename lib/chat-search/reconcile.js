/**
 * Chat search reconciliation: the ONLY write path from chat history into the index (hook, sweep and backfill all
 * call `reconcileChat`). Runs synchronously inside the index worker thread (lib/chat-search/sqlite-worker.js), with
 * the index connection and a lazily opened READ-ONLY connection to the history store (`cretli-store.sqlite`).
 *
 * Source token of a chat: `chat_history_state(dataset_generation, chat_epoch, revision, next_seq,
 * trimmed_through_seq)` plus the tombstone `chat_history_meta.deleted_at`. `chat_meta` keeps the token the index
 * reflects (`src_*`) and a `dirty` flag set after a control-generation change (restore).
 *
 * Per-chat algorithm (docs/chat-search.md, "Identity and lifecycle"):
 *  1. no source state or a tombstone -> every history document of the chat goes (archive included); a tombstone also
 *     drops the title document and the meta row;
 *  2. other `chat_epoch` / `dataset_generation` (reset, delete + revive, copy over an existing target) -> every
 *     document goes (archive included) and the live part is indexed from zero;
 *  3. same epoch, token moved BACKWARDS (`revision`, `next_seq` or `trimmed_through_seq` lower) or the chat is
 *     `dirty` after a restore -> live documents (tier 0) and archive documents above the source `trimmed_through_seq`
 *     go, the live part is indexed from zero; the archive at or below `trimmed_through_seq` stays. A dirty chat
 *     ALWAYS takes this path, whatever the token comparison says (writes after the restore may already have moved
 *     the revision past the stored token);
 *  4. same epoch, token forward -> documents at or below the source `trimmed_through_seq` become archive (tier 1),
 *     source rows with `revision > src_revision` are upserted (covers new rows and merged stream deltas);
 *  5. live seq set: tier-0 documents above `trimmed_through_seq` whose seq no longer exists in the source go. The set
 *     and a fresh state are read in one snapshot and only seqs above the newer trim boundary are compared, so a trim
 *     racing the pass never drops documents that should become archive;
 *  6. the source token read at the start is stored (a write racing the pass moves the source past it, so the next
 *     pass picks it up; every step is idempotent).
 *
 * Transactions: source reads are single statements or a short read transaction per page of at most
 * SOURCE_PAGE_EVENTS rows; every index write is one short IMMEDIATE transaction per page. Nothing here holds a
 * transaction across pages, so neither the history WAL checkpoint nor other index requests wait long.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CHAT_SEARCH_TITLE_SEQ, extractChatSearchDocuments, extractChatTitleDocuments } from './extract.js';
import { LEGACY_CHAT_ID_PATTERN, readLegacyHistoryFile } from '../storage/history-legacy-format.js';

/** Source rows handled per page (one read statement + one index transaction). */
export const SOURCE_PAGE_EVENTS = 500;
/** Default number of source chats compared per sweep page. */
export const SWEEP_PAGE_CHATS = 500;

/** @param {string} code @param {string} message */
const sourceError = (code, message) => Object.assign(new Error(message), { code });

/**
 * Lazily opened read-only view of the history store. Reopened when the file identity changes (restore replaced it)
 * or after `reset()`.
 * @param {string | null | undefined} sourceFile
 */
export function createHistorySourceReader(sourceFile) {
  /** @type {DatabaseSync | null} */
  let db = null;
  /** @type {string} */
  let identity = '';
  /** @type {Record<string, any>} */
  let stmts = {};
  let hasLegacySidecar = false;

  function fileIdentity() {
    const st = fs.statSync(/** @type {string} */ (sourceFile));
    return `${st.dev}:${st.ino}`;
  }

  function close() {
    try { db?.close(); } catch { /* Already closed. */ }
    db = null;
    stmts = {};
    identity = '';
  }

  function open() {
    if (!sourceFile) throw sourceError('CHAT_SEARCH_SOURCE_UNAVAILABLE', 'no history store is configured for the chat search index');
    let current;
    try { current = fileIdentity(); } catch {
      close();
      throw sourceError('CHAT_SEARCH_SOURCE_UNAVAILABLE', 'the history store file is missing');
    }
    if (db && current === identity) return;
    close();
    db = new DatabaseSync(sourceFile, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 5000;');
    identity = current;
    const has = (name) => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name));
    if (!has('chat_history_state') || !has('chat_history_meta')) {
      close();
      throw sourceError('CHAT_SEARCH_SOURCE_UNAVAILABLE', 'the history store has no chat history schema');
    }
    hasLegacySidecar = has('legacy_import_chat') && has('legacy_import_meta');
    stmts = {
      state: db.prepare(`SELECT s.chat_id, s.dataset_generation, s.chat_epoch, s.revision, s.next_seq, s.trimmed_through_seq,
        m.deleted_at FROM chat_history_state s LEFT JOIN chat_history_meta m ON m.chat_id = s.chat_id WHERE s.chat_id = ?`),
      page: db.prepare(`SELECT seq, payload_json, revision, created_at FROM chat_history_events
        WHERE dataset_generation = ? AND chat_id = ? AND seq > ? AND revision > ? ORDER BY seq LIMIT ?`),
      liveSeqs: db.prepare('SELECT seq FROM chat_history_events WHERE dataset_generation = ? AND chat_id = ? AND seq > ? ORDER BY seq'),
      statePage: db.prepare(`SELECT s.chat_id, s.dataset_generation, s.chat_epoch, s.revision, s.next_seq, s.trimmed_through_seq,
        m.deleted_at FROM chat_history_state s LEFT JOIN chat_history_meta m ON m.chat_id = s.chat_id
        WHERE s.chat_id > ? ORDER BY s.chat_id LIMIT ?`),
      total: db.prepare('SELECT count(*) AS n FROM chat_history_state'),
      ...(hasLegacySidecar ? {
        legacyChat: db.prepare(`SELECT source_sha256, import_dataset_generation, import_chat_epoch FROM legacy_import_chat WHERE chat_id = ?`),
        legacyMeta: db.prepare('SELECT chat_epoch, dataset_generation FROM legacy_import_meta WHERE id = 1'),
      } : {}),
    };
  }

  /** @template T @param {() => T} fn @returns {T} */
  function read(fn) {
    open();
    try {
      return fn();
    } catch (error) {
      // A replaced or broken file: drop the connection so the next call reopens it.
      if (!/** @type {any} */ (error)?.code?.startsWith?.('CHAT_SEARCH_')) close();
      throw error;
    }
  }

  /** @template T @param {() => T} fn @returns {T} one consistent snapshot for several statements */
  function snapshot(fn) {
    return read(() => {
      /** @type {DatabaseSync} */ (db).exec('BEGIN');
      try { return fn(); } finally { if (db?.isTransaction) db.exec('COMMIT'); }
    });
  }

  return {
    close,
    reset: close,
    snapshot,
    /** @param {string} chatId */
    state: (chatId) => read(() => stmts.state.get(chatId) ?? null),
    /** @param {any} st @param {number} afterSeq @param {number} minRevision @param {number} limit */
    page: (st, afterSeq, minRevision, limit) => read(() => stmts.page.all(st.dataset_generation, st.chat_id, afterSeq, minRevision, limit)),
    /** @param {any} st */
    liveSeqs: (st) => read(() => stmts.liveSeqs.all(st.dataset_generation, st.chat_id, st.trimmed_through_seq).map((r) => Number(r.seq))),
    /** @param {string} afterChatId @param {number} limit */
    statePage: (afterChatId, limit) => read(() => stmts.statePage.all(afterChatId, limit)),
    total: () => read(() => Number(stmts.total.get().n)),
    /** @param {string} chatId */
    legacy: (chatId) => read(() => (hasLegacySidecar
      ? { chat: stmts.legacyChat.get(chatId) ?? null, meta: stmts.legacyMeta.get() ?? null }
      : { chat: null, meta: null })),
  };
}

/** @param {any} row */
function parsePayload(row) {
  try { return JSON.parse(row.payload_json); } catch { return null; }
}

/** @param {any} st @param {any} meta */
function sameToken(st, meta) {
  return meta && meta.src_generation === st.dataset_generation && meta.src_epoch === st.chat_epoch
    && Number(meta.src_revision) === Number(st.revision) && Number(meta.src_next_seq) === Number(st.next_seq)
    && Number(meta.src_trimmed_through) === Number(st.trimmed_through_seq);
}

/**
 * Classify what a chat needs, without touching anything.
 * @param {any} st source state (or null) @param {any} meta index meta row (or null)
 * @returns {'tombstone' | 'missing' | 'fresh' | 'epoch' | 'rewind' | 'forward' | 'noop'}
 */
export function classifyChat(st, meta) {
  if (st && st.deleted_at != null) return 'tombstone';
  if (!st) return 'missing';
  if (!meta || !meta.src_epoch) return 'fresh';
  if (meta.src_generation !== st.dataset_generation || meta.src_epoch !== st.chat_epoch) return 'epoch';
  if (Number(meta.dirty) === 1) return 'rewind';
  if (Number(st.revision) < Number(meta.src_revision) || Number(st.next_seq) < Number(meta.src_next_seq)
    || Number(st.trimmed_through_seq) < Number(meta.src_trimmed_through)) return 'rewind';
  if (sameToken(st, meta)) return 'noop';
  return 'forward';
}

/** Descriptive meta fields derived from a chat row (chats list). @param {Record<string, any>} row */
export function chatMetaFromRow(row) {
  const str = (v) => (typeof v === 'string' ? v : '');
  const parent = str(row.forkParentChatId) || str(row.delegationParentChatId) || str(row.operatorParentChatId);
  return {
    workspace_key: str(row.workspaceId) || str(row.workspaceFolder) || str(row.workspaceFile),
    archived: row.archived === true || Boolean(str(row.archivedAt)) ? 1 : 0,
    harness: str(row.agentTransport) || str(row.harness),
    parent_id: parent,
    root_id: str(row.delegationRootChatId) || parent,
    todo_id: str(row.todoId),
    title: str(row.title).slice(0, 1024),
    last_activity_at: str(row.lastActivityAt) || str(row.updatedAt) || str(row.createdAt),
  };
}

const DESCRIPTIVE_KEYS = Object.freeze(['workspace_key', 'archived', 'harness', 'parent_id', 'root_id', 'todo_id', 'title', 'last_activity_at']);

/**
 * @param {{ db: DatabaseSync, store: ReturnType<typeof import('./index-store.js').createChatSearchIndexStore>,
 *   sourceFile?: string | null, legacyDir?: string | null, pageEvents?: number,
 *   beforeLiveSeqs?: (chatId: string) => void }} options `beforeLiveSeqs` is an in-process test seam (a write racing
 *   step 5); the worker never sets it.
 */
export function createChatSearchReconciler(options) {
  const { db, store } = options;
  const { tx, removeRow, insert } = store.primitives;
  const source = createHistorySourceReader(options.sourceFile);
  const pageEvents = Math.max(1, Math.min(options.pageEvents ?? SOURCE_PAGE_EVENTS, 5000));

  const q = {
    meta: db.prepare('SELECT * FROM chat_meta WHERE chat_id = ?'),
    rows: db.prepare('SELECT rowid, seq, archived_tier FROM chat_doc WHERE chat_id = ? AND seq >= ?'),
    rowsOfSeq: db.prepare('SELECT rowid FROM chat_doc WHERE chat_id = ? AND seq = ? AND archived_tier = 0'),
    archiveThrough: db.prepare('UPDATE chat_doc SET archived_tier = 1 WHERE chat_id = ? AND seq BETWEEN 1 AND ? AND archived_tier = 0'),
    liveIndexedSeqs: db.prepare('SELECT DISTINCT seq FROM chat_doc WHERE chat_id = ? AND seq > ? AND archived_tier = 0'),
    indexedSeqsThrough: db.prepare('SELECT DISTINCT seq FROM chat_doc WHERE chat_id = ? AND seq BETWEEN 1 AND ?'),
    insertMeta: db.prepare('INSERT OR IGNORE INTO chat_meta(chat_id) VALUES (?)'),
    writeToken: db.prepare(`UPDATE chat_meta SET src_generation = ?, src_epoch = ?, src_revision = ?, src_next_seq = ?,
      src_trimmed_through = ?, live_doc_count = ?, dirty = 0 WHERE chat_id = ?`),
    clearToken: db.prepare(`UPDATE chat_meta SET src_generation = '', src_epoch = '', src_revision = 0, src_next_seq = 1,
      src_trimmed_through = 0, live_doc_count = 0, dirty = 0 WHERE chat_id = ?`),
    deleteMeta: db.prepare('DELETE FROM chat_meta WHERE chat_id = ?'),
    metaRange: db.prepare('SELECT chat_id, src_epoch, dirty FROM chat_meta WHERE chat_id > ? AND chat_id <= ? ORDER BY chat_id'),
    metaAfter: db.prepare('SELECT chat_id, src_epoch, dirty FROM chat_meta WHERE chat_id > ? ORDER BY chat_id LIMIT ?'),
    indexMeta: db.prepare('SELECT * FROM index_meta WHERE id = 1'),
    titleDoc: db.prepare("SELECT text FROM chat_doc WHERE chat_id = ? AND seq = 0 AND role = 'title'"),
    updateDescriptive: db.prepare(`UPDATE chat_meta SET ${DESCRIPTIVE_KEYS.map((k) => `${k} = ?`).join(', ')} WHERE chat_id = ?`),
  };

  /** @param {string} chatId @param {(row: any) => boolean} predicate @returns {number} */
  function removeWhere(chatId, fromSeq, predicate) {
    let n = 0;
    for (const r of /** @type {any[]} */ (q.rows.all(chatId, fromSeq))) {
      if (!predicate(r)) continue;
      removeRow(r.rowid);
      n += 1;
    }
    return n;
  }

  /** @param {string} chatId @param {any} st @param {any[]} rows @returns {number} documents written */
  function writeRows(chatId, st, rows) {
    let docs = 0;
    for (const row of rows) {
      const seq = Number(row.seq);
      // A merged delta or a rewritten record replaces every role of its seq (roles may have changed).
      for (const r of /** @type {any[]} */ (q.rowsOfSeq.all(chatId, seq))) removeRow(r.rowid);
      const rec = parsePayload(row);
      if (!rec) continue;
      const createdAt = typeof rec.createdAt === 'string' ? rec.createdAt : (row.created_at ? new Date(Number(row.created_at)).toISOString() : '');
      for (const doc of extractChatSearchDocuments({ seq, rec: { ...rec, createdAt } })) {
        insert({ ...doc, chatId, generation: st.dataset_generation, epoch: st.chat_epoch, srcRevision: Number(row.revision) }, 0);
        docs += 1;
      }
    }
    return docs;
  }

  /**
   * Steps 1-6 for one chat.
   * @param {string} chatId
   * @returns {{ chatId: string, action: string, docs: number, removed: number }}
   */
  function reconcileChat(chatId) {
    const id = String(chatId || '');
    if (!id) throw Object.assign(new Error('reconcileChat needs a chatId'), { code: 'CHAT_SEARCH_INVALID' });
    const meta = q.meta.get(id) ?? null;
    // The token and the first page of rows come from one source snapshot.
    const first = source.snapshot(() => {
      const state = source.state(id);
      const kind = classifyChat(state, meta);
      if (!['fresh', 'epoch', 'rewind', 'forward'].includes(kind)) return { st: state, action: kind, rows: [] };
      const minRev = kind === 'forward' ? Number(meta.src_revision) : 0;
      return { st: state, action: kind, rows: source.page(state, Number(state.trimmed_through_seq), minRev, pageEvents) };
    });
    const { st, action } = first;
    let removed = 0;
    let docs = 0;

    if (action === 'tombstone') {
      tx(() => {
        removed = removeWhere(id, 0, () => true);
        q.deleteMeta.run(id);
      });
      return { chatId: id, action, docs, removed };
    }
    if (action === 'missing') {
      if (!meta) return { chatId: id, action: 'noop', docs, removed };
      // No history (never written or purged): history documents go, the title document and descriptive meta stay.
      tx(() => {
        removed = removeWhere(id, 1, () => true);
        q.clearToken.run(id);
      });
      return { chatId: id, action, docs, removed };
    }
    if (action === 'noop') return { chatId: id, action, docs, removed };

    const trimmed = Number(st.trimmed_through_seq);
    const minRevision = action === 'forward' ? Number(meta.src_revision) : 0;
    let afterSeq = trimmed;
    let firstPage = true;
    for (;;) {
      const rows = firstPage ? first.rows : source.page(st, afterSeq, minRevision, pageEvents);
      tx(() => {
        if (firstPage) {
          q.insertMeta.run(id);
          if (action === 'fresh' || action === 'epoch') {
            removed += removeWhere(id, 1, () => true);
          } else if (action === 'rewind') {
            removed += removeWhere(id, 1, (r) => Number(r.archived_tier) === 0 || Number(r.seq) > trimmed);
          } else {
            q.archiveThrough.run(id, trimmed);
          }
        }
        docs += writeRows(id, st, rows);
      });
      firstPage = false;
      if (rows.length < pageEvents) break;
      afterSeq = Number(rows[rows.length - 1].seq);
    }

    // Step 5 + 6: drop live documents whose source row vanished, then store the token read at the start.
    // The live seq set is read together with a FRESH state in one snapshot: a trim that landed after the first read
    // deleted rows at or below its new `trimmed_through_seq`, and those documents must become archive on the next
    // pass, never be dropped here. So only seqs above max(start trim, current trim) are compared; when the chat
    // changed epoch or got a tombstone in the meantime nothing is dropped (the next pass takes step 1 or 2).
    options.beforeLiveSeqs?.(id);
    const tail = source.snapshot(() => {
      const now = source.state(id);
      if (!now || now.deleted_at != null || now.chat_epoch !== st.chat_epoch || now.dataset_generation !== st.dataset_generation) return null;
      const floor = Math.max(trimmed, Number(now.trimmed_through_seq));
      return { floor, live: new Set(source.liveSeqs({ ...st, trimmed_through_seq: floor })) };
    });
    const live = tail?.live ?? new Set();
    tx(() => {
      for (const r of /** @type {any[]} */ (tail ? q.liveIndexedSeqs.all(id, tail.floor) : [])) {
        const seq = Number(r.seq);
        if (live.has(seq)) continue;
        for (const row of /** @type {any[]} */ (q.rowsOfSeq.all(id, seq))) { removeRow(row.rowid); removed += 1; }
      }
      q.writeToken.run(st.dataset_generation, st.chat_epoch, Number(st.revision), Number(st.next_seq), trimmed, live.size, id);
    });
    return { chatId: id, action, docs, removed };
  }

  /**
   * Compare one page of source chats (by chat id) with the index and list the chats that need reconciliation.
   * Index-only chats inside the compared id range (or after the last source chat on the final page) are listed too.
   * @param {{ afterChatId?: string, limit?: number }} [args]
   */
  function sweepPage(args = {}) {
    const after = String(args.afterChatId || '');
    const limit = Math.max(1, Math.min(Number(args.limit) || SWEEP_PAGE_CHATS, 5000));
    const rows = source.statePage(after, limit);
    const done = rows.length < limit;
    const last = rows.length ? String(rows[rows.length - 1].chat_id) : after;
    /** @type {string[]} */
    const chatIds = [];
    const seen = new Set();
    for (const st of rows) {
      seen.add(st.chat_id);
      const meta = q.meta.get(st.chat_id) ?? null;
      const action = classifyChat(st, meta);
      if (action === 'noop') continue;
      if (action === 'tombstone' && !meta) continue;
      chatIds.push(String(st.chat_id));
    }
    const indexOnly = done ? q.metaAfter.all(after, 1_000_000) : q.metaRange.all(after, last);
    for (const m of /** @type {any[]} */ (indexOnly)) {
      if (seen.has(m.chat_id)) continue;
      if (m.src_epoch || Number(m.dirty) === 1) chatIds.push(String(m.chat_id));
    }
    return { chatIds, nextAfterChatId: last, done, scanned: rows.length };
  }

  /**
   * Descriptive meta + the seq-0 title document from chat rows. The source token is left alone; a tombstoned chat is
   * skipped so a late metadata note cannot resurrect a deleted chat.
   * @param {Record<string, any>[]} rows
   */
  function syncChatMetaBatch(rows) {
    if (!Array.isArray(rows)) throw Object.assign(new Error('syncChatMetaBatch expects an array'), { code: 'CHAT_SEARCH_INVALID' });
    let changed = 0;
    tx(() => {
      for (const row of rows) {
        const id = typeof row?.id === 'string' ? row.id : '';
        if (!id) continue;
        let st = null;
        try { st = source.state(id); } catch { /* Source unavailable: metadata still follows the chat row. */ }
        if (st && st.deleted_at != null) continue;
        const next = chatMetaFromRow(row);
        const current = q.meta.get(id);
        const titleDocs = extractChatTitleDocuments(row);
        const titleText = titleDocs[0]?.text ?? '';
        const currentTitle = /** @type {any} */ (q.titleDoc.get(id))?.text ?? '';
        const metaSame = current && DESCRIPTIVE_KEYS.every((k) => String(current[k]) === String(next[k]));
        if (metaSame && currentTitle === titleText) continue;
        q.insertMeta.run(id);
        q.updateDescriptive.run(...DESCRIPTIVE_KEYS.map((k) => next[k]), id);
        if (currentTitle !== titleText) {
          removeWhere(id, CHAT_SEARCH_TITLE_SEQ, (r) => Number(r.seq) === CHAT_SEARCH_TITLE_SEQ);
          for (const doc of titleDocs) insert({ ...doc, chatId: id }, 0);
        }
        changed += 1;
      }
    });
    return { changed };
  }

  /**
   * One-time recovery of trimmed history from a legacy JSON file into the archive, only with proof of provenance:
   * the chat has a `legacy_import_chat` row whose `source_sha256` equals the file's SHA-256, the chat is still in its
   * import epoch (`import_chat_epoch` / `import_dataset_generation`, and the global import epoch), no tombstone, the
   * index already reflects that epoch, and only `seq <= trimmed_through_seq` not yet in the index is written (tier 1).
   * Copies never qualify: a copy target has no provenance row, and copying over an imported chat moves its epoch.
   * @param {{ chatId: string, file?: string }} args
   */
  function importLegacyChat(args) {
    const id = String(args?.chatId || '');
    if (!LEGACY_CHAT_ID_PATTERN.test(id)) return { chatId: id, imported: 0, skipped: 'invalid_chat_id' };
    const dir = options.legacyDir;
    const file = args.file ? String(args.file) : (dir ? path.join(dir, `${id}.json`) : '');
    if (!file) return { chatId: id, imported: 0, skipped: 'no_legacy_dir' };
    const st = source.state(id);
    if (!st) return { chatId: id, imported: 0, skipped: 'no_history' };
    if (st.deleted_at != null) return { chatId: id, imported: 0, skipped: 'tombstone' };
    const { chat: provenance, meta: importMeta } = source.legacy(id);
    if (!provenance) return { chatId: id, imported: 0, skipped: 'no_provenance' };
    if (st.chat_epoch !== provenance.import_chat_epoch || st.dataset_generation !== provenance.import_dataset_generation
      || (importMeta && importMeta.chat_epoch !== st.chat_epoch)) {
      return { chatId: id, imported: 0, skipped: 'epoch_changed' };
    }
    const meta = q.meta.get(id);
    if (!meta || meta.src_epoch !== st.chat_epoch || meta.src_generation !== st.dataset_generation || Number(meta.dirty) === 1) {
      return { chatId: id, imported: 0, skipped: 'not_reconciled' };
    }
    const trimmed = Number(st.trimmed_through_seq);
    if (trimmed <= 0) return { chatId: id, imported: 0, skipped: 'nothing_trimmed' };
    let legacy;
    try {
      legacy = readLegacyHistoryFile(file, { expectedChatId: id });
    } catch (error) {
      return { chatId: id, imported: 0, skipped: /** @type {any} */ (error)?.code === 'ENOENT' ? 'no_file' : 'invalid_file' };
    }
    if (legacy.sha256 !== provenance.source_sha256) return { chatId: id, imported: 0, skipped: 'sha_mismatch' };
    const present = new Set(/** @type {any[]} */ (q.indexedSeqsThrough.all(id, trimmed)).map((r) => Number(r.seq)));
    const candidates = legacy.doc.events.filter((e) => e.seq >= 1 && e.seq <= trimmed && !present.has(e.seq));
    let imported = 0;
    for (let i = 0; i < candidates.length; i += pageEvents) {
      const page = candidates.slice(i, i + pageEvents);
      tx(() => {
        for (const event of page) {
          for (const doc of extractChatSearchDocuments({ seq: event.seq, rec: event.rec })) {
            insert({ ...doc, chatId: id, generation: st.dataset_generation, epoch: st.chat_epoch, srcRevision: 0 }, 1);
            imported += 1;
          }
        }
      });
    }
    return { chatId: id, imported, events: candidates.length, skipped: null };
  }

  /**
   * Restore detection: when the control-state generation differs from the one the index last synced with, every
   * chat becomes dirty (step-3 path) and the new generation is recorded, in one transaction.
   * @param {{ controlGeneration: string | null }} args
   */
  function syncControlGeneration(args) {
    const next = String(args?.controlGeneration ?? '');
    const current = /** @type {any} */ (q.indexMeta.get()).control_generation;
    if (current === next) return { changed: false, dirty: 0 };
    return tx(() => {
      const dirty = Number(db.prepare("UPDATE chat_meta SET dirty = 1 WHERE src_epoch <> ''").run().changes);
      db.prepare('UPDATE index_meta SET control_generation = ? WHERE id = 1').run(next);
      return { changed: true, dirty, previous: current };
    });
  }

  /**
   * Admin "rebuild": the derived (live) part is reindexed by the sweep; the archive stays. Every indexed chat becomes
   * dirty (step-3 path) and the backfill cursor restarts. Only flags are written here; the reindex itself runs per
   * chat in the sweep, one short transaction per page.
   */
  function markRebuild() {
    return tx(() => {
      const dirty = Number(db.prepare("UPDATE chat_meta SET dirty = 1 WHERE src_epoch <> ''").run().changes);
      db.prepare("UPDATE index_meta SET backfill_state = 'pending', backfill_cursor = '' WHERE id = 1").run();
      return { dirty };
    });
  }

  /** Admin "wipe": everything goes, the archive included; backfill and legacy import start over. */
  function wipeIndex() {
    return tx(() => {
      const docs = Number(/** @type {any} */ (db.prepare('SELECT count(*) AS n FROM chat_doc').get()).n);
      db.exec(`INSERT INTO chat_fts(chat_fts) VALUES ('delete-all'); INSERT INTO chat_tri(chat_tri) VALUES ('delete-all');
        DELETE FROM chat_doc; DELETE FROM chat_meta;`);
      db.prepare("UPDATE index_meta SET backfill_state = 'pending', backfill_cursor = '', legacy_import_state = '', last_sweep_at = '' WHERE id = 1").run();
      return { docs };
    });
  }

  /** Cheap counters for the status route (indexed counts only, no full scans of chat_doc). */
  function indexStats() {
    const one = (sql) => Number(/** @type {any} */ (db.prepare(sql).get()).n);
    let sourceChats = null;
    try { sourceChats = source.total(); } catch { /* Source unavailable: reported as null. */ }
    const pageCount = one('SELECT page_count AS n FROM pragma_page_count');
    const pageSize = one('SELECT page_size AS n FROM pragma_page_size');
    return {
      chats: one("SELECT count(*) AS n FROM chat_meta WHERE src_epoch <> ''"),
      dirtyChats: one('SELECT count(*) AS n FROM chat_meta WHERE dirty = 1'),
      archivedDocs: one('SELECT count(*) AS n FROM chat_doc WHERE archived_tier = 1'),
      // Highest document rowid: an O(1) upper bound of the document count (a count(*) would scan the table).
      docRowidHigh: one('SELECT coalesce(max(rowid), 0) AS n FROM chat_doc'),
      sourceChats,
      dbBytes: pageCount * pageSize,
      indexMeta: q.indexMeta.get(),
    };
  }

  return { reconcileChat, sweepPage, syncChatMetaBatch, importLegacyChat, syncControlGeneration, markRebuild, wipeIndex, indexStats, closeSource: source.close, resetSource: source.reset };
}

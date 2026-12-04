/**
 * Offline migration of `store.todos` between the legacy JSON documents and the SQLite store
 * (ADR docs/storage-todos-worker-decision.md, section 5; runbook docs/storage-pre-cutover-runbook.md).
 *
 * Forward (`planTodosMigration` / `applyTodosMigration`)
 * - run with every Cretli writer stopped; the source files are only READ (they are made read-only
 *   after the marker is published, never rewritten or deleted);
 * - plan = manifest (SHA-256 and logical counts per `todos/<key>.json`) + plan hash; apply needs it
 *   back (`confirmPlanHash`), imports into a NEW staging store, verifies it from a fresh connection
 *   (totals, per-workspace counts, IDs, parent/sibling_index, per-item field sets incl. unknown
 *   fields, canonical hash of every exported document), re-hashes the sources, closes the store
 *   cleanly, publishes it and only then writes the backend marker;
 * - the same transaction builds the row tables of schema v11 (rows, blobs, `order_key`, counters, derived
 *   columns, FTS5, `todo_material_ref`, `todo_idempotency`); `verifyTodosRowsAgainstDocs` checks them too:
 *   per-status counts, drift verifier, row export == source items (logical hash), FTS coverage, material
 *   references, idempotency mappings and 0 integration-state changes against the legacy (v1) read model;
 * - anything failing before the marker leaves the legacy JSON authoritative and no marker.
 *
 * Rehearsal (`rehearseTodosMigration`) runs the same import + verification into a staging directory
 * OUTSIDE the data dir and never writes a marker: the safe way to prove a copy of real data imports.
 *
 * Rollback (`exportTodosRollback`, `verifyTodosRollbackExport`, `activateTodosRollback`)
 * - after the first durable ACK of the SQLite backend (a command receipt, or documents that differ from
 *   the imported ones) the original JSON files are STALE: restoring them would silently lose writes.
 *   `assertTodosRollbackSource` therefore rejects a plain JSON directory as rollback source and accepts
 *   only a fresh logical export whose manifest fingerprints the current store;
 * - the export holds strict legacy documents plus `rollback-control/` (manifest, receipts, fencing
 *   high-water mark). Plain legacy code knows nothing of receipts or fencing, so the marker
 *   `legacy-rollback` pins the manifest hash and the legacy runtime refuses to start on anything else.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { openStorageDb } from './db-lifecycle.js';
import { getTodoMaterialStore, isTodoMaterialRef, listMaterialFiles, refHash, sha256Hex, TODO_MATERIAL_DIR, verifyDocsReferenceClosure } from '../todo-material-store.js';
import { bindDatasetGeneration } from './dataset-binding.js';
import { DATASET_GENERATION_PATTERN } from './command-receipts.js';
import { offlineHandlers } from './todos-store.js';
import { rowQueryHandlers, rowsDocumentItems, rowsSubtreeItems, fingerprintTodoTreeV2, TREE_FINGERPRINT_V2, TREE_FINGERPRINT_V2_FIELD } from './todos-rows.js';
import { attachTodoIntegrationReadModels, readCurrentTodoIntegrationEvidence } from '../todo-integration-read.js';
import { fingerprintTodoTree } from '../todo-integration-proof.js';
import {
  PARTIAL_MARKER_FILE, discardOwnPartial, fsyncDirectory, hashFile, lstatOrNull, openImmutableDatabase, publishDirectory,
  replaceOwnFileDurable, writeFileExclusiveDurable,
} from './history-migration-fs.js';
import {
  readTodosBackendMarker, TODOS_SQLITE_FILE, TodosBackendError, writeTodosBackendMarker,
} from '../persist/todos-backend-marker.js';

export const TODOS_PLAN_SCHEMA = 'cretli-todos-migration-plan-v1';
export const TODOS_ROLLBACK_SCHEMA = 'cretli-todos-rollback-manifest-v1';
export const TODOS_ROLLBACK_CONTROL_DIR = 'rollback-control';
export const TODOS_ROLLBACK_MANIFEST_FILE = 'manifest.json';
const SOURCE_FILE_RE = /^[0-9a-f]{64}\.json$/;
const WATCHER_JOURNAL = 'watcher-todo-command.journal.json';

/** @param {string} code @param {string} message @param {Record<string, unknown>} [details] @returns {never} */
function refuse(code, message, details) {
  throw new TodosBackendError(code, message, details);
}

/** @param {unknown} v @returns {unknown} */
function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(/** @type {any} */ (v)[k])]));
  return v;
}

/** Stable text of a JSON value, independent of object key order. @param {unknown} v @returns {string} */
export function canonicalText(v) {
  return JSON.stringify(sortKeys(v));
}

/** @param {string | Buffer} text @returns {string} */
export function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

/** Hash of a set of documents `{ [workspaceKey]: document }`, key order independent. @param {Record<string, unknown>} docs */
export function canonicalDocsHash(docs) {
  return sha256(canonicalText(docs));
}

/**
 * Wall-clock stamps that two independent runs of the same workload legitimately write differently:
 * `createdAt`/`updatedAt`/changelog `at` anywhere, and `plan.markdownUpdatedAt` only. The legacy
 * `normalizePlan` (lib/persist/todos-persist.js) stamps `plan.updatedAt = now` on a plan without one and the
 * next save derives `plan.markdownUpdatedAt` from it; omitting that stamp was the root cause of the
 * benchmark's "logical export content/order hash equality" FAIL (docs/storage-todos-benchmark.md). A
 * `markdownUpdatedAt` anywhere else (an unknown or future field) is content and is NOT masked.
 */
export const LOGICAL_EXPORT_VOLATILE_KEYS = Object.freeze(['updatedAt', 'createdAt', 'at']);
/** Volatile keys masked only directly under a parent key: `plan.markdownUpdatedAt`. */
export const LOGICAL_EXPORT_VOLATILE_NESTED = Object.freeze({ markdownUpdatedAt: 'plan' });

/**
 * Content/order hash of logical exports of two independent runs: volatile stamps are masked, a run-specific
 * root path is replaced, key ORDER is kept (order is part of what is compared). Not used for the migration
 * verification, which compares one run's stored documents exactly (`canonicalDocsHash`).
 *
 * @param {unknown} exports
 * @param {{ root?: string }} [options]
 */
export function logicalExportHash(exports, options = {}) {
  const volatile = new Set(LOGICAL_EXPORT_VOLATILE_KEYS);
  /** @param {unknown} v @param {string} parentKey */
  const mask = (v, parentKey) => {
    if (Array.isArray(v)) return v.map((x) => mask(x, parentKey));
    if (v && typeof v === 'object') {
      /** @type {Record<string, unknown>} */
      const out = {};
      for (const [k, x] of Object.entries(v)) {
        const nestedParent = Object.hasOwn(LOGICAL_EXPORT_VOLATILE_NESTED, k) ? LOGICAL_EXPORT_VOLATILE_NESTED[k] : null;
        out[k] = volatile.has(k) || (nestedParent !== null && nestedParent === parentKey) ? '<timestamp>' : mask(x, k);
      }
      return out;
    }
    return typeof v === 'string' && options.root ? v.replaceAll(options.root, '<fixture-root>') : v;
  };
  return sha256(JSON.stringify(mask(JSON.parse(JSON.stringify(exports)), '')));
}

/**
 * Parse one legacy document strictly: a JSON object with an `items` array of objects with a string `id`.
 *
 * @param {string} text
 * @returns {Record<string, any>}
 */
function parseSourceDocument(text) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    return refuse('todos_source_invalid', 'A todos document is not valid JSON');
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !Array.isArray(doc.items)) {
    return refuse('todos_source_invalid', 'A todos document needs an items array');
  }
  const ids = new Set();
  for (const item of doc.items) {
    if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.id !== 'string' || item.id.trim() === '') {
      return refuse('todos_source_invalid', 'A todos document holds an item without a string id');
    }
    if (ids.has(item.id)) return refuse('todos_source_invalid', 'A todos document holds a duplicate item id', { id: item.id });
    ids.add(item.id);
  }
  return doc;
}

/**
 * @param {string} dataDir
 * @param {{ minQuietMs?: number, now?: () => number }} [options]
 */
function readSourceManifest(dataDir, options = {}) {
  const dir = path.join(path.resolve(dataDir), 'todos');
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
  const now = (options.now ?? Date.now)();
  const minQuietMs = options.minQuietMs ?? 5000;
  /** @type {Array<{ key: string, sha256: string, bytes: number, items: number, idempotencyKeys: number }>} */
  const files = [];
  /** @type {Record<string, Record<string, any>>} */
  const docs = {};
  const skipped = [];
  for (const name of names) {
    if (!SOURCE_FILE_RE.test(name)) { skipped.push(name); continue; }
    const filePath = path.join(dir, name);
    const stat = fs.statSync(filePath);
    if (minQuietMs > 0 && now - stat.mtimeMs < minQuietMs) refuse('todos_source_not_quiet', 'A todos document was written recently; stop every writer first', { file: name });
    const text = fs.readFileSync(filePath, 'utf8');
    const doc = parseSourceDocument(text);
    const key = name.slice(0, -'.json'.length);
    docs[key] = doc;
    files.push({
      key, sha256: sha256(text), bytes: Buffer.byteLength(text), items: doc.items.length,
      idempotencyKeys: doc.idempotency && typeof doc.idempotency === 'object' ? Object.keys(doc.idempotency).length : 0,
    });
  }
  if (fs.existsSync(path.join(path.resolve(dataDir), WATCHER_JOURNAL)) || fs.existsSync(path.join(path.resolve(dataDir), WATCHER_JOURNAL.replace('.json', '')))) {
    refuse('todos_source_journal_pending', 'An unfinished watcher/todo command journal exists; start the legacy server once to recover it');
  }
  const totals = { files: files.length, items: files.reduce((n, f) => n + f.items, 0), bytes: files.reduce((n, f) => n + f.bytes, 0) };
  // Externalized leafMaterial: every reference must resolve to an intact file, and the content files join the
  // manifest. Without references the manifest (and so every plan hash) is byte-for-byte what it was.
  const closure = verifyDocsReferenceClosure(dataDir, docs);
  if (closure.missing.length || closure.corrupt.length) {
    refuse('todos_material_closure', 'A todos document references leafMaterial files that are missing or corrupt', {
      missing: closure.missing.length, corrupt: closure.corrupt.length,
    });
  }
  const material = closure.refs ? listMaterialFiles(dataDir) : [];
  const manifestHash = sha256(canonicalText(material.length ? { files, totals, material } : { files, totals }));
  return { files, docs, totals, manifestHash, skipped, canonicalHash: canonicalDocsHash(docs), material };
}

/**
 * @param {{ dataDir: string, datasetGeneration: string, minQuietMs?: number, now?: () => number }} options
 */
export function planTodosMigration(options) {
  if (typeof options.datasetGeneration !== 'string' || !DATASET_GENERATION_PATTERN.test(options.datasetGeneration)) {
    refuse('todos_generation_invalid', 'A dataset generation is required');
  }
  const marker = readTodosBackendMarker(options.dataDir);
  if (marker.backend !== 'legacy') refuse('todos_already_migrated', 'The todos backend marker already selects another backend', { backend: marker.backend });
  const target = path.join(path.resolve(options.dataDir), TODOS_SQLITE_FILE);
  if (lstatOrNull(target)) refuse('todos_store_exists', 'A todos store file already exists; it is never overwritten');
  const source = readSourceManifest(options.dataDir, options);
  const planHash = sha256(canonicalText({ schema: TODOS_PLAN_SCHEMA, generation: options.datasetGeneration, manifest: source.manifestHash }));
  return {
    schema: TODOS_PLAN_SCHEMA, ok: true, datasetGeneration: options.datasetGeneration, planHash,
    manifestHash: source.manifestHash, files: source.files, totals: source.totals, skipped: source.skipped, canonicalHash: source.canonicalHash,
  };
}

/**
 * Verify a (closed) store against the source documents. Throws on the first mismatch.
 *
 * @param {string} dbPath
 * @param {Record<string, Record<string, any>>} docs
 * @returns {{ workspaces: number, items: number, canonicalHash: string, rows: ReturnType<typeof verifyTodosRowsAgainstDocs> }}
 */
export function verifyTodosStoreAgainstDocs(dbPath, docs) {
  const db = openImmutableDatabase(dbPath);
  try {
    const ctx = { prepare: (sql) => db.prepare(sql) };
    const stored = offlineHandlers.workspaces(ctx).workspaces;
    const keys = Object.keys(docs).sort();
    if (stored.map((w) => w.workspaceKey).join('|') !== keys.join('|')) refuse('todos_verify_workspaces', 'The workspace set differs from the source');
    let items = 0;
    /** @type {Record<string, any>} */
    const exported = {};
    for (const key of keys) {
      const src = docs[key];
      const count = stored.find((w) => w.workspaceKey === key)?.count;
      if (count !== src.items.length) refuse('todos_verify_count', 'Per-workspace item count differs', { key, expected: src.items.length, actual: count });
      const out = offlineHandlers.exportDocument(ctx, { workspaceKey: key });
      if (!out) refuse('todos_verify_missing', 'A workspace document is missing', { key });
      const outIds = out.items.map((i) => i.id);
      if (outIds.join('\u0000') !== src.items.map((i) => i.id).join('\u0000')) refuse('todos_verify_ids', 'Item IDs or order differ', { key });
      out.items.forEach((item, i) => {
        const s = src.items[i];
        if (item.parentId !== s.parentId || item.siblingIndex !== s.siblingIndex) refuse('todos_verify_tree', 'parent/sibling_index differ', { key, id: s.id });
        if (Object.keys(item).sort().join(',') !== Object.keys(s).sort().join(',')) refuse('todos_verify_fields', 'Item field set (unknown fields) differs', { key, id: s.id });
      });
      if (canonicalText(out) !== canonicalText(src)) refuse('todos_verify_hash', 'Canonical document hash differs after export', { key });
      exported[key] = out;
      items += out.items.length;
    }
    const rows = verifyTodosRowsAgainstDocs(ctx, docs);
    return { workspaces: keys.length, items, canonicalHash: canonicalDocsHash(exported), rows };
  } finally {
    db.close();
  }
}

/** Same predicate as `importRows` uses for one idempotency entry. @param {string} key @param {any} entry */
function importableIdempotencyEntry(key, entry) {
  const todoId = entry?.todoId ?? entry?.id;
  return typeof key === 'string' && key.trim() !== '' && key.length <= 512 && todoId != null && String(todoId).trim() !== '';
}

/**
 * Verify the row tables (schema v11) of every imported workspace against the source documents. Throws on the
 * first mismatch with a `todos_verify_rows_*` code; never prints todo text.
 *
 * - rows: count, per-status counts from the maintained counters, no counter drift. Statuses are imported
 *   verbatim (no re-roll), so a source container whose stored status disagrees with the roll-up of its
 *   children is reported (`containerStatusDrift`), not refused;
 * - logical export: the items rebuilt from the rows equal the source items (canonical text per item,
 *   document order) after the import's only deterministic normalization: `siblingIndex` becomes the dense
 *   rank of the import order and a parentId naming no item becomes ''. Both are counted
 *   (`siblingIndexNormalized`, `danglingParentCleared`); a document saved by the legacy server has neither,
 *   so its export hash round-trips with 0 differences;
 * - derived structures: every row has its FTS5 entry, `todo_material_ref` holds exactly the `$ref`
 *   `leafMaterial` references, `todo_idempotency` holds exactly the importable idempotency entries;
 * - fingerprint v1 -> v2: exactly the tree proofs the legacy (v1) algorithm validates over the source carry a
 *   v2 stamp (`fingerprintVersion` 2 + the v2 fingerprint of the stored subtree) in the rows, and no stale
 *   proof does; the export strips the stamp, so the logical export still equals the source;
 * - integration: every item's state, detail and ancestor-tree coverage from the row engine (which judges a
 *   stamped proof by its v2 fingerprint only) equal the legacy v1 read model `attachTodoIntegrationReadModels`
 *   over the source document: 0 integration-state changes across the v1 -> v2 import.
 *
 * @param {{ prepare: (sql: string) => any }} ctx read connection on the store
 * @param {Record<string, Record<string, any>>} docs
 * @returns {{ items: number, rowsHash: string, sourceHash: string, statusCounts: Record<string, number>, containerStatusDrift: number, siblingIndexNormalized: number, danglingParentCleared: number, integrationChecked: number, integrationChanges: 0, treeProofsChecked: number, treeProofsConverted: number, treeProofsStale: number, materialRefs: number, idempotency: number, fts: number }}
 */
export function verifyTodosRowsAgainstDocs(ctx, docs) {
  let containerStatusDrift = 0;
  let siblingIndexNormalized = 0;
  let danglingParentCleared = 0;
  /** @type {Record<string, number>} */
  const statusCounts = {};
  /** @type {Record<string, { items: any[] }>} */
  const rebuilt = {};
  /** @type {Record<string, { items: any[] }>} */
  const sourceItems = {};
  let items = 0;
  let integrationChecked = 0;
  let materialRefs = 0;
  let idempotency = 0;
  let treeProofsChecked = 0;
  let treeProofsConverted = 0;
  for (const key of Object.keys(docs).sort()) {
    const src = docs[key].items;
    const rowCount = Number(ctx.prepare('SELECT count(*) AS n FROM todo WHERE ws = ?').get(key).n);
    if (rowCount !== src.length) refuse('todos_verify_rows_count', 'Row count differs from the source', { key, expected: src.length, actual: rowCount });
    const expectedStatus = {};
    for (const item of src) expectedStatus[item.status] = (expectedStatus[item.status] ?? 0) + 1;
    const counted = rowQueryHandlers.counts(ctx, { ws: key }).counts;
    const gotStatus = counted.status ?? {};
    for (const status of new Set([...Object.keys(expectedStatus), ...Object.keys(gotStatus)])) {
      if ((expectedStatus[status] ?? 0) !== (gotStatus[status] ?? 0)) {
        refuse('todos_verify_rows_status_counts', 'Per-status count differs from the source', { key, status, expected: expectedStatus[status] ?? 0, actual: gotStatus[status] ?? 0 });
      }
      statusCounts[status] = (statusCounts[status] ?? 0) + (gotStatus[status] ?? 0);
    }
    if ((counted.total?.all ?? 0) !== src.length) refuse('todos_verify_rows_status_counts', 'Total counter differs from the source', { key });
    const drift = rowQueryHandlers.verify(ctx, { ws: key }).drift;
    const counterDrift = drift.filter((d) => d.column !== 'status');
    if (counterDrift.length) refuse('todos_verify_rows_drift', 'Stored counters differ from a recomputation', { key, drift: counterDrift.slice(0, 5) });
    containerStatusDrift += drift.length - counterDrift.length;
    const normalized = normalizeAsImported(src);
    siblingIndexNormalized += normalized.siblingIndexNormalized;
    danglingParentCleared += normalized.danglingParentCleared;
    const rowItems = rowsDocumentItems(ctx, key, src.map((i) => i.id));
    if (rowItems.length !== src.length) refuse('todos_verify_rows_count', 'Row export item count differs', { key });
    rowItems.forEach((item, i) => {
      const want = normalized.items[i];
      if (item.id !== want.id) refuse('todos_verify_rows_order', 'Row export order differs from the source', { key, index: i });
      if (canonicalText(item) !== canonicalText(want)) {
        const fields = [...new Set([...Object.keys(item), ...Object.keys(want)])].filter((f) => canonicalText(item[f]) !== canonicalText(want[f]));
        refuse('todos_verify_rows_items', 'An item rebuilt from the rows differs from the source', { key, id: want.id, fields });
      }
    });
    const missingFts = Number(ctx.prepare('SELECT count(*) AS n FROM todo t WHERE t.ws = ? AND NOT EXISTS (SELECT 1 FROM todo_fts f WHERE f.rowid = t.rid)').get(key).n);
    if (missingFts) refuse('todos_verify_rows_fts', 'Rows without a full-text entry', { key, missing: missingFts });
    const wantRefs = src.filter((i) => isTodoMaterialRef(i.leafMaterial)).map((i) => `${i.id}\u0000${i.leafMaterial.$ref}`).sort();
    const gotRefs = ctx.prepare("SELECT id, base_ref FROM todo_material_ref WHERE ws = ? AND kind = 'leafMaterial' ORDER BY id").all(key)
      .map((r) => `${r.id}\u0000${r.base_ref}`).sort();
    if (wantRefs.join('|') !== gotRefs.join('|')) refuse('todos_verify_rows_material', 'todo_material_ref differs from the source leafMaterial references', { key, expected: wantRefs.length, actual: gotRefs.length });
    materialRefs += gotRefs.length;
    const srcIdem = docs[key].idempotency && typeof docs[key].idempotency === 'object' ? docs[key].idempotency : {};
    const wantIdem = Object.entries(srcIdem).filter(([k, e]) => importableIdempotencyEntry(k, e)).map(([k, e]) => `${k}\u0000${String(e.todoId ?? e.id).trim()}`).sort();
    const gotIdem = ctx.prepare('SELECT key, todo_id FROM todo_idempotency WHERE ws = ? ORDER BY key').all(key).map((r) => `${r.key}\u0000${r.todo_id}`).sort();
    if (wantIdem.join('|') !== gotIdem.join('|')) refuse('todos_verify_rows_idempotency', 'todo_idempotency differs from the source idempotency map', { key, expected: wantIdem.length, actual: gotIdem.length });
    idempotency += gotIdem.length;
    const proofs = verifyTreeProofConversion(ctx, key, src);
    treeProofsChecked += proofs.checked;
    treeProofsConverted += proofs.converted;
    const reference = new Map(attachTodoIntegrationReadModels(structuredClone(src)).map((i) => [i.id, i.integrationSummary]));
    const treeProofCache = new Map();
    for (const item of src) {
      const want = reference.get(item.id);
      const got = rowQueryHandlers.detail(ctx, { ws: key, id: item.id, treeProofCache })?.integration;
      if (!got || got.state !== want?.state || (got.detail ?? '') !== (want?.detail ?? '')
        || (got.coveredByTreeId ?? '') !== (want?.coveredByTreeId ?? '')) {
        refuse('todos_verify_rows_integration', 'The integration state read from the rows differs from the legacy read model', {
          key, id: item.id, expected: want?.state ?? null, actual: got?.state ?? null,
          expectedCoveredBy: want?.coveredByTreeId ?? '', actualCoveredBy: got?.coveredByTreeId ?? '',
        });
      }
      integrationChecked += 1;
    }
    rebuilt[key] = { items: rowItems };
    sourceItems[key] = { items: normalized.items };
    items += rowItems.length;
  }
  const totalRows = Number(ctx.prepare('SELECT count(*) AS n FROM todo').get().n);
  const fts = Number(ctx.prepare('SELECT count(*) AS n FROM todo_fts').get().n);
  if (fts !== totalRows) refuse('todos_verify_rows_fts', 'Full-text entries do not match the rows one to one', { rows: totalRows, fts });
  const rowsHash = canonicalDocsHash(rebuilt);
  const sourceHash = canonicalDocsHash(sourceItems);
  if (rowsHash !== sourceHash) refuse('todos_verify_rows_hash', 'Logical export hash of the rows differs from the source');
  return {
    items, rowsHash, sourceHash, statusCounts, containerStatusDrift, siblingIndexNormalized, danglingParentCleared,
    integrationChecked, integrationChanges: 0, treeProofsChecked, treeProofsConverted, treeProofsStale: treeProofsChecked - treeProofsConverted,
    materialRefs, idempotency, fts,
  };
}

/**
 * Check the v1 -> v2 re-stamp of one workspace against the source: every tree-scope proof is classified with
 * the legacy v1 algorithm over the source list; a v1-valid proof must be stored with `fingerprintVersion` 2
 * and the v2 fingerprint of the stored subtree, a stale one without any stamp (and the legacy value intact).
 *
 * @param {{ prepare: (sql: string) => any }} ctx @param {string} key @param {Array<Record<string, any>>} src
 */
function verifyTreeProofConversion(ctx, key, src) {
  let checked = 0;
  let converted = 0;
  for (const item of src) {
    if (String(item?.integration?.evidence?.scope ?? '').trim() !== 'tree') continue;
    checked += 1;
    const evidence = readCurrentTodoIntegrationEvidence(item.integration, item);
    const validV1 = evidence?.scope === 'tree' && String(evidence.treeMaterialFingerprint ?? '').trim() === fingerprintTodoTree(src, item.id);
    const stored = storedEvidence(ctx, key, item.id);
    if (stored?.treeMaterialFingerprint !== item.integration.evidence.treeMaterialFingerprint) {
      refuse('todos_verify_rows_fingerprint', 'The legacy tree fingerprint was not kept', { key, id: item.id });
    }
    if (!validV1) {
      if (stored && ('fingerprintVersion' in stored || TREE_FINGERPRINT_V2_FIELD in stored)) {
        refuse('todos_verify_rows_fingerprint', 'A stale v1 tree proof was re-stamped as v2', { key, id: item.id });
      }
      continue;
    }
    const want = fingerprintTodoTreeV2(rowsSubtreeItems(ctx, key, item.id), item.id);
    if (stored?.fingerprintVersion !== TREE_FINGERPRINT_V2 || !want || stored[TREE_FINGERPRINT_V2_FIELD] !== want) {
      refuse('todos_verify_rows_fingerprint', 'A valid v1 tree proof was not converted to v2', { key, id: item.id });
    }
    converted += 1;
  }
  return { checked, converted };
}

/** Stored (row) integration evidence of one item, or null. */
function storedEvidence(ctx, key, id) {
  const blob = ctx.prepare("SELECT content FROM todo_blob WHERE ws = ? AND id = ? AND kind = 'integration'").get(key, id);
  const evidence = blob ? JSON.parse(blob.content)?.evidence : null;
  return evidence && typeof evidence === 'object' ? evidence : null;
}


/**
 * The source items as `importRows` stores them: sibling groups ordered by (`siblingIndex`, document position),
 * `siblingIndex` replaced by the dense rank, a parentId naming no item cleared. Pure; the input is not mutated.
 *
 * @param {Array<Record<string, any>>} items
 */
function normalizeAsImported(items) {
  const ids = new Set(items.map((i) => i.id));
  /** @type {Map<string, Array<{ item: Record<string, any>, position: number }>>} */
  const groups = new Map();
  items.forEach((item, position) => {
    const pid = typeof item.parentId === 'string' && ids.has(item.parentId.trim()) ? item.parentId.trim() : '';
    (groups.get(pid) ?? groups.set(pid, []).get(pid)).push({ item, position });
  });
  /** @type {Map<string, number>} */
  const rank = new Map();
  for (const entries of groups.values()) {
    entries.sort((a, b) => {
      const ai = Number.isInteger(a.item.siblingIndex) ? a.item.siblingIndex : Number.MAX_SAFE_INTEGER;
      const bi = Number.isInteger(b.item.siblingIndex) ? b.item.siblingIndex : Number.MAX_SAFE_INTEGER;
      return ai - bi || a.position - b.position;
    });
    entries.forEach(({ item }, i) => rank.set(item.id, i));
  }
  let siblingIndexNormalized = 0;
  let danglingParentCleared = 0;
  const out = items.map((item) => {
    /** @type {Record<string, any>} */
    const next = { ...item, siblingIndex: rank.get(item.id) };
    if (item.siblingIndex !== next.siblingIndex) siblingIndexNormalized += 1;
    const pid = typeof item.parentId === 'string' ? item.parentId.trim() : '';
    if (pid && !ids.has(pid)) { next.parentId = ''; danglingParentCleared += 1; }
    return next;
  });
  return { items: out, siblingIndexNormalized, danglingParentCleared };
}

/**
 * Create `<dir>/todos.sqlite`, bind it to the generation and import every document (v7 document tables and
 * v11 row tables) in one transaction; closed on return.
 *
 * @param {string} dir @param {string} datasetGeneration @param {Record<string, Record<string, any>>} docs
 */
function importIntoNewStore(dir, datasetGeneration, docs) {
  const handle = openStorageDb({ dir, filename: TODOS_SQLITE_FILE, create: true });
  try {
    bindDatasetGeneration(handle.db, datasetGeneration);
    const ctx = { prepare: (sql) => handle.db.prepare(sql) };
    handle.db.exec('BEGIN IMMEDIATE');
    try {
      for (const key of Object.keys(docs).sort()) offlineHandlers.importDocument(ctx, { workspaceKey: key, doc: docs[key] });
      handle.db.exec('COMMIT');
    } catch (error) {
      handle.db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    handle.close();
  }
  return path.join(dir, TODOS_SQLITE_FILE);
}

/**
 * Import + full verification of a data dir (typically a verified COPY of a real workspace) into a staging
 * directory outside it. Writes nothing into `dataDir` and never writes a marker, so it cannot switch a
 * backend. The staging directory is removed afterwards unless `keep` is set.
 *
 * @param {{ dataDir: string, datasetGeneration: string, stagingDir: string, keep?: boolean, minQuietMs?: number, now?: () => number }} options
 */
export function rehearseTodosMigration(options) {
  if (typeof options.datasetGeneration !== 'string' || !DATASET_GENERATION_PATTERN.test(options.datasetGeneration)) {
    refuse('todos_generation_invalid', 'A dataset generation is required');
  }
  const dataDir = path.resolve(options.dataDir);
  const staging = path.resolve(options.stagingDir);
  assertStagingOutsideData(staging, dataDir);
  if (lstatOrNull(staging)) refuse('todos_output_exists', 'The staging directory exists; nothing was overwritten');
  const source = readSourceManifest(dataDir, options);
  fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
  try {
    // A symlink swapped into the staging path between the check and mkdir must not redirect the writes.
    assertStagingOutsideData(staging, dataDir);
    if (!fs.lstatSync(staging).isDirectory()) refuse('todos_staging_inside_data', 'The staging path is not a plain directory');
    const store = importIntoNewStore(staging, options.datasetGeneration, source.docs);
    const verification = verifyTodosStoreAgainstDocs(store, source.docs);
    const again = readSourceManifest(dataDir, { ...options, minQuietMs: 0 });
    if (again.manifestHash !== source.manifestHash) refuse('todos_source_changed', 'The todos documents changed while the rehearsal ran');
    return { manifestHash: source.manifestHash, totals: source.totals, verification, store: options.keep ? store : null };
  } finally {
    if (!options.keep) fs.rmSync(staging, { recursive: true, force: true });
  }
}

/** Whether `child` is `parent` or lies below it (both absolute and normalized). */
function isWithin(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Physical location of a path that may not exist yet: the realpath of its nearest existing ancestor plus the
 * remaining (not yet created) segments. Symlinks anywhere in the existing part are resolved.
 *
 * @param {string} target absolute path
 */
function physicalPath(target) {
  const rest = [];
  let cur = target;
  for (;;) {
    if (lstatOrNull(cur)) return path.join(fs.realpathSync.native(cur), ...rest.reverse());
    const parent = path.dirname(cur);
    if (parent === cur) return target;
    rest.push(path.basename(cur));
    cur = parent;
  }
}

/**
 * Refuse a rehearsal staging directory that is, lexically OR physically (through a symlink in any existing
 * ancestor, or a symlinked data dir), the data dir or below it. Checked before anything is written.
 *
 * @param {string} staging absolute @param {string} dataDir absolute
 */
function assertStagingOutsideData(staging, dataDir) {
  const realData = physicalPath(dataDir);
  const realStaging = physicalPath(staging);
  for (const [s, d] of [[staging, dataDir], [realStaging, realData], [staging, realData], [realStaging, dataDir]]) {
    if (isWithin(s, d)) refuse('todos_staging_inside_data', 'The rehearsal staging directory must be outside the data dir');
  }
}

/**
 * Import into a new staging store, verify, publish and select the sqlite backend.
 *
 * @param {{ dataDir: string, datasetGeneration: string, confirmPlanHash: string, minQuietMs?: number, now?: () => number, afterImport?: () => void, beforePublish?: () => void }} options
 */
export function applyTodosMigration(options) {
  const dataDir = path.resolve(options.dataDir);
  const plan = planTodosMigration(options);
  if (options.confirmPlanHash !== plan.planHash) refuse('todos_plan_mismatch', 'The confirmed plan hash does not match the current sources; re-run the plan');
  const source = readSourceManifest(dataDir, options);
  const partial = path.join(dataDir, 'todos-migration.partial');
  discardOwnPartial(partial);
  fs.mkdirSync(partial, { mode: 0o700 });
  writeFileExclusiveDurable(path.join(partial, PARTIAL_MARKER_FILE), JSON.stringify({ tool: 'todos-migration', planHash: plan.planHash }));
  const stagedStore = importIntoNewStore(partial, options.datasetGeneration, source.docs);
  const verification = verifyTodosStoreAgainstDocs(stagedStore, source.docs);
  // The sources must be exactly what the plan hashed: a writer that ran meanwhile voids the migration.
  options.afterImport?.();
  const again = readSourceManifest(dataDir, { ...options, minQuietMs: 0 });
  if (again.manifestHash !== source.manifestHash) refuse('todos_source_changed', 'The todos documents changed while the migration ran; nothing was published');
  options.beforePublish?.();
  const target = path.join(dataDir, TODOS_SQLITE_FILE);
  if (lstatOrNull(target)) refuse('todos_store_exists', 'A todos store file appeared while the tool was running; nothing was overwritten');
  fs.renameSync(stagedStore, target);
  fsyncDirectory(dataDir);
  discardOwnPartial(partial);
  const marker = writeTodosBackendMarker(dataDir, {
    backend: 'sqlite', datasetGeneration: options.datasetGeneration, storeFile: TODOS_SQLITE_FILE,
    sourceManifestHash: source.manifestHash, importedDocsHash: verification.canonicalHash,
  }, { expectedRevision: 0 });
  // Legacy JSON stays as a read-only record of the pre-cutover state.
  for (const file of source.files) fs.chmodSync(path.join(dataDir, 'todos', `${file.key}.json`), 0o444);
  return { planHash: plan.planHash, manifestHash: source.manifestHash, totals: source.totals, verification, marker };
}

/**
 * Receipts and documents of a store: its "durable ACK" fingerprint.
 *
 * @param {string} dbPath
 */
export function readTodosStoreFingerprint(dbPath) {
  const db = openImmutableDatabase(dbPath);
  try {
    const ctx = { prepare: (sql) => db.prepare(sql) };
    const docs = {};
    for (const w of offlineHandlers.workspaces(ctx).workspaces) docs[w.workspaceKey] = offlineHandlers.exportDocument(ctx, { workspaceKey: w.workspaceKey });
    const receipts = db.prepare('SELECT dataset_generation, command_id, request_digest, result_json, created_at FROM command_receipts ORDER BY dataset_generation, command_id').all()
      .map((r) => ({ ...r }));
    const fence = Number(db.prepare('SELECT hwm FROM storage_fencing WHERE id = 1').get()?.hwm ?? 0);
    const binding = db.prepare('SELECT dataset_generation FROM storage_dataset_binding WHERE id = 1').get();
    return { docs, receipts, fence, datasetGeneration: binding ? String(binding.dataset_generation) : null, docsHash: canonicalDocsHash(docs), receiptsHash: sha256(canonicalText(receipts)) };
  } finally {
    db.close();
  }
}

/**
 * Write a fresh logical export of the SQLite store: legacy documents + `rollback-control/`.
 * The store file is hashed before and after; a change aborts (`todos_store_changed_during_export`).
 *
 * @param {{ dataDir: string, outDir: string, fsyncDirectory?: (dir: string) => void }} options `fsyncDirectory` is a test seam
 */
export function exportTodosRollback(options) {
  const dataDir = path.resolve(options.dataDir);
  const marker = readTodosBackendMarker(dataDir);
  if (marker.backend !== 'sqlite') refuse('todos_rollback_not_sqlite', 'Only a sqlite todos backend has anything to export');
  const dbPath = path.join(dataDir, marker.storeFile ?? TODOS_SQLITE_FILE);
  const out = path.resolve(options.outDir);
  if (lstatOrNull(out)) refuse('todos_output_exists', 'The output path exists; nothing was overwritten');
  const before = hashFile(dbPath);
  const fingerprint = readTodosStoreFingerprint(dbPath);
  const partial = `${out}.partial`;
  discardOwnPartial(partial);
  fs.mkdirSync(path.join(partial, 'todos'), { recursive: true, mode: 0o700 });
  writeFileExclusiveDurable(path.join(partial, PARTIAL_MARKER_FILE), JSON.stringify({ tool: 'todos-rollback' }));
  const files = [];
  for (const key of Object.keys(fingerprint.docs).sort()) {
    const text = JSON.stringify(fingerprint.docs[key]);
    writeFileExclusiveDurable(path.join(partial, 'todos', `${key}.json`), text);
    files.push({ key, sha256: sha256(text), bytes: Buffer.byteLength(text), items: fingerprint.docs[key].items.length });
  }
  // Externalized leafMaterial: the export carries the referenced closure so it is self-contained.
  const material = exportMaterialClosure(dataDir, fingerprint.docs, partial, options.fsyncDirectory);
  const control = path.join(partial, TODOS_ROLLBACK_CONTROL_DIR);
  fs.mkdirSync(control);
  writeFileExclusiveDurable(path.join(control, 'receipts.json'), JSON.stringify(fingerprint.receipts));
  const after = hashFile(dbPath);
  if (after.sha256 !== before.sha256) refuse('todos_store_changed_during_export', 'The store changed while it was exported; quiesce every writer and retry');
  const manifest = {
    schema: TODOS_ROLLBACK_SCHEMA, datasetGeneration: fingerprint.datasetGeneration, files,
    totals: { files: files.length, items: files.reduce((n, f) => n + f.items, 0) },
    docsHash: fingerprint.docsHash, receiptsHash: fingerprint.receiptsHash, receiptCount: fingerprint.receipts.length,
    fenceHighWater: fingerprint.fence, storeSha256: before.sha256, markerRevision: marker.revision,
    ...(material.length ? { material } : {}),
    plainLegacyBinaryCompatible: false,
    requiredControlActions: ['keep the sqlite store and receipts read-only', 'start only the sidecar-aware legacy runtime', 'do not point an older binary at these documents without the marker'],
  };
  writeFileExclusiveDurable(path.join(control, TODOS_ROLLBACK_MANIFEST_FILE), JSON.stringify(manifest, null, 2));
  fs.rmSync(path.join(partial, PARTIAL_MARKER_FILE));
  publishDirectory(partial, out);
  return { outDir: out, manifestHash: sha256(JSON.stringify(manifest, null, 2)), manifest };
}

/**
 * Distinct `{ hash, bytes }` referenced by `leafMaterial` references in the given documents.
 *
 * @param {Record<string, { items?: any[] }>} docs
 * @returns {Array<{ hash: string, bytes: number }>} sorted by hash
 */
function referencedMaterial(docs) {
  /** @type {Map<string, number>} */
  const found = new Map();
  for (const doc of Object.values(docs)) {
    for (const item of Array.isArray(doc?.items) ? doc.items : []) {
      if (isTodoMaterialRef(item?.leafMaterial)) found.set(refHash(item.leafMaterial), item.leafMaterial.bytes);
    }
  }
  return [...found].map(([hash, bytes]) => ({ hash, bytes })).sort((a, b) => (a.hash < b.hash ? -1 : 1));
}

/**
 * Copy the referenced closure from the live store into `<partial>/todo-material/<aa>/<hash>`, hashing each file.
 *
 * @param {string} dataDir
 * @param {Record<string, { items?: any[] }>} docs
 * @param {string} partial
 * @returns {Array<{ hash: string, bytes: number }>}
 */
function exportMaterialClosure(dataDir, docs, partial, syncDir = fsyncDirectory) {
  const wanted = referencedMaterial(docs);
  if (!wanted.length) return [];
  const store = getTodoMaterialStore(dataDir);
  for (const { hash, bytes } of wanted) {
    let data;
    try {
      data = fs.readFileSync(store.contentPath(hash));
    } catch {
      return refuse('todos_material_closure', 'A referenced leafMaterial file is missing from the live store', { hash });
    }
    if (sha256Hex(data) !== hash || data.length !== bytes) refuse('todos_material_closure', 'A referenced leafMaterial file is corrupt', { hash });
    const dir = path.join(partial, TODO_MATERIAL_DIR, hash.slice(0, 2));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileExclusiveDurable(path.join(dir, hash), data);
  }
  // Durably establish the new directory chain bottom-up: shard directories, then the material directory,
  // then the export root that holds its entry.
  const materialDir = path.join(partial, TODO_MATERIAL_DIR);
  for (const shard of [...new Set(wanted.map((m) => m.hash.slice(0, 2)))].sort()) syncDir(path.join(materialDir, shard));
  syncDir(materialDir);
  syncDir(partial);
  return wanted;
}

/**
 * Verify the material shipped inside an export: every reference in its documents resolves to a file in the
 * export, every file hashes to its name and the manifest list matches exactly.
 *
 * @param {string} dir export directory
 * @param {Record<string, any>} manifest
 * @param {Record<string, { items?: any[] }>} docs
 */
function verifyExportMaterial(dir, manifest, docs) {
  const wanted = referencedMaterial(docs);
  const listed = Array.isArray(manifest.material) ? manifest.material : [];
  if (JSON.stringify(wanted) !== JSON.stringify(listed.map((m) => ({ hash: m.hash, bytes: m.bytes })).sort((a, b) => (a.hash < b.hash ? -1 : 1)))) {
    refuse('todos_material_closure', 'The export documents reference leafMaterial files its manifest does not list');
  }
  for (const { hash, bytes } of listed) {
    let data;
    try {
      data = fs.readFileSync(path.join(dir, TODO_MATERIAL_DIR, hash.slice(0, 2), hash));
    } catch {
      return refuse('todos_material_closure', 'An export leafMaterial file is missing', { hash });
    }
    if (sha256Hex(data) !== hash || data.length !== bytes) refuse('todos_material_closure', 'An export leafMaterial file is corrupt', { hash });
  }
}

/** @param {string} dataDir @param {string} dir export directory @param {Array<{ hash: string }>} material @returns {any[]} refs holding pins */
function restoreExportMaterial(dataDir, dir, material) {
  const store = getTodoMaterialStore(dataDir);
  return material.map(({ hash }) => store.publishBuffer(fs.readFileSync(path.join(dir, TODO_MATERIAL_DIR, hash.slice(0, 2), hash)), hash));
}

/** @param {string} dir @returns {{ manifest: Record<string, any>, manifestHash: string }} */
function readExportManifest(dir) {
  const file = path.join(path.resolve(dir), TODOS_ROLLBACK_CONTROL_DIR, TODOS_ROLLBACK_MANIFEST_FILE);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return refuse('todos_rollback_source_stale', 'The directory is not a rollback export (no rollback-control manifest); an old JSON backup cannot be a rollback source once the sqlite backend accepted writes');
  }
  const manifest = JSON.parse(text);
  if (manifest.schema !== TODOS_ROLLBACK_SCHEMA) refuse('todos_rollback_source_invalid', 'Unknown rollback manifest schema');
  return { manifest, manifestHash: sha256(text) };
}

/**
 * Check the files of an export against its manifest (and optionally against the current store).
 *
 * @param {{ exportDir: string, dataDir?: string }} options
 */
export function verifyTodosRollbackExport(options) {
  const dir = path.resolve(options.exportDir);
  const { manifest, manifestHash } = readExportManifest(dir);
  const docs = {};
  for (const file of manifest.files) {
    const text = fs.readFileSync(path.join(dir, 'todos', `${file.key}.json`), 'utf8');
    if (sha256(text) !== file.sha256) refuse('todos_rollback_export_corrupt', 'An export document does not match its manifest hash', { key: file.key });
    docs[file.key] = JSON.parse(text);
  }
  let receipts;
  try {
    receipts = JSON.parse(fs.readFileSync(path.join(dir, TODOS_ROLLBACK_CONTROL_DIR, 'receipts.json'), 'utf8'));
  } catch {
    return refuse('todos_rollback_export_corrupt', 'The export sidecar receipts cannot be read');
  }
  if (sha256(canonicalText(receipts)) !== manifest.receiptsHash || receipts.length !== manifest.receiptCount) {
    refuse('todos_rollback_export_corrupt', 'The export receipts do not match the manifest');
  }
  const present = fs.readdirSync(path.join(dir, 'todos')).filter((n) => SOURCE_FILE_RE.test(n)).length;
  if (present !== manifest.files.length) refuse('todos_rollback_export_corrupt', 'The export holds documents the manifest does not list');
  if (canonicalDocsHash(docs) !== manifest.docsHash) refuse('todos_rollback_export_corrupt', 'The export documents do not match the canonical hash');
  verifyExportMaterial(dir, manifest, docs);
  if (options.dataDir) {
    const marker = readTodosBackendMarker(options.dataDir);
    if (marker.backend === 'sqlite') {
      const fp = readTodosStoreFingerprint(path.join(path.resolve(options.dataDir), marker.storeFile ?? TODOS_SQLITE_FILE));
      if (fp.docsHash !== manifest.docsHash || fp.receiptsHash !== manifest.receiptsHash || fp.fence !== manifest.fenceHighWater) {
        refuse('todos_rollback_export_stale', 'The store accepted writes after this export was made; export again');
      }
    }
  }
  return { manifestHash, manifest, totals: manifest.totals, receipts };
}

export const TODOS_ROLLBACK_STATE_FILE = 'todos-rollback-state.json';
export const TODOS_ROLLBACK_STATE_SCHEMA = 'cretli-todos-rollback-state-v1';

/** @param {string} dataDir @returns {string} */
export function rollbackStatePath(dataDir) {
  return path.join(path.resolve(dataDir), TODOS_ROLLBACK_STATE_FILE);
}

/**
 * Hash every live `todos/<key>.json`.
 *
 * @param {string} dataDir
 * @returns {Record<string, string>} key -> sha256
 */
export function hashLiveTodoFiles(dataDir) {
  const dir = path.join(path.resolve(dataDir), 'todos');
  /** @type {Record<string, string>} */
  const out = {};
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []) {
    if (SOURCE_FILE_RE.test(name)) out[name.slice(0, -5)] = sha256(fs.readFileSync(path.join(dir, name)));
  }
  return out;
}

/**
 * Committed state of the rollback legacy runtime: the manifest it started from, the live document
 * hashes, the fencing high-water mark and the receipt ledger (export receipts + later commands).
 *
 * @param {string} dataDir
 * @returns {Record<string, any>}
 */
export function readRollbackState(dataDir) {
  let state;
  try {
    state = JSON.parse(fs.readFileSync(rollbackStatePath(dataDir), 'utf8'));
  } catch {
    return refuse('todos_rollback_state_missing', 'The rollback runtime state file is missing or unreadable; fail closed');
  }
  if (!state || state.schema !== TODOS_ROLLBACK_STATE_SCHEMA || !Number.isSafeInteger(state.fence) || !state.files || !state.receipts) {
    refuse('todos_rollback_state_invalid', 'The rollback runtime state file is inconsistent');
  }
  return state;
}

/** @param {string} dataDir @param {Record<string, any>} state */
export function writeRollbackState(dataDir, state) {
  replaceOwnFileDurable(rollbackStatePath(dataDir), JSON.stringify(state));
}

/**
 * Is `sourceDir` an acceptable rollback source for the current dataDir?
 * Before any durable ACK of the sqlite backend the original JSON still equals the store; afterwards only a
 * fresh export does.
 *
 * @param {{ dataDir: string, sourceDir: string }} options sourceDir: a directory holding `todos/*.json`, or an export
 * @returns {{ acceptable: true, kind: 'original-json' | 'fresh-export' }}
 */
export function assertTodosRollbackSource(options) {
  const dataDir = path.resolve(options.dataDir);
  const marker = readTodosBackendMarker(dataDir);
  if (marker.backend !== 'sqlite') refuse('todos_rollback_not_sqlite', 'The sqlite backend is not selected');
  const fp = readTodosStoreFingerprint(path.join(dataDir, marker.storeFile ?? TODOS_SQLITE_FILE));
  const acked = fp.receipts.length > 0 || fp.docsHash !== marker.importedDocsHash;
  const hasManifest = lstatOrNull(path.join(path.resolve(options.sourceDir), TODOS_ROLLBACK_CONTROL_DIR, TODOS_ROLLBACK_MANIFEST_FILE));
  if (hasManifest) {
    verifyTodosRollbackExport({ exportDir: options.sourceDir, dataDir });
    return { acceptable: true, kind: 'fresh-export' };
  }
  if (acked) {
    refuse('todos_rollback_source_stale', 'The sqlite backend accepted durable writes; an old JSON backup would lose them. Export the store with the rollback tool.', { receipts: fp.receipts.length });
  }
  const manifest = readSourceManifest(options.sourceDir, { minQuietMs: 0 });
  if (manifest.manifestHash !== marker.sourceManifestHash) refuse('todos_rollback_source_stale', 'The JSON sources differ from the manifest recorded at the migration');
  return { acceptable: true, kind: 'original-json' };
}

/**
 * Replace the JSON documents with a verified export and select the sidecar-honouring legacy runtime.
 * The previous `todos/` directory is preserved next to it, never deleted.
 *
 * @param {{ dataDir: string, exportDir: string, now?: () => number }} options
 */
export function activateTodosRollback(options) {
  const dataDir = path.resolve(options.dataDir);
  const marker = readTodosBackendMarker(dataDir);
  if (marker.backend !== 'sqlite') refuse('todos_rollback_not_sqlite', 'The sqlite backend is not selected');
  const verified = verifyTodosRollbackExport({ exportDir: options.exportDir, dataDir });
  const exportDir = path.resolve(options.exportDir);
  const todosDir = path.join(dataDir, 'todos');
  const kept = `${todosDir}.pre-rollback-${(options.now ?? Date.now)()}`;
  // The exported closure was verified above; make it durable in the live store BEFORE any document is published.
  const restoredPins = restoreExportMaterial(dataDir, exportDir, verified.manifest.material || []);
  if (lstatOrNull(todosDir)) fs.renameSync(todosDir, kept);
  fs.mkdirSync(todosDir, { recursive: true });
  for (const file of verified.manifest.files) {
    replaceOwnFileDurable(path.join(todosDir, `${file.key}.json`), fs.readFileSync(path.join(exportDir, 'todos', `${file.key}.json`), 'utf8'));
  }
  /** @type {Record<string, { requestDigest: string, resultJson: string }>} */
  const receipts = {};
  for (const r of verified.receipts) receipts[`${r.dataset_generation}\u0000${r.command_id}`] = { requestDigest: r.request_digest, resultJson: r.result_json };
  // The sidecar becomes live state BEFORE the marker is published: a runtime never starts without it.
  writeRollbackState(dataDir, {
    schema: TODOS_ROLLBACK_STATE_SCHEMA, manifestHash: verified.manifestHash, datasetGeneration: marker.datasetGeneration,
    fence: verified.manifest.fenceHighWater, files: hashLiveTodoFiles(dataDir), receipts,
  });
  const next = writeTodosBackendMarker(dataDir, {
    backend: 'legacy-rollback', exportManifestHash: verified.manifestHash, exportDir, datasetGeneration: marker.datasetGeneration,
  }, { expectedRevision: marker.revision });
  const materialStore = getTodoMaterialStore(dataDir);
  for (const ref of restoredPins) {
    try { materialStore.consumePin(ref); } catch { /* an expired pin only means the lease ran out; the documents now reference the file */ }
  }
  return { marker: next, preservedDirectory: kept, manifestHash: verified.manifestHash };
}

/**
 * Startup check of the `legacy-rollback` marker: the export it pins must verify (manifest hash,
 * documents, receipts), the runtime state must belong to that manifest, and every live document must
 * hash exactly as the last committed state recorded. Anything else fails closed.
 *
 * @param {string} dataDir
 * @param {{ exportManifestHash: string | null, exportDir: string | null }} marker
 * @returns {Record<string, any>} the runtime state
 */
export function assertRollbackExportMatchesMarker(dataDir, marker) {
  const verified = verifyTodosRollbackExport({ exportDir: /** @type {string} */ (marker.exportDir) });
  if (verified.manifestHash !== marker.exportManifestHash) refuse('todos_rollback_export_mismatch', 'The rollback export does not match the manifest hash pinned by the marker');
  const state = readRollbackState(dataDir);
  if (state.manifestHash !== marker.exportManifestHash) refuse('todos_rollback_state_invalid', 'The rollback runtime state belongs to another export');
  if (state.fence < verified.manifest.fenceHighWater) refuse('todos_rollback_state_invalid', 'The fencing high-water mark went backwards');
  const live = hashLiveTodoFiles(dataDir);
  const keys = new Set([...Object.keys(live), ...Object.keys(state.files)]);
  for (const key of keys) {
    if (live[key] === undefined) refuse('todos_rollback_export_mismatch', 'A rollback document is missing from todos/', { key });
    if (live[key] !== state.files[key]) refuse('todos_rollback_export_mismatch', 'A live todos document differs from the last committed rollback state', { key });
  }
  return state;
}

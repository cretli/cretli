/**
 * Phase 2b: JSON -> SQLite importer (rows, blobs, order_key, counters, FTS5, todo_material_ref, idempotency),
 * logical export round trip, integration-state invariance, the export hash comparator, and the server-side
 * service that opens the marker-selected backend fail-closed (lib/persist/todos-runtime.js).
 *
 * Everything runs in temporary data dirs with a programmatically generated fixture; nothing reads `data/`.
 */
import './helpers/isolated-data-dir.js';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
  applyTodosMigration, canonicalDocsHash, exportTodosRollback, logicalExportHash, planTodosMigration, readTodosStoreFingerprint,
  rehearseTodosMigration, verifyTodosStoreAgainstDocs,
} from '../lib/storage/todos-migration.js';
import { TODOS_BACKEND_MARKER_FILE, TODOS_SQLITE_FILE } from '../lib/persist/todos-backend-marker.js';
import { closeTodosService, openTodosService, resetTodosServiceForTests } from '../lib/persist/todos-runtime.js';
import { getTodo, setTodosBackend, updateTodo } from '../lib/persist/todos-store.js';
import { workspaceKeyFromCwd } from '../lib/persist/todos-persist.js';
import { renumberTodoSiblings, synchronizeTodoParentStatuses } from '../lib/todo-tree.js';
import { attachTodoIntegrationReadModels } from '../lib/todo-integration-read.js';
import { fingerprintTodoTreeV2, rowCommandHandlers, rowQueryHandlers, TREE_FINGERPRINT_V2_FIELD } from '../lib/storage/todos-rows.js';
import { fingerprintTodoMaterial, fingerprintTodoTree } from '../lib/todo-integration-proof.js';
import { getTodoMaterialStore } from '../lib/todo-material-store.js';

const SCRIPT = fileURLToPath(new URL('../scripts/migrate-todos-to-sqlite.js', import.meta.url));
const GENERATION = 'todos-gen-2b';
const STATUSES = ['idea', 'ready', 'doing', 'done', 'deferred'];
const REVIEW = ['none', 'pending', 'passed', 'failed', 'manual', 'stale'];
const stamp = (n) => new Date(Date.UTC(2026, 0, 1) + n * 60_000).toISOString();
const hex = (s) => createHash('sha256').update(s).digest('hex');

/** Deterministic PRNG (mulberry32). @param {number} seed */
function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (n) => Math.floor(next() * n), pick: (arr) => arr[Math.floor(next() * arr.length)], chance: (p) => next() < p };
}

/**
 * One workspace document shaped like a legacy-saved one (siblings renumbered, parent statuses rolled up):
 * nested trees up to depth 4, all statuses, plans, changelogs, reviews, chat links, unknown fields,
 * externalized `leafMaterial` references, follow-up chains, every integration record variant and an
 * idempotency map.
 *
 * @param {{ dataDir: string, prefix: string, count: number, seed: number, bodyBytes: number }} o
 */
function buildDocument(o) {
  const r = rng(o.seed);
  const material = getTodoMaterialStore(o.dataDir);
  /** @type {Array<Record<string, any>>} */
  const items = [];
  const depth = new Map();
  for (let i = 0; i < o.count; i += 1) {
    const id = `${o.prefix}-${String(i).padStart(5, '0')}-${hex(`${o.prefix}${i}`).slice(0, 8)}`;
    const candidates = items.slice(-40).filter((it) => depth.get(it.id) < 4);
    const parent = i < 5 || r.chance(0.15) || !candidates.length ? null : r.pick(candidates);
    depth.set(id, parent ? depth.get(parent.id) + 1 : 1);
    const item = {
      id, title: `Task ${i} ${r.pick(['alpha', 'beta', 'gamma', 'delta'])}`, status: r.pick(STATUSES),
      ...(parent ? { parentId: parent.id } : {}), siblingIndex: r.int(1000),
      createdAt: stamp(i), updatedAt: stamp(i + 1),
      body: `Body ${i}.\n\n## Leaf scope\n- \`lib/m${i % 7}.js\`\n\n${'lorem ipsum '.repeat(Math.ceil(o.bodyBytes / 12))}`,
    };
    if (r.chance(0.5)) item.plan = { markdown: `# Plan ${i}\n${'step\n'.repeat(r.int(200))}`, updatedAt: stamp(i), markdownUpdatedAt: stamp(i) };
    if (r.chance(0.4)) item.changelog = Array.from({ length: 1 + r.int(5) }, (_, k) => ({ kind: 'note', text: `entry ${k}`, at: stamp(i + k) }));
    if (r.chance(0.5)) item.review = { code: { state: r.pick(REVIEW) }, ...(r.chance(0.5) ? { plan: { state: r.pick(REVIEW) } } : {}) };
    if (r.chance(0.3)) item.linkedChatIds = [`chat-${i}`, `chat-${i + 1}`];
    if (r.chance(0.2)) item.chatId = `chat-main-${i}`;
    if (r.chance(0.1)) item.runMode = 'parallel';
    if (r.chance(0.05)) item.nonBlocking = true;
    if (r.chance(0.2)) item.futureField = { preserved: true, n: i };
    if (r.chance(0.03)) {
      const ref = material.publish({ diff: `material ${o.prefix} ${i}`, files: [`lib/m${i}.js`] });
      material.consumePin(ref);
      item.leafMaterial = ref;
    }
    items.push(item);
  }
  // Legacy save-path normalization, so the stored document is what the legacy server would have written.
  renumberTodoSiblings(items);
  synchronizeTodoParentStatuses(items);
  const hasChild = new Set(items.map((i) => i.parentId).filter(Boolean));
  const doneLeaves = items.filter((i) => i.status === 'done' && !hasChild.has(i.id));
  for (const item of items) {
    const kind = r.int(7);
    if (kind === 1) item.integration = { state: 'ready' };
    else if (kind === 2) item.integration = { state: 'rejected' };
    else if (kind === 3) item.integration = { state: 'unconfirmed', reason: 'integration_conflict: x' };
    else if (kind === 4) item.integration = { changeScope: 'none', noCodeMaterialFingerprint: fingerprintTodoMaterial(item), state: 'unconfirmed' };
    else if (kind >= 5) {
      item.integration = {
        state: 'integrated', materialRevision: 'm',
        evidence: {
          targetBranch: r.pick(['main', 'main', 'dev']), targetCommit: 'c', sourceCommit: 's', materialRevision: 'm', source: 'manual',
          confirmedAt: 't', changeRef: 'r', todoMaterialFingerprint: fingerprintTodoMaterial(item), branchVerified: true, changeAttested: true,
        },
      };
    }
  }
  // Follow-up chains: a later done leaf names an earlier done leaf as its source.
  for (let k = 1; k < doneLeaves.length; k += 9) doneLeaves[k].sourceTodoId = doneLeaves[k - 1].id;
  // Whole-tree proofs (v1 fingerprints, as the legacy server writes them): alternately current and stale.
  const containers = items.filter((i) => hasChild.has(i.id));
  containers.filter((_, k) => k % 15 === 0).forEach((item, k) => {
    item.integration = treeIntegration(item, k % 2 === 0 ? fingerprintTodoTree(items, item.id) : 'stale-v1-fingerprint');
  });
  const idempotency = {};
  items.slice(0, Math.min(300, items.length)).forEach((it, k) => { idempotency[`key-${o.prefix}-${k}`] = { hash: hex(`args${k}`), todoId: it.id }; });
  return { version: 3, updatedAt: stamp(o.count + 10), futureDocField: { keep: o.prefix }, items, idempotency };
}

/** Integration record with a tree-scope proof carrying the given v1 fingerprint. */
function treeIntegration(item, treeMaterialFingerprint) {
  return {
    state: 'integrated', materialRevision: 'tree-revision',
    evidence: {
      targetBranch: 'main', targetCommit: 'commit', sourceCommit: 'source', materialRevision: 'tree-revision',
      source: 'manual', confirmedAt: stamp(5), changeRef: 'tree proof', todoMaterialFingerprint: fingerprintTodoMaterial(item),
      branchVerified: true, changeAttested: true, scope: 'tree', treeMaterialFingerprint,
    },
  };
}

/** Plain item for the small hand-built trees. */
const node = (id, extra = {}) => ({ id, title: id, status: 'done', createdAt: stamp(1), updatedAt: stamp(2), body: `body ${id}`, ...extra });

/** Stored row evidence of one item. @param {any} db @param {string} ws @param {string} id */
function storedEvidence(db, ws, id) {
  const blob = db.prepare("SELECT content FROM todo_blob WHERE ws = ? AND id = ? AND kind = 'integration'").get(ws, id);
  return blob ? JSON.parse(blob.content).evidence : null;
}

/** Rehearse-import `docs` into a kept staging store; returns the result and the store path. */
function stagedImport(docs, name) {
  const dataDir = mkTmp(name);
  writeDocs(dataDir, docs);
  const result = rehearseTodosMigration({ dataDir, datasetGeneration: GENERATION, stagingDir: path.join(mkTmp(`${name}-stage`), 'store'), keep: true, minQuietMs: 0 });
  return { dataDir, result, store: /** @type {string} */ (result.store) };
}

/** @param {string} dataDir @param {Record<string, any>} docs */
function writeDocs(dataDir, docs) {
  fs.mkdirSync(path.join(dataDir, 'todos'), { recursive: true });
  for (const [key, doc] of Object.entries(docs)) fs.writeFileSync(path.join(dataDir, 'todos', `${key}.json`), JSON.stringify(doc));
}

/** sha256 of every file under `dir` (relative path -> hash). @param {string} dir */
function hashTree(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    }
  };
  walk(dir);
  return out;
}

/** Per-item integration read model state/detail. @param {Record<string, any>} docs */
function integrationStates(docs) {
  const out = {};
  for (const key of Object.keys(docs).sort()) {
    for (const i of attachTodoIntegrationReadModels(structuredClone(docs[key].items))) out[`${key}/${i.id}`] = `${i.integrationSummary.state}|${i.integrationSummary.detail ?? ''}`;
  }
  return out;
}

const tmpRoots = [];
const mkTmp = (name) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`)); tmpRoots.push(d); return d; };
after(() => { for (const d of tmpRoots) fs.rmSync(d, { recursive: true, force: true }); });

describe('importer on a large synthetic workspace copy (18-32 MB)', () => {
  /** @type {string} */ let dataDir;
  /** @type {Record<string, any>} */ let docs;
  let sourceBytes = 0;
  before(() => {
    dataDir = mkTmp('todos-mig-large');
    docs = {
      [hex('ws-big')]: buildDocument({ dataDir, prefix: 'big', count: 2300, seed: 7, bodyBytes: 8000 }),
      [hex('ws-small')]: buildDocument({ dataDir, prefix: 'small', count: 150, seed: 11, bodyBytes: 300 }),
      [hex('ws-empty')]: { version: 3, updatedAt: stamp(0), items: [], idempotency: {} },
    };
    writeDocs(dataDir, docs);
    sourceBytes = Object.keys(docs).reduce((n, k) => n + fs.statSync(path.join(dataDir, 'todos', `${k}.json`)).size, 0);
  });

  it('fixture is in the 18-32 MB band of a real workspace', () => {
    assert.ok(sourceBytes >= 18 * 1024 * 1024 && sourceBytes <= 32 * 1024 * 1024, `fixture bytes ${sourceBytes}`);
  });

  it('import + round-trip export: identical hashes, per-status counts, 0 integration-state changes', () => {
    const before = hashTree(dataDir);
    const plan = planTodosMigration({ dataDir, datasetGeneration: GENERATION, minQuietMs: 0 });
    const applied = applyTodosMigration({ dataDir, datasetGeneration: GENERATION, minQuietMs: 0, confirmPlanHash: plan.planHash });
    const rows = applied.verification.rows;
    // Document tables and row tables both reproduce the source exactly.
    assert.equal(applied.verification.canonicalHash, canonicalDocsHash(docs));
    assert.equal(rows.rowsHash, rows.sourceHash);
    assert.equal(rows.rowsHash, canonicalDocsHash(Object.fromEntries(Object.entries(docs).map(([k, d]) => [k, { items: d.items }]))));
    assert.equal(rows.siblingIndexNormalized, 0, 'a legacy-saved document needs no sibling renumbering');
    assert.equal(rows.danglingParentCleared, 0);
    assert.equal(rows.containerStatusDrift, 0);
    assert.equal(rows.items, 2450);
    // Per-status counts from the maintained counters equal the source.
    const want = {};
    for (const d of Object.values(docs)) for (const i of d.items) want[i.status] = (want[i.status] ?? 0) + 1;
    assert.deepEqual(rows.statusCounts, want);
    assert.equal(rows.integrationChecked, 2450);
    assert.equal(rows.integrationChanges, 0);
    // Fingerprint v1 -> v2: every v1-valid tree proof was re-stamped, every stale one was left unstamped.
    const treeItems = Object.values(docs).flatMap((d) => d.items).filter((i) => i.integration?.evidence?.scope === 'tree');
    const validV1 = Object.values(docs).flatMap((d) => d.items.filter((i) => i.integration?.evidence?.scope === 'tree'
      && i.integration.evidence.treeMaterialFingerprint === fingerprintTodoTree(d.items, i.id)));
    assert.ok(validV1.length > 0 && validV1.length < treeItems.length, `valid ${validV1.length} of ${treeItems.length}`);
    assert.equal(rows.treeProofsChecked, treeItems.length);
    assert.equal(rows.treeProofsConverted, validV1.length);
    assert.equal(rows.treeProofsStale, treeItems.length - validV1.length);

    assert.equal(rows.fts, 2450);
    const refs = Object.values(docs).flatMap((d) => d.items).filter((i) => i.leafMaterial).length;
    assert.ok(refs > 0);
    assert.equal(rows.materialRefs, refs);
    assert.equal(rows.idempotency, 300 + 150);
    // The source documents are untouched (only made read-only); the store and marker were added.
    const afterTree = hashTree(dataDir);
    for (const [file, h] of Object.entries(before)) assert.equal(afterTree[file], h, `${file} unchanged`);
    assert.ok(afterTree[TODOS_SQLITE_FILE] && afterTree[TODOS_BACKEND_MARKER_FILE]);

    // Round trip: the logical export of the store is byte-identical to the source documents.
    const exported = exportTodosRollback({ dataDir, outDir: path.join(mkTmp('todos-mig-export'), 'out') });
    for (const file of exported.manifest.files) {
      assert.equal(file.sha256, plan.files.find((f) => f.key === file.key).sha256, `export of ${file.key} is byte-identical`);
    }
    const fp = readTodosStoreFingerprint(path.join(dataDir, TODOS_SQLITE_FILE));
    assert.equal(fp.docsHash, canonicalDocsHash(docs));
    // Integration read model (v1 fingerprints) over the exported documents: 0 state changes.
    assert.deepEqual(integrationStates(fp.docs), integrationStates(docs));
    // Last: a direct read connection may leave WAL side files, which the offline tools above refuse.
    const storeDb = new DatabaseSync(path.join(dataDir, TODOS_SQLITE_FILE), { readOnly: true });
    try {
      const stamped = storeDb.prepare("SELECT count(*) AS n FROM todo_blob WHERE kind = 'integration' AND json_extract(content, '$.evidence.fingerprintVersion') = 2").get().n;
      assert.equal(Number(stamped), validV1.length);
    } finally { storeDb.close(); }
  });
});

describe('SQLite integration read model parity for tree proofs', () => {
  it('covers descendants with a current ancestor tree proof and preserves the proof root aggregate', () => {
    const dataDir = mkTmp('todos-mig-tree-proof');
    const key = hex('ws-tree-proof');
    const doc = buildDocument({ dataDir, prefix: 'tree', count: 2, seed: 19, bodyBytes: 120 });
    const [root, child] = doc.items;
    delete root.parentId;
    child.parentId = root.id;
    root.integration = {
      state: 'unconfirmed', materialRevision: 'tree-revision',
      evidence: {
        targetBranch: 'main', targetCommit: 'commit', sourceCommit: 'source', materialRevision: 'tree-revision',
        source: 'manual', confirmedAt: stamp(5), changeRef: 'tree proof', todoMaterialFingerprint: fingerprintTodoMaterial(root),
        branchVerified: true, changeAttested: true, scope: 'tree',
        treeMaterialFingerprint: fingerprintTodoTree(doc.items, root.id),
      },
    };
    const docs = { [key]: doc };
    writeDocs(dataDir, docs);
    const plan = planTodosMigration({ dataDir, datasetGeneration: GENERATION, minQuietMs: 0 });
    const applied = applyTodosMigration({ dataDir, datasetGeneration: GENERATION, minQuietMs: 0, confirmPlanHash: plan.planHash });
    assert.equal(applied.verification.rows.integrationChanges, 0);

    const db = new DatabaseSync(path.join(dataDir, TODOS_SQLITE_FILE), { readOnly: true });
    try {
      const ctx = { prepare: (sql) => db.prepare(sql) };
      const childSummary = rowQueryHandlers.detail(ctx, { ws: key, id: child.id }).integration;
      assert.equal(childSummary.state, 'integrated');
      assert.equal(childSummary.detail, '');
      assert.equal(childSummary.coveredByTreeId, root.id);
      const rootSummary = rowQueryHandlers.detail(ctx, { ws: key, id: root.id }).integration;
      assert.deepEqual(rootSummary.aggregate, { confirmed: 1, required: 1 });
    } finally {
      db.close();
    }
  });
});

describe('fingerprint v1 -> v2 migration of tree proofs', () => {
  it('converts a v1-valid proof to v2, leaves a stale one unstamped, and the v2 proof alone decides afterwards', () => {
    const ws = hex('ws-fp-v2');
    const items = [
      node('r'), node('a', { parentId: 'r' }), node('b', { parentId: 'r' }),
      node('q'), node('q1', { parentId: 'q' }),
    ];
    const [r, , , q] = items;
    r.integration = treeIntegration(r, fingerprintTodoTree(items, 'r'));
    q.integration = treeIntegration(q, 'stale-v1-fingerprint');
    const doc = { version: 3, updatedAt: stamp(9), items, idempotency: {} };
    const { result, store } = stagedImport({ [ws]: doc }, 'todos-fp-v2');
    const rows = result.verification.rows;
    assert.equal(rows.integrationChanges, 0);
    assert.deepEqual([rows.treeProofsChecked, rows.treeProofsConverted, rows.treeProofsStale], [2, 1, 1]);
    // The export (legacy document shape) still equals the source: the stamp is row-engine state.
    assert.equal(rows.rowsHash, rows.sourceHash);

    const db = new DatabaseSync(store);
    const ctx = { prepare: (sql) => db.prepare(sql) };
    const detail = (id) => rowQueryHandlers.detail(ctx, { ws, id }).integration;
    const patch = (id, set, unset) => rowCommandHandlers.patch(ctx, { ws, id, now: stamp(100), set, unset });
    try {
      const rEvidence = storedEvidence(db, ws, 'r');
      assert.equal(rEvidence.fingerprintVersion, 2);
      assert.equal(rEvidence[TREE_FINGERPRINT_V2_FIELD], fingerprintTodoTreeV2(items, 'r'));
      assert.equal(rEvidence.treeMaterialFingerprint, r.integration.evidence.treeMaterialFingerprint, 'legacy value kept for rollback readers');
      const qEvidence = storedEvidence(db, ws, 'q');
      assert.equal('fingerprintVersion' in qEvidence, false);
      assert.equal(TREE_FINGERPRINT_V2_FIELD in qEvidence, false);
      assert.equal(detail('a').coveredByTreeId, 'r');
      assert.equal(detail('q1').state, 'unconfirmed');

      // A cosmetic edit keeps the proof; a material edit invalidates it; reverting the material restores it.
      patch('a', { title: 'renamed' });
      assert.equal(detail('a').coveredByTreeId, 'r');
      patch('b', { body: 'changed material' });
      assert.equal(detail('a').state, 'unconfirmed');
      assert.equal(detail('a').coveredByTreeId, undefined);
      patch('b', { body: 'body b' });
      assert.equal(detail('a').coveredByTreeId, 'r');
      // Tree identity: moving a node out of the proven tree invalidates the proof, moving it back restores it.
      patch('b', { parentId: '' });
      assert.equal(detail('a').coveredByTreeId, undefined);
      patch('b', { parentId: 'r' });
      assert.equal(detail('a').coveredByTreeId, 'r');

      // The v2 fingerprint is authoritative for a stamped proof: a wrong v2 value with an intact v1 is stale.
      const blob = JSON.parse(db.prepare("SELECT content FROM todo_blob WHERE ws = ? AND id = 'r' AND kind = 'integration'").get(ws).content);
      blob.evidence[TREE_FINGERPRINT_V2_FIELD] = '0'.repeat(64);
      db.prepare("UPDATE todo_blob SET content = ? WHERE ws = ? AND id = 'r' AND kind = 'integration'").run(JSON.stringify(blob), ws);
      assert.equal(blob.evidence.treeMaterialFingerprint, fingerprintTodoTree(items, 'r'), 'v1 alone would still be valid');
      assert.equal(detail('a').coveredByTreeId, undefined);
    } finally {
      db.close();
    }
  });

  it('v2 fingerprint binds node identity, edges and material', () => {
    const base = [node('r'), node('a', { parentId: 'r' }), node('b', { parentId: 'r' }), node('c', { parentId: 'a' })];
    const fp = fingerprintTodoTreeV2(base, 'r');
    assert.match(fp, /^[0-9a-f]{64}$/);
    assert.notEqual(fp, fingerprintTodoTree(base, 'r'), 'v2 is a different, domain-separated hash');
    assert.equal(fingerprintTodoTreeV2([...base].reverse(), 'r'), fp, 'child order does not matter');
    const variants = {
      material: base.map((i) => (i.id === 'c' ? { ...i, body: 'x' } : i)),
      replacedId: base.map((i) => (i.id === 'b' ? { ...i, id: 'b2' } : i)),
      reparented: base.map((i) => (i.id === 'c' ? { ...i, parentId: 'b' } : i)),
      removed: base.filter((i) => i.id !== 'c'),
      added: [...base, node('d', { parentId: 'b' })],
    };
    for (const [name, list] of Object.entries(variants)) assert.notEqual(fingerprintTodoTreeV2(list, 'r'), fp, name);
    assert.equal(fingerprintTodoTreeV2(variants.material.map((i) => (i.id === 'c' ? { ...i, body: 'body c' } : i)), 'r'), fp);
    assert.equal(fingerprintTodoTreeV2(base, 'missing'), '');
  });

  it('a v2 stamp in the source is never trusted: the import fails closed', () => {
    const ws = hex('ws-fp-forged');
    const items = [node('r'), node('a', { parentId: 'r' })];
    items[0].integration = treeIntegration(items[0], 'stale-v1-fingerprint');
    Object.assign(items[0].integration.evidence, { fingerprintVersion: 2, [TREE_FINGERPRINT_V2_FIELD]: fingerprintTodoTreeV2(items, 'r') });
    const dataDir = mkTmp('todos-fp-forged');
    writeDocs(dataDir, { [ws]: { version: 3, updatedAt: stamp(9), items, idempotency: {} } });
    assert.throws(() => rehearseTodosMigration({ dataDir, datasetGeneration: GENERATION, stagingDir: path.join(mkTmp('todos-fp-forged-stage'), 'store'), minQuietMs: 0 }),
      (e) => e.code === 'todos_verify_rows_items');
  });
});

describe('follow-up under a proven ancestor settles its source outside the covered tree', () => {
  it('matches the legacy read model on import and after proof/material changes', () => {
    const ws = hex('ws-covered-follow');
    // r (tree proof) > c (done leaf, follow-up of s, no own evidence); s is a done leaf outside the tree.
    const items = [node('r'), node('c', { parentId: 'r', sourceTodoId: 's' }), node('s')];
    items[0].integration = treeIntegration(items[0], fingerprintTodoTree(items, 'r'));
    const legacy = (list) => Object.fromEntries(attachTodoIntegrationReadModels(structuredClone(list)).map((i) => [i.id, i.integrationSummary.state]));
    assert.deepEqual(legacy(items), { r: 'integrated', c: 'integrated', s: 'integrated' }, 'reference: s integrated via covered c');

    const { result, store } = stagedImport({ [ws]: { version: 3, updatedAt: stamp(9), items, idempotency: {} } }, 'todos-covered-follow');
    assert.equal(result.verification.rows.integrationChanges, 0, 'the valid import is accepted');
    const db = new DatabaseSync(store);
    const ctx = { prepare: (sql) => db.prepare(sql) };
    const detail = (id) => rowQueryHandlers.detail(ctx, { ws, id }).integration;
    const patch = (id, set, unset) => rowCommandHandlers.patch(ctx, { ws, id, now: stamp(100), set, unset });
    try {
      assert.equal(detail('c').coveredByTreeId, 'r');
      assert.equal(detail('s').state, 'integrated');
      assert.deepEqual(detail('s').integratedVia, ['c']);

      // Material change inside the proven tree: proof stale -> c unconfirmed -> s unconfirmed, as the reference.
      patch('c', { body: 'changed' });
      assert.equal(legacy(items.map((i) => (i.id === 'c' ? { ...i, body: 'changed' } : i))).s, 'unconfirmed');
      assert.equal(detail('c').state, 'unconfirmed');
      assert.equal(detail('s').state, 'unconfirmed');
      // Reverting the material makes the v2 proof current again and re-settles s.
      patch('c', { body: 'body c' });
      assert.equal(detail('s').state, 'integrated');
      // Removing the proof from the root re-settles s as well.
      patch('r', {}, ['integration']);
      assert.equal(legacy(items.map((i) => (i.id === 'r' ? { ...i, integration: undefined } : i))).s, 'unconfirmed');
      assert.equal(detail('s').state, 'unconfirmed');
    } finally {
      db.close();
    }
  });
});

describe('rehearsal, verifier refusals and the CLI', () => {
  /** @type {string} */ let dataDir;
  /** @type {Record<string, any>} */ let docs;
  before(() => {
    dataDir = mkTmp('todos-mig-small');
    docs = { [hex('ws-r1')]: buildDocument({ dataDir, prefix: 'r1', count: 120, seed: 3, bodyBytes: 200 }) };
    writeDocs(dataDir, docs);
  });

  it('rehearsal writes nothing into the data dir, never writes a marker and removes its staging store', () => {
    const before = hashTree(dataDir);
    const staging = path.join(mkTmp('todos-mig-stage'), 'store');
    const result = rehearseTodosMigration({ dataDir, datasetGeneration: GENERATION, stagingDir: staging, minQuietMs: 0 });
    assert.equal(result.verification.rows.integrationChanges, 0);
    assert.equal(result.verification.rows.rowsHash, result.verification.rows.sourceHash);
    assert.deepEqual(hashTree(dataDir), before);
    assert.equal(fs.existsSync(staging), false);
    assert.throws(() => rehearseTodosMigration({ dataDir, datasetGeneration: GENERATION, stagingDir: path.join(dataDir, 'stage'), minQuietMs: 0 }),
      (e) => e.code === 'todos_staging_inside_data');
  });

  it('rehearsal refuses a staging path that reaches the data dir through a symlink, before any write', () => {
    const before = hashTree(dataDir);
    const outside = mkTmp('todos-mig-symlink');
    fs.symlinkSync(dataDir, path.join(outside, 'to-data'), 'dir');
    fs.symlinkSync(path.join(dataDir, 'todos'), path.join(outside, 'to-todos'), 'dir');
    const aliasData = path.join(mkTmp('todos-mig-alias'), 'data');
    fs.symlinkSync(dataDir, aliasData, 'dir');
    const attempts = [
      { dataDir, stagingDir: path.join(outside, 'to-data', 'stage') },
      { dataDir, stagingDir: path.join(outside, 'to-todos', 'deep', 'stage') },
      { dataDir, stagingDir: path.join(outside, 'to-data') },
      // The data dir named through a symlink, the staging dir given physically inside it.
      { dataDir: aliasData, stagingDir: path.join(dataDir, 'stage2') },
    ];
    for (const a of attempts) {
      assert.throws(() => rehearseTodosMigration({ ...a, datasetGeneration: GENERATION, minQuietMs: 0 }), (e) => e.code === 'todos_staging_inside_data', a.stagingDir);
    }
    assert.deepEqual(hashTree(dataDir), before, 'nothing was written into the data dir');
    assert.equal(fs.existsSync(path.join(dataDir, 'stage')) || fs.existsSync(path.join(dataDir, 'stage2')) || fs.existsSync(path.join(dataDir, 'todos', 'deep')), false);
    // A symlinked ancestor that resolves OUTSIDE the data dir is accepted.
    const link = path.join(mkTmp('todos-mig-linkout'), 'to-out');
    fs.symlinkSync(mkTmp('todos-mig-realout'), link, 'dir');
    const ok = rehearseTodosMigration({ dataDir, datasetGeneration: GENERATION, stagingDir: path.join(link, 'store'), minQuietMs: 0 });
    assert.equal(ok.verification.rows.integrationChanges, 0);
  });

  it('the verifier refuses counter drift, missing FTS entries, a changed item and a lost material reference', () => {
    const cases = [
      ['todos_verify_rows_status_counts', "UPDATE workspace_counts SET n = n + 1 WHERE dim = 'status' AND key = (SELECT min(key) FROM workspace_counts WHERE dim = 'status')"],
      ['todos_verify_rows_drift', "UPDATE workspace_counts SET n = n + 1 WHERE dim = 'review_code'"],
      ['todos_verify_rows_fts', 'DELETE FROM todo_fts WHERE rowid = (SELECT min(rid) FROM todo)'],
      ['todos_verify_rows_material', 'DELETE FROM todo_material_ref'],
      ['todos_verify_rows_idempotency', 'DELETE FROM todo_idempotency WHERE rowid IN (SELECT rowid FROM todo_idempotency LIMIT 1)'],
    ];
    const withRef = docs[hex('ws-r1')].items.some((i) => i.leafMaterial);
    for (const [code, sql] of cases) {
      if (code === 'todos_verify_rows_material' && !withRef) continue;
      const staging = path.join(mkTmp('todos-mig-tamper'), 'store');
      const { store } = rehearseTodosMigration({ dataDir, datasetGeneration: GENERATION, stagingDir: staging, keep: true, minQuietMs: 0 });
      const db = new DatabaseSync(/** @type {string} */ (store));
      try { db.exec(sql.replace('rowid IN (SELECT rowid FROM todo_idempotency LIMIT 1)', 'key = (SELECT min(key) FROM todo_idempotency)')); } finally { db.close(); }
      assert.throws(() => verifyTodosStoreAgainstDocs(/** @type {string} */ (store), docs), (e) => e.code === code, code);
    }
    // A changed item blob is caught by the row export comparison.
    const staging = path.join(mkTmp('todos-mig-tamper'), 'store');
    const { store } = rehearseTodosMigration({ dataDir, datasetGeneration: GENERATION, stagingDir: staging, keep: true, minQuietMs: 0 });
    const db = new DatabaseSync(/** @type {string} */ (store));
    try {
      const row = db.prepare("SELECT ws, id, content FROM todo_blob WHERE kind = 'body' ORDER BY id LIMIT 1").get();
      db.prepare("UPDATE todo_blob SET content = ? WHERE ws = ? AND id = ? AND kind = 'body'").run(JSON.stringify('tampered'), row.ws, row.id);
    } finally { db.close(); }
    assert.throws(() => verifyTodosStoreAgainstDocs(/** @type {string} */ (store), docs), (e) => e.code === 'todos_verify_rows_items');
  });

  it('CLI rehearse prints the verification; --apply on the live data dir is refused without --phase4-cutover', () => {
    const rehearse = spawnSync(process.execPath, [SCRIPT, 'rehearse', '--data-dir', dataDir, '--dataset-generation', GENERATION, '--min-quiet-ms', '0'], { encoding: 'utf8' });
    assert.equal(rehearse.status, 0, rehearse.stderr);
    const out = JSON.parse(rehearse.stdout);
    assert.equal(out.mode, 'rehearse');
    assert.equal(out.verification.rows.integrationChanges, 0);
    assert.equal(fs.existsSync(path.join(dataDir, TODOS_BACKEND_MARKER_FILE)), false);

    const plan = JSON.parse(spawnSync(process.execPath, [SCRIPT, '--data-dir', dataDir, '--dataset-generation', GENERATION, '--min-quiet-ms', '0'], { encoding: 'utf8' }).stdout);
    const apply = spawnSync(process.execPath, [SCRIPT, '--data-dir', dataDir, '--dataset-generation', GENERATION, '--min-quiet-ms', '0', '--apply', '--confirm-plan', plan.planHash], {
      encoding: 'utf8', env: { ...process.env, CRETLI_DATA_DIR: dataDir },
    });
    assert.equal(apply.status, 2);
    assert.equal(JSON.parse(apply.stderr).code, 'todos_cutover_not_approved');
    assert.equal(fs.existsSync(path.join(dataDir, TODOS_BACKEND_MARKER_FILE)), false, 'no marker in the live data dir');
    assert.equal(fs.existsSync(path.join(dataDir, TODOS_SQLITE_FILE)), false);
  });
});

describe('logical export hash comparator (benchmark root cause)', () => {
  it('masks plan.markdownUpdatedAt stamped by legacy load normalization; content changes still differ', () => {
    const doc = (t) => ({ items: [{ id: 'a', title: 'A', updatedAt: t, plan: { markdown: 'p', updatedAt: t, markdownUpdatedAt: t } }] });
    assert.equal(logicalExportHash([doc('2026-01-01T00:00:00.000Z')]), logicalExportHash([doc('2026-02-02T00:00:00.000Z')]));
    const changed = doc('2026-01-01T00:00:00.000Z');
    changed.items[0].plan.markdown = 'q';
    assert.notEqual(logicalExportHash([changed]), logicalExportHash([doc('2026-01-01T00:00:00.000Z')]));
    assert.equal(logicalExportHash(['/tmp/x/root/a'], { root: '/tmp/x/root' }), logicalExportHash(['/tmp/y/root/a'], { root: '/tmp/y/root' }));
  });

  it('masks markdownUpdatedAt only directly under plan: the same key anywhere else is content', () => {
    const t1 = '2026-01-01T00:00:00.000Z';
    const t2 = '2026-02-02T00:00:00.000Z';
    const item = (o = {}) => ({ id: 'a', plan: { markdown: 'p', markdownUpdatedAt: t1 }, futureField: { markdownUpdatedAt: t1 }, ...o });
    const h = (o) => logicalExportHash([{ items: [item(o)] }]);
    assert.equal(h(), h({ plan: { markdown: 'p', markdownUpdatedAt: t2 } }), 'plan.markdownUpdatedAt is masked');
    assert.notEqual(h(), h({ futureField: { markdownUpdatedAt: t2 } }), 'futureField.markdownUpdatedAt changes the hash');
    assert.notEqual(h(), h({ markdownUpdatedAt: t2 }), 'an item-level markdownUpdatedAt changes the hash');
    assert.notEqual(h({ plan: { markdown: 'p', nested: { markdownUpdatedAt: t1 } } }), h({ plan: { markdown: 'p', nested: { markdownUpdatedAt: t2 } } }),
      'only the direct child of plan is masked');
  });
});

describe('server startup/shutdown service: backend chosen by the marker, fail-closed', () => {
  /** Thread count of this process (Linux), to prove the storage worker thread is gone after close. */
  const threads = () => (fs.existsSync('/proc/self/task') ? fs.readdirSync('/proc/self/task').length : null);

  // The worker exit event can precede removal of its task from procfs.
  async function assertThreadsRestored(base, message) {
    if (base === null) return;
    const deadline = performance.now() + 2000;
    while (threads() !== base && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(threads(), base, message);
  }

  /** A data dir with one workspace bound to a real folder (the facade derives keys from folders). */
  function setup(name) {
    const dataDir = mkTmp(name);
    const folder = mkTmp(`${name}-ws`);
    const key = workspaceKeyFromCwd(folder);
    const doc = buildDocument({ dataDir, prefix: 'svc', count: 30, seed: 5, bodyBytes: 100 });
    writeDocs(dataDir, { [/** @type {string} */ (key)]: doc });
    return { dataDir, folder, controlDir: mkTmp(`${name}-control`), doc };
  }
  const migrate = (dataDir) => {
    const plan = planTodosMigration({ dataDir, datasetGeneration: GENERATION, minQuietMs: 0 });
    applyTodosMigration({ dataDir, datasetGeneration: GENERATION, minQuietMs: 0, confirmPlanHash: plan.planHash });
  };
  /** The currently installed facade backend. */
  const installed = () => { const b = setTodosBackend(/** @type {any} */ (null)); setTodosBackend(b); return b; };
  after(() => resetTodosServiceForTests());

  it('no marker: the legacy JSON backend stays installed and nothing is started', async () => {
    resetTodosServiceForTests();
    const { dataDir, folder, controlDir, doc } = setup('svc-legacy');
    const previous = installed();
    const opened = await openTodosService({ dataDir, controlDir });
    assert.equal(opened.backendKind, 'legacy');
    assert.equal(installed(), previous);
    assert.equal((await getTodo(dataDir, folder, doc.items[0].id)).id, doc.items[0].id);
    assert.deepEqual(await closeTodosService(), { closed: false });
    assert.equal(fs.existsSync(path.join(dataDir, TODOS_SQLITE_FILE)), false);
  });

  it('sqlite marker: rows serve the facade; close stops the worker cleanly; a restart reads the committed write', async () => {
    resetTodosServiceForTests();
    const { dataDir, folder, controlDir, doc } = setup('svc-sqlite');
    migrate(dataDir);
    const baseThreads = threads();
    const opened = await openTodosService({ dataDir, controlDir });
    assert.equal(opened.backendKind, 'sqlite');
    const target = doc.items[0];
    const current = await getTodo(dataDir, folder, target.id);
    assert.equal(current.title, target.title);
    await updateTodo(dataDir, folder, target.id, { title: 'Written through the row backend', expectedUpdatedAt: current.updatedAt });
    await assert.rejects(openTodosService({ dataDir, controlDir }), (e) => e.code === 'todos_service_open');

    const closed = await closeTodosService();
    assert.deepEqual(closed, { closed: true, backendKind: 'sqlite' });
    await assertThreadsRestored(baseThreads, 'the storage worker thread exited');
    // A clean close checkpoints the WAL: the store file alone is consistent.
    const walBytes = fs.existsSync(path.join(dataDir, `${TODOS_SQLITE_FILE}-wal`)) ? fs.statSync(path.join(dataDir, `${TODOS_SQLITE_FILE}-wal`)).size : 0;
    assert.equal(walBytes, 0);
    const db = new DatabaseSync(path.join(dataDir, TODOS_SQLITE_FILE), { readOnly: true });
    try { assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok'); } finally { db.close(); }
    // After shutdown a late caller fails instead of writing JSON behind the sqlite marker.
    await assert.rejects(getTodo(dataDir, folder, target.id), (e) => e.code === 'todos_backend_closed');

    const reopened = await openTodosService({ dataDir, controlDir });
    assert.equal(reopened.backendKind, 'sqlite');
    assert.equal((await getTodo(dataDir, folder, target.id)).title, 'Written through the row backend');
    await closeTodosService();
  });

  it('sqlite marker with a missing store file refuses to start: no empty store, no JSON fallback', async () => {
    resetTodosServiceForTests();
    const { dataDir, folder, controlDir, doc } = setup('svc-missing');
    migrate(dataDir);
    fs.rmSync(path.join(dataDir, TODOS_SQLITE_FILE));
    await assert.rejects(openTodosService({ dataDir, controlDir }), (e) => e.code === 'todos_store_missing');
    assert.equal(fs.existsSync(path.join(dataDir, TODOS_SQLITE_FILE)), false, 'no empty store was created');
    await assert.rejects(getTodo(dataDir, folder, doc.items[0].id), (e) => e.code === 'todos_backend_unavailable');
  });

  it('sqlite marker with a corrupt store file refuses to start and leaves the file as it was', async () => {
    resetTodosServiceForTests();
    const { dataDir, folder, controlDir, doc } = setup('svc-corrupt');
    migrate(dataDir);
    const file = path.join(dataDir, TODOS_SQLITE_FILE);
    for (const suffix of ['-wal', '-shm']) fs.rmSync(`${file}${suffix}`, { force: true });
    fs.writeFileSync(file, Buffer.alloc(8192, 0x5a));
    const baseThreads = threads();
    await assert.rejects(openTodosService({ dataDir, controlDir }), (e) => typeof e.code === 'string');
    await assertThreadsRestored(baseThreads, 'a failed open leaves no worker thread behind');
    assert.ok(fs.readFileSync(file).equals(Buffer.alloc(8192, 0x5a)), 'the corrupt file is not replaced');
    await assert.rejects(getTodo(dataDir, folder, doc.items[0].id), (e) => e.code === 'todos_backend_unavailable');
  });

  it('an unreadable marker refuses to start', async () => {
    resetTodosServiceForTests();
    const { dataDir, folder, controlDir, doc } = setup('svc-badmarker');
    fs.writeFileSync(path.join(dataDir, TODOS_BACKEND_MARKER_FILE), '{not json');
    await assert.rejects(openTodosService({ dataDir, controlDir }), (e) => e.code === 'todos_marker_invalid');
    await assert.rejects(getTodo(dataDir, folder, doc.items[0].id), (e) => e.code === 'todos_backend_unavailable');
  });
});

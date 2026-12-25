import './helpers/isolated-data-dir.js';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { createStorageWorkerHost } from '../lib/storage/worker-host.js';
import { HISTORY_RETENTION_LIMIT, createChatHistoryStore } from '../lib/storage/chat-history-store.js';
import { DEFAULT_STORAGE_DB_FILENAME } from '../lib/storage/db-lifecycle.js';
import { WRITE_GATE_TEST_EXEMPTION } from '../lib/storage/maintenance-coordinator.js';
import { HISTORY_HANDLERS_PATH } from '../lib/persist/chat-history-runtime.js';
import { openChatSearchRuntime } from '../lib/persist/chat-search-runtime.js';
import { resolveChatSearchPath } from '../lib/chat-search/schema.js';
import { createChatSearchIndexer } from '../lib/chat-search/indexer.js';
import { noteChatHistoryCommitted, setChatSearchCommitListener } from '../lib/chat-search/commit-hook.js';
import { classifyChat, createChatSearchReconciler } from '../lib/chat-search/reconcile.js';
import { openChatSearchDatabase } from '../lib/chat-search/schema.js';
import { createChatSearchIndexStore } from '../lib/chat-search/index-store.js';
import { controlPaths, isRestorePaused, readControlState, writeJsonDurable } from '../lib/backup/offline/control-dir.js';
import { applyLegacyImport, planLegacyImport } from '../lib/storage/history-import.js';
import { readLegacyHistoryFile } from '../lib/storage/history-legacy-format.js';
import { registerChatSearchIndexRoutes } from '../lib/routes/chat-search-index-routes.js';
import { closeChatHistoryService, openChatHistoryService } from '../lib/persist/chat-history-service.js';
import { budgetMs } from './helpers/time-budget.js';

const GEN = 'gen-1';
const user = (text) => ({ kind: 'localUser', text });
const delta = (text) => ({ kind: 'sdk', event: { type: 'assistant', streamTextMode: 'delta', message: { role: 'assistant', content: [{ type: 'text', text }] } } });

/**
 * One isolated world: a real history store (worker host) and a real chat search runtime reading it.
 * @param {{ storeFile?: string, generation?: string, legacyDir?: string }} [opts]
 */
async function openWorld(opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-chat-search-rec-'));
  const dbDir = path.join(root, 'storage');
  fs.mkdirSync(dbDir, { recursive: true });
  if (opts.storeFile) fs.copyFileSync(opts.storeFile, path.join(dbDir, DEFAULT_STORAGE_DB_FILENAME));
  const host = createStorageWorkerHost({ dbDir, handlersPath: HISTORY_HANDLERS_PATH, writeGate: WRITE_GATE_TEST_EXEMPTION });
  await host.start();
  const history = createChatHistoryStore({ host });
  const dataDir = path.join(root, 'data');
  const controlDir = path.join(root, 'control');
  const rt = await openChatSearchRuntime({
    dataDir, controlDir, writeGate: WRITE_GATE_TEST_EXEMPTION,
    sourceFile: path.join(dbDir, DEFAULT_STORAGE_DB_FILENAME), legacyDir: opts.legacyDir ?? null,
  });
  const generation = opts.generation ?? GEN;
  const epochs = new Map();
  let clientSeq = 0;
  const ns = (chatId) => ({ datasetGeneration: generation, chatId, chatEpoch: epochs.get(chatId) ?? 'e1' });
  const w = {
    root, dbDir, dataDir, controlDir, rt, history, host, generation,
    setEpoch: (chatId, epoch) => epochs.set(chatId, epoch),
    append: (chatId, recs, extra = {}) => history.appendEvents({
      // A reset fences the chat's producers: every epoch writes through its own producer.
      ...ns(chatId), producerId: `producer-${epochs.get(chatId) ?? 'e1'}`, commandId: randomUUID(),
      events: recs.map((rec) => ({ clientSeq: ++clientSeq, rec })), ...extra,
    }),
    trim: (chatId, keepLast) => history.trim({ ...ns(chatId), commandId: randomUUID(), keepLast }),
    reset: async (chatId) => {
      const next = `e-${randomUUID().slice(0, 8)}`;
      await history.reset({ ...ns(chatId), commandId: randomUUID(), newChatEpoch: next });
      epochs.set(chatId, next);
    },
    remove: (chatId) => history.deleteChat({ datasetGeneration: generation, chatId, newChatEpoch: `d-${randomUUID().slice(0, 8)}`, commandId: randomUUID() }),
    copy: (sourceChatId, targetChatId) => history.copyChat({ datasetGeneration: generation, sourceChatId, targetChatId, targetChatEpoch: 'c1', commandId: randomUUID() }),
    /** Read-only view of the index file for assertions. */
    docs(chatId) {
      const db = new DatabaseSync(resolveChatSearchPath(dataDir), { readOnly: true });
      try {
        return db.prepare('SELECT seq, role, text, archived_tier AS tier FROM chat_doc WHERE chat_id = ? ORDER BY seq, role').all(chatId);
      } finally { db.close(); }
    },
    async words(match) {
      return (await rt.store.searchWords(match, 100)).map((r) => `${r.chat_id}:${r.seq}`).sort();
    },
    async close() {
      await rt.close().catch(() => {});
      await host.close({ timeoutMs: 2000 }).catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
  return w;
}

/** @param {ReturnType<typeof openWorld> extends Promise<infer T> ? T : never} w @param {Record<string, any>} [extra] */
function indexerFor(w, extra = {}) {
  return createChatSearchIndexer({ store: w.rt.store, installHook: false, debounceMs: 20, legacyDir: null, ...extra });
}

describe('chat search reconciliation (steps 1-6)', () => {
  /** @type {any} */
  let w;
  beforeEach(async () => { w = await openWorld(); });
  afterEach(async () => { await w.close(); });

  it('indexes a new chat and upserts a merged stream delta in place', async () => {
    await w.append('chat-a', [user('please find the kangaroo'), delta('first part ')]);
    let r = await w.rt.store.reconcileChat('chat-a');
    assert.equal(r.action, 'fresh');
    assert.deepEqual(await w.words('kangaroo'), ['chat-a:1']);
    assert.deepEqual(await w.words('first'), ['chat-a:2']);
    // The same producer streams another delta: the history store merges it into seq 2 (UPDATE ... revision).
    await w.append('chat-a', [delta('platypus ending')]);
    r = await w.rt.store.reconcileChat('chat-a');
    assert.equal(r.action, 'forward');
    assert.deepEqual(await w.words('platypus'), ['chat-a:2']);
    assert.deepEqual(await w.words('first'), ['chat-a:2'], 'the merged record keeps its earlier text');
    assert.equal(w.docs('chat-a').filter((d) => d.seq === 2).length, 1, 'one assistant document for the merged seq');
    assert.equal((await w.rt.store.reconcileChat('chat-a')).action, 'noop');
    const meta = await w.rt.store.getMeta('chat-a');
    assert.equal(meta.src_epoch, 'e1');
    assert.equal(meta.live_doc_count, 2);
  });

  it('moves trimmed documents to the archive and keeps them searchable', async () => {
    await w.append('chat-t', [user('alpha one'), user('beta two'), user('gamma three'), user('delta four')]);
    await w.rt.store.reconcileChat('chat-t');
    await w.trim('chat-t', 2);
    const r = await w.rt.store.reconcileChat('chat-t');
    assert.equal(r.action, 'forward');
    const docs = w.docs('chat-t');
    assert.deepEqual(docs.map((d) => [d.seq, d.tier]), [[1, 1], [2, 1], [3, 0], [4, 0]]);
    assert.deepEqual(await w.words('alpha'), ['chat-t:1'], 'archived text stays searchable');
  });

  it('reset (new epoch) and delete (tombstone) remove every document, the archive included', async () => {
    for (const id of ['chat-r', 'chat-d']) {
      await w.append(id, [user(`${id} archived wombat`), user('second'), user('third')]);
      await w.rt.store.reconcileChat(id);
      await w.trim(id, 1);
      await w.rt.store.reconcileChat(id);
      assert.ok(w.docs(id).some((d) => d.tier === 1));
    }
    await w.reset('chat-r');
    await w.append('chat-r', [user('fresh start numbat')]);
    assert.equal((await w.rt.store.reconcileChat('chat-r')).action, 'epoch');
    assert.deepEqual(w.docs('chat-r').map((d) => d.text), ['fresh start numbat']);
    await w.remove('chat-d');
    assert.equal((await w.rt.store.reconcileChat('chat-d')).action, 'tombstone');
    assert.deepEqual(w.docs('chat-d'), []);
    assert.equal(await w.rt.store.getMeta('chat-d'), null);
    assert.deepEqual(await w.words('wombat'), []);
  });

  it('a copy indexes only its copied live events, never the source archive', async () => {
    await w.append('chat-src', [user('old koala'), user('mid emu'), user('new dingo')]);
    await w.rt.store.reconcileChat('chat-src');
    await w.trim('chat-src', 2);
    await w.rt.store.reconcileChat('chat-src');
    await w.copy('chat-src', 'chat-copy');
    await w.rt.store.reconcileChat('chat-copy');
    const copyDocs = w.docs('chat-copy');
    assert.deepEqual(copyDocs.map((d) => [d.seq, d.tier]), [[2, 0], [3, 0]]);
    assert.deepEqual(await w.words('koala'), ['chat-src:1'], 'the archive belongs to the source only');
    const meta = await w.rt.store.getMeta('chat-copy');
    assert.ok(meta.src_trimmed_through > 0, 'a copy starts with trimmed_through_seq > 0');
    // No provenance row: a copy never gets legacy content either.
    const imported = await w.rt.store.importLegacyChat({ chatId: 'chat-copy', file: path.join(w.root, 'none.json') });
    assert.equal(imported.imported, 0);
    assert.equal(imported.skipped, 'no_provenance');
  });

  it('a token moved backwards reindexes the live part and keeps the archive at or below trimmed_through', async () => {
    await w.append('chat-b', [user('one quokka'), user('two'), user('three'), user('four bilby')]);
    await w.rt.store.reconcileChat('chat-b');
    await w.trim('chat-b', 2);
    await w.rt.store.reconcileChat('chat-b');
    // Simulate a restore of the history store to an older state: the index token is ahead of the source,
    // and the index holds a live document and an archive document the restored source does not have.
    const meta = await w.rt.store.getMeta('chat-b');
    await w.rt.store.setMeta({ ...meta, src_revision: meta.src_revision + 50, src_next_seq: meta.src_next_seq + 50 });
    await w.rt.store.upsertDocs([{ chatId: 'chat-b', seq: 40, role: 'user', text: 'phantom live echidna' }]);
    await w.rt.store.upsertDocs([{ chatId: 'chat-b', seq: 41, role: 'user', text: 'phantom archive echidna' }], { archivedTier: 1 });
    assert.equal(classifyChat({ ...meta, deleted_at: null, dataset_generation: GEN, chat_epoch: 'e1', revision: meta.src_revision, next_seq: meta.src_next_seq, trimmed_through_seq: meta.src_trimmed_through }, { ...meta, src_revision: meta.src_revision + 50 }), 'rewind');
    const r = await w.rt.store.reconcileChat('chat-b');
    assert.equal(r.action, 'rewind');
    assert.deepEqual(await w.words('echidna'), []);
    assert.deepEqual(w.docs('chat-b').map((d) => [d.seq, d.tier]), [[1, 1], [2, 1], [3, 0], [4, 0]]);
    assert.deepEqual(await w.words('quokka'), ['chat-b:1'], 'archive kept');
  });

  it('step 5 drops live documents whose source seq vanished', async () => {
    await w.append('chat-5', [user('real ibis')]);
    await w.rt.store.reconcileChat('chat-5');
    await w.rt.store.upsertDocs([{ chatId: 'chat-5', seq: 9, role: 'user', text: 'ghost ibis' }]);
    await w.append('chat-5', [user('another')]);
    await w.rt.store.reconcileChat('chat-5');
    assert.deepEqual(await w.words('ibis'), ['chat-5:1']);
  });
});

describe('chat search sweep, restore detection and hook', () => {
  /** @type {any} */
  let w;
  beforeEach(async () => { w = await openWorld(); });
  afterEach(async () => { await w.close(); });

  it('backfill and a lost hook are caught up by the sweep (including a reset without a commit event)', async () => {
    for (let i = 0; i < 5; i += 1) await w.append(`chat-${i}`, [user(`chat ${i} lemur${i}`)]);
    const indexer = indexerFor(w);
    await indexer.start();
    await indexer.idle();
    for (let i = 0; i < 5; i += 1) assert.deepEqual(await w.words(`lemur${i}`), [`chat-${i}:1`]);
    assert.equal((await w.rt.store.getIndexMeta()).backfill_state, 'done');
    // Writes with no hook (lost notification) and a reset (never emits a commit): the next sweep repairs both.
    await w.append('chat-1', [user('late tapir')]);
    await w.reset('chat-2');
    await indexer.sweep();
    await indexer.idle();
    assert.deepEqual(await w.words('tapir'), ['chat-1:2']);
    assert.deepEqual(await w.words('lemur2'), []);
    const status = await indexer.status();
    assert.equal(status.state, 'ready');
    assert.equal(status.stale, false);
    assert.equal(status.backfill_pct, 100);
    await indexer.close();
  });

  it('a resumable backfill continues from its persisted cursor', async () => {
    for (let i = 0; i < 6; i += 1) await w.append(`chat-${i}`, [user(`resume marmot${i}`)]);
    await w.rt.store.setIndexMeta({ backfill_state: 'running', backfill_cursor: 'chat-2' });
    const indexer = indexerFor(w, { sweepPageChats: 2 });
    await indexer.start();
    await indexer.idle();
    // The resumed pass starts after chat-2; a follow-up plain pass covers the chats before the cursor.
    for (let i = 0; i < 6; i += 1) assert.deepEqual(await w.words(`marmot${i}`), [`chat-${i}:1`]);
    assert.equal((await w.rt.store.getIndexMeta()).backfill_state, 'done');
    await indexer.close();
  });

  it('a control-generation change marks every chat dirty and the full sweep takes the step-3 path', async () => {
    await w.append('chat-g', [user('one'), user('two'), user('three okapi')]);
    const indexer = indexerFor(w);
    await indexer.start();
    await indexer.idle();
    await w.trim('chat-g', 1);
    // Restore the default retention so the post-restore append below does not trim seq 3 again.
    await w.trim('chat-g', HISTORY_RETENTION_LIMIT);
    await indexer.sweep();
    await indexer.idle();
    await indexer.close();
    // A stale live document that the token comparison alone would never revisit.
    await w.rt.store.upsertDocs([{ chatId: 'chat-g', seq: 3, role: 'thinking', text: 'stale gibbon' }]);
    writeJsonDurable(controlPaths(w.controlDir).state, { schema: 1, datasetGeneration: 'restored-gen-2', fence: 1, highWater: 1, paused: false, pauseReason: '', updatedAt: new Date().toISOString() });
    const after = indexerFor(w, { controlGeneration: () => 'restored-gen-2' });
    // A write after the restore moves the revision past the stored token: the dirty chat still takes step 3.
    await w.append('chat-g', [user('post restore')]);
    await after.start();
    await after.idle();
    assert.deepEqual(await w.words('gibbon'), []);
    assert.deepEqual(await w.words('okapi'), ['chat-g:3']);
    assert.deepEqual(w.docs('chat-g').filter((d) => d.tier === 1).map((d) => d.seq), [1, 2], 'archive survives the restore');
    assert.equal((await w.rt.store.getIndexMeta()).control_generation, 'restored-gen-2');
    assert.equal((await w.rt.store.indexStats()).dirtyChats, 0);
    await after.close();
  });

  it('pauses while the history backend is not sqlite or the dataset is paused, and catches up afterwards', async () => {
    let kind = 'legacy';
    let paused = false;
    await w.append('chat-p', [user('paused serval')]);
    const indexer = indexerFor(w, { backendKind: () => kind, isPaused: () => paused });
    await indexer.start();
    await indexer.idle();
    let status = await indexer.status();
    assert.equal(status.state, 'source_unavailable');
    assert.equal(status.stale, true);
    assert.deepEqual(await w.words('serval'), []);
    kind = 'rollback-readonly';
    assert.equal((await indexer.status()).state, 'source_unavailable');
    kind = 'sqlite';
    // A dataset paused after a restore holds the indexer as well, even on the sqlite backend.
    paused = true;
    await indexer.sweep();
    await indexer.idle();
    status = await indexer.status();
    assert.equal(status.state, 'source_unavailable');
    assert.match(String(status.reason), /paused/);
    assert.deepEqual(await w.words('serval'), []);
    paused = false;
    await indexer.sweep();
    await indexer.idle();
    status = await indexer.status();
    assert.equal(status.state, 'ready');
    assert.deepEqual(await w.words('serval'), ['chat-p:1']);
    await indexer.close();
  });

  it('a committed message is searchable within 5 s through the real history-service hook (also a recovered append)', async () => {
    const indexer = createChatSearchIndexer({ store: w.rt.store, legacyDir: null });
    await indexer.start();
    await indexer.idle();
    // The production post-commit hook of the history service, captured from its runtime wiring.
    /** @type {any} */
    let onCommitted = null;
    await openChatHistoryService({
      dataDir: path.join(w.root, 'svc'),
      openRuntime: async (opts) => { onCommitted = opts.onCommitted; return { adapter: { backendKind: 'sqlite' }, backendKind: 'sqlite', close: async () => {} }; },
    });
    try {
      await w.append('chat-live', [user('instant pangolin')]);
      const started = Date.now();
      await onCommitted({ operation: 'append', chatId: 'chat-live', headSeq: 1, appended: [{ seq: 1 }] });
      let found = [];
      while (Date.now() - started < 5000 && !found.length) {
        found = await w.words('pangolin');
        if (!found.length) await new Promise((r) => setTimeout(r, 50));
      }
      assert.deepEqual(found, ['chat-live:1']);
      assert.ok(Date.now() - started <= 5000);
      // A recovered replay commits with an empty `appended`: it still enqueues the chat.
      await w.append('chat-live', [user('recovered aardvark')]);
      await onCommitted({ operation: 'append', chatId: 'chat-live', headSeq: 2, appended: [], replayed: true, recovered: true });
      await indexer.idle();
      assert.deepEqual(await w.words('aardvark'), ['chat-live:2']);
    } finally {
      await closeChatHistoryService();
      await indexer.close();
    }
  });

  it('a hook listener failure never reaches the writer', () => {
    const uninstall = setChatSearchCommitListener({ onHistoryCommitted: () => { throw new Error('boom'); } });
    try {
      assert.doesNotThrow(() => noteChatHistoryCommitted({ chatId: 'x', operation: 'append', appended: [] }));
    } finally { uninstall(); }
  });

  it('keeps the event loop free while backfilling (p99 below 50 ms, no long block)', async () => {
    for (let c = 0; c < 20; c += 1) {
      const recs = Array.from({ length: 200 }, (_, i) => user(`backfill chat ${c} message ${i} ${'word '.repeat(30)}`));
      for (let i = 0; i < recs.length; i += 100) await w.append(`chat-${String(c).padStart(2, '0')}`, recs.slice(i, i + 100));
    }
    const indexer = indexerFor(w);
    const histogram = monitorEventLoopDelay({ resolution: 5 });
    histogram.enable();
    const started = Date.now();
    await indexer.start();
    await indexer.idle();
    histogram.disable();
    const maxMs = histogram.max / 1e6;
    const p99Ms = histogram.percentile(99) / 1e6;
    assert.equal((await indexer.status()).chats, 20);
    // Every transaction and extraction runs in the index worker, so the main loop only sees scheduling. The strict
    // "no block above 50 ms" figure is measured on live data (docs/chat-search.md); here p99 carries the 50 ms bound
    // and the max gets headroom for a GC pause or a loaded CI host, so the test does not flake while still catching
    // a long synchronous stall on the main thread.
    assert.ok(p99Ms < budgetMs(50), `event loop p99 ${p99Ms.toFixed(1)} ms during a ${Date.now() - started} ms backfill`);
    assert.ok(maxMs < budgetMs(250), `event loop blocked for ${maxMs.toFixed(1)} ms during a ${Date.now() - started} ms backfill`);
    await indexer.close();
  });
});

describe('chat search metadata', () => {
  /** @type {any} */
  let w;
  beforeEach(async () => { w = await openWorld(); });
  afterEach(async () => { await w.close(); });

  it('syncs descriptive meta and the seq-0 title document from chat rows, without touching the token', async () => {
    await w.append('chat-m', [user('body text')]);
    await w.rt.store.reconcileChat('chat-m');
    const row = { id: 'chat-m', title: 'Install APK over VPN', workspaceId: 'ws-1', agentTransport: 'claude', archived: true, forkParentChatId: 'p-1', updatedAt: '2026-12-01T00:00:00Z' };
    assert.equal((await w.rt.store.syncChatMetaBatch([row])).changed, 1);
    assert.equal((await w.rt.store.syncChatMetaBatch([row])).changed, 0, 'idempotent');
    const meta = await w.rt.store.getMeta('chat-m');
    assert.equal(meta.workspace_key, 'ws-1');
    assert.equal(meta.archived, 1);
    assert.equal(meta.parent_id, 'p-1');
    assert.equal(meta.src_epoch, 'e1', 'token untouched');
    assert.deepEqual(await w.words('vpn'), ['chat-m:0']);
    await w.rt.store.syncChatMetaBatch([{ ...row, title: 'Renamed tunnel' }]);
    assert.deepEqual(await w.words('vpn'), []);
    assert.deepEqual(await w.words('tunnel'), ['chat-m:0']);
    // A tombstoned chat is never resurrected by a late metadata note.
    await w.remove('chat-m');
    await w.rt.store.reconcileChat('chat-m');
    await w.rt.store.syncChatMetaBatch([row]);
    assert.equal(await w.rt.store.getMeta('chat-m'), null);
  });
});

describe('chat search admin operations', () => {
  /** @type {any} */
  let w;
  beforeEach(async () => { w = await openWorld(); });
  afterEach(async () => { await w.close(); });

  /** Minimal express stand-in that records handlers. */
  function fakeApp() {
    const handlers = new Map();
    const app = { get: (p, h) => handlers.set(`GET ${p}`, h), post: (p, h) => handlers.set(`POST ${p}`, h) };
    const call = async (key, body) => {
      const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
      await handlers.get(key)({ body }, res);
      return res;
    };
    return { app, call };
  }

  it('rebuild reindexes the live part and keeps the archive; wipe requires confirm and removes everything', async () => {
    await w.append('chat-x', [user('archived narwhal'), user('second'), user('live beluga')]);
    const indexer = indexerFor(w);
    await indexer.start();
    await indexer.idle();
    await w.trim('chat-x', 1);
    await indexer.sweep();
    await indexer.idle();
    await w.rt.store.upsertDocs([{ chatId: 'chat-x', seq: 3, role: 'tool', text: 'stale orca' }]);
    const { app, call } = fakeApp();
    registerChatSearchIndexRoutes(app, { getIndexer: () => indexer, getStatus: () => indexer.status() });

    const rebuilt = await call('POST /api/chats/search/index/rebuild', {});
    assert.equal(rebuilt.statusCode, 200);
    await indexer.idle();
    assert.deepEqual(await w.words('orca'), [], 'derived part rebuilt');
    assert.deepEqual(await w.words('beluga'), ['chat-x:3']);
    assert.deepEqual(await w.words('narwhal'), ['chat-x:1'], 'archive kept by rebuild');

    const refused = await call('POST /api/chats/search/index/wipe', {});
    assert.equal(refused.statusCode, 400);
    assert.equal(refused.body.code, 'CONFIRM_REQUIRED');
    await assert.rejects(indexer.wipe({ confirm: 'yes' }), { code: 'CONFIRM_REQUIRED' });
    assert.deepEqual(await w.words('narwhal'), ['chat-x:1'], 'nothing removed without confirm');

    const wiped = await call('POST /api/chats/search/index/wipe', { confirm: true });
    assert.equal(wiped.statusCode, 200);
    await indexer.idle();
    assert.deepEqual(await w.words('narwhal'), [], 'wipe drops the archive');
    assert.deepEqual(await w.words('beluga'), ['chat-x:3'], 'the live part is backfilled again');

    const status = await call('GET /api/chats/search/index/status');
    assert.equal(status.statusCode, 200);
    assert.equal(status.body.status.state, 'ready');
    assert.equal(typeof status.body.status.db_bytes, 'number');
    await indexer.close();
  });

  it('routes answer 503 index_unavailable without an indexer', async () => {
    const { app, call } = fakeApp();
    registerChatSearchIndexRoutes(app, { getIndexer: () => null, getStatus: async () => ({ state: 'unavailable' }) });
    assert.equal((await call('POST /api/chats/search/index/rebuild', {})).statusCode, 503);
    assert.equal((await call('POST /api/chats/search/index/wipe', { confirm: true })).statusCode, 503);
    assert.equal((await call('GET /api/chats/search/index/status')).body.status.state, 'unavailable');
  });
});

describe('legacy import with provenance proof', () => {
  const LEGACY_GEN = 'gen-legacy';
  const ids = {
    kept: 'aaaaaaaa-0000-4000-8000-000000000001',
    reset: 'aaaaaaaa-0000-4000-8000-000000000002',
    deleted: 'aaaaaaaa-0000-4000-8000-000000000003',
    changed: 'aaaaaaaa-0000-4000-8000-000000000004',
    copy: 'aaaaaaaa-0000-4000-8000-000000000009',
  };
  /** @type {string} */
  let legacyRoot;
  /** @type {string} */
  let legacyDir;
  /** @type {string} */
  let storeFile;

  before(() => {
    legacyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-chat-search-legacy-'));
    legacyDir = path.join(legacyRoot, 'chat-history');
    fs.mkdirSync(legacyDir);
    for (const [name, chatId] of Object.entries(ids)) {
      if (name === 'copy') continue;
      // Gaps in seq (coalescing) on purpose: seq numbering must be preserved, not renumbered.
      const events = [1, 2, 4, 5, 7, 8].map((seq) => ({ seq, rec: { kind: 'localUser', text: `${name} legacy seq${seq} heron`, createdAt: '2026-10-01T10:00:00.000Z' } }));
      fs.writeFileSync(path.join(legacyDir, `${chatId}.json`), JSON.stringify({ v: 1, chatId, cursorSessionId: '', headSeq: 8, updatedAt: '2026-10-01T10:00:00.000Z', events }));
    }
    const plan = planLegacyImport({ legacyDir, datasetGeneration: LEGACY_GEN });
    assert.equal(plan.ok, true, JSON.stringify(plan.refusals));
    const result = applyLegacyImport({ legacyDir, stagingOut: path.join(legacyRoot, 'staging'), datasetGeneration: LEGACY_GEN, confirmPlanHash: plan.planHash });
    storeFile = path.join(result.output, DEFAULT_STORAGE_DB_FILENAME);
  });
  after(() => { fs.rmSync(legacyRoot, { recursive: true, force: true }); });

  it('fixture: seq numbering of the JSON file and the imported SQLite store is identical', () => {
    const db = new DatabaseSync(storeFile, { readOnly: true });
    try {
      for (const chatId of [ids.kept, ids.reset]) {
        const file = readLegacyHistoryFile(path.join(legacyDir, `${chatId}.json`), { expectedChatId: chatId });
        const rows = db.prepare('SELECT seq, payload_json FROM chat_history_events WHERE chat_id = ? ORDER BY seq').all(chatId);
        assert.deepEqual(rows.map((r) => r.seq), file.doc.events.map((e) => e.seq));
        assert.deepEqual(rows.map((r) => JSON.parse(r.payload_json).text), file.doc.events.map((e) => e.rec.text));
        const sidecar = db.prepare('SELECT source_sha256, import_chat_epoch FROM legacy_import_chat WHERE chat_id = ?').get(chatId);
        assert.equal(sidecar.source_sha256, file.sha256);
      }
    } finally { db.close(); }
  });

  it('imports trimmed history only with provenance and skips reset, deleted, changed-file and copied chats', async () => {
    const w = await openWorld({ storeFile, generation: LEGACY_GEN, legacyDir });
    try {
      for (const id of Object.values(ids)) if (id !== ids.copy) w.setEpoch(id, 'legacy-import');
      // The live store trims every chat to its last two events (seq 7, 8); the legacy files still hold 1..5.
      for (const id of [ids.kept, ids.reset, ids.deleted, ids.changed]) await w.trim(id, 2);
      await w.reset(ids.reset);
      await w.remove(ids.deleted);
      fs.appendFileSync(path.join(legacyDir, `${ids.changed}.json`), ' ');
      await w.copy(ids.kept, ids.copy);
      fs.copyFileSync(path.join(legacyDir, `${ids.kept}.json`), path.join(legacyDir, `${ids.copy}.json`));

      const indexer = indexerFor(w, { legacyDir });
      await indexer.start();
      await indexer.idle();

      const kept = w.docs(ids.kept);
      assert.deepEqual(kept.map((d) => [d.seq, d.tier]), [[1, 1], [2, 1], [4, 1], [5, 1], [7, 0], [8, 0]]);
      assert.equal(kept[0].text, 'kept legacy seq1 heron');
      assert.deepEqual(w.docs(ids.reset), [], 'reset before the import: nothing comes back');
      assert.deepEqual(w.docs(ids.deleted), [], 'deleted before the import: nothing comes back');
      assert.deepEqual(w.docs(ids.changed).map((d) => d.seq), [7, 8], 'file with another SHA-256 is skipped');
      assert.deepEqual(w.docs(ids.copy).map((d) => [d.seq, d.tier]), [[7, 0], [8, 0]], 'copy: no legacy import, no source archive');

      const status = await indexer.status();
      assert.equal(status.legacy_import.state, 'done');
      assert.equal(status.legacy_import.imported, 4);
      assert.deepEqual(status.legacy_import.skipped, { epoch_changed: 1, tombstone: 1, sha_mismatch: 1, no_provenance: 1 });
      // Already imported seqs are never duplicated by a second attempt.
      assert.equal((await w.rt.store.importLegacyChat({ chatId: ids.kept })).imported, 0);
      // A later reset removes the imported archive too.
      await w.reset(ids.kept);
      await w.rt.store.reconcileChat(ids.kept);
      assert.deepEqual(w.docs(ids.kept), []);
      await indexer.close();
    } finally {
      await w.close();
    }
  });

  it('R2C1-N1: a wipe during a running legacy import restarts it; the stale pass never persists its cursor or done', async () => {
    const w = await openWorld({ storeFile, generation: LEGACY_GEN, legacyDir });
    try {
      for (const id of Object.values(ids)) if (id !== ids.copy) w.setEpoch(id, 'legacy-import');
      for (const id of [ids.kept, ids.reset, ids.deleted]) await w.trim(id, 2);
      /** @type {(() => void) | null} */
      let release = null;
      let paused = false;
      const store = {
        ...w.rt.store,
        // The stale pass has imported `kept` and is between two chats (after the import of `reset`) when the wipe hits.
        importLegacyChat: async (args) => {
          const result = await w.rt.store.importLegacyChat(args);
          if (!paused && args.chatId === ids.reset && !result.skipped) {
            paused = true;
            await new Promise((resolve) => { release = resolve; });
          }
          return result;
        },
      };
      const indexer = createChatSearchIndexer({ store, installHook: false, debounceMs: 20, legacyDir });
      const started = indexer.start();
      for (let i = 0; i < 500 && !release; i += 1) await new Promise((r) => setTimeout(r, 10));
      assert.ok(release, 'legacy import reached the pause');
      assert.equal(JSON.parse((await w.rt.store.getIndexMeta()).legacy_import_state).cursor, ids.kept);
      // The wipe is sent first, then the stale pass resumes in the same tick (worst case for its next write).
      const wiping = indexer.wipe({ confirm: true });
      release();
      await wiping;
      await started;
      await indexer.idle();

      for (const id of [ids.kept, ids.reset, ids.deleted]) {
        assert.deepEqual(w.docs(id).map((d) => [d.seq, d.tier]), [[1, 1], [2, 1], [4, 1], [5, 1], [7, 0], [8, 0]],
          `${id}: archive re-imported by the pass after the wipe (including chats before the old cursor)`);
      }
      const state = (await indexer.status()).legacy_import;
      assert.equal(state.state, 'done');
      assert.equal(state.imported, 12, 'only the new pass is counted: the stale progress was not carried over');
      await indexer.close();
    } finally {
      await w.close();
    }
  });
});

describe('chat search review fixes (races, restore pause, fairness, failures)', () => {
  /** @type {any} */
  let w;
  beforeEach(async () => { w = await openWorld(); });
  afterEach(async () => { await w.close(); });

  /** @param {number} ms */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  /** @param {() => Promise<boolean>} cond @param {number} timeoutMs */
  async function waitFor(cond, timeoutMs) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      if (await cond()) return Date.now() - started;
      await sleep(20);
    }
    return -1;
  }
  /** Store proxy whose reconcileChat can be slowed down or failed per chat. @param {(id: string) => Promise<void> | void} before */
  function wrapStore(before) {
    return { ...w.rt.store, reconcileChat: async (id) => { await before(id); return w.rt.store.reconcileChat(id); } };
  }


  for (const op of ['wipe', 'rebuild']) {
    it(`R2C1-N1: ${op} during a running backfill: the stale pass does not overwrite backfill_cursor/state`, async () => {
      for (const id of ['chat-a', 'chat-b', 'chat-c']) await w.append(id, [user(`${id} ocelot`)]);
      /** @type {Map<string, () => void>} */
      const gates = new Map();
      let staleHit = false;
      let freshHit = false;
      const hold = (key) => new Promise((resolve) => { gates.set(key, resolve); });
      const indexer = createChatSearchIndexer({
        store: {
          ...w.rt.store,
          reconcileChat: async (id) => {
            // Fresh pass after the reset: held on its first chat so the index meta can be inspected in between.
            if (id === 'chat-a' && staleHit && !freshHit) { freshHit = true; await hold('fresh'); }
            const result = await w.rt.store.reconcileChat(id);
            // Stale pass: held after the last chat, whose page completes the backfill; its next step is the cursor
            // write (the old code sent 'done' there while the wipe/rebuild was still in flight).
            if (id === 'chat-c' && !staleHit) { staleHit = true; await hold('stale'); }
            return result;
          },
        },
        installHook: false, debounceMs: 20, legacyDir: null, sweepPageChats: 1,
      });
      try {
        const started = indexer.start();
        assert.ok(await waitFor(() => gates.has('stale'), 3000) >= 0, 'backfill reached chat-c');
        // The admin request is sent first, then the stale pass resumes in the same tick.
        const admin = op === 'wipe' ? indexer.wipe({ confirm: true }) : indexer.rebuild();
        gates.get('stale')();
        await admin;
        assert.ok(await waitFor(() => gates.has('fresh'), 3000) >= 0, 'the follow-up pass started');
        const meta = await w.rt.store.getIndexMeta();
        assert.equal(meta.backfill_state, 'pending', 'stale pass did not persist running/done after the reset');
        assert.equal(meta.backfill_cursor, '', 'stale pass did not persist its cursor after the reset');
        const status = await indexer.status();
        assert.notEqual(status.backfill_state, 'done');
        assert.notEqual(status.backfill_pct, 100, 'no 100% on a freshly reset index');
        gates.get('fresh')();
        await started;
        await indexer.idle();
        assert.equal((await w.rt.store.getIndexMeta()).backfill_state, 'done');
        assert.equal((await indexer.status()).backfill_pct, 100);
        assert.deepEqual(await w.words('ocelot'), ['chat-a:1', 'chat-b:1', 'chat-c:1']);
      } finally {
        for (const release of gates.values()) release();
        await indexer.close();
      }
    });
  }

  it('R2A1-F1: a trim racing step 5 keeps the indexed documents and the next pass archives them', async () => {
    await w.append('chat-race', [user('first wallaby'), user('second'), user('third'), user('fourth')]);
    const sourceFile = path.join(w.dbDir, DEFAULT_STORAGE_DB_FILENAME);
    const indexFile = path.join(w.root, 'inproc', 'chat-search.sqlite');
    const db = openChatSearchDatabase(indexFile, { create: true, datasetGeneration: 'inproc' });
    let raceTrim = false;
    const reconciler = createChatSearchReconciler({
      db, store: createChatSearchIndexStore(db), sourceFile,
      // The trim of the history store (same statements as trimEvents/saveState) lands after the first source
      // snapshot and before the live seq set is read.
      beforeLiveSeqs: () => {
        if (!raceTrim) return;
        raceTrim = false;
        const writer = new DatabaseSync(sourceFile);
        try {
          writer.exec('PRAGMA busy_timeout = 5000;');
          writer.prepare('DELETE FROM chat_history_events WHERE chat_id = ? AND seq <= 2').run('chat-race');
          writer.prepare('UPDATE chat_history_state SET trimmed_through_seq = 2, revision = revision + 1 WHERE chat_id = ?').run('chat-race');
        } finally { writer.close(); }
      },
    });
    const rows = () => db.prepare('SELECT seq, archived_tier AS tier FROM chat_doc WHERE chat_id = ? ORDER BY seq').all('chat-race').map((r) => [r.seq, r.tier]);
    try {
      assert.equal(reconciler.reconcileChat('chat-race').action, 'fresh');
      await w.append('chat-race', [user('fifth')]);
      raceTrim = true;
      assert.equal(reconciler.reconcileChat('chat-race').action, 'forward');
      assert.deepEqual(rows(), [[1, 0], [2, 0], [3, 0], [4, 0], [5, 0]], 'trimmed seqs are not dropped by step 5');
      // The stored token still carries the pre-trim boundary, so the next pass sees the trim and archives.
      assert.equal(reconciler.reconcileChat('chat-race').action, 'forward');
      assert.deepEqual(rows(), [[1, 1], [2, 1], [3, 0], [4, 0], [5, 0]]);
    } finally {
      reconciler.closeSource();
      db.close();
    }
  });

  it('R2A1-F2: a start during a real restore pause (real write gate) installs the hook and resumes after the pause', async () => {
    const controlDir = path.join(w.root, 'control-real');
    const dataDir = path.join(w.root, 'data-real');
    fs.mkdirSync(controlDir, { recursive: true });
    const writeState = (paused) => writeJsonDurable(controlPaths(controlDir).state, {
      schema: 1, datasetGeneration: 'restored-real', fence: 1, highWater: 1, paused, pauseReason: paused ? 'restore' : '', updatedAt: new Date().toISOString(),
    });
    writeState(true);
    // No WRITE_GATE_TEST_EXEMPTION: every mutation passes assertWriteAllowed against this control dir.
    const rt = await openChatSearchRuntime({ dataDir, controlDir, sourceFile: path.join(w.dbDir, DEFAULT_STORAGE_DB_FILENAME) });
    await assert.rejects(rt.store.syncControlGeneration({ controlGeneration: 'x' }), { code: 'RESTORE_PAUSED' });
    const indexer = createChatSearchIndexer({
      store: rt.store, legacyDir: null, debounceMs: 20, resumePollMs: 50,
      isPaused: () => isRestorePaused(controlDir),
      controlGeneration: () => readControlState(controlDir).datasetGeneration ?? '',
    });
    try {
      await w.append('chat-pause', [user('held caracal')]);
      const first = await indexer.start();
      assert.equal(first.ok, false, 'the first pass is held, start does not reject');
      assert.equal((await indexer.status()).state, 'source_unavailable');
      // The hook is installed although the start ran into the pause.
      await w.append('chat-hooked', [user('hooked jerboa')]);
      noteChatHistoryCommitted({ chatId: 'chat-hooked', operation: 'append', appended: [{ seq: 1 }] });
      await sleep(150);
      assert.deepEqual((await rt.store.searchWords('caracal', 10)), []);
      writeState(false);
      const words = async (m) => (await rt.store.searchWords(m, 10)).map((r) => `${r.chat_id}:${r.seq}`);
      assert.ok(await waitFor(async () => (await words('caracal')).length > 0 && (await words('jerboa')).length > 0, 5000) >= 0, 'indexing resumes after the pause');
      await indexer.idle();
      assert.equal((await rt.store.getIndexMeta()).control_generation, 'restored-real');
      const status = await indexer.status();
      assert.equal(status.state, 'ready');
      assert.equal(status.stale, false);
    } finally {
      await indexer.close();
      await rt.close();
    }
  });

  it('R2A1-F3: a hook drain is not held behind a running sweep/backfill (searchable well within 5 s)', async () => {
    await w.append('chat-aaa', [user('early message')]);
    for (let i = 0; i < 60; i += 1) await w.append(`chat-bulk-${String(i).padStart(2, '0')}`, [user(`bulk ${i}`)]);
    // Every bulk chat costs 80 ms: the backfill takes about 5 s.
    const indexer = createChatSearchIndexer({
      store: wrapStore(async (id) => { if (id.startsWith('chat-bulk-')) await sleep(80); }),
      installHook: false, debounceMs: 20, legacyDir: null, sweepPageChats: 10,
    });
    const startPromise = indexer.start();
    try {
      assert.ok(await waitFor(async () => (await w.words('early')).length > 0, 3000) >= 0, 'chat-aaa scanned first');
      await w.append('chat-aaa', [user('late chinchilla')]);
      const started = Date.now();
      indexer.enqueue('chat-aaa');
      const took = await waitFor(async () => (await w.words('chinchilla')).length > 0, 5000);
      assert.ok(took >= 0 && Date.now() - started < 2000, `searchable after ${Date.now() - started} ms`);
      assert.equal((await indexer.status()).state, 'backfill', 'the backfill was still running');
      await startPromise;
      await indexer.idle();
      assert.equal((await w.rt.store.getIndexMeta()).backfill_state, 'done');
    } finally {
      await indexer.close();
    }
  });

  it('R2A1-F4: a rejected reconcileChat is not reported as success: cursor held, degraded and stale, then retried', async () => {
    for (const id of ['chat-a', 'chat-bad', 'chat-c']) await w.append(id, [user(`${id} marten`)]);
    let failing = true;
    const indexer = createChatSearchIndexer({
      store: wrapStore((id) => { if (failing && id === 'chat-bad') throw Object.assign(new Error('boom'), { code: 'BOOM' }); }),
      installHook: false, debounceMs: 20, legacyDir: null, sweepPageChats: 1, failureRetryMs: 60_000,
    });
    try {
      const result = await indexer.start();
      await indexer.idle();
      assert.equal(result.ok, false);
      assert.equal(result.reason, 'reconcile_failed');
      let status = await indexer.status();
      assert.equal(status.state, 'degraded');
      assert.equal(status.stale, true);
      assert.equal(status.failed_chats, 1);
      assert.equal(status.last_error.code, 'BOOM');
      const meta = await w.rt.store.getIndexMeta();
      assert.notEqual(meta.backfill_state, 'done', 'backfill is not marked done');
      assert.equal(meta.backfill_cursor, 'chat-a', 'cursor stays before the failed chat');
      assert.deepEqual(await w.words('marten'), ['chat-a:1', 'chat-c:1']);
      // A hook drain failure is not success either.
      indexer.enqueue('chat-bad');
      await indexer.idle();
      assert.equal((await indexer.status()).failed_chats, 1);
      failing = false;
      await indexer.sweep();
      await indexer.idle();
      status = await indexer.status();
      assert.equal(status.state, 'ready');
      assert.equal(status.stale, false);
      assert.equal(status.failed_chats, 0);
      assert.equal((await w.rt.store.getIndexMeta()).backfill_state, 'done');
      assert.deepEqual(await w.words('marten'), ['chat-a:1', 'chat-bad:1', 'chat-c:1']);
    } finally {
      await indexer.close();
    }
  });
});

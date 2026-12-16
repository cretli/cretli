import './helpers/isolated-data-dir.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import {
  CHAT_SEARCH_TEXT_LIMIT, CHAT_SEARCH_THINKING_LIMIT, CHAT_SEARCH_TOOL_LIMIT, extractChatSearchDocuments, extractChatTitleDocuments,
} from '../lib/chat-search/extract.js';
import { CHAT_SEARCH_MIGRATIONS, openChatSearchDatabase, resolveChatSearchPath } from '../lib/chat-search/schema.js';
import { createChatSearchIndexStore } from '../lib/chat-search/index-store.js';
import {
  CHAT_SEARCH_DATASET_GENERATION, CHAT_SEARCH_DECLARATION_FILE, chatSearchDeclarationPath, createChatSearchWorkerClient,
  openChatSearchRuntime, reconcileChatSearchDeclaration,
} from '../lib/persist/chat-search-runtime.js';
import { createMaintenanceCoordinator, WriteGateRegistry } from '../lib/storage/maintenance-coordinator.js';
import { controlPaths, readControlState, readJsonStrict, writeJsonDurable } from '../lib/backup/offline/control-dir.js';
import { getStorageRegistry } from '../lib/storage/store-registry.js';

const sdk = (seq, event) => ({ seq, rec: { kind: 'sdk', event } });
const roles = (docs) => docs.map((d) => d.role);

function tmpRoot(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { root, dataDir: path.join(root, 'data'), controlDir: path.join(root, 'control') };
}

/** @param {DatabaseSync} db @param {string} table @param {string} match */
const matches = (db, table, match) => Number(/** @type {any} */ (db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${table} MATCH ?`).get(match)).n);

describe('chat search extraction', () => {
  it('projects localUser and SDK user/assistant text', () => {
    assert.deepEqual(extractChatSearchDocuments({ seq: 1, rec: { kind: 'localUser', text: ' hello \n world ', createdAt: '2026-01-01' } }),
      [{ seq: 1, role: 'user', text: 'hello world', createdAt: '2026-01-01' }]);
    assert.deepEqual(roles(extractChatSearchDocuments(sdk(2, { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'typed' }] } }))), ['user']);
    assert.equal(extractChatSearchDocuments(sdk(3, { type: 'assistant', message: { content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] } }))[0].text, 'a b');
    assert.equal(extractChatSearchDocuments(sdk(4, { type: 'assistant', text: 'streamed answer' }))[0].text, 'streamed answer');
    // A record that carries seq itself (no envelope) is accepted too.
    assert.equal(extractChatSearchDocuments({ seq: 5, kind: 'localUser', text: 'flat' })[0].text, 'flat');
  });

  it('projects thinking events and blocks with the 4 KiB limit', () => {
    const event = extractChatSearchDocuments(sdk(1, { type: 'thinking', text: 'x'.repeat(5000), streamTextMode: 'snapshot' }));
    assert.deepEqual(roles(event), ['thinking']);
    assert.equal(event[0].text.length, CHAT_SEARCH_THINKING_LIMIT);
    const mixed = extractChatSearchDocuments(sdk(2, { type: 'assistant', message: { content: [
      { type: 'thinking', thinking: 'plan quietly' }, { type: 'text', text: 'visible answer' },
      { type: 'tool_use', name: 'Bash', input: { command: 'npm test' } },
    ] } }));
    assert.deepEqual(mixed.map((d) => [d.role, d.text]), [['assistant', 'visible answer'], ['thinking', 'plan quietly'], ['tool', 'Bash command: npm test']]);
  });

  it('projects tool calls from selected arguments only, bounded to 512 characters, never their results', () => {
    const [doc] = extractChatSearchDocuments(sdk(5, {
      type: 'tool_call', name: 'read', status: 'completed',
      args: { path: '/x', command: 'cat', content: 'FILE BODY MUST NOT INDEX', old_string: 'NOPE' },
      result: 'TOOL RESULT MUST NOT INDEX',
    }));
    assert.deepEqual(doc, { seq: 5, role: 'tool', text: 'read command: cat path: /x', createdAt: '' });
    assert.equal(extractChatSearchDocuments(sdk(6, { type: 'tool_call', name: 'x', args: { description: 'z'.repeat(800) } }))[0].text.length, CHAT_SEARCH_TOOL_LIMIT);
    assert.equal(roles(extractChatSearchDocuments(sdk(7, { type: 'tool_use', toolName: 'Grep', input: { pattern: 'needle' } })))[0], 'tool');
    // Tool results, whether a standalone event or a block inside an SDK user message, are never indexed.
    assert.deepEqual(extractChatSearchDocuments(sdk(8, { type: 'tool_result', content: 'output', text: 'output' })), []);
    const userWithResult = extractChatSearchDocuments(sdk(9, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'SECRET OUTPUT' }] } }));
    assert.deepEqual(userWithResult, []);
    const all = JSON.stringify([doc, userWithResult]);
    assert.doesNotMatch(all, /MUST NOT INDEX|SECRET OUTPUT|NOPE/);
  });

  it('ignores meta records and non-content event types', () => {
    for (const type of ['meta', 'usage', 'context_usage', 'status', 'result', 'system', 'tool_result', 'unknown']) {
      assert.deepEqual(extractChatSearchDocuments(sdk(6, { type, text: 'must not index', message: { content: [{ type: 'text', text: 'no' }] } })), [], type);
    }
    assert.deepEqual(extractChatSearchDocuments({ seq: 7, rec: { kind: 'meta', variant: 'notice', payload: 'not indexed' } }), []);
    assert.deepEqual(extractChatSearchDocuments({ seq: 8, rec: { kind: 'usage', text: 'not indexed' } }), []);
    assert.deepEqual(extractChatSearchDocuments({ seq: 9, rec: { kind: 'sdk', event: null } }), []);
    assert.deepEqual(extractChatSearchDocuments(null), []);
  });

  it('bounds general text to 8 KiB without splitting surrogate pairs', () => {
    assert.equal(extractChatSearchDocuments({ seq: 1, rec: { kind: 'localUser', text: 'x'.repeat(9000) } })[0].text.length, CHAT_SEARCH_TEXT_LIMIT);
    const text = `${'a'.repeat(CHAT_SEARCH_TEXT_LIMIT - 1)}😀tail`;
    const out = extractChatSearchDocuments({ seq: 1, rec: { kind: 'localUser', text } })[0].text;
    assert.equal(out.length, CHAT_SEARCH_TEXT_LIMIT - 1);
  });

  it('reserves seq 0 for the title document and drops records without a valid seq', () => {
    const chat = { title: 'Title', titleHistory: ['Old title', { title: 'Older' }, 'Title'], todoTitle: 'Todo', workspace: 'Work', harness: 'OpenCode', createdAt: 'c' };
    const docs = extractChatSearchDocuments({ seq: 0 }, chat);
    assert.deepEqual(docs, extractChatTitleDocuments(chat));
    assert.equal(docs.length, 1);
    assert.equal(docs[0].seq, 0);
    assert.equal(docs[0].role, 'title');
    assert.equal(docs[0].text, 'Title Old title Older Todo Work OpenCode');
    assert.deepEqual(extractChatTitleDocuments({}), []);
    for (const seq of [undefined, -1, 1.5, '3']) {
      assert.deepEqual(extractChatSearchDocuments({ seq, rec: { kind: 'localUser', text: 'x' } }), [], String(seq));
    }
    // A history record never produces a title document.
    assert.ok(!roles(extractChatSearchDocuments({ seq: 1, rec: { kind: 'localUser', text: 'x' } }, chat)).includes('title'));
  });
});

describe('chat search schema and contentless FTS', () => {
  it('creates contentless FTS5 tables with contentless_delete and records the schema version', () => {
    const { root, dataDir } = tmpRoot('cretli-chat-search-schema-');
    try {
      const db = openChatSearchDatabase(resolveChatSearchPath(dataDir), { create: true, datasetGeneration: 'g1' });
      const sql = Object.fromEntries(/** @type {any[]} */ (db.prepare("SELECT name, sql FROM sqlite_master WHERE name IN ('chat_fts','chat_tri')").all()).map((r) => [r.name, r.sql]));
      for (const name of ['chat_fts', 'chat_tri']) {
        assert.match(sql[name], /content=''/);
        assert.match(sql[name], /contentless_delete=1/);
      }
      assert.equal(Number(/** @type {any} */ (db.prepare('PRAGMA user_version').get()).user_version), CHAT_SEARCH_MIGRATIONS.length);
      const meta = /** @type {any} */ (db.prepare('SELECT * FROM index_meta').get());
      assert.equal(meta.schema_version, CHAT_SEARCH_MIGRATIONS.length);
      assert.equal(meta.dataset_generation, 'g1');
      db.close();
      // Reopening is idempotent; a different dataset generation is refused.
      openChatSearchDatabase(resolveChatSearchPath(dataDir), { datasetGeneration: 'g1' }).close();
      assert.throws(() => openChatSearchDatabase(resolveChatSearchPath(dataDir), { datasetGeneration: 'other' }), { code: 'CHAT_SEARCH_DATASET_MISMATCH' });
      // A database newer than this code is refused.
      const raw = new DatabaseSync(resolveChatSearchPath(dataDir));
      raw.exec('PRAGMA user_version = 99');
      raw.close();
      assert.throws(() => openChatSearchDatabase(resolveChatSearchPath(dataDir)), { code: 'CHAT_SEARCH_SCHEMA_TOO_NEW' });
      assert.throws(() => openChatSearchDatabase(path.join(root, 'nope.sqlite')), { code: 'CHAT_SEARCH_STORE_MISSING' });
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('upserts, deletes and rebuilds the projections together with chat_doc', () => {
    const { root, dataDir } = tmpRoot('cretli-chat-search-fts-');
    try {
      const db = openChatSearchDatabase(resolveChatSearchPath(dataDir), { create: true });
      const store = createChatSearchIndexStore(db);
      store.upsertDocs([
        { chatId: 'c', seq: 0, role: 'title', text: 'Deploy pipeline' },
        { chatId: 'c', seq: 1, role: 'user', text: 'first searchable' },
        { chatId: 'c', seq: 2, role: 'thinking', text: 'pondering deeply' },
        { chatId: 'd', seq: 1, role: 'assistant', text: 'other chat answer' },
      ]);
      store.upsertDocs([{ chatId: 'c', seq: 1, role: 'user', text: 'replacement searchable' }]);
      assert.equal(Number(/** @type {any} */ (db.prepare("SELECT count(*) AS n FROM chat_doc WHERE chat_id='c'").get()).n), 3);
      assert.equal(matches(db, 'chat_fts', 'first'), 0);
      assert.equal(matches(db, 'chat_fts', 'replacement'), 1);
      assert.equal(matches(db, 'chat_fts', 'user:replacement'), 1);
      assert.equal(matches(db, 'chat_fts', 'assistant:replacement'), 0);
      assert.equal(matches(db, 'chat_tri', '"placem"'), 1);
      // Thinking is word-indexed but not mirrored into the trigram table.
      assert.equal(matches(db, 'chat_fts', 'pondering'), 1);
      assert.equal(matches(db, 'chat_tri', '"pondering"'), 0);
      assert.deepEqual(store.searchWords('pipeline').map((r) => [r.chat_id, r.seq, r.role]), [['c', 0, 'title']]);

      // Ranged delete removes only the selected seqs, from both projections.
      assert.equal(store.deleteDocs('c', { fromSeq: 2 }), 1);
      assert.equal(matches(db, 'chat_fts', 'pondering'), 0);
      assert.equal(matches(db, 'chat_fts', 'replacement'), 1);

      // Rebuild drops stray projection rows and restores exactly what chat_doc holds.
      db.prepare('INSERT INTO chat_fts(rowid, user) VALUES (9999, ?)').run('orphan');
      assert.equal(store.rebuild(), 3);
      assert.equal(matches(db, 'chat_fts', 'orphan'), 0);
      assert.equal(matches(db, 'chat_fts', 'replacement'), 1);
      assert.equal(matches(db, 'chat_tri', '"other chat"'), 1);

      store.setMeta({ chat_id: 'c', title: 'Deploy pipeline', src_generation: 'g', src_revision: 4, src_next_seq: 3 });
      assert.equal(/** @type {any} */ (store.getMeta('c')).src_next_seq, 3);
      assert.equal(store.deleteChat('c'), 2);
      assert.equal(store.getMeta('c'), null);
      assert.equal(matches(db, 'chat_fts', 'replacement'), 0);
      assert.equal(matches(db, 'chat_tri', '"Deploy"'), 0);
      assert.equal(matches(db, 'chat_fts', 'answer'), 1);
      db.close();
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('rolls back chat_doc and projections together when a batch fails', () => {
    const { root, dataDir } = tmpRoot('cretli-chat-search-rollback-');
    try {
      const db = openChatSearchDatabase(resolveChatSearchPath(dataDir), { create: true });
      const store = createChatSearchIndexStore(db);
      store.upsertDocs([{ chatId: 'c', seq: 1, role: 'user', text: 'kept' }]);
      assert.throws(() => store.upsertDocs([
        { chatId: 'c', seq: 1, role: 'user', text: 'lost' },
        { chatId: 'c', seq: 2, role: 'user', text: 'x'.repeat(9000) },
      ]));
      assert.equal(matches(db, 'chat_fts', 'kept'), 1);
      assert.equal(matches(db, 'chat_fts', 'lost'), 0);
      assert.throws(() => store.upsertDocs([{ chatId: 'c', seq: 1, role: 'bogus', text: 'x' }]), { code: 'CHAT_SEARCH_INVALID' });
      db.close();
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe('chat search bootstrap declaration', () => {
  it('bootstraps a first install, declares it and refuses a missing file under a current declaration', async () => {
    const { root, dataDir, controlDir } = tmpRoot('cretli-chat-search-runtime-');
    try {
      assert.equal(readJsonStrict(chatSearchDeclarationPath(controlDir)), null);
      const runtime = await openChatSearchRuntime({ dataDir, controlDir });
      assert.equal(path.basename(chatSearchDeclarationPath(controlDir)), CHAT_SEARCH_DECLARATION_FILE);
      const declaration = readJsonStrict(chatSearchDeclarationPath(controlDir));
      assert.equal(declaration.datasetGeneration, CHAT_SEARCH_DATASET_GENERATION);
      assert.equal(declaration.controlGeneration, readControlState(controlDir).datasetGeneration ?? null);
      assert.ok(fs.existsSync(resolveChatSearchPath(dataDir)));
      await runtime.store.upsertDocs([{ chatId: 'runtime-chat', seq: 1, role: 'assistant', text: 'worker owns this index' }]);
      assert.equal((await runtime.store.searchWords('worker')).length, 1);
      assert.equal((await runtime.store.getIndexMeta()).dataset_generation, CHAT_SEARCH_DATASET_GENERATION);
      await runtime.close();

      // Reopen with the file present keeps the data.
      const again = await openChatSearchRuntime({ dataDir, controlDir });
      assert.equal((await again.store.searchWords('worker')).length, 1);
      await again.close();

      fs.rmSync(resolveChatSearchPath(dataDir));
      assert.throws(() => reconcileChatSearchDeclaration({ dataDir, controlDir }), { code: 'CHAT_SEARCH_STORE_MISSING' });
      await assert.rejects(openChatSearchRuntime({ dataDir, controlDir }), { code: 'CHAT_SEARCH_STORE_MISSING' });
      assert.equal(fs.existsSync(resolveChatSearchPath(dataDir)), false, 'refusal never creates an empty index');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('allows a fresh bootstrap after a restore moved the control generation, and refuses a foreign declaration', async () => {
    const { root, dataDir, controlDir } = tmpRoot('cretli-chat-search-restore-');
    try {
      fs.mkdirSync(controlDir, { recursive: true });
      writeJsonDurable(chatSearchDeclarationPath(controlDir), { schema: 1, datasetGeneration: CHAT_SEARCH_DATASET_GENERATION, controlGeneration: 'before-restore' });
      assert.deepEqual(reconcileChatSearchDeclaration({ dataDir, controlDir }), { bootstrap: true, declare: true, controlGeneration: readControlState(controlDir).datasetGeneration ?? null });
      const runtime = await openChatSearchRuntime({ dataDir, controlDir });
      await runtime.close();
      assert.equal(readJsonStrict(chatSearchDeclarationPath(controlDir)).controlGeneration, readControlState(controlDir).datasetGeneration ?? null);

      writeJsonDurable(chatSearchDeclarationPath(controlDir), { schema: 1, datasetGeneration: 'chat-search-v0' });
      assert.throws(() => reconcileChatSearchDeclaration({ dataDir, controlDir }), { code: 'CHAT_SEARCH_DATASET_MISMATCH' });
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('does not declare when the worker cannot open the file', async () => {
    const { root, dataDir, controlDir } = tmpRoot('cretli-chat-search-badfile-');
    try {
      const file = resolveChatSearchPath(dataDir);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'invalid sqlite');
      await assert.rejects(openChatSearchRuntime({ dataDir, controlDir }));
      assert.equal(readJsonStrict(chatSearchDeclarationPath(controlDir)), null);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe('chat search runtime write gate and worker lifecycle', () => {
  it('refuses writes under restore pause, unregistered writer and stale fence without changing the database', async () => {
    const { root, dataDir, controlDir } = tmpRoot('cretli-chat-search-gate-');
    const registry = new WriteGateRegistry();
    registry.startWriter('writer', 'store.chat-search');
    try {
      fs.mkdirSync(controlDir, { recursive: true });
      const runtime = await openChatSearchRuntime({ dataDir, controlDir, writeGate: { controlDir, registry, writerId: 'writer', fence: readControlState(controlDir).fence } });
      const statePath = controlPaths(controlDir).state;
      const state = readControlState(controlDir);
      writeJsonDurable(statePath, { ...state, paused: true });
      await assert.rejects(runtime.store.upsertDocs([{ chatId: 'c', seq: 1, role: 'user', text: 'paused' }]), { code: 'RESTORE_PAUSED' });
      writeJsonDurable(statePath, { ...state, paused: false });
      runtime.writeGate.registry = new WriteGateRegistry();
      await assert.rejects(runtime.store.upsertDocs([{ chatId: 'c', seq: 1, role: 'user', text: 'unregistered' }]), { code: 'WRITER_NOT_REGISTERED' });
      runtime.writeGate.registry = registry;
      runtime.writeGate.fence = readControlState(controlDir).fence - 1;
      await assert.rejects(runtime.store.upsertDocs([{ chatId: 'c', seq: 1, role: 'user', text: 'stale' }]), { code: 'FENCE_STALE' });
      runtime.writeGate.fence = readControlState(controlDir).fence;
      // Reads are not gated.
      assert.deepEqual(await runtime.store.searchWords('paused OR unregistered OR stale'), []);
      await runtime.store.upsertDocs([{ chatId: 'c', seq: 1, role: 'user', text: 'allowed' }]);
      assert.equal((await runtime.store.searchWords('allowed')).length, 1);
      await runtime.close();
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('re-checks the fence inside the worker when the control state moves after dispatch', async () => {
    const { root, dataDir, controlDir } = tmpRoot('cretli-chat-search-worker-fence-');
    try {
      const runtime = await openChatSearchRuntime({ dataDir, controlDir });
      // Bypass the main-thread gate to prove the worker refuses on its own.
      const raw = runtime.worker;
      const reply = new Promise((resolve) => {
        const on = (m) => { if (m?.id === 'probe') { raw.off('message', on); resolve(m); } };
        raw.on('message', on);
      });
      raw.postMessage({ id: 'probe', method: 'setIndexMeta', args: [{ backfill_state: 'x' }], gate: { controlDir, fence: readControlState(controlDir).fence + 5 } });
      assert.equal(/** @type {any} */ (await reply).error.code, 'FENCE_STALE');
      const noGate = new Promise((resolve) => {
        const on = (m) => { if (m?.id === 'probe2') { raw.off('message', on); resolve(m); } };
        raw.on('message', on);
      });
      raw.postMessage({ id: 'probe2', method: 'setIndexMeta', args: [{ backfill_state: 'x' }], gate: 'test-exemption' });
      assert.equal(/** @type {any} */ (await noGate).error.code, 'WRITE_GATE_REQUIRED');
      assert.equal((await runtime.store.getIndexMeta()).backfill_state, 'idle');
      await runtime.close();
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('is a certified maintenance participant that closes intake and drains in-flight writes', async () => {
    const { root, dataDir, controlDir } = tmpRoot('cretli-chat-search-drain-');
    try {
      const runtime = await openChatSearchRuntime({ dataDir, controlDir });
      const p = runtime.participant;
      assert.equal(p.id, 'chat-search-runtime');
      assert.deepEqual(p.covers, ['store.chat-search']);
      assert.equal(p.certified, true);
      for (const fn of ['close', 'open', 'drain']) assert.equal(typeof p[fn], 'function');
      const registry = getStorageRegistry();
      const coordinator = createMaintenanceCoordinator({ controlDir, registry, participants: [p] });
      assert.ok(!coordinator.capability().reasons.some((r) => r.id === 'store.chat-search'), 'the store is covered by a certified participant');

      const write = runtime.store.setMeta({ chat_id: 'barrier-chat', title: 'done' });
      p.close();
      await assert.rejects(runtime.store.setMeta({ chat_id: 'new', title: 'refused' }), { code: 'MAINTENANCE_ACTIVE' });
      const drained = await p.drain(Date.now() + 2000);
      assert.deepEqual(drained, { drained: true, active: 0 });
      assert.equal(await write, true);
      // Reads stay available during the barrier.
      assert.equal((await runtime.store.getMeta('barrier-chat')).title, 'done');
      p.open();
      p.open();
      assert.equal(await runtime.store.setMeta({ chat_id: 'new', title: 'accepted' }), true);
      assert.deepEqual(await p.drain(Date.now()), { drained: true, active: 0 });

      // The real barrier runs close -> drain -> stage -> open on this participant.
      const own = { ...registry, stores: registry.stores.filter((s) => s.id === 'store.chat-search'), inventoryGaps: [] };
      const barrier = createMaintenanceCoordinator({ controlDir, registry: own, participants: [p] });
      const out = await barrier.run({ purpose: 'test-backup' }, async () => {
        await assert.rejects(runtime.store.setMeta({ chat_id: 'during', title: 'x' }), { code: 'MAINTENANCE_ACTIVE' });
        return 'staged';
      });
      assert.equal(out.value, 'staged');
      assert.equal(await runtime.store.setMeta({ chat_id: 'after', title: 'x' }), true);
      await runtime.close();
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('enters a sticky failed state on worker loss: pending and later requests reject, drain completes', async () => {
    const { root, dataDir, controlDir } = tmpRoot('cretli-chat-search-failure-');
    try {
      const runtime = await openChatSearchRuntime({ dataDir, controlDir });
      const inFlight = runtime.store.setMeta({ chat_id: 'lost', title: 'x' });
      await runtime.worker.terminate();
      // The write either committed before termination or was rejected by the worker loss; it never hangs.
      const [settled] = await Promise.allSettled([inFlight]);
      if (settled.status === 'rejected') assert.equal(settled.reason.code, 'CHAT_SEARCH_WORKER_EXIT');
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(runtime.status().state, 'failed');
      await assert.rejects(runtime.store.getIndexMeta(), { code: 'CHAT_SEARCH_WORKER_EXIT' });
      await assert.rejects(runtime.store.setMeta({ chat_id: 'after', title: 'x' }), { code: 'CHAT_SEARCH_WORKER_EXIT' });
      assert.deepEqual(await runtime.participant.drain(Date.now() + 100), { drained: true, active: 0 });
      await runtime.close();
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('fails the handshake when the worker never becomes ready, and refuses requests before ready', async () => {
    const { root } = tmpRoot('cretli-chat-search-handshake-');
    const silent = path.join(root, 'silent-worker.mjs');
    fs.writeFileSync(silent, "import { parentPort } from 'node:worker_threads'; parentPort.on('message', () => {});\n");
    try {
      const worker = new Worker(silent);
      const client = createChatSearchWorkerClient(worker, { writeGate: undefined, startTimeoutMs: 100 });
      await assert.rejects(client.store.getIndexMeta(), { code: 'CHAT_SEARCH_NOT_READY' });
      await assert.rejects(client.ready, { code: 'CHAT_SEARCH_START_TIMEOUT' });
      assert.equal(client.status().state, 'failed');
      await assert.rejects(client.store.getIndexMeta(), { code: 'CHAT_SEARCH_START_TIMEOUT' });
      await client.close();

      const exiting = path.join(root, 'exit-worker.mjs');
      fs.writeFileSync(exiting, 'process.exit(3);\n');
      const exitClient = createChatSearchWorkerClient(new Worker(exiting), { writeGate: undefined, startTimeoutMs: 5000 });
      await assert.rejects(exitClient.ready, { code: 'CHAT_SEARCH_WORKER_EXIT' });
      await exitClient.close();
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('fails a hung request after the request timeout instead of waiting forever', async () => {
    const { root } = tmpRoot('cretli-chat-search-hang-');
    const hung = path.join(root, 'hung-worker.mjs');
    fs.writeFileSync(hung, "import { parentPort } from 'node:worker_threads'; parentPort.postMessage({ type: 'ready' }); parentPort.on('message', () => {});\n");
    try {
      const client = createChatSearchWorkerClient(new Worker(hung), { writeGate: undefined, requestTimeoutMs: 100 });
      await client.ready;
      // Without a write gate a mutation is refused before dispatch, and the gate stays balanced.
      await assert.rejects(client.store.setMeta({ chat_id: 'x' }), { code: 'WRITE_GATE_REQUIRED' });
      assert.deepEqual(await client.participant.drain(Date.now()), { drained: true, active: 0 });
      await assert.rejects(client.store.getIndexMeta(), { code: 'CHAT_SEARCH_REQUEST_TIMEOUT' });
      await assert.rejects(client.store.getMeta('x'), { code: 'CHAT_SEARCH_REQUEST_TIMEOUT' });
      await client.close();
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe('chat search storage registry entry', () => {
  it('registers the index for backup with its managed paths', () => {
    const store = getStorageRegistry().stores.find((s) => s.id === 'store.chat-search');
    assert.ok(store);
    assert.equal(store.backend.file, 'storage/chat-search.sqlite');
    for (const p of ['storage/chat-search.sqlite', 'storage/chat-search.sqlite-wal', 'storage/chat-search.sqlite-shm']) assert.ok(store.managedPaths.includes(p), p);
    assert.equal(store.domainOwner, 'lib/persist/chat-search-runtime.js');
    assert.deepEqual(store.writers.unknownGaps, []);
    new WriteGateRegistry().startWriter('chat-search-runtime', 'store.chat-search');
  });
});

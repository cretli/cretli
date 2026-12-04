import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir } from './helpers/temp-dir.js';
import { createLegacyJsonTodosBackend, createTodosStore } from '../lib/persist/todos-store.js';
import { operationDigest, readTodoOperation, requireCurrentOperation, todoOperationDocumentDigest } from '../lib/persist/todo-operation.js';
import { openSqliteTodosBackend, ROW_BACKEND_DOCUMENT_SKIP, TODOS_GENERATION } from './fixtures/todos-sqlite-harness.js';
import { openTodosRuntime } from '../lib/persist/todos-runtime.js';
import { writeTodosBackendMarker, TODOS_SQLITE_FILE } from '../lib/persist/todos-backend-marker.js';
import { exportTodosRollback, activateTodosRollback, readRollbackState } from '../lib/storage/todos-migration.js';
import { WRITE_GATE_TEST_EXEMPTION } from '../lib/storage/maintenance-coordinator.js';

async function setup(kind, t) {
  const dataDir = makeTempDir('cretli-operation-data-');
  const cwd = makeTempDir('cretli-operation-workspace-');
  let runtime;
  let loseReply = false;
  let fence = 0;
  const open = async () => {
    if (kind === 'json') runtime = { backend: createLegacyJsonTodosBackend(), close: async () => {} };
    else if (kind === 'sqlite') runtime = await openSqliteTodosBackend({ dataDir, bootstrap: fence === 0, wrapStore: (store) => ({ ...store }),
      afterCommitHook: () => { if (loseReply) throw new Error('Lost commit acknowledgement'); } });
    else runtime = await openTodosRuntime({ dataDir, fence: fence + 1, writeGate: WRITE_GATE_TEST_EXEMPTION });
    fence += 1;
    return createTodosStore(runtime.backend);
  };
  if (kind === 'rollback') {
    const initial = await openSqliteTodosBackend({ dataDir });
    await initial.close();
    writeTodosBackendMarker(dataDir, { backend: 'sqlite', datasetGeneration: TODOS_GENERATION, storeFile: TODOS_SQLITE_FILE }, { expectedRevision: 0 });
    const exportDir = path.join(dataDir, 'export');
    exportTodosRollback({ dataDir, outDir: exportDir });
    activateTodosRollback({ dataDir, exportDir });
  }
  const store = await open();
  t.after(async () => runtime.close());
  return { dataDir, cwd, store, get rawStore() { return runtime.store; }, loseReply: () => { loseReply = true; },
    reopen: async () => { loseReply = false; await runtime.close(); return open(); } };
}

for (const kind of ['json', 'sqlite', 'rollback']) {
  test(`operation receipt (${kind}): creation lost after commit is recovered after reopening`, { skip: kind === 'sqlite' ? ROW_BACKEND_DOCUMENT_SKIP : false }, async (t) => {
    const fixture = await setup(kind, t);
    const { dataDir, cwd } = fixture;
    let store = fixture.store;
    const creationOperation = { operationId: 'lost-creation', requestDigest: operationDigest('create-once') };
    const input = { title: 'Created once', creationOperation, idempotencyKey: 'creation-key' };
    if (kind === 'sqlite') fixture.loseReply();
    else {
      const rename = fs.renameSync;
      t.mock.method(fs, 'renameSync', (from, to) => {
        rename(from, to);
        if (path.dirname(String(to)) === path.join(dataDir, 'todos')) throw new Error('Lost creation acknowledgement');
      });
    }
    await assert.rejects(store.addTodo(dataDir, cwd, input), /Lost .*acknowledgement/);
    t.mock.restoreAll();
    store = await fixture.reopen();
    const rows = (await store.listTodos(dataDir, cwd)).items;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].creationOperation.resultRevision, rows[0].updatedAt);
    const replay = await store.addTodo(dataDir, cwd, input);
    assert.equal(replay.item.id, rows[0].id);
    assert.equal((await store.listTodos(dataDir, cwd)).items.length, 1);
    if (kind === 'rollback') assert.equal(readRollbackState(dataDir).pendingTodoOperation, undefined);
  });

  test(`operation receipt (${kind}): a failed commit leaves neither receipt nor effect, then retry succeeds`, { skip: kind === 'sqlite' ? ROW_BACKEND_DOCUMENT_SKIP : false }, async (t) => {
    const fixture = await setup(kind, t);
    const { dataDir, cwd, store } = fixture;
    const item = (await store.addTodo(dataDir, cwd, { title: 'Before commit' })).items[0];
    const operation = { operationId: 'before-commit', requestDigest: operationDigest('before') };
    const patch = { expectedUpdatedAt: item.updatedAt, operation, appendChangelog: { kind: 'note', text: 'retry once' } };
    if (kind === 'sqlite') t.mock.method(fixture.rawStore, 'batch', async () => { throw new Error('Rejected before commit'); });
    else {
      const rename = fs.renameSync;
      t.mock.method(fs, 'renameSync', (from, to) => {
        if (path.dirname(String(to)) === path.join(dataDir, 'todos')) throw new Error('Rejected before commit');
        return rename(from, to);
      });
    }
    await assert.rejects(store.updateTodo(dataDir, cwd, item.id, patch), /Rejected before commit/);
    t.mock.restoreAll();
    assert.equal(readTodoOperation(await store.getTodo(dataDir, cwd, item.id), operation, item.updatedAt), null);
    assert.equal((await store.getTodo(dataDir, cwd, item.id)).updatedAt, item.updatedAt);
    await store.updateTodo(dataDir, cwd, item.id, patch);
    const saved = await store.getTodo(dataDir, cwd, item.id);
    assert.equal(saved.changelog.filter((entry) => entry.text === 'retry once').length, 1);
    requireCurrentOperation(saved, readTodoOperation(saved, operation, item.updatedAt));
  });

  test(`operation receipt (${kind}): concurrent requests and durable creation identity do not duplicate effects`, { skip: kind === 'sqlite' ? ROW_BACKEND_DOCUMENT_SKIP : false }, async (t) => {
    const { dataDir, cwd, store } = await setup(kind, t);
    const item = (await store.addTodo(dataDir, cwd, { title: 'Concurrent operation' })).items[0];
    const operation = { operationId: 'concurrent', requestDigest: operationDigest('same') };
    const patch = { expectedUpdatedAt: item.updatedAt, operation, appendChangelog: { kind: 'note', text: 'concurrent-once' } };
    await Promise.all([store.updateTodo(dataDir, cwd, item.id, patch), store.updateTodo(dataDir, cwd, item.id, patch)]);
    assert.equal((await store.getTodo(dataDir, cwd, item.id)).changelog.filter((entry) => entry.text === 'concurrent-once').length, 1);
    const creationOperation = { operationId: 'port-create', requestDigest: operationDigest('port') };
    const input = { title: 'Port', sourceTodoId: item.id, creationOperation, idempotencyKey: 'original-key' };
    const created = (await store.addTodo(dataDir, cwd, input)).item;
    const replayed = (await store.addTodo(dataDir, cwd, { ...input, idempotencyKey: 'map-key-no-longer-present' })).item;
    assert.equal(replayed.id, created.id, 'provenance is independent of the ordinary idempotency ledger');
    await assert.rejects(store.addTodo(dataDir, cwd, { ...input, creationOperation: { ...creationOperation, requestDigest: operationDigest('other-port') } }), { code: 'CONFLICT' });
    assert.equal((await store.listTodos(dataDir, cwd)).items.filter((row) => row.sourceTodoId === item.id).length, 1);
  });

  test(`operation receipt (${kind}): exact revisions, replay, digest conflict and detached reads survive reopening`, { skip: kind === 'sqlite' ? ROW_BACKEND_DOCUMENT_SKIP : false }, async (t) => {
    const fixture = await setup(kind, t);
    const { dataDir, cwd } = fixture;
    let store = fixture.store;
    const item = (await store.addTodo(dataDir, cwd, { title: 'Receipt' })).items[0];
    const operation = { operationId: 'operation-1', requestDigest: operationDigest({ note: 'once' }), result: { value: 'recorded' } };
    const patch = { expectedUpdatedAt: item.updatedAt, operation, appendChangelog: { kind: 'note', text: 'once' } };
    await store.updateTodo(dataDir, cwd, item.id, patch);
    const saved = await store.getTodo(dataDir, cwd, item.id);
    const receipt = readTodoOperation(saved, operation, item.updatedAt);
    assert.equal(receipt.resultRevision, saved.updatedAt);
    assert.equal(receipt.expectedRevision, item.updatedAt);
    assert.equal(receipt.documentDigest, todoOperationDocumentDigest(await store.exportSnapshot(dataDir, cwd)));
    const revision = await store.getRevision(dataDir, cwd);
    await store.updateTodo(dataDir, cwd, item.id, patch);
    assert.equal(await store.getRevision(dataDir, cwd), revision, 'a replay never rewrites the todo document');
    await assert.rejects(store.updateTodo(dataDir, cwd, item.id, { ...patch, operation: { ...operation, requestDigest: operationDigest('other') } }), { code: 'CONFLICT' });
    saved.operationReceipts[operation.operationId].result.value = 'tampered response';
    assert.equal((await store.getTodo(dataDir, cwd, item.id)).operationReceipts[operation.operationId].result.value, 'recorded');
    store = await fixture.reopen();
    const reopened = await store.getTodo(dataDir, cwd, item.id);
    assert.equal(readTodoOperation(reopened, operation, item.updatedAt).resultRevision, receipt.resultRevision);
    await store.updateTodo(dataDir, cwd, item.id, { title: reopened.title, expectedUpdatedAt: reopened.updatedAt });
    const foreign = await store.getTodo(dataDir, cwd, item.id);
    assert.notEqual(foreign.updatedAt, receipt.resultRevision);
    assert.throws(() => requireCurrentOperation(foreign, receipt), { code: 'CONFLICT' });
    const foreignRevision = await store.getRevision(dataDir, cwd);
    await store.updateTodo(dataDir, cwd, item.id, patch);
    assert.equal(await store.getRevision(dataDir, cwd), foreignRevision);
    assert.equal((await store.getTodo(dataDir, cwd, item.id)).changelog.filter((entry) => entry.text === 'once').length, 1);
  });

  test(`operation receipt (${kind}): loss immediately after durable commit recovers without repeating the write`, { skip: kind === 'sqlite' ? ROW_BACKEND_DOCUMENT_SKIP : false }, async (t) => {
    const fixture = await setup(kind, t);
    const { dataDir, cwd } = fixture;
    let store = fixture.store;
    const item = (await store.addTodo(dataDir, cwd, { title: 'Crash receipt' })).items[0];
    const operation = { operationId: 'commit-loss', requestDigest: operationDigest('once') };
    const patch = { expectedUpdatedAt: item.updatedAt, operation, appendChangelog: { kind: 'note', text: 'one effect' } };
    if (kind === 'sqlite') fixture.loseReply();
    else {
      const rename = fs.renameSync;
      t.mock.method(fs, 'renameSync', (from, to) => {
        rename(from, to);
        if (path.dirname(String(to)) === path.join(dataDir, 'todos')) throw new Error('Lost commit acknowledgement');
      });
    }
    await assert.rejects(store.updateTodo(dataDir, cwd, item.id, patch), /Lost commit acknowledgement/);
    t.mock.restoreAll();
    store = await fixture.reopen();
    const saved = await store.getTodo(dataDir, cwd, item.id);
    assert.equal(requireCurrentOperation(saved, readTodoOperation(saved, operation, item.updatedAt)).resultRevision, saved.updatedAt);
    await store.updateTodo(dataDir, cwd, item.id, patch);
    assert.equal((await store.getTodo(dataDir, cwd, item.id)).changelog.filter((entry) => entry.text === 'one effect').length, 1);
    if (kind === 'rollback') assert.equal(readRollbackState(dataDir).pendingTodoOperation, undefined);
  });
}

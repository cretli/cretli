import './helpers/isolated-data-dir.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exportSnapshot, listTodos, TODOS_DOCUMENT_READ_LIMIT_BYTES } from '../lib/persist/todos-store.js';
import { todosDocumentPath } from '../lib/persist/todos-persist.js';
import { getTodoRepository } from '../lib/persist/todo-repository.js';
import { writeFixtureDocument } from './helpers/todo-repository-fixture.js';

const dataDir = /** @type {string} */ (process.env.CRETLI_DATA_DIR);

describe('whole-document read limit of the todos shim', () => {
  it('fails closed when the document size cannot be checked', async (t) => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-todo-stat-limit-'));
    t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
    writeFixtureDocument(dataDir, ws, [{ id: 'stat-0001', title: 'Cached', status: 'idea' }]);
    assert.equal((await listTodos(dataDir, ws)).items.length, 1);
    const file = todosDocumentPath(dataDir, ws);
    const statSync = fs.statSync;
    t.mock.method(fs, 'statSync', function (target, ...args) {
      if (target === file) throw Object.assign(new Error('Cannot inspect document'), { code: 'EACCES' });
      return Reflect.apply(statSync, fs, [target, ...args]);
    });
    await assert.rejects(listTodos(dataDir, ws), { code: 'EACCES' });
    await assert.rejects(exportSnapshot(dataDir, ws), { code: 'EACCES' });
  });

  it('refuses listTodos/exportSnapshot above 64 MB and serves documents below it', async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-todo-read-limit-'));
    writeFixtureDocument(dataDir, ws, [{ id: 'limit-0001', title: 'Small', status: 'idea', updatedAt: '2026-01-01T00:00:00.000Z' }]);
    assert.equal((await listTodos(dataDir, ws)).items.length, 1);
    const file = /** @type {string} */ (todosDocumentPath(dataDir, ws));
    // Sparse growth: the size check must refuse before any parse.
    fs.truncateSync(file, TODOS_DOCUMENT_READ_LIMIT_BYTES + 1);
    await assert.rejects(listTodos(dataDir, ws), { code: 'DOCUMENT_TOO_LARGE' });
    await assert.rejects(exportSnapshot(dataDir, ws), { code: 'DOCUMENT_TOO_LARGE' });
    await assert.rejects(getTodoRepository(dataDir).listPage(ws, { limit: 5 }), { code: 'DOCUMENT_TOO_LARGE' });
  });
});

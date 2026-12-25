process.env.CRETLI_DELEGATION_STORE = 'sqlite';
await import('./helpers/isolated-data-dir.js');
import assert from 'node:assert/strict';
const { openDelegationSqlite, loadDelegationsSqliteCached, upsertDelegationSqlite } = await import('../lib/persist/delegation-sqlite.js');

const database = openDelegationSqlite();
const mk = (id, status) => ({ id, revision: 1, status, parentChatId: 'p', createdAt: `2026-01-01T00:00:0${id.length}Z`, workspaceFolder: '/tmp/ws' });
upsertDelegationSqlite(database, mk('a', 'running'));

const first = loadDelegationsSqliteCached(database);
const second = loadDelegationsSqliteCached(database);
assert.equal(first.length, 1);
// Unchanged store: same parsed rows, but each caller gets its own array.
assert.notEqual(first, second);
assert.equal(first[0], second[0]);
second.pop();
assert.equal(loadDelegationsSqliteCached(database).length, 1);

// A write invalidates the memo.
upsertDelegationSqlite(database, mk('bb', 'running'));
assert.deepEqual(loadDelegationsSqliteCached(database).map((r) => r.id), ['a', 'bb']);
upsertDelegationSqlite(database, { ...mk('a', 'completed'), revision: 2 });
assert.equal(loadDelegationsSqliteCached(database).find((r) => r.id === 'a').status, 'completed');
const { setDelegationStoreBackend } = await import('../lib/persist/delegation-store-backend.js');
const { listQueuedDelegations } = await import('../lib/persist/delegations-persist.js');
setDelegationStoreBackend('sqlite');
assert.deepEqual(listQueuedDelegations(), []);
for (const id of ['ddd', 'c', 'b']) upsertDelegationSqlite(database, mk(id, 'queued'));
assert.deepEqual(listQueuedDelegations().map(row => row.id), ['c', 'b', 'ddd']);
upsertDelegationSqlite(database, { ...mk('c', 'starting'), revision: 2 });
assert.deepEqual(listQueuedDelegations().map(row => row.id), ['b', 'ddd']);
const plan = database.prepare("EXPLAIN QUERY PLAN SELECT id, revision FROM delegations WHERE status = 'queued' ORDER BY created_at, rowid").all();
assert.ok(plan.some(row => row.detail.includes('idx_delegations_queued_created')));

// Workspace lists: repeated reads share parsed rows, writes and other folders are seen at once.
const { queryWorkspaceDelegationsSqlite } = await import('../lib/persist/delegation-sqlite.js');
const ids = (folder) => queryWorkspaceDelegationsSqlite(database, [folder]).map((row) => row.id);
const listed = queryWorkspaceDelegationsSqlite(database, ['/tmp/ws']);
listed.pop();
assert.deepEqual(ids('/tmp/ws'), loadDelegationsSqliteCached(database).map((row) => row.id));
assert.deepEqual(ids('/tmp/other'), []);
upsertDelegationSqlite(database, { ...mk('other', 'queued'), workspaceFolder: '/tmp/other' });
assert.deepEqual(ids('/tmp/other'), ['other']);
assert.equal(ids('/tmp/ws').includes('other'), false);
// A write through another connection is noticed too.
const { DatabaseSync } = await import('node:sqlite');
const { getDelegationSqlitePath } = await import('../lib/persist/delegation-sqlite.js');
const external = new DatabaseSync(getDelegationSqlitePath());
external.exec("DELETE FROM delegations WHERE id = 'other'");
external.close();
assert.deepEqual(ids('/tmp/other'), []);
console.log('delegation-sqlite-list-memo ok');

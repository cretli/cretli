await import('./helpers/isolated-data-dir.js');
process.env.CRETLI_DELEGATION_STORE = 'sqlite';
import assert from 'node:assert/strict';
const { openDelegationSqlite, upsertDelegationSqlite } = await import('../lib/persist/delegation-sqlite.js');
const {
  listDelegationsForChatIds, listDelegationsForLeavesAndControllers, listDelegationsForWorkspace,
  listDelegationsForBootReconciliation, listDelegationsForFamilyRecovery,
  listDelegationsForRetention,
} = await import('../lib/persist/delegations-persist.js');
const db = openDelegationSqlite();
const put = (id, fields = {}) => upsertDelegationSqlite(db, {
  id, revision: 1, status: 'completed', parentChatId: 'parent', childChatId: id,
  workspaceFolder: '/tmp/query-workspace', createdAt: '2026-01-01T00:00:00Z',
  archivedAt: '2026-02-01T00:00:00Z', historyDeliveredAt: '2026-02-01T00:00:00Z', ...fields,
});
const LEAF_ACTIVE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
put('settled');
put('active', { status: 'running', leafId: LEAF_ACTIVE });
put('unarchived', { archivedAt: '' });
put('verify', { verifyPending: { attemptId: 'a' } });
put('history', { historyDeliveredAt: '' });
put('detail', { verifyResult: { status: 'failed', baseline: { source: 'none' }, results: [{ id: 'check', ok: false, outputTail: 'detail' }] } });
put('manifest', { verifyResult: { manifest: [] } });
put('attempts', { attempts: Array.from({ length: 21 }, () => ({})) });
put('pending', { outbox: [{ deliveredAt: '' }] });
put('controller', { controllerChatId: 'controller-chat' });
const ids = (rows) => rows.map((row) => row.id).sort();
assert.deepEqual(ids(listDelegationsForBootReconciliation(['settled'])), ['active', 'history', 'pending', 'settled', 'verify']);
assert.deepEqual(ids(listDelegationsForFamilyRecovery(['settled'])), ['active', 'pending', 'settled', 'unarchived']);
assert.deepEqual(ids(listDelegationsForRetention({ maxAttempts: 20, maxOutbox: 40 })), ['active', 'attempts', 'detail', 'manifest', 'pending', 'unarchived']);
assert.deepEqual(ids(listDelegationsForChatIds(['controller-chat', 'controller'])), ['controller']);
assert.equal(listDelegationsForChatIds(['controller'])[0].status, 'completed');
assert.deepEqual(listDelegationsForChatIds([]), []);
// Exercise the real retention consumer against SQLite, not only its prefilter.
const { applyDelegationRetention } = await import('../lib/delegation-retention.js');
const { getDelegationById } = await import('../lib/persist/delegations-persist.js');
const retained = await applyDelegationRetention({ now: Date.parse('2026-12-01T00:00:00Z') });
assert.equal(retained.archived, 1);
assert.equal(getDelegationById('detail').verifyResult.results[0].outputTail, '');
assert.equal(getDelegationById('attempts').attempts.length, 20);
assert.equal(getDelegationById('pending').outbox[0].deliveredAt, '');
// Mutability contract: family rows are frozen, reconcile/retention rows are
// private mutable copies that never leak into the parsed-row cache.
const familyRow = listDelegationsForFamilyRecovery(['settled']).find((row) => row.id === 'active');
assert.ok(Object.isFrozen(familyRow));
const reconcileRow = listDelegationsForBootReconciliation(['settled']).find((row) => row.id === 'pending');
assert.ok(!Object.isFrozen(reconcileRow));
reconcileRow.outbox[0].deliveredAt = 'mutated';
assert.equal(listDelegationsForBootReconciliation(['settled']).find((row) => row.id === 'pending').outbox[0].deliveredAt, '');
const retentionRow = listDelegationsForRetention({ maxAttempts: 20, maxOutbox: 40 }).find((row) => row.id === 'pending');
retentionRow.outbox[0].deliveredAt = 'mutated';
assert.equal(listDelegationsForRetention({ maxAttempts: 20, maxOutbox: 40 }).find((row) => row.id === 'pending').outbox[0].deliveredAt, '');
// An unrelated corrupt blob proves chat/workspace reads do not parse the table.
put('unrelated', { parentChatId: 'other', workspaceFolder: '/tmp/other-workspace' });
db.prepare('UPDATE delegations SET json = ? WHERE id = ?').run('invalid-json', 'unrelated');
assert.deepEqual(ids(listDelegationsForChatIds(['controller-chat', ...Array.from({ length: 12000 }, (_, i) => `missing-${i}`)])), ['controller']);
assert.deepEqual(ids(listDelegationsForLeavesAndControllers({ leafIds: [LEAF_ACTIVE], controllerChatIds: ['controller-chat'] })), ['active', 'controller']);
assert.deepEqual(ids(listDelegationsForLeavesAndControllers({ leafIds: [LEAF_ACTIVE] })), ['active']);
assert.deepEqual(ids(listDelegationsForLeavesAndControllers({ controllerChatIds: ['controller-chat'] })), ['controller']);
assert.deepEqual(listDelegationsForLeavesAndControllers({}), []);
assert.equal(listDelegationsForWorkspace('/tmp/query-workspace').length, 10);
assert.deepEqual(listDelegationsForWorkspace('/tmp/missing-workspace'), []);
console.log('delegation-hot-path-queries ok');

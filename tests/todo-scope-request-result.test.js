import test from 'node:test';
import assert from 'node:assert/strict';
import { isScopeRequestConflict } from '../app_front/features/todo/services/todoScopeRequestResult.js';

test('scope-request conflict is recognised in both response formats', () => {
  assert.equal(isScopeRequestConflict({ ok: false, code: 'CONFLICT', error: 'x' }), true);
  assert.equal(isScopeRequestConflict({ ok: false, conflict: true, currentUpdatedAt: 't', error: 'x' }), true);
  assert.equal(isScopeRequestConflict({ ok: false, status: 409 }), true);
  assert.equal(isScopeRequestConflict({ ok: false, code: 'NOT_FOUND' }), false);
  assert.equal(isScopeRequestConflict({ ok: false, error: 'boom' }), false);
  assert.equal(isScopeRequestConflict(null), false);
});

import { runScopeRequestDecision } from '../app_front/features/todo/services/todoScopeRequestResult.js';

function makeDeps(overrides = {}) {
  const calls = [];
  const deps = {
    api: {
      acceptTodoScopeRequest: async (...a) => { calls.push(['accept', ...a]); return overrides.result ?? { ok: true }; },
      rejectTodoScopeRequest: async (...a) => { calls.push(['reject', ...a]); return overrides.result ?? { ok: true }; },
    },
    workspaceFolder: '/ws',
    refresh: async () => { calls.push(['refresh']); deps.statusLine = ''; },
    afterSuccess: async (id) => { calls.push(['after', id]); },
    setStatus: (msg, isErr) => { calls.push(['status', msg, Boolean(isErr)]); deps.statusLine = msg; },
    t: (key) => key,
    askReject: () => ' too broad ',
    statusLine: '',
  };
  Object.assign(deps, overrides.deps);
  return { deps, calls };
}

test('accept calls the API with files and revision, then refreshes', async () => {
  const { deps, calls } = makeDeps();
  let done = 0;
  await runScopeRequestDecision(deps, { id: 't1', revision: 'r1', action: 'accept', files: ['lib/b.js'], done: () => { done += 1; } });
  assert.deepEqual(calls[1], ['accept', 't1', '/ws', { files: ['lib/b.js'], expectedUpdatedAt: 'r1' }]);
  assert.deepEqual(calls.slice(2).map((c) => c[0]), ['refresh', 'after', 'status']);
  assert.equal(deps.statusLine, 'todo.scopeRequestAccepted');
  assert.equal(done, 1);
});

test('reject sends the trimmed reason and revision, then refreshes; cancelling skips the call but releases busy', async () => {
  const { deps, calls } = makeDeps();
  await runScopeRequestDecision(deps, { id: 't1', revision: 'r1', action: 'reject' });
  assert.deepEqual(calls[1], ['reject', 't1', '/ws', { reason: 'too broad', expectedUpdatedAt: 'r1' }]);
  assert.ok(calls.some((c) => c[0] === 'refresh'));
  const cancelled = makeDeps({ deps: { askReject: () => null } });
  let done = 0;
  await runScopeRequestDecision(cancelled.deps, { id: 't1', action: 'reject', done: () => { done += 1; } });
  assert.equal(cancelled.calls.length, 0);
  assert.equal(done, 1);
});

for (const [name, result] of [['code', { ok: false, code: 'CONFLICT', error: 'x' }], ['flag', { ok: false, conflict: true, error: 'x' }]]) {
  test(`conflict (${name} format) refreshes and the message survives the refresh`, async () => {
    const { deps, calls } = makeDeps({ result });
    await runScopeRequestDecision(deps, { id: 't1', revision: 'r1', action: 'accept' });
    assert.ok(calls.some((c) => c[0] === 'refresh'));
    assert.deepEqual(calls.at(-1), ['status', 'todo.scopeRequestConflict', true]);
    assert.equal(deps.statusLine, 'todo.scopeRequestConflict');
  });
}

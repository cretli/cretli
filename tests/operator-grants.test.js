import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ISOLATED_DATA_DIR as dataDir } from './helpers/isolated-data-dir.js';
import { createCretliMcpToolHandlers, listCretliMcpToolDefs } from '../lib/mcp/builtin/catalog.js';
import { setBuiltinMcpRuntimeDeps } from '../lib/mcp/builtin/runtime-deps.js';
import { callExternalOperatorTool } from '../lib/mcp/mcp-external-operator-tools.js';
import { createOperatorClientMethods } from '../lib/operator/operator-client-methods.js';
import { openOperatorStore } from '../lib/operator/operator-internal-store.js';
import {
  OPERATOR_ACT_ACTIONS, OPERATOR_GRANT_IDS, OPERATOR_NEVER_ACTIONS, OPERATOR_PROTECTED_PATHS,
  decideOperatorAct, defineOperatorActTable, findProtectedPathTouches, listOperatorGrantAudit,
  readOperatorGrants, setOperatorGrant,
} from '../lib/operator/operator-grants.js';
import { checkOperatorRestartAllowed } from '../lib/operator/operator-restart-guard.js';
import { registerOperatorInternalRoutes } from '../lib/routes/operator-internal-routes.js';
import { addTodo, getTodo } from '../lib/persist/todos-store.js';
import { getWorkspaceWatcher, upsertWorkspaceWatcher } from '../lib/persist/workspace-watchers-persist.js';
import { operatorRunChatRow } from './helpers/operator-run-chat-fixture.js';

setBuiltinMcpRuntimeDeps({ dataDir });

const ALL_ON = Object.fromEntries(OPERATOR_GRANT_IDS.map((id) => [id, { granted: true }]));

/** Fresh store + workspace per test: the operator store lives in a private data dir. */
function fixture() {
  const storeDir = fs.mkdtempSync(path.join(dataDir, 'grants-'));
  const workspaceFolder = `/tmp/operator-grants-${randomUUID()}`;
  const row = operatorRunChatRow({ workspaceFolder });
  const client = createOperatorClientMethods({ chatId: row.id }, { findChatById: async () => row, dataDir: () => storeDir });
  const handlers = createCretliMcpToolHandlers(client, { mode: 'agent' });
  const store = { dataDir: storeDir };
  const audit = () => {
    const db = openOperatorStore(store);
    try { return db.prepare('SELECT * FROM operator_audit ORDER BY id').all().map((r) => ({ ...r, detail: JSON.parse(r.detail) })); } finally { db.close(); }
  };
  const grant = (grantId, granted = true) => setOperatorGrant({ grantId, granted, principal: 'owner', actor: 'test' }, store);
  const act = (action, params) => handlers.operator_act({ action, params });
  return { storeDir, store, workspaceFolder, handlers, audit, grant, act };
}

const errorText = (result) => JSON.stringify(result);
const assertGrantRequired = (result, grantId) => {
  assert.equal(result.isError, true);
  assert.match(errorText(result), /operator_grant_required/);
  assert.match(errorText(result), new RegExp(grantId));
};
const assertForbidden = (result) => {
  assert.equal(result.isError, true, errorText(result));
  assert.match(errorText(result), /FORBIDDEN/);
};

test('grant table: every act action maps to exactly one known grant and never to a never-list action or tool', () => {
  for (const [action, spec] of Object.entries(OPERATOR_ACT_ACTIONS)) {
    assert.ok(OPERATOR_GRANT_IDS.includes(spec.grant), action);
    assert.ok(!Object.hasOwn(OPERATOR_NEVER_ACTIONS, action), action);
  }
  for (const id of OPERATOR_GRANT_IDS) assert.ok(Object.values(OPERATOR_ACT_ACTIONS).some((spec) => spec.grant === id), `${id} covers at least one action`);
  // A table that tries to grant a never action, a never tool or an unknown grant cannot load.
  assert.throws(() => defineOperatorActTable({ approve_plan: { grant: 'G1', tool: 'x', params: [] } }), /never list/);
  assert.throws(() => defineOperatorActTable({ confirm: { grant: 'G2', tool: 'operator_todo_integrated', params: [] } }), /never-list tool/);
  assert.throws(() => defineOperatorActTable({ policy_upgrade: { grant: 'G4', tool: 'x', params: [] } }), /never list/);
  assert.throws(() => defineOperatorActTable({ thing: { grant: 'G9', tool: 'x', params: [] } }), /unknown grant/);
  assert.ok(Object.isFrozen(OPERATOR_ACT_ACTIONS));
});

test('decideOperatorAct: never list is forbidden even with every grant, act needs its own grant', () => {
  for (const action of ['approve_plan', 'confirm_integration', 'reject_integration', 'policy_upgrade', 'push', 'data_delete', 'backup_restore', 'secrets', 'watcher_mode', 'set_grants', 'set_prompt', 'kill_switch']) {
    assert.equal(decideOperatorAct({ action }, ALL_ON).outcome, 'forbidden', action);
  }
  const g4 = decideOperatorAct({ action: 'watcher_pause', params: { paused: true } }, { G1: { granted: true } });
  assert.deepEqual([g4.outcome, g4.reason, g4.grant], ['denied', 'operator_grant_required', 'G4']);
  assert.equal(decideOperatorAct({ action: 'watcher_pause', params: { paused: true } }, { G4: { granted: true } }).outcome, 'allowed');
  assert.equal(decideOperatorAct({ action: 'nope' }, ALL_ON).reason, 'operator_act_unknown');
  assert.equal(decideOperatorAct({ action: 'todo_reserve', params: { todo_id: 'x', workspace: '/etc' } }, ALL_ON).reason, 'operator_act_invalid_params');
  assert.equal(decideOperatorAct({ action: 'restart_request', params: { reason: 'r', mode: 'fast' } }, ALL_ON).outcome, 'forbidden');
});

test('G1: todo_reserve is denied without the grant and executes with it', async () => {
  const f = fixture();
  const todo = (await addTodo(dataDir, f.workspaceFolder, { title: 'Leaf', status: 'ready' })).item;
  assertGrantRequired(await f.act('todo_reserve', { todo_id: todo.id, reason: 'triage' }), 'G1');
  assert.equal((await getTodo(dataDir, f.workspaceFolder, todo.id)).reservedBy ?? null, null, 'nothing changed');
  f.grant('G1');
  const ok = await f.act('todo_reserve', { todo_id: todo.id, hours: 1, reason: 'triage' });
  assert.equal(ok.isError, false, errorText(ok));
  const after = await getTodo(dataDir, f.workspaceFolder, todo.id);
  assert.equal(after.reservedBy?.kind, 'operator');
  assert.equal(after.reservedBy?.clientId, 'operator_internal');
  const rows = f.audit().filter((r) => r.tool === 'operator_act');
  assert.deepEqual(rows.map((r) => r.outcome), ['denied', 'allowed', 'succeeded']);
  for (const r of rows) {
    assert.equal(r.run_id, 'operator-run-1');
    assert.equal(r.detail.grant, 'G1');
    assert.equal(r.detail.principal, 'internal_operator');
    assert.match(r.detail.args, new RegExp(todo.id));
  }
  assert.ok(readOperatorGrants(f.store).grants.G1.lastUsedAt, 'last use recorded');
});

test('G2: integrate_tree is denied without the grant; with it the call reaches the integration starter', async () => {
  const f = fixture();
  const todo = (await addTodo(dataDir, f.workspaceFolder, { title: 'Root', status: 'done' })).item;
  let started = null;
  setBuiltinMcpRuntimeDeps({ dataDir, startIntegrateBatch: async (input) => { started = input; return { status: 409, body: { ok: false, error: 'integration_locked' } }; } });
  try {
    assertGrantRequired(await f.act('integrate_tree', { todo_id: todo.id, harness: 'claude', idempotency_key: 'k1' }), 'G2');
    assert.equal(started, null);
    f.grant('G2');
    const result = await f.act('integrate_tree', { todo_id: todo.id, harness: 'claude', idempotency_key: 'k2' });
    assert.equal(started?.body?.rootId, todo.id, 'the starter ran');
    assert.match(errorText(result), /integration_locked/);
    assert.equal(f.audit().at(-1).outcome, 'failed');
  } finally {
    setBuiltinMcpRuntimeDeps({ dataDir });
  }
});

test('G3: restart_request is denied without the grant; with it the supervised/protected-path guard decides', async () => {
  const f = fixture();
  assertGrantRequired(await f.act('restart_request', { reason: 'load lib change' }), 'G3');
  f.grant('G3');
  const result = await f.act('restart_request', { reason: 'load lib change' });
  // Tests run unsupervised: the guard refuses and the owner decides; the grant gate passed.
  assert.match(errorText(result), /operator_restart_unsupervised/);
  assert.deepEqual(f.audit().filter((r) => r.tool === 'operator_act').map((r) => r.outcome), ['denied', 'allowed', 'failed']);
  assertForbidden(await f.act('restart_request', { reason: 'x', mode: 'fast' }));
});

test('G3 protected paths: the pure check and the guard convert protected deltas into an owner decision', async () => {
  assert.deepEqual(findProtectedPathTouches(['lib/foo.js', 'app_front/x.js']), { protected: false, touched: [] });
  const hit = findProtectedPathTouches(['lib/operator/operator-grants.js', './lib/auth.js', 'lib\\cretli-supervisor.js', 'lib/foo.js']);
  assert.equal(hit.protected, true);
  assert.deepEqual(hit.touched, ['lib/operator/operator-grants.js', 'lib/auth.js', 'lib/cretli-supervisor.js']);
  for (const entry of ['lib/operator/', 'lib/routes/decisions-routes.js', 'lib/auth.js', 'lib/cretli-supervisor.js']) assert.ok(OPERATOR_PROTECTED_PATHS.includes(entry), entry);
  assert.deepEqual(await checkOperatorRestartAllowed({ supervised: true, deltaFiles: ['lib/foo.js'] }), { ok: true });
  assert.equal((await checkOperatorRestartAllowed({ supervised: true, deltaFiles: ['lib/decisions/decision-store.js'] })).reason, 'operator_restart_protected_path');
  assert.equal((await checkOperatorRestartAllowed({ supervised: true, deltaFiles: null })).reason, 'operator_restart_delta_unknown');
  assert.equal((await checkOperatorRestartAllowed({ supervised: false, deltaFiles: [] })).reason, 'operator_restart_unsupervised');
});

test('G4: watcher_pause is denied without the grant and executes with it; revoke applies to the next call', async () => {
  const f = fixture();
  upsertWorkspaceWatcher(f.workspaceFolder, { mode: 'observe' }, { dataDir });
  assertGrantRequired(await f.act('watcher_pause', { paused: true, reason: 'maintenance' }), 'G4');
  assert.notEqual(getWorkspaceWatcher(f.workspaceFolder, { dataDir })?.paused, true);
  f.grant('G4');
  const ok = await f.act('watcher_pause', { paused: true, reason: 'maintenance' });
  assert.equal(ok.isError, false, errorText(ok));
  assert.equal(getWorkspaceWatcher(f.workspaceFolder, { dataDir })?.paused, true);
  f.grant('G4', false);
  assertGrantRequired(await f.act('watcher_pause', { paused: false, reason: 'resume' }), 'G4');
  assert.equal(getWorkspaceWatcher(f.workspaceFolder, { dataDir })?.paused, true, 'revoked: nothing changed');
});

test('G4 rejects sensitive Watcher fields and the mode field by field, even with every grant on', async () => {
  const f = fixture();
  for (const id of OPERATOR_GRANT_IDS) f.grant(id);
  for (const patch of [{ requirePlanApproval: false }, { planApprovalScope: 'root' }, { requireReviewForDone: false }, { requireIndependentReview: false },
    { autoIntegrate: true }, { autoRestart: true }, { worktree: { prepareCommand: ['sh'] } }, { worktree: { dirtyPolicy: 'head' } }, { mode: 'autopilot' }, { enabled: false }]) {
    const result = await f.act('watcher_policy', { patch, reason: 'x' });
    assertForbidden(result);
    assert.match(errorText(result), new RegExp(Object.keys(patch)[0]));
  }
  assertForbidden(await f.act('watcher_limits', { limits: { mode: 1 } }));
  assertForbidden(await f.act('watcher_mode', { mode: 'autopilot' }));
  // A direct builtin Watcher call with mode is also forbidden, not merely off the allowlist.
  assertForbidden(await f.handlers.watcher_set({ mode: 'autopilot' }));
  assert.ok(f.audit().some((r) => r.outcome === 'forbidden'));
});

test('no grant confirms an integration, approves a plan or accepts a policy upgrade: 403 with every grant on', async () => {
  const f = fixture();
  for (const id of OPERATOR_GRANT_IDS) f.grant(id);
  for (const action of ['approve_plan', 'confirm_integration', 'reject_integration', 'invalidate_integration', 'policy_upgrade', 'push', 'merge_protected_branch', 'data_migrate', 'secrets']) {
    assertForbidden(await f.act(action, {}));
  }
  for (const action of ['confirm', 'reject', 'invalidate', 'no_code']) {
    assertForbidden(await f.handlers.todo_integration({ action, todo_id: 'x', expected_updated_at: 'y' }));
  }
  assertForbidden(await f.handlers.todo_update({ todo_id: 'x', patch: { plan: { approvedAt: new Date().toISOString() } } }));
  const forbiddenRows = f.audit().filter((r) => r.outcome === 'forbidden');
  assert.ok(forbiddenRows.length >= 14, 'every forbidden call is audited');
});

test('the internal operator cannot change its own grants', async () => {
  const f = fixture();
  assert.throws(() => setOperatorGrant({ grantId: 'G1', granted: true, principal: 'internal_operator' }, f.store), (err) => err.status === 403 && err.code === 'operator_grant_self_change');
  assert.throws(() => setOperatorGrant({ grantId: 'G1', granted: true }, f.store), (err) => err.status === 403);
  for (const id of OPERATOR_GRANT_IDS) f.grant(id);
  for (const action of ['set_grants', 'set_prompt', 'kill_switch']) assertForbidden(await f.act(action, { G1: false }));
  const names = listCretliMcpToolDefs({ operatorRun: true }).map((tool) => tool.name);
  assert.ok(!names.includes('operator_settings_set') && !names.includes('deleg_settings_set'));
  assert.equal(readOperatorGrants(f.store).grants.G1.granted, true, 'unchanged');
});

test('grant and revoke are audited; unknown grant ids are rejected on set and ignored on load', () => {
  const f = fixture();
  f.grant('G2');
  f.grant('G2', false);
  const rows = listOperatorGrantAudit({ grantId: 'G2' }, f.store);
  assert.deepEqual(rows.map((r) => r.action), ['revoke', 'grant']);
  assert.equal(rows[0].detail.principal, 'owner');
  const state = readOperatorGrants(f.store).grants.G2;
  assert.equal(state.granted, false);
  assert.ok(state.grantedAt && state.revokedAt);
  assert.throws(() => setOperatorGrant({ grantId: 'G9', granted: true, principal: 'owner' }, f.store), /Unknown grant/);
  const db = openOperatorStore(f.store);
  try { db.prepare("INSERT INTO operator_grants(grant_id, granted, updated_at) VALUES ('G9', 1, 'x')").run(); } finally { db.close(); }
  const loaded = readOperatorGrants(f.store);
  assert.deepEqual(loaded.rejected, ['G9']);
  assert.ok(!Object.hasOwn(loaded.grants, 'G9'));
  assert.equal(decideOperatorAct({ action: 'todo_reserve', params: { todo_id: 'x' } }, loaded.grants).reason, 'operator_grant_required');
});

test('external operator reads and sets grants through operator_settings_get / operator_settings_set (audited)', async () => {
  const workspaceFolder = `/tmp/operator-grants-ext-${randomUUID()}`;
  const client = { id: 'ext-1', name: 'external', sessionId: 'ext-session', workspaceFolder, mode: 'operator' };
  const set = await callExternalOperatorTool(/** @type {any} */ (client), 'operator_settings_set', { section: 'operatorGrants', patch: { G4: true }, confirm: true, reason: 'stage 3 start' });
  assert.equal(set.isError, false, set.content[0].text);
  assert.equal(readOperatorGrants({ dataDir }).grants.G4.granted, true);
  assert.match(readOperatorGrants({ dataDir }).grants.G4.grantedBy, /^external_operator:/);
  const get = await callExternalOperatorTool(/** @type {any} */ (client), 'operator_settings_get', { section: 'operatorGrants' });
  assert.match(get.content[0].text, /"G4":\{[^}]*"granted":true/);
  const bad = await callExternalOperatorTool(/** @type {any} */ (client), 'operator_settings_set', { section: 'operatorGrants', patch: { G7: true }, confirm: true, reason: 'x' });
  assert.equal(bad.isError, true);
  const off = await callExternalOperatorTool(/** @type {any} */ (client), 'operator_settings_set', { section: 'operatorGrants', patch: { G4: false }, confirm: true, reason: 'rollback' });
  assert.equal(off.isError, false);
  assert.deepEqual(listOperatorGrantAudit({ grantId: 'G4' }, { dataDir }).slice(0, 2).map((r) => [r.action, r.detail.principal]), [['revoke', 'external_operator'], ['grant', 'external_operator']]);
});

test('owner REST routes: list and toggle grants for a human session, 403 for anyone else', async () => {
  const f = fixture();
  const handlers = new Map();
  let human = true;
  const app = {
    use: (_prefix, fn) => handlers.set('use', fn),
    ...Object.fromEntries(['get', 'post'].map((method) => [method, (url, fn) => handlers.set(`${method}:${url}`, fn)])),
  };
  registerOperatorInternalRoutes(/** @type {any} */ (app), { dataDir: f.storeDir, isHuman: () => human });
  const call = async (method, url, req = {}) => {
    let status = 200; let body;
    const res = { status(code) { status = code; return this; }, json(value) { body = value; return this; } };
    let passed = false;
    await handlers.get('use')({ method: method.toUpperCase(), ...req }, res, () => { passed = true; });
    if (passed) await handlers.get(`${method}:${url}`)({ query: {}, params: {}, body: {}, ...req }, res);
    return { status, body };
  };
  const posted = await call('post', '/api/operator/internal/grants/:id', { params: { id: 'G1' }, body: { granted: true } });
  assert.equal(posted.status, 200, JSON.stringify(posted.body));
  assert.equal(posted.body.grant.granted, true);
  const listed = await call('get', '/api/operator/internal/grants');
  assert.equal(listed.body.grants.find((g) => g.id === 'G1').granted, true);
  assert.ok(listed.body.never.includes('approve_plan'));
  assert.equal(listed.body.audit[0].action, 'grant');
  const invalid = await call('post', '/api/operator/internal/grants/:id', { params: { id: 'G8' }, body: { granted: true } });
  assert.equal(invalid.status, 400);
  human = false;
  assert.equal((await call('post', '/api/operator/internal/grants/:id', { params: { id: 'G1' }, body: { granted: false } })).status, 403);
  assert.equal(readOperatorGrants(f.store).grants.G1.granted, true);
});

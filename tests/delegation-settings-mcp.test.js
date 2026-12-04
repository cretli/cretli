/**
 * Delegation settings service + builtin MCP tools `deleg_settings` /
 * `deleg_settings_set`: revision tokens and compare-and-set, the narrow agent
 * patch (review_fanout, reviewer_policy.<subject>.selection), the audit entry,
 * permission refusals, the HTTP route sharing the same CAS, the own-UI block,
 * and the read -> patch -> read -> model_pick flow on one harness.
 */
import { removeIsolatedDataDir } from './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { addChatAsync, getChatByIdAsync } from '../lib/persist/chats-persist.js';
import { useChatsBackendFromEnv } from './helpers/chats-backends.js';

await useChatsBackendFromEnv();
import { createInProcessMcpClient } from '../lib/mcp/mcp-inprocess-client.js';
import { createCretliMcpToolHandlers, CRETILI_MCP_TOOL_DEFS } from '../lib/mcp/mcp-builtin-tools.js';
import { getBuiltinMcpMutatingTools, getBuiltinMcpReadTools } from '../lib/mcp/mcp-policy.js';
import {
  getDelegationSettingsRevision,
  readDelegationSettingsAudit,
  saveDelegationSettings,
} from '../lib/persist/delegation-settings-persist.js';
import { readDelegationSettingsState, writeDelegationSettings } from '../lib/delegation-settings-service.js';
import { resolveDelegationSettings } from '../lib/delegation-settings.js';
import { registerWorkspaceWatcherRoutes } from '../lib/routes/workspace-watcher-routes.js';
import { describeCretliOwnUi } from '../lib/browser/self-ui-info.js';
import { selectModelPick } from '../lib/model-role-profiles.js';
import { buildReviewAvailabilityDiagnosis, REVIEW_AVAILABILITY_CODES } from '../lib/model-pick-review-availability.js';

after(() => removeIsolatedDataDir());

const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'deleg-settings-mcp-')));
const parent = await addChatAsync('s-deleg-settings', 'Settings', null, workspace, 'm', { agentTransport: 'opencode', sdkMode: 'agent' });
const child = await addChatAsync('s-deleg-settings-c', 'Review child', null, workspace, 'm', {
  agentTransport: 'opencode', sdkMode: 'agent', delegationParentChatId: parent.id,
});
const watcherChat = await addChatAsync('s-deleg-settings-w', 'Watcher cycle', null, workspace, 'm', { agentTransport: 'opencode', sdkMode: 'agent', pickPurpose: 'watcher-orchestrator' });
const scoutChat = await addChatAsync('s-deleg-settings-s', 'Scout', null, workspace, 'm', { agentTransport: 'opencode', sdkMode: 'agent', pickPurpose: 'scout' });

function handlersFor(chatId, mode = 'agent', extra = {}) {
  const context = { harness: 'opencode', chatId, workspaceFolder: workspace, ...extra };
  const client = createInProcessMcpClient(context);
  return createCretliMcpToolHandlers(client, { ...context, mode, builtinClient: client });
}

async function readRevision(handlers = handlersFor(parent.id)) {
  const res = await handlers.deleg_settings({});
  assert.equal(res.isError, false, res.content?.[0]?.text);
  return res.structuredContent;
}

test('catalog: deleg_settings is read-only, deleg_settings_set is mutating and says "explicit user instruction"', () => {
  assert.ok(getBuiltinMcpReadTools().includes('deleg_settings'));
  assert.ok(getBuiltinMcpMutatingTools().includes('deleg_settings_set'));
  const def = CRETILI_MCP_TOOL_DEFS.find((row) => row.name === 'deleg_settings_set');
  assert.match(def.description, /explicitly told you/);
  assert.deepEqual(def.inputSchema.required, ['expected_revision']);
});

test('revision: nothing saved, a save and a reset to defaults all have different tokens', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'deleg-rev-'));
  const none = getDelegationSettingsRevision(folder);
  saveDelegationSettings(folder, { review_fanout: 1 });
  const saved = getDelegationSettingsRevision(folder);
  saveDelegationSettings(folder, { review_fanout: null });
  const reset = getDelegationSettingsRevision(folder);
  assert.equal(new Set([none, saved, reset]).size, 3);
  assert.equal(readDelegationSettingsState({ workspaceFolder: folder }).revision, reset);
});

test('CAS: two writes with the same revision -> exactly one succeeds, the other is CONFLICT and writes nothing', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'deleg-cas-'));
  const { revision } = readDelegationSettingsState({ workspaceFolder: folder });
  const attempt = (fanout) => Promise.resolve().then(() => writeDelegationSettings({
    workspaceFolder: folder, patch: { review_fanout: fanout }, expectedRevision: revision, actor: { kind: 'test' },
  }));
  const results = await Promise.allSettled([attempt(1), attempt(2)]);
  const ok = results.filter((row) => row.status === 'fulfilled');
  const failed = results.filter((row) => row.status === 'rejected');
  assert.equal(ok.length, 1);
  assert.equal(failed.length, 1);
  assert.equal(/** @type {any} */ (failed[0]).reason.code, 'CONFLICT');
  const state = readDelegationSettingsState({ workspaceFolder: folder });
  assert.equal(state.effective.review_fanout, 1, 'the losing write left no trace');
  assert.equal(readDelegationSettingsAudit(folder).length, 1);
});

test('HTTP route shares the service: GET carries the revision, a stale expectedRevision is 409, no revision stays compatible', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'deleg-http-'));
  const routes = new Map();
  const app = {};
  for (const method of ['get', 'put', 'patch', 'post', 'delete']) app[method] = (route, handler) => routes.set(`${method.toUpperCase()} ${route}`, handler);
  registerWorkspaceWatcherRoutes(/** @type {any} */ (app), /** @type {any} */ ({}));
  const call = (method, body = {}) => {
    let status = 200;
    let payload = null;
    const res = { status(code) { status = code; return res; }, json(value) { payload = value; return res; } };
    routes.get(`${method} /api/delegation-settings`)({ query: { workspaceFolder: folder }, body }, res);
    return { status, body: /** @type {any} */ (payload) };
  };
  const first = call('GET');
  assert.equal(first.status, 200);
  assert.ok(first.body.revision);
  const legacy = call('PUT', { review_fanout: 1 });
  assert.equal(legacy.status, 200, 'a PUT without expectedRevision keeps working');
  assert.notEqual(legacy.body.revision, first.body.revision);
  const stale = call('PATCH', { review_fanout: 2, expectedRevision: first.body.revision });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.currentRevision, legacy.body.revision);
  assert.equal(call('GET').body.effective.review_fanout, 1);
  const fresh = call('PATCH', { review_fanout: 2, expectedRevision: legacy.body.revision });
  assert.equal(fresh.status, 200);
  assert.equal(fresh.body.effective.review_fanout, 2);
});

test('deleg_settings_set: auto + fanout=1 changes only those fields, keeps the other subject and session, and is audited', async () => {
  saveDelegationSettings(workspace, {
    code_review_phase: true,
    codex_review_sandbox: true,
    reviewer_policy: {
      plan: { selection: 'fixed_pair', members_source: 'configured', members: [{ harness: 'codex', model: 'gpt-a' }, { harness: 'claude', model: 'opus-b' }], session: 'leaf' },
      code: { selection: 'fixed_pair', members_source: 'configured', members: [{ harness: 'codex', model: 'gpt-a' }, { harness: 'claude', model: 'opus-b' }], session: 'leaf' },
    },
  });
  const before = await readRevision();
  assert.equal(before.writableScope, 'workspace');
  assert.equal(before.scopes.server, 'read-only');
  const res = await handlersFor(parent.id).deleg_settings_set({
    expected_revision: before.revision,
    review_fanout: 1,
    reviewer_policy: { code: { selection: 'auto' } },
  });
  assert.equal(res.isError, false, res.content?.[0]?.text);
  const out = res.structuredContent;
  assert.deepEqual(out.changed.sort(), ['review_fanout', 'reviewer_policy']);
  assert.equal(out.after.review_fanout, 1);
  assert.equal(out.after.reviewer_policy.code.selection, 'auto');
  assert.equal(out.after.reviewer_policy.code.session, 'leaf', 'session is preserved');
  assert.equal(out.after.reviewer_policy.plan.selection, 'fixed_pair', 'the other subject is untouched');
  const { effective } = resolveDelegationSettings({ workspaceFolder: workspace });
  assert.equal(effective.code_review_phase, true);
  assert.equal(effective.codex_review_sandbox, true);
  const after = await readRevision();
  assert.equal(after.revision, out.revision);
  assert.equal(after.reviewerPolicy.code.selection, 'auto');
  const audit = readDelegationSettingsAudit(workspace).at(-1);
  assert.equal(audit.actor.kind, 'mcp');
  assert.equal(audit.actor.chatId, parent.id);
  assert.equal(audit.revisionBefore, before.revision);
  assert.equal(audit.revisionAfter, out.revision);
  assert.equal(audit.changes.review_fanout.new, 1);

  // A retry of the identical request with the old revision never overwrites.
  const retry = await handlersFor(parent.id).deleg_settings_set({ expected_revision: before.revision, review_fanout: 2 });
  assert.equal(retry.isError, true);
  assert.match(retry.content[0].text, /CONFLICT/);
  assert.equal(resolveDelegationSettings({ workspaceFolder: workspace }).effective.review_fanout, 1);
});

test('deleg_settings_set: fixed_pair only with an existing valid pair', async () => {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'deleg-pair-')));
  const chat = await addChatAsync('s-deleg-pair', 'Pair', null, folder, 'm', { agentTransport: 'opencode', sdkMode: 'agent' });
  const context = { harness: 'opencode', chatId: chat.id, workspaceFolder: folder };
  const client = createInProcessMcpClient(context);
  const h = createCretliMcpToolHandlers(client, { ...context, mode: 'agent', builtinClient: client });
  let { revision } = (await h.deleg_settings({})).structuredContent;
  const refused = await h.deleg_settings_set({ expected_revision: revision, reviewer_policy: { code: { selection: 'fixed_pair' } } });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /needs an existing reviewer pair/);
  saveDelegationSettings(folder, { reviewer_pair_members: [{ harness: 'codex', model: 'gpt-a' }, { harness: 'claude', model: 'opus-b' }] });
  revision = (await h.deleg_settings({})).structuredContent.revision;
  const accepted = await h.deleg_settings_set({ expected_revision: revision, reviewer_policy: { code: { selection: 'fixed_pair' } } });
  assert.equal(accepted.isError, false, accepted.content?.[0]?.text);
  assert.equal(accepted.structuredContent.after.reviewer_policy.code.members_source, 'configured');
  assert.equal(accepted.structuredContent.after.reviewer_policy.code.members.length, 2);
});

test('deleg_settings_set refusals write nothing', async () => {
  const start = await readRevision();
  const cases = [
    ['plan mode', handlersFor(parent.id, 'plan'), { review_fanout: 2 }, /PLAN_MODE_DENIED/],
    ['delegation child', handlersFor(child.id), { review_fanout: 2 }, /delegation children/],
    ['watcher cycle', handlersFor(watcherChat.id), { review_fanout: 2 }, /Watcher cycle/],
    ['no trusted chat', handlersFor(''), { review_fanout: 2 }, /needs a Cretli chat session/],
    ['missing revision', handlersFor(parent.id), { review_fanout: 2, expected_revision: '' }, /expected_revision is required/],
    ['server scope', handlersFor(parent.id), { review_fanout: 2, scope: 'server' }, /read-only/],
    ['unknown key', handlersFor(parent.id), { code_review_phase: false }, /cannot be changed from chat/],
    ['nested key', handlersFor(parent.id), { reviewer_policy: { code: { selection: 'auto', session: 'fresh' } } }, /only selection is writable/],
    ['bad fanout', handlersFor(parent.id), { review_fanout: 3 }, /review_fanout must be 1, 2 or null/],
  ];
  for (const [label, h, args, pattern] of cases) {
    const res = await h.deleg_settings_set({ expected_revision: start.revision, ...args });
    assert.equal(res.isError, true, label);
    assert.match(res.content[0].text, pattern, label);
  }
  assert.equal((await readRevision()).revision, start.revision, 'no refusal changed the revision');
  // A Scout chat is refused by the catalog gate before the handler.
  assert.equal((await getChatByIdAsync(scoutChat.id)).pickPurpose, 'scout');
  const scout = await handlersFor(scoutChat.id).deleg_settings_set({ expected_revision: start.revision, review_fanout: 2 });
  assert.equal(scout.isError, true);
  assert.equal((await readRevision()).revision, start.revision);
  // Delegation children may still read.
  assert.equal((await handlersFor(child.id).deleg_settings({})).isError, false);
});

test('ui block: server-known origin and the human-only allowSelfOrigin opt-in, never a write', async () => {
  assert.equal((await readRevision()).ui.available, false, 'no Browser runtime -> explicitly unavailable');
  const fakeManager = (allowSelfOrigin) => ({
    selfOrigins: ['http://127.0.0.1:8198', 'http://localhost:8198'],
    resolveWorkspaceKey: (scope) => String(scope.workspaceFolder || ''),
    policyFor: () => ({ allowSelfOrigin }),
  });
  const off = describeCretliOwnUi({ workspaceFolder: workspace }, { manager: fakeManager(false) });
  assert.equal(off.available, true);
  assert.equal(off.url, 'http://127.0.0.1:8198');
  assert.equal(off.allowSelfOrigin, false);
  assert.match(off.action, /only the user can allow it/);
  assert.match(off.action, /allow card in the chat/);
  const on = describeCretliOwnUi({ workspaceFolder: workspace }, { manager: fakeManager(true) });
  assert.equal(on.allowSelfOrigin, true);
});

// ---- model_pick review availability (diagnostic only) ----

const oneHarness = [{ id: 'codex', enabled: true, ready: true, can_delegate: true }];
const reviewItem = (id) => ({ id, roles: ['review'], cost_tier: 2, quality_tier: 4, speed_tier: 3 });
const twoModels = { codex: { favorites_configured: true, items: [reviewItem('model-sol'), reviewItem('model-luna')] } };

test('read -> patch auto/fanout=1 -> read -> one harness still yields an independent reviewer', async () => {
  const state = await readRevision();
  const res = await handlersFor(parent.id).deleg_settings_set({ expected_revision: state.revision, review_fanout: 1, reviewer_policy: { code: { selection: 'auto' } } });
  assert.equal(res.isError, false, res.content?.[0]?.text);
  const reread = await readRevision();
  assert.equal(reread.effective.review_fanout, 1);
  assert.equal(reread.reviewerPolicy.code.selection, 'auto');
  const picked = selectModelPick({
    role: 'review', harnesses: oneHarness, modelsByHarness: twoModels,
    count: reread.effective.review_fanout, history: { hardExcludeModels: ['model-sol'] },
  });
  assert.equal(picked.ok, true);
  assert.equal(picked.pick.model, 'model-luna', 'the author stays excluded');
  assert.equal(buildReviewAvailabilityDiagnosis({ picked, count: 1 }), null);
});

test('diagnosis: diverse=true with one harness reports the harness shortfall', () => {
  const picked = selectModelPick({ role: 'review', harnesses: oneHarness, modelsByHarness: twoModels, count: 2, diverse: true });
  const diagnosis = buildReviewAvailabilityDiagnosis({ picked, count: 2, diverse: true });
  assert.ok(diagnosis);
  assert.deepEqual(diagnosis.codes, [REVIEW_AVAILABILITY_CODES.DIVERSE_HARNESS_SHORTFALL]);
  assert.equal(diagnosis.blocking, false, 'one reviewer was still picked');
  assert.deepEqual(diagnosis.details.diverse.eligible_harnesses, ['codex']);
});

test('diagnosis: only authors left -> no_independent_reviewer, and no settings hint promises a fix', () => {
  const picked = selectModelPick({
    role: 'review', harnesses: oneHarness, modelsByHarness: twoModels,
    history: { hardExcludeModels: ['model-sol', 'model-luna'] },
  });
  assert.equal(picked.ok, false);
  const diagnosis = buildReviewAvailabilityDiagnosis({ picked, count: 1 });
  assert.deepEqual(diagnosis.codes, [REVIEW_AVAILABILITY_CODES.NO_INDEPENDENT_REVIEWER]);
  assert.equal(diagnosis.blocking, true);
  assert.match(diagnosis.hint, /does not help/);
});

test('diagnosis: an unavailable fixed-pair member with a fallback is not a block; a todo override is named', () => {
  const members = [{ harness: 'claude', model: 'opus-x' }, { harness: 'codex', model: 'model-sol' }];
  const picked = selectModelPick({ role: 'review', harnesses: oneHarness, modelsByHarness: twoModels, count: 2, preferModels: members });
  assert.equal(picked.ok, true);
  const workspaceDiag = buildReviewAvailabilityDiagnosis({ picked, count: 2, fixedPair: { subject: 'code', source: 'policy', members } });
  assert.deepEqual(workspaceDiag.codes, [REVIEW_AVAILABILITY_CODES.FIXED_PAIR_MEMBER_REPLACED]);
  assert.equal(workspaceDiag.blocking, false);
  assert.deepEqual(workspaceDiag.details.fixed_pair.unavailable.map((row) => row.reasons), [['not-in-favorites']]);
  assert.match(workspaceDiag.hint, /deleg_settings_set reviewer_policy\.code\.selection=auto/);
  const todoDiag = buildReviewAvailabilityDiagnosis({ picked, count: 2, fixedPair: { subject: 'code', source: 'todo', members } });
  assert.match(todoDiag.hint, /todo_update reviewer_pair/);
  assert.doesNotMatch(todoDiag.hint, /deleg_settings_set/);
});

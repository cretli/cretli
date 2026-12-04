import './helpers/isolated-data-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { ISOLATED_DATA_DIR as dataDir } from './helpers/isolated-data-dir.js';
import { makeTempDir } from './helpers/temp-dir.js';
import { setPassword, createSession, getCsrfTokenForSessionToken, AUTH_CSRF_HEADER, requireAuth } from '../lib/auth.js';
import { changeDecision, closeDecisionStores, getDecision, listDecisions } from '../lib/decisions/decision-store.js';
import {
  createTriageProposalCard, executeTriageProposal, packageRisk, validateTriagePackage, TRIAGE_ACTION_RISK, triageStepOperation,
} from '../lib/decisions/triage-proposal.js';
import {
  AUTONOMY_EXCLUDED_KINDS, canAutoDecide, readAutonomyState, runAutoDecisions, writeAutonomyState,
} from '../lib/decisions/decision-autonomy.js';
import { issueDecisionToken, NEVER_TOKEN_KINDS } from '../lib/decisions/decision-push.js';
import { requestDecision } from '../lib/decisions/decision-request.js';
import { registerDecisionsRoutes } from '../lib/routes/decisions-routes.js';
import { addTodo, getTodo, listTodos, setTodosBackend, updateTodo } from '../lib/persist/todos-store.js';
import { captureWatcherEffects } from '../lib/persist/watcher-effect-recovery.js';
import { listOperatorNotes } from '../lib/persist/operator-journal-persist.js';

const cwd = makeTempDir('cretli-triage-proposal-');
// Many cards are created in one workspace below; the daily limit has its own test.
{ const s = readAutonomyState(dataDir); writeAutonomyState(dataDir, { ...s, policy: { ...s.policy, triageDailyLimit: 100 } }); }
setPassword('triage-proposal-test');
const session = createSession();
const second = createSession();
const agent = createSession({ agentSession: true });
const headers = (token) => ({ cookie: `cr_session=${encodeURIComponent(token)}`, [AUTH_CSRF_HEADER]: getCsrfTokenForSessionToken(token) });
let workspace = cwd;
const app = express();
app.use(express.json());
app.use(requireAuth);
registerDecisionsRoutes(app, { dataDir, getCurrentCwd: () => workspace, claimLeaseMs: 0 });
const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
const base = `http://127.0.0.1:${server.address().port}`;
after(async () => { await new Promise((resolve) => server.close(resolve)); await closeDecisionStores(); });

const post = async (url, body, token = session) => {
  const response = await fetch(`${base}${url}`, { method: 'POST', headers: { ...headers(token), 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
};
const decide = (card, optionId, token = session, extra = {}) => post(`/api/decisions/${card.id}`, { optionId, expectedRevision: card.revision, detailsOpened: true, ...extra }, token);
const todo = async (extra = {}, folder = cwd) => (await addTodo(dataDir, folder, { title: 'Leaf', status: 'idea', body: 'Leaf.\n', ...extra })).item;
const keep = { id: 'keep', label: 'Keep', effect: 'Add a note only', actions: [{ action: 'append_note', params: { text: 'kept' } }] };
const propose = (item, actions, extra = {}, folder = cwd) => createTriageProposalCard(dataDir, {
  workspaceFolder: folder, todoId: item.id, why: 'Evidence says so.', recommended: 'go',
  options: [{ id: 'go', label: 'Go', effect: 'Apply the package', actions }, keep], ...extra,
});
const tokens = (row, cardId) => (row.changelog || []).filter((e) => String(e.text).includes(`[triage ${cardId}#`)).length;

test('allowlist: unknown, manual-only and misplaced closing actions are refused at creation', async () => {
  const item = await todo();
  for (const action of ['delete_todo', 'push', 'merge', 'cutover', 'migrate_data', 'set_secret', 'approve_plan', 'confirm_integration', 'rm_rf']) {
    await assert.rejects(propose(item, [{ action }]), { code: 'VALIDATION' }, action);
  }
  await assert.rejects(propose(item, [{ action: 'close_no_code' }, { action: 'append_note', params: { text: 'x' } }]), { code: 'VALIDATION' });
  await assert.rejects(propose(item, [{ action: 'defer_todo', params: {} }]), { code: 'VALIDATION' });
  await assert.rejects(createTriageProposalCard(dataDir, { workspaceFolder: cwd, todoId: item.id, why: 'w', recommended: 'go',
    options: [{ id: 'go', label: 'Go', effect: 'e', actions: [{ action: 'append_note', params: { text: 'x' } }] }] }), { code: 'VALIDATION' });
  await assert.rejects(propose(item, [{ action: 'append_note', params: { text: 'x' } }], { recommended: 'nope' }), { code: 'VALIDATION' });
  // Risk comes from the server registry: medium minimum, high for closing/rejecting actions.
  assert.equal(packageRisk(validateTriagePackage([{ action: 'append_note', params: { text: 'x' } }])), 'medium');
  assert.equal(packageRisk(validateTriagePackage([{ action: 'close_no_code' }])), 'high');
  assert.equal(TRIAGE_ACTION_RISK.reject_stale_patch, 'high');
  const card = await propose(item, [{ action: 'close_with_commit', params: { commit: 'abcdef1' } }]);
  assert.equal(card.kind, 'triage_proposal');
  assert.equal(card.humanOnly, false);
  assert.equal(card.risk, 'medium');
  assert.equal(card.options.find((o) => o.id === 'go').risk, 'high');
  assert.ok(card.options.every((o) => o.reversible === false));
});

test('a stored package outside the allowlist is refused at execution: stale, no effect', async () => {
  const item = await todo();
  const card = await propose(item, [{ action: 'append_note', params: { text: 'x' } }]);
  const forged = { ...card, subject: { ...card.subject, packages: { go: [{ action: 'delete_todo' }] } } };
  const result = await executeTriageProposal(forged, 'go', dataDir);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'stale');
  assert.equal((await getTodo(dataDir, cwd, item.id)).updatedAt, item.updatedAt);
});

test('an agent session cannot answer a triage card (403)', async () => {
  const card = await propose(await todo(), [{ action: 'append_note', params: { text: 'x' } }]);
  assert.equal((await decide(card, 'go', agent)).status, 403);
  assert.equal((await getDecision(dataDir, card.id)).status, 'pending');
});

test('integration: answer runs the package, writes changelog, journal and decisions-audit.jsonl', async () => {
  const item = await todo();
  const card = await propose(item, [
    { action: 'append_note', params: { text: 'Owner context for the next run.' } },
    { action: 'set_ready', params: { note: 'Go ahead.' } },
  ]);
  const result = await decide(card, 'go');
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.decision.status, 'decided');
  assert.deepEqual(result.body.decision.response.stepsDone, [1, 2]);
  const saved = await getTodo(dataDir, cwd, item.id);
  // Two consecutive writes of the same todo in one package succeed through the revision chain.
  assert.equal(saved.status, 'ready');
  assert.match(saved.body, /Owner context for the next run\./);
  assert.match(saved.body, /Go ahead\./);
  assert.equal(tokens(saved, card.id), 2);
  const audit = fs.readFileSync(path.join(dataDir, 'approvals', 'decisions-audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(audit.some((row) => row.id === card.id && row.kind === 'triage_proposal' && row.optionId === 'go' && row.decidedBy?.kind === 'human-session'));
  assert.ok(listOperatorNotes(cwd).some((n) => n.todoId === item.id && /Triage proposal applied: option go/.test(n.text)));
});

test('a second answer does not repeat the package (409, effects once)', async () => {
  const item = await todo();
  const card = await propose(item, [{ action: 'append_note', params: { text: 'once' } }]);
  assert.equal((await decide(card, 'go')).status, 200);
  assert.equal((await decide(card, 'go')).status, 409);
  const decided = await getDecision(dataDir, card.id);
  assert.equal((await decide(decided, 'go')).status, 409);
  const saved = await getTodo(dataDir, cwd, item.id);
  assert.equal(saved.body.match(/once/g).length, 1);
  assert.equal(tokens(saved, card.id), 1);
});

test('a changed todo makes the card stale with no effect', async () => {
  const item = await todo();
  const card = await propose(item, [{ action: 'defer_todo', params: { reason: 'later' } }]);
  await updateTodo(dataDir, cwd, item.id, { title: 'Changed', expectedUpdatedAt: item.updatedAt });
  const result = await decide(card, 'go');
  assert.equal(result.status, 409);
  assert.equal((await getDecision(dataDir, card.id)).status, 'stale');
  assert.equal((await getTodo(dataDir, cwd, item.id)).status, 'idea');
});

test('a foreign change between steps stops the package; the stale card lists the steps done', async () => {
  const item = await todo();
  const card = await propose(item, [
    { action: 'append_note', params: { text: 'first' } },
    { action: 'defer_todo', params: { reason: 'second' } },
  ]);
  // Inject a foreign write right after the package's first write.
  const prev = setTodosBackend(/** @type {any} */ (null));
  let injected = false;
  const wrapped = Object.assign(Object.create(prev), {
    updateTodo: async (d, c, id, patch) => {
      const result = await prev.updateTodo(d, c, id, patch);
      if (!injected && String(patch?.appendChangelog?.text || '').includes(`[triage ${card.id}#1]`)) {
        injected = true;
        await prev.updateTodo(d, c, id, { title: 'Foreign edit' });
      }
      return result;
    },
  });
  setTodosBackend(wrapped);
  let result;
  try { result = await decide(card, 'go'); } finally { setTodosBackend(prev); }
  assert.equal(result.status, 409);
  assert.deepEqual(result.body.stepsDone, [1]);
  const stale = await getDecision(dataDir, card.id);
  assert.equal(stale.status, 'stale');
  assert.deepEqual(stale.triageProgress.stepsDone, [1]);
  assert.equal(stale.triageStoppedAt.step, 2);
  const saved = await getTodo(dataDir, cwd, item.id);
  assert.match(saved.body, /first/);
  assert.equal(saved.status, 'idea');
});

test('resume after a crash (reopen) skips finished steps and does not duplicate them', async () => {
  const item = await todo();
  const card = await propose(item, [
    { action: 'append_note', params: { text: 'note-a' } },
    { action: 'append_note', params: { text: 'note-b' } },
    { action: 'defer_todo', params: { reason: 'crash test' } },
  ]);
  // Durable state of a crash: step 1 written and recorded, step 2 announced (write-ahead) and written but not
  // recorded, claim stranded.
  const claimed = await changeDecision(dataDir, card.id, card.revision, 'deciding', { claimedAt: new Date(Date.now() - 1000).toISOString() });
  const step1 = (await updateTodo(dataDir, cwd, item.id, {
    body: 'Leaf.\n\n## Owner note (triage)\nnote-a\n', expectedUpdatedAt: item.updatedAt,
    appendChangelog: { kind: 'note', text: `Owner note added (triage). [triage ${card.id}#1]` },
  })).items.find((r) => r.id === item.id);
  const recorded = await changeDecision(dataDir, card.id, claimed.revision, 'deciding', {
    triageProgress: { optionId: 'go', stepsDone: [1], results: [], chainUpdatedAt: step1.updatedAt, pending: { step: 2, chainUpdatedAt: step1.updatedAt } },
  }, 'deciding');
  await updateTodo(dataDir, cwd, item.id, {
    body: `${step1.body.trimEnd()}\n\n## Owner note (triage)\nnote-b\n`, expectedUpdatedAt: step1.updatedAt,
    operation: triageStepOperation(card, 1, 'go', step1.updatedAt),
    appendChangelog: { kind: 'note', text: `Owner note added (triage). [triage ${card.id}#2]` },
  });
  const reopened = await post(`/api/decisions/${card.id}/reopen`, { expectedRevision: recorded.revision });
  assert.equal(reopened.status, 200, JSON.stringify(reopened.body));
  // The pending-card sync must not stale a resumable package whose todo moved along its own chain.
  const listing = await fetch(`${base}/api/decisions`, { headers: headers(session) }).then((r) => r.json());
  assert.ok(listing.items.some((c) => c.id === card.id));
  const result = await decide(await getDecision(dataDir, card.id), 'go');
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.decision.response.stepsDone, [1, 2, 3]);
  const saved = await getTodo(dataDir, cwd, item.id);
  assert.equal(saved.body.match(/note-a/g).length, 1);
  assert.equal(saved.body.match(/note-b/g).length, 1);
  assert.equal(saved.status, 'deferred');
  assert.equal(tokens(saved, card.id), 3);
  // A resumed package refuses a different option: stale instead of mixing packages.
  const other = await propose(await todo(), [{ action: 'append_note', params: { text: 'x' } }]);
  const forgedProgress = { ...other, triageProgress: { optionId: 'keep', stepsDone: [1], chainUpdatedAt: other.subject.updatedAt } };
  assert.equal((await executeTriageProposal(forgedProgress, 'go', dataDir)).reason, 'stale');
});

/**
 * Durable state of a crash inside step 1: the write-ahead intent was recorded, the step's todo write (with its token)
 * landed, the progress record after it did not. `effect` performs that todo write. Returns the reopened card.
 */
async function crashInFirstStep(card, item, effect) {
  const claimed = await changeDecision(dataDir, card.id, card.revision, 'deciding', { claimedAt: new Date(Date.now() - 1000).toISOString() });
  const announced = await changeDecision(dataDir, card.id, claimed.revision, 'deciding', {
    triageProgress: { optionId: 'go', stepsDone: [], results: [], chainUpdatedAt: item.updatedAt, pending: { step: 1, chainUpdatedAt: item.updatedAt } },
  }, 'deciding');
  await effect();
  const reopened = await post(`/api/decisions/${card.id}/reopen`, { expectedRevision: announced.revision });
  assert.equal(reopened.status, 200, JSON.stringify(reopened.body));
  return reopened.body.decision;
}
const noteStep1 = (card, item, text) => () => updateTodo(dataDir, cwd, item.id, {
  body: `Leaf.\n\n## Owner note (triage)\n${text}\n`, expectedUpdatedAt: item.updatedAt,
  operation: triageStepOperation(card, 0, 'go', item.updatedAt),
  appendChangelog: { kind: 'note', text: `Owner note added (triage). [triage ${card.id}#1]` },
});

test('F1: a crash after step 1 took effect but before any progress record resumes without repeating it', async () => {
  const item = await todo();
  const card = await propose(item, [
    { action: 'append_note', params: { text: 'note-a' } },
    { action: 'defer_todo', params: { reason: 'after crash' } },
  ]);
  await crashInFirstStep(card, item, noteStep1(card, item, 'note-a'));
  // The pending-card sync must not stale a card whose first step is in flight.
  const listing = await fetch(`${base}/api/decisions`, { headers: headers(session) }).then((r) => r.json());
  assert.ok(listing.items.some((c) => c.id === card.id));
  assert.equal((await getDecision(dataDir, card.id)).status, 'pending');
  const result = await decide(await getDecision(dataDir, card.id), 'go');
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.decision.response.stepsDone, [1, 2]);
  assert.equal(result.body.decision.response.results[0].resumed, true);
  const saved = await getTodo(dataDir, cwd, item.id);
  assert.equal(saved.body.match(/note-a/g).length, 1);
  assert.equal(saved.status, 'deferred');
  assert.equal(tokens(saved, card.id), 2);
});

test('F1: an in-flight first step binds the card to its option', async () => {
  const item = await todo();
  const card = await propose(item, [{ action: 'append_note', params: { text: 'note-a' } }]);
  await crashInFirstStep(card, item, noteStep1(card, item, 'note-a'));
  const result = await decide(await getDecision(dataDir, card.id), 'keep');
  assert.equal(result.status, 409);
  const stale = await getDecision(dataDir, card.id);
  assert.equal(stale.status, 'stale');
  assert.equal(stale.staleReason, 'partial_other_option');
  assert.doesNotMatch((await getTodo(dataDir, cwd, item.id)).body, /kept/);
});

test('F1: a foreign change after the crashed step is never adopted', async () => {
  // (a) A foreign write that adds its own changelog entry after the token.
  const first = await todo();
  const cardA = await propose(first, [{ action: 'append_note', params: { text: 'a1' } }, { action: 'defer_todo', params: { reason: 'x' } }]);
  await crashInFirstStep(cardA, first, async () => {
    const doc = await noteStep1(cardA, first, 'a1')();
    const row = doc.items.find((r) => r.id === first.id);
    await updateTodo(dataDir, cwd, first.id, { title: 'Foreign', expectedUpdatedAt: row.updatedAt, appendChangelog: { kind: 'note', text: 'Someone else' } });
  });
  const a = await decide(await getDecision(dataDir, cardA.id), 'go');
  assert.equal(a.status, 409);
  assert.equal((await getDecision(dataDir, cardA.id)).staleReason, 'conflict');
  assert.equal((await getTodo(dataDir, cwd, first.id)).status, 'idea');
  // (b) A later foreign write without a changelog entry (revision moved past the token write).
  const second = await todo();
  const cardB = await propose(second, [{ action: 'append_note', params: { text: 'b1' } }, { action: 'defer_todo', params: { reason: 'x' } }]);
  await crashInFirstStep(cardB, second, async () => {
    const doc = await noteStep1(cardB, second, 'b1')();
    const row = doc.items.find((r) => r.id === second.id);
    await new Promise((resolve) => { setTimeout(resolve, 400); });
    await updateTodo(dataDir, cwd, second.id, { title: 'Foreign', expectedUpdatedAt: row.updatedAt });
  });
  const b = await decide(await getDecision(dataDir, cardB.id), 'go');
  assert.equal(b.status, 409);
  assert.equal((await getTodo(dataDir, cwd, second.id)).status, 'idea');
  // (c) A token without the write-ahead intent of this card (no recorded pending step) is not adopted either.
  const third = await todo();
  const cardC = await propose(third, [{ action: 'append_note', params: { text: 'c1' } }]);
  await noteStep1(cardC, third, 'c1')();
  const c = await executeTriageProposal(cardC, 'go', dataDir);
  assert.equal(c.reason, 'stale');
  assert.equal((await getTodo(dataDir, cwd, third.id)).body.match(/c1/g).length, 1);
});

test('F2: a crash between the start_plan_review token write and the Watcher reset completes the reset on resume', async () => {
  const { mutateWorkspaceWatcherRow, getWorkspaceWatcher } = await import('../lib/persist/workspace-watchers-persist.js');
  const item = await todo();
  const card = await propose(item, [{ action: 'start_plan_review', params: { reason: 'replan' } }, { action: 'append_note', params: { text: 'after' } }]);
  const stamp = new Date().toISOString();
  mutateWorkspaceWatcherRow(cwd, ({ row }) => ({ planRequests: { ...(row.planRequests || {}), [item.id]: stamp, [`${item.id}#plan-review`]: stamp } }), { dataDir });
  // The step's todo write (token + changelog) landed; the process died before resetWorkspaceWatcherPlanRequests.
  await crashInFirstStep(card, item, () => updateTodo(dataDir, cwd, item.id, {
    expectedUpdatedAt: item.updatedAt,
    operation: { ...triageStepOperation(card, 0, 'go', item.updatedAt), result: { watcherEffects: captureWatcherEffects(dataDir, cwd, [['planRequests', item.id], ['planRequests', `${item.id}#plan-review`]]) } },
    appendChangelog: { kind: 'note', text: `Plan review requested by owner (triage): replan. [triage ${card.id}#1]` },
  }));
  assert.ok(getWorkspaceWatcher(cwd, { dataDir }).planRequests[item.id], 'markers survive the crash');
  const result = await decide(await getDecision(dataDir, card.id), 'go');
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.decision.response.stepsDone, [1, 2]);
  const planRequests = getWorkspaceWatcher(cwd, { dataDir }).planRequests || {};
  assert.equal(planRequests[item.id], undefined);
  assert.equal(planRequests[`${item.id}#plan-review`], undefined);
  assert.equal(tokens(await getTodo(dataDir, cwd, item.id), card.id), 2);
});

test('F2: a normal start_plan_review run resets the Watcher markers', async () => {
  const { mutateWorkspaceWatcherRow, getWorkspaceWatcher } = await import('../lib/persist/workspace-watchers-persist.js');
  const item = await todo();
  const card = await propose(item, [{ action: 'start_plan_review' }]);
  mutateWorkspaceWatcherRow(cwd, ({ row }) => ({ planRequests: { ...(row.planRequests || {}), [`${item.id}#plan-review`]: new Date().toISOString() } }), { dataDir });
  assert.equal((await decide(card, 'go')).status, 200);
  assert.equal((getWorkspaceWatcher(cwd, { dataDir }).planRequests || {})[`${item.id}#plan-review`], undefined);
  // The write-ahead intent is cleared once the step is recorded.
  assert.equal((await getDecision(dataDir, card.id)).triageProgress.pending, undefined);
});

test('closing actions only create a human-only integration card', async () => {
  const item = await todo({ status: 'ready' });
  await updateTodo(dataDir, cwd, item.id, { status: 'doing' });
  const done = (await updateTodo(dataDir, cwd, item.id, { status: 'done' })).items.find((r) => r.id === item.id);
  const card = await propose(done, [{ action: 'close_no_code', params: { reason: 'Docs only' } }]);
  const result = await decide(card, 'go');
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const saved = await getTodo(dataDir, cwd, item.id);
  assert.equal(saved.status, 'done');
  assert.ok(!saved.integration?.noCodeConfirmedAt, 'nothing was closed by the triage card');
  const integrationId = result.body.decision.response.results[0].integrationDecisionId;
  const integration = await getDecision(dataDir, integrationId);
  assert.equal(integration.kind, 'integration');
  assert.equal(integration.humanOnly, true);
  assert.equal(integration.status, 'pending');
  assert.equal(integration.subject.origin, 'triage_proposal');
  assert.deepEqual(integration.options.map((o) => o.id), ['confirm', 'no_code']);
  assert.equal(integration.recommended, 'no_code');
  // The pending sync keeps it open (it is not an awaiting-integration card).
  const listing = await fetch(`${base}/api/decisions`, { headers: headers(session) }).then((r) => r.json());
  assert.ok(listing.items.some((c) => c.id === integrationId));
});

test('create_port_leaf adds a root leaf linked to the old one; move_todo moves the todo', async () => {
  const parent = await todo({ title: 'Parent' });
  const item = await todo({ title: 'Old leaf', parentId: parent.id });
  const card = await propose(item, [{ action: 'create_port_leaf', params: { note: 'Use the new API' } }, { action: 'move_todo', params: { parentId: '' } }]);
  const result = await decide(card, 'go');
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const portId = result.body.decision.response.results[0].createdTodoId;
  const port = await getTodo(dataDir, cwd, portId);
  assert.equal(port.sourceTodoId, item.id);
  assert.ok(!port.parentId);
  assert.match(port.title, /Przenieść na obecny kod: Old leaf/);
  assert.match(port.body, /Use the new API/);
  assert.ok(!(await getTodo(dataDir, cwd, item.id)).parentId);
  assert.equal((await listTodos(dataDir, cwd)).items.filter((r) => r.sourceTodoId === item.id).length, 1);
});

test('no automatic decisions, metacards or push tokens for triage cards', async () => {
  assert.ok(AUTONOMY_EXCLUDED_KINDS.includes('triage_proposal'));
  assert.ok(NEVER_TOKEN_KINDS.includes('triage_proposal'));
  const state = readAutonomyState(dataDir);
  writeAutonomyState(dataDir, { ...state, policy: { ...state.policy, autoDecideKinds: ['triage_proposal'] } });
  try {
    const policy = readAutonomyState(dataDir).policy;
    assert.ok(!policy.autoDecideKinds.includes('triage_proposal'));
    const card = await propose(await todo(), [{ action: 'append_note', params: { text: 'x' } }]);
    assert.equal(canAutoDecide({ ...card, risk: 'low', reversible: true }, { ...policy, autoDecideKinds: ['triage_proposal'] }), false);
    assert.equal(issueDecisionToken(card), null);
    const decided = await runAutoDecisions(dataDir, cwd, async () => ({ ok: true }));
    assert.ok(!decided.some((c) => c.id === card.id));
    assert.equal((await getDecision(dataDir, card.id)).status, 'pending');
  } finally { writeAutonomyState(dataDir, state); }
  await assert.rejects(requestDecision(dataDir, { kind: 'triage_proposal', chatId: 'c', workspaceFolder: cwd, title: 't', idempotencyKey: 'k' }), { code: 'OUT_OF_SCOPE' });
});

test('review mode: every client sees the same oldest card; the second answer gets 409', async () => {
  const folder = makeTempDir('cretli-triage-review-');
  workspace = folder;
  try {
    const first = await propose(await todo({}, folder), [{ action: 'append_note', params: { text: 'a' } }], {}, folder);
    await propose(await todo({}, folder), [{ action: 'append_note', params: { text: 'b' } }], {}, folder);
    const view = (token) => fetch(`${base}/api/decisions?review=1`, { headers: headers(token) }).then((r) => r.json());
    const [a, b] = await Promise.all([view(session), view(second)]);
    assert.equal(a.items.length, 1);
    assert.equal(a.items[0].id, first.id);
    assert.equal(b.items[0].id, first.id);
    assert.equal(a.review.pending, 2);
    const [r1, r2] = await Promise.all([decide(a.items[0], 'go', session), decide(b.items[0], 'go', second)]);
    assert.deepEqual([r1.status, r2.status].sort(), [200, 409]);
    const next = await view(session);
    assert.notEqual(next.items[0].id, first.id);
  } finally { workspace = cwd; }
});

test('daily limit: creation past triageDailyLimit returns TRIAGE_DAILY_LIMIT; a replay is not refused', async () => {
  const folder = makeTempDir('cretli-triage-limit-');
  const state = readAutonomyState(dataDir);
  writeAutonomyState(dataDir, { ...state, policy: { ...state.policy, triageDailyLimit: 2 } });
  try {
    const one = await todo({}, folder);
    const card = await propose(one, [{ action: 'append_note', params: { text: 'a' } }], {}, folder);
    await propose(await todo({}, folder), [{ action: 'append_note', params: { text: 'b' } }], {}, folder);
    await assert.rejects(propose(await todo({}, folder), [{ action: 'append_note', params: { text: 'c' } }], {}, folder), { code: 'TRIAGE_DAILY_LIMIT' });
    assert.equal((await propose(one, [{ action: 'append_note', params: { text: 'a' } }], {}, folder)).id, card.id);
    assert.equal((await listDecisions(dataDir, folder)).filter((c) => c.kind === 'triage_proposal').length, 2);
  } finally { writeAutonomyState(dataDir, state); }
});

test('extend_scope and start_plan_review run in one package; a failing first step leaves the card pending', async () => {
  const { storeWorkspaceWatcherScopeRequest } = await import('../lib/workspace-watcher-cycle-close.js');
  const item = await todo({ body: 'Leaf.\n\n## Leaf scope\n- `lib/a.js`\n' });
  await storeWorkspaceWatcherScopeRequest({ dataDir, workspaceFolder: cwd, todoId: item.id, files: ['lib/b.js'], reason: 'r' });
  const current = await getTodo(dataDir, cwd, item.id);
  const card = await propose(current, [{ action: 'extend_scope' }, { action: 'start_plan_review', params: { reason: 'replan' } }]);
  const result = await decide(card, 'go');
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const saved = await getTodo(dataDir, cwd, item.id);
  assert.match(saved.body, /lib\/b\.js/);
  assert.equal(tokens(saved, card.id), 2);
  // reject_stale_patch on a todo that is not awaiting integration fails before any write: back to pending, 400.
  const plain = await todo();
  const failing = await propose(plain, [{ action: 'reject_stale_patch' }]);
  const refused = await decide(failing, 'go');
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /step_failed: reject_stale_patch/);
  assert.equal((await getDecision(dataDir, failing.id)).status, 'pending');
  assert.equal((await getTodo(dataDir, cwd, plain.id)).updatedAt, plain.updatedAt);
});

// Acceptance regressions for F3/F4: foreign revisions and interrupted domain completion.
for (const change of ['title', 'revision-only']) {
  test(`F3: a foreign ${change} write in the same clock millisecond is never adopted`, async (t) => {
    const item = await todo();
    const card = await propose(item, [
      { action: 'append_note', params: { text: 'owned-note' } },
      { action: 'defer_todo', params: { reason: 'must not run after a foreign write' } },
    ]);
    await crashInFirstStep(card, item, async () => {
      const now = Date.now() + 1000;
      t.mock.timers.enable({ apis: ['Date'], now });
      try {
        const doc = await noteStep1(card, item, 'owned-note')();
        const own = doc.items.find((row) => row.id === item.id);
        const foreign = (await updateTodo(dataDir, cwd, item.id, {
          title: change === 'title' ? 'Foreign edit' : own.title,
          expectedUpdatedAt: own.updatedAt,
        })).items.find((row) => row.id === item.id);
        assert.equal(Date.now(), now, 'both writes use exactly the same wall-clock millisecond');
        assert.equal(Date.parse(foreign.updatedAt) - Date.parse(own.updatedAt), 1);
        assert.deepEqual(foreign.changelog, own.changelog, 'the foreign write has no changelog entry');
        if (change === 'revision-only') {
          const { updatedAt: ownRevision, ...ownState } = own;
          const { updatedAt: foreignRevision, ...foreignState } = foreign;
          assert.notEqual(ownRevision, foreignRevision);
          assert.deepEqual(foreignState, ownState, 'a content fingerprint cannot detect this foreign write');
        }
      } finally { t.mock.timers.reset(); }
    });
    const result = await decide(await getDecision(dataDir, card.id), 'go');
    assert.equal(result.status, 409, 'any foreign revision must stop recovery');
    assert.equal((await getDecision(dataDir, card.id)).staleReason, 'conflict');
    assert.equal((await getTodo(dataDir, cwd, item.id)).status, 'idea');
  });
}

/** Fail after the real backend commits, before the domain caller can finish its other effects. */
async function failAfterTodoCommit(card, matches) {
  const prev = setTodosBackend(/** @type {any} */ (null));
  let injected = false;
  setTodosBackend(Object.assign(Object.create(prev), {
    updateTodo: async (d, c, id, patch) => {
      const result = await prev.updateTodo(d, c, id, patch);
      if (!injected && id === card.subject.todoId && matches(patch)) {
        injected = true;
        throw new Error('Simulated process loss after durable todo commit');
      }
      return result;
    },
  }));
  let response;
  try { response = await decide(card, 'go'); } finally { setTodosBackend(prev); }
  assert.equal(injected, true, 'the real production caller reached the durable write');
  assert.equal(response.status, 400);
  const pending = await getDecision(dataDir, card.id);
  assert.equal(pending.status, 'pending');
  assert.equal(pending.triageProgress.pending.step, 1);
  assert.deepEqual(pending.triageProgress.stepsDone, []);
  return pending;
}

test('F4: extend_scope recovery completes the Watcher cleanup after the todo commit', async () => {
  const { storeWorkspaceWatcherScopeRequest } = await import('../lib/workspace-watcher-cycle-close.js');
  const { mutateWorkspaceWatcherRow, getWorkspaceWatcher } = await import('../lib/persist/workspace-watchers-persist.js');
  const item = await todo({ body: 'Leaf.\n\n## Leaf scope\n- `lib/a.js`\n' });
  await storeWorkspaceWatcherScopeRequest({ dataDir, workspaceFolder: cwd, todoId: item.id, files: ['lib/b.js'], reason: 'r' });
  const until = new Date(Date.now() + 60_000).toISOString();
  mutateWorkspaceWatcherRow(cwd, ({ row }) => ({
    blockedBackoff: { ...row.blockedBackoff, [item.id]: { until, count: 1 } },
    blockedReasonStreak: { ...row.blockedReasonStreak, [item.id]: { code: 'needs_rescope', count: 1 } },
    failures: { ...row.failures, [item.id]: 1 },
    lastBlocked: { todoId: item.id, at: new Date().toISOString(), reasonCode: 'needs_rescope', count: 1 },
  }), { dataDir });
  const card = await propose(await getTodo(dataDir, cwd, item.id), [{ action: 'extend_scope' }]);
  const pending = await failAfterTodoCommit(card, (patch) => String(patch.appendChangelog?.text).includes(`[triage ${card.id}#1]`));
  assert.ok(getWorkspaceWatcher(cwd, { dataDir }).blockedBackoff[item.id]);
  assert.doesNotMatch((await getTodo(dataDir, cwd, item.id)).body, /## Scope request/);
  const result = await decide(pending, 'go');
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const row = getWorkspaceWatcher(cwd, { dataDir });
  assert.deepEqual({
    backoff: row.blockedBackoff?.[item.id], streak: row.blockedReasonStreak?.[item.id],
    failures: row.failures?.[item.id], lastBlockedTodo: row.lastBlocked?.todoId,
  }, { backoff: undefined, streak: undefined, failures: undefined, lastBlockedTodo: undefined });
});

test('F4: reject_stale_patch recovery completes registry and lock effects after the todo commit', async (t) => {
  const { mutateWorktreeRegistry, getWorktreeRecord } = await import('../lib/persist/worktree-registry-persist.js');
  const { acquireIntegrationLock, getIntegrationLock, releaseSingleIntegrationLock } = await import('../lib/integration-lock.js');
  const initial = await todo();
  const item = (await updateTodo(dataDir, cwd, initial.id, { integration: { state: 'ready' } })).items.find((row) => row.id === initial.id);
  mutateWorktreeRegistry((doc) => {
    doc.items[item.id] = {
      todoId: item.id, workspaceFolder: cwd, worktreePath: path.join(cwd, 'worktree-fixture'),
      branch: 'todo/test', baseCommit: 'a'.repeat(40), integrationState: 'ready',
      creationState: 'ready', executionState: 'execution_closed',
    };
    return { result: null, changed: true };
  }, { dataDir });
  assert.equal(acquireIntegrationLock({ dataDir, workspaceFolder: cwd, owner: 'single', todoId: item.id }).ok, true);
  t.after(() => releaseSingleIntegrationLock({ dataDir, workspaceFolder: cwd, todoIds: [item.id] }));
  const card = await propose(item, [{ action: 'reject_stale_patch' }]);
  const pending = await failAfterTodoCommit(card, (patch) => String(patch.integration?.reason).includes(`[triage ${card.id}#1]`));
  assert.equal((await getTodo(dataDir, cwd, item.id)).integration.state, 'rejected');
  assert.equal(getWorktreeRecord(item.id, { dataDir }).integrationState, 'ready');
  assert.equal(getIntegrationLock({ dataDir, workspaceFolder: cwd }).todoId, item.id);
  const result = await decide(pending, 'go');
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual({
    registryState: getWorktreeRecord(item.id, { dataDir }).integrationState,
    lockTodo: getIntegrationLock({ dataDir, workspaceFolder: cwd })?.todoId,
  }, { registryState: 'rejected', lockTodo: undefined });
});

test('F3: a foreign write after reject_stale_patch in the same clock millisecond is never adopted', async (t) => {
  const initial = await todo();
  const item = (await updateTodo(dataDir, cwd, initial.id, { integration: { state: 'ready' } })).items.find((row) => row.id === initial.id);
  const card = await propose(item, [
    { action: 'reject_stale_patch' },
    { action: 'append_note', params: { text: 'must not run after a foreign write' } },
  ]);
  await crashInFirstStep(card, item, async () => {
    const now = Date.now() + 1000;
    t.mock.timers.enable({ apis: ['Date'], now });
    try {
      const { rejectWorkspaceTodoIntegration } = await import('../lib/workspace-watcher-integration.js');
      const rejected = await rejectWorkspaceTodoIntegration({
        dataDir, workspaceFolder: cwd, todoId: item.id, expectedUpdatedAt: item.updatedAt,
        operation: triageStepOperation(card, 0, 'go', item.updatedAt),
        reason: `Stale patch rejected by owner (triage) [triage ${card.id}#1]`,
      });
      assert.equal(rejected.ok, true);
      const foreign = (await updateTodo(dataDir, cwd, item.id, { title: 'Foreign edit', expectedUpdatedAt: rejected.item.updatedAt })).items.find((row) => row.id === item.id);
      assert.equal(Date.now(), now);
      assert.equal(Date.parse(foreign.updatedAt) - Date.parse(rejected.item.updatedAt), 1);
      assert.deepEqual(foreign.changelog, rejected.item.changelog);
    } finally { t.mock.timers.reset(); }
  });
  const result = await decide(await getDecision(dataDir, card.id), 'go');
  assert.equal(result.status, 409, 'integration token must not hide a foreign revision');
  assert.equal((await getDecision(dataDir, card.id)).staleReason, 'conflict');
  assert.doesNotMatch((await getTodo(dataDir, cwd, item.id)).body, /must not run/);
});

for (const action of ['append_note', 'start_plan_review', 'create_port_leaf', 'close_no_code']) {
  for (const phase of ['before_intent', 'intent_recorded', 'todo_committed', 'effects_completed', 'progress_recorded']) {
    test(`durable ${action}: crash at ${phase} then human reopen has exactly one complete effect`, async () => {
      const item = await todo();
      const step = action === 'append_note' ? { action, params: { text: 'boundary-note' } } : { action };
      const card = await propose(item, [step]);
      const claimed = await changeDecision(dataDir, card.id, card.revision, 'deciding', { claimedAt: new Date(Date.now() - 1000).toISOString() });
      await assert.rejects(executeTriageProposal(claimed, 'go', dataDir, '', { revision: claimed.revision }, {
        checkpoint: (point) => { if (point === phase) throw new Error('Simulated crash at durable boundary'); },
      }), /Simulated crash/);
      const stranded = await getDecision(dataDir, card.id);
      assert.equal(stranded.status, 'deciding');
      const reopened = await post(`/api/decisions/${card.id}/reopen`, { expectedRevision: stranded.revision });
      assert.equal(reopened.status, 200, JSON.stringify(reopened.body));
      const result = await decide(reopened.body.decision, 'go');
      assert.equal(result.status, 200, JSON.stringify(result.body));
      const saved = await getTodo(dataDir, cwd, item.id);
      assert.equal(tokens(saved, card.id), 1);
      assert.deepEqual(result.body.decision.response.stepsDone, [1]);
      if (action === 'append_note') assert.equal(saved.body.match(/boundary-note/g).length, 1);
      if (action === 'create_port_leaf') {
        const ports = (await listTodos(dataDir, cwd)).items.filter((row) => row.sourceTodoId === item.id);
        assert.equal(ports.length, 1);
        assert.equal(result.body.decision.response.results[0].createdTodoId, ports[0].id);
      }
      if (action === 'close_no_code') {
        const gates = (await listDecisions(dataDir, cwd)).filter((row) => row.kind === 'integration' && row.subject.todoId === item.id);
        assert.equal(gates.length, 1);
        assert.equal(gates[0].humanOnly, true);
      }
    });
  }
}

async function integrationFixture(t) {
  const { mutateWorktreeRegistry } = await import('../lib/persist/worktree-registry-persist.js');
  const { acquireIntegrationLock, releaseSingleIntegrationLock } = await import('../lib/integration-lock.js');
  const original = await todo();
  const item = (await updateTodo(dataDir, cwd, original.id, { integration: { state: 'ready' } })).items.find((row) => row.id === original.id);
  mutateWorktreeRegistry((doc) => {
    doc.items[item.id] = { todoId: item.id, workspaceFolder: cwd, worktreePath: path.join(cwd, 'fixture'),
      branch: 'todo/test', baseCommit: 'a'.repeat(40), integrationState: 'ready', creationState: 'ready' };
    return { result: null };
  }, { dataDir });
  assert.equal(acquireIntegrationLock({ dataDir, workspaceFolder: cwd, owner: 'single', todoId: item.id }).ok, true);
  t.after(() => releaseSingleIntegrationLock({ dataDir, workspaceFolder: cwd, todoIds: [item.id] }));
  return item;
}

for (const effect of ['watcher-plan', 'watcher-scope', 'registry', 'lock']) {
  for (const timing of ['before', 'after']) {
    test(`domain phase ${effect}: failure ${timing} durable rename is recoverable`, async (t) => {
      const { getWorkspaceWatchersDataPath, mutateWorkspaceWatcherRow, getWorkspaceWatcher } = await import('../lib/persist/workspace-watchers-persist.js');
      const { worktreeRegistryPath, getWorktreeRecord } = await import('../lib/persist/worktree-registry-persist.js');
      const { integrateBatchStorePath, getIntegrationLock } = await import('../lib/integration-lock.js');
      const item = ['registry', 'lock'].includes(effect) ? await integrationFixture(t) : await todo({ body: 'Leaf.\n\n## Leaf scope\n- `lib/a.js`\n' });
      if (effect === 'watcher-scope') {
        const { storeWorkspaceWatcherScopeRequest } = await import('../lib/workspace-watcher-cycle-close.js');
        await storeWorkspaceWatcherScopeRequest({ dataDir, workspaceFolder: cwd, todoId: item.id, files: ['lib/b.js'], reason: 'r' });
      }
      if (effect.startsWith('watcher')) mutateWorkspaceWatcherRow(cwd, ({ row }) => ({
        planRequests: { ...row.planRequests, [item.id]: 'old-request' }, failures: { ...row.failures, [item.id]: 1 },
      }), { dataDir });
      const action = effect === 'watcher-plan' ? 'start_plan_review' : effect === 'watcher-scope' ? 'extend_scope' : 'reject_stale_patch';
      const card = await propose(await getTodo(dataDir, cwd, item.id), [{ action }]);
      const target = effect.startsWith('watcher') ? getWorkspaceWatchersDataPath({ dataDir }) : effect === 'registry' ? worktreeRegistryPath({ dataDir }) : integrateBatchStorePath(dataDir);
      const rename = fs.renameSync;
      let injected = false;
      t.mock.method(fs, 'renameSync', (from, to) => {
        if (String(to) === target && !injected) {
          injected = true;
          if (timing === 'after') rename(from, to);
          throw new Error('Simulated domain phase loss');
        }
        return rename(from, to);
      });
      let first;
      try { first = await decide(card, 'go'); } finally { t.mock.restoreAll(); }
      assert.equal(injected, true, 'the actual domain store write was reached');
      assert.equal(first.status, 400);
      const pending = await getDecision(dataDir, card.id);
      assert.deepEqual(pending.triageProgress.stepsDone, []);
      const result = await decide(pending, 'go');
      assert.equal(result.status, 200, JSON.stringify(result.body));
      if (effect === 'watcher-plan') assert.equal(getWorkspaceWatcher(cwd, { dataDir }).planRequests[item.id], undefined);
      if (effect === 'watcher-scope') assert.equal(getWorkspaceWatcher(cwd, { dataDir }).failures[item.id], undefined);
      if (['registry', 'lock'].includes(effect)) {
        assert.equal(getWorktreeRecord(item.id, { dataDir }).integrationState, 'rejected');
        assert.equal(getIntegrationLock({ dataDir, workspaceFolder: cwd }), null);
      }
      assert.deepEqual(result.body.decision.response.stepsDone, [1]);
    });
  }
}

test('recovery preserves an identical plan marker recreated in a newer generation', async () => {
  const { mutateWorkspaceWatcherRow, getWorkspaceWatcher } = await import('../lib/persist/workspace-watchers-persist.js');
  const item = await todo();
  const card = await propose(item, [{ action: 'start_plan_review' }]);
  const put = () => mutateWorkspaceWatcherRow(cwd, ({ row }) => ({ planRequests: { ...row.planRequests, [item.id]: 'same-marker' } }), { dataDir });
  put();
  const pending = await failAfterTodoCommit(card, (patch) => String(patch.appendChangelog?.text).includes(`[triage ${card.id}#1]`));
  const oldGeneration = getWorkspaceWatcher(cwd, { dataDir }).effectGenerations[`planRequests:${item.id}`];
  mutateWorkspaceWatcherRow(cwd, ({ row }) => {
    const planRequests = { ...row.planRequests };
    delete planRequests[item.id];
    return { planRequests };
  }, { dataDir });
  put();
  assert.notEqual(getWorkspaceWatcher(cwd, { dataDir }).effectGenerations[`planRequests:${item.id}`], oldGeneration);
  assert.equal((await decide(pending, 'go')).status, 200);
  assert.equal(getWorkspaceWatcher(cwd, { dataDir }).planRequests[item.id], 'same-marker');
});

test('scope recovery removes old slots while preserving newer Watcher state for the same todo', async () => {
  const { storeWorkspaceWatcherScopeRequest } = await import('../lib/workspace-watcher-cycle-close.js');
  const { mutateWorkspaceWatcherRow, getWorkspaceWatcher } = await import('../lib/persist/workspace-watchers-persist.js');
  const item = await todo({ body: 'Leaf.\n\n## Leaf scope\n- `lib/a.js`\n' });
  await storeWorkspaceWatcherScopeRequest({ dataDir, workspaceFolder: cwd, todoId: item.id, files: ['lib/b.js'], reason: 'r' });
  mutateWorkspaceWatcherRow(cwd, ({ row }) => ({ failures: { ...row.failures, [item.id]: 1 },
    blockedReasonStreak: { ...row.blockedReasonStreak, [item.id]: { code: 'needs_rescope', count: 1 } } }), { dataDir });
  const card = await propose(await getTodo(dataDir, cwd, item.id), [{ action: 'extend_scope' }]);
  const pending = await failAfterTodoCommit(card, (patch) => String(patch.appendChangelog?.text).includes(`[triage ${card.id}#1]`));
  mutateWorkspaceWatcherRow(cwd, ({ row }) => ({ failures: { ...row.failures, [item.id]: 2 } }), { dataDir });
  assert.equal((await decide(pending, 'go')).status, 200);
  const row = getWorkspaceWatcher(cwd, { dataDir });
  assert.equal(row.failures[item.id], 2);
  assert.equal(row.blockedReasonStreak[item.id], undefined, 'the unchanged original slot is completed');
});

test('reject recovery preserves a newer registry result and a replacement lock for the same todo', async (t) => {
  const { mutateWorktreeRegistry, getWorktreeRecord } = await import('../lib/persist/worktree-registry-persist.js');
  const { acquireIntegrationLock, releaseSingleIntegrationLock, getIntegrationLock } = await import('../lib/integration-lock.js');
  const item = await integrationFixture(t);
  const card = await propose(item, [{ action: 'reject_stale_patch' }]);
  const pending = await failAfterTodoCommit(card, (patch) => String(patch.integration?.reason).includes(`[triage ${card.id}#1]`));
  const oldLock = getIntegrationLock({ dataDir, workspaceFolder: cwd });
  releaseSingleIntegrationLock({ dataDir, workspaceFolder: cwd, todoIds: [item.id] });
  const replacement = acquireIntegrationLock({ dataDir, workspaceFolder: cwd, owner: 'single', todoId: item.id, now: oldLock.since }).lock;
  assert.notEqual(replacement.generation, oldLock.generation, 'even an identical timestamp is a new lock');
  mutateWorktreeRegistry((doc) => {
    doc.items[item.id].branch = 'todo/newer-result';
    return { result: null };
  }, { dataDir });
  const newer = getWorktreeRecord(item.id, { dataDir });
  assert.equal((await decide(pending, 'go')).status, 200);
  assert.deepEqual(getWorktreeRecord(item.id, { dataDir }), newer);
  assert.deepEqual(getIntegrationLock({ dataDir, workspaceFolder: cwd }), replacement);
});

test('create_port_leaf keeps its intent after an unacknowledged creation and recovers the same leaf', async () => {
  const item = await todo();
  const card = await propose(item, [{ action: 'create_port_leaf' }]);
  const prev = setTodosBackend(/** @type {any} */ (null));
  let injected = false;
  setTodosBackend(Object.assign(Object.create(prev), { addTodo: async (...args) => {
    const result = await prev.addTodo(...args);
    if (!injected) { injected = true; throw new Error('Lost port creation acknowledgement'); }
    return result;
  } }));
  let first;
  try { first = await decide(card, 'go'); } finally { setTodosBackend(prev); }
  assert.equal(first.status, 400);
  const pending = await getDecision(dataDir, card.id);
  assert.equal(pending.triageProgress.pending.step, 1);
  const created = (await listTodos(dataDir, cwd)).items.filter((row) => row.sourceTodoId === item.id);
  assert.equal(created.length, 1);
  assert.equal((await getTodo(dataDir, cwd, item.id)).updatedAt, item.updatedAt, 'crash preceded the subject write');
  const result = await decide(pending, 'go');
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.decision.response.results[0].createdTodoId, created[0].id);
  assert.equal((await listTodos(dataDir, cwd)).items.filter((row) => row.sourceTodoId === item.id).length, 1);
});

test('port-leaf result lookup failures stay pending and are never hidden as a successful empty id', async () => {
  const item = await todo();
  const card = await propose(item, [{ action: 'create_port_leaf' }]);
  const pending = await failAfterTodoCommit(card, (patch) => String(patch.appendChangelog?.text).includes(`[triage ${card.id}#1]`));
  const port = (await listTodos(dataDir, cwd)).items.find((row) => row.sourceTodoId === item.id);
  const prev = setTodosBackend(/** @type {any} */ (null));
  setTodosBackend(Object.assign(Object.create(prev), { getTodo: (d, c, id) => {
    if (id === port.id) throw new Error('Port result read unavailable');
    return prev.getTodo(d, c, id);
  } }));
  let failed;
  try { failed = await decide(pending, 'go'); } finally { setTodosBackend(prev); }
  assert.equal(failed.status, 400);
  assert.deepEqual((await getDecision(dataDir, card.id)).triageProgress.stepsDone, []);
  const result = await decide(await getDecision(dataDir, card.id), 'go');
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.decision.response.results[0].createdTodoId, port.id);
});

test('a foreign revision after the last progress record is rejected on reopen', async () => {
  const item = await todo();
  const card = await propose(item, [{ action: 'append_note', params: { text: 'last-step' } }]);
  const claimed = await changeDecision(dataDir, card.id, card.revision, 'deciding', { claimedAt: new Date(Date.now() - 1000).toISOString() });
  await assert.rejects(executeTriageProposal(claimed, 'go', dataDir, '', { revision: claimed.revision }, {
    checkpoint: (phase) => { if (phase === 'progress_recorded') throw new Error('Crash after progress'); },
  }), /Crash after progress/);
  await updateTodo(dataDir, cwd, item.id, { title: item.title });
  const stranded = await getDecision(dataDir, card.id);
  const reopened = await post(`/api/decisions/${card.id}/reopen`, { expectedRevision: stranded.revision });
  assert.equal(reopened.status, 200);
  assert.equal((await decide(reopened.body.decision, 'go')).status, 409);
  assert.equal((await getTodo(dataDir, cwd, item.id)).body.match(/last-step/g).length, 1);
});

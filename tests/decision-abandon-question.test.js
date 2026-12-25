/**
 * "Drop question": a pending `decision_request` card can be closed without an answer. It uses the shared
 * undo queue, calls the human dismiss route, chooses no option and tells a polling agent it was dropped.
 */
import './helpers/isolated-data-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import express from 'express';
import { ISOLATED_DATA_DIR as dataDir } from './helpers/isolated-data-dir.js';
import { makeTempDir } from './helpers/temp-dir.js';
import { flattenLit } from './helpers/flatten-lit.js';
import { setPassword, createSession, getCsrfTokenForSessionToken, AUTH_CSRF_HEADER, requireAuth } from '../lib/auth.js';
import { registerDecisionsRoutes } from '../lib/routes/decisions-routes.js';
import { requestDecision } from '../lib/decisions/decision-request.js';
import { closeDecisionStores } from '../lib/decisions/decision-store.js';
import { createCretliMcpToolHandlers } from '../lib/mcp/mcp-builtin-tools.js';
import { DecisionCardHostMixin, renderDecisionCard } from '../app_front/features/decisions/decisionCardHost.js';
import { DISMISS_OPTION_ID, canAbandonQuestion } from '../app_front/features/decisions/decisionLogic.js';
import { en } from '../app_front/i18n/en.js';

const cwd = makeTempDir('cretli-abandon-');
setPassword('decision-test-password');
const session = createSession();
const app = express();
app.use(express.json());
app.use(requireAuth);
registerDecisionsRoutes(app, { dataDir, getCurrentCwd: () => cwd });
const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await closeDecisionStores();
});

const chatId = randomUUID();
const ask = (idempotencyKey) => requestDecision(dataDir, {
  workspaceFolder: cwd, chatId, title: 'Read production?', idempotencyKey,
  options: [{ id: 'yes', label: 'Yes', effect: 'One read' }, { id: 'no', label: 'No', effect: 'Nothing' }],
  recommended: 'yes', why: 'Only production has it.',
}).then((result) => result.decision);

/** Card host without Lit; its requests go to the real route as the signed-in human. */
function makeHost(t, requests) {
  const Host = DecisionCardHostMixin(class { requestUpdate() {} dispatchEvent() { return true; } });
  const host = /** @type {any} */ (new Host());
  t.after(() => { if (host._noticeTimer) clearTimeout(host._noticeTimer); });
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '');
    requests.push(path);
    return realFetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method: init.method, body: init.body,
      headers: { 'content-type': 'application/json', cookie: `cr_session=${encodeURIComponent(session)}`, [AUTH_CSRF_HEADER]: getCsrfTokenForSessionToken(session) },
    });
  });
  return host;
}

test('only a pending question asked by a chat agent can be dropped', async () => {
  const card = await ask('eligible');
  assert.equal(canAbandonQuestion(card), true);
  assert.equal(canAbandonQuestion({ ...card, status: 'decided' }), false);
  assert.equal(canAbandonQuestion({ ...card, producer: 'host-gate-adapter', dedupeKey: 'gate:x' }), false);
  assert.equal(canAbandonQuestion({ ...card, dedupeKey: `watcher:${cwd}:t` }), false, 'Watcher cards hold their todos');
  assert.equal(canAbandonQuestion({ ...card, dedupeKey: `chat_send:${chatId}:h` }), false, 'permissions have their own cancel');
  assert.equal(canAbandonQuestion(null), false);
  const view = { pending: new Map(), autonomy: null, detailId: '', readDraft: () => '', evidence: () => '' };
  const markup = flattenLit(renderDecisionCard(view, card));
  assert.match(markup, /data-decision-abandon/);
  assert.ok(markup.includes(en.decisions.abandon));
  assert.doesNotMatch(flattenLit(renderDecisionCard({ ...view, readonly: true }, card)), /data-decision-abandon/);
  const queued = flattenLit(renderDecisionCard({ ...view, pending: new Map([[card.id, { card, optionId: DISMISS_OPTION_ID }]]) }, card));
  assert.doesNotMatch(queued, /data-decision-abandon/);
  assert.doesNotMatch(queued, /__dismiss__/);
});

test('dropping waits in the undo window, then closes the card without an answer', async (t) => {
  const card = await ask('drop');
  const requests = [];
  const host = makeHost(t, requests);
  const resolved = [];
  host.onDecisionResolved = (_card, decision) => resolved.push(decision);
  host.autonomy = { gesturesLeft: 5, nextIsControl: true };
  host.select(card, DISMISS_OPTION_ID);
  assert.equal(host.pending.size, 1, 'a control card does not block dropping');
  host.undo(card.id);
  assert.equal(host.pending.size, 0);
  assert.deepEqual(requests, []);

  const entry = { card, optionId: DISMISS_OPTION_ID };
  await host.sendDecision(entry, false);
  assert.deepEqual(requests, [`/api/decisions/${card.id}/dismiss`]);
  assert.equal(host.notice, en.decisions.abandoned);
  assert.equal(host.lastAnswered, undefined, 'a dropped question is not an answer');
  assert.equal(resolved[0].status, 'stale');
  assert.equal(resolved[0].optionId, undefined);
  assert.equal(resolved[0].dismissedBy.kind, 'human-session');

  const handlers = createCretliMcpToolHandlers({ decisionRequest: (args) => requestDecision(dataDir, args) }, { workspaceFolder: cwd, chatId, mode: 'agent' });
  const result = await handlers.decision_request({ decision_id: card.id });
  assert.match(JSON.stringify(result.content), /stale \(the human dropped this question without an answer/);
});

test('a card that changed meanwhile is not reported as dropped', async (t) => {
  const card = await ask('conflict');
  const host = makeHost(t, []);
  let stale = 0;
  host.onDecisionStale = () => { stale += 1; };
  await host.dismissDecision({ ...card, revision: card.revision + 1 });
  assert.equal(stale, 1);
  assert.equal(host.noticeTone, 'error');
  assert.equal((await requestDecision(dataDir, { workspaceFolder: cwd, chatId, decisionId: card.id })).decision.status, 'pending');
});

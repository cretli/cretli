/**
 * Multiple-choice decision cards end to end: the card renders toggles and a confirm button, the host sends
 * `__multi__` with the ticked ids, and the human resolve route validates them before the card is decided.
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
import { closeDecisionStores, getDecision } from '../lib/decisions/decision-store.js';
import { DecisionCardHostMixin, renderDecisionCard } from '../app_front/features/decisions/decisionCardHost.js';

const cwd = makeTempDir('cretli-multi-');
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
const ask = (idempotencyKey, extra = {}) => requestDecision(dataDir, {
  workspaceFolder: cwd, chatId, title: 'What next?', idempotencyKey, multiple: true,
  options: [{ id: 'a', label: 'Alpha', effect: 'Do alpha' }, { id: 'b', label: 'Beta', effect: 'Do beta' }, { id: 'c', label: 'Gamma', effect: 'Do gamma' }],
  recommended: 'a', why: 'Alpha is closest to done.', ...extra,
}).then((result) => result.decision);

const post = (id, body) => fetch(`http://127.0.0.1:${server.address().port}/api/decisions/${id}`, {
  method: 'POST', body: JSON.stringify(body),
  headers: { 'content-type': 'application/json', cookie: `cr_session=${encodeURIComponent(session)}`, [AUTH_CSRF_HEADER]: getCsrfTokenForSessionToken(session) },
});

test('a multiple-choice card renders toggles and a confirm button disabled until something is ticked', async () => {
  const card = await ask('render');
  const view = { pending: new Map(), autonomy: null, detailId: '', readDraft: () => '', evidence: () => '', multiPicks: new Map() };
  const markup = flattenLit(renderDecisionCard(view, card));
  assert.match(markup, /data-multi-submit/);
  assert.equal((markup.match(/aria-pressed="false"/g) || []).length, 3);
  const ticked = flattenLit(renderDecisionCard({ ...view, multiPicks: new Map([[card.id, ['b']]]) }, card));
  assert.equal((ticked.match(/aria-pressed="true"/g) || []).length, 1);
  const single = await requestDecision(dataDir, { workspaceFolder: cwd, chatId, title: 'One', idempotencyKey: 'one',
    options: [{ id: 'a', label: 'A', effect: 'a' }, { id: 'b', label: 'B', effect: 'b' }], recommended: 'a', why: 'w' });
  assert.doesNotMatch(flattenLit(renderDecisionCard(view, single.decision)), /data-multi-submit/);
});

test('the host queues one __multi__ answer for several ticks and a plain answer for one', async () => {
  const card = await ask('host');
  const Host = DecisionCardHostMixin(class { requestUpdate() {} dispatchEvent() { return true; } });
  const host = /** @type {any} */ (new Host());
  host.toggleMultiPick(card, 'c');
  host.toggleMultiPick(card, 'a');
  host.toggleMultiPick(card, 'b');
  host.toggleMultiPick(card, 'b');
  assert.deepEqual(host.multiPicks.get(card.id), ['c', 'a']);
  host.selectMany(card, ['a', 'c']);
  const entry = host.queue.pending.get(card.id);
  assert.equal(entry.optionId, '__multi__');
  assert.deepEqual(entry.optionIds, ['a', 'c']);
  host.undo(card.id);
  host.selectMany(card, ['b']);
  assert.equal(host.queue.pending.get(card.id).optionId, 'b');
  host.undo(card.id);
  if (host._noticeTimer) clearTimeout(host._noticeTimer);
});

test('the route validates the ticked ids, refuses gestures and stores every chosen option', async () => {
  const card = await ask('route');
  assert.equal((await post(card.id, { optionId: '__multi__', optionIds: ['a', 'zz'], expectedRevision: card.revision })).status, 400);
  assert.equal((await post(card.id, { optionId: '__multi__', optionIds: [], expectedRevision: card.revision })).status, 400);
  assert.equal((await post(card.id, { optionId: '__multi__', optionIds: ['a', 'b'], gesture: true, expectedRevision: card.revision })).status, 403);
  const single = await requestDecision(dataDir, { workspaceFolder: cwd, chatId, title: 'One', idempotencyKey: 'single-route',
    options: [{ id: 'a', label: 'A', effect: 'a' }, { id: 'b', label: 'B', effect: 'b' }], recommended: 'a', why: 'w' });
  assert.equal((await post(single.decision.id, { optionId: '__multi__', optionIds: ['a', 'b'], expectedRevision: single.decision.revision })).status, 400);
  const res = await post(card.id, { optionId: '__multi__', optionIds: ['c', 'a'], expectedRevision: card.revision, detailsOpened: true });
  const body = await res.json();
  const stored = await getDecision(dataDir, card.id);
  assert.equal(stored.status, 'decided', JSON.stringify(body));
  if (stored.status === 'decided') {
    assert.equal(stored.optionId, '__multi__');
    assert.deepEqual(stored.response.optionIds, ['a', 'c']);
    assert.deepEqual(stored.response.options.map((o) => o.label), ['Alpha', 'Gamma']);
  }
});

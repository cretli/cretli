// Resolve answers after the durable `decided` write; continuation and card sync run afterwards from the
// `postEffects` marker (lib/decisions/decision-effects.js), with a visible trace, retries and a restart replay.
import './helpers/isolated-data-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { ISOLATED_DATA_DIR as dataDir } from './helpers/isolated-data-dir.js';
import { makeTempDir } from './helpers/temp-dir.js';
import { setPassword, createSession, getCsrfTokenForSessionToken, AUTH_CSRF_HEADER, requireAuth } from '../lib/auth.js';
import { addTodo, updateTodo } from '../lib/persist/todos-store.js';
import { closeDecisionStores, getDecision, listDecisionEvents, listDecisionsWithStatus } from '../lib/decisions/decision-store.js';
import { createWatcherHumanDecision } from '../lib/decisions/decision-request.js';
import { syncDecisionCards } from '../lib/decisions/decision-adapters.js';
import { createDecisionEffectsRunner, defaultPostEffectHandlers } from '../lib/decisions/decision-effects.js';
import { registerDecisionsRoutes } from '../lib/routes/decisions-routes.js';

setPassword('decision-async-effects-password');
const session = createSession();
const headers = { cookie: `cr_session=${encodeURIComponent(session)}`, [AUTH_CSRF_HEADER]: getCsrfTokenForSessionToken(session) };
const servers = [];
after(async () => {
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  await closeDecisionStores();
});

/** One "server process": its own routes and effects runner over the shared data directory. */
async function startServer(cwd, extra = {}) {
  const app = express();
  app.use(express.json());
  app.use(requireAuth);
  registerDecisionsRoutes(app, { dataDir, getCurrentCwd: () => cwd, effectsReplayDelayMs: 60_000, ...extra });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  return async (method, url, body) => {
    const response = await fetch(base + url, {
      method, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json() };
  };
}
const waitFor = async (check, label, timeoutMs = 10_000) => {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > until) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};
/** A todo with a draft plan, which the todo adapter turns into a plan_approval card. */
async function draftTodo(cwd, title) {
  const { item } = await addTodo(dataDir, cwd, { title, status: 'idea' });
  await updateTodo(dataDir, cwd, item.id, { plan: { markdown: `Plan: ${title}`, updatedAt: new Date().toISOString() } });
}
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

test('10 parallel resolves of different cards: no 5xx, each card decided exactly once', async () => {
  const cwd = makeTempDir('cretli-decisions-parallel-');
  const call = await startServer(cwd);
  for (let i = 0; i < 10; i += 1) await draftTodo(cwd, `parallel ${i}`);
  await syncDecisionCards(dataDir, cwd);
  const cards = await listDecisionsWithStatus(dataDir, cwd, 'pending');
  assert.equal(cards.length, 10);
  // Every card is posted twice at once: one claim wins, the duplicate gets 409, nothing fails with 5xx.
  const posts = cards.flatMap((card) => [0, 1].map(() => call('POST', `/api/decisions/${card.id}`, {
    optionId: 'reject', expectedRevision: card.revision, detailsOpened: true,
  }).then((res) => ({ id: card.id, ...res }))));
  const results = await Promise.all(posts);
  assert.deepEqual(results.filter((r) => r.status >= 500), []);
  for (const card of cards) {
    const mine = results.filter((r) => r.id === card.id);
    assert.deepEqual(mine.map((r) => r.status).sort(), [200, 409], `card ${card.id}`);
  }
  const auditLines = fs.readFileSync(path.join(dataDir, 'approvals', 'decisions-audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  for (const card of cards) {
    const stored = await getDecision(dataDir, card.id);
    assert.equal(stored.status, 'decided');
    assert.equal(stored.optionId, 'reject');
    const events = (await listDecisionEvents(dataDir, card.id)).items;
    assert.equal(events.filter((e) => e.type === 'answered').length, 1);
    assert.equal(auditLines.filter((row) => row.id === card.id).length, 1);
  }
  // The post-response effects settle on their own.
  await waitFor(async () => (await Promise.all(cards.map((c) => getDecision(dataDir, c.id)))).every((c) => c.postEffects?.status === 'done'), 'effects done');
});

test('a failing post-response effect leaves a visible trace and is retried', async () => {
  const cwd = makeTempDir('cretli-decisions-retry-');
  let syncCalls = 0;
  const logs = [];
  const runner = createDecisionEffectsRunner({
    dataDir, retryDelaysMs: [30, 30],
    log: (...args) => logs.push(args.join(' ')),
    handlers: {
      ...defaultPostEffectHandlers(dataDir, syncDecisionCards),
      sync: async () => { syncCalls += 1; if (syncCalls === 1) throw new Error('storage busy'); },
    },
  });
  const call = await startServer(cwd, { decisionEffects: runner });
  await draftTodo(cwd, 'retry me');
  await syncDecisionCards(dataDir, cwd);
  const [card] = await listDecisionsWithStatus(dataDir, cwd, 'pending');
  const res = await call('POST', `/api/decisions/${card.id}`, { optionId: 'reject', expectedRevision: card.revision, detailsOpened: true });
  assert.equal(res.status, 200);
  assert.equal(res.body.decision.status, 'decided');
  const failedEvent = await waitFor(async () => (await listDecisionEvents(dataDir, card.id)).items.find((e) => e.type === 'post_effect_failed'), 'failure trace');
  assert.equal(failedEvent.snapshot.effect, 'sync');
  assert.match(failedEvent.snapshot.reason, /storage busy/);
  assert.ok(logs.some((line) => line.includes('post-response effect sync failed')));
  const settled = await waitFor(async () => { const c = await getDecision(dataDir, card.id); return c.postEffects?.status === 'done' && c; }, 'retry');
  assert.equal(syncCalls, 2);
  assert.equal(settled.postEffects.attempts, 1);
  assert.match(settled.postEffects.lastErrorAt, /^\d{4}-/);
  // The failed attempt stays readable on the card through the API.
  const read = await call('GET', `/api/decisions/${card.id}`);
  assert.equal(read.body.decision.postEffects.status, 'done');
  assert.deepEqual(read.body.decision.postEffects.done, ['continuation', 'sync']);
});

test('the resolution survives a restart between the response and its continuation', async () => {
  const cwd = makeTempDir('cretli-decisions-restart-');
  const todo = (await addTodo(dataDir, cwd, { title: 'parked', status: 'ready' })).item;
  const card = (await createWatcherHumanDecision(dataDir, cwd, {
    chatId: 'restart-chat', cycleId: 'restart-cycle', reportId: 'restart-report', todoIds: [todo.id], message: 'blocked',
    options: [{ id: 'go', label: 'Go on', effect: 'Resume', continuation: 'resume' }, { id: 'stop', label: 'Stop', effect: 'Nothing', continuation: 'none' }],
    recommended: 'go', why: 'because', blockerKey: 'restart-flow', question: 'Continue?',
  })).decision;
  // Process A: the continuation effect never gets to run before the process "dies".
  const gate = deferred();
  const dying = createDecisionEffectsRunner({
    dataDir, retryDelaysMs: [60_000],
    handlers: { continuation: () => gate.promise, sync: async () => {} },
  });
  const callA = await startServer(cwd, { decisionEffects: dying, inlineEffectBudgetMs: 20 });
  const res = await callA('POST', `/api/decisions/${card.id}`, { optionId: 'go', expectedRevision: card.revision, detailsOpened: true });
  assert.equal(res.status, 200);
  assert.equal(res.body.decision.status, 'decided');
  assert.equal(res.body.decision.continuationState.status, 'saved');
  const afterResponse = await getDecision(dataDir, card.id);
  assert.equal(afterResponse.status, 'decided');
  assert.equal(afterResponse.continuation.status, 'saved');
  assert.equal(afterResponse.postEffects.status, 'pending');
  dying.stop(); // process A is gone; its pending handler must not write anything any more
  // Process B starts and replays the unsettled marker on its own.
  await startServer(cwd, { effectsReplayDelayMs: 0 });
  const settled = await waitFor(async () => { const c = await getDecision(dataDir, card.id); return c.postEffects?.status === 'done' && c; }, 'replay');
  assert.equal(settled.continuation.status, 'waiting');
  assert.equal(settled.optionId, 'go');
  // The dead process's late handler result changes nothing.
  gate.resolve(null);
  await dying.idle();
  const final = await getDecision(dataDir, card.id);
  assert.equal(final.postEffects.status, 'done');
  assert.equal(final.continuation.status, 'waiting');
});

// Post-response effects limits (lib/decisions/decision-effects.js): a retry cap with a terminal `failed` marker
// and manual retry, a paged restart replay, a `running` (not retryable) answer for a slow continuation, and
// coalesced card syncs (lib/decisions/keyed-coalescer.js).
import './helpers/isolated-data-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { ISOLATED_DATA_DIR as dataDir } from './helpers/isolated-data-dir.js';
import { makeTempDir } from './helpers/temp-dir.js';
import { setPassword, createSession, getCsrfTokenForSessionToken, AUTH_CSRF_HEADER, requireAuth } from '../lib/auth.js';
import { addTodo, updateTodo } from '../lib/persist/todos-store.js';
import {
  closeDecisionStores, getDecision, listDecisionEvents, listDecisionsWithPendingEffects, listDecisionsWithStatus,
} from '../lib/decisions/decision-store.js';
import { createWatcherHumanDecision } from '../lib/decisions/decision-request.js';
import { syncDecisionCards } from '../lib/decisions/decision-adapters.js';
import { createDecisionEffectsRunner, defaultPostEffectHandlers, DEFAULT_MAX_EFFECT_ATTEMPTS } from '../lib/decisions/decision-effects.js';
import { createKeyedCoalescer } from '../lib/decisions/keyed-coalescer.js';
import { registerDecisionsRoutes } from '../lib/routes/decisions-routes.js';

setPassword('decision-effects-limits-password');
const session = createSession();
const headers = { cookie: `cr_session=${encodeURIComponent(session)}`, [AUTH_CSRF_HEADER]: getCsrfTokenForSessionToken(session) };
const servers = [];
const runners = [];
after(async () => {
  for (const runner of runners) runner.stop();
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  await closeDecisionStores();
});

async function startServer(cwd, extra = {}) {
  const app = express();
  app.use(express.json());
  app.use(requireAuth);
  registerDecisionsRoutes(app, { dataDir, getCurrentCwd: () => cwd, effectsReplayDelayMs: 60_000, ...extra });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  return async (method, url, body, headerOverride) => {
    const response = await fetch(base + url, {
      method, headers: { ...(headerOverride || headers), ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json() };
  };
}
const runner = (options) => { const r = createDecisionEffectsRunner({ dataDir, log: () => {}, ...options }); runners.push(r); return r; };
const waitFor = async (check, label, timeoutMs = 10_000) => {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > until) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
async function draftTodo(cwd, title) {
  const { item } = await addTodo(dataDir, cwd, { title, status: 'idea' });
  await updateTodo(dataDir, cwd, item.id, { plan: { markdown: `Plan: ${title}`, updatedAt: new Date().toISOString() } });
}
/** Resolve every pending plan card of `cwd` (reject keeps the todo untouched). */
async function resolveAll(call, cwd) {
  await syncDecisionCards(dataDir, cwd);
  const cards = await listDecisionsWithStatus(dataDir, cwd, 'pending');
  for (const card of cards) {
    const res = await call('POST', `/api/decisions/${card.id}`, { optionId: 'reject', expectedRevision: card.revision, detailsOpened: true });
    assert.equal(res.status, 200);
  }
  return cards;
}

test('a permanently failing effect stops after the attempt limit and only a manual retry re-arms it', async () => {
  assert.equal(DEFAULT_MAX_EFFECT_ATTEMPTS, 5);
  const cwd = makeTempDir('cretli-effects-limit-');
  let failing = true;
  let syncCalls = 0;
  const effects = runner({
    retryDelaysMs: [15], maxAttempts: 3,
    // The first request of a server replays every pending marker of the shared data dir: count only this test's card.
    handlers: { ...defaultPostEffectHandlers(dataDir, syncDecisionCards), sync: async (c) => { if (c.workspaceFolder !== cwd) return; syncCalls += 1; if (failing) throw new Error('workspace removed'); } },
  });
  const call = await startServer(cwd, { decisionEffects: effects });
  await draftTodo(cwd, 'limit me');
  const [card] = await resolveAll(call, cwd);
  const terminal = await waitFor(async () => { const c = await getDecision(dataDir, card.id); return c.postEffects?.terminal === true && c; }, 'terminal marker');
  await effects.idle();
  assert.equal(terminal.postEffects.status, 'failed');
  assert.equal(terminal.postEffects.attempts, 3);
  assert.equal(syncCalls, 3);
  assert.deepEqual(effects.pendingRetries(), []);
  // No timer, no further attempts, no further revision bumps.
  const revision = (await getDecision(dataDir, card.id)).events.length;
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(syncCalls, 3);
  assert.equal((await getDecision(dataDir, card.id)).events.length, revision);
  // The restart replay skips the terminal marker, and a stray run does not execute it.
  assert.ok(!(await listDecisionsWithPendingEffects(dataDir)).some((item) => item.id === card.id));
  await effects.run(card.id).done;
  assert.equal(syncCalls, 3);
  const failures = (await listDecisionEvents(dataDir, card.id)).items.filter((e) => e.type === 'post_effect_failed');
  assert.equal(failures.length, 3);
  assert.equal(failures.at(-1).snapshot.terminal, true);
  // Manual retry (human route) resets the counter and runs the effects again.
  failing = false;
  const res = await call('POST', `/api/decisions/${card.id}/effects/retry`);
  assert.equal(res.status, 200);
  const settled = await waitFor(async () => { const c = await getDecision(dataDir, card.id); return c.postEffects?.status === 'done' && c; }, 'manual retry');
  assert.equal(settled.postEffects.attempts, 0);
  assert.equal(settled.postEffects.terminal, false);
  assert.equal(syncCalls, 4);
  assert.ok((await listDecisionEvents(dataDir, card.id)).items.some((e) => e.type === 'post_effect_retry'));
  // A settled card has nothing to retry.
  assert.equal((await call('POST', `/api/decisions/${card.id}/effects/retry`)).status, 409);
});

test('the restart replay pages through the whole backlog instead of stopping at one page', async () => {
  const cwd = makeTempDir('cretli-effects-replay-');
  // Process A: every effect fails once and its retry timer is far away, so the markers stay unsettled.
  const dying = runner({ retryDelaysMs: [60_000], maxAttempts: 100, handlers: { continuation: async () => { throw new Error('down'); }, sync: async () => {} } });
  const call = await startServer(cwd, { decisionEffects: dying, inlineEffectBudgetMs: 0 });
  for (let i = 0; i < 7; i += 1) await draftTodo(cwd, `replay ${i}`);
  const cards = await resolveAll(call, cwd);
  assert.equal(cards.length, 7);
  await waitFor(async () => (await Promise.all(cards.map((c) => getDecision(dataDir, c.id)))).every((c) => c.postEffects?.status === 'failed'), 'failed markers');
  dying.stop();
  await dying.idle();
  // Process B with a page of 2: one replay call settles all 7 (4 pages).
  const seen = [];
  const fresh = runner({ replayPageSize: 2, handlers: { continuation: async (card) => { seen.push(card.id); return card; }, sync: async () => {} } });
  const total = await fresh.replayPending();
  assert.ok(total >= 7, `replayed ${total}`);
  await fresh.idle();
  for (const card of cards) {
    assert.ok(seen.includes(card.id), `card ${card.id} replayed`);
    assert.equal((await getDecision(dataDir, card.id)).postEffects.status, 'done');
  }
  assert.deepEqual((await listDecisionsWithPendingEffects(dataDir)).filter((item) => cards.some((c) => c.id === item.id)), []);
});

test('a slow continuation answers `running` (not retryable) while the runner applies it', async () => {
  const cwd = makeTempDir('cretli-effects-running-');
  const todo = (await addTodo(dataDir, cwd, { title: 'parked', status: 'ready' })).item;
  const card = (await createWatcherHumanDecision(dataDir, cwd, {
    chatId: 'running-chat', cycleId: 'running-cycle', reportId: 'running-report', todoIds: [todo.id], message: 'blocked',
    options: [{ id: 'go', label: 'Go on', effect: 'Resume', continuation: 'resume' }, { id: 'stop', label: 'Stop', effect: 'Nothing', continuation: 'none' }],
    recommended: 'go', why: 'because', blockerKey: 'running-flow', question: 'Continue?',
  })).decision;
  const gate = deferred();
  const real = defaultPostEffectHandlers(dataDir, async () => {});
  const effects = runner({ handlers: { ...real, continuation: async (c) => { await gate.promise; return real.continuation(c); } } });
  const call = await startServer(cwd, { decisionEffects: effects, inlineEffectBudgetMs: 20 });
  const res = await call('POST', `/api/decisions/${card.id}`, { optionId: 'go', expectedRevision: card.revision, detailsOpened: true });
  assert.equal(res.status, 200);
  assert.equal(res.body.decision.continuationState.status, 'saved');
  assert.equal(res.body.decision.continuationState.running, true);
  assert.equal(res.body.decision.continuationState.retryable, false);
  // A read while the runner still works shows the same.
  const read = await call('GET', `/api/decisions/${card.id}`);
  assert.equal(read.body.decision.continuationState.running, true);
  assert.equal(read.body.decision.continuationState.retryable, false);
  gate.resolve();
  await effects.idle();
  const settled = await call('GET', `/api/decisions/${card.id}`);
  assert.equal(settled.body.decision.continuationState.status, 'waiting');
  assert.equal(settled.body.decision.continuationState.running, undefined);
});

test('a storm of sync triggers runs at most one sync in flight plus one trailing run per key', async () => {
  const gates = [];
  const calls = [];
  const coalescer = createKeyedCoalescer((key) => { calls.push(key); const n = calls.length; const g = deferred(); gates.push(g); return g.promise.then(() => `${key}:${n}`); });
  const first = coalescer.run('a');
  const storm = Array.from({ length: 20 }, () => coalescer.run('a'));
  const other = coalescer.run('b');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['a', 'b']);
  // Every storm caller shares the single queued follow-up.
  assert.ok(storm.every((p) => p === storm[0]));
  gates[0].resolve();
  assert.equal(await first, 'a:1');
  await waitFor(() => calls.length === 3, 'trailing run');
  assert.deepEqual(calls, ['a', 'b', 'a']);
  gates[1].resolve();
  gates[2].resolve();
  const results = await Promise.all([...storm, other]);
  assert.ok(results.slice(0, 20).every((r) => r === 'a:3'));
  assert.equal(results[20], 'b:2');
  assert.equal(calls.length, 3);
  await waitFor(() => coalescer.active() === 0, 'entries cleared');
  // A failing run does not poison the key.
  const failing = createKeyedCoalescer(async () => { throw new Error('boom'); });
  await assert.rejects(failing.run('x'), /boom/);
  await assert.rejects(failing.run('x'), /boom/);
});

test('todo change storms reach the workspace sync through the coalescer', async () => {
  const cwd = makeTempDir('cretli-effects-todo-storm-');
  const gates = [];
  const syncs = [];
  // Gated sync seam: every call for this workspace is counted and held until the test releases it.
  const syncDecisionCardsSeam = (_dataDir, folder) => {
    if (folder !== cwd) return Promise.resolve(null);
    syncs.push(folder);
    const gate = deferred();
    gates.push(gate);
    return gate.promise;
  };
  await startServer(cwd, { syncDecisionCards: syncDecisionCardsSeam, decisionEffects: runner({ handlers: { continuation: async (c) => c, sync: async () => {} } }) });
  const { item } = await addTodo(dataDir, cwd, { title: 'storm', status: 'idea' });
  await waitFor(() => syncs.length === 1, 'first sync');
  // A storm of todo writes while that sync is held: none of them starts another sync.
  for (let i = 0; i < 8; i += 1) await updateTodo(dataDir, cwd, item.id, { body: `storm ${i}` });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(syncs.length, 1);
  // Releasing it runs exactly one trailing sync that covers every write of the storm.
  gates[0].resolve();
  await waitFor(() => syncs.length === 2, 'trailing sync');
  gates[1].resolve();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(syncs.length, 2);
  // A later write after the storm settled triggers a fresh sync again.
  await updateTodo(dataDir, cwd, item.id, { body: 'after storm' });
  await waitFor(() => syncs.length === 3, 'sync after storm');
  gates[2].resolve();
});

test('the card list answers while the background integration check still runs', async () => {
  const cwd = makeTempDir('cretli-list-background-');
  const gate = deferred();
  let listSyncs = 0;
  let fullSyncs = 0;
  const seam = async (dir, folder, timing, options) => {
    if (folder !== cwd) return syncDecisionCards(dir, folder, timing, options);
    if (options?.deferGit) {
      listSyncs += 1;
      const result = await syncDecisionCards(dir, folder, timing, options);
      timing.deferredIntegration = 1;
      return result;
    }
    fullSyncs += 1;
    await gate.promise;
    return syncDecisionCards(dir, folder);
  };
  const call = await startServer(cwd, { syncDecisionCards: seam, decisionEffects: runner({ handlers: { continuation: async (c) => c, sync: async () => {} } }) });
  const path = `/api/decisions?workspaceFolder=${encodeURIComponent(cwd)}`;
  for (let i = 0; i < 3; i += 1) assert.equal((await call('GET', path)).status, 200);
  assert.equal(listSyncs, 3);
  assert.equal(fullSyncs, 1, 'repeated lists share one background check');
  gate.resolve();
});

test('effects retry is a human-only action', async () => {
  const cwd = makeTempDir('cretli-effects-retry-human-');
  let syncCalls = 0;
  // Count only this test's card (a server's first request replays the shared backlog).
  const effects = runner({ retryDelaysMs: [60_000], maxAttempts: 1, handlers: { continuation: async (c) => c, sync: async (c) => { if (c.workspaceFolder !== cwd) return; syncCalls += 1; throw new Error('down'); } } });
  const call = await startServer(cwd, { decisionEffects: effects });
  await draftTodo(cwd, 'human retry');
  const [card] = await resolveAll(call, cwd);
  await waitFor(async () => (await getDecision(dataDir, card.id)).postEffects?.terminal === true, 'terminal marker');
  await effects.idle();
  const calls = syncCalls;
  const url = `/api/decisions/${card.id}/effects/retry`;
  const agentSession = createSession({ agentSession: true });
  const attempts = [
    { cookie: `cr_session=${encodeURIComponent(session)}` }, // no CSRF token
    { cookie: `cr_session=${encodeURIComponent(session)}`, [AUTH_CSRF_HEADER]: 'wrong' },
    { cookie: `cr_session=${encodeURIComponent(agentSession)}`, [AUTH_CSRF_HEADER]: getCsrfTokenForSessionToken(agentSession) },
  ];
  for (const extra of attempts) {
    assert.equal((await call('POST', url, undefined, extra)).status, 403);
  }
  // Nothing was re-armed or re-run.
  const after403 = await getDecision(dataDir, card.id);
  assert.equal(after403.postEffects.terminal, true);
  assert.equal(syncCalls, calls);
  assert.ok(!(await listDecisionEvents(dataDir, card.id)).items.some((e) => e.type === 'post_effect_retry'));
});

test('a manual retry during an in-flight failing run keeps the reset and re-runs the effects', async () => {
  const cwd = makeTempDir('cretli-effects-retry-race-');
  const gate = deferred();
  const entered = deferred();
  let syncCalls = 0;
  const effects = runner({
    retryDelaysMs: [60_000], maxAttempts: 3,
    handlers: {
      continuation: async (c) => c,
      // Count only this test's card (a server's first request replays the shared backlog).
      sync: async (c) => {
        if (c.workspaceFolder !== cwd) return;
        syncCalls += 1;
        // Attempt 2 is the slow in-flight one that the retry races; every attempt fails.
        if (syncCalls === 2) { entered.resolve(); await gate.promise; }
        throw new Error('down');
      },
    },
  });
  const call = await startServer(cwd, { decisionEffects: effects });
  await draftTodo(cwd, 'retry race');
  const [card] = await resolveAll(call, cwd);
  await waitFor(async () => (await getDecision(dataDir, card.id)).postEffects?.attempts === 1, 'first failure');
  await effects.idle();
  // A stray run (timer/replay) starts the slow attempt with marker.attempts === 1 in its closure.
  const stale = effects.run(card.id);
  await entered.promise;
  const job = await effects.retry(card.id);
  assert.ok(job, 'retry returns a job');
  assert.notEqual(job, stale, 'retry does not join the stale run');
  const reset = await getDecision(dataDir, card.id);
  assert.equal(reset.postEffects.status, 'pending');
  assert.equal(reset.postEffects.attempts, 0);
  gate.resolve();
  await stale.done;
  // The stale failure did not overwrite the reset (it would have written attempts 2).
  const afterStale = await getDecision(dataDir, card.id);
  assert.equal(afterStale.postEffects.attempts, 0);
  assert.equal(afterStale.postEffects.status, 'pending');
  // The chained run executes the effects again and counts from the reset.
  await job.done;
  await effects.idle();
  assert.equal(syncCalls, 3);
  const final = await getDecision(dataDir, card.id);
  assert.equal(final.postEffects.status, 'failed');
  assert.equal(final.postEffects.attempts, 1);
  assert.equal(final.postEffects.terminal, false);
  assert.deepEqual(effects.pendingRetries(), [card.id], 'the re-armed effect is scheduled again');
  const failures = (await listDecisionEvents(dataDir, card.id)).items.filter((e) => e.type === 'post_effect_failed');
  assert.deepEqual(failures.map((e) => e.snapshot.attempts), [1, 1]);
});

test('a crash of the run chained by a manual retry is not an unhandled rejection', async () => {
  const cwd = makeTempDir('cretli-effects-retry-crash-');
  const gate = deferred();
  const entered = deferred();
  let syncCalls = 0;
  const logged = [];
  const unhandled = [];
  const onUnhandled = (reason) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    const effects = runner({
      retryDelaysMs: [60_000], maxAttempts: 3,
      // Logging the third attempt's failure throws, so that `execute` itself rejects (a crash, not a recorded failure).
      log: (...args) => { logged.push(args.join(' ')); if (syncCalls === 3 && String(args[0]).includes('effect sync failed')) throw new Error('log crashed'); },
      handlers: {
        continuation: async (c) => c,
        // Count only this test's card (a server's first request replays the shared backlog).
        sync: async (c) => {
          if (c.workspaceFolder !== cwd) return;
          syncCalls += 1;
          if (syncCalls === 2) { entered.resolve(); await gate.promise; }
          throw new Error('down');
        },
      },
    });
    const call = await startServer(cwd, { decisionEffects: effects });
    await draftTodo(cwd, 'retry crash');
    const [card] = await resolveAll(call, cwd);
    await waitFor(async () => (await getDecision(dataDir, card.id)).postEffects?.attempts === 1, 'first failure');
    await effects.idle();
    void effects.run(card.id);
    await entered.promise;
    // The returned job is ignored on purpose, like `/continuation/retry` does: its `done` is never awaited here.
    const job = await effects.retry(card.id);
    assert.ok(job);
    gate.resolve();
    await waitFor(() => logged.some((line) => line.includes('post-response effects crashed')), 'chained run crash');
    await effects.idle();
    // Unhandled rejections are reported after the microtask queue drains; give them a few macrotask turns.
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(syncCalls, 3);
    assert.deepEqual(unhandled, []);
    assert.ok(logged.some((line) => line.includes('post-response effects crashed')), 'run() logs the crash');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

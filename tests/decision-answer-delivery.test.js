/** Background delivery of decision answers: durable, at most once, and honest about refusals. */
import './helpers/isolated-data-dir.js';
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const values = new Map();
globalThis.localStorage = /** @type {any} */ ({
  getItem: (key) => values.get(key) ?? null,
  setItem: (key, value) => { values.set(key, String(value)); },
  removeItem: (key) => { values.delete(key); },
});

const { ANSWER_MAX_AGE_MS, ANSWER_REQUEST_TIMEOUT_MS, deliverDecisionAnswer, deliveringDecisionIds, isDecisionAnswerDeferred, resumeStoredDecisionAnswers } = await import('../app_front/features/decisions/decisionAnswerDelivery.js');
const { DECISION_ANSWERS_KEY, clearStoredDecisionAnswers } = await import('../app_front/features/decisions/decisionAnswerStore.js');

const card = { id: 'd1', revision: 3, workspaceFolder: '/w', title: 'Secret title' };
const stored = () => JSON.parse(values.get(DECISION_ANSWERS_KEY) || '{}');
const flush = async () => { for (let i = 0; i < 40; i += 1) await Promise.resolve(); };

beforeEach(() => values.clear());

/** Scripted server; a step is an Error (network), `[status, body]` or a function. */
function server(t, steps) {
  const calls = [];
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ method: init?.method || 'GET', url: String(url), body: init?.body ? JSON.parse(init.body) : null });
    let step = steps.shift();
    if (!step) throw new Error('unexpected request');
    if (typeof step === 'function') step = await step(init);
    if (step instanceof Error) throw step;
    return new Response(JSON.stringify(step[1]), { status: step[0], headers: { 'content-type': 'application/json' } });
  });
  return calls;
}
const tick = async (t, ms = 30_000) => { await flush(); t.mock.timers.tick(ms); await flush(); };

test('an accepted answer is stored before the request and removed after it', async (t) => {
  let during;
  const calls = server(t, [() => { during = stored(); return [200, { decision: { status: 'decided', optionId: 'yes' } }]; }]);
  const reply = await deliverDecisionAnswer({ card, optionId: 'yes', reason: '', timer: 1 });
  assert.equal(reply.ok, true);
  assert.deepEqual(during.d1.card, { id: 'd1', revision: 3, workspaceFolder: '/w' });
  assert.doesNotMatch(JSON.stringify(during), /Secret title/);
  assert.deepEqual(stored(), {});
  assert.equal(calls.length, 1);
});

test('a lost connection is retried with the same revision', async (t) => {
  const calls = server(t, [new Error('offline'), [503, {}], [200, { decision: { status: 'decided' } }]]);
  let deferred = 0;
  const sent = deliverDecisionAnswer({ card, optionId: 'yes' }, false, () => { deferred += 1; });
  await flush();
  assert.equal(isDecisionAnswerDeferred('d1'), true);
  assert.equal(stored().d1.optionId, 'yes');
  await tick(t); await tick(t);
  assert.equal((await sent).ok, true);
  assert.equal(deferred, 1);
  assert.deepEqual(calls.map((call) => call.body.expectedRevision), [3, 3, 3]);
  assert.deepEqual(deliveringDecisionIds(), []);
});

test('a lost reply of an applied answer counts as sent', async (t) => {
  const decision = { id: 'd1', status: 'decided', optionId: 'yes', revision: 5 };
  const calls = server(t, [new Error('reset'), [409, { code: 'CONFLICT' }], [200, { decision }]]);
  const sent = deliverDecisionAnswer({ card, optionId: 'yes' });
  await tick(t);
  assert.deepEqual(await sent, { status: 200, ok: true, body: { ok: true, decision } });
  assert.equal(calls[2].method, 'GET');
});

test('a stalled request is aborted, then a claimed card is waited for', async (t) => {
  const hang = (init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
  server(t, [hang, [409, {}], [200, { decision: { status: 'deciding', revision: 4 } }], [409, {}], [200, { decision: { status: 'decided', optionId: 'yes' } }]]);
  const sent = deliverDecisionAnswer({ card, optionId: 'yes' });
  await tick(t, ANSWER_REQUEST_TIMEOUT_MS); await tick(t); await tick(t);
  assert.equal((await sent).ok, true);
});

test('another answer or a reopened card is reported as not recorded', async (t) => {
  server(t, [
    new Error('reset'), [409, {}], [200, { decision: { status: 'decided', optionId: 'no' } }],
    new Error('reset'), [409, {}], [200, { decision: { status: 'pending', revision: 5 } }],
  ]);
  const other = deliverDecisionAnswer({ card, optionId: 'yes' });
  await tick(t);
  assert.deepEqual((await other).body, { code: 'CONFLICT' });
  const reopened = deliverDecisionAnswer({ card, optionId: 'yes' });
  await tick(t);
  assert.deepEqual((await reopened).body, { code: 'ANSWER_NOT_RECORDED' });
});

test('a definite refusal is not retried', async (t) => {
  for (const [status, code] of [[409, 'CONFLICT'], [400, 'DETAILS_REQUIRED'], [500, 'X'], [401, 'AUTH']]) {
    await t.test(String(status), async (sub) => {
      const calls = server(sub, [[status, { code }]]);
      assert.equal((await deliverDecisionAnswer({ card, optionId: 'yes' })).status, status);
      assert.equal(calls.length, 1);
      assert.deepEqual(stored(), {});
    });
  }
});

test('an answer left by an earlier page is delivered', async (t) => {
  const calls = server(t, [[200, { decision: { status: 'decided' } }]]);
  values.set(DECISION_ANSWERS_KEY, JSON.stringify({ d1: { card, optionId: '__other__', reason: 'text', savedAt: Date.now() - 1000 }, broken: { optionId: 'x' } }));
  const settled = [];
  assert.deepEqual(resumeStoredDecisionAnswers((id, reply) => settled.push([id, reply.ok])), ['d1']);
  await flush();
  assert.deepEqual(settled, [['d1', true]]);
  assert.equal(calls[0].body.reason, 'text');
  assert.deepEqual(stored(), {});
});

test('an old answer is never sent, only checked', async (t) => {
  const calls = server(t, [[200, { decision: { status: 'pending', revision: 3 } }]]);
  values.set(DECISION_ANSWERS_KEY, JSON.stringify({ d1: { card, optionId: 'yes', savedAt: Date.now() - ANSWER_MAX_AGE_MS - 1 } }));
  const settled = [];
  resumeStoredDecisionAnswers((_id, reply) => settled.push(reply.body.code));
  await flush();
  assert.deepEqual(settled, ['ANSWER_EXPIRED']);
  assert.deepEqual(calls.map((call) => call.method), ['GET']);
});

test('nothing is sent after the session ended', async (t) => {
  const calls = server(t, [new Error('offline'), [401, {}]]);
  const sent = deliverDecisionAnswer({ card, optionId: 'yes' });
  await flush();
  clearStoredDecisionAnswers(/** @type {any} */ (localStorage));
  await tick(t);
  assert.equal((await sent).status, 401);
  assert.deepEqual(calls.map((call) => call.method), ['POST', 'GET']);
});

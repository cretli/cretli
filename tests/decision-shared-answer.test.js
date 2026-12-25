/** One card shown in two views (inline and dialog): both follow the same answer from pick to result. */
import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';

const target = () => Object.assign(new EventTarget(), { visibilityState: 'visible' });
const { DecisionCardHostMixin } = await import('../app_front/features/decisions/decisionCardHost.js');
// Set after the import: lit picks its DOM implementation when it loads.
globalThis.window = /** @type {any} */ (target());
globalThis.document = /** @type {any} */ (target());

class Base extends EventTarget {
  isConnected = true;
  requestUpdate() {}
  connectedCallback() {}
  disconnectedCallback() { this.isConnected = false; }
}
class Host extends DecisionCardHostMixin(/** @type {any} */ (Base)) {
  settled = [];
  onAnswerSettled(id, decision) { this.settled.push([id, decision?.optionId]); }
}

const flush = async () => { for (let i = 0; i < 60; i += 1) await Promise.resolve(); };

/** Two connected views and a server whose reply is released by the test. */
function setup(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  /** @type {any[]} */
  const requests = [];
  t.mock.method(globalThis, 'fetch', (url) => new Promise((resolve) => {
    requests.push({ url: String(url), reply: (status, body) => resolve(new Response(JSON.stringify(body), { status })) });
  }));
  const views = [new Host(), new Host()].map((view) => /** @type {any} */ (view));
  for (const view of views) view.connectedCallback();
  t.after(() => { for (const view of views) view.disconnectedCallback(); });
  return { dialog: views[0], inline: views[1], requests };
}
const card = (id) => ({ id, revision: 1, status: 'pending', options: [{ id: 'yes', label: 'Yes' }] });

test('an answer picked in one view shows at once in the other, through sending to the result', async (t) => {
  const { dialog, inline, requests } = setup(t);
  dialog.select(card('d1'), 'yes');
  assert.equal(inline.pending.get('d1').optionId, 'yes');
  inline.select(card('d1'), 'yes');
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(requests.length, 1, 'the second view cannot answer the same card again');
  assert.equal(inline.pending.has('d1'), false);
  assert.equal(inline.sending.has('d1'), true);
  requests[0].reply(200, { decision: { id: 'd1', status: 'decided', optionId: 'yes' } });
  await flush();
  assert.deepEqual(inline.settled, [['d1', 'yes']]);
  assert.equal(inline.isAnswerInProgress('d1'), false);
});

test('the other view can undo the answer or send it now', async (t) => {
  const { dialog, inline, requests } = setup(t);
  dialog.select(card('d2'), 'yes');
  assert.equal(inline.undo('d2'), true);
  assert.equal(dialog.pending.size, 0);
  assert.equal(dialog.undo('d2'), false);
  t.mock.timers.tick(6000);
  await flush();
  assert.equal(requests.length, 0);

  dialog.select(card('d2'), 'yes');
  inline.sendNow('d2');
  await flush();
  assert.equal(requests.length, 1);
  requests[0].reply(200, { decision: { id: 'd2', status: 'decided', optionId: 'yes' } });
  await flush();
});

test('a refused answer reopens the card in both views', async (t) => {
  const { dialog, inline, requests } = setup(t);
  dialog.select(card('d3'), 'yes');
  dialog.sendNow('d3');
  await flush();
  requests[0].reply(409, { code: 'CONFLICT' });
  await flush();
  assert.deepEqual(inline.settled, [['d3', undefined]]);
  assert.equal(inline.isAnswerInProgress('d3'), false);
});

test('a view opened during the undo window shows the countdown', (t) => {
  const { dialog } = setup(t);
  dialog.select(card('d4'), 'yes');
  const late = /** @type {any} */ (new Host());
  late.connectedCallback();
  assert.equal(late.pending.has('d4'), true);
  late.undo('d4');
  late.disconnectedCallback();
});

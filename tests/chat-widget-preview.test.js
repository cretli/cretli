import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { previewTitle, parsePreview } from '../app_front/features/chat/widgets/widgetPreview.js';
import { warmReplayBatch, warmWidget } from '../app_front/features/chat/widgets/widgetRead.js';
import { registerChatWidgetRoutes } from '../lib/chat-widgets/routes.js';

test('only same-project titles survive, never actions, notes or cross-project reveals', () => {
  const local = { ok: true, primaryWorkspace: { source: 'chat' }, state: 'found', workspaceFolder: '/w', crossWorkspace: false };
  const decision = { title: 'Review', question: 'Private', options: [{}] };
  assert.equal(previewTitle({ ...local, decision }, '/w'), 'Review');
  assert.equal(previewTitle({ ...local, decision }, '/other'), '');
  assert.equal(previewTitle({ ...local, decision, crossWorkspace: true }, '/w'), '');
  assert.equal(previewTitle({ ...local, decision, primaryWorkspace: { source: 'client' } }, '/w'), '');
  assert.equal(previewTitle({ ...local, entries: [{ ...local, id: 'a', items: [{ id: 'a', title: 'Task' }] }] }, '/w'), 'Task');
  const raw = JSON.stringify({ key: 'a', title: 'Review', at: 1 });
  assert.equal(parsePreview(raw, 'a', 2), 'Review');
  assert.equal(parsePreview(raw, 'b', 2), '');
  assert.equal(parsePreview(raw, 'a', 900001), '');
  assert.equal(parsePreview('{', 'a', 2), '');
});

test('batch requires human scope and skips foreign or privileged cards', async () => {
  const routes = new Map();
  registerChatWidgetRoutes({ get: (path, handler) => routes.set(path, handler) }, {
    getSessionId: (req) => req.session,
    store: { get: (id) => ({ id, chatId: id === 'other' ? 'b' : 'a', type: id === 'secret' ? 'secret_request' : 'decision', props: { decision_id: id } }) },
    resolveDecisionRef: async ({ decisionId }) => ({ ok: true, decision: { id: decisionId } }),
  });
  const call = (ids, extra = {}) => routes.get('/api/chat-widgets/batch/read')(
    { query: { chatId: 'a', ids }, session: 's', ...extra },
    { status(code) { this.code = code; return this; }, json(body) { return this.code || body; } });
  assert.equal(await call('one', { session: null }), 401);
  assert.equal(await call('one', { widgetAccess: true }), 403);
  assert.equal(await call('one', { mcpIntegration: {} }), 403);
  assert.equal(await call('one,two,three'), 400);
  assert.deepEqual((await call('secret,other')).cards, []);
  assert.deepEqual((await call('one,two')).cards.map((c) => c.resolved.decision.id), ['one', 'two']);
});

test('two cold hosts and a concurrent mount share a batch, with single-read fallback', async (t) => {
  const item = (id) => ({ item: { id, chatId: 'paired', type: 'todo' } });
  const fetch = t.mock.method(globalThis, 'fetch', async (url) => {
    if (String(url).includes('/batch/read')) return Response.json({ cards: [item('first')] });
    assert.match(String(url), /widgets\/second\?/);
    return Response.json(item('second'));
  });
  const [results, joined] = await Promise.all([warmReplayBatch('paired', ['first', 'second']), warmWidget('paired', 'first')]);
  assert.equal(joined.id, 'first');
  assert.deepEqual(results.map((row) => row.id), ['first', 'second']);
  assert.equal(fetch.mock.callCount(), 2);
});

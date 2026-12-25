import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { recentWidgetIds } from '../app_front/features/chat/widgets/widgetReplay.js';
import { decisionResolverUrl, readDecision, warmDecision, warmWidget, widgetScope } from '../app_front/features/chat/widgets/widgetRead.js';
import { affectsWidgetData, widgetDataCache } from '../app_front/features/chat/widgets/widgetDataCache.js';

test('only two distinct recent cards are warmed, newest first', () => {
  const assistant = (text) => ({ kind: 'sdk', event: { type: 'assistant', message: { content: [{ type: 'text', text }] } } });
  const marker = assistant('Answer\ncretli-widget id=inline');
  const meta = { kind: 'meta', variant: 'chatWidget', payload: '{"widgetId":"meta"}' };
  assert.deepEqual(recentWidgetIds([assistant('cretli-widget id=older'), meta, marker, marker,
    assistant('~~~\ncretli-widget id=code\n~~~'), { ...meta, payload: '{' },
    { kind: 'localUser', text: 'cretli-widget id=prompt' }]), ['inline', 'meta']);
  assert.deepEqual(recentWidgetIds([marker, ...Array(24).fill({})]), []);
});

test('pinned banner, dialog and inline card share one scoped decision read', async (t) => {
  const prior = globalThis.window;
  globalThis.window = Object.assign(new EventTarget(), { location: { href: 'http://localhost/', origin: 'http://localhost' } });
  t.after(() => { globalThis.window = prior; });
  let calls = 0;
  const decision = { id: 'warm-card', status: 'pending' };
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return Response.json({ state: 'found', decision });
  });
  const url = decisionResolverUrl(widgetScope('chat'), decision.id);
  await Promise.all([warmDecision('chat', decision.id), readDecision(url), readDecision(url)]);
  assert.deepEqual((await readDecision(url)).decision, decision);
  assert.equal(calls, 1);
  await warmDecision('other', decision.id);
  widgetDataCache.expireAll();
  await readDecision(url);
  assert.equal(calls, 3);
});

test('replay seeds the scoped resolver before the host connects', async (t) => {
  const decision = { id: 'seeded' };
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({
    item: { id: 'shell', type: 'decision', props: { decision_id: decision.id } },
    resolved: { ok: true, state: 'found', decision },
  }));
  await Promise.all([warmWidget('chat', 'shell'), warmWidget('chat', 'shell')]);
  await warmWidget('chat', 'shell');
  assert.deepEqual((await warmDecision('chat', decision.id)).decision, decision);
  assert.equal(fetch.mock.callCount(), 1);
});

test('polling preserves warm data while mutations still invalidate it', () => {
  for (const path of ['chats/history-batch', 'chats/history-revisions-batch', 'chats/abc/seen', 'client-debug-log', 'client-instances/heartbeat']) {
    assert.equal(affectsWidgetData({ method: 'POST', url: '/api/' + path }), false);
  }
  for (const path of ['chats/abc/history', 'decisions/one', 'todos', 'chat-widgets/todo-action']) {
    assert.equal(affectsWidgetData({ method: 'POST', url: '/api/' + path }), true);
  }
});

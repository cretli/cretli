import './helpers/isolated-data-dir.js';
import { whenWidgetNearViewport } from '../app_front/features/chat/widgets/ensureChatWidget.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { widgetDataCache } from '../app_front/features/chat/widgets/widgetDataCache.js';
import { decisionResolverUrl, readWidgetInstance, widgetScope, todoResolverUrl } from '../app_front/features/chat/widgets/widgetRead.js';
import { CrTodoWidget } from '../app_front/features/chat/widgets/todo/cr-todo-widget.js';

test('combined rows paint on every remount while one detail request is pending', async () => {
  const priorWindow = globalThis.window;
  const priorFetch = globalThis.fetch;
  globalThis.window = /** @type {any} */ (Object.assign(new EventTarget(), {
    location: { href: 'http://localhost/', origin: 'http://localhost' },
  }));
  const id = 'aaaaaaaa-0000-4000-8000-000000000001';
  const chatId = 'paint-test';
  const row = { id, title: 'Preview', status: 'idea' };
  const entry = { ref: id, id, state: 'found', items: [row] };
  const item = { type: 'todo', props: { todo_ids: [id] } };
  const scope = widgetScope(chatId);
  let hosts = 0;
  let details = 0;
  let resolves = 0;
  const gate = Promise.withResolvers();
  globalThis.fetch = async (url) => {
    if (String(url).startsWith('/api/chat-widgets/card?')) {
      hosts++;
      assert.equal(new URL(String(url), 'http://localhost').searchParams.get('includeData'), '1');
      return Response.json({ item, resolved: { ok: true, entries: [entry] } });
    }
    if (String(url).startsWith('/api/chat-widgets/todo-resolve')) {
      resolves++;
      return Response.json({ entries: [entry] });
    }
    if (String(url).startsWith('/api/todos/' + id)) {
      details++;
      await gate.promise;
      return Response.json({ item: { ...row, title: 'Detailed' } });
    }
    return Response.json({ ok: true });
  };
  const makeCard = () => {
    const card = new CrTodoWidget();
    card.todoIds = [id];
    card.chatId = chatId;
    return card;
  };
  try {
    const host = () => readWidgetInstance('host', 'card', chatId);
    await Promise.all([host(), host()]);
    assert.equal(hosts, 1);
    assert.equal(widgetDataCache.peek(todoResolverUrl(scope, [id], new Set([id]))), undefined);
    const first = makeCard();
    const a = first.load();
    await new Promise((resolve) => setImmediate(resolve));
    const second = makeCard();
    const b = second.load();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(first._entries?.[0].items[0].title, 'Preview');
    assert.equal(second._entries?.[0].items[0].title, 'Preview');
    assert.equal(resolves, 0);
    assert.equal(details, 1);
    gate.resolve(undefined);
    await Promise.all([a, b]);
    assert.equal(second._entries?.[0].items[0].title, 'Detailed');
    await second.load({ force: true });
    assert.equal(resolves, 1);
    assert.equal(details, 2);
  } finally {
    gate.resolve(undefined);
    globalThis.fetch = priorFetch;
    globalThis.window = priorWindow;
  }
});

test('decision data stays scoped to the chat, policy and reveal state', async () => {
  const priorFetch = globalThis.fetch;
  const item = { type: 'decision', props: { decision_id: 'dec-a' } };
  const resolved = { ok: true, state: 'found', decision: { id: 'dec-a' }, autonomy: { enabled: true } };
  globalThis.fetch = async () => Response.json({ item, resolved });
  try {
    await readWidgetInstance('decision-host', 'decision-card', 'chat-a');
    const scope = widgetScope('chat-a');
    assert.deepEqual(widgetDataCache.peek(decisionResolverUrl(scope, 'dec-a')), resolved);
    assert.equal(widgetDataCache.peek(decisionResolverUrl(scope, 'dec-a', true)), undefined);
    assert.equal(widgetDataCache.peek(decisionResolverUrl(widgetScope('chat-b'), 'dec-a')), undefined);
    scope.set('crossWorkspace', 'block');
    assert.equal(widgetDataCache.peek(decisionResolverUrl(scope, 'dec-a')), undefined);
  } finally {
    globalThis.fetch = priorFetch;
  }
});

test('cold history starts only nearby cards and ignores callbacks after removal', () => {
  const prior = globalThis.IntersectionObserver;
  const callbacks = [];
  const started = [];
  globalThis.IntersectionObserver = /** @type {any} */ (class {
    constructor(callback) { callbacks.push(callback); }
    observe() {}
    disconnect() {}
  });
  try {
    const cancel = Array.from({ length: 10 }, (_, i) =>
      whenWidgetNearViewport(/** @type {any} */ ({}), () => started.push(i)));
    callbacks.forEach((notify, i) => notify([{ isIntersecting: i === 9 }]));
    assert.deepEqual(started, [9]);
    cancel[0]();
    for (const i of [9, 0, 8]) callbacks[i]([{ isIntersecting: true }]);
    assert.deepEqual(started, [9, 8]);
  } finally {
    globalThis.IntersectionObserver = prior;
  }
});

test('background history POSTs preserve combined widget data while real writes expire it', async () => {
  const { postChatHistoryBatch, postChatHistoryRevisionsBatch } = await import('../app_front/core/api/chats.js');
  const { cretliApiFetch } = await import('../app_front/lib/cretliApiRequest.js');
  const priorFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return Response.json({ ok: true });
  };
  try {
    await widgetDataCache.read('history-host', async (seed) => {
      await postChatHistoryBatch([{ id: 'chat' }]);
      await postChatHistoryRevisionsBatch(['chat']);
      seed('history-rows', ['preview']);
      return { value: 'host' };
    });
    assert.equal(calls.length, 2);
    assert.deepEqual(widgetDataCache.peek('history-rows'), ['preview']);
    assert.equal(widgetDataCache.isFresh('history-rows'), true);
    await cretliApiFetch('/api/todos/example', { method: 'PATCH' });
    assert.equal(widgetDataCache.isFresh('history-rows'), false);
  } finally {
    globalThis.fetch = priorFetch;
  }
});

test('decision changes during a slow read paint once and request a single follow-up', async (t) => {
  const { CrDecisionWidget } = await import('../app_front/features/chat/widgets/decision/cr-decision-widget.js');
  const previous = globalThis.window;
  globalThis.window = Object.assign(new EventTarget(), {
    location: { href: 'http://localhost/', origin: 'http://localhost' },
  });
  t.after(() => { globalThis.window = previous; });
  const card = new CrDecisionWidget();
  card.decisionId = 'slow-decision';
  card.chatId = 'paint-test';
  const gates = [Promise.withResolvers(), Promise.withResolvers()];
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    const index = requests++;
    await gates[index].promise;
    return Response.json({ state: 'found', decision: { id: card.decisionId, status: 'pending', revision: index + 1 } });
  });
  const first = card.load();
  await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 10; i++) {
    widgetDataCache.expireAll();
    card._refreshAfterChange();
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests, 1);
  gates[0].resolve();
  await first;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(card.decision.revision, 1);
  assert.equal(requests, 2);
  gates[1].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(card.decision.revision, 2);
  assert.equal(requests, 2);
});

test('a late pending response cannot overwrite a local answer', async (t) => {
  const { CrDecisionWidget } = await import('../app_front/features/chat/widgets/decision/cr-decision-widget.js');
  const previous = globalThis.window;
  globalThis.window = Object.assign(new EventTarget(), {
    location: { href: 'http://localhost/', origin: 'http://localhost' },
  });
  t.after(() => { globalThis.window = previous; });
  const card = new CrDecisionWidget();
  card.decisionId = 'answered-while-loading';
  const gate = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', async () => {
    await gate.promise;
    return Response.json({ state: 'found', decision: { id: card.decisionId, status: 'pending' } });
  });
  const first = card.load();
  await new Promise((resolve) => setImmediate(resolve));
  widgetDataCache.expireAll();
  card.onDecisionResolved({ id: card.decisionId }, { status: 'decided' });
  gate.resolve();
  await first;
  assert.equal(card.decision.status, 'decided');
});

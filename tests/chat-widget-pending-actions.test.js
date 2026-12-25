import './helpers/isolated-data-dir.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { registerChatWidgetRoutes } from '../lib/chat-widgets/routes.js';
import { ACTION_WIDGET_TYPES } from '../app_front/features/chat/widgets/consent/consentWidgetModel.js';

test('the shortcut syncs only live actions and returns no presentation data', async (t) => {
  const app = express();
  const live = ACTION_WIDGET_TYPES.map((type) => ({ id: type, type, state: 'live' }));
  const items = [...live,
    { id: 'expired', type: 'consent', state: 'live' },
    { id: 'done', type: 'external_action', state: 'done' },
    { id: 'other', type: 'decision', state: 'live' },
    { id: 'task', type: 'todo', state: 'live' },
  ];
  const checked = [];
  registerChatWidgetRoutes(app, {
    store: { list: (id) => id === 'chat' ? items : [] },
    getSessionId: (req) => req.headers['x-test-session'],
    consent: null,
    syncItem: (item) => {
      checked.push(item.id);
      return { ...item, state: item.id === 'expired' ? 'expired' : item.state, secret: {}, props: {} };
    },
  });
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/api/chat-widgets?chatId=chat`;
  const options = { headers: { 'x-test-session': 'test' } };
  assert.equal((await fetch(url + '&view=actions')).status, 401);
  assert.deepEqual(await (await fetch(url + '&view=actions', options)).json(), { items: live });
  assert.deepEqual(checked, [...ACTION_WIDGET_TYPES, 'expired']);
  const full = await (await fetch(url, options)).json();
  assert.equal(full.items.length, items.length);
  assert.deepEqual(full.items[0].props, {});
});

test('history loads skip shortcut refreshes and only live action hosts are observed', async (t) => {
  const { CrPendingActionsBar } = await import('../app_front/features/chat/widgets/consent/cr-pending-actions-bar.js');
  const bar = new CrPendingActionsBar();
  bar.chatId = 'chat';
  bar._enabled = true;
  let refreshes = 0;
  bar._scheduleRefresh = () => { refreshes++; };
  const loaded = (type, chatId = 'chat') => bar._onWidgetEvent({ type: 'cr-chat-widget-loaded', detail: { type, chatId } });
  for (let i = 0; i < 100; i++) loaded(i % 2 ? 'todo' : 'decision');
  loaded('consent', 'other');
  assert.equal(refreshes, 0);
  for (const type of ACTION_WIDGET_TYPES) loaded(type);
  bar._onWidgetEvent({ type: 'cr-chat-widget-changed', detail: { chatId: 'chat' } });
  assert.equal(refreshes, ACTION_WIDGET_TYPES.length + 1);

  const observed = [];
  bar._observer = { disconnect() {}, observe(host) { observed.push(host.id); } };
  const items = [
    { id: 'a', type: 'consent', state: 'live' },
    { id: 'b', type: 'consent', state: 'done' },
    { id: 'c', type: 'todo', state: 'live' },
  ];
  bar._hosts = () => items.map(({ id }) => ({ id, getAttribute: () => id }));
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => Response.json({ items }));
  await bar.refresh();
  assert.equal(fetchMock.mock.calls[0].arguments[0], '/api/chat-widgets?chatId=chat&view=actions');
  assert.deepEqual(observed, ['a']);
});

test('a late list read cannot restore a resolved shortcut or hide the other action', async (t) => {
  const { CrPendingActionsBar } = await import('../app_front/features/chat/widgets/consent/cr-pending-actions-bar.js');
  const bar = new CrPendingActionsBar();
  bar.chatId = 'chat';
  bar._enabled = true;
  bar._scheduleRefresh = () => {};
  const items = ['first', 'second'].map(id => ({ id, type: 'consent', state: 'live' }));
  bar._items = items;
  const response = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', () => response.promise);
  const read = bar.refresh();
  const settle = (widgetId) => bar._onWidgetEvent({ type: 'cr-chat-widget-loaded',
    detail: { widgetId, chatId: 'chat', state: 'done', type: 'consent' } });
  settle('first');
  assert.deepEqual(bar._view().targetIds, ['second']);
  response.resolve(Response.json({ items }));
  await read;
  assert.deepEqual(bar._view().targetIds, ['second']);
  assert.equal(bar.hidden, false);
  settle('second');
  assert.equal(bar.hidden, true);
});

test('skipping is local to a chat and survives recreating the bar without resolving the card', async (t) => {
  const { CrPendingActionsBar } = await import('../app_front/features/chat/widgets/consent/cr-pending-actions-bar.js');
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const storage = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, value: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  });
  const items = ['first', 'second'].map(id => Object.freeze({ id, type: 'consent', state: 'live' }));
  function makeBar(chatId) {
    const bar = new CrPendingActionsBar();
    bar.chatId = chatId;
    bar._enabled = true;
    bar._items = items;
    return bar;
  }
  const bar = makeBar('one');
  bar._skip('first');
  assert.deepEqual(makeBar('one')._view().targetIds, ['second']);
  assert.equal(makeBar('two')._view().count, 2);
  bar._skip('second');
  assert.equal(bar.hidden, true);
});

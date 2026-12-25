import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createChatDecisionsPanel } from '../app_front/features/chat/chatDecisionsPanel.js';

class FakeElement {
  constructor(tag) {
    this.tag = tag;
    this.className = '';
    this.textContent = '';
    this.dataset = {};
    this.attributes = {};
    this.children = [];
    this.listeners = {};
  }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute(name, value) { this.attributes[name] = value; }
  addEventListener(type, listener) { this.listeners[type] = listener; }
  all(predicate) { return this.children.flatMap((child) => [...(predicate(child) ? [child] : []), ...child.all(predicate)]); }
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

function setup(response = { ok: true, status: 200 }) {
  const state = { chatId: 'a', loaded: true, listener: null, calls: [], answered: [], refreshed: 0 };
  const cards = {
    a: [{ id: 'one', title: 'Restart?', content: 'Full question', revision: 2, workspaceFolder: '/w' }],
    b: [],
  };
  const root = new FakeElement('div');
  createChatDecisionsPanel({
    root,
    doc: { createElement: (tag) => new FakeElement(tag) },
    getChatId: () => state.chatId,
    getDecisions: (chatId) => cards[chatId] || [],
    isLoaded: () => state.loaded,
    subscribe: (listener) => { state.listener = listener; return () => {}; },
    onAnswer: (chatId, id) => state.answered.push([chatId, id]),
    onArchived: (id) => { cards.a = cards.a.filter((card) => card.id !== id); },
    onRefresh: () => { state.refreshed += 1; },
    fetchImpl: async (url, init) => {
      state.calls.push({ url, body: JSON.parse(init.body), method: init.method });
      return { ...response, json: async () => ({}) };
    },
  });
  const byClass = (name) => root.all((node) => node.className === name);
  const action = (name) => root.all((node) => node.dataset.decisionAction === name)[0];
  return { state, root, byClass, action };
}

test('shows count, title and content of the active chat only, with an explicit empty state', () => {
  const { state, byClass } = setup();
  assert.match(byClass('chat-decisions-count')[0].textContent, /1|decisionsCount/);
  assert.equal(byClass('chat-decisions-title')[0].textContent, 'Restart?');
  assert.equal(byClass('chat-decisions-content')[0].textContent, 'Full question');

  state.chatId = 'b';
  state.listener();
  assert.equal(byClass('chat-decisions-item').length, 0);
  assert.match(byClass('chat-decisions-count')[0].textContent, /decisionsEmpty|No pending|Brak/);

  state.loaded = false;
  state.listener();
  assert.match(byClass('chat-decisions-count')[0].textContent, /decisionsLoading|Loading|Wczytywanie/);
});

test('answer opens the card of this chat; archive posts the existing dismiss request', async () => {
  const { state, byClass, action } = setup();
  action('answer').listeners.click();
  assert.deepEqual(state.answered, [['a', 'one']]);

  action('archive').listeners.click();
  assert.equal(action('archive').attributes.disabled, '');
  await flush();
  assert.deepEqual(state.calls, [{ url: '/api/decisions/one/dismiss', method: 'POST', body: { expectedRevision: 2, workspaceFolder: '/w' } }]);
  assert.equal(byClass('chat-decisions-item').length, 0);
  assert.equal(state.refreshed, 1);
});

test('a refused archive keeps the card, reports the failure and re-reads the list', async () => {
  const { state, byClass, action } = setup({ ok: false, status: 409 });
  action('archive').listeners.click();
  await flush();
  assert.equal(byClass('chat-decisions-item').length, 1);
  assert.notEqual(byClass('chat-settings-hint-inline')[0].textContent, '');
  assert.equal(action('archive').attributes.disabled, undefined);
  assert.equal(state.refreshed, 1);
});

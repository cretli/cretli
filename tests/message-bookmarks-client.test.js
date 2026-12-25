/**
 * Saved messages on the client: optimistic star with rollback, two-client refresh, draft references and the
 * "Check" action. No browser: the DOM is a small fake.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { createBookmarkStore } = await import('../app_front/features/bookmarks/bookmarkStore.js');
const { createSendBarMessageRefs, clearSendBarMessageRefs } = await import('../app_front/features/sendBar/sendBarMessageRefs.js');
const { createSavedMessageActions } = await import('../app_front/features/bookmarks/savedMessagesActions.js');
const { createSavedMessagesPanel } = await import('../app_front/features/bookmarks/savedMessagesPanel.js');

const CHAT = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

/** Server double shared by several client stores. */
function fakeServer() {
  const saved = new Map();
  const state = { fail: false, calls: [] };
  const reply = (status, body) => ({ ok: status < 400, status, json: async () => body });
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || 'GET';
    state.calls.push(`${method} ${url}`);
    if (state.fail) return reply(500, { ok: false, error: 'boom' });
    if (method === 'GET') {
      const chatId = new URL(url, 'http://x').searchParams.get('chatId');
      const items = [...saved.values()].filter((item) => !chatId || item.chatId === chatId);
      return reply(200, { ok: true, items, total: items.length, marks: items.map(({ id, seq }) => ({ id, seq })) });
    }
    if (method === 'POST') {
      const { chatId, seq } = JSON.parse(init.body);
      const bookmark = { id: `${chatId}:${seq}`, chatId, seq };
      saved.set(bookmark.id, bookmark);
      return reply(201, { ok: true, bookmark });
    }
    saved.delete(decodeURIComponent(url.split('/').pop()));
    return reply(200, { ok: true });
  };
  return { fetchImpl, state, saved };
}

function fakeWindow() {
  const target = new EventTarget();
  target.document = new EventTarget();
  return target;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test('a failed save or removal rolls the star back', async () => {
  const server = fakeServer();
  const store = createBookmarkStore({ fetchImpl: server.fetchImpl });
  await store.ensureChat(CHAT);
  const seen = [];
  store.subscribe(() => seen.push(store.isSaved(CHAT, 3)));

  server.state.fail = true;
  const failed = await store.toggle(CHAT, 3);
  assert.equal(failed.ok, false);
  assert.deepEqual(seen, [true, false], 'optimistic on, then back off');

  server.state.fail = false;
  assert.equal((await store.toggle(CHAT, 3)).saved, true);
  server.state.fail = true;
  assert.equal((await store.toggle(CHAT, 3)).saved, true);
  assert.equal(store.isSaved(CHAT, 3), true);
});

test('a second client follows the change frame and catches up after a reconnect', async () => {
  const server = fakeServer();
  const one = createBookmarkStore({ fetchImpl: server.fetchImpl });
  const two = createBookmarkStore({ fetchImpl: server.fetchImpl });
  const win = fakeWindow();
  two.attach(win);
  await two.ensureChat(CHAT);

  await one.toggle(CHAT, 1);
  assert.equal(two.isSaved(CHAT, 1), false);
  win.dispatchEvent(new CustomEvent('cretli-message-bookmarks-changed', { detail: { chatId: CHAT } }));
  await flush();
  await flush();
  assert.equal(two.isSaved(CHAT, 1), true);

  // The frame was lost while offline: reconnect refetches.
  await one.toggle(CHAT, 1);
  win.dispatchEvent(new CustomEvent('cretli-chat-socket-reconnected'));
  await flush();
  await flush();
  assert.equal(two.isSaved(CHAT, 1), false);
});

test('reconnect refresh uses one all-scope request for every loaded chat', async () => {
  const server = fakeServer();
  const store = createBookmarkStore({ fetchImpl: server.fetchImpl });
  await store.ensureChat(CHAT);
  await store.ensureChat(OTHER);
  server.state.calls.length = 0;
  await store.refresh();
  assert.deepEqual(server.state.calls, ['GET /api/message-bookmarks?scope=all']);
});

class PanelElement {
  constructor(tag) { this.tagName = tag.toUpperCase(); this.children = []; this.listeners = {}; this.value = ''; this.textContent = ''; this.dataset = {}; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  addEventListener(type, fn) { this.listeners[type] = fn; }
  setAttribute() {}
  get className() { return this._className || ''; }
  set className(value) { this._className = value; }
}

test('saved note draft survives a failed save and a subscribed re-render', async () => {
  const root = new PanelElement('div');
  const doc = { activeElement: null, createElement: (tag) => new PanelElement(tag) };
  let reload;
  const card = { id: 'bookmark-1', chatId: CHAT, seq: 1, text: 'saved text', note: '' };
  const store = {
    list: async () => ({ items: [card], total: 1 }),
    remove: async () => {},
    setNote: async () => { throw new Error('offline'); },
    subscribe: (listener) => { reload = listener; return () => {}; },
  };
  await createSavedMessagesPanel({ root, store, doc, getCurrentChatId: () => CHAT, isVisible: () => true,
    onOpen: async () => '', onRecall: () => '', onCheck: () => '' }).activate();
  const note = root.children[2].children[0].children[2];
  note.value = 'keep this draft';
  note.listeners.input();
  await note.listeners.change();
  reload();
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.equal(root.children[2].children[0].children[2].value, 'keep this draft');
});

class FakeElement {
  constructor() {
    this.children = [];
    this.listeners = {};
    this.hidden = false;
    this.textContent = '';
  }
  set textContent(value) { this._text = value; if (value === '') this.children = []; }
  get textContent() { return this._text; }
  setAttribute() {}
  addEventListener(type, fn) { this.listeners[type] = fn; }
  append(...nodes) { this.children.push(...nodes); }
  appendChild(node) { this.children.push(node); }
}

function fakeStorage() {
  const map = new Map();
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), removeItem: (k) => map.delete(k) };
}

const refsFor = (storage, chatId = CHAT) => {
  const host = new FakeElement();
  const refs = createSendBarMessageRefs({
    host, storage, getChatId: () => chatId, doc: { createElement: () => new FakeElement() },
  });
  return { host, refs };
};

test('draft references: two sources, no duplicates, removable, kept per chat across reloads', () => {
  const storage = fakeStorage();
  const { host, refs } = refsFor(storage);
  assert.equal(refs.add({ chatId: CHAT, seq: 2, label: 'one' }), 'added');
  assert.equal(refs.add({ chatId: OTHER, seq: 5, label: 'two' }), 'added');
  assert.equal(refs.add({ chatId: CHAT, seq: 2 }), 'duplicate');
  assert.equal(refs.add({ chatId: CHAT, seq: 0 }), 'invalid');
  assert.deepEqual(refs.refs(), [`cretli-ref chat=${CHAT} seq=2`, `cretli-ref chat=${OTHER} seq=5`]);
  assert.equal(host.children.length, 2);
  assert.equal(host.children[0].children[1].children[0].className, 'mdi mdi-close');

  // The composer is rebuilt (reload): the draft keeps its sources; another chat does not see them.
  assert.equal(refsFor(storage).refs.refs().length, 2);
  assert.equal(refsFor(storage, OTHER).refs.refs().length, 0);

  host.children[0].children[1].listeners.click();
  assert.deepEqual(refsFor(storage).refs.refs(), [`cretli-ref chat=${OTHER} seq=5`]);
});

test('deleted chat draft references can be removed from local storage', () => {
  const storage = fakeStorage();
  const { refs } = refsFor(storage, CHAT);
  refs.add({ chatId: OTHER, seq: 9, label: 'other' });
  clearSendBarMessageRefs(CHAT, storage);
  assert.deepEqual(refsFor(storage, CHAT).refs.refs(), []);
});

function composerHarness({ draft = '', docked = false } = {}) {
  const added = [];
  const calls = { sent: 0, drafts: [], dismissed: 0, opened: [] };
  const sendBar = {
    input: { value: draft },
    addMessageRef: (source) => {
      if (added.some((item) => item.seq === source.seq)) return 'duplicate';
      added.push(source);
      return 'added';
    },
    setValue: (value) => { sendBar.input.value = value; return true; },
    focusInput() {},
    submit: () => { calls.sent += 1; },
  };
  const actions = createSavedMessageActions({
    getComposer: () => ({ chatId: OTHER, sendBar }),
    writeDraft: (chatId, text) => calls.drafts.push([chatId, text]),
    openMessage: async (chatId, seq) => { calls.opened.push([chatId, seq]); return { opened: true, revealed: false }; },
    dismissPanel: () => { calls.dismissed += 1; },
    isPanelDocked: () => docked,
  });
  return { actions, sendBar, added, calls };
}

test('Check attaches the source and an editable question without sending anything', () => {
  const { actions, sendBar, added, calls } = composerHarness({ draft: 'keep me' });
  const card = { chatId: CHAT, seq: 7, text: 'We decided to ship', note: '' };
  actions.check(card);
  actions.check(card);
  assert.deepEqual(added, [{ chatId: CHAT, seq: 7, label: 'We decided to ship' }]);
  assert.ok(sendBar.input.value.startsWith('keep me '), 'the typed draft survives');
  assert.equal(sendBar.input.value.split('Check the current state').length, 2, 'the question is added once');
  assert.match(sendBar.input.value, /do not change anything in the project/);
  assert.deepEqual(calls.drafts.at(-1), [OTHER, sendBar.input.value]);
  assert.equal(calls.sent, 0);
});

test('Recall only adds a reference; Open reports a message that cannot be located', async () => {
  const { actions, sendBar, added, calls } = composerHarness({ docked: true });
  const card = { chatId: CHAT, seq: 7, text: 'x', note: '' };
  actions.recall(card);
  assert.equal(added.length, 1);
  assert.equal(sendBar.input.value, '');
  assert.notEqual(await actions.open(card), '');
  assert.deepEqual(calls.opened, [[CHAT, 7]]);
  assert.equal(calls.dismissed, 0, 'a docked panel stays open');
  assert.equal(calls.sent, 0);
});

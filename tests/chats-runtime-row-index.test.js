/** Whole-store reads feed the synchronous row indexes with the rows that changed, never with a caller's private copy. */
import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { createChatsFacade } from '../lib/persist/chats-runtime.js';
import { CHATS_BACKEND_OPERATIONS } from '../lib/persist/chats-backend-legacy.js';
import { linkSharedChatRows } from '../lib/persist/chats-shared-rows.js';
import { forgetChatRowForRunIndex, getIndexedChatRow, resetChatRowIndexForTest } from '../lib/chat-row-index.js';
import { isScoutChatIdRegistered, resetScoutChatRegistry } from '../lib/scout-chat-registry.js';

let shared = [];
let reads = 0;
/** Rows count how often the indexes look at them. */
const row = (id, extra = {}) => {
  const value = { ...extra };
  Object.defineProperty(value, 'id', { enumerable: true, get() { reads += 1; return id; } });
  return value;
};
const backend = Object.fromEntries(CHATS_BACKEND_OPERATIONS.map((name) => [name, async () => null]));
backend.peekChats = async () => shared;
backend.loadChats = async () => {
  const copy = shared.map((item) => Object.create(item));
  linkSharedChatRows(copy, shared);
  return copy;
};
const api = createChatsFacade(/** @type {any} */ (backend));

beforeEach(() => {
  resetChatRowIndexForTest();
  resetScoutChatRegistry();
  shared = Array.from({ length: 50 }, (_, i) => row(`c${i}`));
});

const cost = async (fn) => { reads = 0; const value = await fn(); return { value, reads }; };

test('repeated reads of an unchanged store do not index it again, also through copies', async () => {
  assert.ok((await cost(() => api.loadChatsAsync())).reads >= 50);
  for (const read of [api.loadChatsAsync, api.peekChatsAsync, api.loadChatsAsync]) {
    assert.equal((await cost(read)).reads, 0);
  }
});

test('after a write only the changed part is indexed', async () => {
  await api.peekChatsAsync();
  const changed = row('c20', { title: 'new' });
  shared = shared.with(20, changed);
  assert.ok((await cost(() => api.loadChatsAsync())).reads <= 6);
  assert.equal(getIndexedChatRow('c20'), changed);
  shared = [row('added', { readOnlyScout: true }), ...shared];
  assert.ok((await cost(() => api.peekChatsAsync())).reads <= 6);
  assert.ok(getIndexedChatRow('added'));
  assert.equal(isScoutChatIdRegistered('added'), true);
  shared = [...shared, row('last')];
  await api.peekChatsAsync();
  assert.ok(getIndexedChatRow('last'));
});

test('a change of a private copy stays out of the index until it is saved', async () => {
  const copy = await api.loadChatsAsync();
  copy[0].title = 'draft';
  assert.equal(getIndexedChatRow('c0').title, undefined);
  await api.saveChatsAsync(copy);
  assert.equal(getIndexedChatRow('c0').title, 'draft');
});

test('a row that left the index is indexed again by the next read', async () => {
  await api.peekChatsAsync();
  forgetChatRowForRunIndex('c5');
  assert.equal(getIndexedChatRow('c5'), null);
  await api.loadChatsAsync();
  assert.ok(getIndexedChatRow('c5'));
});

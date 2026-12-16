// A single-todo detail read (every chat widget todo card) must not copy and re-index the whole
// chat store on each request: the chat index is memoized on the shared `peekChats` list and the
// facade's row indexes skip a list instance they already indexed.
import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import './fixtures/fake-transport.js';
import { buildTodoChatIndex, getSharedTodoChatIndex, resolveTodoChats } from '../lib/todo-source-chat.js';
import { createChatsRuntime } from '../lib/persist/chats-runtime.js';
import { CHATS_BACKEND_OPERATIONS } from '../lib/persist/chats-backend-legacy.js';
import { forgetChatRowForRunIndex, getIndexedChatRow } from '../lib/chat-row-index.js';

let failed = 0;

async function runCase(name, fn) {
  try {
    await fn();
    console.log('OK:', name);
  } catch (err) {
    failed += 1;
    console.error('FAIL:', name);
    console.error(err && err.stack ? err.stack : String(err));
  }
}

const WS = '/tmp/ws-detail-index';

function chatList() {
  return [
    { id: 'chat-a', title: 'A', workspaceFolder: WS, todoId: 'todo-1', updatedAt: '2026-01-02T00:00:00.000Z' },
    { id: 'chat-b', title: 'B', workspaceFolder: WS, todoId: 'todo-1', delegationId: 'd-1', updatedAt: '2026-01-01T00:00:00.000Z' },
    { id: 'chat-c', title: 'C', workspaceFolder: '/tmp/other-ws', todoId: 'todo-1' },
  ];
}

await runCase('getSharedTodoChatIndex: same list and scope returns the memoized index', () => {
  const chats = chatList();
  const first = getSharedTodoChatIndex(chats, { workspaceFolder: WS });
  const second = getSharedTodoChatIndex(chats, { workspaceFolder: WS });
  assert.equal(second, first);
});

await runCase('getSharedTodoChatIndex: equals buildTodoChatIndex for the same input', () => {
  const chats = chatList();
  const shared = getSharedTodoChatIndex(chats, { workspaceFolder: WS });
  const built = buildTodoChatIndex(chats, { workspaceFolder: WS });
  assert.deepEqual([...shared.byId.keys()].sort(), [...built.byId.keys()].sort());
  assert.deepEqual(
    (shared.byTodoId.get('todo-1') || []).map((c) => c.id),
    (built.byTodoId.get('todo-1') || []).map((c) => c.id),
  );
  // The other workspace's chat is never in this workspace's index.
  assert.equal(shared.byId.has('chat-c'), false);
});

await runCase('getSharedTodoChatIndex: another scope gets its own index', () => {
  const chats = chatList();
  const scoped = getSharedTodoChatIndex(chats, { workspaceFolder: WS });
  const unscoped = getSharedTodoChatIndex(chats, {});
  assert.notEqual(unscoped, scoped);
  assert.equal(unscoped.byId.has('chat-c'), true);
});

await runCase('getSharedTodoChatIndex: a new list (any chat write) is never served a stale index', () => {
  const before = chatList();
  const stale = getSharedTodoChatIndex(before, { workspaceFolder: WS });
  const after = [...before, { id: 'chat-d', title: 'D', workspaceFolder: WS, todoId: 'todo-1' }];
  const fresh = getSharedTodoChatIndex(after, { workspaceFolder: WS });
  assert.notEqual(fresh, stale);
  const linked = resolveTodoChats({ id: 'todo-1' }, fresh).map((entry) => entry.id).sort();
  assert.deepEqual(linked, ['chat-a', 'chat-b', 'chat-d']);
});

await runCase('getSharedTodoChatIndex: a non-array input yields an empty index', () => {
  const index = getSharedTodoChatIndex(/** @type {any} */ (null), { workspaceFolder: WS });
  assert.equal(index.byId.size, 0);
  assert.equal(index.byTodoId.size, 0);
});

function fakeBackend(list) {
  const backend = Object.fromEntries(CHATS_BACKEND_OPERATIONS.map((name) => [name, async () => null]));
  backend.peekChats = async () => list;
  backend.loadChats = async () => list.map((row) => ({ ...row }));
  return backend;
}

await runCase('chats facade: peekChatsAsync keeps returning the shared list unchanged', async () => {
  const list = [{ id: 'detail-idx-1', title: 'one' }];
  const runtime = createChatsRuntime({ backend: fakeBackend(list) });
  assert.equal(await runtime.api.peekChatsAsync(), list);
  assert.equal(await runtime.api.peekChatsAsync(), list);
  assert.equal(getIndexedChatRow('detail-idx-1'), list[0]);
});

await runCase('chats facade: an index reset re-indexes the same shared list', async () => {
  const list = [{ id: 'detail-idx-2', title: 'two' }];
  const runtime = createChatsRuntime({ backend: fakeBackend(list) });
  await runtime.api.peekChatsAsync();
  assert.equal(getIndexedChatRow('detail-idx-2'), list[0]);
  // Dropping a row bumps the index generation, so the memo must not skip the next read.
  forgetChatRowForRunIndex('detail-idx-2');
  assert.equal(getIndexedChatRow('detail-idx-2'), null);
  await runtime.api.peekChatsAsync();
  assert.equal(getIndexedChatRow('detail-idx-2'), list[0]);
});

await runCase('chats facade: a fresh list instance is always indexed', async () => {
  let list = [{ id: 'detail-idx-3' }];
  const backend = fakeBackend(list);
  backend.peekChats = async () => list;
  const runtime = createChatsRuntime({ backend });
  await runtime.api.peekChatsAsync();
  list = [...list, { id: 'detail-idx-4' }];
  await runtime.api.peekChatsAsync();
  assert.equal(getIndexedChatRow('detail-idx-4')?.id, 'detail-idx-4');
});

if (failed) {
  console.error(`\n${failed} test(s) failed`);
  process.exit(1);
}
console.log('\nAll todo detail chat index cache tests passed.');

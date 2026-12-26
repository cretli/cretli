import test from 'node:test';
import assert from 'node:assert/strict';

/** Bounded archive reads: one chat by id, one workspace page by page, never the full index. */

const requests = [];
let answer = () => ({ ok: true });
globalThis.fetch = async (url) => {
  const target = new URL(String(url), 'https://example.com');
  requests.push(target);
  return new Response(JSON.stringify(answer(target)), { status: 200, headers: { 'Content-Type': 'application/json' } });
};
const { chats, removedChatIds } = await import('../app_front/features/chat/state/chatRuntimeState.js');
const { loadArchivedChatById, loadArchivedChats } = await import('../app_front/features/chat/services/chatArchiveRead.js');
const { getChatActivityStore } = await import('../app_front/features/chat/chatActivityStore.js');
const at = '2026-01-01T00:00:00.000Z';
const reset = () => { chats.length = 0; requests.length = 0; removedChatIds.clear(); };

test('one archived chat joins the list with one small request', async () => {
  reset();
  answer = () => ({ ok: true, missing: [], chats: [{ id: 'old', title: 'Old', archivedAt: at }] });
  assert.equal(await loadArchivedChatById('old'), 'found');
  assert.equal(await loadArchivedChatById('old'), 'found');
  assert.deepEqual(chats.map((chat) => chat.id), ['old']);
  assert.ok(requests.every((url) => url.pathname === '/api/chats/by-ids'));
});

test('a row of the saved start list confirmed by the server survives the next live load', async () => {
  const { retainArchivedRowsAfterLiveLoad } = await import('../app_front/features/chat/chatListScopedArchiveMerge.js');
  reset();
  const saved = { id: 'old', title: 'Before', _fromBootCache: true, pane: 'mounted' };
  chats.push(saved);
  assert.deepEqual(retainArchivedRowsAfterLiveLoad(chats, []), []);
  answer = () => ({ ok: true, missing: [], chats: [{ id: 'old', title: 'After', archivedAt: at }] });
  await loadArchivedChatById('old');
  assert.equal(chats[0], saved, 'the open pane stays');
  assert.equal(saved.title, 'After');
  assert.equal(saved.pane, 'mounted');
  assert.deepEqual(retainArchivedRowsAfterLiveLoad(chats, []), [saved]);
});

test('a live chat is left to the live list and a missing one is reported', async () => {
  reset();
  answer = () => ({ ok: true, missing: [], chats: [{ id: 'live', archivedAt: null }] });
  assert.equal(await loadArchivedChatById('live'), 'found');
  answer = () => ({ ok: true, missing: ['gone'], chats: [] });
  assert.equal(await loadArchivedChatById('gone'), 'missing');
  assert.equal(chats.length, 0);
  answer = () => ({ ok: false, error: 'boom' });
  await assert.rejects(loadArchivedChatById('x'));
});

test('a workspace archive is read page by page and skips chats deleted here', async () => {
  reset();
  removedChatIds.add('b');
  answer = (url) => (url.searchParams.get('cursor')
    ? { ok: true, chats: [{ id: 'c', archivedAt: at }], nextCursor: null }
    : { ok: true, chats: [{ id: 'a', archivedAt: at }, { id: 'b', archivedAt: at }], nextCursor: 'n' });
  await loadArchivedChats('/work/a');
  assert.deepEqual(chats.map((chat) => chat.id), ['a', 'c']);
  assert.equal(requests.length, 2);
  assert.ok(requests.every((url) => url.pathname === '/api/chats/page'
    && url.searchParams.get('archived') === 'only' && url.searchParams.get('archiveWorkspace') === '/work/a'));
  requests.length = 0;
  await loadArchivedChats();
  assert.ok(requests.every((url) => !url.searchParams.has('archiveWorkspace') && !url.searchParams.has('workspaceFolder')));
});

test('a chat renamed on another device gets its new title', async () => {
  reset();
  chats.push({ id: 'a', title: 'Before', archivedAt: at });
  answer = () => ({ ok: true, chats: [{ id: 'a', title: 'After', archivedAt: at }], nextCursor: null });
  await loadArchivedChats('/work/a');
  assert.deepEqual(chats.map((chat) => chat.title), ['After']);
});

test('an answer from an earlier session is dropped and no further page is read', async (t) => {
  reset();
  let generation = 1;
  t.mock.method(getChatActivityStore(), 'getSession', () => ({ sessionId: 's', generation }));
  answer = () => { generation += 1; return { ok: true, missing: [], chats: [{ id: 'a', archivedAt: at }], nextCursor: 'n' }; };
  await assert.rejects(loadArchivedChatById('a'), /Session changed/);
  await assert.rejects(loadArchivedChats('/work/a'), /Session changed/);
  assert.equal(chats.length, 0);
  assert.equal(requests.length, 2);
});

test('a new session does not take over a page requested by the previous one', async (t) => {
  reset();
  let generation = 1;
  t.mock.method(getChatActivityStore(), 'getSession', () => ({ sessionId: 's', generation }));
  answer = () => ({ ok: true, chats: [{ id: `from-${generation}`, archivedAt: at }], nextCursor: null });
  const first = loadArchivedChats('/work/a');
  generation = 2;
  await Promise.all([assert.rejects(first, /Session changed/), loadArchivedChats('/work/a')]);
  assert.equal(requests.length, 2);
  assert.deepEqual(chats.map((chat) => chat.id), ['from-2']);
});

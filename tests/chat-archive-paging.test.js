import { removeIsolatedDataDir } from './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import express from 'express';
import { registerChatsRoutes } from '../lib/routes/chats-routes.js';
import { widgetChatListScope } from '../lib/widget/widget-chat-scope.ts';
import { useChatsBackendFromEnv, registerChatsBackendTeardown, seedChatRows } from './helpers/chats-backends.js';
import { createChatListLiveSync } from '../app_front/features/chat/chatListLiveSync.js';
import { createChatArchivePager, ARCHIVE_PAGE_LIMIT } from '../app_front/features/chat/chatArchivePager.js';

await useChatsBackendFromEnv();

/** Paged sidebar archive: GET /api/chats/page with an archive window, and the client pager. */

const wsA = '/work/project-a';
const wsB = '/work/project-b';
const folderA = '/work/folder-a';

/** @param {number} n */
const stamp = (n) => new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString();
const archived = (id, n, extra) => ({
  id, title: id, agentTransport: 'opencode', archivedAt: stamp(n), createdAt: stamp(n), updatedAt: stamp(n), ...extra,
});
const rows = [
  ...Array.from({ length: 250 }, (_, i) => archived(`a-${String(i).padStart(3, '0')}`, i, { workspaceFile: wsA })),
  archived('folder-only', 500, { workspaceFolder: folderA }),
  archived('a-in-folder', 501, { workspaceFile: wsA, workspaceFolder: folderA }),
  archived('b-in-folder', 502, { workspaceFile: wsB, workspaceFolder: folderA }),
  { id: 'a-live', title: 'live', workspaceFile: wsA, agentTransport: 'opencode', createdAt: stamp(1), updatedAt: stamp(1) },
];
await seedChatRows(rows);

const app = express();
registerChatsRoutes(app, {
  widgetChatListScope,
  dataDir: '',
  agentSessions: new Map(),
  agentCmd: '',
  agentModel: '',
  workspaceDirForAgent: () => '/tmp',
  getCurrentWorkspaceFile: () => null,
  getCurrentCwd: () => '/tmp',
  buildAgentSpawnEnv: () => ({}),
});
const server = await new Promise((resolve) => {
  const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
});
const base = `http://127.0.0.1:${server.address().port}`;

/** Mirrors core/api getChatArchivePage, plus the view-context params it can carry. */
async function requestPage({ file, folder, folderOnly, cursor, limit }, extra = {}) {
  const params = new URLSearchParams({ archived: 'only', ...extra });
  if (file) params.set('archiveWorkspace', file);
  if (folder) params.set('archiveWorkspaceFolder', folder);
  if (folderOnly) params.set('archiveFolderOnly', '1');
  if (limit) params.set('limit', String(limit));
  if (cursor) params.set('cursor', cursor);
  const response = await fetch(`${base}/api/chats/page?${params}`);
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return { ...JSON.parse(text), bytes: Buffer.byteLength(text) };
}

// Route: bounded pages cover the group exactly once, folder-only chats included.
{
  const seen = [];
  let cursor = '';
  let pages = 0;
  do {
    // The view context names another workspace; the archive window replaces that scope.
    const page = await requestPage({ file: wsA, folder: folderA, cursor, limit: 100 }, { workspaceFile: wsB });
    assert.ok(page.chats.length <= 100);
    assert.ok(page.bytes <= 128 * 1024, `page is ${page.bytes} bytes`);
    seen.push(...page.chats.map((chat) => chat.id));
    cursor = page.nextCursor || '';
    pages += 1;
  } while (cursor);
  assert.ok(pages >= 3);
  assert.equal(new Set(seen).size, seen.length, 'no duplicates');
  assert.equal(seen.length, 252);
  assert.ok(seen.includes('folder-only'), 'folder-only chats belong to the group');
  assert.ok(seen.includes('a-in-folder'));
  assert.ok(!seen.includes('b-in-folder'), 'another file in the same folder stays out');
  assert.ok(!seen.includes('a-live'));

  const clone = await requestPage({ file: wsA, folder: folderA, folderOnly: true });
  assert.deepEqual(clone.chats.map((chat) => chat.id).sort(), ['a-in-folder', 'folder-only']);
}

/** @param {{ fetchPage?: Function, chats?: any[], removed?: Set<string> }} [options] */
function makePager({ fetchPage = requestPage, chats = [], removed = new Set() } = {}) {
  const calls = [];
  const pager = createChatArchivePager({
    fetchPage: (query) => { calls.push(query); return fetchPage(query); },
    getChats: () => chats,
    isRemoved: (id) => removed.has(id),
  });
  return { pager, chats, calls, removed };
}
const scopeA = { file: wsA, folder: folderA };
const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

// Opening reads one page; scrolling reads the next ones; a refresh reads only the first.
{
  const { pager, chats, calls } = makePager();
  assert.deepEqual(pager.view('a', scopeA, false), { loading: false, error: false, done: false });
  assert.equal(calls.length, 0, 'a closed section reads nothing');
  assert.equal(pager.view('a', scopeA, true).loading, true);
  await settle();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].limit, ARCHIVE_PAGE_LIMIT);
  const firstCount = chats.length;
  assert.ok(firstCount > 0 && firstCount <= 100);
  pager.view('a', scopeA, true);
  await settle();
  assert.equal(calls.length, 1, 're-rendering does not read again');

  await pager.loadMore('a');
  assert.ok(chats.length > firstCount);
  await pager.refreshOpen();
  assert.equal(calls.length, 3);
  assert.equal(calls[2].cursor, '');

  // Archiving while paging: a newer row arrives with the refresh, the walk loses nothing.
  chats.push(archived('archived-now', 900, { workspaceFile: wsA }));
  for (let i = 0; i < 10 && !pager.view('a', scopeA, true).done; i += 1) await pager.loadMore('a');
  assert.equal(pager.view('a', scopeA, true).done, true);
  const ids = chats.map((chat) => chat.id);
  assert.equal(new Set(ids).size, ids.length, 'no duplicates');
  assert.equal(ids.length, 253);
  const before = calls.length;
  await pager.loadMore('a');
  assert.equal(calls.length, before, 'nothing past the last page');

  pager.view('a', scopeA, false);
  await pager.refreshOpen();
  assert.equal(calls.length, before, 'closed sections are not refreshed');
}

// A failed page keeps the cursor and can be retried; deleted chats do not come back.
{
  let fail = true;
  const removed = new Set(['a-249']);
  const { pager, chats, calls } = makePager({
    removed,
    fetchPage: (query) => (fail ? Promise.reject(new Error('offline')) : requestPage(query)),
  });
  await pager.open('a', scopeA);
  assert.equal(pager.view('a', scopeA, true).error, true);
  await pager.loadMore('a');
  assert.equal(calls.length, 1, 'scrolling does not hammer a failed page');
  fail = false;
  await pager.retry('a');
  assert.equal(pager.view('a', scopeA, true).error, false);
  assert.ok(chats.length > 0);
  assert.ok(!chats.some((chat) => chat.id === 'a-249'));

  const afterFirst = chats.length;
  fail = true;
  await pager.loadMore('a');
  const cursor = calls.at(-1).cursor;
  assert.ok(cursor);
  fail = false;
  await pager.retry('a');
  assert.equal(calls.at(-1).cursor, cursor, 'retry asks for the same page');
  assert.ok(chats.length > afterFirst);
}

/** One-page server over a mutable list, newest first. */
function fakeServer(initial) {
  const state = { rows: initial, pageSize: 1000 };
  state.fetchPage = async ({ cursor }) => {
    const from = Number(cursor || 0);
    const to = from + state.pageSize;
    return { ok: true, chats: state.rows.slice(from, to), nextCursor: to < state.rows.length ? String(to) : null };
  };
  return state;
}
const inA = (id, extra) => archived(id, 1, { workspaceFile: wsA, ...extra });
const idsOf = (chats) => chats.map((chat) => chat.id).sort();

// A complete read drops rows the server no longer archives, but only rows the group loaded.
{
  const server = fakeServer([inA('gone'), inA('open-pane'), inA('kept'), inA('day-row')]);
  const chats = [inA('not-paged'), archived('other-group', 1, { workspaceFile: wsB })];
  const { pager } = makePager({ chats, fetchPage: server.fetchPage });
  await pager.open('a', { file: wsA, folder: '' });
  chats.find((chat) => chat.id === 'open-pane').pane = {};
  pager.hold(['day-row']);
  server.rows = [inA('kept')];
  await pager.open('a', { file: wsA, folder: '' });
  assert.deepEqual(idsOf(chats), ['day-row', 'kept', 'not-paged', 'open-pane', 'other-group']);
}

// Opening or refreshing the main group keeps the rows its clone group loaded.
{
  const cloneRows = [inA('clone-1', { workspaceFolder: folderA }), inA('clone-2', { workspaceFolder: folderA })];
  const main = fakeServer([inA('main-1'), ...cloneRows]);
  main.pageSize = 1;
  const clone = fakeServer(cloneRows);
  const { pager, chats } = makePager({
    fetchPage: (query) => (query.folderOnly ? clone : main).fetchPage(query),
  });
  const cloneScope = { file: wsA, folder: folderA, folderOnly: true };
  pager.view('clone', cloneScope, true);
  await settle();
  await pager.open('main', { file: wsA, folder: '' });
  assert.deepEqual(idsOf(chats), ['clone-1', 'clone-2', 'main-1']);
  await pager.loadMore('main');
  await pager.loadMore('main');
  await pager.open('main', { file: wsA, folder: '' });
  await pager.refreshOpen();
  assert.deepEqual(idsOf(chats), ['clone-1', 'clone-2', 'main-1']);
}

// A refresh during a page request, or while a page failed, runs once after it settles.
{
  const server = fakeServer([inA('p1'), inA('p2')]);
  server.pageSize = 1;
  let gate = null;
  let fail = false;
  const { pager, chats, calls } = makePager({
    fetchPage: async (query) => {
      if (fail) throw new Error('offline');
      const page = await server.fetchPage(query);
      if (gate) await gate;
      return page;
    },
  });
  await pager.open('a', scopeA);
  let release;
  gate = new Promise((resolve) => { release = resolve; });
  const loading = pager.loadMore('a');
  server.rows = [inA('during'), ...server.rows];
  await pager.refreshOpen();
  await pager.refreshOpen();
  gate = null;
  release();
  await loading;
  await settle();
  assert.ok(chats.some((chat) => chat.id === 'during'));
  const afterReplay = calls.length;
  await settle();
  assert.equal(calls.length, afterReplay, 'no request loop');

  server.rows = [inA('during'), inA('p1'), inA('p2'), inA('p3')];
  await pager.open('a', scopeA);
  fail = true;
  await pager.loadMore('a');
  server.rows = [inA('while-failed'), ...server.rows];
  const failedCalls = calls.length;
  await pager.refreshOpen();
  await settle();
  assert.equal(calls.length, failedCalls, 'a failed section is not polled');
  fail = false;
  await pager.retry('a');
  await settle();
  assert.ok(chats.some((chat) => chat.id === 'while-failed'));
}

// More than one page of new rows is read; a hidden section is not fetched until shown again.
{
  const server = fakeServer([inA('old-1'), inA('old-2')]);
  server.pageSize = 2;
  const { pager, chats, calls } = makePager({ fetchPage: server.fetchPage });
  await pager.open('a', scopeA);
  server.rows = [...['n1', 'n2', 'n3', 'n4', 'n5'].map((id) => inA(id)), ...server.rows];
  await pager.refreshOpen();
  assert.equal(chats.length, 7);

  pager.hide('a');
  server.rows = [inA('later'), ...server.rows];
  const hiddenCalls = calls.length;
  await pager.refreshOpen();
  assert.equal(calls.length, hiddenCalls);
  pager.view('a', scopeA, true);
  pager.view('a', scopeA, true);
  await settle();
  assert.equal(calls.length, hiddenCalls + 1);
  assert.ok(chats.some((chat) => chat.id === 'later'));
}

// A deleted chat leaves a later loaded page at once and no page brings it back;
// reopening drops loaded rows the first page lacks, but not parents of live chats.
{
  const { pager, chats } = makePager();
  await pager.open('a', scopeA);
  await pager.loadMore('a');
  const later = chats.at(-1).id;
  pager.forget(later);
  assert.ok(!chats.some((chat) => chat.id === later));
  // Rows of the second page: the reopened walk reads only the first one at once.
  const secondPageParent = chats.at(-1).id;
  const secondPageRow = chats.at(-2).id;
  chats.push({ id: 'child', workspaceFile: wsA, forkParentChatId: secondPageParent });
  await pager.open('a', scopeA);
  assert.ok(!chats.some((chat) => chat.id === secondPageRow));
  assert.ok(chats.some((chat) => chat.id === secondPageParent));
  await pager.loadMore('a');
  const ids = chats.map((chat) => chat.id);
  assert.ok(!ids.includes(later), 'the deleted chat stays out');
  assert.ok(ids.includes(secondPageParent) && ids.includes('child'));
  assert.equal(new Set(ids).size, ids.length);
}

{
  const forgotten = [];
  const live = createChatListLiveSync({
    refresh: () => {},
    onChatDeleted: (id) => forgotten.push(id),
    shouldSuppressChatsChanged: () => true,
  });
  live.onChatsChanged({ reason: 'delete', chatId: 'x' });
  live.onChatsChanged({ reason: 'archive', chatId: 'y' });
  assert.deepEqual(forgotten, ['x']);
}

await new Promise((resolve) => server.close(resolve));
removeIsolatedDataDir();
console.log('chat-archive-paging.test.js OK');

registerChatsBackendTeardown();

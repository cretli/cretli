import { removeIsolatedDataDir } from './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import express from 'express';
import { registerChatsRoutes } from '../lib/routes/chats-routes.js';
import { widgetChatListScope } from '../lib/widget/widget-chat-scope.ts';
import { useChatsBackendFromEnv, registerChatsBackendTeardown, seedChatRows } from './helpers/chats-backends.js';
import { createChatListLiveSync } from '../app_front/features/chat/chatListLiveSync.js';
import { createChatArchivePager, ARCHIVE_PAGE_LIMIT } from '../app_front/features/chat/chatArchivePager.js';
import { CHAT_ID_BATCH, RETRY_DELAYS_MS } from '../app_front/features/chat/chatIdCheck.js';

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

/** Mirrors core/api getChatsByIds. */
async function requestByIds(ids) {
  const response = await fetch(`${base}/api/chats/by-ids?${new URLSearchParams({ ids: ids.join(',') })}`);
  return response.json();
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

/** Timers fired by hand. */
function manualTimers() {
  const pending = [];
  return {
    pending,
    setTimeoutFn: (fn, ms) => { const timer = { fn, ms }; pending.push(timer); return timer; },
    clearTimeoutFn: (timer) => { const at = pending.indexOf(timer); if (at >= 0) pending.splice(at, 1); },
    async fire() { pending.shift().fn(); await settle(); },
  };
}

/** @param {{ fetchPage?: Function, fetchByIds?: Function, chats?: any[], removed?: Set<string>, activeId?: string }} [options] */
function makePager({ fetchPage = requestPage, fetchByIds = requestByIds, chats = [], removed = new Set(), activeId = '' } = {}) {
  const calls = [];
  const idCalls = [];
  const timers = manualTimers();
  const pager = createChatArchivePager({
    fetchPage: (query) => { calls.push(query); return fetchPage(query); },
    fetchByIds: (ids) => { idCalls.push(ids); return fetchByIds(ids); },
    getChats: () => chats,
    getActiveChatId: () => activeId,
    isRemoved: (id) => removed.has(id),
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });
  return { pager, chats, calls, idCalls, removed, timers };
}
const scopeA = { file: wsA, folder: folderA };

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
  state.fetchByIds = async (ids) => ({
    ok: true,
    chats: state.rows.filter((row) => ids.includes(row.id)),
    missing: ids.filter((id) => !state.rows.some((row) => row.id === id)),
  });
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

// Old chats archived on another device are not on the first page: they are read by id.
{
  const { pager, chats, calls, idCalls } = makePager();
  await pager.noteLiveList(['a-000'], new Set());
  assert.equal(idCalls.length, 0, 'no section was opened yet, its first walk reads everything');
  await pager.open('a', scopeA);
  assert.ok(!chats.some((chat) => chat.id === 'a-000'));
  await pager.refreshOpen();
  assert.ok(!chats.some((chat) => chat.id === 'a-000'), 'a refresh reads only the newest rows');
  await pager.noteLiveList(['a-000', 'a-live', 'no-such-chat'], new Set());
  assert.ok(chats.find((chat) => chat.id === 'a-000').archivedAt);
  assert.ok(!chats.some((chat) => chat.id === 'a-live'), 'a live chat is not an archive row');
  assert.equal(calls.length, 2);

  // Off screen the question waits until the section is shown.
  pager.hide('a');
  const before = idCalls.length;
  await pager.noteLiveList(['a-001'], new Set());
  assert.equal(idCalls.length, before);
  pager.view('a', scopeA, true);
  await settle();
  assert.ok(chats.some((chat) => chat.id === 'a-001'));
  for (let i = 0; i < 10 && !pager.view('a', scopeA, true).done; i += 1) await pager.loadMore('a');
  assert.equal(new Set(chats.map((chat) => chat.id)).size, chats.length, 'no duplicates');
  assert.equal(chats.length, 252);
}

// A chat with an open pane stays listed as live after the reload; it still joins the archive.
{
  const server = fakeServer([inA('kept'), inA('open-pane')]);
  server.pageSize = 1;
  const { pager, chats } = makePager({ ...server, chats: [{ ...inA('open-pane'), archivedAt: null, pane: {} }] });
  await pager.open('a', scopeA);
  await pager.noteLiveList(['open-pane'], new Set());
  const row = chats.find((chat) => chat.id === 'open-pane');
  assert.ok(row.archivedAt && row.pane);
}

// After a disconnection the loaded rows are checked: only ids named as missing leave.
{
  const rowsBefore = Array.from({ length: 120 }, (_, i) => inA(`r-${i}`));
  const server = fakeServer(rowsBefore);
  server.pageSize = 50;
  let answer = server.fetchByIds;
  const { pager, chats, idCalls, timers } = makePager({
    fetchPage: server.fetchPage, fetchByIds: (ids) => answer(ids), activeId: 'r-101',
  });
  await pager.open('a', scopeA);
  await pager.loadMore('a');
  await pager.loadMore('a');
  chats.push({ id: 'child', workspaceFile: wsA, forkParentChatId: 'r-104' });
  pager.hold(['r-105']);
  server.rows = rowsBefore.filter((row) => !['r-101', 'r-102', 'r-103'].includes(row.id));

  answer = async () => { throw new Error('offline'); };
  await pager.catchUp();
  assert.equal(chats.length, 121, 'a failed check removes nothing');
  answer = async (ids) => ({ ok: true, chats: [], missing: ids.slice(0, 0) });
  await timers.fire();
  assert.equal(chats.length, 121, 'an id absent from the answer is not a deleted chat');
  answer = server.fetchByIds;
  await timers.fire();
  assert.ok(idCalls.every((ids) => ids.length <= CHAT_ID_BATCH));
  const ids = chats.map((chat) => chat.id);
  assert.ok(!ids.includes('r-102') && !ids.includes('r-103'));
  assert.ok(ids.includes('r-101'), 'the open chat stays');
  assert.ok(ids.includes('r-104') && ids.includes('r-105') && ids.includes('child'));
  assert.equal(ids.length, 119);
  assert.equal(timers.pending.length, 0);

  // A hidden section is checked when it is shown again.
  pager.hide('a');
  server.rows = server.rows.filter((row) => row.id !== 'r-110');
  const before = idCalls.length;
  await pager.catchUp();
  assert.equal(idCalls.length, before);
  pager.view('a', scopeA, true);
  await settle();
  assert.ok(!chats.some((chat) => chat.id === 'r-110'));
}

// A failed refresh is repeated a few times with growing delays, then waits for the next change.
{
  const server = fakeServer([inA('old')]);
  let fail = false;
  const { pager, chats, calls, timers } = makePager({
    fetchPage: async (query) => { if (fail) throw new Error('offline'); return server.fetchPage(query); },
  });
  await pager.open('a', scopeA);
  server.rows = [inA('new'), ...server.rows];
  fail = true;
  await pager.refreshOpen();
  const delays = [];
  while (timers.pending.length) {
    delays.push(timers.pending[0].ms);
    pager.view('a', scopeA, true);
    await timers.fire();
  }
  assert.deepEqual(delays, RETRY_DELAYS_MS);
  const stopped = calls.length;
  assert.equal(stopped, 2 + RETRY_DELAYS_MS.length);
  pager.view('a', scopeA, true);
  await settle();
  assert.equal(calls.length, stopped, 'rendering does not repeat it');
  fail = false;
  pager.hide('a');
  pager.view('a', scopeA, true);
  await settle();
  assert.ok(chats.some((chat) => chat.id === 'new'), 'showing the section does');

  fail = true;
  server.rows = [inA('newer'), ...server.rows];
  await pager.refreshOpen();
  fail = false;
  await timers.fire();
  assert.ok(chats.some((chat) => chat.id === 'newer'));
  assert.equal(timers.pending.length, 0);
}

// A refresh that failed on its second page is repeated down to the rows known before it.
{
  const server = fakeServer([inA('old')]);
  server.pageSize = 2;
  let failAt = '';
  const { pager, chats, timers } = makePager({
    fetchPage: async (query) => { if (failAt && query.cursor === failAt) throw new Error('offline'); return server.fetchPage(query); },
  });
  await pager.open('a', scopeA);
  server.rows = [...['n1', 'n2', 'n3', 'n4'].map((id) => inA(id)), ...server.rows];
  failAt = '2';
  await pager.refreshOpen();
  failAt = '';
  await timers.fire();
  assert.deepEqual(idsOf(chats), ['n1', 'n2', 'n3', 'n4', 'old']);
}

// A page requested during a refresh waits for it, so neither overwrites the other's cursor.
// More new rows than one refresh reads: scrolling reaches all of them.
{
  const oldRows = Array.from({ length: 300 }, (_, i) => inA(`old-${i}`));
  const server = fakeServer(oldRows);
  server.pageSize = 100;
  let active = 0;
  let most = 0;
  const { pager, chats, calls } = makePager({
    fetchPage: async (query) => {
      active += 1;
      most = Math.max(most, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active -= 1;
      return server.fetchPage(query);
    },
  });
  await pager.open('a', scopeA);
  // One known row among the new ones must not hide that the page limit was reached.
  const fresh = Array.from({ length: 1250 }, (_, i) => inA(`new-${i}`));
  server.rows = [...fresh.slice(0, 40), oldRows[5], ...fresh.slice(40), ...oldRows.filter((row) => row !== oldRows[5])];
  const refreshing = pager.refreshOpen();
  const more = pager.loadMore('a');
  assert.ok(more, 'scrolling is not lost during a refresh');
  assert.equal(pager.loadMore('a'), more, 'one page waits, not several');
  await Promise.all([refreshing, more]);
  assert.equal(calls.length, 12, 'first page, ten refreshed pages, then the scrolled one');
  assert.equal(calls.at(-1).cursor, '1000', 'scrolling continues where the refresh stopped');
  assert.equal(most, 1, 'one request of a group at a time');
  for (let i = 0; i < 30 && !pager.view('a', scopeA, true).done; i += 1) await pager.loadMore('a');
  assert.equal(chats.length, 1550);
  assert.equal(new Set(chats.map((chat) => chat.id)).size, 1550);
}

// A chat restored and archived again at the top does not end a refresh too early.
{
  const rest = ['p2', 'p3', 'p4', 'p5', 'p6'].map((id) => inA(id));
  const server = fakeServer([inA('p1'), ...rest]);
  server.pageSize = 2;
  const { pager, chats } = makePager({ fetchPage: server.fetchPage });
  await pager.open('a', scopeA);
  await pager.loadMore('a');
  const moved = chats.find((chat) => chat.id === 'p1');
  moved.archivedAt = null;
  server.rows = rest;
  await pager.refreshOpen();
  moved.archivedAt = stamp(1);
  server.rows = [inA('n1'), archived('p1', 9, { workspaceFile: wsA }), inA('n2'), ...rest];
  await pager.refreshOpen();
  assert.ok(chats.some((chat) => chat.id === 'n2'));
}

// The same when the restore was never seen here: a known row that moved to the end of the
// first page is not where the known rows begin.
{
  const at = (id, n) => archived(id, n, { workspaceFile: wsA });
  const server = fakeServer([at('x', 5), at('p2', 4), at('p3', 3)]);
  server.pageSize = 2;
  const { pager, chats } = makePager({ fetchPage: server.fetchPage });
  await pager.open('a', scopeA);
  await pager.loadMore('a');
  server.rows = [at('n1', 20), at('x', 19), at('n2', 18), at('n3', 17), at('p2', 4), at('p3', 3)];
  await pager.refreshOpen();
  assert.deepEqual(idsOf(chats), ['n1', 'n2', 'n3', 'p2', 'p3', 'x']);
}

/** A request answered by hand. */
function gated(answer) {
  const gates = [];
  return { gates, call: (...args) => new Promise((resolve) => gates.push(async () => { resolve(await answer(...args)); await settle(); })) };
}

// An answer older than a restore does not archive the live chat again.
{
  const server = fakeServer([inA('kept')]);
  const pane = { ...inA('x'), archivedAt: null, pane: {} };
  const byIds = gated(async () => ({ ok: true, chats: [inA('x')], missing: [] }));
  const { pager } = makePager({ fetchPage: server.fetchPage, fetchByIds: byIds.call, chats: [pane] });
  await pager.open('a', scopeA);
  void pager.noteLiveList(['x'], new Set());
  void pager.noteLiveList([], new Set(['x']));
  await byIds.gates.shift()();
  assert.equal(pane.archivedAt, null);
}

// A second disconnection during a check asks about the same rows again.
{
  const server = fakeServer([inA('r1'), inA('r2'), inA('r3')]);
  server.pageSize = 1;
  const early = await server.fetchByIds(['r1', 'r2']);
  let answer = async () => early;
  const byIds = gated((ids) => answer(ids));
  const { pager, chats } = makePager({ fetchPage: server.fetchPage, fetchByIds: byIds.call });
  await pager.open('a', scopeA);
  await pager.loadMore('a');
  void pager.catchUp();
  await settle();
  server.rows = [inA('r1'), inA('r3')];
  void pager.catchUp();
  await settle();
  await byIds.gates.shift()();
  answer = server.fetchByIds;
  assert.equal(byIds.gates.length, 1);
  await byIds.gates.shift()();
  assert.ok(!chats.some((chat) => chat.id === 'r2'));
  assert.equal(byIds.gates.length, 0, 'no further requests');
}

// Restored and archived again while a check runs: the older "live" answer is not used.
{
  const server = fakeServer([inA('kept')]);
  const pane = { ...inA('x'), archivedAt: null, pane: {} };
  const answers = [{ ...inA('x'), archivedAt: null }, inA('x')];
  const byIds = gated(async () => ({ ok: true, chats: [answers.shift()], missing: [] }));
  const { pager } = makePager({ fetchPage: server.fetchPage, fetchByIds: byIds.call, chats: [pane] });
  await pager.open('a', scopeA);
  void pager.noteLiveList(['x'], new Set());
  void pager.noteLiveList([], new Set(['x']));
  void pager.noteLiveList(['x'], new Set());
  await byIds.gates.shift()();
  assert.equal(pane.archivedAt, null);
  await byIds.gates.shift()();
  assert.ok(pane.archivedAt, 'the newer answer archives it');
}

// A section hidden during a refresh stops after the running request and finishes when shown.
{
  const server = fakeServer([inA('old')]);
  server.pageSize = 1;
  let manual = false;
  const pages = gated(server.fetchPage);
  const { pager, chats, calls } = makePager({ fetchPage: (query) => (manual ? pages.call(query) : server.fetchPage(query)) });
  await pager.open('a', scopeA);
  server.rows = [...['n1', 'n2', 'n3'].map((id) => inA(id)), inA('old')];
  manual = true;
  const refreshing = pager.refreshOpen();
  pager.keepShown(new Set());
  await pages.gates.shift()();
  assert.equal(calls.length, 2, 'no page is read for a hidden section');
  await refreshing;
  manual = false;
  pager.view('a', scopeA, true);
  await settle();
  assert.deepEqual(idsOf(chats), ['n1', 'n2', 'n3', 'old']);
}

// Groups absent from the last render (another view) stop refreshing until shown again.
{
  const server = fakeServer([inA('old')]);
  const { pager, chats, calls } = makePager({ fetchPage: server.fetchPage });
  await pager.open('a', scopeA);
  pager.keepShown(new Set(['a']));
  await pager.refreshOpen();
  assert.equal(calls.length, 2);
  pager.keepShown(new Set(['all-chats']));
  server.rows = [inA('later'), ...server.rows];
  await pager.refreshOpen();
  assert.equal(calls.length, 2);
  pager.view('a', scopeA, true);
  await settle();
  assert.ok(chats.some((chat) => chat.id === 'later'));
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

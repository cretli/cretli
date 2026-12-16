import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  __clearChatListUpdateClientsForTest,
  broadcastSidebarLayout,
  subscribeChatListUpdates,
} from '../lib/chat-list-updates.js';
import {
  SIDEBAR_PREFS_FIELDS,
  loadSidebarLayout,
  patchSidebarLayout,
  sanitizeSidebarPrefs,
} from '../lib/persist/sidebar-layout.js';
import { registerSidebarLayoutRoutes } from '../lib/routes/sidebar-layout-routes.js';
import {
  __resetSidebarLayoutSyncForTest,
  applyRemoteSidebarLayout,
  buildSidebarPrefsUpload,
  configureSidebarLayoutSync,
  flushSidebarLayoutSync,
  hydrateSidebarLayout,
  publishSidebarLayout,
} from '../app_front/features/sidebar/sidebarLayoutSync.js';
import {
  SIDEBAR_PREFS_MIGRATED_KEY,
  SIDEBAR_PREFS_REGISTRY,
  __resetSidebarPrefsSyncForTest,
  applySidebarPrefs,
  initSidebarPrefsSync,
  publishSidebarPref,
  readLocalSidebarPrefs,
  refreshOpenDecisionStacks,
} from '../app_front/features/sidebar/sidebarPrefsSync.js';
import { SIDEBAR_SORT_MODE_KEY, SIDEBAR_FAVORITES_FIRST_KEY, SIDEBAR_ONLY_FAVORITES_KEY } from '../app_front/features/sidebar/sidebarListSort.js';
import {
  SIDEBAR_HIDE_ARCHIVE_KEY,
  SIDEBAR_ONLY_ACTIVE_WORKSPACE_KEY,
  SIDEBAR_ONLY_LIVE_CHATS_KEY,
  SIDEBAR_ONLY_WORKTREE_KEY,
  SIDEBAR_RECENT_USE_WINDOW_KEY,
} from '../app_front/features/sidebar/sidebarOnlyActiveFilter.js';
import { SIDEBAR_HIDE_WATCHER_CHATS_KEY } from '../app_front/features/sidebar/sidebarWatcherChat.js';
import { SIDEBAR_HIDE_DELEGATION_SUBCHATS_KEY, SIDEBAR_HIDE_SUBAGENTS_KEY } from '../app_front/features/sidebar/sidebarHideSubagents.js';
import {
  SIDEBAR_GROUP_BY_WORKSPACE_KEY,
  SIDEBAR_HIDDEN_WORKSPACES_KEY,
  SIDEBAR_PIN_ACTIVE_WORKSPACE_KEY,
  SIDEBAR_WATCHER_SHOW_ALL_KEY,
} from '../app_front/features/sidebar/state/sidebarPersistence.js';
import { DECISION_SORT_MODE_KEY } from '../app_front/features/decisions/decisionLogic.js';
import { DECISION_VIEW_MODE_KEY } from '../app_front/features/decisions/decisionDeckModel.js';

function layoutFile() {
  return path.join(mkdtempSync(path.join(os.tmpdir(), 'cr-sidebar-prefs-')), 'sidebar-layout.json');
}

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    get length() { return map.size; },
    key: (index) => [...map.keys()][index] ?? null,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: (key) => { map.delete(key); },
    map,
  };
}

function socket() {
  const messages = [];
  return Object.assign(new EventEmitter(), {
    readyState: 1,
    bufferedAmount: 0,
    messages,
    send: (payload) => messages.push(JSON.parse(payload)),
  });
}

/** Immediate-timer sync harness; returns the PATCH bodies the client sent. */
function setupClient(storage, { serverResponse } = {}) {
  __resetSidebarLayoutSyncForTest();
  __resetSidebarPrefsSyncForTest();
  const patches = [];
  const notified = [];
  /** @type {Array<() => void>} */
  const timers = [];
  configureSidebarLayoutSync({
    apply: () => {},
    readLocal: () => ({}),
    patchLayout: async (body) => {
      patches.push(body);
      return serverResponse ? serverResponse(body) : { ok: true, updatedAt: '2026-12-05T10:00:00.000Z', ...body };
    },
    setTimeoutFn: (fn) => {
      timers.push(fn);
      return timers.length;
    },
    clearTimeoutFn: () => {},
  });
  initSidebarPrefsSync({ storage, notify: (changes) => notified.push(changes) });
  return { patches, notified, timers };
}

// --- Server ---------------------------------------------------------------

test('sanitizeSidebarPrefs keeps whitelisted keys with valid types only', () => {
  const prefs = sanitizeSidebarPrefs({
    sortMode: 'title',
    favoritesFirst: false,
    hideArchive: 'yes',
    recentUseWindowMin: 30,
    sidebarContent: 'nope',
    decisionsViewMode: 'deck',
    hiddenWorkspaces: [' /a/b/ ', '/a/b', 7, '', 'C:\\w\\'],
    sidebarWidth: 400,
    unknownKey: true,
  });
  assert.deepEqual(prefs, {
    sortMode: 'title',
    favoritesFirst: false,
    recentUseWindowMin: 30,
    decisionsViewMode: 'deck',
    hiddenWorkspaces: ['/a/b', 'C:/w'],
  });
});

test('per-device settings are not part of the server whitelist', () => {
  for (const key of ['sidebarWidth', 'sidebarOpen', 'sidebarCollapsed', 'sidebarPinned', 'filesPreviewHeight', 'filesPreviewFontScale']) {
    assert.equal(Object.prototype.hasOwnProperty.call(SIDEBAR_PREFS_FIELDS, key), false, key);
  }
});

test('int prefs outside the range and non-integers are dropped', () => {
  assert.deepEqual(sanitizeSidebarPrefs({ recentUseWindowMin: 0 }), {});
  assert.deepEqual(sanitizeSidebarPrefs({ recentUseWindowMin: 99999 }), {});
  assert.deepEqual(sanitizeSidebarPrefs({ recentUseWindowMin: 1.5 }), {});
  assert.deepEqual(sanitizeSidebarPrefs({ recentUseWindowMin: '30' }), {});
});

test('list prefs are capped at the field limit and skip over-long items', () => {
  const many = Array.from({ length: 700 }, (_, i) => `/w/${i}`);
  const prefs = sanitizeSidebarPrefs({ todoWsCollapsed: [`/${'x'.repeat(2000)}`, ...many] });
  assert.equal(prefs.todoWsCollapsed.length, 500);
  assert.equal(prefs.todoWsCollapsed[0], '/w/0');
});

test('patchSidebarLayout merges prefs per key and keeps lists', () => {
  const filePath = layoutFile();
  patchSidebarLayout({ chatOrder: ['c1'], prefs: { sortMode: 'title', hideArchive: true } }, filePath);
  const second = patchSidebarLayout({ prefs: { hideArchive: false, onlyFavorites: true } }, filePath);
  assert.equal(second.ok, true);
  assert.equal(second.changed, true);
  assert.deepEqual(second.layout.prefs, { sortMode: 'title', hideArchive: false, onlyFavorites: true });
  assert.deepEqual(second.layout.chatOrder, ['c1']);
  assert.deepEqual(loadSidebarLayout(filePath).prefs, { sortMode: 'title', hideArchive: false, onlyFavorites: true });
});

test('patchSidebarLayout drops unknown keys and bad types without corrupting the file', () => {
  const filePath = layoutFile();
  patchSidebarLayout({ prefs: { sortMode: 'updated' } }, filePath);
  const result = patchSidebarLayout({ prefs: { sortMode: 42, evil: { a: 1 }, __proto__: { x: 1 } } }, filePath);
  assert.equal(result.ok, true);
  assert.equal(result.changed, false);
  assert.deepEqual(loadSidebarLayout(filePath).prefs, { sortMode: 'updated' });
  const stored = JSON.parse(readFileSync(filePath, 'utf8'));
  assert.deepEqual(stored.prefs, { sortMode: 'updated' });
});

test('patchSidebarLayout rejects a non-object prefs without writing', () => {
  const filePath = layoutFile();
  patchSidebarLayout({ prefs: { hideArchive: true } }, filePath);
  for (const prefs of [null, 'x', ['hideArchive'], 3]) {
    const rejected = patchSidebarLayout({ prefs }, filePath);
    assert.equal(rejected.ok, false);
  }
  // A bad list field next to valid prefs rejects the whole patch.
  assert.equal(patchSidebarLayout({ chatOrder: 'a', prefs: { hideArchive: false } }, filePath).ok, false);
  assert.deepEqual(loadSidebarLayout(filePath).prefs, { hideArchive: true });
});

test('loadSidebarLayout sanitizes a hand-edited prefs object', () => {
  const filePath = layoutFile();
  writeFileSync(filePath, JSON.stringify({ chatOrder: ['a'], prefs: { sortMode: 'bogus', hideArchive: true, x: 1 } }));
  const layout = loadSidebarLayout(filePath);
  assert.deepEqual(layout.prefs, { hideArchive: true });
  writeFileSync(filePath, JSON.stringify({ chatOrder: ['a'], prefs: ['bad'] }));
  assert.deepEqual(loadSidebarLayout(filePath).prefs, {});
});

test('broadcastSidebarLayout carries prefs', () => {
  __clearChatListUpdateClientsForTest();
  const viewer = socket();
  subscribeChatListUpdates(viewer);
  broadcastSidebarLayout({ updatedAt: 'x', chatOrder: [], prefs: { sortMode: 'title' } });
  assert.deepEqual(viewer.messages.at(-1).prefs, { sortMode: 'title' });
  broadcastSidebarLayout({ updatedAt: 'x' });
  assert.deepEqual(viewer.messages.at(-1).prefs, {});
  __clearChatListUpdateClientsForTest();
});

test('GET and PATCH /api/sidebar-layout expose prefs and broadcast only on change', () => {
  __clearChatListUpdateClientsForTest();
  const viewer = socket();
  subscribeChatListUpdates(viewer);
  /** @type {Record<string, Function>} */
  const handlers = {};
  registerSidebarLayoutRoutes({
    get(route, handler) { handlers[`GET ${route}`] = handler; },
    patch(route, handler) { handlers[`PATCH ${route}`] = handler; },
  });
  const call = (key, body) => {
    let status = 0;
    let payload = null;
    handlers[key]({ body }, {
      status(code) { status = code; return this; },
      json(value) { payload = value; },
    });
    return { status, payload };
  };
  const first = call('PATCH /api/sidebar-layout', { prefs: { decisionsSortMode: 'oldest' } });
  assert.equal(first.status, 0);
  assert.equal(first.payload.prefs.decisionsSortMode, 'oldest');
  assert.equal(viewer.messages.at(-1).prefs.decisionsSortMode, 'oldest');
  const count = viewer.messages.length;
  call('PATCH /api/sidebar-layout', { prefs: { decisionsSortMode: 'oldest' } });
  assert.equal(viewer.messages.length, count, 'no broadcast when nothing changed');
  assert.equal(call('PATCH /api/sidebar-layout', { prefs: 'bad' }).status, 400);
  assert.equal(call('GET /api/sidebar-layout').payload.prefs.decisionsSortMode, 'oldest');
  __clearChatListUpdateClientsForTest();
});

// --- Front ----------------------------------------------------------------

test('registry storage keys match the keys the getters read', () => {
  const byKey = Object.fromEntries(SIDEBAR_PREFS_REGISTRY.map((entry) => [entry.key, entry.storageKey]));
  assert.equal(byKey.sortMode, SIDEBAR_SORT_MODE_KEY);
  assert.equal(byKey.favoritesFirst, SIDEBAR_FAVORITES_FIRST_KEY);
  assert.equal(byKey.onlyFavorites, SIDEBAR_ONLY_FAVORITES_KEY);
  assert.equal(byKey.onlyLiveChats, SIDEBAR_ONLY_LIVE_CHATS_KEY);
  assert.equal(byKey.onlyWorktree, SIDEBAR_ONLY_WORKTREE_KEY);
  assert.equal(byKey.onlyActiveWorkspace, SIDEBAR_ONLY_ACTIVE_WORKSPACE_KEY);
  assert.equal(byKey.recentUseWindowMin, SIDEBAR_RECENT_USE_WINDOW_KEY);
  assert.equal(byKey.hideArchive, SIDEBAR_HIDE_ARCHIVE_KEY);
  assert.equal(byKey.hideWatcherChats, SIDEBAR_HIDE_WATCHER_CHATS_KEY);
  assert.equal(byKey.hideSubagents, SIDEBAR_HIDE_SUBAGENTS_KEY);
  assert.equal(byKey.hideDelegationSubchats, SIDEBAR_HIDE_DELEGATION_SUBCHATS_KEY);
  assert.equal(byKey.groupByWorkspace, SIDEBAR_GROUP_BY_WORKSPACE_KEY);
  assert.equal(byKey.hiddenWorkspaces, SIDEBAR_HIDDEN_WORKSPACES_KEY);
  assert.equal(byKey.pinActiveWorkspace, SIDEBAR_PIN_ACTIVE_WORKSPACE_KEY);
  assert.equal(byKey.watcherShowAll, SIDEBAR_WATCHER_SHOW_ALL_KEY);
  assert.equal(byKey.decisionsSortMode, DECISION_SORT_MODE_KEY);
  assert.equal(byKey.decisionsViewMode, DECISION_VIEW_MODE_KEY);
  // Every front key is accepted by the server whitelist and vice versa.
  assert.deepEqual(
    SIDEBAR_PREFS_REGISTRY.map((entry) => entry.key).sort(),
    Object.keys(SIDEBAR_PREFS_FIELDS).sort(),
  );
  for (const storageKey of ['cretli-sidebar-width', 'cretli-sidebar-open', 'cretli-sidebar-collapsed', 'cretli-sidebar-pinned', 'cretli-files-preview-height', 'cretli-files-preview-font-scale']) {
    assert.equal(SIDEBAR_PREFS_REGISTRY.some((entry) => entry.storageKey === storageKey), false, storageKey);
  }
});

test('readLocalSidebarPrefs decodes stored strings and skips invalid ones', () => {
  const storage = memoryStorage({
    'cretli-sidebar-sort-mode': 'title',
    'cretli-sidebar-hide-archive': '1',
    'cretli-sidebar-favorites-first': '0',
    'cretli-sidebar-recent-use-window-min': '60',
    'cretli-sidebar-hidden-workspaces': JSON.stringify(['/a/', '/b']),
    'cretli-sidebar-content': 'bogus',
    'cretli-todo-ws-collapsed': '{not json',
    'cretli-sidebar-width': '320',
  });
  assert.deepEqual(readLocalSidebarPrefs(storage), {
    sortMode: 'title',
    hideArchive: true,
    favoritesFirst: false,
    recentUseWindowMin: 60,
    hiddenWorkspaces: ['/a', '/b'],
  });
});

test('publishSidebarPref is a no-op until sync is armed', () => {
  __resetSidebarLayoutSyncForTest();
  __resetSidebarPrefsSyncForTest();
  assert.equal(publishSidebarPref('hideArchive'), false);
});

test('publishSidebarPref queues the local value on the shared layout PATCH', async () => {
  const storage = memoryStorage({ 'cretli-sidebar-hide-archive': '1', 'cretli-sidebar-sort-mode': 'updated' });
  const { patches } = setupClient(storage);
  assert.equal(publishSidebarPref('hideArchive'), true);
  assert.equal(publishSidebarPref('sortMode'), true);
  publishSidebarLayout({ chatOrder: ['c1'] });
  assert.equal(publishSidebarPref('unknownKey'), false);
  await flushSidebarLayoutSync();
  assert.deepEqual(patches, [{ chatOrder: ['c1'], prefs: { hideArchive: true, sortMode: 'updated' } }]);
  __resetSidebarLayoutSyncForTest();
  __resetSidebarPrefsSyncForTest();
});

test('a failed PATCH keeps queued prefs merged with newer local changes', async () => {
  const storage = memoryStorage({ 'cretli-sidebar-hide-archive': '1' });
  let fail = true;
  const { patches } = setupClient(storage, {
    serverResponse: (body) => (fail ? { ok: false } : { ok: true, updatedAt: 'z', ...body }),
  });
  publishSidebarPref('hideArchive');
  await flushSidebarLayoutSync();
  storage.setItem('cretli-sidebar-sort-mode', 'title');
  publishSidebarPref('sortMode');
  fail = false;
  await flushSidebarLayoutSync();
  assert.deepEqual(patches.at(-1), { prefs: { hideArchive: true, sortMode: 'title' } });
  __resetSidebarLayoutSyncForTest();
  __resetSidebarPrefsSyncForTest();
});

test('a remote frame writes localStorage, notifies once and never echoes', async () => {
  const storage = memoryStorage({ 'cretli-sidebar-hide-archive': '0', 'cretli-sidebar-view-mode': 'all' });
  const { patches, notified } = setupClient(storage);
  // A listener that reacts like a setter would: it must not publish during the apply.
  const echoed = [];
  initSidebarPrefsSync({
    storage,
    notify: (changes) => {
      notified.push(changes);
      echoed.push(publishSidebarPref('hideArchive'));
    },
  });
  applyRemoteSidebarLayout({
    type: 'sidebarLayout',
    updatedAt: '2026-12-05T11:00:00.000Z',
    prefs: { hideArchive: true, groupByWorkspace: true, decisionsViewMode: 'deck', bogus: 1, sortMode: 7 },
  });
  await flushSidebarLayoutSync();
  assert.equal(storage.getItem('cretli-sidebar-hide-archive'), '1');
  assert.equal(storage.getItem('cretli-sidebar-group-by-workspace'), '1');
  assert.equal(storage.getItem('cretli-sidebar-view-mode'), 'workspaces');
  assert.equal(storage.getItem('cretli-decisions-view-mode'), 'deck');
  assert.equal(storage.getItem('cretli-sidebar-sort-mode'), null);
  assert.equal(notified.length, 1);
  assert.deepEqual(notified[0].map((change) => change.key), ['groupByWorkspace', 'viewMode', 'hideArchive', 'decisionsViewMode']);
  assert.deepEqual(echoed, [false]);
  assert.deepEqual(patches, []);
  // The same frame again changes nothing and notifies nothing.
  applyRemoteSidebarLayout({ type: 'sidebarLayout', updatedAt: '2026-12-05T11:00:00.000Z', prefs: { hideArchive: true } });
  assert.equal(notified.length, 1);
  __resetSidebarLayoutSyncForTest();
  __resetSidebarPrefsSyncForTest();
});

test('the Agents tab survives a remote group-by-workspace change', () => {
  const storage = memoryStorage({ 'cretli-sidebar-view-mode': 'agents' });
  setupClient(storage);
  applySidebarPrefs({ groupByWorkspace: false });
  assert.equal(storage.getItem('cretli-sidebar-view-mode'), 'agents');
  assert.equal(storage.getItem('cretli-sidebar-group-by-workspace'), '0');
  __resetSidebarLayoutSyncForTest();
  __resetSidebarPrefsSyncForTest();
});

test('a pending local change wins over a remote frame', async () => {
  const storage = memoryStorage({ 'cretli-sidebar-hide-archive': '1' });
  const { patches } = setupClient(storage);
  publishSidebarPref('hideArchive');
  applyRemoteSidebarLayout({
    type: 'sidebarLayout',
    updatedAt: '2026-12-05T11:00:00.000Z',
    prefs: { hideArchive: false, onlyFavorites: true },
  });
  assert.equal(storage.getItem('cretli-sidebar-hide-archive'), '1');
  assert.equal(storage.getItem('cretli-sidebar-only-favorites'), '1');
  await flushSidebarLayoutSync();
  assert.deepEqual(patches, [{ prefs: { hideArchive: true } }]);
  __resetSidebarLayoutSyncForTest();
  __resetSidebarPrefsSyncForTest();
});

test('buildSidebarPrefsUpload sends only keys the server lacks, once', () => {
  assert.deepEqual(
    buildSidebarPrefsUpload({ sortMode: 'title' }, { sortMode: 'opened', hideArchive: true }, false),
    { hideArchive: true },
  );
  assert.equal(buildSidebarPrefsUpload({}, { hideArchive: true }, true), null);
  assert.equal(buildSidebarPrefsUpload({ hideArchive: false }, { hideArchive: true }, false), null);
});

test('hydrate: the first device pushes local prefs when the server has none', async () => {
  const storage = memoryStorage({ 'cretli-sidebar-hide-archive': '1', 'cretli-sidebar-sort-mode': 'title' });
  const { patches } = setupClient(storage);
  configureSidebarLayoutSync({
    apply: () => {},
    readLocal: () => ({}),
    getLayout: async () => ({ ok: true, updatedAt: '', prefs: {} }),
  });
  await hydrateSidebarLayout();
  assert.deepEqual(patches, [{ prefs: { sortMode: 'title', hideArchive: true } }]);
  assert.equal(storage.getItem(SIDEBAR_PREFS_MIGRATED_KEY), '1');
  // Already migrated: a later hydrate uploads nothing and the server wins.
  configureSidebarLayoutSync({
    apply: () => {},
    readLocal: () => ({}),
    getLayout: async () => ({ ok: true, updatedAt: 'later', prefs: { hideArchive: false } }),
  });
  await hydrateSidebarLayout();
  assert.equal(patches.length, 1);
  assert.equal(storage.getItem('cretli-sidebar-hide-archive'), '0');
  __resetSidebarLayoutSyncForTest();
  __resetSidebarPrefsSyncForTest();
});

test('hydrate: a second device takes the server prefs instead of uploading them', async () => {
  const storage = memoryStorage({ 'cretli-sidebar-hide-archive': '0' });
  const { patches, notified } = setupClient(storage);
  configureSidebarLayoutSync({
    apply: () => {},
    readLocal: () => ({}),
    getLayout: async () => ({ ok: true, updatedAt: 'u', prefs: { hideArchive: true, sortMode: 'opened' } }),
  });
  await hydrateSidebarLayout();
  assert.deepEqual(patches, []);
  assert.equal(storage.getItem('cretli-sidebar-hide-archive'), '1');
  assert.equal(storage.getItem('cretli-sidebar-sort-mode'), 'opened');
  assert.equal(notified.length, 1);
  assert.equal(storage.getItem(SIDEBAR_PREFS_MIGRATED_KEY), '1');
  __resetSidebarLayoutSyncForTest();
  __resetSidebarPrefsSyncForTest();
});

test('remote decisions sort / view mode is pushed into open cr-decision-stack elements', () => {
  const stacks = [{ sortMode: 'priority', viewMode: 'list' }, { sortMode: 'priority', viewMode: 'list' }];
  const selectors = [];
  const root = { querySelectorAll: (selector) => { selectors.push(selector); return stacks; } };
  assert.equal(refreshOpenDecisionStacks([{ key: 'decisionsSortMode', newValue: 'oldest' }], root), 2);
  assert.deepEqual(selectors, ['cr-decision-stack']);
  assert.deepEqual(stacks, [{ sortMode: 'oldest', viewMode: 'list' }, { sortMode: 'oldest', viewMode: 'list' }]);
  assert.equal(refreshOpenDecisionStacks([{ key: 'decisionsViewMode', newValue: 'deck' }], root), 2);
  assert.equal(stacks[0].viewMode, 'deck');
  assert.equal(stacks[0].sortMode, 'oldest');
  // Unrelated changes do not touch the DOM; a missing document is a no-op.
  assert.equal(refreshOpenDecisionStacks([{ key: 'hideArchive', newValue: '1' }], root), 0);
  assert.equal(selectors.length, 2);
  assert.equal(refreshOpenDecisionStacks([{ key: 'decisionsSortMode', newValue: 'newest' }], null), 0);
  assert.equal(refreshOpenDecisionStacks([{ key: 'decisionsSortMode', newValue: 'newest' }]), 0);
});

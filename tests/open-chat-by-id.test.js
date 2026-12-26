import test from 'node:test';
import assert from 'node:assert/strict';

import { createChatByIdOpener, createRouteChatOpener, createWidgetHostChatOpener } from '../app_front/features/chat/openChatById.js';

function setup({ live = [], archive = [], liveOnServer = [], staleLoads = 0 } = {}) {
  const state = { chats: live.map((id) => ({ id })), active: 'current', missing: [], catalog: [], liveLoads: 0, offline: false };
  const open = createChatByIdOpener({
    getChats: () => state.chats,
    getActiveChatId: () => state.active,
    adoptArchived: (id) => {
      if (!state.catalog.includes(id)) return null;
      state.chats.push({ id });
      return { id };
    },
    loadById: async (id) => {
      if (state.offline) throw new Error('offline');
      if (archive.includes(id)) state.chats.push({ id });
      return archive.includes(id) || liveOnServer.includes(id) ? 'found' : 'missing';
    },
    loadLiveChats: async (...args) => {
      assert.equal(args.length, 0, 'the live load gets no chat to select');
      state.liveLoads += 1;
      if (state.liveLoads <= staleLoads) return;
      for (const id of liveOnServer) state.chats.push({ id });
    },
    onMissing: (id) => state.missing.push(id),
  });
  const run = (id) => open(id, () => { state.active = id; });
  return { state, run };
}

test('a listed chat is selected synchronously', () => {
  const { state, run } = setup({ live: ['a'] });
  assert.equal(run('a'), true);
  assert.equal(state.active, 'a');
});

test('an archived chat is loaded and selected', async () => {
  const { state, run } = setup({ archive: ['old'] });
  assert.equal(await run('old'), true);
  assert.equal(state.active, 'old');
  assert.deepEqual(state.missing, []);
  assert.equal(state.liveLoads, 0, 'one read by id is enough');
});

test('a live chat absent from the list comes from the server list', async () => {
  const { state, run } = setup({ liveOnServer: ['new'] });
  assert.equal(await run('new'), true);
  assert.equal(state.active, 'new');
});

test('an unknown chat is reported and the view stays', async () => {
  const { state, run } = setup();
  assert.equal(await run('gone'), false);
  assert.equal(state.active, 'current');
  assert.deepEqual(state.missing, ['gone']);
  assert.equal(state.liveLoads, 0);
});

test('a failed read by id still tries the live list', async () => {
  const { state, run } = setup({ liveOnServer: ['new'] });
  state.offline = true;
  assert.equal(await run('new'), true);
  assert.equal(state.active, 'new');
});

test('a slow load does not steal the view from a newer choice', async () => {
  const { state, run } = setup({ archive: ['old'] });
  const pending = run('old');
  state.active = 'other';
  assert.equal(await pending, false);
  assert.equal(state.active, 'other');
});

test('only the latest of two requests is selected', async () => {
  const { state, run } = setup({ archive: ['one', 'two'] });
  const first = run('one');
  const second = run('two');
  assert.equal(await first, false);
  assert.equal(await second, true);
  assert.equal(state.active, 'two');
});

function setupWidget({ archive = [], live = [] } = {}) {
  const state = { chats: [], active: 'current', requested: null, selected: [], selections: 0, gates: {}, onHostLoad: () => {} };
  const pick = (id) => { state.active = id; state.selections += 1; };
  const opener = createWidgetHostChatOpener({
    isListed: (id) => state.chats.includes(id),
    getActiveChatId: () => state.active,
    getSelectionCount: () => state.selections,
    loadHostPageChats: async () => state.onHostLoad(),
    loadById: async (id) => {
      await state.gates[id];
      if (archive.includes(id)) state.chats.push(id);
      return archive.includes(id) || live.includes(id) ? 'found' : 'missing';
    },
    loadLiveChats: async () => { state.chats.push(...live); },
    select: (id) => { pick(id); state.selected.push(id); },
    getRequested: () => state.requested,
    clearRequested: () => { state.requested = null; },
  });
  const open = (id) => { state.requested = id; return opener.open(id); };
  return { state, open, pick, settle: (since = opener.decisionCount()) => opener.settleRequested(since), count: opener.decisionCount };
}

test('the widget opens archived and new live chats, and keeps the view for a missing one', async () => {
  const { state, open } = setupWidget({ archive: ['old'], live: ['new'] });
  await open('old');
  assert.equal(state.active, 'old');
  await open('new');
  assert.equal(state.active, 'new');
  await open('gone');
  assert.equal(state.active, 'new');
  assert.equal(state.requested, null);
});

test('a slow older widget request does not replace a newer choice', async () => {
  const { state, open, pick } = setupWidget({ archive: ['a', 'b'] });
  let release;
  state.gates.a = new Promise((resolve) => { release = resolve; });
  const first = open('a');
  await open('b');
  release();
  await first;
  assert.equal(state.active, 'b');
  assert.equal(state.requested, null);

  state.gates.a = new Promise((resolve) => { release = resolve; });
  state.chats = [];
  const again = open('a');
  pick('clicked');
  release();
  await again;
  assert.equal(state.active, 'clicked');
});

test('a page sync during a slow host request never selects a chat that is not in the list', async () => {
  const { state, open, settle } = setupWidget({ archive: ['old'] });
  let release;
  state.gates.gone = new Promise((resolve) => { release = resolve; });
  const opening = open('gone');
  let decided;
  const sync = settle().then((value) => { decided = value; });
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.equal(decided, undefined, 'the sync waits for the answer');
  assert.equal(state.active, 'current');
  release();
  await Promise.all([opening, sync]);
  assert.equal(decided, false, 'the sync may choose by the page now');
  assert.deepEqual(state.selected, []);
  assert.equal(state.requested, null);

  state.gates.old = new Promise((resolve) => { release = resolve; });
  const found = open('old');
  const secondSync = settle();
  release();
  await found;
  assert.equal(await secondSync, true, 'the sync leaves the requested chat on screen');
  assert.deepEqual(state.selected, ['old']);
});

test('a page sync follows the newest of two host requests', async () => {
  const { state, open, settle } = setupWidget({ archive: ['b'] });
  const releases = {};
  for (const id of ['a', 'b']) state.gates[id] = new Promise((resolve) => { releases[id] = resolve; });
  const first = open('a');
  const sync = settle();
  const second = open('b');
  releases.a();
  await first;
  releases.b();
  await second;
  assert.equal(await sync, true);
  assert.deepEqual(state.selected, ['b']);
});

test('a newer host request that finishes first is kept by a sync still waiting for the older one', async () => {
  const { state, open, settle, count } = setupWidget({ archive: ['a', 'b'] });
  const releases = {};
  for (const id of ['a', 'b']) state.gates[id] = new Promise((resolve) => { releases[id] = resolve; });
  const first = open('a');
  const sync = settle();
  const second = open('b');
  releases.b();
  await second;
  releases.a();
  await first;
  assert.equal(await sync, true);
  assert.deepEqual(state.selected, ['b']);

  // A request that starts and ends while the sync loads its lists wins as well.
  const since = count();
  state.gates = {};
  await open('a');
  assert.equal(await settle(since), true);
  assert.equal(await settle(), false);
});

test('a chat restored at boot does not count as a choice made during the request', async () => {
  const { state, open } = setupWidget({ archive: ['old'] });
  state.active = null;
  state.onHostLoad = () => { state.active = 'restored'; };
  await open('old');
  assert.equal(state.active, 'old');
});

test('a chat opened while the first list still loads stays on screen', async () => {
  const { state, open, pick, settle, count } = setupWidget({ archive: ['old'] });
  state.chats = ['old', 'current'];
  for (const clicked of ['general', 'current']) {
    let release;
    state.onHostLoad = () => new Promise((resolve) => { release = resolve; });
    state.active = 'current';
    const since = count();
    const opening = open('old');
    pick(clicked);
    release();
    await opening;
    assert.equal(state.active, clicked);
    assert.equal(await settle(since), true, 'a page sync leaves that choice alone');
  }
  assert.deepEqual(state.selected, []);
});

test('a page sync does not open a listed chat before the running host request is decided', async () => {
  const { state, open, pick, settle, count } = setupWidget();
  state.chats = ['old', 'current'];
  for (const syncFirst of [true, false]) {
    let release;
    state.onHostLoad = () => new Promise((resolve) => { release = resolve; });
    state.active = 'current';
    const since = count();
    const opening = open('old');
    const early = syncFirst ? settle(since) : null;
    pick('clicked');
    const sync = early || settle(since);
    await new Promise((resolve) => { setImmediate(resolve); });
    assert.equal(state.active, 'clicked');
    release();
    await opening;
    assert.equal(await sync, true);
    assert.equal(state.active, 'clicked');
  }
  assert.deepEqual(state.selected, []);
});

test('page code that creates a chat lets a newer host request decide first', async () => {
  const { readFileSync } = await import('node:fs');
  const vm = await import('node:vm');
  const source = readFileSync(new URL('../app_front/features/chat/services/chatSelection.js', import.meta.url), 'utf8');
  const cut = (name, prefix = 'async function ') => {
    const start = source.indexOf(`${prefix}${name}(`);
    return source.slice(start, source.indexOf('\n}\n', start) + 2);
  };
  // `removed`: the general chat found earlier is deleted while the sync waits for a missing chat.
  for (const mode of ['general', 'create', 'click', 'removed']) {
    const widget = setupWidget({ archive: ['plus'] });
    let release;
    let created;
    const hostLoad = new Promise((resolve) => { release = resolve; });
    widget.state.onHostLoad = () => hostLoad;
    const context = vm.createContext({
      widgetHostChatOpener: { settleRequested: widget.settle, decisionCount: widget.count },
      resolveEmbedChatSelectionId: async () => (mode === 'create' ? { shouldCreate: true } : { noPinnedForPage: true }),
      readEmbedChatMode: () => 'general',
      setEmbedNoChatState: () => {},
      loadChatsFromServer: async () => {},
      findFirstUnpinnedChat: () => (mode === 'removed' ? { id: 'auto' } : null),
      getChatsForCurrentWorkspace: () => [],
      createEmbedChatRecordOnly: () => new Promise((resolve) => { created = () => { widget.state.chats.push('auto'); resolve({ id: 'auto' }); }; }),
      getChatsList: () => widget.state.chats.map((id) => ({ id })),
      consumePendingWidgetChatSelection: () => null,
      activeChat: () => widget.state.active,
      performSelectChat: widget.pick,
    });
    vm.runInContext(`${cut('applyEmbedChatSelection')}\n${cut('selectListedChat', 'function ')}\n${cut('openEmbedGeneralChat')}`, context);
    let opening = mode === 'removed' ? widget.open('gone') : null;
    const run = mode === 'click' ? context.openEmbedGeneralChat() : context.applyEmbedChatSelection([], widget.count());
    await new Promise((resolve) => { setImmediate(resolve); });
    opening ||= widget.open('plus');
    created?.();
    await new Promise((resolve) => { setImmediate(resolve); });
    release();
    await Promise.all([opening, run]);
    const expected = { click: 'auto', removed: 'current' }[mode] || 'plus';
    assert.equal(widget.state.active, expected, mode);
  }
});

test('a requested chat without a running search is looked up once and then given up', async () => {
  const { state, settle } = setupWidget({ live: ['new'] });
  state.requested = 'gone';
  assert.equal(await settle(), false);
  state.requested = 'new';
  assert.equal(await settle(), true);
  assert.deepEqual(state.selected, ['new']);
  assert.equal(await settle(), false);
});

test('the page sync selects only through the opener or a chat found in the list', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../app_front/features/chat/services/chatSelection.js', import.meta.url), 'utf8');
  const start = source.indexOf('export async function applyEmbedChatSelection');
  const block = source.slice(start, source.indexOf('\n}\n', start));
  assert.equal(block.match(/settleRequested\(since\)/g)?.length, 5);
  const resolver = source.slice(source.indexOf('export async function resolveEmbedChatSelectionId'), start);
  assert.doesNotMatch(resolver, /forcedEmbedChatId/, 'only the opener decides about the requested chat');
  assert.doesNotMatch(block, /performSelectChat\(forced/);
  assert.doesNotMatch(block, /preferChatId/);
  assert.doesNotMatch(block, /performSelectChat\(/, 'every choice goes through selectListedChat');
});

test('a live load that joined an older list request is followed by a newer one', async () => {
  const { state, run } = setup({ liveOnServer: ['new'], staleLoads: 1 });
  assert.equal(await run('new'), true);
  assert.equal(state.active, 'new');
  assert.deepEqual(state.missing, []);
  const never = setup({ liveOnServer: ['new'], staleLoads: 9 });
  assert.equal(await never.run('new'), false);
  assert.equal(never.state.liveLoads, 2, 'no endless loop');
});

test('link and widget loads never tell the list which chat to select', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../app_front/features/chat/services/chatSelection.js', import.meta.url), 'utf8');
  const start = source.indexOf('const loadNewestLiveChats');
  const block = source.slice(start, source.indexOf('const chatByIdOpener'));
  assert.ok(start > 0 && block.includes('createWidgetHostChatOpener'));
  assert.doesNotMatch(block, /preferChatId/);
});

function setupRoute({ live = [], archive = [], cached = [], failing = false, failingList = failing } = {}) {
  const state = { chats: [...cached], unconfirmed: new Set(cached), selected: [], active: null, userPicks: 0, requests: [], onList: () => {} };
  const open = createRouteChatOpener({
    isListed: (id) => state.chats.includes(id),
    adoptArchived: () => assert.fail('a found archive row may be deleted by now'),
    getUserSelectionCount: () => state.userPicks,
    isUnconfirmed: (id) => state.unconfirmed.has(id),
    getActiveChatId: () => state.active,
    loadList: async (...args) => {
      assert.deepEqual(args, [], 'the list load gets no preferred chat');
      state.requests.push('list');
      await Promise.resolve();
      if (failingList) throw new Error('offline');
      // The controller drops saved rows the live list does not contain and opens the last used chat.
      const kept = state.chats.filter((id) => !state.unconfirmed.has(id) || live.includes(id));
      state.chats = [...new Set([...kept, ...live])];
      state.unconfirmed.clear();
      if (!state.chats.includes(state.active)) state.active = 'last-used';
      await state.onList();
    },
    loadById: async (id) => {
      state.requests.push('by-id');
      if (failing) throw new Error('offline');
      if (archive.includes(id)) state.chats.push(id);
      return archive.includes(id) ? 'found' : 'missing';
    },
    loadLiveChats: async () => { state.requests.push('live'); },
    select: (id) => { state.active = id; state.selected.push(id); },
  });
  return { state, open };
}

test('an archived chat in the page address opens after the first list load opened the last used one', async () => {
  const { state, open } = setupRoute({ live: ['last-used'], archive: ['old'] });
  assert.equal(await open('old'), 'opened');
  assert.equal(state.active, 'old');
  assert.deepEqual(state.requests, ['list', 'by-id']);
  assert.equal(await open('last-used'), 'opened');
  assert.deepEqual(state.requests, ['list', 'by-id'], 'a listed chat needs no request');
});

test('the page address reports only a chat the server does not know as missing', async () => {
  const gone = setupRoute({ live: ['last-used'] });
  assert.equal(await gone.open('gone'), 'missing');
  assert.equal(gone.state.active, 'last-used');
  const offline = setupRoute({ live: ['last-used'], failing: true });
  assert.equal(await offline.open('old'), 'skipped');
});

test('a chat picked by hand or a newer address wins over a slower restore', async () => {
  const { state, open } = setupRoute({ archive: ['old', 'newer'] });
  state.onList = () => { state.userPicks += 1; state.active = 'picked'; };
  assert.equal(await open('old'), 'skipped');
  assert.equal(state.active, 'picked');
  state.onList = () => {};
  state.chats = [];
  const [first, second] = await Promise.all([open('old'), open('newer')]);
  assert.deepEqual([first, second], ['skipped', 'opened']);
  assert.equal(state.active, 'newer');
});

test('a reload shows the archived chat from the saved list and keeps it once the live list drops it', async () => {
  const { state, open } = setupRoute({ live: ['last-used'], archive: ['old'], cached: ['old'] });
  const opening = open('old');
  assert.equal(state.active, 'old', 'shown before any request');
  assert.equal(await opening, 'opened');
  assert.equal(state.active, 'old');
  assert.deepEqual(state.requests, ['list', 'by-id']);

  const live = setupRoute({ live: ['last-used', 'mine'], cached: ['mine'] });
  assert.equal(await live.open('mine'), 'opened');
  assert.deepEqual(live.state.selected, ['mine'], 'a confirmed chat is not opened twice');
  assert.deepEqual(live.state.requests, ['list']);

  const offline = setupRoute({ cached: ['old'], failing: true });
  assert.equal(await offline.open('old'), 'opened');
  assert.deepEqual(offline.state.selected, ['old']);

  const deleted = setupRoute({ cached: ['gone'], failingList: true });
  assert.equal(await deleted.open('gone'), 'missing', 'a failed list load does not hide a deleted chat');
});

test('a chat created while the restore waits stays on screen', async () => {
  const { readFileSync } = await import('node:fs');
  const vm = await import('node:vm');
  const source = readFileSync(new URL('../app_front/features/chat/services/chatCreation.js', import.meta.url), 'utf8');
  assert.match(source, /import \{[^}]*\bchatRuntime\b[^}]*\} from '\.\.\/state\/chatRuntimeState\.js'/);
  const start = source.indexOf('function selectNewlyCreatedChat');
  const { state, open } = setupRoute({ live: ['last-used'], archive: ['old'] });
  const context = vm.createContext({
    chatShell: {},
    chatRuntime: { get userSelectionCount() { return state.userPicks; }, set userSelectionCount(value) { state.userPicks = value; } },
    releaseViewContextRouteTarget: () => {},
    performSelectChat: (id) => { state.active = id; },
  });
  vm.runInContext(source.slice(start, source.indexOf('\n}\n', start) + 2), context);
  state.onList = () => context.selectNewlyCreatedChat('created');
  assert.equal(await open('old'), 'skipped');
  assert.equal(state.active, 'created');
});

test('a restore does not select a chat after the address moved on, also to a view with its own opener', async () => {
  const { state, open } = setupRoute({ live: ['last-used'], archive: ['old'] });
  let current = true;
  state.onList = () => { current = false; state.active = 'subagent-parent'; };
  assert.equal(await open('old', () => current), 'skipped');
  assert.equal(state.active, 'subagent-parent');
  assert.deepEqual(state.requests, ['list']);
});

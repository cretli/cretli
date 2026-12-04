import test from 'node:test';
import assert from 'node:assert/strict';
import { createSidebarView } from '../app_front/features/sidebar/sidebarView.js';
import { writeChatOrder } from '../app_front/features/sidebar/sidebarChatOrder.js';

/**
 * The structural render signature decides whether `render()` rebuilds the whole
 * `.sidebar-body`. Per leaf 00df6141 the status tone/state and the active-chat
 * marker must NOT be part of it (they are applied by a targeted row patch), while
 * title / parent / archive / order MUST be.
 *
 * These run the real `createSidebarView` closure under Node with a fake
 * localStorage and injected deps, and call the exposed `renderSignature()` seam.
 */

function installLocalStorageStub() {
  const map = new Map();
  globalThis.localStorage = {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
  return map;
}

function makeView(state) {
  return createSidebarView({
    getWorkspaces: () => [{ name: 'WS', workspaceFile: '/w' }],
    getActiveWorkspaceFile: () => '/w',
    getActiveWorkspaceFolder: () => '/f',
    getActiveChatId: () => state.activeId,
    getArchivedCounts: () => ({}),
    getChats: () => state.chats,
    chatFavorites: { isFavorite: () => false },
    resolveChatState: (chat) => (chat && chat.id === state.activeId ? 'active' : 'idle'),
    getTerminalStateMeta: (chat) => ({
      tone: (chat && state.tones[chat.id]) || 'idle',
      label: (chat && state.labels[chat.id]) || 'Idle',
      status: chat && state.outcomes[chat.id] ? state.outcomes[chat.id] : '',
    }),
    escapeHtml: (value) => String(value ?? ''),
    canPinChatToUrl: () => false,
    selectChat: () => {},
    switchWorkspace: () => Promise.resolve(true),
  });
}

function baseState() {
  return {
    activeId: 'c1',
    chats: [
      { id: 'c1', title: 'Alpha', workspaceFile: '/w', workspaceFolder: '/f' },
      { id: 'c2', title: 'Beta', workspaceFile: '/w', workspaceFolder: '/f' },
    ],
    tones: { c1: 'active', c2: 'idle' },
    labels: { c1: 'Working', c2: 'Idle' },
    outcomes: {},
  };
}

test('status tone change does NOT change the structural signature', () => {
  installLocalStorageStub();
  const state = baseState();
  const view = makeView(state);
  const before = view.renderSignature();
  state.tones.c2 = 'attention';
  state.labels.c2 = 'Needs action';
  const after = view.renderSignature();
  assert.equal(after, before, 'a per-row status tone/label must not rebuild the list');
});

test('settled outcome change does NOT change the structural signature', () => {
  installLocalStorageStub();
  const state = baseState();
  const view = makeView(state);
  const before = view.renderSignature();
  state.tones.c2 = 'attention';
  state.outcomes.c2 = 'completed';
  const after = view.renderSignature();
  assert.equal(after, before);
});

test('switching the active chat does NOT change the structural signature', () => {
  installLocalStorageStub();
  const state = baseState();
  const view = makeView(state);
  const before = view.renderSignature();
  state.activeId = 'c2';
  const after = view.renderSignature();
  assert.equal(after, before, 'active chat is applied by a targeted row/class patch');
});

test('title change DOES change the structural signature', () => {
  installLocalStorageStub();
  const state = baseState();
  const view = makeView(state);
  const before = view.renderSignature();
  state.chats[1].title = 'Beta renamed';
  const after = view.renderSignature();
  assert.notEqual(after, before);
});

test('fork-parent change DOES change the structural signature', () => {
  installLocalStorageStub();
  const state = baseState();
  const view = makeView(state);
  const before = view.renderSignature();
  state.chats[1].forkParentChatId = 'c1';
  const after = view.renderSignature();
  assert.notEqual(after, before);
});

test('archiving a chat DOES change the structural signature', () => {
  installLocalStorageStub();
  const state = baseState();
  const view = makeView(state);
  const before = view.renderSignature();
  state.chats[1].archivedAt = '2026-10-05T00:00:00.000Z';
  const after = view.renderSignature();
  assert.notEqual(after, before);
});

test('chat order change DOES change the structural signature', () => {
  installLocalStorageStub();
  const state = baseState();
  const view = makeView(state);
  const before = view.renderSignature();
  writeChatOrder(['c2', 'c1']);
  const after = view.renderSignature();
  assert.notEqual(after, before);
});

test('skeleton signature ignores a title change but not a fork-parent change', () => {
  installLocalStorageStub();
  const state = baseState();
  const view = makeView(state);
  const before = view.renderSignature(null, true);
  state.chats[1].title = 'Beta renamed';
  assert.equal(view.renderSignature(null, true), before, 'row-only field keeps the skeleton');
  state.chats[1].forkParentChatId = 'c1';
  assert.notEqual(view.renderSignature(null, true), before, 'grouping change breaks the skeleton');
});

test('applyActiveChatOnly declines until a full pass has painted the list', () => {
  installLocalStorageStub();
  const state = baseState();
  const view = makeView(state);
  state.activeId = 'c2';
  assert.equal(view.applyActiveChatOnly(), false, 'no painted list yet: the caller must run render()');
});

test('setSidebarChatRowsActiveChatId updates every registered row payload', async () => {
  const pass = await import('../app_front/features/sidebar/sidebarChatRowPass.js');
  pass.__resetSidebarChatRowPassForTest();
  pass.beginSidebarChatRowPass();
  pass.registerSidebarChatRow('c1', { chat: {}, activeChatId: 'c1', opts: {}, deps: {} });
  pass.registerSidebarChatRow('c2', { chat: {}, activeChatId: 'c1', opts: {}, deps: {} });
  pass.endSidebarChatRowPass();
  pass.setSidebarChatRowsActiveChatId('c2');
  assert.equal(pass.getSidebarChatRowRegistration('c1').activeChatId, 'c2');
  assert.equal(pass.getSidebarChatRowRegistration('c2').activeChatId, 'c2');
  pass.__resetSidebarChatRowPassForTest();
});

test('hiding a workspace DOES change the structural signature', async () => {
  installLocalStorageStub();
  const { writeHiddenWorkspacesSet } = await import('../app_front/features/sidebar/state/sidebarPersistence.js');
  const state = baseState();
  const view = makeView(state);
  const before = view.renderSignature();
  writeHiddenWorkspacesSet(new Set(['/w']));
  const after = view.renderSignature();
  assert.notEqual(after, before);
});

test('scope flag and the shared sort order apply in every view', async () => {
  installLocalStorageStub();
  const { writeViewMode } = await import('../app_front/features/sidebar/state/sidebarPersistence.js');
  const { writeSidebarOnlyActiveWorkspaceFlag } = await import('../app_front/features/sidebar/sidebarOnlyActiveFilter.js');
  const { writeSidebarSortMode } = await import('../app_front/features/sidebar/sidebarListSort.js');
  const view = makeView(baseState());
  writeViewMode('all');
  const unscoped = view.renderSignature();
  writeSidebarOnlyActiveWorkspaceFlag(true);
  const before = view.renderSignature();
  assert.notEqual(before, unscoped);
  // One sort order serves every chat layout.
  writeSidebarSortMode('title');
  assert.notEqual(view.renderSignature(), before);
  for (const mode of ['workspaces', 'agents']) {
    writeViewMode(mode);
    const scoped = view.renderSignature();
    writeSidebarOnlyActiveWorkspaceFlag(false);
    assert.notEqual(view.renderSignature(), scoped);
    writeSidebarOnlyActiveWorkspaceFlag(true);
  }
  writeViewMode('workspaces');
});

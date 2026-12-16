import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeEffectiveUpdatedMsById,
  normalizeSidebarSortMode,
  sortChatsForSidebar,
  filterChatsToFavorites,
} from '../app_front/features/sidebar/sidebarListSort.js';

const chats = [
  { id: 'a', title: 'beta 10', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-03-01T00:00:00Z' },
  { id: 'b', title: 'Alpha', createdAt: '2026-02-01T00:00:00Z', updatedAt: '2026-02-02T00:00:00Z' },
  { id: 'c', title: 'beta 2', createdAt: '2026-01-15T00:00:00Z', updatedAt: '2026-01-16T00:00:00Z' },
];
const ids = (list) => list.map((c) => c.id).join('');

test('unknown sort mode falls back to created', () => {
  assert.equal(normalizeSidebarSortMode('nope'), 'created');
  assert.equal(normalizeSidebarSortMode('title'), 'title');
});

test('sort modes order the list and favorites lead', () => {
  assert.equal(ids(sortChatsForSidebar(chats, 'created')), 'bca');
  assert.equal(ids(sortChatsForSidebar(chats, 'updated')), 'abc');
  assert.equal(ids(sortChatsForSidebar(chats, 'title')), 'bca');
  assert.equal(ids(sortChatsForSidebar(chats, 'updated', (c) => c.id === 'c')), 'cab');
});

test('favorites filter keeps the open chat and fork ancestors', () => {
  const list = [
    { id: 'p', title: 'p' },
    { id: 'k', title: 'k', forkParentChatId: 'p' },
    { id: 'x', title: 'x' },
    { id: 'open', title: 'open' },
  ];
  const kept = filterChatsToFavorites(list, { isFavorite: (c) => c.id === 'k', activeChatId: 'open' });
  assert.deepEqual(kept.map((c) => c.id), ['p', 'k', 'open']);
});

test('active-use filter counts recently used chats, not only running ones', async () => {
  const { isChatInActiveUse } = await import('../app_front/features/sidebar/sidebarOnlyActiveFilter.js');
  const now = 10_000_000;
  const deps = (live, at) => ({ isLive: () => live, getActivityAt: () => at, now });
  assert.equal(isChatInActiveUse({}, deps(true, 0)), true);
  assert.equal(isChatInActiveUse({}, deps(false, now - 60_000)), true);
  assert.equal(isChatInActiveUse({}, deps(false, now - 3 * 3_600_000)), false);
  assert.equal(isChatInActiveUse({}, deps(false, 0)), false);
  // An unread finished result stays with no time limit; the window is configurable.
  assert.equal(isChatInActiveUse({}, { ...deps(false, now - 3 * 3_600_000), isUnread: () => true }), true);
  assert.equal(isChatInActiveUse({}, { ...deps(false, now - 3 * 3_600_000), isUnread: () => false }), false);
  assert.equal(isChatInActiveUse({}, { ...deps(false, now - 45 * 60_000), windowMs: 60 * 60_000 }), true);
  assert.equal(isChatInActiveUse({}, { ...deps(false, now - 45 * 60_000), windowMs: 30 * 60_000 }), false);
});

test('filters keep the open subchat, its cross-workspace parent and their workspaces', async () => {
  const f = await import('../app_front/features/sidebar/sidebarOnlyActiveFilter.js');
  const chats = [
    { id: 'parent', workspaceFolder: '/a' },
    { id: 'sub', workspaceFolder: '/b', forkParentChatId: 'parent' },
    { id: 'other', workspaceFolder: '/a' },
  ];
  const chain = f.collectActiveChatChain(chats, 'sub');
  assert.deepEqual([...chain].sort(), ['parent', 'sub']);
  const kept = f.filterChatsToLive(chats.filter((c) => c.workspaceFolder === '/a'), {
    isLive: () => false, activeChatId: 'sub', keepIds: chain,
  });
  assert.deepEqual(kept.map((c) => c.id), ['parent']);
  const ws = [{ sidebarKey: 'a', workspaceFolder: '/a' }, { sidebarKey: 'b', workspaceFolder: '/b' }, { sidebarKey: 'c', workspaceFolder: '/c' }];
  const out = f.filterWorkspacesByActiveWorkspace(ws, {
    enabled: true, searching: false, activeWorkspaceFolder: '/b',
    getPreferredWorkspaceFolder: () => '', keepWorkspace: (w) => w.sidebarKey === 'a',
  });
  assert.deepEqual(out.workspaces.map((w) => w.sidebarKey), ['a', 'b']);
});

test('updated order propagates live descendants only, across multiple levels and orphans', () => {
  const list = [
    { id: 'root', title: 'Z', createdAt: '2026-01-01' },
    { id: 'child', forkParentChatId: 'root', createdAt: '2026-01-02' },
    { id: 'grandchild', forkParentChatId: 'child', updatedAt: '2026-04-01' },
    { id: 'other', title: 'A', createdAt: '2026-02-01' },
    { id: 'archive', forkParentChatId: 'other', archivedAt: '2026-05-01', updatedAt: '2026-06-01' },
    { id: 'orphan', forkParentChatId: 'missing', createdAt: '2026-03-01' },
  ];
  const effective = computeEffectiveUpdatedMsById(list);
  assert.equal(effective.get('root'), Date.parse('2026-04-01'));
  assert.equal(effective.get('child'), effective.get('root'));
  assert.equal(effective.get('other'), Date.parse('2026-02-01'));
  assert.equal(effective.get('orphan'), Date.parse('2026-03-01'));
  const roots = list.filter(c => ['root', 'other'].includes(c.id));
  for (const mode of ['opened', 'created', 'title']) {
    const order = sortChatsForSidebar(list, mode).filter(c => roots.includes(c));
    assert.deepEqual(order.map(c => c.id), ['other', 'root']);
  }
  assert.deepEqual(sortChatsForSidebar(list, 'updated').filter(c => roots.includes(c)).map(c => c.id), ['root', 'other']);
});

test('updated order terminates on cycles and propagates their maximum', () => {
  const list = [
    { id: 'a', forkParentChatId: 'b', updatedAt: '2026-01-01' },
    { id: 'b', forkParentChatId: 'a', updatedAt: '2026-02-01' },
    { id: 'self', forkParentChatId: 'self', updatedAt: '2026-03-01' },
  ];
  const effective = computeEffectiveUpdatedMsById(list);
  assert.equal(effective.get('a'), Date.parse('2026-02-01'));
  assert.equal(effective.get('b'), effective.get('a'));
  assert.equal(sortChatsForSidebar(list, 'updated')[0].id, 'self');
});

test('updated order follows lastPromptAt and lastFinishedAt, ignoring lastSeenAt', () => {
  const list = [
    { id: 'seen', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z', lastSeenAt: '2026-05-01T00:00:00Z' },
    { id: 'prompted', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z', lastPromptAt: '2026-04-01T00:00:00Z' },
    { id: 'finished', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z', lastFinishedAt: '2026-03-01T00:00:00Z' },
    { id: 'meta', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-02-01T00:00:00Z' },
  ];
  assert.deepEqual(
    sortChatsForSidebar(list, 'updated').map((c) => c.id),
    ['prompted', 'finished', 'meta', 'seen'],
  );
});

test('updated order propagates descendant lastPromptAt to ancestors', () => {
  const list = [
    { id: 'parent', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
    { id: 'child', forkParentChatId: 'parent', createdAt: '2026-01-02T00:00:00Z', lastPromptAt: '2026-04-10T00:00:00Z' },
    { id: 'newer', createdAt: '2026-02-01T00:00:00Z', updatedAt: '2026-02-01T00:00:00Z' },
  ];
  const roots = sortChatsForSidebar(list, 'updated').filter((c) => !c.forkParentChatId);
  assert.deepEqual(roots.map((c) => c.id), ['parent', 'newer']);
});

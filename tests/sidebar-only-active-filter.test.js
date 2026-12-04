/**
 * Unit tests for the "active workspace only" sidebar filter (pure part).
 *
 * Covers the search suspension, the preferred-folder key (clones resolve their
 * own folder), the show-all fallback when the active folder is not in the
 * catalog and the pass-through when the filter is off.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  filterWorkspacesByActiveWorkspace,
  shouldShowArchiveSection,
  workspaceGroupFolder,
} from '../app_front/features/sidebar/sidebarOnlyActiveFilter.js';

const ACTIVE = '/home/me/projects/cretli';
const OTHER = '/home/me/projects/other';

/** Two groups: the active project and a sibling. */
function workspaces() {
  return [
    { sidebarKey: 'ws/cretli.code-workspace', workspaceFile: 'ws/cretli.code-workspace', workspaceDir: '/home/me/projects' },
    { sidebarKey: 'ws/other.code-workspace', workspaceFile: 'ws/other.code-workspace', workspaceDir: '/home/me/projects' },
  ];
}

const preferred = (sidebarKey) => (sidebarKey === 'ws/cretli.code-workspace' ? ACTIVE : OTHER);

test('filter keeps only the group whose resolved folder is the active one', () => {
  const result = filterWorkspacesByActiveWorkspace(workspaces(), {
    activeWorkspaceFolder: ACTIVE,
    searching: false,
    enabled: true,
    getPreferredWorkspaceFolder: preferred,
  });
  assert.equal(result.applied, true);
  assert.equal(result.fallback, false);
  assert.deepEqual(
    result.workspaces.map((workspace) => workspace.sidebarKey),
    ['ws/cretli.code-workspace'],
  );
});

test('filter is suspended while a search is active', () => {
  const result = filterWorkspacesByActiveWorkspace(workspaces(), {
    activeWorkspaceFolder: ACTIVE,
    searching: true,
    enabled: true,
    getPreferredWorkspaceFolder: preferred,
  });
  assert.equal(result.applied, false);
  assert.equal(result.workspaces.length, 2);
});

test('filter is off when the flag is disabled', () => {
  const result = filterWorkspacesByActiveWorkspace(workspaces(), {
    activeWorkspaceFolder: ACTIVE,
    searching: false,
    enabled: false,
    getPreferredWorkspaceFolder: preferred,
  });
  assert.equal(result.applied, false);
  assert.equal(result.workspaces.length, 2);
});

test('filter is suspended without an active workspace folder', () => {
  const result = filterWorkspacesByActiveWorkspace(workspaces(), {
    activeWorkspaceFolder: '',
    searching: false,
    enabled: true,
    getPreferredWorkspaceFolder: preferred,
  });
  assert.equal(result.applied, false);
  assert.equal(result.workspaces.length, 2);
});

test('a clone group resolves by its configured folder, not the shared file', () => {
  const rows = [
    { sidebarKey: 'ws/cretli.code-workspace', workspaceFile: 'ws/cretli.code-workspace', workspaceFolder: OTHER },
    { sidebarKey: 'ws/cretli.code-workspace::clone:acme', workspaceFile: 'ws/cretli.code-workspace', isClone: true },
  ];
  const preferredClone = (sidebarKey) => (
    sidebarKey.includes('::clone:') ? ACTIVE : OTHER
  );
  const result = filterWorkspacesByActiveWorkspace(rows, {
    activeWorkspaceFolder: ACTIVE,
    searching: false,
    enabled: true,
    getPreferredWorkspaceFolder: preferredClone,
  });
  assert.equal(result.applied, true);
  assert.deepEqual(result.workspaces.map((workspace) => workspace.sidebarKey), [
    'ws/cretli.code-workspace::clone:acme',
  ]);
});

test('an active folder outside the catalog falls back to all workspaces', () => {
  const result = filterWorkspacesByActiveWorkspace(workspaces(), {
    activeWorkspaceFolder: '/home/me/projects/unknown',
    searching: false,
    enabled: true,
    getPreferredWorkspaceFolder: preferred,
  });
  assert.equal(result.applied, false);
  assert.equal(result.fallback, true);
  assert.equal(result.workspaces.length, 2);
});

test('a folder-only group matches through workspaceFolder/workspaceDir', () => {
  const rows = [
    { sidebarKey: '', workspaceFile: '', workspaceDir: OTHER },
  ];
  assert.equal(workspaceGroupFolder(rows[0], () => ''), OTHER);
  const result = filterWorkspacesByActiveWorkspace(rows, {
    activeWorkspaceFolder: OTHER,
    searching: false,
    enabled: true,
    getPreferredWorkspaceFolder: () => '',
  });
  assert.equal(result.applied, true);
  assert.equal(result.workspaces.length, 1);
});

test('paths are compared after separator and trailing-slash normalization', () => {
  const result = filterWorkspacesByActiveWorkspace(
    [{ sidebarKey: 'k', workspaceFile: 'k', workspaceFolder: 'C:\\me\\project\\' }],
    {
      activeWorkspaceFolder: 'C:/me/project',
      searching: false,
      enabled: true,
      getPreferredWorkspaceFolder: () => '',
    },
  );
  assert.equal(result.applied, true);
  assert.equal(result.workspaces.length, 1);
});

test('worktree filter keeps only chats of the given worktree todo', async () => {
  const { filterChatsByWorktree, chatWorktreeTodoId } = await import(
    '../app_front/features/sidebar/sidebarOnlyActiveFilter.js'
  );
  const chats = [
    { id: 'a', todoId: 't1', onWorktree: true },
    { id: 'b', todoId: 't2', onWorktree: true },
    { id: 'c' },
  ];
  assert.deepEqual(filterChatsByWorktree(chats, 't1').map((c) => c.id), ['a']);
  assert.equal(filterChatsByWorktree(chats, '').length, 3);
  assert.equal(chatWorktreeTodoId(chats[0]), 't1');
  assert.equal(chatWorktreeTodoId({ todoId: 't1' }), '');
});

test('live filter keeps live chats, the open chat, fork ancestors and archived rows', async () => {
  const { filterChatsToLive } = await import('../app_front/features/sidebar/sidebarOnlyActiveFilter.js');
  const chats = [
    { id: 'root' },
    { id: 'child', forkParentChatId: 'root', running: true },
    { id: 'idle' },
    { id: 'open' },
    { id: 'old', archivedAt: '2026-01-01T00:00:00Z' },
  ];
  const kept = filterChatsToLive(chats, { isLive: (chat) => chat.running === true, activeChatId: 'open' });
  assert.deepEqual(kept.map((chat) => chat.id), ['root', 'child', 'open', 'old']);
});

test('dropping idle workspaces keeps the active one and never empties the list', async () => {
  const { dropWorkspacesWithoutLiveChats } = await import('../app_front/features/sidebar/sidebarOnlyActiveFilter.js');
  const rows = [
    { sidebarKey: '/a', workspaceFolder: '/a' },
    { sidebarKey: '/b', workspaceFolder: '/b' },
    { sidebarKey: '/c', workspaceFolder: '/c' },
  ];
  const params = { enabled: true, activeWorkspaceFolder: '/a', getPreferredWorkspaceFolder: () => '' };
  const keys = (list) => list.map((row) => row.sidebarKey);
  const withChats = dropWorkspacesWithoutLiveChats(rows, { ...params, hasChats: (row) => row.sidebarKey === '/c' });
  assert.deepEqual(keys(withChats), ['/a', '/c']);
  const noActive = dropWorkspacesWithoutLiveChats(rows, { ...params, activeWorkspaceFolder: '/x', hasChats: () => false });
  assert.deepEqual(keys(noActive), ['/a', '/b', '/c']);
  assert.deepEqual(keys(dropWorkspacesWithoutLiveChats(rows, { ...params, enabled: false, hasChats: () => false })), keys(rows));
});

test('live filter service reacts to status changes and is suspended by search', async () => {
  const { createSidebarSearchService } = await import('../app_front/features/sidebar/services/sidebarSearchService.js');
  const running = new Set(['b']);
  const chats = [
    { id: 'a', workspaceFile: '/w', workspaceFolder: '/w', title: 'Alpha' },
    { id: 'b', workspaceFile: '/w', workspaceFolder: '/w', title: 'Beta' },
  ];
  const workspace = { sidebarKey: '/w', workspaceFile: '/w', name: 'w' };
  const service = createSidebarSearchService({
    getChats: () => chats,
    getWorkspaces: () => [workspace],
    getActiveChatId: () => '',
    getPreferredWorkspaceFolder: () => '',
    readSidebarOnlyWorktreeFlag: () => false,
    readSidebarOnlyLiveChatsFlag: () => true,
    isChatLive: (chat) => running.has(chat.id),
    orderedChats: (list) => list,
    getArchivedCounts: () => ({}),
    normalizePath: (value) => String(value || ''),
  });
  const ids = () => service.visibleChatsForWorkspace(workspace).map((chat) => chat.id);
  assert.deepEqual(ids(), ['b']);
  const keyBefore = service.liveFilterKey();
  running.clear();
  running.add('a');
  assert.notEqual(service.liveFilterKey(), keyBefore);
  assert.deepEqual(ids(), ['a']);
  service.setQuery('Beta');
  assert.equal(service.liveFilterKey(), '');
  assert.deepEqual(ids(), ['b']);
});

test('filterHiddenWorkspaces drops hidden keys, respects disabled/search, and keeps virtual all-chats group', async () => {
  const { filterHiddenWorkspaces } = await import('../app_front/features/sidebar/sidebarOnlyActiveFilter.js');
  const rows = [
    { sidebarKey: 'ws/a.code-workspace', workspaceFile: 'ws/a.code-workspace' },
    { sidebarKey: 'ws/b.code-workspace', workspaceFile: 'ws/b.code-workspace' },
    { sidebarKey: 'ws/b.code-workspace::clone:extra', workspaceFile: 'ws/b.code-workspace', isClone: true },
  ];
  const hidden = new Set(['ws\\b.code-workspace\\', 'ws/b.code-workspace::clone:extra']);
  const filtered = filterHiddenWorkspaces(rows, { hiddenKeys: hidden, enabled: true });
  assert.equal(filtered.hiddenCount, 2);
  assert.deepEqual(filtered.workspaces.map((w) => w.sidebarKey), ['ws/a.code-workspace']);

  const disabled = filterHiddenWorkspaces(rows, { hiddenKeys: hidden, enabled: false });
  assert.equal(disabled.hiddenCount, 0);
  assert.equal(disabled.workspaces.length, 3);

  const virtualRows = [{ sidebarKey: '__all__', isAllChats: true }];
  const withVirtual = filterHiddenWorkspaces(virtualRows, { hiddenKeys: new Set(['__all__']), enabled: true });
  assert.equal(withVirtual.hiddenCount, 0);
  assert.equal(withVirtual.workspaces.length, 1);
});

test('hide-archive filter: hides the section unless searching or the open chat is archived', () => {
  const archivedChats = [{ id: 'a1' }, { id: 'a2' }];
  assert.equal(shouldShowArchiveSection({ hidden: false, searching: false, archivedChats }), true);
  assert.equal(shouldShowArchiveSection({ hidden: true, searching: false, archivedChats }), false);
  assert.equal(shouldShowArchiveSection({ hidden: true, searching: true, archivedChats }), true);
  assert.equal(shouldShowArchiveSection({ hidden: true, searching: false, archivedChats, activeChatId: 'a2' }), true);
  assert.equal(shouldShowArchiveSection({ hidden: true, searching: false, archivedChats, activeChatId: 'live' }), false);
});

test('flat view follows the workspace picker scope and keeps the open chat chain', async () => {
  const { createSidebarSearchService } = await import('../app_front/features/sidebar/services/sidebarSearchService.js');
  const chats = [
    { id: 'a', workspaceFile: '/a.code-workspace', workspaceFolder: '/a', title: 'Alpha' },
    { id: 'b', workspaceFile: '/b.code-workspace', workspaceFolder: '/b', title: 'Beta' },
    { id: 'c', workspaceFile: '/b.code-workspace', workspaceFolder: '/b', title: 'Gamma' },
  ];
  const workspaces = [
    { sidebarKey: '/a.code-workspace', workspaceFile: '/a.code-workspace', name: 'a', folders: [{ path: '/a' }] },
    { sidebarKey: '/b.code-workspace', workspaceFile: '/b.code-workspace', name: 'b', folders: [{ path: '/b' }] },
  ];
  let scoped = true;
  let activeChatId = '';
  const service = createSidebarSearchService({
    getChats: () => chats,
    getWorkspaces: () => workspaces,
    getActiveChatId: () => activeChatId,
    getPreferredWorkspaceFolder: (key) => (String(key).includes('/a.') ? '/a' : '/b'),
    readSidebarOnlyWorktreeFlag: () => false,
    orderedChats: (list) => list,
    getArchivedCounts: () => ({}),
    normalizePath: (value) => String(value || ''),
    getActiveWorkspaceFolder: () => '/b',
    readSidebarOnlyActiveWorkspaceFlag: () => scoped,
  });
  const flat = { sidebarKey: '__all__', isAllChats: true, name: 'All' };
  const ids = () => service.visibleChatsForWorkspace(flat).map((chat) => chat.id).sort();
  assert.deepEqual(ids(), ['b', 'c']);
  activeChatId = 'a';
  assert.deepEqual(ids(), ['a', 'b', 'c'], 'the open chat never disappears');
  activeChatId = '';
  service.setQuery('Alpha');
  assert.deepEqual(ids(), ['a'], 'a search suspends the scope');
  service.setQuery('');
  scoped = false;
  assert.deepEqual(ids(), ['a', 'b', 'c']);
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  findMatchedSidebarTitleHistory,
  highlightSidebarSearchMatchHtml,
  matchesSidebarSearch,
  normalizeSidebarSearchNeedle,
} from '../app_front/features/sidebar/sidebarSearch.js';
import {
  ensureSidebarTitleHistoryIndex,
  getSidebarTitleHistoryEntry,
  getSidebarTitleHistoryRevision,
  recordSidebarFormerTitle,
  replaceSidebarTitleHistoryIndex,
  resetSidebarTitleHistoryIndexForTest,
  subscribeSidebarTitleHistoryIndex,
} from '../app_front/features/sidebar/sidebarTitleHistoryIndex.js';
import { createSidebarSearchService } from '../app_front/features/sidebar/services/sidebarSearchService.js';

test('empty query matches every item', () => {
  assert.equal(matchesSidebarSearch('', { title: 'SDK chat 157', workspaceName: 'cretli' }), true);
  assert.equal(matchesSidebarSearch('   ', { title: 'Hej', workspaceName: 'backend' }), true);
  assert.equal(matchesSidebarSearch(null, { title: 'Hej' }), true);
});

test('matches chat title case-insensitively', () => {
  const item = { title: 'SDK chat 157', workspaceName: 'cretli' };
  assert.equal(matchesSidebarSearch('sdk', item), true);
  assert.equal(matchesSidebarSearch('CHAT 157', item), true);
  assert.equal(matchesSidebarSearch('  157  ', item), true);
});

test('matches workspace name so a project query shows the whole group', () => {
  const item = { title: 'Hej', workspaceName: 'Cursor Remote' };
  assert.equal(matchesSidebarSearch('cursor', item), true);
  assert.equal(matchesSidebarSearch('REMOTE', item), true);
});

test('matches historical titles via titleHistory and pre-lowercased titleHistoryLower', () => {
  const item = {
    title: 'Current title',
    workspaceName: 'my-app',
    titleHistory: ['Old JPK export', 'Earlier draft'],
    titleHistoryLower: ['old jpk export', 'earlier draft'],
  };
  assert.equal(matchesSidebarSearch('jpk', item), true);
  assert.equal(matchesSidebarSearch('EARLIER', item), true);
  assert.equal(matchesSidebarSearch('nonexistent', item), false);
  // Works with raw titleHistory only as well.
  assert.equal(matchesSidebarSearch('jpk', { title: 'Now', titleHistory: ['Old JPK export'] }), true);
});

test('findMatchedSidebarTitleHistory returns former title only when current title and workspace do not match', () => {
  const item = {
    title: 'Monthly accounting summary',
    workspaceName: 'acme',
    titleHistory: ['Export JPK-FA v2', 'Initial JPK draft'],
    titleHistoryLower: ['export jpk-fa v2', 'initial jpk draft'],
  };
  assert.equal(findMatchedSidebarTitleHistory('jpk', item), 'Export JPK-FA v2');
  assert.equal(findMatchedSidebarTitleHistory('accounting', item), '');
  assert.equal(findMatchedSidebarTitleHistory('acme', item), '');
  assert.equal(findMatchedSidebarTitleHistory('', item), '');
});

test('highlightSidebarSearchMatchHtml escapes HTML and marks the first case-insensitive match', () => {
  const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  assert.equal(
    highlightSidebarSearchMatchHtml('Export <JPK> v2', 'jpk', escapeHtml),
    'Export &lt;<mark class="sidebar-search-mark">JPK</mark>&gt; v2',
  );
  assert.equal(
    highlightSidebarSearchMatchHtml('No match here', 'xyz', escapeHtml),
    'No match here',
  );
});

test('returns false when neither title nor workspace matches', () => {
  const item = { title: 'SDK chat 157', workspaceName: 'cretli' };
  assert.equal(matchesSidebarSearch('backend', item), false);
  assert.equal(matchesSidebarSearch('missing', { title: '', workspaceName: '' }), false);
});

test('sidebarTitleHistoryIndex caches, deduplicates fetches, and notifies listeners', async () => {
  resetSidebarTitleHistoryIndexForTest();
  let notifications = 0;
  const unsub = subscribeSidebarTitleHistoryIndex(() => { notifications += 1; });
  try {
    let calls = 0;
    const fetchIndex = async () => {
      calls += 1;
      return { ok: true, titles: { c1: ['Former Alpha', 'Initial Draft'] } };
    };
    const [r1, r2] = await Promise.all([
      ensureSidebarTitleHistoryIndex(fetchIndex),
      ensureSidebarTitleHistoryIndex(fetchIndex),
    ]);
    assert.equal(calls, 1, 'concurrent calls share one fetch');
    assert.equal(r1, true);
    assert.equal(r2, true);
    assert.equal(notifications, 1);
    const rev1 = getSidebarTitleHistoryRevision();
    assert.deepEqual(getSidebarTitleHistoryEntry('c1'), {
      raw: ['Former Alpha', 'Initial Draft'],
      lower: ['former alpha', 'initial draft'],
    });
    // Replacing with identical content does not bump revision or notify again.
    assert.equal(replaceSidebarTitleHistoryIndex({ c1: ['Former Alpha', 'Initial Draft'] }), false);
    assert.equal(getSidebarTitleHistoryRevision(), rev1);
    assert.equal(notifications, 1);
    // Recording a new former title prepends it immediately.
    assert.equal(recordSidebarFormerTitle('c1', 'Renamed Beta'), true);
    assert.equal(getSidebarTitleHistoryRevision(), rev1 + 1);
    assert.equal(getSidebarTitleHistoryEntry('c1').raw[0], 'Renamed Beta');
  } finally {
    unsub();
    resetSidebarTitleHistoryIndexForTest();
  }
});

test('createSidebarSearchService matches chats via title history and exposes matchedFormerTitleForChat', () => {
  resetSidebarTitleHistoryIndexForTest();
  try {
    replaceSidebarTitleHistoryIndex({
      c1: ['Old invoice flow', 'Draft'],
    });
    const chats = [
      { id: 'c1', title: 'Accounting wrap-up', workspaceFile: '/ws/a.code-workspace', workspaceFolder: '/ws/a' },
      { id: 'c2', title: 'Unrelated task', workspaceFile: '/ws/a.code-workspace', workspaceFolder: '/ws/a' },
    ];
    const ws = { sidebarKey: '/ws/a.code-workspace', workspaceFile: '/ws/a.code-workspace', name: 'my-app', isAllChats: true };
    const service = createSidebarSearchService({
      getChats: () => chats,
      getWorkspaces: () => [ws],
      getActiveChatId: () => '',
      getPreferredWorkspaceFolder: () => '/ws/a',
      readSidebarOnlyWorktreeFlag: () => false,
      orderedChats: (list) => list,
      getArchivedCounts: () => ({}),
      normalizePath: (p) => String(p || ''),
    });
    service.setQuery('invoice');
    const visible = service.visibleChatsForWorkspace(ws);
    assert.deepEqual(visible.map((c) => c.id), ['c1']);
    assert.equal(service.matchedFormerTitleForChat(chats[0], 'my-app'), 'Old invoice flow');
    assert.equal(normalizeSidebarSearchNeedle('  InVoIcE '), 'invoice');
  } finally {
    resetSidebarTitleHistoryIndexForTest();
  }
});

test('sidebar search input schedules coalesced render instead of forceRerender', () => {
  const src = fs.readFileSync('app_front/features/sidebar/views/sidebarGestures.js', 'utf8');
  const block = src.slice(src.indexOf('function initSearchInput'), src.indexOf('function initPinActiveWorkspaceSetting'));
  assert.doesNotMatch(block, /forceRerender\(\)/);
  assert.match(block, /updateScheduler\.schedule\(\)/);
});

import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FAVORITES_BUCKET,
  formatDateSeparatorLabel,
  localDayKey,
  createSortTimeReader,
  planDateSeparators,
  sortModeHasDateSeparators,
} from '../app_front/features/sidebar/sidebarDateSeparators.js';
import { sortChatsForSidebar } from '../app_front/features/sidebar/sidebarListSort.js';

const t = (key) => ({
  'sidebar.dateSeparatorToday': 'Today',
  'sidebar.dateSeparatorYesterday': 'Yesterday',
  'sidebar.dateSeparatorFavorites': 'Favorites',
}[key] || key);

test('only chronological sort modes get day separators', () => {
  assert.equal(sortModeHasDateSeparators('opened'), true);
  assert.equal(sortModeHasDateSeparators('created'), true);
  assert.equal(sortModeHasDateSeparators('updated'), true);
  assert.equal(sortModeHasDateSeparators('title'), false);
});

test('a separator starts each new day among root rows; children never get one', () => {
  const day = (d, h) => new Date(2026, 11, d, h).getTime();
  const times = { a: day(4, 10), b: day(4, 8), c: day(3, 22), d: day(1, 9) };
  const items = [
    { chat: { id: 'f' }, level: 0 },
    { chat: { id: 'a' }, level: 0 },
    { chat: { id: 'a1' }, level: 1 },
    { isGroup: true, parentId: 'a' },
    { chat: { id: 'b' }, level: 0 },
    { chat: { id: 'c' }, level: 0 },
    { chat: { id: 'd' }, level: 0 },
  ];
  const plan = planDateSeparators(items, {
    readTime: (chat) => times[chat.id] ?? day(4, 12),
    isFavoriteFirst: (chat) => chat.id === 'f',
  });
  assert.deepEqual([...plan], [
    [0, FAVORITES_BUCKET],
    [1, '2026-12-04'],
    [5, '2026-12-03'],
    [6, '2026-12-01'],
  ]);
});

test('labels are relative for today and yesterday, dated otherwise', () => {
  const now = new Date(2026, 11, 4, 15).getTime();
  assert.equal(formatDateSeparatorLabel(localDayKey(now), { now, t }), 'Today');
  assert.equal(formatDateSeparatorLabel('2026-12-03', { now, t }), 'Yesterday');
  assert.equal(formatDateSeparatorLabel(FAVORITES_BUCKET, { now, t }), 'Favorites');
  assert.match(formatDateSeparatorLabel('2026-12-01', { now, t, lang: 'en' }), /Tuesday/);
  assert.match(formatDateSeparatorLabel('2025-06-10', { now, t, lang: 'en' }), /2025/);
});

test('"updated" separators follow the sort even when the bumping subchat is filtered out', () => {
  const at = (d, h) => new Date(2026, 11, d, h).toISOString();
  const all = [
    { id: 'old-parent', createdAt: at(4, 20), updatedAt: at(4, 20) },
    { id: 'hidden-kid', createdAt: at(5, 21), updatedAt: at(5, 21), forkParentChatId: 'old-parent', forkKind: 'delegation' },
    { id: 'today', createdAt: at(5, 10), updatedAt: at(5, 10) },
  ];
  const sorted = sortChatsForSidebar(all, 'updated').filter((chat) => chat.id !== 'hidden-kid');
  assert.deepEqual(sorted.map((chat) => chat.id), ['old-parent', 'today']);
  const items = sorted.map((chat) => ({ chat, level: 0 }));
  const plan = planDateSeparators(items, { readTime: createSortTimeReader('updated', all) });
  assert.deepEqual([...plan.values()], [localDayKey(new Date(2026, 11, 5).getTime())]);
});

test('"updated" separators reflect lastPromptAt and lastFinishedAt', () => {
  const at = (d, h) => new Date(2026, 11, d, h).toISOString();
  const chats = [
    { id: 'a', createdAt: at(1, 10), updatedAt: at(1, 10), lastPromptAt: at(5, 12) },
    { id: 'b', createdAt: at(2, 10), updatedAt: at(2, 10), lastFinishedAt: at(4, 15) },
  ];
  const readTime = createSortTimeReader('updated', chats);
  assert.equal(localDayKey(readTime(chats[0])), localDayKey(new Date(2026, 11, 5).getTime()));
  assert.equal(localDayKey(readTime(chats[1])), localDayKey(new Date(2026, 11, 4).getTime()));
});

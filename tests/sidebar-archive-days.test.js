import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';

import { selectArchiveDays } from '../lib/chat-archive-days.js';
import { createArchiveDaysStore, mergeArchiveDayEntries } from '../app_front/features/sidebar/sidebarArchiveDays.js';

const archived = (id, updatedAt, extra = {}) => ({ id, updatedAt, createdAt: updatedAt, archivedAt: updatedAt, ...extra });

test('selectArchiveDays counts top-level archived chats by the client day', () => {
  const chats = [
    archived('a', '2026-03-01T23:30:00.000Z'),
    archived('b', '2026-03-02T10:00:00.000Z'),
    archived('child', '2026-03-02T10:00:00.000Z', { forkParentChatId: 'a' }),
    { id: 'live', updatedAt: '2026-03-02T10:00:00.000Z' },
  ];
  assert.deepEqual(selectArchiveDays(chats, { timeZone: 'Europe/Warsaw' }), { days: { '2026-03-02': 2 } });
  assert.deepEqual(selectArchiveDays(chats, { timeZone: 'UTC' }), { days: { '2026-03-01': 1, '2026-03-02': 1 } });
});

test('selectArchiveDays returns the newest rows of one day with the full total', () => {
  const chats = [
    archived('old', '2026-03-02T08:00:00.000Z'),
    archived('new', '2026-03-02T09:00:00.000Z'),
    archived('watch', '2026-03-02T10:00:00.000Z', { title: '[Watcher] cycle' }),
  ];
  const result = selectArchiveDays(chats, { timeZone: 'UTC', day: '2026-03-02', hideAutomatic: true, limit: 1 });
  assert.deepEqual(result.rows.map((chat) => chat.id), ['new']);
  assert.equal(result.total, 2);
});

test('mergeArchiveDayEntries closes each day group and adds archive-only days', () => {
  const sep = (bucket) => ({ kind: 'date-separator', bucket });
  const out = mergeArchiveDayEntries(
    [sep('fav'), { kind: 'chat' }, sep('2026-03-05'), { kind: 'chat' }, sep('2026-03-02'), { kind: 'chat' }, { kind: 'more' }],
    ['2026-03-01', '2026-03-02', '2026-03-03', '2026-03-05', '2026-03-06'],
    { buildSeparator: sep, buildDay: (day) => [{ kind: 'archive-day', day }] },
  );
  assert.deepEqual(out.map((entry) => entry.bucket || entry.day || entry.kind), [
    'fav', 'chat',
    '2026-03-06', '2026-03-06',
    '2026-03-05', 'chat', '2026-03-05',
    '2026-03-03', '2026-03-03',
    '2026-03-02', 'chat', '2026-03-02',
    'more',
  ]);
});

test('archive days store loads rows only for an unfolded day', async () => {
  const calls = [];
  const adopted = [];
  const store = createArchiveDaysStore({
    fetchDays: async (params) => {
      calls.push(params.day || '');
      return params.day
        ? { ok: true, total: 1, chats: [{ id: 'a' }] }
        : { ok: true, days: { '2026-03-02': 1 } };
    },
    adoptRows: (rows) => adopted.push(...rows),
    onChange: () => {},
  });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  store.sync({ field: 'updated' }, '1');
  store.sync({ field: 'updated' }, '1');
  await settle();
  assert.deepEqual(calls, ['']);
  store.toggle('2026-03-02');
  await settle();
  assert.deepEqual(store.getLoaded('2026-03-02'), { ids: ['a'], total: 1 });
  assert.deepEqual(adopted, [{ id: 'a' }]);
  store.sync({ field: 'updated' }, '2');
  await settle();
  assert.deepEqual(calls, ['', '2026-03-02', '', '2026-03-02']);
});

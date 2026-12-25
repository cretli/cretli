import assert from 'node:assert/strict';
import test from 'node:test';
import { formatScheduledShort, groupScheduledByChat } from '../app_front/features/wakeups/scheduledChats.js';
import { fromLocalInputValue, groupScheduledByDay, scheduledPresets, scheduledProblem, splitScheduled, toLocalInputValue } from '../app_front/features/wakeups/scheduledModel.js';

const row = (id, over = {}) => ({ id, state: 'armed', actionType: 'resume_chat', chatId: 'c', title: id, dueAt: '2026-05-02T08:00:00.000Z', ...over });

test('the chat mark uses the nearest pending resume only', () => {
  const map = groupScheduledByChat([
    row('condition', { dueAt: null }), row('late'), row('near', { dueAt: '2026-05-01T08:00:00.000Z' }),
    row('done', { state: 'resumed', dueAt: '2026-04-01T08:00:00.000Z' }), row('note', { actionType: 'notify', chatId: 'n' }),
  ]);
  assert.deepEqual([...map.keys()], ['c']);
  assert.equal(map.get('c').id, 'near');
});

test('pending rows sort by time, history by newest change', () => {
  const { pending, history } = splitScheduled([
    row('condition', { dueAt: null }), row('b'), row('a', { dueAt: '2026-05-01T08:00:00.000Z' }),
    row('old', { state: 'expired', updatedAt: '2026-01-01T00:00:00Z' }), row('new', { state: 'cancelled', updatedAt: '2026-02-01T00:00:00Z' }),
  ]);
  assert.deepEqual(pending.map((r) => r.id), ['a', 'b', 'condition']);
  assert.deepEqual(history.map((r) => r.id), ['new', 'old']);
});

test('problems, short label and local time round trip', () => {
  assert.equal(scheduledProblem(row('x', { chatArchived: true })), 'archived');
  assert.equal(scheduledProblem(row('x', { chatMissing: true })), 'missing');
  assert.equal(scheduledProblem(row('x', { actionType: 'notify', chatArchived: true })), '');
  const now = new Date(2026, 4, 2, 7, 0).getTime();
  assert.match(formatScheduledShort(new Date(2026, 4, 2, 9, 5).toISOString(), 'pl', now), /09:05/);
  assert.match(formatScheduledShort(new Date(2026, 4, 5, 9, 5).toISOString(), 'pl', now), /^5 maj/);
  assert.equal(formatScheduledShort('', 'pl', now), '');
  assert.equal(fromLocalInputValue(toLocalInputValue('2026-05-02T08:00:00.000Z')), '2026-05-02T08:00:00.000Z');
  assert.equal(fromLocalInputValue(''), '');
});

test('pending rows group by local day, condition-only rows last', () => {
  const now = new Date(2026, 4, 2, 23, 30).getTime();
  const at = (day, hour) => new Date(2026, 4, day, hour).toISOString();
  const groups = groupScheduledByDay([row('a', { dueAt: at(3, 0) }), row('b', { dueAt: at(3, 9) }), row('c', { dueAt: at(9, 9) }), row('d', { dueAt: null })], now);
  assert.deepEqual(groups.map((group) => [group.key, group.days, group.rows.map((r) => r.id)]), [
    ['2026-05-03', 1, ['a', 'b']], ['2026-05-09', 7, ['c']], ['condition', 0, ['d']],
  ]);
});

test('quick times stay in the future and drop a passed evening', () => {
  const ids = (hour) => scheduledPresets(new Date(2026, 4, 2, hour).getTime()).map((preset) => preset.id);
  assert.deepEqual(ids(10), ['hour', 'evening', 'tomorrow', 'week']);
  assert.deepEqual(ids(20), ['hour', 'tomorrow', 'week']);
  const tomorrow = scheduledPresets(new Date(2026, 4, 2, 10).getTime()).find((preset) => preset.id === 'tomorrow');
  assert.equal(toLocalInputValue(tomorrow.at), '2026-05-03T09:00');
});

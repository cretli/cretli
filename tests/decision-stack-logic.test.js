import assert from 'node:assert/strict';
import test from 'node:test';
import { DECISION_SORT_MODE_KEY, OTHER_OPTION_ID, REVIEW_KIND, attachIntegrationRoots, reviewErrorKey, reviewOptions, reviewPendingCount, bindDecisionFlush, canSwipe, createDecisionQueue, decisionOriginChatId, decisionProjectLabel, decisionRequestInit, directionForPointer, filterDecisionsBySearch, formatDecisionSendError, formatDecisionTimestamp, groupDecisions, groupKeyOfCard, readDecisionSortMode, saveDecisionSortMode, sortDecisions, swipeOption } from '../app_front/features/decisions/decisionLogic.js';

const choices = [
  { id: 'accept', risk: 'low', reversible: true },
  { id: 'reject', risk: 'low', reversible: true },
  { id: 'defer', risk: 'low', reversible: true },
];
const card = { id: 'a', status: 'pending', risk: 'low', reversible: true, humanOnly: false, recommended: 'accept', options: choices };

test('swipes require server low risk, reversibility and non-human-only card and option', () => {
  assert.equal(canSwipe(card), true);
  assert.equal(swipeOption(card, 'right')?.id, 'accept');
  assert.equal(swipeOption(card, 'left')?.id, 'reject');
  assert.equal(swipeOption(card, 'up')?.id, 'defer');
  for (const unsafe of [{ risk: 'medium' }, { reversible: false }, { humanOnly: true }, { status: 'stale' }]) {
    assert.equal(canSwipe({ ...card, ...unsafe }), false);
    assert.equal(swipeOption({ ...card, ...unsafe }, 'right'), null);
  }
  assert.equal(swipeOption({ ...card, options: [{ ...choices[0], risk: 'high' }] }, 'right'), null);
});

test('the touch handle accepts upward defer while the scrollable card body does not', () => {
  const start = { x: 100, y: 160, onHandle: true };
  assert.equal(directionForPointer(start, { x: 106, y: 70 }), 'up');
  assert.equal(directionForPointer({ ...start, onHandle: false }, { x: 106, y: 70 }), null);
  assert.equal(directionForPointer({ ...start, onHandle: false }, { x: 180, y: 155 }), 'right');
  assert.equal(directionForPointer({ ...start, onHandle: false }, { x: 25, y: 155 }), 'left');
  assert.equal(directionForPointer(start, { x: 103, y: 164 }), 'tap');
});

test('sorts blockers, one-hour expiry, then oldest and groups integration cards by tree', () => {
  const now = Date.parse('2026-10-30T12:00:00Z');
  const rows = [
    { id: 'rest', kind: 'scout_finding', createdAt: '2026-10-29T00:00:00Z' },
    { id: 'soon', kind: 'lesson_candidate', expiresAt: '2026-10-30T12:30:00Z' },
    { id: 'i2', kind: 'integration', subject: { rootTodoId: 'tree', todoId: 'b' }, createdAt: '2026-10-30T11:00:00Z' },
    { id: 'i1', kind: 'integration', subject: { rootTodoId: 'tree', todoId: 'a' }, createdAt: '2026-10-30T10:00:00Z' },
    { id: 'blocked', kind: 'needs_human', createdAt: '2026-10-30T09:00:00Z' },
  ];
  assert.deepEqual(sortDecisions(rows, now).map((row) => row.id), ['blocked', 'i1', 'i2', 'soon', 'rest']);
  assert.deepEqual(groupDecisions(rows, now).map((group) => group.cards.map((row) => row.id)),
    [['blocked'], ['i1', 'i2'], ['soon'], ['rest']]);
});

test('groups real integration subjects using the todo parent tree', () => {
  const cards = [{ id: 'a', kind: 'integration', subject: { todoId: 'leaf-a' } },
    { id: 'b', kind: 'integration', subject: { todoId: 'leaf-b' } }];
  const todos = [{ id: 'root' }, { id: 'branch', parentId: 'root' },
    { id: 'leaf-a', parentId: 'branch' }, { id: 'leaf-b', parentId: 'root' }];
  assert.deepEqual(groupDecisions(attachIntegrationRoots(cards, todos))[0].cards.map((item) => item.id), ['a', 'b']);
});

test('undo cancels the delayed POST; page hide flushes it with keepalive', () => {
  const timers = new Map();
  let next = 0;
  const delays = [];
  const sent = [];
  const queue = createDecisionQueue((entry, keepalive) => sent.push({ id: entry.card.id, keepalive }), {
    setTimer(fn, ms) { const id = ++next; timers.set(id, fn); delays.push(ms); return id; },
    clearTimer(id) { timers.delete(id); },
  });
  queue.enqueue({ id: 'one' }, 'accept');
  assert.deepEqual(delays, [5000]);
  assert.equal(sent.length, 0);
  assert.equal(queue.undo('one'), true);
  assert.equal(timers.size, 0);
  queue.enqueue({ id: 'two' }, 'accept');
  const [timerId, callback] = timers.entries().next().value;
  timers.delete(timerId);
  callback();
  assert.deepEqual(sent, [{ id: 'two', keepalive: false }]);
  queue.enqueue({ id: 'three' }, 'accept');
  queue.flush();
  assert.deepEqual(sent.at(-1), { id: 'three', keepalive: true });
  assert.equal(timers.size, 0);
});

test('send now ends the undo window early and sends the answer exactly once', () => {
  const timers = new Map();
  const sent = [];
  const queue = createDecisionQueue((entry, keepalive) => sent.push({ id: entry.card.id, keepalive }), {
    setTimer(fn) { timers.set(1, fn); return 1; },
    clearTimer(id) { timers.delete(id); },
  });
  queue.enqueue({ id: 'one' }, 'accept');
  assert.equal(queue.sendNow('one'), true);
  assert.deepEqual(sent, [{ id: 'one', keepalive: false }]);
  assert.equal(timers.size, 0);
  assert.equal(queue.sendNow('one'), false);
  assert.equal(queue.undo('one'), false);
  assert.equal(sent.length, 1);
});

test('pagehide and hidden visibility flush pending requests with keepalive POST', () => {
  const page = new EventTarget();
  const visibility = new EventTarget();
  visibility.visibilityState = 'visible';
  const sent = [];
  const queue = createDecisionQueue((entry, keepalive) => sent.push(decisionRequestInit(entry, keepalive)), {
    setTimer: () => 1, clearTimer: () => {},
  });
  const unbind = bindDecisionFlush(queue, page, visibility);
  queue.enqueue({ id: 'one', revision: 3, workspaceFolder: '/my-app' }, 'accept');
  visibility.dispatchEvent(new Event('visibilitychange'));
  assert.equal(sent.length, 0);
  page.dispatchEvent(new Event('pagehide'));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, 'POST');
  assert.equal(sent[0].keepalive, true);
  assert.deepEqual(JSON.parse(sent[0].body), { optionId: 'accept', expectedRevision: 3, reason: '', workspaceFolder: '/my-app', gesture: false, detailsOpened: false });
  queue.enqueue({ id: 'two', revision: 4 }, 'reject');
  visibility.visibilityState = 'hidden';
  visibility.dispatchEvent(new Event('visibilitychange'));
  assert.equal(sent.length, 2);
  assert.equal(sent[1].keepalive, true);
  unbind();
});

test('groupKeyOfCard names the group to expand for a card hidden in a collapsed tree', () => {
  const rows = [
    { id: 'i1', status: 'pending', kind: 'integration', subject: { rootTodoId: 'tree' }, createdAt: '2026-10-30T10:00:00Z' },
    { id: 'i2', status: 'pending', kind: 'integration', subject: { rootTodoId: 'tree' }, createdAt: '2026-10-30T11:00:00Z' },
    { id: 'q', status: 'pending', kind: 'needs_human', createdAt: '2026-10-30T09:00:00Z' },
    { id: 'done', status: 'decided', kind: 'needs_human' },
  ];
  assert.equal(groupKeyOfCard(rows, 'i2'), 'integration:tree');
  assert.equal(groupKeyOfCard(rows, 'q'), 'q');
  assert.equal(groupKeyOfCard(rows, 'done'), '');
  assert.equal(groupKeyOfCard(rows, 'missing'), '');
});

test('backlog review helpers: pending count, recommended first, error messages', () => {
  assert.equal(OTHER_OPTION_ID, '__other__');
  const cards = [
    { id: 't1', kind: REVIEW_KIND, status: 'pending' },
    { id: 't2', kind: REVIEW_KIND, status: 'deciding' },
    { id: 'q1', kind: 'question', status: 'pending' },
    { id: 't3', kind: REVIEW_KIND, status: 'pending' },
  ];
  assert.equal(reviewPendingCount(cards), 2);
  assert.equal(reviewPendingCount(null), 0);
  const options = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  assert.deepEqual(reviewOptions({ options, recommended: 'c' }).map((o) => o.id), ['c', 'a', 'b']);
  assert.deepEqual(reviewOptions({ options, recommended: 'missing' }).map((o) => o.id), ['a', 'b', 'c']);
  assert.deepEqual(reviewOptions({}), []);
  assert.equal(reviewErrorKey(409, 'CONFLICT'), 'decisions.review.conflict');
  assert.equal(reviewErrorKey(429, 'TRIAGE_DAILY_LIMIT'), 'decisions.review.dailyLimitReached');
  assert.equal(reviewErrorKey(400, 'DETAILS_REQUIRED'), 'decisions.review.detailsRequired');
  assert.equal(reviewErrorKey(403), 'decisions.review.forbidden');
  assert.equal(reviewErrorKey(500), 'decisions.sendError');
});

test('filterDecisionsBySearch matches by decision ID prefix, linked todo/chat IDs, text fields, and multi-token queries', () => {
  const rows = [
    {
      id: '933266cb-1111-4222-8333-abcdef012345',
      title: 'Approve plan: Plugin architecture',
      summary: 'Modular harnesses and skills',
      kind: 'plan_approval',
      subject: { todoId: 'todo-aaaa-1111', chatId: 'chat-zzzz-9999' },
      options: [{ id: 'approve', label: 'Approve plan', effect: 'Starts execution' }],
    },
    {
      id: 'deadbeef-2222-4333-8444-1234567890ab',
      title: 'Clarify API contract',
      question: 'Should we keep legacy headers?',
      projectName: 'acme-api',
      todos: [{ id: '44556677-todo', title: 'Header cleanup' }],
      relations: { todoIds: ['44556677-todo'], refs: [{ type: 'chat', id: 'ref-chat-88' }] },
    },
  ];
  assert.equal(filterDecisionsBySearch(rows, '').length, 2);
  assert.equal(filterDecisionsBySearch(rows, '   ').length, 2);
  assert.deepEqual(filterDecisionsBySearch(rows, '933266cb').map((r) => r.id), [rows[0].id]);
  assert.deepEqual(filterDecisionsBySearch(rows, '933266CB').map((r) => r.id), [rows[0].id]);
  assert.deepEqual(filterDecisionsBySearch(rows, 'todo-aaaa').map((r) => r.id), [rows[0].id]);
  assert.deepEqual(filterDecisionsBySearch(rows, '44556677').map((r) => r.id), [rows[1].id]);
  assert.deepEqual(filterDecisionsBySearch(rows, 'ref-chat-88').map((r) => r.id), [rows[1].id]);
  assert.deepEqual(filterDecisionsBySearch(rows, 'plugin modular').map((r) => r.id), [rows[0].id]);
  assert.deepEqual(filterDecisionsBySearch(rows, 'legacy headers').map((r) => r.id), [rows[1].id]);
  assert.deepEqual(filterDecisionsBySearch(rows, 'starts execution').map((r) => r.id), [rows[0].id]);
  assert.deepEqual(filterDecisionsBySearch(rows, 'no-such-id-0000'), []);
  assert.deepEqual(filterDecisionsBySearch(null, '933266cb'), []);
});

test('sortDecisions supports newest and oldest modes and persists sort mode safely', () => {
  const now = Date.parse('2026-11-29T02:00:00Z');
  const rows = [
    { id: 'old-blocker', kind: 'needs_human', createdAt: '2026-11-25T10:00:00Z' },
    { id: 'new-scout', kind: 'scout_finding', createdAt: '2026-11-29T01:50:00Z' },
    { id: 'mid-plan', kind: 'plan_approval', createdAt: '2026-11-28T12:00:00Z' },
    { id: 'no-date', kind: 'question' },
  ];
  assert.deepEqual(sortDecisions(rows, now, 'newest').map((r) => r.id), ['new-scout', 'mid-plan', 'old-blocker', 'no-date']);
  assert.deepEqual(sortDecisions(rows, now, 'oldest').map((r) => r.id), ['old-blocker', 'mid-plan', 'new-scout', 'no-date']);
  const mem = new Map();
  const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  assert.equal(readDecisionSortMode(storage), 'priority');
  saveDecisionSortMode('newest', storage);
  assert.equal(mem.get(DECISION_SORT_MODE_KEY), 'newest');
  assert.equal(readDecisionSortMode(storage), 'newest');
  saveDecisionSortMode('invalid', storage);
  assert.equal(readDecisionSortMode(storage), 'priority');
});

test('formatDecisionTimestamp and source helpers format recent/older timestamps and origin metadata', () => {
  const now = Date.parse('2026-11-29T02:00:00Z');
  const recent = formatDecisionTimestamp('2026-11-29T01:45:00Z', { now, locale: 'en' });
  assert.ok(recent.label.includes('·'));
  assert.ok(recent.title.length > 0);
  const older = formatDecisionTimestamp('2026-11-20T14:30:00Z', { now, locale: 'pl' });
  assert.ok(older.label.length > 0);
  assert.deepEqual(formatDecisionTimestamp('', { now }), { label: '', title: '' });
  assert.equal(decisionOriginChatId({ subject: { chatId: 'chat-1' } }), 'chat-1');
  assert.equal(decisionOriginChatId({ origin: { chatId: 'chat-2' } }), 'chat-2');
  assert.equal(decisionProjectLabel({ projectName: 'my-app', workspaceFolder: '/tmp/other' }), 'my-app');
  assert.equal(decisionProjectLabel({ workspaceFolder: '/srv/projects/my-app/' }), 'my-app');
});

test('formatDecisionSendError surfaces exact server reason and detail instead of hiding it', () => {
  const tr = (key, params = {}) => params.reason ? `${key}:${params.reason}` : key;
  assert.equal(formatDecisionSendError(409, { code: 'CONFLICT', error: 'Decision is stale' }, tr), 'decisions.stale');
  assert.equal(formatDecisionSendError(404, { error: 'Decision not found' }, tr), 'decisions.notFound');
  assert.equal(formatDecisionSendError(400, { code: 'DETAILS_REQUIRED' }, tr), 'decisions.controlCard');
  assert.equal(formatDecisionSendError(429, { code: 'GESTURE_LIMIT' }, tr), 'decisions.gestureLimit');
  assert.equal(formatDecisionSendError(403, {}, tr), 'decisions.review.forbidden');
  assert.equal(
    formatDecisionSendError(400, { code: 'VALIDATION', error: 'live_worktree_present', detail: 'merge branch first' }, tr),
    'decisions.sendErrorReason:live_worktree_present — merge branch first',
  );
  assert.equal(formatDecisionSendError(500, {}, tr), 'decisions.sendError');
});

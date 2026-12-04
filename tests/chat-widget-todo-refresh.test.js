import assert from 'node:assert/strict';
import { createTodoWidgetRefreshCoordinator, isTodoApiWrite } from '../app_front/features/chat/widgets/todo/todoWidgetRefresh.js';

// Only writes under /api/todos count (absolute or relative URLs, any query).
assert.equal(isTodoApiWrite({ url: '/api/todos/abc?slim=1' }), true);
assert.equal(isTodoApiWrite({ url: 'https://your-pc:3011/api/todos' }), true);
assert.equal(isTodoApiWrite({ url: '/api/todos-archive' }), false);
assert.equal(isTodoApiWrite({ url: '/api/chats/x/history' }), false);
assert.equal(isTodoApiWrite({ url: '/api/settings?next=/api/todos' }), false);
assert.equal(isTodoApiWrite(undefined), false);

/** Fake timers and listener registries so the burst behaviour is deterministic. */
function harness() {
  /** @type {Set<(write?: any) => void>} */
  const writeListeners = new Set();
  /** @type {Set<() => void>} */
  const changeListeners = new Set();
  /** @type {Map<number, () => void>} */
  const timers = new Map();
  let nextTimer = 1;
  const state = { invalidations: 0 };
  const coordinator = createTodoWidgetRefreshCoordinator({
    subscribeWrites: (listener) => { writeListeners.add(listener); return () => writeListeners.delete(listener); },
    subscribeChanges: (listener) => { changeListeners.add(listener); return () => changeListeners.delete(listener); },
    invalidate: () => { state.invalidations += 1; },
    setTimer: (fn) => { const id = nextTimer++; timers.set(id, fn); return id; },
    clearTimer: (id) => { timers.delete(id); },
  });
  const runTimers = () => { for (const [id, fn] of [...timers]) { timers.delete(id); fn(); } };
  /** @param {any} write */
  const write = (write) => { for (const listener of [...writeListeners]) listener(write); };
  const change = () => { for (const listener of [...changeListeners]) listener(); };
  return { coordinator, writeListeners, changeListeners, timers, state, runTimers, write, change };
}

{
  const h = harness();
  const calls = { a: 0, b: 0, c: 0 };
  const offA = h.coordinator.subscribe(() => { calls.a += 1; });
  const offB = h.coordinator.subscribe(() => { calls.b += 1; });
  const offC = h.coordinator.subscribe(() => { calls.c += 1; });
  // Many widgets share ONE global write listener and ONE window listener.
  assert.equal(h.writeListeners.size, 1);
  assert.equal(h.changeListeners.size, 1);

  // Non-todo writes and the `start` phase never schedule a refresh.
  h.write({ url: '/api/chats/x/history', method: 'POST', phase: 'settled' });
  h.write({ url: '/api/todos/x', method: 'PATCH', phase: 'start' });
  assert.equal(h.coordinator.pending, false);

  // A burst (several settled todo writes + a todosChanged event) = one invalidation, one notify each.
  h.write({ url: '/api/todos/x?slim=1', method: 'PATCH', phase: 'settled' });
  h.write({ url: '/api/todos/y', method: 'DELETE', phase: 'settled' });
  h.change();
  assert.equal(h.timers.size, 1, 'the burst is debounced into one timer');
  h.runTimers();
  assert.equal(h.state.invalidations, 1);
  assert.deepEqual(calls, { a: 1, b: 1, c: 1 });

  // A throwing widget does not stop the others.
  const offBad = h.coordinator.subscribe(() => { throw new Error('boom'); });
  h.change();
  h.runTimers();
  assert.deepEqual(calls, { a: 2, b: 2, c: 2 });
  offBad();

  // The last unsubscribe detaches the global listeners and drops a pending refresh.
  offA(); offB();
  h.write({ url: '/api/todos/x', method: 'PATCH', phase: 'settled' });
  offC();
  assert.equal(h.coordinator.size, 0);
  assert.equal(h.writeListeners.size, 0);
  assert.equal(h.changeListeners.size, 0);
  assert.equal(h.timers.size, 0);
  // Re-subscribing attaches them again.
  const offD = h.coordinator.subscribe(() => {});
  assert.equal(h.writeListeners.size, 1);
  offD();
}

// Applying PATCH-returned items updates every mounted widget immediately and cancels the redundant full reload.
{
  const h = harness();
  /** @type {Array<any>} */
  const seenA = [];
  /** @type {Array<any>} */
  const seenB = [];
  const offA = h.coordinator.subscribe((updates) => { seenA.push(updates || 'reload'); });
  const offB = h.coordinator.subscribe((updates) => { seenB.push(updates || 'reload'); });
  const patch = [{ id: 'todo-1', plan: { markdown: 'x', approvedAt: '2026-11-28T18:00:00.000Z' } }];

  // Case 1: API write settled first (schedules debounce), then applyItems cancels the timer and delivers the patch.
  h.write({ url: '/api/todos/todo-1?slim=1&itemOnly=1', method: 'PATCH', phase: 'settled' });
  assert.equal(h.coordinator.pending, true);
  h.coordinator.applyItems(patch);
  assert.equal(h.coordinator.pending, false, 'pending full-list reload is cancelled');
  assert.equal(h.state.invalidations, 1, 'shared cache is still invalidated for other panels');
  assert.deepEqual(seenA, [patch]);
  assert.deepEqual(seenB, [patch]);
  h.runTimers();
  assert.equal(seenA.length, 1, 'no second reload fires');

  // Case 2: applyItems runs before the settled write event; the matching write is suppressed, a later external write still refreshes.
  h.coordinator.applyItems(patch);
  h.write({ url: '/api/todos/todo-1?slim=1&itemOnly=1', method: 'PATCH', phase: 'settled' });
  assert.equal(h.coordinator.pending, false);
  h.write({ url: '/api/todos/other?slim=1', method: 'PATCH', phase: 'settled' });
  assert.equal(h.coordinator.pending, true, 'subsequent external writes still schedule a refresh');
  h.runTimers();
  assert.equal(seenA.at(-1), 'reload');
  offA(); offB();
}
console.log('chat-widget-todo-refresh: ok');

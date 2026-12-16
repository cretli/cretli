/**
 * History poll fallback: no HTTP timer while a push socket is open; after the
 * socket drops the poll starts with backoff (15 s doubling to 120 s), and it stops
 * after reconnect with exactly one catch-up refresh so no change from the outage
 * is lost.
 */
import assert from 'node:assert/strict';
import {
  createHistoryPollScheduler,
  HISTORY_FALLBACK_POLL_BASE_MS,
  HISTORY_FALLBACK_POLL_MAX_MS,
} from '../app_front/features/chat/chatHistoryPollScheduler.js';

function harness({ connected = true, hidden = false } = {}) {
  const state = { connected, hidden };
  /** @type {Map<number, { fn: () => void, ms: number }>} */
  const timers = new Map();
  let nextId = 1;
  /** @type {string[]} */
  const refreshes = [];
  const scheduler = createHistoryPollScheduler({
    isHidden: () => state.hidden,
    isPushConnected: () => state.connected,
    refresh: (reason) => refreshes.push(reason),
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimer: (id) => timers.delete(id),
  });
  function fireNext() {
    const [id, timer] = timers.entries().next().value || [];
    assert.ok(timer, 'a timer is armed');
    timers.delete(id);
    timer.fn();
    return timer.ms;
  }
  return { state, timers, refreshes, scheduler, fireNext };
}

// Boot with an open socket: one catch-up refresh, no timer.
{
  const h = harness({ connected: true });
  h.scheduler.start();
  assert.deepEqual(h.refreshes, ['reconnect'], 'boot runs one refresh');
  assert.equal(h.timers.size, 0, 'no periodic timer while push is connected');
}

// Socket drops: fallback with backoff, then reconnect stops it with one refresh.
{
  const h = harness({ connected: true });
  h.scheduler.start();
  h.refreshes.length = 0;
  h.state.connected = false;
  h.scheduler.onSocketStateChanged();
  assert.equal(h.timers.size, 1, 'fallback timer armed after the drop');
  const delays = [];
  for (let i = 0; i < 6; i += 1) delays.push(h.fireNext());
  assert.deepEqual(delays, [
    HISTORY_FALLBACK_POLL_BASE_MS,
    30_000,
    60_000,
    HISTORY_FALLBACK_POLL_MAX_MS,
    HISTORY_FALLBACK_POLL_MAX_MS,
    HISTORY_FALLBACK_POLL_MAX_MS,
  ], 'backoff doubles up to the cap');
  assert.deepEqual(h.refreshes, Array(6).fill('fallback'));
  h.refreshes.length = 0;
  h.state.connected = true;
  h.scheduler.onSocketStateChanged();
  assert.equal(h.timers.size, 0, 'polling stops after reconnect');
  assert.deepEqual(h.refreshes, ['reconnect'], 'one catch-up pass after reconnect');
  // A repeated open event (another chat socket) does not refresh again.
  h.scheduler.onSocketStateChanged();
  assert.deepEqual(h.refreshes, ['reconnect']);
  // The next outage starts again at the base delay.
  h.state.connected = false;
  h.scheduler.onSocketStateChanged();
  assert.equal(h.fireNext(), HISTORY_FALLBACK_POLL_BASE_MS, 'backoff resets after a reconnect');
}

// Boot without a socket: delayed first pass, unless the socket opens first.
{
  const h = harness({ connected: false });
  h.scheduler.start();
  assert.equal(h.refreshes.length, 0);
  assert.equal(h.timers.size, 1);
  h.state.connected = true;
  h.scheduler.onSocketStateChanged();
  assert.equal(h.timers.size, 0);
  assert.deepEqual(h.refreshes, ['reconnect'], 'exactly one boot refresh');
}

// A timer that fires after the socket came back silently does not poll.
{
  const h = harness({ connected: false });
  h.scheduler.start();
  h.fireNext();
  h.refreshes.length = 0;
  h.state.connected = true;
  h.fireNext();
  assert.deepEqual(h.refreshes, ['reconnect'], 'timer re-evaluates instead of polling');
  assert.equal(h.timers.size, 0);
}

// Push not authoritative (redis room bus): polling keeps the base cadence, no backoff.
{
  const state = { hidden: false };
  /** @type {number[]} */
  const delays = [];
  /** @type {Array<() => void>} */
  const pending = [];
  /** @type {string[]} */
  const refreshes = [];
  const scheduler = createHistoryPollScheduler({
    isHidden: () => state.hidden,
    isPushConnected: () => false,
    isFixedCadence: () => true,
    refresh: (reason) => refreshes.push(reason),
    setTimer: (fn, ms) => {
      delays.push(ms);
      pending.push(fn);
      return pending.length;
    },
    clearTimer: () => {},
  });
  scheduler.start();
  for (let i = 0; i < 4; i += 1) pending.shift()();
  assert.deepEqual(delays.slice(1, 4), Array(3).fill(HISTORY_FALLBACK_POLL_BASE_MS), 'fixed cadence never backs off');
  assert.deepEqual(refreshes, Array(4).fill('fallback'));
  scheduler.stop();
}

h_stop: {
  const h = harness({ connected: false });
  h.scheduler.start();
  h.scheduler.stop();
  assert.equal(h.timers.size, 0, 'stop clears the timer');
  break h_stop;
}

console.log('state-push-fallback.test.js OK');

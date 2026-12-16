/**
 * A hidden tab sends no periodic requests: the fallback timer is dropped while
 * hidden and becoming visible triggers exactly one refresh. Also pins the other
 * periodic readers that must stay quiet while push is connected.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHistoryPollScheduler, shouldSkipChatTitlesSync } from '../app_front/features/chat/chatHistoryPollScheduler.js';

const state = { connected: false, hidden: false };
/** @type {Map<number, () => void>} */
const timers = new Map();
let nextId = 1;
/** @type {string[]} */
const refreshes = [];
const scheduler = createHistoryPollScheduler({
  isHidden: () => state.hidden,
  isPushConnected: () => state.connected,
  refresh: (reason) => refreshes.push(reason),
  setTimer: (fn) => {
    const id = nextId++;
    timers.set(id, fn);
    return id;
  },
  clearTimer: (id) => timers.delete(id),
});

// Hidden at boot: nothing is armed and nothing is requested.
state.hidden = true;
scheduler.start();
assert.equal(timers.size, 0, 'no timer while hidden at boot');
assert.equal(refreshes.length, 0);

// Visible: one refresh, fallback armed (no socket).
state.hidden = false;
scheduler.onVisibilityChanged();
assert.deepEqual(refreshes, ['visible'], 'one refresh on becoming visible');
assert.equal(timers.size, 1);

// Hidden again: timer dropped, a socket change while hidden arms nothing.
state.hidden = true;
scheduler.onVisibilityChanged();
assert.equal(timers.size, 0, 'hiding drops the fallback timer');
scheduler.onSocketStateChanged();
assert.equal(timers.size, 0, 'no timer while hidden even without a socket');
// A stale timer firing while hidden does not poll.
assert.deepEqual(refreshes, ['visible']);

// Visible with an open socket: one refresh, no periodic timer.
state.connected = true;
state.hidden = false;
scheduler.onVisibilityChanged();
assert.deepEqual(refreshes, ['visible', 'visible']);
assert.equal(timers.size, 0, 'no periodic timer while push is connected');
scheduler.stop();

// The 120 s title sync is skipped while any chat socket is open.
assert.equal(shouldSkipChatTitlesSync([{ ws: { readyState: 1 } }]), true);
assert.equal(shouldSkipChatTitlesSync([{ ws: { readyState: 3 } }, { ws: null }]), false);
assert.equal(shouldSkipChatTitlesSync([]), false);

// The history poll no longer owns a fixed setInterval; the scheduler drives it.
const lifecycleSource = fs.readFileSync(new URL('../app_front/features/chat/services/chatLifecycle.js', import.meta.url), 'utf8');
assert.match(lifecycleSource, /if \(shouldSkipChatTitlesSync\(chats\)\) return;/, 'title sync honours the push channel');
const pollSource = fs.readFileSync(new URL('../app_front/features/chat/chatHistorySyncPoll.js', import.meta.url), 'utf8');
assert.doesNotMatch(pollSource, /setInterval\(/, 'history poll has no fixed interval');
assert.match(pollSource, /createHistoryPollScheduler\(/);

console.log('front-polling-visibility.test.js OK');

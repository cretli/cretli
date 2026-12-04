import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getServerLifecycleSnapshot,
  markServerReady,
  markServerStopping,
  noteBootPhase,
  resetServerLifecycleForTests,
} from '../lib/server-lifecycle.js';
import {
  __clearChatListUpdateClientsForTest,
  broadcastServerLifecycle,
  subscribeChatListUpdates,
} from '../lib/chat-list-updates.js';

test('server lifecycle: booting with the last phase, then ready, then stopping once', () => {
  resetServerLifecycleForTests();
  noteBootPhase('chat-history-open');
  assert.equal(getServerLifecycleSnapshot().state, 'booting');
  assert.equal(getServerLifecycleSnapshot().phase, 'chat-history-open');
  markServerReady();
  noteBootPhase('late-phase');
  assert.deepEqual(
    { state: getServerLifecycleSnapshot().state, phase: getServerLifecycleSnapshot().phase },
    { state: 'ready', phase: '' },
    'a phase logged after boot does not flip the state back',
  );
  assert.equal(markServerStopping({ planned: true }), true);
  assert.equal(markServerStopping({ planned: false }), false, 'only the first stop counts');
  const snap = getServerLifecycleSnapshot();
  assert.equal(snap.state, 'stopping');
  assert.equal(snap.planned, true);
  markServerReady();
  assert.equal(getServerLifecycleSnapshot().state, 'stopping', 'a stopping server never reports ready again');
  resetServerLifecycleForTests();
});

test('broadcastServerLifecycle reaches every subscribed UI socket', () => {
  __clearChatListUpdateClientsForTest();
  /** @type {string[]} */
  const sentA = [];
  /** @type {string[]} */
  const sentB = [];
  const wsA = { readyState: 1, bufferedAmount: 0, send: (m) => sentA.push(m), on() {}, once() {} };
  const wsB = { readyState: 1, bufferedAmount: 0, send: (m) => sentB.push(m), on() {}, once() {} };
  subscribeChatListUpdates(/** @type {any} */ (wsA), { kind: 'session' });
  subscribeChatListUpdates(/** @type {any} */ (wsB), { kind: 'widget', chatIds: ['c1'] });
  sentA.length = 0;
  sentB.length = 0;
  const count = broadcastServerLifecycle({ state: 'stopping', planned: true, serverInstanceToken: 'tok-1' });
  assert.equal(count, 2);
  for (const sent of [sentA, sentB]) {
    assert.equal(sent.length, 1);
    assert.deepEqual(JSON.parse(sent[0]), { type: 'serverLifecycle', state: 'stopping', planned: true, serverInstanceToken: 'tok-1' });
  }
  __clearChatListUpdateClientsForTest();
});

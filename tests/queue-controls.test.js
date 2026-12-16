import test from 'node:test';
import assert from 'node:assert/strict';
import { handleQueueControlMessage } from '../lib/agent-harness/queue-controls.ts';

function mkRoom(extra = {}) {
  const calls = { cancel: 0, drain: 0 };
  const room = {
    busy: false,
    sdkMode: 'agent',
    pendingPrompts: [{ text: 'a' }, { text: 'b', displayText: 'B' }],
    cancelCurrentRun: async () => { calls.cancel += 1; },
    drainQueue: () => { calls.drain += 1; },
    ...extra,
  };
  return { room, calls };
}

test('queueRemove drops item and broadcasts', () => {
  const { room } = mkRoom();
  const sent = [];
  assert.equal(handleQueueControlMessage(room, { type: 'queueRemove', text: 'B' }, { broadcast: (_r, p) => sent.push(p) }), true);
  assert.deepEqual(room.pendingPrompts.map((i) => i.text), ['a']);
  assert.deepEqual(sent, [{ type: 'sdkQueueRemoved', text: 'B' }]);
});

test('queueForceSend while busy prioritizes and cancels', () => {
  const { room, calls } = mkRoom({ busy: true });
  handleQueueControlMessage(room, { type: 'queueForceSend', text: 'B' }, { broadcast() {} });
  assert.equal(room.pendingPrompts[0].text, 'b');
  assert.equal(calls.cancel, 1);
  assert.equal(calls.drain, 0);
});

test('queueForceSend while idle drains; unknown text is queued first', () => {
  const { room, calls } = mkRoom();
  handleQueueControlMessage(room, { type: 'queueForceSend', text: 'zzz' }, { broadcast() {} });
  assert.equal(room.pendingPrompts[0].text, 'zzz');
  assert.equal(calls.drain, 1);
});

test('ignores other messages', () => {
  const { room } = mkRoom();
  assert.equal(handleQueueControlMessage(room, { type: 'send', text: 'x' }, { broadcast() {} }), false);
});

test('queueMove shifts one slot and broadcasts the new UI order', () => {
  const { room } = mkRoom({ pendingPrompts: [{ text: 'a' }, { text: 'b', displayText: 'B' }, { text: 'c' }] });
  const sent = [];
  const broadcast = (_r, p) => sent.push(p);
  assert.equal(handleQueueControlMessage(room, { type: 'queueMove', text: 'B', direction: 'up' }, { broadcast }), true);
  assert.deepEqual(room.pendingPrompts.map((i) => i.text), ['b', 'a', 'c']);
  assert.deepEqual(sent, [{ type: 'sdkQueueReordered', text: 'B', order: ['B', 'a', 'c'] }]);
  handleQueueControlMessage(room, { type: 'queueMove', text: 'a', direction: 'down' }, { broadcast });
  assert.deepEqual(room.pendingPrompts.map((i) => i.text), ['b', 'c', 'a']);
});

test('queueMove ignores edges, unknown text and bad direction', () => {
  const { room } = mkRoom();
  const sent = [];
  const broadcast = (_r, p) => sent.push(p);
  handleQueueControlMessage(room, { type: 'queueMove', text: 'a', direction: 'up' }, { broadcast });
  handleQueueControlMessage(room, { type: 'queueMove', text: 'B', direction: 'down' }, { broadcast });
  handleQueueControlMessage(room, { type: 'queueMove', text: 'zzz', direction: 'up' }, { broadcast });
  handleQueueControlMessage(room, { type: 'queueMove', text: 'B', direction: 'sideways' }, { broadcast });
  assert.deepEqual(room.pendingPrompts.map((i) => i.text), ['a', 'b']);
  assert.deepEqual(sent, []);
});

test('queueHold marks the item, broadcasts, and the drain skips held prompts', async () => {
  const { drainOnePendingPrompt } = await import('../lib/agent-harness/pending-prompt-drain.ts');
  const { room } = mkRoom();
  const sent = [];
  handleQueueControlMessage(room, { type: 'queueHold', text: 'a', held: true }, { broadcast: (_r, p) => sent.push(p) });
  assert.equal(room.pendingPrompts[0].held, true);
  assert.deepEqual(sent, [{ type: 'sdkQueueHeld', text: 'a', held: true }]);
  const started = [];
  assert.equal(drainOnePendingPrompt(room, (item) => started.push(item.text)), true);
  assert.deepEqual(started, ['b']);
  assert.equal(drainOnePendingPrompt(room, (item) => started.push(item.text)), false);
  assert.deepEqual(room.pendingPrompts.map((i) => i.text), ['a']);
  handleQueueControlMessage(room, { type: 'queueHold', text: 'a', held: false }, { broadcast() {} });
  assert.equal(room.pendingPrompts[0].held, undefined);
  assert.equal(drainOnePendingPrompt(room, (item) => started.push(item.text)), true);
});

test('queueForceSend clears a hold', () => {
  const { room } = mkRoom();
  room.pendingPrompts[1].held = true;
  handleQueueControlMessage(room, { type: 'queueForceSend', text: 'B' }, { broadcast() {} });
  assert.equal(room.pendingPrompts[0].held, undefined);
});

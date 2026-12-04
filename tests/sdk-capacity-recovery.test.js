import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { computeCapacityRetryDelayMs, isSdkCapacityError, shouldRetrySdkCapacityRecovery } from '../lib/sdk/sdk-capacity-recovery.ts';
import { bindSdkPromptRunner, finishSdkRun } from '../lib/sdk/cursor-agent-sdk-ws.ts';
import { buildSdkRoomStatePayload } from '../lib/sdk/sdk-room-state.ts';

const capacity = 'Selected model is at capacity. Please try a different model.';
for (const message of [capacity, 'The model is overloaded', 'model_capacity_exceeded']) assert.equal(isSdkCapacityError(message), true);
for (const message of ['', '429 rate limit', 'Invalid API key', 'Insufficient quota', 'Mailbox is at capacity']) assert.equal(isSdkCapacityError(message), false);
assert.deepEqual([1, 2, 3].map(computeCapacityRetryDelayMs), [5000, 10000, 15000]);
assert.equal(shouldRetrySdkCapacityRecovery(3), false);

function makeRoom() {
  return {
    clients: new Set(), pendingPrompts: [], eventLog: [], eventSeq: 0,
    sessionKey: 'capacity-test', eventStreamId: 'capacity-stream', sdkMode: 'agent',
    modelId: 'selected-model', busy: false,
  };
}
const room = makeRoom();
const input = { runId: 'failed-run', status: 'error', result: capacity, remaining: 0 };
for (let attempt = 1; attempt <= 3; attempt++) {
  room._activePromptOrigin = { kind: 'delegation', sourceChatId: 'parent-chat' };
  room._activePromptRequestId = 'original-request';
  assert.equal(await finishSdkRun(room, room.sessionKey, 'Original prompt', 'agent', 123, input), true);
  const item = room.pendingPrompts.shift();
  assert.equal(item.text, 'Original prompt');
  assert.equal(item.clientSentAt, 123);
  assert.equal(item.origin.sourceChatId, 'parent-chat');
  assert.equal(item.requestId, 'original-request');
  assert.equal(item.scheduleAfterMs, attempt * 5000);
  const event = room.eventLog.at(-1).payload;
  assert.equal(event.type, 'sdkBusy');
  assert.equal(event.retry.attempt, attempt);
  assert.equal(event.retry.maxAttempts, 3);
  assert.equal(buildSdkRoomStatePayload(room).retry.retryAt, event.retry.retryAt);
  assert.equal(room.eventLog.some(({ payload }) => payload.type === 'sdkRunFinished' || payload.type === 'sdkError'), false);
}
assert.equal(await finishSdkRun(room, room.sessionKey, 'Original prompt', 'agent', 123, input), false);
assert.equal(room.pendingPrompts.length, 0);
assert.deepEqual(room.eventLog.slice(-2).map(({ payload }) => payload.type), ['sdkRunFinished', 'sdkError']);
assert.equal(room.eventLog.at(-1).payload.code, 'cursor_model_capacity');

// A captured stream status error must survive a less useful final result.
const streamed = makeRoom();
streamed._currentRunStatusError = capacity;
assert.equal(await finishSdkRun(streamed, streamed.sessionKey, 'Prompt', 'agent', null, { ...input, result: 'Request failed' }), true);
assert.equal(streamed.pendingPrompts.length, 1);
streamed.pendingPrompts.length = 0;
streamed._capacityRecoveryRetries = 3;
streamed._currentRunStatusError = capacity;
await finishSdkRun(streamed, streamed.sessionKey, 'Prompt', 'agent', null, { ...input, result: 'Request failed' });
assert.equal(streamed.eventLog.at(-2).payload.result, capacity);
assert.equal(streamed.eventLog.at(-1).payload.message, capacity);

// Exercise the production queue scheduler without starting an SDK/network request.
const waiting = makeRoom();
waiting.pendingPrompts.push({ text: 'Do not run after cancel', mode: 'agent', clientSentAt: null, scheduleAfterMs: 5000 });
waiting._sdkCapacityRetry = { retryAt: Date.now() + 5000, reason: 'capacity', attempt: 1, maxAttempts: 3 };
bindSdkPromptRunner(waiting, {}, {});
mock.timers.enable({ apis: ['setTimeout'] });
try {
  waiting.drainQueue();
  assert.equal(waiting.busy, true, 'backoff reserves the room');
  assert.equal(typeof waiting._cancelPendingPromptRetry, 'function');
  await waiting.cancelCurrentRun();
  assert.equal(waiting.busy, false);
  assert.equal(waiting._sdkCapacityRetry, null);
  assert.equal(waiting._cancelPendingPromptRetry, null);
  mock.timers.tick(20000);
  assert.equal(waiting.eventLog.at(-1).payload.status, 'cancelled');
  assert.equal(waiting.eventLog.some(({ payload }) => payload.type === 'sdkPromptStarted'), false);
} finally {
  mock.timers.reset();
}

const scheduled = makeRoom();
const origin = { kind: 'delegation', sourceChatId: 'parent-chat' };
scheduled.pendingPrompts.push({ text: 'Retry prompt', displayText: 'Visible prompt', mode: 'agent', clientSentAt: 123, scheduleAfterMs: 5000, origin, requestId: 'request-1' });
bindSdkPromptRunner(scheduled, {}, {});
const launches = [];
scheduled.startPrompt = (...args) => launches.push(args);
mock.timers.enable({ apis: ['setTimeout'] });
try {
  scheduled.drainQueue();
  mock.timers.tick(4999);
  assert.equal(launches.length, 0);
  mock.timers.tick(1);
  assert.equal(scheduled.busy, false);
  assert.equal(launches.length, 1);
  assert.deepEqual(launches[0], ['Retry prompt', 'agent', true, 123, 'Visible prompt', undefined, undefined, origin, 'request-1']);
} finally {
  mock.timers.reset();
}
console.log('All sdk-capacity-recovery tests passed.');

import assert from 'node:assert/strict';
import test from 'node:test';
import { askWorker, isStatus, COMMAND_TYPE, STATUS_EVENT, WORKER_UNAVAILABLE } from '../extensions/cretli-chrome/messaging.js';

const status = { paired: false, connected: false, serverUrl: 'wss://127.0.0.1:3011/ws-chrome-ext', allowed: [], pending: [] };

test('commands have a distinct envelope from status broadcasts', async () => {
  let sent;
  const reply = await askWorker({ type: 'status' }, { sendMessage: async (message) => { sent = message; return status; } });
  assert.deepEqual(sent, { type: COMMAND_TYPE, command: 'status' });
  assert.notEqual(COMMAND_TYPE, STATUS_EVENT);
  assert.equal(reply, status);
});

test('missing worker response is an actionable error instead of undefined', async () => {
  for (const response of [undefined, null, {}, { paired: false }]) {
    await assert.rejects(askWorker({ type: 'status' }, { sendMessage: async () => response }),
      (error) => error.message === WORKER_UNAVAILABLE);
  }
});

test('command errors are preserved and only well-formed status is rendered', async () => {
  await assert.rejects(askWorker({ type: 'pair' }, { sendMessage: async () => ({ connectionError: 'Storage unavailable.' }) }), /Storage unavailable/);
  assert.equal(isStatus(status), true);
  assert.equal(isStatus(undefined), false);
  assert.equal(isStatus({ ...status, allowed: null }), false);
});

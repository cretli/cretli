import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import { registerChatRunAdapter, unregisterChatRunAdapter } from '../lib/chat-run-service.js';
import { listRestartChats } from '../lib/routes/dev-actions-routes.js';

const live = (transport, runs, interruptForRestart) => registerChatRunAdapter({ transport, listLiveRuns: () => runs, interruptForRestart });
try {
  live('claude', [
    { chatId: 'running', sessionId: 's1', busy: true, canSteer: true },
    { chatId: 'question', sessionId: 's2', busy: true, waitingForInput: true, canSteer: false },
    { chatId: 'idle', sessionId: 's3', busy: false, canSteer: true },
  ], async () => {});
  live('sdk', [{ chatId: 'unsupported', sessionId: 's4', busy: true, canSteer: false }]);
  const rows = listRestartChats();
  assert.deepEqual(rows.map((row) => row.chatId), ['running', 'question', 'unsupported']);
  assert.equal(rows.find((row) => row.chatId === 'running').canInterrupt, true);
  assert.equal(rows.find((row) => row.chatId === 'running').canResume, true);
  assert.equal(rows.find((row) => row.chatId === 'question').canResume, false);
  assert.equal(rows.find((row) => row.chatId === 'unsupported').canInterrupt, false);
} finally {
  unregisterChatRunAdapter('claude');
  unregisterChatRunAdapter('sdk');
}

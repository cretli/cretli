import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { listRoomsAwaitingHuman, registerPendingPromptRoomSource, resetPendingPromptRoomSourcesForTest } from '../lib/agent-harness/pending-prompt-resume.ts';
import { requestServerRestart } from '../lib/routes/dev-actions-routes.js';
import { gateStaleReason } from '../lib/decisions/gate-adapters.js';

test('rooms with an open question or permission prompt count as waiting for a human', (t) => {
  t.after(() => resetPendingPromptRoomSourcesForTest());
  registerPendingPromptRoomSource(() => [
    { chatId: 'asks', _pendingQuestions: new Map([['q1', {}]]) },
    { chatId: 'idle', _pendingQuestions: new Map() },
    { chatId: 'plain' },
  ]);
  assert.deepEqual(listRoomsAwaitingHuman(), [{ chatId: 'asks', pending: 1 }]);
});

test('the restart route refuses while a chat waits for an answer and names it', (t) => {
  const logged = [];
  t.mock.method(console, 'log', (line) => { logged.push(String(line)); });
  let scheduled = false;
  const ctx = { serverInstanceToken: 't', projectRoot: '.', getServerRestartScheduled: () => scheduled, setServerRestartScheduled: (v) => { scheduled = v; } };
  const refused = /** @type {any} */ (requestServerRestart(ctx, { action: 'restart-server' }, { via: 'test' },
    { listAwaiting: () => [{ chatId: 'chat-a', pending: 1 }] }));
  assert.equal(refused.ok, false);
  assert.equal(refused.gate.errorKey, 'dev.restartAwaitingHuman');
  assert.deepEqual(refused.gate.awaitingChatIds, ['chat-a']);
  assert.equal(scheduled, false);
  assert.match(logged.join('\n'), /\[restart\] .*via=test .*outcome=refused:dev\.restartAwaitingHuman .*awaitingChats=chat-a/);
  const forced = /** @type {any} */ (requestServerRestart(ctx, { action: 'restart-server', force: true }, { via: 'test' },
    { listAwaiting: () => [{ chatId: 'chat-a', pending: 1 }] }));
  assert.equal(forced.ok, true);
  assert.match(logged.at(-1), /outcome=granted/);
});

test('a question card older than this process lost its gate to a restart', () => {
  const startedAt = Date.parse('2026-12-04T13:31:30Z');
  assert.equal(gateStaleReason({ kind: 'question', createdAt: '2026-12-04T13:07:45Z' }, startedAt), 'server_restart');
  assert.equal(gateStaleReason({ kind: 'question', createdAt: '2026-12-04T13:48:23Z' }, startedAt), '', 'answered in the chat, not a restart');
  assert.equal(gateStaleReason({ kind: 'scout_finding', createdAt: '2026-12-04T13:07:45Z' }, startedAt), '');
});

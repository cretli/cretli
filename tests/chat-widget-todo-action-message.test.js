import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { deliverTodoWidgetAction, formatTodoActionMessage } from '../lib/chat-widgets/todo-action-message.js';

test('a todo card click is delivered to the chat as a message turn', async () => {
  const calls = [];
  const wake = async (input) => { calls.push(input); return { ok: true, delivery: 'started_run' }; };
  const result = await deliverTodoWidgetAction('chat-1', { todoId: 'f36fb2d0-aaaa', action: 'approve' }, { displayText: 'Plan zatwierdzony', key: 'k1', wake });
  assert.deepEqual(result, { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].displayText, 'Plan zatwierdzony');
  assert.equal(calls[0].requestId, 'todo-action:chat-1:k1');
  assert.equal(calls[0].subtype, 'todo_action');
  assert.match(calls[0].prompt, /Todo f36fb2d0: approved the plan from the card/);
});

test('an action that already runs in this chat sends no second message', async () => {
  const wake = async () => { throw new Error('must not wake'); };
  const result = await deliverTodoWidgetAction('chat-1', { todoId: 't1', action: 'run', targetChatId: 'chat-1' }, { wake });
  assert.deepEqual(result, { ok: true });
});

test('a failed delivery reports a code', async () => {
  const wake = async () => ({ ok: false, delivery: 'failed', error: 'chat_not_found' });
  assert.deepEqual(await deliverTodoWidgetAction('c', { todoId: 't1', action: 'approve' }, { wake }), { ok: false, code: 'chat_not_found' });
  assert.match(formatTodoActionMessage({ todoId: 't1', action: 'track', track: 'sensitive' }), /to sensitive\.$/);
});

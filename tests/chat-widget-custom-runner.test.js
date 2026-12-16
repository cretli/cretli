/**
 * The builtin tool runner of widgets: the context comes from the chat record (registered
 * workspace only), and the catalog's own guard still refuses a mutating tool in the read-only
 * mode the gate uses for read-only calls (defence in depth behind the tool gate).
 */
import './helpers/isolated-data-dir.js';
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { useChatsBackendFromEnv } from './helpers/chats-backends.js';

await useChatsBackendFromEnv();
const { addChatAsync, getChatByIdAsync } = await import('../lib/persist/chats-persist.js');
const { createBuiltinWidgetToolRunner, lookupBuiltinWidgetTool } = await import('../lib/chat-widgets/custom/tool-runner.js');

const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-custom-runner-'));
after(() => fs.rmSync(ws, { recursive: true, force: true }));

describe('builtin widget tool runner', () => {
  it('reads readOnly flags from the builtin catalog and hides operator-only tools', () => {
    assert.equal(lookupBuiltinWidgetTool('todo_list')?.readOnly, true);
    assert.equal(lookupBuiltinWidgetTool('todo_create')?.readOnly, false);
    assert.equal(lookupBuiltinWidgetTool('nope'), null);
    assert.equal(lookupBuiltinWidgetTool('operator_act'), null);
  });

  it('refuses a chat without a registered workspace', async () => {
    const runner = createBuiltinWidgetToolRunner({ getChat: async () => ({ workspaceFolder: ws }), isRegisteredFolder: () => false });
    await assert.rejects(runner.run({ chatId: 'c1', name: 'todo_list', args: {}, mode: 'plan' }), (error) => /** @type {any} */ (error).code === 'workspace_unavailable');
    const noChat = createBuiltinWidgetToolRunner({ getChat: async () => null, isRegisteredFolder: () => true });
    await assert.rejects(noChat.run({ chatId: 'c1', name: 'todo_list', args: {}, mode: 'plan' }), (error) => /** @type {any} */ (error).code === 'workspace_unavailable');
  });

  it('read-only mode still blocks a mutating handler in the catalog', async () => {
    const chat = await addChatAsync('runner-session-1', 'Widget runner chat', undefined, ws);
    const runner = createBuiltinWidgetToolRunner({ getChat: getChatByIdAsync, isRegisteredFolder: () => true });
    const result = await runner.run({ chatId: chat.id, name: 'todo_create', args: { title: 'x', idempotency_key: 'runner-1' }, mode: 'plan' });
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), /Plan mode blocked/);
    // A chat the server does not know is refused fail-closed by the catalog as well.
    const unknown = createBuiltinWidgetToolRunner({ getChat: async () => ({ workspaceFolder: ws }), isRegisteredFolder: () => true });
    assert.equal((await unknown.run({ chatId: 'no-such-chat', name: 'todo_create', args: { title: 'x', idempotency_key: 'runner-2' }, mode: 'agent' })).isError, true);
  });

  it('a read-only tool runs in the chat workspace', async () => {
    const chat = await addChatAsync('runner-session-2', 'Widget runner chat 2', undefined, ws);
    const runner = createBuiltinWidgetToolRunner({ getChat: getChatByIdAsync, isRegisteredFolder: () => true });
    const result = await runner.run({ chatId: chat.id, name: 'todo_list', args: {}, mode: 'plan' });
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
  });
});

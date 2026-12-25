import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WIDGET_MCP_TOOLS } from '../lib/mcp/builtin/widget-tools.js';
import { createChatWidgetStore } from '../lib/chat-widgets/store.js';
import { setBuiltinMcpRuntimeDeps } from '../lib/mcp/builtin/runtime-deps.js';
import { isServerOnlyChatWidgetType, listChatWidgetTypes } from '../lib/chat-widgets/registry.js';

// An agent only knows the types the description names, so a new type must be documented there.
const { description } = WIDGET_MCP_TOOLS.find((tool) => tool.name === 'widget_show');
for (const type of listChatWidgetTypes()) {
  const documented = new RegExp(`(^|[\\s(])${type} \\{ `).test(description);
  assert.equal(documented, !isServerOnlyChatWidgetType(type), `widget_show description and type "${type}"`);
}
assert.match(description, /archive \{ chat_id\?.*reason\?.*showing it archives nothing/);

const handler = WIDGET_MCP_TOOLS[0].handler;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-widget-tool-'));
try {
  setBuiltinMcpRuntimeDeps({ dataDir, chatWidgetStore: createChatWidgetStore({ dataDir }) });
  await assert.rejects(handler({ type: 'todo', props: { todo_ids: [] } }, { session: { workspaceFolder: dataDir } }), /calling chat/);
  await assert.rejects(handler({ type: 'debug', props: {} }, { session: { chatId: 'chat-1', workspaceFolder: dataDir } }), /unknown_widget_type/);
  const result = await handler({ type: 'todo', props: { todo_ids: ['todo-1'] } }, {
    session: { chatId: 'chat-1', workspaceFolder: dataDir },
  });
  const text = result.content.map((part) => part.text || '').join('\n');
  assert.match(text, /Chat widget todo \(live\)/);
  assert.match(text, /cretli-widget id=/);
  assert.equal(createChatWidgetStore({ dataDir }).list('chat-1').length, 1);
  const calls = [];
  for (const outcome of ['success', 'failure', 'throw']) {
    setBuiltinMcpRuntimeDeps({ appendChatWidgetHistoryRecord: async (chatId, widgetId) => {
      calls.push(widgetId);
      assert.equal(chatId, 'chat-1');
      assert.equal(createChatWidgetStore({ dataDir }).get(widgetId, chatId).type, 'todo');
      if (outcome === 'throw') throw new Error('offline');
      return { ok: outcome === 'success' };
    } });
    const shown = await handler({ type: 'todo', props: { todo_ids: ['todo-1'] } }, {
      session: { chatId: 'chat-1', workspaceFolder: dataDir },
    });
    const message = shown.content[0].text;
    if (outcome === 'success') {
      assert.match(message, /already shown/);
      assert.doesNotMatch(message, /cretli-widget id=/);
    } else assert.ok(message.endsWith(`cretli-widget id=${calls.at(-1)}`));
  }
  assert.equal(calls.length, 3);
  assert.equal(new Set(calls).size, 3);
} finally {
  fs.rmSync(dataDir, { recursive: true, force: true });
}

import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WIDGET_MCP_TOOLS } from '../lib/mcp/builtin/widget-tools.js';
import { createChatWidgetStore } from '../lib/chat-widgets/store.js';
import { setBuiltinMcpRuntimeDeps } from '../lib/mcp/builtin/runtime-deps.js';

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
} finally {
  fs.rmSync(dataDir, { recursive: true, force: true });
}

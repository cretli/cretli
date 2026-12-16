import { ISOLATED_DATA_DIR, removeIsolatedDataDir } from './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildToolCallEvent } from '../lib/agent-harness/event-normalizer.ts';
import { runLlmToolLoop } from '../lib/agent-harness/llm-tool-loop.ts';
import { configureChatMedia } from '../lib/chat-media.js';
import { createChatWidgetStore } from '../lib/chat-widgets/store.js';
import { isServerOnlyChatWidgetType, validateChatWidget } from '../lib/chat-widgets/registry.js';
import { createMcpAppWidgetBridge, mcpAppWidgetProps } from '../lib/chat-widgets/types/mcp-app.js';
import { setBuiltinMcpRuntimeDeps } from '../lib/mcp/builtin/runtime-deps.js';
import { createMcpServer } from '../lib/mcp/mcp-service.js';
import { resetMcpRuntimeForTests } from '../lib/mcp/mcp-runtime.js';
import { encodeMcpToolName } from '../lib/mcp/mcp-tool-names.js';
import { loadMcpDocument } from '../lib/persist/mcp-persist.js';
import { normalizeMcpServers } from '../lib/mcp/mcp-config.js';
import { noteChatRowsForOperatorIndex } from '../lib/operator/operator-run-chat-registry.js';

// --- buildToolCallEvent: no UI = byte-identical event --------------------------------------
const base = { callId: 'c1', name: 'cretli_fx__plain', status: 'completed', args: { a: 1 }, result: { output: 'ran', ok: true } };
const snapshot = '{"type":"tool_call","name":"cretli_fx__plain","status":"completed","call_id":"c1","args":{"a":1},"result":{"output":"ran","ok":true}}';
assert.equal(JSON.stringify(buildToolCallEvent(base)), snapshot);
for (const ui of [undefined, null, {}, { uri: 'https://x', mediaUrl: '/m' }, { uri: 'ui://x/a.html' }, 'ui://x']) {
  assert.equal(JSON.stringify(buildToolCallEvent({ ...base, ui })), snapshot, `ui=${JSON.stringify(ui)} leaves the event unchanged`);
}
assert.equal(JSON.stringify(buildToolCallEvent({ callId: 'c2', name: 'n', status: 'running' })), '{"type":"tool_call","name":"n","status":"running","call_id":"c2"}');
// With UI: only the public keys; server-side fields (hash, server id) stay out.
const withUi = buildToolCallEvent({
  ...base,
  ui: { uri: 'ui://fx/def.html', mediaUrl: '/api/chats/c/mcp-apps/x.html', widgetId: 'w1', csp: { connectDomains: [] }, permissions: { camera: {} }, prefersBorder: true, visibility: ['model', 'app'], sha256: 'f'.repeat(64), serverId: 'srv' },
});
assert.deepEqual(withUi.ui, { uri: 'ui://fx/def.html', mediaUrl: '/api/chats/c/mcp-apps/x.html', widgetId: 'w1', csp: { connectDomains: [] }, permissions: { camera: {} }, prefersBorder: true, visibility: ['model', 'app'] });
const withResult = buildToolCallEvent({
  ...base,
  result: {
    output: 'ran', ok: true,
    content: [{ type: 'text', text: 'ran' }],
    structuredContent: { value: 42 },
    isError: false,
  },
});
assert.deepEqual(withResult.result, {
  output: 'ran', ok: true,
  content: [{ type: 'text', text: 'ran' }],
  structuredContent: { value: 42 },
  isError: false,
});

// --- mcp-app type: server-only, reference props -------------------------------------------
assert.equal(isServerOnlyChatWidgetType('mcp-app'), true);
assert.equal(validateChatWidget('mcp-app', { server_id: 's', resource_uri: 'ui://a', call_id: 'c' }).ok, true);
assert.equal(validateChatWidget('mcp-app', { resource_uri: 'ui://a' }).ok, false);
assert.equal(validateChatWidget('mcp-app', { server_id: 's', resource_uri: 'https://a', call_id: 'c' }).ok, false);
assert.equal(mcpAppWidgetProps({ serverId: 's', uri: 'ui://a' }, ''), null);
const store = createChatWidgetStore({ dataDir: ISOLATED_DATA_DIR });
assert.throws(() => store.create({ chatId: 'chat-x', type: 'mcp-app', props: { server_id: 's', resource_uri: 'ui://a', call_id: 'c' }, createdBy: 'tool' }), { code: 'server_only_widget_type' });
{
  const warnings = [];
  const bridge = createMcpAppWidgetBridge({ getStore: () => null, warn: (m) => warnings.push(m) });
  assert.equal(bridge.createForToolCall({ chatId: 'chat-x', callId: 'c', ui: { serverId: 's', uri: 'ui://a' } }), null);
  assert.equal(warnings.length, 1);
}

// --- Integration: managed tool loop -> mcp-app instance in the registry ---------------------
configureChatMedia({ dataDir: ISOLATED_DATA_DIR });
setBuiltinMcpRuntimeDeps({ chatWidgetStore: store });
const CHAT_ID = 'chat-mcp-apps-loop';
noteChatRowsForOperatorIndex({ id: CHAT_ID });
const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), 'helpers/mcp-apps-fixture-server.js');
await createMcpServer({
  name: 'Apps fixture',
  enabled: true,
  harnesses: ['openrouter'],
  scope: 'all',
  transport: 'stdio',
  connection: { command: process.execPath, args: [fixture] },
}, 0);
const server = normalizeMcpServers(loadMcpDocument().servers)[0];
const mcpContext = { harness: 'openrouter', workspaceFolder: process.cwd(), mode: 'agent', chatId: CHAT_ID };

/** One tool call per tool name, then a final text answer. */
function scriptedStream(toolNames) {
  let turn = 0;
  return async function* streamChatCompletion() {
    const name = toolNames[turn];
    turn += 1;
    if (name) {
      yield { toolCallDeltas: [{ index: 0, id: `call-${name}`, function: { name: encodeMcpToolName(server.id, name), arguments: '{}' } }], finishReason: 'tool_calls' };
      return;
    }
    yield { deltaText: 'done', finishReason: 'stop' };
  };
}

try {
  const events = [];
  const result = await runLlmToolLoop({
    transport: 'openrouter',
    model: 'test-model',
    cwd: process.cwd(),
    mode: 'agent',
    messages: [{ role: 'user', content: 'go' }],
    mcpContext,
    streamChatCompletion: scriptedStream(['ui_def', 'plain']),
    callbacks: { onEvent: (event) => events.push(event) },
  });
  assert.equal(result.status, 'completed');
  const calls = events.filter((event) => event.type === 'tool_call');
  const uiDone = calls.find((event) => event.call_id === 'call-ui_def' && event.status === 'completed');
  assert.ok(uiDone?.ui, 'completed tool_call carries ui');
  assert.equal(uiDone.ui.uri, 'ui://fx/def.html');
  assert.match(uiDone.ui.mediaUrl, new RegExp(`^/api/chats/${CHAT_ID}/mcp-apps/[a-f0-9]{64}\\.html$`));
  assert.equal(uiDone.ui.prefersBorder, true);
  assert.equal('sha256' in uiDone.ui, false);
  assert.deepEqual(Object.keys(uiDone.result).sort(), ['content', 'isError', 'ok', 'output', 'structuredContent']);
  assert.deepEqual(uiDone.result.structuredContent, { value: 'ui-def' });
  // The running event and the no-UI call keep the old shape.
  assert.equal(calls.filter((event) => 'ui' in event).length, 1);
  const plainDone = calls.find((event) => event.call_id === 'call-plain' && event.status === 'completed');
  assert.deepEqual(Object.keys(plainDone).sort(), ['args', 'call_id', 'name', 'result', 'status', 'type']);
  assert.deepEqual(Object.keys(plainDone.result).sort(), ['ok', 'output']);
  assert.equal('content' in plainDone.result, false);
  assert.equal('structuredContent' in plainDone.result, false);
  assert.equal('isError' in plainDone.result, false);
  // The tool message the model sees is unchanged by the View.
  assert.ok(result.messages.some((message) => message.role === 'tool' && message.content === 'ran:ui_def'));

  const widgets = store.list(CHAT_ID);
  assert.equal(widgets.length, 1, 'exactly one mcp-app instance');
  const [widget] = widgets;
  assert.equal(widget.type, 'mcp-app');
  assert.equal(widget.createdBy, 'server');
  assert.equal(widget.state, 'live');
  assert.deepEqual(widget.props, { server_id: server.id, resource_uri: 'ui://fx/def.html', call_id: 'call-ui_def' });
  assert.equal(uiDone.ui.widgetId, widget.id);
} finally {
  await resetMcpRuntimeForTests();
  removeIsolatedDataDir();
}
console.log('mcp-apps-tool-call.test.js OK');

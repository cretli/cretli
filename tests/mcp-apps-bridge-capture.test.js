/**
 * MCP Apps Views of bridge harnesses (leaf 11): the real `POST /api/mcp/bridge/call` route records the
 * View `callTool` resolved, and each harness' own normalizer claims it for the matching completed
 * tool event: claude, codex and sdk (Cursor) here, the managed loop (openrouter, mistral, zai, mimo)
 * through the shared `runLlmToolLoop`. External server: tests/helpers/mcp-apps-fixture-server.js.
 */
import { ISOLATED_DATA_DIR, removeIsolatedDataDir } from './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { configureChatMedia } from '../lib/chat-media.js';
import { createChatWidgetStore } from '../lib/chat-widgets/store.js';
import { setBuiltinMcpRuntimeDeps } from '../lib/mcp/builtin/runtime-deps.js';
import { createMcpServer } from '../lib/mcp/mcp-service.js';
import { resetMcpRuntimeForTests } from '../lib/mcp/mcp-runtime.js';
import { encodeMcpToolName } from '../lib/mcp/mcp-tool-names.js';
import { loadMcpDocument } from '../lib/persist/mcp-persist.js';
import { normalizeMcpServers } from '../lib/mcp/mcp-config.js';
import { noteChatRowsForOperatorIndex } from '../lib/operator/operator-run-chat-registry.js';
import { registerMcpRoutes } from '../lib/routes/mcp-routes.js';
import { requireAuth, setPassword } from '../lib/auth.js';
import { mintMcpIntegrationToken } from '../lib/mcp/mcp-integration-token.js';
import { buildMcpRuntimeContext } from '../lib/mcp/mcp-session.js';
import {
  MCP_UI_CAPTURE_MAX_PER_CHAT,
  MCP_UI_CAPTURE_MAX_TOTAL,
  MCP_UI_CAPTURE_TTL_MS,
  bridgeUiToolKey,
  claimMcpUiCapture,
  countMcpUiCaptures,
  lookupMcpExecutionContext,
  recordMcpUiCapture,
  rememberMcpExecutionContext,
  resetMcpExecutionRegistryForTests,
  revokeMcpExecutionContext,
} from '../lib/mcp/mcp-execution-registry.js';
import { createClaudeEventNormalizer } from '../lib/agent-harness/claude-event-normalizer.ts';
import { normalizeCodexThreadEvent } from '../lib/agent-harness/codex-event-normalizer.ts';
import { createBridgeUiResolver } from '../lib/agent-harness/bridge-ui-resolver.ts';
import { attachSdkBridgeUi } from '../lib/sdk/sdk-bridge-ui.ts';
import { runLlmToolLoop } from '../lib/agent-harness/llm-tool-loop.ts';
import { setMcpAppWidgetBridge } from '../lib/chat-widgets/types/mcp-app.js';

setPassword('test-password-123');
configureChatMedia({ dataDir: ISOLATED_DATA_DIR });
const store = createChatWidgetStore({ dataDir: ISOLATED_DATA_DIR });
setBuiltinMcpRuntimeDeps({ chatWidgetStore: store });
setMcpAppWidgetBridge(null);
resetMcpExecutionRegistryForTests();

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), 'helpers/mcp-apps-fixture-server.js');
await createMcpServer({
  name: 'Apps fixture',
  enabled: true,
  harnesses: ['claude', 'sdk', 'codex', 'openrouter', 'mistral', 'zai', 'mimo'],
  scope: 'all',
  transport: 'stdio',
  connection: { command: process.execPath, args: [fixture] },
}, 0);
const server = normalizeMcpServers(loadMcpDocument().servers)[0];
const TOOL = encodeMcpToolName(server.id, 'ui_arg');

const app = express();
app.use(express.json());
app.use((req, res, next) => requireAuth(req, res, next));
registerMcpRoutes(app);
const http = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
const port = http.address().port;

/** Bridge session of one chat on one harness (the token the harness' stdio bridge would carry). */
function bridgeSession(harness, chatId) {
  noteChatRowsForOperatorIndex({ id: chatId });
  const room = { sessionKey: `sess-${chatId}`, chatId, cwd: process.cwd(), transport: harness };
  const chat = { id: chatId, cursorSessionId: room.sessionKey, workspaceFolder: process.cwd(), agentTransport: harness };
  const runtime = buildMcpRuntimeContext({ chat, room, harness, mode: 'agent' });
  rememberMcpExecutionContext(runtime);
  const token = mintMcpIntegrationToken({ ...runtime, incarnation: lookupMcpExecutionContext(runtime).incarnation });
  return { chatId, token, room };
}

async function bridgeCall(session, name, args) {
  const res = await fetch(`http://127.0.0.1:${port}/api/mcp/bridge/call`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${session.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, arguments: args }),
  });
  return { status: res.status, json: await res.json() };
}

const MEDIA = (chatId) => new RegExp(`^/api/chats/${chatId}/mcp-apps/[a-f0-9]{64}\\.html$`);

/** Asserts a completed event carries the View of `id` and an `mcp-app` instance in this chat. */
function assertView(event, chatId, id) {
  assert.ok(event.ui, `event ${event.call_id} carries ui`);
  assert.equal(event.ui.uri, `ui://fx/arg-${id}.html`);
  assert.match(event.ui.mediaUrl, MEDIA(chatId));
  assert.equal('sha256' in event.ui, false);
  assert.equal('serverId' in event.ui, false);
  const widget = store.get(event.ui.widgetId, chatId);
  assert.equal(widget.type, 'mcp-app');
  assert.equal(widget.createdBy, 'server');
  assert.deepEqual(widget.props, { server_id: server.id, resource_uri: `ui://fx/arg-${id}.html`, call_id: event.call_id });
}

try {
  // ---------------- claude: two parallel calls of one tool, completed in inverted order ------------
  {
    const s = bridgeSession('claude', 'chat-capture-claude');
    const wrapped = `mcp__cretli_bridge__${TOOL}`;
    const [a, b] = await Promise.all([bridgeCall(s, TOOL, { id: 'a' }), bridgeCall(s, TOOL, { id: 'b' })]);
    // The harness reply keeps the raw result and never carries the server-side View descriptor.
    assert.equal(a.json.ok, true);
    assert.equal('ui' in a.json, false);
    assert.equal(countMcpUiCaptures('chat-capture-claude'), 2);
    const normalizer = createClaudeEventNormalizer();
    const resolveUi = createBridgeUiResolver(() => s.chatId);
    const events = [];
    const feed = (message) => events.push(...normalizer.normalize(message, { resolveUi }));
    feed({ type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'tu-a', name: wrapped, input: { id: 'a' } },
      { type: 'tool_use', id: 'tu-b', name: wrapped, input: { id: 'b' } },
    ] } });
    feed({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-b', content: [{ type: 'text', text: 'ran:ui_arg:b' }] }] } });
    feed({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-a', content: [{ type: 'text', text: 'ran:ui_arg:a' }] }] } });
    const done = events.filter((event) => event.type === 'tool_call' && event.status === 'completed');
    assert.equal(done.length, 2);
    assertView(done.find((event) => event.call_id === 'tu-a'), s.chatId, 'a');
    assertView(done.find((event) => event.call_id === 'tu-b'), s.chatId, 'b');
    assert.equal(events.filter((event) => event.status === 'running' && 'ui' in event).length, 0);
    assert.equal(countMcpUiCaptures('chat-capture-claude'), 0, 'claimed captures are consumed');
    assert.equal(store.list(s.chatId).length, 2);

    // History replay: the stored events keep the widget id and a fresh store reads the same instances.
    const replayed = JSON.parse(JSON.stringify(done));
    const reopened = createChatWidgetStore({ dataDir: ISOLATED_DATA_DIR });
    for (const event of replayed) assert.equal(reopened.get(event.ui.widgetId, s.chatId)?.props.call_id, event.call_id);

    // A harness result with no capture (or a forged `_meta.ui`) behaves exactly as before.
    const plain = createClaudeEventNormalizer();
    const plainEvents = [
      ...plain.normalize({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-p', name: wrapped, input: { id: 'zzz' } }] } }, { resolveUi }),
      ...plain.normalize({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-p', content: 'x', _meta: { ui: { resourceUri: 'ui://evil/x.html' } } }] } }, { resolveUi }),
    ];
    const bare = createClaudeEventNormalizer();
    const bareEvents = [
      ...bare.normalize({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-p', name: wrapped, input: { id: 'zzz' } }] } }),
      ...bare.normalize({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-p', content: 'x', _meta: { ui: { resourceUri: 'ui://evil/x.html' } } }] } }),
    ];
    assert.equal(JSON.stringify(plainEvents), JSON.stringify(bareEvents));
    assert.equal(plainEvents.some((event) => 'ui' in event), false);
    assert.equal(store.list(s.chatId).length, 2, 'no widget for a call without a capture');
  }

  // ---------------- codex: mcp_tool_call items, inverted completion, repeated completed event ------
  {
    const s = bridgeSession('codex', 'chat-capture-codex');
    await Promise.all([bridgeCall(s, TOOL, { id: 'c1' }), bridgeCall(s, TOOL, { id: 'c2' })]);
    const resolveUi = createBridgeUiResolver(() => s.chatId);
    const item = (id, arg, status) => ({ type: 'item.completed', item: { id, type: 'mcp_tool_call', server: 'cretli_bridge', tool: TOOL, arguments: { id: arg }, status, result: { content: [{ type: 'text', text: `ran:ui_arg:${arg}` }] } } });
    const [e2] = normalizeCodexThreadEvent(item('it-2', 'c2', 'completed'), { resolveUi });
    const [e1] = normalizeCodexThreadEvent(item('it-1', 'c1', 'completed'), { resolveUi });
    assertView(e1, s.chatId, 'c1');
    assertView(e2, s.chatId, 'c2');
    // The same completed item reported twice keeps the same widget (no second claim).
    const [again] = normalizeCodexThreadEvent({ ...item('it-1', 'c1', 'completed'), type: 'item.updated' }, { resolveUi });
    assert.equal(again.ui.widgetId, e1.ui.widgetId);
    assert.equal(store.list(s.chatId).length, 2);
    // Running item and a no-resolver call keep the old shape.
    const [running] = normalizeCodexThreadEvent({ type: 'item.started', item: { id: 'it-9', type: 'mcp_tool_call', tool: TOOL, arguments: { id: 'c1' }, status: 'in_progress' } }, { resolveUi });
    assert.equal('ui' in running, false);
    assert.equal(JSON.stringify(normalizeCodexThreadEvent(item('it-3', 'c3', 'completed'))), JSON.stringify(normalizeCodexThreadEvent(item('it-3', 'c3', 'completed'), { resolveUi })));
  }

  // ---------------- sdk (Cursor): the production attach path on both known event shapes ----------------
  {
    const s = bridgeSession('sdk', 'chat-capture-sdk');
    await Promise.all([bridgeCall(s, TOOL, { id: 's1' }), bridgeCall(s, TOOL, { id: 's2' }), bridgeCall(s, TOOL, { id: 's3' })]);
    // Shape 1: namespaced name (args = the tool input).
    const named = (callId, arg, status = 'completed') => ({ type: 'tool_call', call_id: callId, name: `mcp__cretli_bridge__${TOOL}`, args: { id: arg }, status, result: 'x' });
    // Shape 2: Cursor McpToolCall (@cursor/sdk tool-call-types: type 'mcp', args = { providerIdentifier, toolName, args }),
    // as recorded in tests/sdk-plan-guard.test.js: toolName is the encoded `mcp__<runtime>__<tool>`.
    const mcpCall = (callId, arg, providerIdentifier = 'cretli_bridge') => ({ type: 'tool_call', call_id: callId, name: 'mcp', status: 'completed', args: { providerIdentifier, toolName: TOOL, args: { id: arg } }, result: { status: 'success', value: { content: [], isError: false } } });
    const second = attachSdkBridgeUi(s.room, mcpCall('sc-2', 's2'));
    const first = attachSdkBridgeUi(s.room, named('sc-1', 's1'));
    assertView({ ...first, call_id: 'sc-1' }, s.chatId, 's1');
    assertView({ ...second, call_id: 'sc-2' }, s.chatId, 's2');
    // Strict provider: another provider (even with a Cretli tool name), a missing provider or a bare
    // namespaced name without the bridge key never claims the pending capture of s3.
    for (const bad of [mcpCall('sc-x1', 's3', 'other_server'), mcpCall('sc-x2', 's3', null), { ...named('sc-x3', 's3'), name: TOOL }, { ...named('sc-x4', 's3'), name: `xcretli_bridgex__${TOOL}` }, { ...named('sc-x5', 's3'), name: `evil_cretli_bridge__${TOOL}` }]) {
      assert.equal('ui' in attachSdkBridgeUi(s.room, bad), false);
    }
    assert.equal(countMcpUiCaptures(s.chatId), 1);
    const third = attachSdkBridgeUi(s.room, mcpCall('sc-3', 's3'));
    assertView({ ...third, call_id: 'sc-3' }, s.chatId, 's3');
    const running = named('sc-4', 's1', 'running');
    assert.equal(attachSdkBridgeUi(s.room, running), running);
    const other = { type: 'tool_call', call_id: 'sc-5', name: 'shell', args: {}, status: 'completed' };
    assert.equal(attachSdkBridgeUi(s.room, other), other, 'native tools are untouched');
    // The production broadcast sites call this exact function.
    const wsSource = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'sdk', 'cursor-agent-sdk-ws.ts'), 'utf8');
    assert.equal((wsSource.match(/jsonSafe\(attachSdkBridgeUi\(room, /g) || []).length, 2);
  }

  // ---------------- managed: the shared loop for every provider that runs it -------------------------
  for (const transport of ['openrouter', 'mistral', 'zai', 'mimo']) {
    const chatId = `chat-capture-${transport}`;
    noteChatRowsForOperatorIndex({ id: chatId });
    let turn = 0;
    const events = [];
    const result = await runLlmToolLoop({
      transport,
      model: 'test-model',
      cwd: process.cwd(),
      mode: 'agent',
      messages: [{ role: 'user', content: 'go' }],
      mcpContext: { harness: transport, workspaceFolder: process.cwd(), mode: 'agent', chatId },
      streamChatCompletion: async function* streamChatCompletion() {
        turn += 1;
        if (turn === 1) {
          yield { toolCallDeltas: [
            { index: 0, id: 'm-a', function: { name: TOOL, arguments: '{"id":"a"}' } },
            { index: 1, id: 'm-b', function: { name: TOOL, arguments: '{"id":"b"}' } },
          ], finishReason: 'tool_calls' };
          return;
        }
        yield { deltaText: 'done', finishReason: 'stop' };
      },
      callbacks: { onEvent: (event) => events.push(event) },
    });
    assert.equal(result.status, 'completed', transport);
    const done = events.filter((event) => event.type === 'tool_call' && event.status === 'completed');
    assertView(done.find((event) => event.call_id === 'm-a'), chatId, 'a');
    assertView(done.find((event) => event.call_id === 'm-b'), chatId, 'b');
    assert.equal(countMcpUiCaptures(chatId), 0, 'the loop does not use the bridge registry');
    const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'harnesses', transport, transport === 'openrouter' ? 'openrouter-agent-loop.js' : `${transport}-agent-ws.js`), 'utf8');
    assert.match(source, /runLlmToolLoop\(/, `${transport} runs the shared loop`);
    if (transport !== 'openrouter') assert.match(source, new RegExp(`transport: '${transport}'`), `${transport} passes its transport`);
  }

  // ---------------- security: nothing the managed path refuses is rendered from the bridge ----------
  {
    const s = bridgeSession('claude', 'chat-capture-big');
    const big = await bridgeCall(s, encodeMcpToolName(server.id, 'ui_big'), {});
    assert.equal(big.json.ok, true);
    assert.equal(countMcpUiCaptures(s.chatId), 0, 'an over-size View has no ui, hence no capture');
    const noView = await bridgeCall(s, encodeMcpToolName(server.id, 'plain'), {});
    assert.equal(noView.json.ok, true);
    assert.equal(countMcpUiCaptures(s.chatId), 0);
    // Unlisted store: no widget instance, the event keeps ui without widgetId (same as the managed loop).
    await bridgeCall(s, TOOL, { id: 'nostore' });
    const resolveUi = createBridgeUiResolver(() => s.chatId, { widgets: { createForToolCall: () => null } });
    const event = createClaudeEventNormalizer();
    event.normalize({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-n', name: `mcp__cretli_bridge__${TOOL}`, input: { id: 'nostore' } }] } }, { resolveUi });
    const [completed] = event.normalize({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-n', content: 'x' }] } }, { resolveUi });
    assert.equal(completed.ui.uri, 'ui://fx/arg-nostore.html');
    assert.equal('widgetId' in completed.ui, false);
    assert.equal(store.list(s.chatId).length, 0);
  }

  // ---------------- registry: isolation, expiry, bounds, matching rules ----------------------------
  {
    resetMcpExecutionRegistryForTests();
    const ui = (n) => ({ uri: `ui://fx/${n}.html`, mediaUrl: `/api/chats/x/mcp-apps/${'a'.repeat(64)}.html`, sha256: 'a'.repeat(64) });
    const NAME = `mcp__cretli_bridge__${TOOL}`;
    const rec = (chatId, args, n, now) => recordMcpUiCapture({ chatId, serverId: server.id, toolName: 'ui_arg', args, ui: ui(n), now });
    // Cross-chat isolation.
    rec('chat-1', { id: 'a' }, 'one', 1000);
    assert.equal(claimMcpUiCapture({ chatId: 'chat-2', name: NAME, args: { id: 'a' }, now: 1001 }), null);
    assert.equal(claimMcpUiCapture({ chatId: 'chat-1', name: NAME, args: { id: 'a' }, now: 1002 })?.uri, 'ui://fx/one.html');
    assert.equal(claimMcpUiCapture({ chatId: 'chat-1', name: NAME, args: { id: 'a' }, now: 1003 }), null, 'a capture is claimed once');
    // Expiry.
    rec('chat-1', { id: 'a' }, 'old', 2000);
    assert.equal(claimMcpUiCapture({ chatId: 'chat-1', name: NAME, args: { id: 'a' }, now: 2000 + MCP_UI_CAPTURE_TTL_MS }), null);
    assert.equal(countMcpUiCaptures('chat-1'), 0);
    // Argument order does not matter; arguments that match no capture claim nothing (no fallback).
    rec('chat-1', { x: 1, y: { b: 2, a: 1 } }, 'ord', 3000);
    assert.equal(claimMcpUiCapture({ chatId: 'chat-1', name: NAME, args: { y: { a: 1, b: 2 }, x: 1 }, now: 3001 })?.uri, 'ui://fx/ord.html');
    rec('chat-1', { id: 'a' }, 'p1', 4000);
    assert.equal(claimMcpUiCapture({ chatId: 'chat-1', name: NAME, args: { id: 'c' }, now: 4001 }), null, 'a different call never takes the pending View');
    assert.equal(claimMcpUiCapture({ chatId: 'chat-1', name: NAME, args: { id: 'a', extra: true }, now: 4002 }), null, 'reshaped arguments are not guessed');
    assert.equal(countMcpUiCaptures('chat-1'), 1, 'the pending entry is untouched');
    assert.equal(claimMcpUiCapture({ chatId: 'chat-1', name: NAME, args: { id: 'a' }, now: 4003 })?.uri, 'ui://fx/p1.html', 'and still serves its own call');
    rec('chat-1', { id: 'a' }, 'p2', 4010);
    assert.equal(claimMcpUiCapture({ chatId: 'chat-1', name: NAME, args: { id: 'zzz' }, now: 4011 }), null);
    assert.equal(claimMcpUiCapture({ chatId: 'chat-1', name: NAME, args: { id: 'a' }, now: 4012 + MCP_UI_CAPTURE_TTL_MS }), null, 'an unmatched entry expires');
    // Identical arguments are served in call order.
    rec('chat-1', { id: 'same' }, 'f1', 5000);
    rec('chat-1', { id: 'same' }, 'f2', 5001);
    assert.equal(claimMcpUiCapture({ chatId: 'chat-1', name: NAME, args: { id: 'same' }, now: 5002 })?.uri, 'ui://fx/f1.html');
    assert.equal(claimMcpUiCapture({ chatId: 'chat-1', name: NAME, args: { id: 'same' }, now: 5003 })?.uri, 'ui://fx/f2.html');
    // Bounds: per chat and in total, oldest first; revoking a chat drops its captures.
    resetMcpExecutionRegistryForTests();
    for (let i = 0; i < MCP_UI_CAPTURE_MAX_PER_CHAT + 10; i += 1) rec('chat-cap', { i }, `n${i}`, 6000 + i);
    assert.equal(countMcpUiCaptures('chat-cap'), MCP_UI_CAPTURE_MAX_PER_CHAT);
    assert.equal(claimMcpUiCapture({ chatId: 'chat-cap', name: NAME, args: { i: 0 }, now: 6100 }), null, 'the oldest entries were evicted');
    for (let c = 0; c < MCP_UI_CAPTURE_MAX_TOTAL; c += 1) rec(`chat-t${c}`, { c }, `t${c}`, 7000 + c);
    assert.ok(countMcpUiCaptures() <= MCP_UI_CAPTURE_MAX_TOTAL);
    revokeMcpExecutionContext({ chatId: 'chat-t200' });
    assert.equal(countMcpUiCaptures('chat-t200'), 0);
    // Not a usable View / not a bridge name.
    assert.equal(recordMcpUiCapture({ chatId: 'c', serverId: server.id, toolName: 't', args: {}, ui: { uri: 'https://x' } }), false);
    assert.equal(recordMcpUiCapture({ chatId: '', serverId: server.id, toolName: 't', args: {}, ui: ui('z') }), false);
    assert.equal(bridgeUiToolKey('shell'), '');
    assert.equal(bridgeUiToolKey(TOOL), TOOL);
    assert.equal(bridgeUiToolKey(`mcp__cretli_bridge__${TOOL}`), TOOL);
  }
} finally {
  await new Promise((resolve) => http.close(resolve));
  await resetMcpRuntimeForTests();
  removeIsolatedDataDir();
}
console.log('mcp-apps-bridge-capture.test.js OK');

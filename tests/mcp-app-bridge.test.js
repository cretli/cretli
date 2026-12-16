import assert from 'node:assert/strict';
import {
  MCP_APPS_PROTOCOL_VERSION,
  MCP_APP_ERRORS,
  McpAppHostBridge,
  bridgeError,
  isToolAllowedForApp,
  messageText,
  normalizeOpenLinkUrl,
  toCallToolResult,
} from '../app_front/features/chat/widgets/sandbox/mcpAppBridge.js';
import {
  MCP_APP_MAX_HEIGHT,
  MCP_APP_MIN_HEIGHT,
  buildHostContext,
  buildSandboxProxyUrl,
  clampViewHeight,
  diffHostContext,
  rememberMcpAppCall,
  resolveSandboxSource,
} from '../app_front/features/chat/widgets/sandbox/mcpAppModel.js';

// --- Model --------------------------------------------------------------------------------------

assert.equal(clampViewHeight(321), 321);
assert.equal(clampViewHeight(1), MCP_APP_MIN_HEIGHT);
assert.equal(clampViewHeight(1e9), MCP_APP_MAX_HEIGHT);
assert.equal(clampViewHeight('x'), 240);

const url = buildSandboxProxyUrl({ hostOrigin: 'http://127.0.0.1:3311', csp: { connectDomains: ['https://a.example'] } });
assert.ok(url.startsWith('/sandbox-proxy?'));
const params = new URL(url, 'http://x').searchParams;
assert.equal(params.get('host'), 'http://127.0.0.1:3311');
assert.deepEqual(JSON.parse(String(params.get('csp'))), { connectDomains: ['https://a.example'] });

rememberMcpAppCall('w1', { ui: { mediaUrl: '/api/chats/c/mcp-apps/x.html', csp: { connectDomains: [] } }, toolName: 'get-time', toolInput: { a: 1 }, toolResult: { output: 'r', ok: true } });
const fromCall = resolveSandboxSource({ id: 'w1', type: 'mcp-app', host: { tools: [{ name: 't', visibility: ['app'] }], mediaUrl: '/api/other' } });
assert.equal(fromCall.mediaUrl, '/api/chats/c/mcp-apps/x.html', 'the tool_call event wins over host data');
assert.equal(fromCall.toolName, 'get-time');
assert.deepEqual(fromCall.toolInput, { a: 1 });
assert.deepEqual(fromCall.tools, [{ name: 't', visibility: ['app'] }]);
assert.equal(fromCall.canCallTools, true);
const fromHost = resolveSandboxSource({ id: 'w2', type: 'custom:clock', host: { html: '<p>x</p>' } });
assert.equal(fromHost.hasView, true);
assert.equal(fromHost.canCallTools, false, 'only mcp-app Views reach MCP tools');
assert.equal(resolveSandboxSource({ id: 'w3', type: 'mcp-app', host: { mediaUrl: 'https://evil.example/x.html' } }).hasView, false, 'only same-origin API references');
assert.equal(resolveSandboxSource({ id: 'w3', type: 'mcp-app', host: { mediaUrl: '/api/../x' } }).hasView, false);

const tokens = { '--cr-bg': ' #1e1e1e', '--cr-text': '#d4d4d4', '--cr-font-ui': 'Inter' };
const context = buildHostContext({
  theme: 'light', locale: 'pl', readToken: (token) => tokens[token] || '', displayMode: 'inline',
  safeAreaInsets: { top: 1, right: 0, bottom: 2, left: 0 }, containerWidth: 600, toolName: 'get-time',
});
assert.equal(context.theme, 'light');
assert.equal(context.locale, 'pl');
assert.deepEqual(context.styles, { variables: { '--color-background-primary': '#1e1e1e', '--color-text-primary': '#d4d4d4', '--font-sans': 'Inter' } });
assert.deepEqual(context.safeAreaInsets, { top: 1, right: 0, bottom: 2, left: 0 });
assert.deepEqual(context.availableDisplayModes, ['inline', 'fullscreen']);
assert.deepEqual(context.toolInfo, { tool: { name: 'get-time' } });
assert.deepEqual(diffHostContext(context, { ...context, theme: 'dark', locale: 'en' }), { theme: 'dark', locale: 'en' });
assert.deepEqual(diffHostContext(context, { ...context }), {});

// --- Helpers ------------------------------------------------------------------------------------

assert.equal(messageText([{ type: 'text', text: 'a' }, { type: 'image', data: 'x' }, { type: 'text', text: 'b' }]), 'a\nb');
assert.equal(messageText({ type: 'text', text: ' hi ' }), 'hi');
assert.deepEqual(toCallToolResult({ output: 'x', ok: false }), { content: [{ type: 'text', text: 'x' }], isError: true });
const full = { content: [{ type: 'text', text: 'y' }], structuredContent: { y: 1 } };
assert.equal(toCallToolResult(full), full);
assert.equal(isToolAllowedForApp(null, 'a'), undefined);
assert.equal(isToolAllowedForApp([{ name: 'a', visibility: ['model'] }], 'a'), false);
assert.equal(isToolAllowedForApp([{ name: 'a', visibility: ['app'] }], 'a'), true);
assert.equal(isToolAllowedForApp([{ name: 'a' }], 'a'), true);
assert.equal(isToolAllowedForApp([{ name: 'a' }], 'b'), undefined);
assert.equal(normalizeOpenLinkUrl('https://example.com/a?b'), 'https://example.com/a?b');
assert.equal(normalizeOpenLinkUrl('javascript:alert(1)'), '');
assert.equal(normalizeOpenLinkUrl('/relative'), '');

// --- Bridge -------------------------------------------------------------------------------------

/**
 * @param {Record<string, any>} [handlers]
 * @param {Record<string, any>} [extra]
 */
function makeBridge(handlers = {}, extra = {}) {
  /** @type {any[]} */
  const sent = [];
  let hostContext = { theme: 'dark', locale: 'en', displayMode: 'inline' };
  const bridge = new McpAppHostBridge({
    send: (message) => sent.push(message),
    getHostContext: () => hostContext,
    toolInput: { city: 'Kraków' },
    toolResult: { output: '12:00', ok: true, content: [{ type: 'text', text: '12:00' }], structuredContent: { time: '12:00' }, isError: false },
    handlers,
    ...extra,
  });
  return { bridge, sent, setContext: (next) => { hostContext = next; } };
}

{
  const { bridge, sent } = makeBridge();
  await bridge.handleMessage({ jsonrpc: '2.0', id: 1, method: 'ui/initialize', params: { protocolVersion: MCP_APPS_PROTOCOL_VERSION } });
  assert.equal(sent[0].id, 1);
  assert.equal(sent[0].result.protocolVersion, '2026-01-26');
  assert.deepEqual(sent[0].result.hostContext, { theme: 'dark', locale: 'en', displayMode: 'inline' });
  assert.ok(sent[0].result.hostCapabilities.serverTools);
  // Nothing is pushed before `initialized`.
  bridge.hostContextChanged({ theme: 'light' });
  assert.equal(sent.length, 1);
  await bridge.handleMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} });
  assert.deepEqual(sent.slice(1).map((m) => m.method), ['ui/notifications/tool-input', 'ui/notifications/tool-result']);
  assert.deepEqual(sent[1].params, { arguments: { city: 'Kraków' } });
  assert.deepEqual(sent[2].params, { content: [{ type: 'text', text: '12:00' }], structuredContent: { time: '12:00' }, isError: false });
  // A second `initialized` does not resend the tool data.
  await bridge.handleMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized' });
  assert.equal(sent.length, 3);
  bridge.hostContextChanged({ theme: 'light', locale: 'pl' });
  assert.deepEqual(sent[3], { jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { theme: 'light', locale: 'pl' } });
  await bridge.handleMessage({ jsonrpc: '2.0', id: 'x', method: 'nope/unknown' });
  assert.equal(sent.at(-1).error.code, MCP_APP_ERRORS.METHOD_NOT_FOUND);
  await bridge.handleMessage({ jsonrpc: '2.0', id: 2, method: 'ping' });
  assert.deepEqual(sent.at(-1), { jsonrpc: '2.0', id: 2, result: {} });
  // Garbage is ignored.
  const count = sent.length;
  await bridge.handleMessage('not json-rpc');
  await bridge.handleMessage({ jsonrpc: '1.0', id: 3, method: 'ping' });
  assert.equal(sent.length, count);
}

{
  /** @type {any[]} */
  const sizes = [];
  /** @type {any[]} */
  const calls = [];
  /** @type {string[]} */
  const messages = [];
  const { bridge, sent } = makeBridge({
    sizeChanged: (size) => sizes.push(size),
    isToolAllowed: (name) => (name === 'model_only' ? false : name === 'app_only' ? true : undefined),
    callTool: async (input) => { calls.push(input); return { content: [{ type: 'text', text: 'ok' }] }; },
    message: ({ text }) => { messages.push(text); },
    openLink: async (link) => link.includes('yes'),
    requestDisplayMode: (mode) => mode,
  });
  await bridge.handleMessage({ jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { width: 300, height: 321 } });
  await bridge.handleMessage({ jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { height: -5 } });
  assert.deepEqual(sizes, [{ width: 300, height: 321 }, {}]);

  await bridge.handleMessage({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'model_only', arguments: {} } });
  assert.equal(sent.at(-1).error.code, MCP_APP_ERRORS.NOT_ALLOWED, 'a tool without app visibility is refused');
  assert.match(sent.at(-1).error.message, /visibility/);
  assert.equal(calls.length, 0, 'the refused call never reached the host');
  await bridge.handleMessage({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'app_only', arguments: { q: 1 } } });
  assert.deepEqual(sent.at(-1), { jsonrpc: '2.0', id: 11, result: { content: [{ type: 'text', text: 'ok' }] } });
  assert.deepEqual(calls, [{ name: 'app_only', arguments: { q: 1 } }]);
  await bridge.handleMessage({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'unknown_tool' } });
  assert.equal(sent.at(-1).id, 12);
  assert.ok(sent.at(-1).result, 'an unlisted tool goes to the server, which decides');
  await bridge.handleMessage({ jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'app_only', arguments: 'x' } });
  assert.equal(sent.at(-1).error.code, MCP_APP_ERRORS.INVALID_PARAMS);

  await bridge.handleMessage({ jsonrpc: '2.0', id: 20, method: 'ui/message', params: { role: 'user', content: [{ type: 'text', text: 'Draft for the chat' }] } });
  assert.deepEqual(sent.at(-1), { jsonrpc: '2.0', id: 20, result: {} });
  assert.deepEqual(messages, ['Draft for the chat']);
  await bridge.handleMessage({ jsonrpc: '2.0', id: 21, method: 'ui/message', params: { content: [] } });
  assert.equal(sent.at(-1).error.code, MCP_APP_ERRORS.INVALID_PARAMS);

  await bridge.handleMessage({ jsonrpc: '2.0', id: 30, method: 'ui/open-link', params: { url: 'https://example.com/yes' } });
  assert.deepEqual(sent.at(-1).result, {});
  await bridge.handleMessage({ jsonrpc: '2.0', id: 31, method: 'ui/open-link', params: { url: 'https://example.com/no' } });
  assert.deepEqual(sent.at(-1).result, { isError: true }, 'a declined link reports isError');
  await bridge.handleMessage({ jsonrpc: '2.0', id: 32, method: 'ui/open-link', params: { url: 'file:///etc/passwd' } });
  assert.equal(sent.at(-1).error.code, MCP_APP_ERRORS.INVALID_PARAMS);

  await bridge.handleMessage({ jsonrpc: '2.0', id: 40, method: 'ui/request-display-mode', params: { mode: 'fullscreen' } });
  assert.deepEqual(sent.at(-1).result, { mode: 'fullscreen' });
  await bridge.handleMessage({ jsonrpc: '2.0', id: 41, method: 'ui/request-display-mode', params: { mode: 'pip' } });
  assert.deepEqual(sent.at(-1).result, { mode: 'inline' }, 'an unsupported mode keeps the current one');

  await bridge.handleMessage({ jsonrpc: '2.0', id: 50, method: 'ui/update-model-context', params: { content: [{ type: 'text', text: 'state' }] } });
  assert.deepEqual(sent.at(-1).result, {});
  assert.deepEqual(bridge.modelContext, { content: [{ type: 'text', text: 'state' }] });
}

{
  // Handler errors keep their JSON-RPC code; a live check lives in the handlers.
  const { bridge, sent } = makeBridge({ message: () => { throw bridgeError(MCP_APP_ERRORS.CLOSED, 'gone'); } });
  await bridge.handleMessage({ jsonrpc: '2.0', id: 1, method: 'ui/message', params: { content: { type: 'text', text: 'x' } } });
  assert.deepEqual(sent.at(-1).error, { code: MCP_APP_ERRORS.CLOSED, message: 'gone' });
}

{
  // Teardown: request + answer, then every View request is refused.
  /** @type {Array<() => void>} */
  const timers = [];
  const { bridge, sent } = makeBridge({ callTool: async () => ({ content: [] }) }, { setTimer: (fn) => { timers.push(fn); return timers.length; }, clearTimer: () => {} });
  await bridge.handleMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized' });
  const done = bridge.teardown({ reason: 'done' });
  const request = sent.at(-1);
  assert.equal(request.method, 'ui/resource-teardown');
  assert.deepEqual(request.params, { reason: 'done' });
  await bridge.handleMessage({ jsonrpc: '2.0', id: request.id, result: {} });
  await done;
  await bridge.handleMessage({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'a' } });
  assert.equal(sent.at(-1).error.code, MCP_APP_ERRORS.CLOSED);
  await bridge.handleMessage({ jsonrpc: '2.0', id: 100, method: 'ui/initialize' });
  assert.ok(sent.at(-1).result, 'initialize still answers (read-only)');

  // A View that never answers is torn down after the timeout.
  const second = makeBridge({}, { setTimer: (fn) => { timers.push(fn); return timers.length; }, clearTimer: () => {} });
  await second.bridge.handleMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized' });
  const pending = second.bridge.teardown();
  timers.at(-1)?.();
  await pending;
  assert.equal(second.bridge.closed, true);
}

{
  // A result that arrives after the View started is delivered once.
  const { bridge, sent } = makeBridge({}, { toolResult: undefined });
  await bridge.handleMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized' });
  assert.deepEqual(sent.map((m) => m.method), ['ui/notifications/tool-input']);
  bridge.setToolData({ toolResult: { content: [{ type: 'text', text: 'late' }] } });
  bridge.setToolData({ toolResult: { content: [{ type: 'text', text: 'again' }] } });
  assert.deepEqual(sent.map((m) => m.method), ['ui/notifications/tool-input', 'ui/notifications/tool-result']);
  assert.equal(sent[1].params.content[0].text, 'late');
}

console.log('mcp-app-bridge.test.js: ok');

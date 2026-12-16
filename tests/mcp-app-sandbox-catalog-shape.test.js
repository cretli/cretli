import assert from 'node:assert/strict';
import express from 'express';
import { createCachedToolRowsReader, createMcpAppHostEnricher, registerSandboxProxyRoutes } from '../lib/chat-widgets/sandbox-proxy.js';

// Same shape as main's getCachedTools(serverId): { tools, fetchedAt } (lib/mcp/mcp-status.js).
const catalog = {
  srv: { tools: [
    { name: 'app_tool', inputSchema: { type: 'object' }, ui: { visibility: ['app'] } },
    { name: 'model_tool', inputSchema: { type: 'object' }, ui: { visibility: ['model'] } },
  ], fetchedAt: '2026-01-01T00:00:00.000Z' },
};
const getCachedTools = (id) => catalog[id] || { tools: [], fetchedAt: '' };
// The adapter the wiring in lib/register-app-routes.js uses.
const getCachedToolRows = createCachedToolRowsReader(getCachedTools);

assert.ok(Array.isArray(getCachedToolRows('srv')));
assert.deepEqual(getCachedToolRows('missing'), []);

// (a) host enricher yields host.tools
const enriched = createMcpAppHostEnricher({ getCachedTools: getCachedToolRows }).enrich({ type: 'mcp-app', props: { server_id: 'srv' } });
assert.deepEqual(enriched.host.tools, [
  { name: 'app_tool', visibility: ['app'] },
  { name: 'model_tool', visibility: ['model'] },
]);
// The proxy also tolerates the raw object shape, so the contract cannot silently break.
assert.equal(createMcpAppHostEnricher({ getCachedTools }).enrich({ type: 'mcp-app', props: { server_id: 'srv' } }).host.tools.length, 2);

const CHAT = 'chat-shape';
const widgets = new Map([['w1', { id: 'w1', chatId: CHAT, type: 'mcp-app', state: 'live', props: { server_id: 'srv', resource_uri: 'ui://x', call_id: 'c' } }]]);
const app = express();
app.use(express.json());
registerSandboxProxyRoutes(app, {
  store: { get: (id, chatId) => { const item = widgets.get(id); return item && item.chatId === chatId ? item : null; } },
  getCachedTools: getCachedToolRows,
  lookupMcpExecutionContext: ({ chatId }) => ({ sessionId: 's', chatId, harness: 'openrouter', getMode: () => 'agent' }),
  callContextTool: async () => ({ ok: true, output: 'done', raw: { content: [{ type: 'text', text: 'done' }] } }),
  chatExists: (chatId) => chatId === CHAT,
  getMediaDir: () => '/nonexistent',
});
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`;
try {
  const call = (name) => fetch(`${base}/api/chat-widgets/w1/tools-call`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chatId: CHAT, name, arguments: {} }),
  });
  assert.equal((await call('app_tool')).status, 200, '(b) app-visible tool is found');
  const model = await call('model_tool');
  assert.equal(model.status, 403, '(c) model-only tool is refused');
  assert.equal((await model.json()).code, 'tool_not_visible_to_app');
  const unknown = await call('nope');
  assert.equal(unknown.status, 404, '(d) unknown tool');
  assert.equal((await unknown.json()).code, 'tool_not_found');
} finally {
  await new Promise((resolve) => server.close(resolve));
}
console.log('mcp-app-sandbox-catalog-shape: ok');

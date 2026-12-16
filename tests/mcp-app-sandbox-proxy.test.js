import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import {
  buildSandboxProxyCsp,
  createMcpAppHostEnricher,
  isToolVisibleToApp,
  mcpContextForChat,
  normalizeDeclaredCsp,
  parseSandboxHostOrigin,
  registerSandboxProxyRoutes,
  renderSandboxProxyHtml,
} from '../lib/chat-widgets/sandbox-proxy.js';

const CHAT = 'chat-mcp-app-1';
const HOST = '127.0.0.1:3311';
const SHA = 'a'.repeat(64);

// --- Pure helpers -------------------------------------------------------------------------------

assert.equal(parseSandboxHostOrigin('http://127.0.0.1:3311', HOST), 'http://127.0.0.1:3311');
assert.equal(parseSandboxHostOrigin('HTTPS://127.0.0.1:3311', HOST), 'https://127.0.0.1:3311');
assert.equal(parseSandboxHostOrigin('http://evil.example', HOST), '', 'another host is refused');
assert.equal(parseSandboxHostOrigin('http://127.0.0.1:9999', HOST), '', 'another port is refused');
assert.equal(parseSandboxHostOrigin('http://127.0.0.1:3311/path', HOST), '', 'a path is refused');
assert.equal(parseSandboxHostOrigin('javascript:alert(1)', HOST), '');
assert.equal(parseSandboxHostOrigin('', HOST), '');

assert.deepEqual(normalizeDeclaredCsp({
  connectDomains: ['https://api.example.com', 'https://api.example.com', "'unsafe-eval'", 'https://x.example/path', 7],
  resourceDomains: ['https://*.cdn.example:8443'],
  frameDomains: 'https://not-a-list.example',
}), {
  connectDomains: ['https://api.example.com'],
  resourceDomains: ['https://*.cdn.example:8443'],
  frameDomains: [],
  baseUriDomains: [],
}, 'only plain origins survive; keywords, paths and duplicates are dropped');

const defaultCsp = buildSandboxProxyCsp({ hostOrigin: 'http://127.0.0.1:3311' });
for (const directive of ["default-src 'none'", "connect-src 'none'", "object-src 'none'", "form-action 'none'", "base-uri 'none'", 'frame-ancestors http://127.0.0.1:3311']) {
  assert.ok(defaultCsp.includes(directive), `default CSP has ${directive}: ${defaultCsp}`);
}
assert.ok(!defaultCsp.includes("'self'"), 'the View never gets the Cretli origin as a source');
const declaredCsp = buildSandboxProxyCsp({ hostOrigin: 'http://h:1', csp: { connectDomains: ['https://api.example.com'], resourceDomains: ['https://cdn.example'] } });
assert.ok(declaredCsp.includes('connect-src https://api.example.com'));
assert.ok(declaredCsp.includes("script-src 'unsafe-inline' https://cdn.example"));

const shell = renderSandboxProxyHtml('http://127.0.0.1:3311</script>');
assert.ok(!shell.includes('3311</script>'), 'the host origin cannot break out of the inline script');
assert.ok(shell.includes("'ui/notifications/sandbox-proxy-ready'"));
assert.ok(shell.includes('"allow-scripts allow-forms"'));
assert.ok(!shell.includes('allow-same-origin'), 'the View frame never gets allow-same-origin');

assert.equal(isToolVisibleToApp({ name: 'a' }), true, 'no declared visibility = MCP Apps default ["model","app"]');
assert.equal(isToolVisibleToApp({ name: 'a', ui: { visibility: ['app'] } }), true);
assert.equal(isToolVisibleToApp({ name: 'a', ui: { visibility: ['model', 'app'] } }), true);
assert.equal(isToolVisibleToApp({ name: 'a', ui: { visibility: ['model'] } }), false);

const enricher = createMcpAppHostEnricher({ getCachedTools: (id) => (id === 'srv' ? [{ name: 'app_only', ui: { visibility: ['app'] } }, { name: 'model_only', ui: { visibility: ['model'] } }, { name: 'plain' }] : []) });
assert.deepEqual(enricher.enrich({ type: 'mcp-app', props: { server_id: 'srv' } }).host.tools, [
  { name: 'app_only', visibility: ['app'] },
  { name: 'model_only', visibility: ['model'] },
  { name: 'plain', visibility: ['model', 'app'] },
]);
const todoItem = { type: 'todo', props: {} };
assert.equal(enricher.enrich(todoItem), todoItem, 'other widget types are untouched');

assert.equal(mcpContextForChat(() => null, CHAT), null);
assert.equal(mcpContextForChat(() => ({ chatId: CHAT, getMode: () => '' }), CHAT), null, 'no mode, no context');
assert.deepEqual(mcpContextForChat(() => ({ sessionId: 's', chatId: CHAT, workspaceFolder: '/w', harness: 'openrouter', getMode: () => 'agent' }), CHAT), {
  sessionId: 's', chatId: CHAT, workspaceId: undefined, workspaceFile: undefined, workspaceFolder: '/w', harness: 'openrouter', mode: 'agent',
});

// --- Routes ---------------------------------------------------------------------------------------

const mediaRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-mcp-app-proxy-'));
const sidecarDir = path.join(mediaRoot, CHAT, 'mcp-apps');
fs.mkdirSync(sidecarDir, { recursive: true });
fs.writeFileSync(path.join(sidecarDir, `${SHA}.html`), '<!doctype html><p>view</p>');

/** @type {Map<string, any>} */
const widgets = new Map([
  ['w-live', { id: 'w-live', chatId: CHAT, type: 'mcp-app', state: 'live', props: { server_id: 'srv', resource_uri: 'ui://x', call_id: 'c1' } }],
  ['w-done', { id: 'w-done', chatId: CHAT, type: 'mcp-app', state: 'done', props: { server_id: 'srv', resource_uri: 'ui://x', call_id: 'c2' } }],
  ['w-todo', { id: 'w-todo', chatId: CHAT, type: 'todo', state: 'live', props: { todo_ids: ['t'] } }],
]);
/** @type {any[]} */
const calls = [];
let liveContext = true;
const app = express();
app.use(express.json());
registerSandboxProxyRoutes(app, {
  store: { get: (id, chatId) => { const item = widgets.get(id); return item && item.chatId === chatId ? item : null; } },
  getCachedTools: () => [{ name: 'app_only', ui: { visibility: ['app'] } }, { name: 'model_only', ui: { visibility: ['model'] } }, { name: 'plain' }],
  lookupMcpExecutionContext: ({ chatId }) => (liveContext ? { sessionId: 's', chatId, harness: 'openrouter', getMode: () => 'agent' } : null),
  callContextTool: async (context, serverId, name, args) => {
    calls.push({ context, serverId, name, args });
    return { ok: true, output: 'done', raw: { content: [{ type: 'text', text: 'done' }], structuredContent: { n: 1 }, _meta: { secret: 'x' } } };
  },
  chatExists: (chatId) => chatId === CHAT,
  getMediaDir: (chatId) => path.join(mediaRoot, chatId),
});
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const address = /** @type {import('node:net').AddressInfo} */ (server.address());
const base = `http://127.0.0.1:${address.port}`;
const origin = encodeURIComponent(base);

try {
  const proxy = await fetch(`${base}/sandbox-proxy?host=${origin}&csp=${encodeURIComponent(JSON.stringify({ connectDomains: ['https://api.example.com'] }))}`);
  assert.equal(proxy.status, 200);
  const csp = String(proxy.headers.get('content-security-policy'));
  assert.ok(csp.includes(`frame-ancestors ${base}`), csp);
  assert.ok(csp.includes('connect-src https://api.example.com'), csp);
  assert.equal(proxy.headers.get('cache-control'), 'no-store');
  assert.ok((await proxy.text()).includes('sandbox-resource-ready'));
  assert.equal((await fetch(`${base}/sandbox-proxy?host=${encodeURIComponent('http://evil.example')}`)).status, 403);
  assert.equal((await fetch(`${base}/sandbox-proxy`)).status, 403);

  const media = await fetch(`${base}/api/chats/${CHAT}/mcp-apps/${SHA}.html`);
  assert.equal(media.status, 200);
  assert.match(String(media.headers.get('content-type')), /^text\/plain/, 'the View HTML is inert on the Cretli origin');
  assert.match(String(media.headers.get('content-security-policy')), /sandbox/);
  assert.equal(await media.text(), '<!doctype html><p>view</p>');
  assert.equal((await fetch(`${base}/api/chats/${CHAT}/mcp-apps/${'b'.repeat(64)}.html`)).status, 404);
  assert.equal((await fetch(`${base}/api/chats/${CHAT}/mcp-apps/..%2F..%2Fetc.html`)).status, 400);
  assert.equal((await fetch(`${base}/api/chats/other-chat/mcp-apps/${SHA}.html`)).status, 404, 'unknown chat');

  const toolCall = (id, body) => fetch(`${base}/api/chat-widgets/${id}/tools-call`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chatId: CHAT, ...body }),
  });

  const ok = await toolCall('w-live', { name: 'app_only', arguments: { q: 1 } });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true, result: { content: [{ type: 'text', text: 'done' }], structuredContent: { n: 1 } } }, 'only content/structuredContent/isError reach the View');
  assert.deepEqual(calls.at(-1), { context: { sessionId: 's', chatId: CHAT, workspaceId: undefined, workspaceFile: undefined, workspaceFolder: undefined, harness: 'openrouter', mode: 'agent' }, serverId: 'srv', name: 'app_only', args: { q: 1 } });
  assert.equal((await toolCall('w-live', { name: 'plain' })).status, 200, 'default visibility includes app');

  const before = calls.length;
  const denied = await toolCall('w-live', { name: 'model_only' });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).code, 'tool_not_visible_to_app');
  assert.equal((await toolCall('w-live', { name: 'missing' })).status, 404);
  assert.equal((await toolCall('w-done', { name: 'app_only' })).status, 409, 'a done widget cannot call tools');
  assert.equal((await toolCall('w-todo', { name: 'app_only' })).status, 409, 'non mcp-app widgets have no server tools');
  assert.equal((await toolCall('w-unknown', { name: 'app_only' })).status, 404);
  assert.equal((await toolCall('w-live', { name: 'app_only', arguments: [1] })).status, 400);
  assert.equal((await toolCall('w-live', { name: '' })).status, 400);
  liveContext = false;
  const noContext = await toolCall('w-live', { name: 'app_only' });
  assert.equal(noContext.status, 409);
  assert.equal((await noContext.json()).code, 'mcp_context_unavailable');
  assert.equal(calls.length, before, 'no refused request reached the MCP server');
} finally {
  server.close();
  fs.rmSync(mediaRoot, { recursive: true, force: true });
}

console.log('mcp-app-sandbox-proxy.test.js: ok');

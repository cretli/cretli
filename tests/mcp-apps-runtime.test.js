import { ISOLATED_DATA_DIR, removeIsolatedDataDir } from './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configureChatMedia } from '../lib/chat-media.js';
import { noteChatRowsForOperatorIndex } from '../lib/operator/operator-run-chat-registry.js';
import { createMcpServer } from '../lib/mcp/mcp-service.js';
import { callTool, listTools, getCachedTools, resetMcpRuntimeForTests } from '../lib/mcp/mcp-runtime.js';
import { loadMcpDocument } from '../lib/persist/mcp-persist.js';
import { normalizeMcpServers } from '../lib/mcp/mcp-config.js';
import { loadHarnessMcpTools } from '../lib/mcp/mcp-openrouter-tools.js';
import {
  MCP_APP_HTML_MAX_BYTES,
  clearMcpAppResourceCache,
  isMcpToolVisibleToModel,
  readMcpUiMeta,
  resolveMcpAppUi,
  resolveMcpUiResourceUri,
} from '../lib/mcp/mcp-app-resources.js';

configureChatMedia({ dataDir: ISOLATED_DATA_DIR });
const CHAT_ID = 'chat-mcp-apps-1';
// A chat id the index cannot confirm is isolated like an operator run (no external MCP).
noteChatRowsForOperatorIndex({ id: CHAT_ID });

// --- Pure metadata helpers -------------------------------------------------------------------
assert.equal(readMcpUiMeta(undefined), null);
assert.equal(readMcpUiMeta({ other: 1 }), null);
assert.deepEqual(readMcpUiMeta({ ui: { resourceUri: 'ui://a/b.html', visibility: ['app', 'bogus', 'app'], prefersBorder: true } }), {
  resourceUri: 'ui://a/b.html', visibility: ['app'], prefersBorder: true,
});
// Flat legacy key is the fallback; the nested key wins when both exist.
assert.deepEqual(readMcpUiMeta({ 'ui/resourceUri': 'ui://flat/x.html' }), { resourceUri: 'ui://flat/x.html' });
assert.equal(readMcpUiMeta({ ui: { resourceUri: 'ui://nested' }, 'ui/resourceUri': 'ui://flat' }).resourceUri, 'ui://nested');
// Only ui:// URIs count.
assert.equal(readMcpUiMeta({ ui: { resourceUri: 'https://evil.example/x.html' } }), null);
assert.equal(isMcpToolVisibleToModel({ name: 'x' }), true);
assert.equal(isMcpToolVisibleToModel({ ui: { visibility: ['model', 'app'] } }), true);
assert.equal(isMcpToolVisibleToModel({ ui: { visibility: ['app'] } }), false);
// Result meta wins over the definition; the definition is the fallback.
const def = { ui: { resourceUri: 'ui://def/x.html' } };
assert.equal(resolveMcpUiResourceUri({ _meta: { ui: { resourceUri: 'ui://res/x.html' } } }, def), 'ui://res/x.html');
assert.equal(resolveMcpUiResourceUri({ _meta: { 'ui/resourceUri': 'ui://flat/x.html' } }, def), 'ui://flat/x.html');
assert.equal(resolveMcpUiResourceUri({ content: [] }, def), 'ui://def/x.html');
assert.equal(resolveMcpUiResourceUri({ content: [] }, { name: 'plain' }), '');

// --- resolveMcpAppUi with a fake client: cache by URI + hash, size cap, warnings ---------------
{
  const warnings = [];
  let reads = 0;
  const client = {
    async readResource({ uri }) {
      reads += 1;
      return { contents: [{ uri, mimeType: 'text/html;profile=mcp-app', text: '<p>hi</p>' }] };
    },
  };
  const input = { client, cacheKey: 'fp', serverId: 'srv', chatId: CHAT_ID, toolName: 't', raw: { _meta: { ui: { resourceUri: 'ui://fake/a.html' } } }, warn: (m, d) => warnings.push({ m, d }) };
  const first = await resolveMcpAppUi(input);
  const second = await resolveMcpAppUi(input);
  assert.equal(reads, 1, 'second call is served from the resource cache');
  assert.equal(first.uri, 'ui://fake/a.html');
  assert.match(first.mediaUrl, new RegExp(`^/api/chats/${CHAT_ID}/mcp-apps/[a-f0-9]{64}\\.html$`));
  assert.equal(second.mediaUrl, first.mediaUrl);
  const sidecar = path.join(ISOLATED_DATA_DIR, 'chat-media', CHAT_ID, 'mcp-apps', `${first.sha256}.html`);
  assert.equal(fs.readFileSync(sidecar, 'utf8'), '<p>hi</p>');
  assert.equal(warnings.length, 0);

  // Oversize blob: no ui, a warning, nothing cached.
  const bigClient = {
    async readResource({ uri }) {
      return { contents: [{ uri, mimeType: 'text/html', blob: Buffer.alloc(MCP_APP_HTML_MAX_BYTES + 1, 0x61).toString('base64') }] };
    },
  };
  const big = await resolveMcpAppUi({ ...input, client: bigClient, raw: { _meta: { ui: { resourceUri: 'ui://fake/big.html' } } } });
  assert.equal(big, null);
  assert.ok(warnings.some((w) => /over the size limit/.test(w.m)), 'oversize logs a warning');

  // Non-HTML resources and read errors give no ui and never throw.
  const textClient = { async readResource({ uri }) { return { contents: [{ uri, mimeType: 'text/plain', text: 'x' }] }; } };
  assert.equal(await resolveMcpAppUi({ ...input, client: textClient, raw: { _meta: { ui: { resourceUri: 'ui://fake/t.txt' } } } }), null);
  const failing = { async readResource() { throw new Error('boom'); } };
  assert.equal(await resolveMcpAppUi({ ...input, client: failing, raw: { _meta: { ui: { resourceUri: 'ui://fake/f.html' } } } }), null);
  // A chat without a media store (operator id) gets no ui.
  assert.equal(await resolveMcpAppUi({ ...input, chatId: 'cretli-operator-x' }), null);
  clearMcpAppResourceCache();
}

// --- R1A1-F1: the cache never crosses client objects, even with an identical key and URI ------
{
  const readsBy = { a: 0, b: 0 };
  const clientFor = (tag) => ({
    async readResource({ uri }) {
      readsBy[tag] += 1;
      return { contents: [{ uri, mimeType: 'text/html', text: `<p>${tag}</p>`, _meta: { ui: { prefersBorder: tag === 'a' } } }] };
    },
  });
  const shared = { cacheKey: 'same-key', serverId: 'srv', chatId: CHAT_ID, toolName: 't', raw: { _meta: { ui: { resourceUri: 'ui://same/x.html' } } } };
  const clientA = clientFor('a');
  const fromA = await resolveMcpAppUi({ ...shared, client: clientA });
  const fromB = await resolveMcpAppUi({ ...shared, client: clientFor('b') });
  assert.deepEqual(readsBy, { a: 1, b: 1 }, 'each client issues its own resources/read');
  assert.notEqual(fromA.sha256, fromB.sha256, 'second client never receives the first client HTML');
  assert.equal(fromA.prefersBorder, true);
  assert.equal(fromB.prefersBorder, false, 'metadata is not copied across clients either');
  const sidecarB = path.join(ISOLATED_DATA_DIR, 'chat-media', CHAT_ID, 'mcp-apps', `${fromB.sha256}.html`);
  assert.equal(fs.readFileSync(sidecarB, 'utf8'), '<p>b</p>');
  // The same client still hits its own cache.
  await resolveMcpAppUi({ ...shared, client: clientA });
  assert.equal(readsBy.a, 1);
  clearMcpAppResourceCache();
}

// --- Runtime against a real stdio MCP server -------------------------------------------------
const logFile = path.join(ISOLATED_DATA_DIR, 'mcp-apps-fixture.log');
const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), 'helpers/mcp-apps-fixture-server.js');
const created = await createMcpServer({
  name: 'Apps fixture',
  enabled: true,
  harnesses: ['openrouter'],
  scope: 'all',
  transport: 'stdio',
  connection: { command: process.execPath, args: [fixture], env: { MCP_APPS_LOG_FILE: logFile } },
}, 0);
const server = normalizeMcpServers(loadMcpDocument().servers)[0];
const context = { harness: 'openrouter', workspaceFolder: '/tmp/mcp-apps', mode: 'agent', revision: created.revision, chatId: CHAT_ID };
const readLog = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

const warnings = [];
const originalWarn = console.warn;
console.warn = (...args) => { warnings.push(args.map((a) => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ')); };
try {
  const listed = await listTools(context, server);
  const names = listed.map((tool) => tool.name);
  // visibility ["app"] is hidden from the model list but kept in the cached catalog.
  assert.ok(!names.includes('app_only'), 'app-only tool is not offered to the model');
  assert.ok(names.includes('ui_def'));
  assert.ok(getCachedTools(server.id).tools.some((tool) => tool.name === 'app_only'), 'catalog keeps the app-only tool');
  // The definition metadata survives the catalog row; a tool without it keeps the old row shape.
  assert.deepEqual(listed.find((tool) => tool.name === 'ui_def').ui, {
    resourceUri: 'ui://fx/def.html', csp: { connectDomains: ['https://api.example.com'] }, prefersBorder: false,
  });
  assert.deepEqual(Object.keys(listed.find((tool) => tool.name === 'plain')).sort(), ['description', 'inputSchema', 'name']);
  // Harness tool list (managed OpenRouter/Mistral) never contains the app-only tool either.
  const harnessTools = await loadHarnessMcpTools({ ...context });
  assert.ok(harnessTools.length > 0);
  assert.ok(!harnessTools.some((tool) => String(tool.function?.name || '').endsWith('app_only')));

  // Capability negotiation in initialize.
  const init = readLog().find((entry) => entry.method === 'initialize');
  assert.deepEqual(init.capabilities?.extensions?.['io.modelcontextprotocol/ui'], { mimeTypes: ['text/html;profile=mcp-app'] });

  // No UI: identical result shape as before (no `ui` key).
  const plain = await callTool(context, server, 'plain', {});
  assert.equal(plain.ok, true);
  assert.equal('ui' in plain, false);

  // Definition-only resourceUri.
  const fromDef = await callTool(context, server, 'ui_def', {});
  assert.equal(fromDef.ui.uri, 'ui://fx/def.html');
  assert.equal(fromDef.ui.serverId, server.id);
  assert.equal(fromDef.ui.prefersBorder, true, 'content-item UIResourceMeta wins over the definition');
  assert.deepEqual(fromDef.ui.csp, { connectDomains: ['https://api.example.com'] });
  assert.ok(fs.existsSync(path.join(ISOLATED_DATA_DIR, 'chat-media', CHAT_ID, 'mcp-apps', `${fromDef.ui.sha256}.html`)));
  // The output the model sees is unchanged.
  assert.equal(fromDef.output, 'ran:ui_def');

  // Result `_meta.ui.resourceUri` and the flat fallback.
  assert.equal((await callTool(context, server, 'ui_result', {})).ui.uri, 'ui://fx/result.html');
  assert.equal((await callTool(context, server, 'ui_flat', {})).ui.uri, 'ui://fx/flat.html');

  // Cache: a second call reads the resource once.
  await callTool(context, server, 'ui_def', {});
  assert.equal(readLog().filter((entry) => entry.method === 'resources/read' && entry.uri === 'ui://fx/def.html').length, 1);

  // App-only tool stays callable (widget bridge path).
  assert.equal((await callTool(context, server, 'app_only', {})).ok, true);

  // Oversize HTML: no ui, warning logged, call still succeeds.
  const big = await callTool(context, server, 'ui_big', {});
  assert.equal(big.ok, true);
  assert.equal('ui' in big, false);
  assert.ok(warnings.some((line) => /over the size limit/.test(line) && /ui:\/\/fx\/big\.html/.test(line)), 'oversize warning names the resource');

  // R1A1-F1: an isolated connection (other session) of the same server serving the identical URI
  // reads the resource itself and gets its own HTML, never the first connection's cached copy.
  const firstResult = await callTool(context, server, 'ui_result', {});
  const otherContext = { ...context, sessionId: 'other-session' };
  const otherResult = await callTool(otherContext, server, 'ui_result', {});
  assert.equal(otherResult.ui.uri, firstResult.ui.uri);
  assert.notEqual(otherResult.ui.sha256, firstResult.ui.sha256, 'other connection gets its own HTML');
  assert.equal(readLog().filter((entry) => entry.method === 'resources/read' && entry.uri === 'ui://fx/result.html').length, 2);
  const otherHtml = fs.readFileSync(path.join(ISOLATED_DATA_DIR, 'chat-media', CHAT_ID, 'mcp-apps', `${otherResult.ui.sha256}.html`), 'utf8');
  const firstHtml = fs.readFileSync(path.join(ISOLATED_DATA_DIR, 'chat-media', CHAT_ID, 'mcp-apps', `${firstResult.ui.sha256}.html`), 'utf8');
  assert.notEqual(otherHtml, firstHtml);

  // R1A1-F2: a cold catalog with a slow tools/list never holds the tool result. The post-call
  // definition lookup is bounded by a short budget and by the call's cancellation.
  const slowLog = path.join(ISOLATED_DATA_DIR, 'mcp-apps-slow.log');
  const slowCreated = await createMcpServer({
    name: 'Apps slow catalog',
    enabled: true,
    harnesses: ['openrouter'],
    scope: 'all',
    transport: 'stdio',
    connection: { command: process.execPath, args: [fixture], env: { MCP_APPS_LOG_FILE: slowLog, MCP_APPS_LIST_DELAY_MS: '20000' } },
  }, created.revision);
  const slowServer = normalizeMcpServers(loadMcpDocument().servers).find((row) => row.name === 'Apps slow catalog');
  const slowContext = { ...context, revision: slowCreated.revision, sessionId: 'slow-session' };
  const previousBudget = process.env.CRETLI_MCP_APP_DEF_TIMEOUT_MS;
  try {
    // Bound: the lookup gives up after the budget; the plain result comes back without ui.
    process.env.CRETLI_MCP_APP_DEF_TIMEOUT_MS = '300';
    let started = Date.now();
    const bounded = await callTool(slowContext, slowServer, 'plain', {});
    assert.equal(bounded.ok, true);
    assert.equal(bounded.output, 'ran:plain');
    assert.equal('ui' in bounded, false);
    assert.ok(Date.now() - started < 5000, `bounded lookup returned in ${Date.now() - started} ms`);
    assert.ok(fs.readFileSync(slowLog, 'utf8').includes('"tools/list"'), 'the cold lookup did ask tools/list');

    // Cancellation: with a long budget, aborting the call ends the lookup promptly and the
    // already-finished tool result is still returned (without ui).
    process.env.CRETLI_MCP_APP_DEF_TIMEOUT_MS = '30000';
    const controller = new AbortController();
    started = Date.now();
    const abortTimer = setTimeout(() => controller.abort(), 400);
    const cancelled = await callTool(slowContext, slowServer, 'ui_def', {}, controller.signal);
    clearTimeout(abortTimer);
    assert.ok(Date.now() - started < 5000, `cancelled lookup returned in ${Date.now() - started} ms`);
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.output, 'ran:ui_def');
    assert.equal('ui' in cancelled, false);
  } finally {
    if (previousBudget === undefined) delete process.env.CRETLI_MCP_APP_DEF_TIMEOUT_MS;
    else process.env.CRETLI_MCP_APP_DEF_TIMEOUT_MS = previousBudget;
  }
} finally {
  console.warn = originalWarn;
  await resetMcpRuntimeForTests();
  removeIsolatedDataDir();
}
console.log('mcp-apps-runtime.test.js OK');

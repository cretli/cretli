import { test, expect } from '@playwright/test';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import { CORE_AGENT_TRANSPORTS } from '../../lib/agent-transport.js';
import {
  cretliCsrfHeaders, createChatViaApi, deleteChatViaApi, ensureAuthenticatedPage,
  ensureSidebarOpen, sendPromptFromActivePane, ensureMockNewChatEnvironment,
} from './chat-e2e-helpers.js';
import { buildScopedPanelPath } from './spa-route-helpers.js';

async function openChat(page, chatId) {
  // Wait for the shell first: probing the sidebar before it renders would toggle it shut.
  await expect(page.locator('#chat-panel')).toBeVisible();
  await ensureSidebarOpen(page);
  const row = page.locator(`#app-sidebar .sidebar-chat-item[data-chat-id="${chatId}"]`).first();
  await expect(row).toBeVisible();
  await row.click();
  await expect(page.locator('.chat-tab-pane.active')).toBeVisible();
  // The sidebar may stay open over the stream; close it before touching tool blocks.
  const closeSidebar = page.locator('#sidebar-close-btn');
  if (await closeSidebar.isVisible()) await closeSidebar.click();
}

const exec = promisify(execFile);

// Cells are generated from the harnesses the server would register at boot (built-ins plus the
// selected repo plugins), never from a hand-written list. Collection is synchronous in Playwright,
// so the registry is read in a child process. Every built-in transport has a Cretli MCP bridge;
// `managed` ones run Cretli's own tool loop and can be driven by a scripted model.
const inventoryProgram = String.raw`
import { removeIsolatedDataDir } from './tests/helpers/isolated-data-dir.js';
import { loadOptionalHarnessPlugins } from './lib/agent-harness/optional-harness-plugins.ts';
import { listHarnesses } from './lib/agent-harness/registry.ts';
import { getHarnessMcpAdapter } from './lib/mcp/adapters/index.js';
const load = await loadOptionalHarnessPlugins();
const rows = listHarnesses()
  .map(({ transport }) => ({ transport, adapter: getHarnessMcpAdapter(transport) }))
  .filter(({ adapter }) => adapter)
  .map(({ transport, adapter }) => ({ id: transport, managed: adapter.callControl === 'managed' }));
removeIsolatedDataDir();
process.stdout.write('\n' + JSON.stringify({ rows, errors: load.errors }), () => process.exit(0));
`;
const inventory = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', inventoryProgram], {
  cwd: process.cwd(), timeout: 90_000, maxBuffer: 1024 * 1024, encoding: 'utf8',
}).trim().split('\n').at(-1));
const managed = inventory.rows.filter(row => row.managed).map(row => row.id);
const modelDriven = inventory.rows.filter(row => !row.managed).map(row => row.id);
const FIXTURE_VIEWS = ['ui://fx/def.html', 'ui://fx/result.html'];

async function readHarnessCatalog(request) {
  const response = await request.get('/api/harness-catalog/harnesses');
  expect(response.ok(), await response.text()).toBeTruthy();
  return (await response.json()).items;
}

const WIDGET_URL = /\/api\/chat-widgets|\/mcp-apps\/|\/sandbox-proxy|\/api\/todos\//;

/** Page errors, console errors and failed widget/View requests seen while a chat is on screen. */
function watchErrors(page) {
  const errors = [];
  page.on('pageerror', error => errors.push(`pageerror: ${error.message}`));
  page.on('console', message => {
    if (message.type() !== 'error') return;
    // Resource failures of unrelated shell panels (Watcher, Decisions) are not widget failures.
    if (message.text().startsWith('Failed to load resource') && !WIDGET_URL.test(message.location().url)) return;
    errors.push(`console: ${message.text()} ${message.location().url}`);
  });
  page.on('response', response => {
    if (response.status() >= 400 && WIDGET_URL.test(response.url())) {
      errors.push(`http ${response.status()}: ${response.url()}`);
    }
  });
  return errors;
}

/** Titles of the View documents that really hold the fixture body (see mcp-apps-fixture-server.js). */
async function readViewDocuments(page) {
  const documents = await Promise.all(page.frames()
    .filter(frame => frame.url() === 'about:srcdoc')
    .map(frame => frame.evaluate(() => (
      /^view \d+$/.test(document.querySelector('p')?.textContent || '') ? document.title : `unexpected: ${document.body?.innerHTML}`
    )).catch(() => 'detached')));
  return documents.sort();
}

/**
 * Registers a private workspace folder and returns its scoped chat URL: without it the app keeps
 * the previous folder scope and the sidebar does not list the matrix chat.
 */
async function addWorkspaceFolder(page, headers, prefix) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const registration = await page.request.patch('/api/settings', { headers, data: { workspaceAddPath: root, workspaceAddAs: 'folder' } });
  expect(registration.ok()).toBeTruthy();
  const { workspaces } = await (await page.request.get('/api/workspaces?refresh=1')).json();
  const workspace = workspaces.find(item => item.folders?.some(folder => folder.resolvedPath === root));
  const folder = workspace.folders.find(item => item.resolvedPath === root);
  return { root, chatPath: buildScopedPanelPath(workspace.workspaceKey, folder.folderKey, 'chat') };
}

/**
 * The default compact display keeps tool bodies, and with them tool widgets and Views, out of the
 * stream until a tile is clicked. The cells assert what is on screen, so the chat uses full mode.
 */
async function useFullDisplay(page, headers, chatId) {
  const response = await page.request.patch(`/api/chats/${encodeURIComponent(chatId)}`, { headers, data: { sdkUiMode: 'full' } });
  expect(response.ok(), await response.text()).toBeTruthy();
  expect((await response.json()).chat.sdkUiMode).toBe('full');
}

/** Completed tool blocks are collapsed: open, as a user would, every one that holds a card or View. */
async function openToolWidgetBlocks(pane) {
  for (const block of await pane.locator('cr-sdk-block.sdk-full-tool-block:has(cr-chat-widget, cr-mcp-app)').all()) {
    await expect(block).toBeVisible();
    if (!await block.evaluate(element => element.open)) await block.locator('.summary-main').click();
    await expect(block).toHaveJSProperty('open', true);
  }
}

/** One visible card from the widget_show tool call and one from the assistant's cretli-ref line. */
async function expectTodoCards(page, pane, chatId, todoId) {
  // The API check keeps two printed markers from passing without a widget_show call.
  let toolWidgets = [];
  await expect.poll(async () => {
    const { items } = await (await page.request.get(`/api/chat-widgets?chatId=${encodeURIComponent(chatId)}`)).json();
    toolWidgets = items.filter(item => item.type === 'todo' && item.createdBy === 'tool');
    return toolWidgets.length;
  }, { timeout: 180_000 }).toBe(1);
  const marker = pane.locator(`cr-chat-widget[data-todo-id="${todoId}"] .todo-card`);
  await expect(marker).toHaveCount(1, { timeout: 180_000 });
  await expect(marker).toBeVisible();
  await openToolWidgetBlocks(pane);
  // Scoped to the tool block: a model echoing the cretli-widget line adds a card elsewhere.
  const toolCard = pane.locator(`cr-sdk-block.sdk-full-tool-block cr-chat-widget[data-widget-id="${toolWidgets[0].id}"] .todo-card[data-todo-id="${todoId}"]`);
  await expect(toolCard).toHaveCount(1);
  await expect(toolCard).toBeVisible();
}

async function expectViews(page, pane) {
  await expect(pane.locator('cr-mcp-app')).toHaveCount(2);
  await openToolWidgetBlocks(pane);
  const frames = pane.locator('cr-mcp-app iframe.frame');
  await expect(frames).toHaveCount(2);
  for (const frame of await frames.all()) await expect(frame).toBeVisible();
  await expect.poll(() => readViewDocuments(page)).toEqual(FIXTURE_VIEWS);
  await expect(pane.locator('cr-mcp-app [role="alert"], cr-mcp-app [data-mcp-app-trust]')).toHaveCount(0);
}

test('matrix inventory covers every harness active in the test environment', async ({ page }) => {
  expect(inventory.errors).toEqual([]);
  await ensureAuthenticatedPage(page);
  // Local plugin rows are read-only metadata (can_delegate false): no chat, so no bridge.
  const active = (await readHarnessCatalog(page.request)).filter(row => row.enabled && row.can_delegate).map(row => row.id);
  const covered = inventory.rows.map(row => row.id);
  expect(active.filter(id => !covered.includes(id))).toEqual([]);
  expect(managed.length).toBeGreaterThan(0);
});

// Run the production loop and MCP runtime in an isolated process. Only the model is scripted;
// no tool result, resource read, widget instance or completed event is fabricated.
const managedProgram = String.raw`
import { ISOLATED_DATA_DIR, removeIsolatedDataDir } from './tests/helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import { runLlmToolLoop } from './lib/agent-harness/llm-tool-loop.ts';
import { configureChatMedia } from './lib/chat-media.js';
import { createChatWidgetStore } from './lib/chat-widgets/store.js';
import { setBuiltinMcpRuntimeDeps } from './lib/mcp/builtin/runtime-deps.js';
import { createMcpServer, resolveContextServers } from './lib/mcp/mcp-service.js';
import { resetMcpRuntimeForTests } from './lib/mcp/mcp-runtime.js';
import { encodeMcpToolName } from './lib/mcp/mcp-tool-names.js';
import { noteChatRowsForOperatorIndex } from './lib/operator/operator-run-chat-registry.js';
const harness = process.argv[1];
const chatId = process.argv[3] || 'matrix-' + harness;
const widgetDataDir = process.argv[2] || ISOLATED_DATA_DIR;
const todoId = process.argv[4] || '11111111-1111-4111-8111-111111111111';
const context = { harness, workspaceFolder: process.cwd(), mode: 'agent', chatId };
const store = createChatWidgetStore({ dataDir: widgetDataDir });
configureChatMedia({ dataDir: widgetDataDir });
setBuiltinMcpRuntimeDeps({ chatWidgetStore: store });
noteChatRowsForOperatorIndex({ id: chatId });
try {
  await createMcpServer({ name: 'Matrix fixture', enabled: true, harnesses: [harness], scope: 'all',
    transport: 'stdio', connection: { command: process.execPath,
      args: [path.resolve('tests/helpers/mcp-apps-fixture-server.js')] } }, 0);
  const servers = await resolveContextServers(context);
  const builtin = servers.find(row => row.kind === 'builtin-cretli');
  const external = servers.find(row => row.kind !== 'builtin-cretli');
  assert.ok(builtin, 'builtin Cretli bridge is enabled');
  assert.ok(external, 'external fixture is enabled');
  const calls = [
    [encodeMcpToolName(builtin.id, 'widget_show'), { type: 'todo', props: { todo_ids: [todoId] } }],
    [encodeMcpToolName(external.id, 'ui_def'), {}],
    [encodeMcpToolName(external.id, 'ui_result'), {}],
  ];
  let turn = 0;
  const events = [];
  const result = await runLlmToolLoop({ transport: harness, model: 'scripted-local-model',
    cwd: process.cwd(), mode: 'agent', messages: [{ role: 'user', content: 'Show matrix widgets' }],
    mcpContext: context,
    streamChatCompletion: async function* () {
      const call = calls[turn++];
      if (call) yield { toolCallDeltas: [{ index: 0, id: 'matrix-call-' + turn,
        function: { name: call[0], arguments: JSON.stringify(call[1]) } }], finishReason: 'tool_calls' };
      else {
        yield { deltaText: 'cretli-ref todo=' + todoId, finishReason: 'stop' };
      }
    }, callbacks: { onEvent: event => events.push(event) } });
  assert.equal(result.status, 'completed');
  const completed = events.filter(event => event.type === 'tool_call' && event.status === 'completed');
  assert.equal(completed.length, 3);
  for (const event of completed) assert.equal(event.result.ok, true, JSON.stringify(event));
  const widgets = store.list(chatId);
  assert.equal(widgets.filter(row => row.type === 'todo' && row.createdBy === 'tool').length, 1);
  for (const [index, uri] of [[1, 'ui://fx/def.html'], [2, 'ui://fx/result.html']]) {
    const event = completed[index];
    assert.equal(event.ui.uri, uri);
    assert.match(event.ui.mediaUrl, /\/mcp-apps\/[a-f0-9]{64}\.html$/);
    const widget = store.get(event.ui.widgetId, chatId);
    assert.equal(widget.type, 'mcp-app');
    assert.equal(widget.createdBy, 'server');
    assert.equal(widget.props.resource_uri, uri);
  }
  assert.ok(result.messages.some(row => row.role === 'assistant' && String(row.content).includes('cretli-ref todo=' + todoId)));
  console.log(JSON.stringify({ harness, widget_show: 'PASS', ui_definition: 'PASS', ui_result: 'PASS',
    events, widgets, serverId: external.id, marker_emitted: 'PASS', boundary: 'production loop -> MCP stdio -> durable widget store; no browser rendering' }));
} finally { await resetMcpRuntimeForTests(); removeIsolatedDataDir(); }
`;

for (const harness of managed) {
  // This backend cell intentionally has no browser fixture.
  // eslint-disable-next-line no-empty-pattern
  test(`managed widget pipeline: ${harness}`, async ({}, testInfo) => {
    const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', managedProgram, harness], {
      cwd: process.cwd(), timeout: 90_000, maxBuffer: 1024 * 1024,
      env: { ...process.env, CRETLI_AUTO_VERIFY_AFTER_IMPLEMENT: '0' },
    });
    const result = JSON.parse(stdout.trim().split('\n').at(-1));
    expect(result.harness).toBe(harness);
    await testInfo.attach('managed-matrix', { body: JSON.stringify(result, null, 2), contentType: 'application/json' });
    // The outcome without events and paths: safe to record in docs/chat-widgets.md.
    const { events, widgets, serverId, ...summary } = result;
    console.log(`managed-matrix ${JSON.stringify(summary)}`);
  });
}

// Replay uses only events and durable instances produced by the real managed loop above.
// The carrier chat avoids a provider readiness probe; no provider adapter or live WS is tested.
for (const harness of managed) {
  test(`managed widget replay in browser: ${harness}`, async ({ page }) => {
    // The seeding process writes into the server's data directory, so an external server must name it.
    expect(!process.env.CHAT_E2E_BASE_URL || Boolean(process.env.CHAT_E2E_DATA_DIR), 'set CHAT_E2E_DATA_DIR with CHAT_E2E_BASE_URL').toBeTruthy();
    await ensureMockNewChatEnvironment(page);
    const headers = await cretliCsrfHeaders(page.request);
    const { root: workspaceFolder, chatPath } = await addWorkspaceFolder(page, headers, 'cretli-matrix-replay-');
    const query = `?workspaceFolder=${encodeURIComponent(workspaceFolder)}`;
    const todoResponse = await page.request.post(`/api/todos${query}`, { headers, data: { title: `Matrix todo ${harness}`, status: 'idea' } });
    expect(todoResponse.ok(), await todoResponse.text()).toBeTruthy();
    const todoId = (await todoResponse.json()).item.id;
    const chat = await createChatViaApi(page.request, { title: `Matrix replay ${harness}`, transport: 'opencode', model: 'opencode/mock-model', workspaceFolder });
    await useFullDisplay(page, headers, chat.id);
    const security = await (await page.request.get('/api/chat-widget-security')).json();
    const originalAllowlist = Array.isArray(security.allowlist) ? security.allowlist : [];
    try {
      const dataDir = path.resolve(process.env.CHAT_E2E_DATA_DIR || '.tmp/e2e-data');
      const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', managedProgram, harness, dataDir, chat.id, todoId], { timeout: 90_000, maxBuffer: 1024 * 1024 });
      const result = JSON.parse(stdout.trim().split('\n').at(-1));
      const allow = await page.request.put('/api/chat-widget-security/allowlist', { headers, data: { servers: [...originalAllowlist, result.serverId] } });
      expect(allow.ok()).toBeTruthy();
      for (const event of result.events.filter(row => row.ui?.widgetId)) {
        const resourceHash = event.ui.mediaUrl.match(/([a-f0-9]{64})\.html$/)[1];
        const response = await page.request.post(`/api/chat-widgets/${event.ui.widgetId}/sandbox-session`, { headers, data: { chatId: chat.id, resourceHash, csp: event.ui.csp } });
        const body = await response.json();
        expect(['consent_required', 'allowed']).toContain(body.status);
        if (body.status === 'consent_required') {
          const answer = await page.request.post(`/api/chat-widget-security/consent/${body.consentId}`, { headers, data: { chatId: chat.id, decision: 'allow' } });
          expect(answer.ok()).toBeTruthy();
        } else {
          const release = await page.request.delete(`/api/chat-widgets/${event.ui.widgetId}/sandbox-session?chatId=${chat.id}`, { headers: { ...headers, 'x-cretli-widget-token': body.token } });
          expect(release.ok()).toBeTruthy();
        }
      }
      const history = await page.request.post(`/api/chats/${chat.id}/history`, { headers, data: {
        cursorSessionId: chat.cursorSessionId || '',
        events: result.events.map(event => ({ rec: { kind: 'sdk', event, createdAt: new Date().toISOString() } })),
      } });
      expect(history.ok(), await history.text()).toBeTruthy();
      const errors = watchErrors(page);
      // First render, then a second reload that must restore the same content from history.
      for (let replay = 0; replay < 2; replay += 1) {
        if (replay === 0) await page.goto(chatPath, { waitUntil: 'domcontentloaded' });
        else await page.reload({ waitUntil: 'domcontentloaded' });
        await openChat(page, chat.id);
        const pane = page.locator('.chat-tab-pane.active');
        await expectTodoCards(page, pane, chat.id, todoId);
        await expectViews(page, pane);
        expect(errors).toEqual([]);
      }
    } finally {
      await page.request.put('/api/chat-widget-security/allowlist', { headers, data: { servers: originalAllowlist } });
      await deleteChatViaApi(page.request, chat.id);
      await page.request.delete(`/api/todos/${todoId}${query}`, { headers });
      await fs.rm(workspaceFolder, { recursive: true, force: true });
    }
  });
}

// Model-driven cells: every bridge harness of the inventory. Core cells have no readiness skip, so
// missing credentials or bridge support fails the maintainer's explicit run; a plugin is skipped only
// when the test server does not have it enabled. External ui:// Views are required for core only
// (docs/chat-widgets.md). The ordinary CI command excludes @live.
for (const harness of modelDriven) {
  test(`@live widget matrix: ${harness}`, async ({ page }) => {
    test.skip(process.env.CHAT_E2E_LIVE !== '1', 'Maintainer runs npm run test:e2e:harness locally.');
    await ensureAuthenticatedPage(page);
    const core = CORE_AGENT_TRANSPORTS.includes(harness);
    const row = (await readHarnessCatalog(page.request)).find(item => item.id === harness);
    test.skip(!core && !row?.enabled, 'Plugin harness is not enabled in the test environment.');
    expect(row?.enabled, `${harness} is enabled`).toBeTruthy();
    const headers = await cretliCsrfHeaders(page.request);
    const { root: workspaceFolder, chatPath } = await addWorkspaceFolder(page, headers, 'cretli-matrix-live-');
    const query = `?workspaceFolder=${encodeURIComponent(workspaceFolder)}`;
    const todoResponse = await page.request.post(`/api/todos${query}`, { headers, data: { title: `Matrix ${harness}`, status: 'idea' } });
    expect(todoResponse.ok(), await todoResponse.text()).toBeTruthy();
    const todoId = (await todoResponse.json()).item.id;
    let chatId = '';
    let serverId = '';
    const security = await (await page.request.get('/api/chat-widget-security')).json();
    const consentAnswers = [];
    const answerConsent = (response) => {
      if (response.request().method() !== 'POST' || !response.url().includes('/sandbox-session')) return;
      consentAnswers.push((async () => {
        const body = await response.json();
        if (body.status !== 'consent_required') return;
        const answer = await page.request.post(`/api/chat-widget-security/consent/${body.consentId}`, { headers, data: { chatId, decision: 'allow' } });
        expect(answer.ok()).toBeTruthy();
      })());
    };
    page.on('response', answerConsent);
    try {
      if (core) {
        const catalog = await (await page.request.get('/api/mcp/servers')).json();
        const response = await page.request.post('/api/mcp/servers', { headers, data: {
          expectedRevision: catalog.revision, name: `Matrix fixture ${harness}`, enabled: true,
          harnesses: [harness], scope: 'all', transport: 'stdio',
          connection: { command: process.execPath, args: [path.resolve('tests/helpers/mcp-apps-fixture-server.js')] },
        } });
        expect(response.ok(), await response.text()).toBeTruthy();
        const updated = await (await page.request.get('/api/mcp/servers')).json();
        serverId = updated.servers.find(server => server.name === `Matrix fixture ${harness}`).id;
        expect((await page.request.put('/api/chat-widget-security/allowlist', { headers, data: { servers: [...security.allowlist, serverId] } })).ok()).toBeTruthy();
      }
      const model = process.env[`CHAT_E2E_${harness.toUpperCase()}_MODEL`];
      const chat = await createChatViaApi(page.request, { title: `Matrix ${harness}`, transport: harness, model, workspaceFolder });
      chatId = chat.id;
      await useFullDisplay(page, headers, chatId);
      await page.goto(chatPath, { waitUntil: 'domcontentloaded' });
      await openChat(page, chatId);
      const errors = watchErrors(page);
      const viewStep = core ? ` Then call ui_def and ui_result on the MCP server named "Matrix fixture ${harness}".` : '';
      await sendPromptFromActivePane(page, `Use the Cretli MCP widget_show tool with type todo and props {"todo_ids":["${todoId}"]}.${viewStep} Finish with this exact line: cretli-ref todo=${todoId}. Do not edit any files.`);
      const pane = page.locator('.chat-tab-pane.active');
      const expectWidgets = async () => {
        await expectTodoCards(page, pane, chatId, todoId);
        if (core) await expectViews(page, pane);
        expect(errors).toEqual([]);
      };
      await expectWidgets();
      await Promise.all(consentAnswers);
      await page.reload();
      await openChat(page, chatId);
      await expectWidgets();
    } finally {
      page.off('response', answerConsent);
      await Promise.allSettled(consentAnswers);
      await page.request.put('/api/chat-widget-security/allowlist', { headers, data: { servers: security.allowlist } });
      if (chatId) await deleteChatViaApi(page.request, chatId);
      await page.request.delete(`/api/todos/${todoId}${query}`, { headers });
      if (serverId) {
        const catalog = await (await page.request.get('/api/mcp/servers')).json();
        await page.request.delete(`/api/mcp/servers/${serverId}`, { headers, data: { expectedRevision: catalog.revision } });
      }
      await fs.rm(workspaceFolder, { recursive: true, force: true });
    }
  });
}
